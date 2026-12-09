import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A10-07 against PostgreSQL: the copy of an accepted 封測合作協議 or of the
// terms/privacy versions goes once to the consenting account's login
// address, with nothing from another tenant. Only the request boundary
// (cookies, navigation, CSRF, `after`) is synthetic; the Resend provider is a
// stubbed `fetch`.
const state = vi.hoisted(() => ({ token: "", deferred: [] as Array<() => Promise<void> | void> }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (name.endsWith("celebrate_session") && state.token ? { value: state.token } : undefined),
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  after: (callback: () => Promise<void> | void) => { state.deferred.push(callback); },
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined), getCsrfToken: vi.fn(async () => "synthetic-csrf"), CSRF_FIELD_NAME: "csrfToken" }));

import { acceptBetaAgreementAction } from "@/app/actions/beta-agreement-actions";
import { acceptVendorMemberInvitationAction } from "@/app/actions/vendor-member-invitation-actions";
import { betaAgreementTextSha256 } from "@/lib/beta-agreement";
import { BETA_AGREEMENT_CONTEXT, BETA_AGREEMENT_VERSION, betaAgreement } from "@/lib/beta-agreement-content";
import { getDb } from "@/lib/db";
import { createMerchantEmailVerificationToken } from "@/lib/merchant-email-verification-token";
import { confirmMerchantEmailVerification } from "@/lib/merchant-email-verification";
import {
  POLICY_CONSENT_COPY_MAX_ATTEMPTS,
  scheduleRegistrationPolicyConsentCopies,
  sendBetaAgreementCopy,
  sendRegistrationPolicyConsentCopies,
} from "@/lib/policy-consent-copy";
import { merchantRegistrationPolicyVersions } from "@/lib/public-policy-content";
import { createVendorMemberInvitation } from "@/lib/vendor-member-invitation";

const db = getDb();
const created = { userIds: [] as string[], vendorIds: [] as string[], emails: [] as string[] };
type SentMail = { to: string; subject: string; text: string; html: string };
const sent: SentMail[] = [];
const idempotencyKeys: Array<string | null> = [];
const providerFailures: number[] = [];
const provider = vi.fn(async (_url: string, init: RequestInit) => {
  const failure = providerFailures.shift();
  if (failure !== undefined) return new Response("synthetic provider failure", { status: failure });
  sent.push(JSON.parse(String(init.body)) as SentMail);
  idempotencyKeys.push(new Headers(init.headers).get("Idempotency-Key"));
  return Response.json({ id: `synthetic-${sent.length}` });
});

beforeEach(() => {
  sent.length = 0;
  idempotencyKeys.length = 0;
  providerFailures.length = 0;
  provider.mockClear();
  state.deferred.length = 0;
  vi.stubEnv("CSRF_SECRET", "ci-csrf-fixture-32-bytes-safe-key");
  vi.stubEnv("JOB_SECRET", "ci-job-secret-123456");
  vi.stubEnv("RESEND_API_KEY", "synthetic-resend-key");
  vi.stubEnv("EMAIL_FROM", "CelebrateDeal <no-reply@example.test>");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubGlobal("fetch", provider);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  state.token = "";
  const emails = created.emails.splice(0);
  const users = await db.user.findMany({ where: { email: { in: emails } }, select: { id: true } });
  const userIds = [...new Set([...created.userIds.splice(0), ...users.map((user) => user.id)])];
  const vendorIds = created.vendorIds.splice(0);
  await db.auditLog.deleteMany({ where: { OR: [{ vendorId: { in: vendorIds } }, { actorId: { in: userIds } }, { targetId: { in: userIds } }] } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
});

async function runDeferred() {
  const callbacks = state.deferred.splice(0);
  for (const callback of callbacks) await callback();
}

async function createUser(label: string, data: { emailVerifiedAt?: Date | null } = {}) {
  const email = `copy-${label.toLowerCase()}-${randomUUID()}@example.test`;
  created.emails.push(email);
  const user = await db.user.create({ data: { name: label, email, passwordHash: "synthetic-only", ...data } });
  created.userIds.push(user.id);
  return user;
}

async function createVendor(name: string) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name, slug: `copy-${key}`, email: `copy-vendor-${key}@example.test` } });
  created.vendorIds.push(vendor.id);
  return vendor;
}

async function addOwner(vendorId: string, userId: string) {
  await db.vendorMember.create({ data: { vendorId, userId, role: "owner", status: "active" } });
}

async function signIn(userId: string, vendorId: string) {
  const token = randomBytes(32).toString("base64url");
  await db.userSession.create({ data: { userId, vendorId, tokenHash: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 3_600_000) } });
  state.token = token;
}

function acceptForm(vendorId: string, extra: Record<string, string> = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ vendorId, agreementVersion: BETA_AGREEMENT_VERSION, acceptBetaAgreement: "on", ...extra })) form.set(key, value);
  return form;
}

async function outcome(run: () => Promise<unknown>) {
  try {
    await run();
    return "completed";
  } catch (error) {
    return (error as Error).message;
  }
}

describe("封測合作協議 copy after acceptance", () => {
  it("e-mails the owner one copy with the version, time, account and full text, and nothing from another vendor", async () => {
    const vendor = await createVendor("合成商家 甲");
    const other = await createVendor("其他商家 CANARY");
    const owner = await createUser("Owner");
    const otherOwner = await createUser("OtherOwner");
    await addOwner(vendor.id, owner.id);
    await addOwner(other.id, otherOwner.id);
    await db.userPolicyConsent.create({ data: { userId: otherOwner.id, vendorId: other.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });

    await signIn(owner.id, vendor.id);
    // Extra fields cannot redirect the copy or name another account.
    await expect(outcome(() => acceptBetaAgreementAction(acceptForm(vendor.id, { email: "attacker@example.test", userId: otherOwner.id, to: otherOwner.email })))).resolves.toBe("redirect:/dashboard");
    // Nothing is sent before the response.
    expect(provider).not.toHaveBeenCalled();
    await runDeferred();

    expect(sent).toHaveLength(1);
    const mail = sent[0]!;
    expect(mail.to).toBe(owner.email);
    expect(mail.subject).toContain(BETA_AGREEMENT_VERSION);
    const consent = await db.userPolicyConsent.findFirstOrThrow({ where: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT } });
    expect(consent.agreementVersion).toBe(BETA_AGREEMENT_VERSION);
    const acceptedAt = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", dateStyle: "long", timeStyle: "medium" }).format(consent.acceptedAt);
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain("這是你同意的內容副本，請保存。");
      expect(body).toContain(BETA_AGREEMENT_VERSION);
      expect(body).toContain(`${acceptedAt}（台灣時間）`);
      expect(body).toContain(owner.email);
      expect(body).toContain("合成商家 甲");
      expect(body).toContain(betaAgreementTextSha256());
      expect(body).toContain("https://app.example.test/policies/beta-agreement");
      expect(body).not.toContain("CANARY");
      expect(body).not.toContain(otherOwner.email);
      expect(body).not.toContain("attacker@example.test");
    }
    // Every clause of the accepted version, word for word.
    for (const section of betaAgreement.sections) {
      expect(mail.text).toContain(`第 ${section.number} 條　${section.heading}`);
      for (const item of section.items) expect(mail.text).toContain(item);
    }
    expect(idempotencyKeys).toEqual([`policy-consent-copy:${consent.id}`]);

    const copy = await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } });
    expect(copy).toMatchObject({ status: "sent", attemptCount: 1, providerMessageId: "synthetic-1", lastErrorCode: null, sentAt: expect.any(Date) });
    expect(copy.recipientMaskedEmail).toMatch(/^c\*\*\*@example\.test$/u);
    const audits = await db.auditLog.findMany({ where: { targetId: consent.id, action: "policy_consent_copy_sent" } });
    expect(audits).toEqual([expect.objectContaining({ vendorId: vendor.id, actorId: owner.id, targetType: "UserPolicyConsent", after: { context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION, attempts: 1 } })]);
    expect(JSON.stringify(audits)).not.toContain(owner.email);
    // The other vendor's consent got no copy.
    expect(await db.policyConsentCopyEmail.count({ where: { consent: { vendorId: other.id } } })).toBe(0);
  });

  it("sends no second copy for a repeated or concurrent submission", async () => {
    const vendor = await createVendor("重複商家");
    const owner = await createUser("Repeat");
    await addOwner(vendor.id, owner.id);
    await signIn(owner.id, vendor.id);

    await expect(outcome(() => acceptBetaAgreementAction(acceptForm(vendor.id)))).resolves.toBe("redirect:/dashboard");
    await expect(outcome(() => acceptBetaAgreementAction(acceptForm(vendor.id)))).resolves.toBe("redirect:/dashboard");
    await runDeferred();
    const input = { userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION };
    const again = await Promise.all([sendBetaAgreementCopy(input), sendBetaAgreementCopy(input), sendBetaAgreementCopy(input)]);

    expect(again).toEqual([{ status: "already_handled" }, { status: "already_handled" }, { status: "already_handled" }]);
    expect(sent).toHaveLength(1);
    expect(await db.userPolicyConsent.count({ where: { vendorId: vendor.id } })).toBe(1);
    expect(await db.policyConsentCopyEmail.count({ where: { consent: { vendorId: vendor.id } } })).toBe(1);
  });

  it("lets only one of several concurrent first sends reach the provider", async () => {
    const vendor = await createVendor("並行商家");
    const owner = await createUser("Race");
    await addOwner(vendor.id, owner.id);
    await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
    const input = { userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION };

    const results = await Promise.all(Array.from({ length: 4 }, () => sendBetaAgreementCopy(input)));
    expect(results.filter((result) => result.status === "sent")).toHaveLength(1);
    expect(results.filter((result) => result.status === "already_handled")).toHaveLength(3);
    expect(sent).toHaveLength(1);
  });

  it("keeps the acceptance when the provider fails, retries a transient failure once, and does not resend later", async () => {
    const vendor = await createVendor("失敗商家");
    const owner = await createUser("Fail");
    await addOwner(vendor.id, owner.id);
    await signIn(owner.id, vendor.id);
    providerFailures.push(503, 503);

    await expect(outcome(() => acceptBetaAgreementAction(acceptForm(vendor.id, { next: "/welcome" })))).resolves.toBe("redirect:/welcome");
    await runDeferred();

    expect(provider).toHaveBeenCalledTimes(POLICY_CONSENT_COPY_MAX_ATTEMPTS);
    expect(sent).toHaveLength(0);
    const consent = await db.userPolicyConsent.findFirstOrThrow({ where: { userId: owner.id, vendorId: vendor.id } });
    expect(await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } })).toMatchObject({ status: "failed", attemptCount: 2, lastErrorCode: "provider_rejected", sentAt: null });
    expect(await db.auditLog.count({ where: { targetId: consent.id, action: "policy_consent_copy_failed" } })).toBe(1);
    // The gate is open: the acceptance itself stands.
    expect(await db.userPolicyConsent.count({ where: { vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION } })).toBe(1);

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION })).resolves.toEqual({ status: "already_handled" });
    expect(provider).toHaveBeenCalledTimes(POLICY_CONSENT_COPY_MAX_ATTEMPTS);
  });

  it("does not retry a permanent provider rejection", async () => {
    const vendor = await createVendor("拒絕商家");
    const owner = await createUser("Reject");
    await addOwner(vendor.id, owner.id);
    await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
    providerFailures.push(422);

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION })).resolves.toEqual({ status: "failed", errorCode: "provider_rejected" });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a consent to another version than the text this code carries", async () => {
    const vendor = await createVendor("舊版商家");
    const owner = await createUser("OldVersion");
    await addOwner(vendor.id, owner.id);
    await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: "beta-2026.11.24" } });

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: "beta-2026.11.24" })).resolves.toEqual({ status: "ineligible" });
    // Another account's or vendor's ids find no consent at all.
    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: (await createVendor("無關商家")).id, agreementVersion: BETA_AGREEMENT_VERSION })).resolves.toEqual({ status: "missing" });
    expect(provider).not.toHaveBeenCalled();
    expect(await db.policyConsentCopyEmail.count({ where: { consent: { userId: owner.id } } })).toBe(0);
  });
});

describe("terms and privacy copy after registration", () => {
  it("waits for the verified address, then sends the accepted versions once", async () => {
    const versions = merchantRegistrationPolicyVersions();
    const vendor = await createVendor("註冊商家");
    const user = await createUser("Register", { emailVerifiedAt: null });
    await addOwner(vendor.id, user.id);
    const consent = await db.userPolicyConsent.create({ data: { userId: user.id, vendorId: vendor.id, context: "merchant_registration", termsVersion: versions.termsVersion, privacyVersion: versions.privacyVersion } });

    // Unverified: nothing goes out, nothing is claimed.
    await expect(sendRegistrationPolicyConsentCopies(user.id)).resolves.toEqual([]);
    expect(provider).not.toHaveBeenCalled();

    // The route's hook: only the open that verified the address schedules it.
    const { token } = createMerchantEmailVerificationToken({ userId: user.id, email: user.email });
    await expect(confirmMerchantEmailVerification(token, new Date(), { onVerified: scheduleRegistrationPolicyConsentCopies })).resolves.toEqual({ status: "verified" });
    await expect(confirmMerchantEmailVerification(token, new Date(), { onVerified: scheduleRegistrationPolicyConsentCopies })).resolves.toEqual({ status: "already_verified" });
    expect(state.deferred).toHaveLength(1);
    await runDeferred();

    expect(sent).toHaveLength(1);
    const mail = sent[0]!;
    expect(mail.to).toBe(user.email);
    expect(mail.subject).toBe("CelebrateDeal｜你已同意的使用條款與隱私通知版本");
    const acceptedAt = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", dateStyle: "long", timeStyle: "medium" }).format(consent.acceptedAt);
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain("這是你同意的內容副本，請保存。");
      expect(body).toContain(`版本 ${versions.termsVersion}`);
      expect(body).toContain(`版本 ${versions.privacyVersion}`);
      expect(body).toContain(`${acceptedAt}（台灣時間）`);
      expect(body).toContain(user.email);
      expect(body).toContain("https://app.example.test/policies/terms");
      expect(body).toContain("https://app.example.test/policies/privacy");
      expect(body).toContain("註冊 CelebrateDeal 時");
    }
    expect(idempotencyKeys).toEqual([`policy-consent-copy:${consent.id}`]);
    expect(await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } })).toMatchObject({ status: "sent" });

    // Calling again (another verification path, a retry) sends nothing more.
    await expect(sendRegistrationPolicyConsentCopies(user.id)).resolves.toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("never sends one account's consent to another account", async () => {
    const versions = merchantRegistrationPolicyVersions();
    const vendor = await createVendor("兩人商家");
    const a = await createUser("AccountA", { emailVerifiedAt: new Date() });
    const b = await createUser("AccountB", { emailVerifiedAt: new Date() });
    await db.userPolicyConsent.create({ data: { userId: a.id, vendorId: vendor.id, context: "merchant_registration", termsVersion: versions.termsVersion, privacyVersion: versions.privacyVersion } });

    await expect(sendRegistrationPolicyConsentCopies(b.id)).resolves.toEqual([]);
    expect(provider).not.toHaveBeenCalled();
    await expect(sendRegistrationPolicyConsentCopies(a.id)).resolves.toEqual([{ status: "sent" }]);
    expect(sent.map((mail) => mail.to)).toEqual([a.email]);
  });

  it("sends the copy to an account created from a member invitation, whose address the invitation proved", async () => {
    const vendor = await createVendor("邀請商家");
    const owner = await createUser("Inviter");
    await addOwner(vendor.id, owner.id);
    const email = `copy-invitee-${randomUUID()}@example.test`;
    created.emails.push(email);
    const invitation = await createVendorMemberInvitation(db, { vendorId: vendor.id, invitedByUserId: owner.id, email, name: "Invitee", role: "support" });
    const versions = merchantRegistrationPolicyVersions();
    const form = new FormData();
    form.set("token", invitation.token);
    form.set("name", "Invitee");
    form.set("password", "synthetic-password-123");
    form.set("confirmPassword", "synthetic-password-123");
    form.set("acceptPolicies", "on");
    form.set("policyVersion", versions.consentVersion);
    sent.length = 0;

    await expect(outcome(() => acceptVendorMemberInvitationAction(form))).resolves.toBe("redirect:/login?invited=1");
    await runDeferred();

    const copies = sent.filter((mail) => mail.subject === "CelebrateDeal｜你已同意的使用條款與隱私通知版本");
    expect(copies.map((mail) => mail.to)).toEqual([email]);
    expect(copies[0]!.text).toContain("接受商家成員邀請、建立帳號時");
    expect(copies[0]!.text).toContain(`版本 ${versions.termsVersion}`);
    const user = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    expect(await db.policyConsentCopyEmail.count({ where: { consent: { userId: user.id, context: "vendor_member_invitation" } } })).toBe(1);
  });
});

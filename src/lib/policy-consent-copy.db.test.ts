import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A10-07 against PostgreSQL: the copy of an accepted 封測合作協議 or of the
// terms/privacy versions goes once to the consenting account's login
// address, with nothing from another tenant. Only the request boundary
// (cookies, navigation, CSRF, `after`) is synthetic; the Resend provider is a
// stubbed `fetch`.
const state = vi.hoisted(() => ({ token: "", afterThrows: false, deferred: [] as Array<() => Promise<void> | void> }));
const monitoring = vi.hoisted(() => ({ capture: vi.fn() }));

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
  after: (callback: () => Promise<void> | void) => {
    if (state.afterThrows) throw new Error("synthetic: after() outside a request scope");
    state.deferred.push(callback);
  },
}));
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.capture,
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined), getCsrfToken: vi.fn(async () => "synthetic-csrf"), CSRF_FIELD_NAME: "csrfToken" }));

import { acceptBetaAgreementAction } from "@/app/actions/beta-agreement-actions";
import { acceptVendorMemberInvitationAction } from "@/app/actions/vendor-member-invitation-actions";
import { betaAgreementTextSha256 } from "@/lib/beta-agreement";
import { BETA_AGREEMENT_CONTEXT, BETA_AGREEMENT_VERSION, betaAgreement } from "@/lib/beta-agreement-content";
import { getDb } from "@/lib/db";
import { createMerchantEmailVerificationToken } from "@/lib/merchant-email-verification-token";
import { confirmMerchantEmailVerification } from "@/lib/merchant-email-verification";
import { createPasswordResetToken, consumePasswordResetToken } from "@/lib/password-reset";
import {
  POLICY_CONSENT_COPY_MAX_ATTEMPTS,
  POLICY_CONSENT_COPY_MAX_RETRIES,
  POLICY_CONSENT_COPY_RETRY_DELAY_MS,
  retryPolicyConsentCopies,
  scheduleBetaAgreementCopy,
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
const noSleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
const MINUTE = 60_000;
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
  noSleep.mockClear();
  state.deferred.length = 0;
  state.afterThrows = false;
  monitoring.capture.mockReset();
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
    const owner = await createUser("Owner", { emailVerifiedAt: new Date() });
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
      expect(body).toContain("如果這不是你本人的操作，請忽略這封信，並到客服頁聯絡我們：https://app.example.test/support");
      expect(body).toContain(BETA_AGREEMENT_VERSION);
      expect(body).toContain(`${acceptedAt}（台灣時間）`);
      expect(body).toContain(owner.email);
      expect(body).toContain("合成商家 甲");
      // Summary and a link to the accepted version only: no clause text, hash or personal address.
      expect(body).toContain(`https://app.example.test/policies/beta-agreement/${BETA_AGREEMENT_VERSION}`);
      expect(body).toContain("查看你同意的版本全文");
      expect(body).not.toContain(betaAgreementTextSha256());
      expect(body).not.toContain(betaAgreement.operator.email);
      expect(body).not.toContain("SHA-256");
      expect(body).not.toContain("CANARY");
      expect(body).not.toContain(otherOwner.email);
      expect(body).not.toContain("attacker@example.test");
    }
    expect(mail.text.length).toBeLessThan(1000);
    expect(mail.html.length).toBeLessThan(2500);
    for (const section of betaAgreement.sections) {
      for (const item of section.items) {
        expect(mail.text).not.toContain(item);
        expect(mail.html).not.toContain(item);
      }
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
    const started = Date.now();
    await runDeferred();
    // The second call waits a moment first.
    expect(Date.now() - started).toBeGreaterThanOrEqual(POLICY_CONSENT_COPY_RETRY_DELAY_MS - 50);

    expect(provider).toHaveBeenCalledTimes(POLICY_CONSENT_COPY_MAX_ATTEMPTS);
    expect(sent).toHaveLength(0);
    const consent = await db.userPolicyConsent.findFirstOrThrow({ where: { userId: owner.id, vendorId: vendor.id } });
    expect(await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } })).toMatchObject({ status: "failed", attemptCount: 2, lastErrorCode: "provider_rejected", sentAt: null });
    expect(await db.auditLog.count({ where: { targetId: consent.id, action: "policy_consent_copy_failed" } })).toBe(1);
    // No alert for one failed send: the job retries it first.
    expect(monitoring.capture).not.toHaveBeenCalled();
    // The gate is open: the acceptance itself stands.
    expect(await db.userPolicyConsent.count({ where: { vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION } })).toBe(1);

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION })).resolves.toEqual({ status: "already_handled" });
    expect(provider).toHaveBeenCalledTimes(POLICY_CONSENT_COPY_MAX_ATTEMPTS);
  });

  it("names no vendor while the login address is unverified, and opens with what to do if it was not you", async () => {
    const vendor = await createVendor("攻擊者填的名稱 https://evil.example");
    const owner = await createUser("Unverified");
    await addOwner(vendor.id, owner.id);
    await signIn(owner.id, vendor.id);

    await expect(outcome(() => acceptBetaAgreementAction(acceptForm(vendor.id)))).resolves.toBe("redirect:/dashboard");
    await runDeferred();

    expect(sent).toHaveLength(1);
    const mail = sent[0]!;
    expect(mail.text.split("\n")[0]).toBe("如果這不是你本人的操作，請忽略這封信，並到客服頁聯絡我們：https://app.example.test/support");
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain("乙方（商家）");
      expect(body).toContain("你的商家帳號");
      expect(body).not.toContain("攻擊者填的名稱");
      expect(body).not.toContain("evil.example");
      expect(body).toContain(owner.email);
    }
  });

  it("keeps a typed vendor name on one line in the text and escaped in the HTML", async () => {
    const vendor = await createVendor("合成<script>alert(1)</script>\n版本：偽造-1\r\n同意時間：偽造\u0007\u2028尾");
    const owner = await createUser("Escape", { emailVerifiedAt: new Date() });
    await addOwner(vendor.id, owner.id);
    await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION }, db, noSleep)).resolves.toEqual({ status: "sent" });
    const mail = sent[0]!;
    const lines = mail.text.split("\n");
    expect(lines).toContain("乙方（商家）：合成<script>alert(1)</script> 版本：偽造-1 同意時間：偽造 尾");
    expect(lines.filter((line) => line.startsWith("版本："))).toEqual([`版本：${BETA_AGREEMENT_VERSION}`]);
    expect(lines.filter((line) => line.startsWith("同意時間："))).toHaveLength(1);
    expect(mail.text).not.toMatch(/[\u0007\u2028\r]/u);
    expect(mail.html).toContain("合成&lt;script&gt;alert(1)&lt;/script&gt; 版本：偽造-1");
    expect(mail.html).not.toContain("<script>");
  });

  it("leaves a 409 on the idempotency key to the job as uncertain, and waits before retrying a 429", async () => {
    const vendor = await createVendor("409 商家");
    const owner = await createUser("Conflict");
    await addOwner(vendor.id, owner.id);
    const consent = await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
    providerFailures.push(429, 409);

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION }, db, noSleep)).resolves.toEqual({ status: "failed", errorCode: "uncertain" });
    expect(provider).toHaveBeenCalledTimes(2);
    expect(noSleep).toHaveBeenCalledTimes(1);
    expect(noSleep).toHaveBeenCalledWith(POLICY_CONSENT_COPY_RETRY_DELAY_MS);
    // Not recorded as sent: whether the earlier call went out is unknown.
    expect(await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } })).toMatchObject({ status: "failed", attemptCount: 2, lastErrorCode: "uncertain", providerMessageId: null, sentAt: null });
    expect(monitoring.capture).not.toHaveBeenCalled();

    // The job asks again under the same key; the provider answers it once.
    await expect(retryPolicyConsentCopies({ sleep: noSleep })).resolves.toMatchObject({ sent: 1, failed: 0, exhausted: 0 });
    expect(sent.map((mail) => mail.to)).toEqual([owner.email]);
    expect(idempotencyKeys).toEqual([`policy-consent-copy:${consent.id}`]);
    expect(await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } })).toMatchObject({ status: "sent", retryCount: 1, lastErrorCode: null, sentAt: expect.any(Date) });
  });

  it("does not call the provider a second time in the same send after a 409", async () => {
    const vendor = await createVendor("409 首次商家");
    const owner = await createUser("ConflictFirst");
    await addOwner(vendor.id, owner.id);
    await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
    providerFailures.push(409);

    await expect(sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION }, db, noSleep)).resolves.toEqual({ status: "failed", errorCode: "uncertain" });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it("never fails the caller when scheduling fails", async () => {
    state.afterThrows = true;
    expect(() => scheduleBetaAgreementCopy({ userId: "u", vendorId: "v", agreementVersion: BETA_AGREEMENT_VERSION })).not.toThrow();
    expect(() => scheduleRegistrationPolicyConsentCopies("u")).not.toThrow();
    expect(monitoring.capture).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(monitoring.capture.mock.calls)).not.toMatch(/"u"|"v"/u);

    // The acceptance itself still completes and is recorded.
    const vendor = await createVendor("排程失敗商家");
    const owner = await createUser("ScheduleFail");
    await addOwner(vendor.id, owner.id);
    await signIn(owner.id, vendor.id);
    await expect(outcome(() => acceptBetaAgreementAction(acceptForm(vendor.id)))).resolves.toBe("redirect:/dashboard");
    expect(await db.userPolicyConsent.count({ where: { vendorId: vendor.id } })).toBe(1);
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

  it("keeps the verification when the copy hook throws", async () => {
    const user = await createUser("HookThrows", { emailVerifiedAt: null });
    const { token } = createMerchantEmailVerificationToken({ userId: user.id, email: user.email });
    await expect(confirmMerchantEmailVerification(token, new Date(), { onVerified: () => { throw new Error("synthetic hook failure"); } })).resolves.toEqual({ status: "verified" });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("sends the copy when a completed password reset is what verifies the address", async () => {
    const versions = merchantRegistrationPolicyVersions();
    const vendor = await createVendor("重設商家");
    const user = await createUser("Reset", { emailVerifiedAt: null });
    await db.userPolicyConsent.create({ data: { userId: user.id, vendorId: vendor.id, context: "merchant_registration", termsVersion: versions.termsVersion, privacyVersion: versions.privacyVersion } });
    const reset = await createPasswordResetToken({ email: user.email });

    await expect(consumePasswordResetToken(reset!.token, "synthetic-new-password-123")).resolves.toMatchObject({ ok: true });
    await runDeferred();

    const copies = sent.filter((mail) => mail.subject === "CelebrateDeal｜你已同意的使用條款與隱私通知版本");
    expect(copies.map((mail) => mail.to)).toEqual([user.email]);
    // A second reset sends nothing more.
    const again = await createPasswordResetToken({ email: user.email });
    await expect(consumePasswordResetToken(again!.token, "synthetic-new-password-456")).resolves.toMatchObject({ ok: true });
    await runDeferred();
    expect(sent.filter((mail) => mail.subject === "CelebrateDeal｜你已同意的使用條款與隱私通知版本")).toHaveLength(1);
  });

  it("sends no copy of an old consent when an account verified earlier resets its password", async () => {
    const versions = merchantRegistrationPolicyVersions();
    const vendor = await createVendor("已驗證重設商家");
    // Verified long ago; its consent predates copies, so it has no copy row.
    const user = await createUser("ResetVerified", { emailVerifiedAt: new Date(Date.now() - 30 * 24 * 60 * MINUTE) });
    const consent = await db.userPolicyConsent.create({ data: { userId: user.id, vendorId: vendor.id, context: "merchant_registration", termsVersion: versions.termsVersion, privacyVersion: versions.privacyVersion } });
    const reset = await createPasswordResetToken({ email: user.email });

    await expect(consumePasswordResetToken(reset!.token, "synthetic-new-password-123")).resolves.toMatchObject({ ok: true });
    expect(state.deferred).toHaveLength(0);
    await runDeferred();

    expect(provider).not.toHaveBeenCalled();
    expect(await db.policyConsentCopyEmail.count({ where: { consentId: consent.id } })).toBe(0);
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

  /** An existing account (owner of its own workspace, with a registration consent and no copy yet) signed in and invited to another vendor. */
  async function inviteExistingAccount(label: string, emailVerifiedAt: Date | null) {
    const versions = merchantRegistrationPolicyVersions();
    const vendor = await createVendor(`${label} 邀請方`);
    const inviter = await createUser(`${label}Inviter`, { emailVerifiedAt: new Date() });
    await addOwner(vendor.id, inviter.id);
    const home = await createVendor(`${label} 自家`);
    const invitee = await createUser(label, { emailVerifiedAt });
    await addOwner(home.id, invitee.id);
    const consent = await db.userPolicyConsent.create({ data: { userId: invitee.id, vendorId: home.id, context: "merchant_registration", termsVersion: versions.termsVersion, privacyVersion: versions.privacyVersion } });
    const invitation = await createVendorMemberInvitation(db, { vendorId: vendor.id, invitedByUserId: inviter.id, email: invitee.email, name: label, role: "support" });
    await signIn(invitee.id, home.id);
    const form = new FormData();
    form.set("token", invitation.token);
    sent.length = 0;
    provider.mockClear();
    return { invitee, consent, form };
  }

  it("sends no copy of an old consent when an account verified earlier accepts an invitation", async () => {
    const { consent, form } = await inviteExistingAccount("InviteVerified", new Date(Date.now() - 30 * 24 * 60 * MINUTE));

    await expect(outcome(() => acceptVendorMemberInvitationAction(form))).resolves.toBe("redirect:/dashboard");
    expect(state.deferred).toHaveLength(0);
    await runDeferred();

    expect(provider).not.toHaveBeenCalled();
    expect(await db.policyConsentCopyEmail.count({ where: { consentId: consent.id } })).toBe(0);
  });

  it("sends exactly one copy when accepting an invitation is what verifies an existing account", async () => {
    const { invitee, consent, form } = await inviteExistingAccount("InviteUnverified", null);

    await expect(outcome(() => acceptVendorMemberInvitationAction(form))).resolves.toBe("redirect:/dashboard");
    await runDeferred();

    expect((await db.user.findUniqueOrThrow({ where: { id: invitee.id } })).emailVerifiedAt).toBeInstanceOf(Date);
    const copies = sent.filter((mail) => mail.subject === "CelebrateDeal｜你已同意的使用條款與隱私通知版本");
    expect(copies.map((mail) => mail.to)).toEqual([invitee.email]);
    expect(await db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId: consent.id } })).toMatchObject({ status: "sent" });
  });
});

describe("retry pass of the email-deliveries job", () => {
  async function failedCopy(label: string, status = 503) {
    const vendor = await createVendor(`重寄 ${label}`);
    const owner = await createUser(label);
    await addOwner(vendor.id, owner.id);
    const consent = await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
    providerFailures.push(status, status);
    await sendBetaAgreementCopy({ userId: owner.id, vendorId: vendor.id, agreementVersion: BETA_AGREEMENT_VERSION }, db, noSleep);
    providerFailures.length = 0;
    provider.mockClear();
    return { consent, owner };
  }

  const copyOf = (consentId: string) => db.policyConsentCopyEmail.findUniqueOrThrow({ where: { consentId } });

  it("sends a failed copy again under the same idempotency key", async () => {
    const { consent, owner } = await failedCopy("RetryOk");
    const summary = await retryPolicyConsentCopies({ sleep: noSleep });
    expect(summary).toMatchObject({ skipped: false, sent: 1, failed: 0, exhausted: 0 });
    expect(sent.map((mail) => mail.to)).toEqual([owner.email]);
    expect(idempotencyKeys).toEqual([`policy-consent-copy:${consent.id}`]);
    expect(await copyOf(consent.id)).toMatchObject({ status: "sent", retryCount: 1, attemptCount: 3, exhaustedAt: null });
    expect(await db.auditLog.findFirst({ where: { targetId: consent.id, action: "policy_consent_copy_sent" } })).toMatchObject({ after: expect.objectContaining({ retry: 1 }) });
    // Nothing is left to do.
    await expect(retryPolicyConsentCopies({ sleep: noSleep })).resolves.toMatchObject({ sent: 0 });
    expect(sent).toHaveLength(1);
  });

  it("picks up a copy left in sending only after 15 minutes", async () => {
    const vendor = await createVendor("卡住商家");
    const owner = await createUser("Stuck");
    await addOwner(vendor.id, owner.id);
    const consent = await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: BETA_AGREEMENT_CONTEXT, agreementVersion: BETA_AGREEMENT_VERSION } });
    // As if the after-response send died between its claim and the provider call.
    await db.policyConsentCopyEmail.create({ data: { consentId: consent.id, status: "sending", recipientMaskedEmail: "c***@example.test" } });

    await expect(retryPolicyConsentCopies({ sleep: noSleep, now: new Date(Date.now() + 10 * MINUTE) })).resolves.toMatchObject({ examined: 0 });
    expect(provider).not.toHaveBeenCalled();
    await retryPolicyConsentCopies({ sleep: noSleep, now: new Date(Date.now() + 16 * MINUTE) });
    expect(sent.map((mail) => mail.to)).toEqual([owner.email]);
    expect(await copyOf(consent.id)).toMatchObject({ status: "sent", retryCount: 1 });
  });

  it("stops after three rounds with exactly one alert", async () => {
    const { consent } = await failedCopy("RetryFail");
    for (let round = 1; round <= POLICY_CONSENT_COPY_MAX_RETRIES + 2; round += 1) {
      providerFailures.push(503, 503);
      await retryPolicyConsentCopies({ sleep: noSleep });
      providerFailures.length = 0;
    }
    expect(sent).toHaveLength(0);
    expect(provider).toHaveBeenCalledTimes(POLICY_CONSENT_COPY_MAX_RETRIES * POLICY_CONSENT_COPY_MAX_ATTEMPTS);
    expect(await copyOf(consent.id)).toMatchObject({ status: "failed", retryCount: POLICY_CONSENT_COPY_MAX_RETRIES, exhaustedAt: expect.any(Date) });
    const alerts = monitoring.capture.mock.calls.filter(([, context]) => (context as { operation?: string }).operation === "retry_exhausted");
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain(consent.id);
    expect(await db.auditLog.count({ where: { targetId: consent.id, action: "policy_consent_copy_exhausted" } })).toBe(1);
  });

  it("does not resend once the provider's idempotency window may have passed", async () => {
    const { consent } = await failedCopy("TooOld");
    await expect(retryPolicyConsentCopies({ sleep: noSleep, now: new Date(Date.now() + 24 * 60 * MINUTE) })).resolves.toMatchObject({ sent: 0, exhausted: 1 });
    expect(provider).not.toHaveBeenCalled();
    expect(await copyOf(consent.id)).toMatchObject({ exhaustedAt: expect.any(Date) });
  });

  it("lets only one of two overlapping rounds send a row", async () => {
    const { consent } = await failedCopy("Overlap");
    const [a, b] = await Promise.all([retryPolicyConsentCopies({ sleep: noSleep }), retryPolicyConsentCopies({ sleep: noSleep })]);
    expect(a.sent + b.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await copyOf(consent.id)).toMatchObject({ status: "sent", retryCount: 1 });
  });

  it("does nothing and alerts nothing while the mail provider is not configured", async () => {
    const { consent } = await failedCopy("NoProvider");
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(retryPolicyConsentCopies({ sleep: noSleep })).resolves.toEqual({ skipped: true, examined: 0, sent: 0, failed: 0, exhausted: 0 });
    expect(provider).not.toHaveBeenCalled();
    expect(monitoring.capture).not.toHaveBeenCalled();
    expect(await copyOf(consent.id)).toMatchObject({ status: "failed", retryCount: 0 });
  });
});

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BETA_AGREEMENT_VERSION } from "@/lib/beta-agreement-content";

// A9-b (SEC-02): merchant owners and accountants without a factor are held at
// /mfa/setup while MFA_ENROLLMENT_ENFORCED=true. Real PostgreSQL and the real
// session lookup in @/lib/auth; only cookies, request headers, CSRF and the
// rate limiter are synthetic.
const jar = vi.hoisted(() => ({ cookies: new Map<string, string>(), headers: new Map<string, string>() }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (jar.cookies.has(name) ? { name, value: jar.cookies.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.cookies.set(name, value); },
    delete: (name: string) => { jar.cookies.delete(name); },
  })),
  headers: vi.fn(async () => new Headers([...jar.headers.entries()])),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/csrf", () => ({
  CSRF_FIELD_NAME: "csrfToken",
  assertServerActionSecurity: vi.fn(async () => undefined),
  verifyCsrfToken: vi.fn(async () => true),
  getCsrfToken: vi.fn(async () => "synthetic-csrf"),
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));

import { getCurrentAuth, requireAuth, requireVendorContext, requireVendorFinance, requireVendorOwner } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { AUTH_COOKIE } from "@/lib/session-cookie";
import { MFA_SETUP_COOKIE, parsePendingMfaSetup, totpCodeForTimestamp } from "@/lib/mfa";
import { completeMfaEnrollment, confirmMfaEnrollmentEmailCode, requestMfaEnrollmentEmailCode, startMfaEnrollment } from "@/lib/mfa-enrollment";
import { mfaEnrollmentCodeFrom, stubResendMailbox } from "@/test/resend-mailbox";
import { MFA_ENROLLMENT_ENFORCED_ENV, REQUEST_PATH_HEADER } from "@/lib/mfa-enrollment-enforcement";
import { deactivateVendorMemberAction } from "@/app/actions/vendor-member-actions";
import { switchFromMfaEnrollmentGateAction } from "@/app/actions/auth-security-actions";
import { GET as exportElectronicInvoices } from "@/app/(app)/billing/electronic-invoices/export/route";
import { POST as presignImage } from "@/app/api/media/images/presign/route";
import { POST as productUpsert } from "@/app/api/products/upsert/route";
import HomePage from "@/app/page";

const db = getDb();
const origin = "http://127.0.0.1:3000";
const vendorIds: string[] = [];
const userIds: string[] = [];
const GATE = "/mfa/setup?reason=enrollment_required";

// Synthetic values only (the enrolment case encrypts a factor secret derived from CSRF_SECRET).
let mailbox: ReturnType<typeof stubResendMailbox>;
function stubBaseEnv() {
  vi.stubEnv("CELEBRATEDEAL_MEDIA_ORIGIN", "http://127.0.0.1:9");
  vi.stubEnv("CSRF_SECRET", "synthetic-a9b-csrf-secret-32-bytes-or-more");
  // A9-b ② (SEC-01): enrolment first verifies an e-mailed code; Resend is an in-memory stub.
  mailbox = stubResendMailbox();
}

/** A9-b ② (SEC-01): the held member proves the login mailbox in this session before enrolling. */
async function verifyEnrollmentEmail(email: string) {
  await expect(startMfaEnrollment(new FormData())).resolves.toEqual({ destination: "/mfa/setup", error: "mfa_email_required" });
  await expect(requestMfaEnrollmentEmailCode(new FormData())).resolves.toEqual({ destination: "/mfa/setup", query: "updated=mfa_email_sent" });
  const mail = mailbox.mails.filter((item) => item.to === email).at(-1)!;
  const form = new FormData();
  form.set("emailCode", mfaEnrollmentCodeFrom(mail));
  await expect(confirmMfaEnrollmentEmailCode(form)).resolves.toEqual({ destination: "/mfa/setup", query: "updated=mfa_email_verified" });
}

beforeAll(() => {
  stubBaseEnv();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  stubBaseEnv();
  jar.cookies.clear();
  jar.headers.clear();
  await db.auditLog.deleteMany({ where: { OR: [{ vendorId: { in: vendorIds } }, { actorId: { in: userIds } }] } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
  await db.user.deleteMany({ where: { id: { in: userIds.splice(0) } } });
});
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

function enforce(value: string | undefined) {
  vi.stubEnv(MFA_ENROLLMENT_ENFORCED_ENV, value);
}

async function createVendor(label: string, options: { suspended?: boolean } = {}) {
  const key = randomUUID();
  const vendor = await db.vendor.create({
    data: {
      name: `Enrol ${label}`,
      slug: `enrol-${label}-${key}`,
      email: `enrol-${key}@example.test`,
      ...(options.suspended ? { suspendedAt: new Date(), suspendedReason: "Synthetic suspension" } : {}),
    },
  });
  vendorIds.push(vendor.id);
  return vendor;
}

async function createUser(label: string, options: { factor?: boolean; platformRole?: string } = {}) {
  const key = randomUUID();
  const user = await db.user.create({
    data: { name: label, email: `enrol-${label}-${key}@example.test`, passwordHash: "synthetic-only", platformRole: options.platformRole ?? "none" },
  });
  userIds.push(user.id);
  if (options.factor) await db.userMfaFactor.create({ data: { userId: user.id, secretEncrypted: "synthetic-not-decrypted" } });
  return user;
}

async function addMember(vendorId: string, userId: string, role: string) {
  const member = await db.vendorMember.create({ data: { vendorId, userId, role, status: "active" } });
  // The 封測合作協議 gate is covered elsewhere (beta-agreement.db.test.ts).
  if (role === "owner") {
    await db.userPolicyConsent.create({ data: { userId, vendorId, context: "beta_agreement", agreementVersion: BETA_AGREEMENT_VERSION } });
  }
  return member;
}

async function signIn(userId: string, vendorId: string | null, mfaVerifiedAt: Date | null = null) {
  const token = randomBytes(32).toString("base64url");
  const session = await db.userSession.create({
    data: { userId, vendorId, tokenHash: createHash("sha256").update(token).digest("hex"), mfaVerifiedAt, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  jar.cookies.set(AUTH_COOKIE, token);
  return session;
}

/** A tenant with one member of `role`; the member has a verified factor when `factor` is set. */
async function memberSession(role: string, factor: boolean) {
  const vendor = await createVendor(role);
  if (role !== "owner") await addMember(vendor.id, (await createUser("founder", { factor: true })).id, "owner");
  const user = await createUser(role, { factor });
  const member = await addMember(vendor.id, user.id, role);
  await signIn(user.id, vendor.id, factor ? new Date() : null);
  return { vendor, user, member };
}

async function outcome(run: () => Promise<unknown>) {
  try {
    await run();
    return "allowed";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function jsonRequest(path: string, body: unknown) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: { origin, "x-celebratedeal-client": "web", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function formRequest(path: string, fields: Record<string, string>) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: { origin, "x-celebratedeal-client": "web", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

const ROLES = ["owner", "accountant", "admin", "support"] as const;
const HELD_ROLES = new Set(["owner", "accountant"]);

describe("MFA_ENROLLMENT_ENFORCED matrix: flag x role x factor (requireVendorContext)", () => {
  const cases = (["off", "on"] as const).flatMap((flag) => ROLES.flatMap((role) => [false, true].map((factor) => [flag, role, factor] as const)));

  it.each(cases)("flag %s, role %s, factor %s", async (flag, role, factor) => {
    enforce(flag === "on" ? "true" : undefined);
    const { vendor, member } = await memberSession(role, factor);
    const held = flag === "on" && HELD_ROLES.has(role) && !factor;

    const result = await outcome(() => requireVendorContext("/orders?status=paid"));
    expect(result).toBe(held ? `redirect:${GATE}&next=%2Forders%3Fstatus%3Dpaid` : "allowed");

    const auth = await getCurrentAuth();
    expect(auth?.mfaEnrollmentRequired).toBe(held);
    expect(auth?.vendor?.id ?? null).toBe(held ? null : vendor.id);
    expect(auth?.member?.id ?? null).toBe(held ? null : member.id);
    expect(auth?.mfaEnrollmentPending).toEqual(held ? { vendorId: vendor.id, role } : null);
  });

  it.each(["", "false", "FALSE", " false "])("treats %j as off: owners without a factor keep the back office", async (value) => {
    enforce(value);
    const { vendor } = await memberSession("owner", false);
    await expect(requireVendorContext()).resolves.toMatchObject({ vendor: { id: vendor.id } });
  });

  it.each(["yes", "1", "on", "enforce"])("treats the invalid value %j as off at run time (preflight fails it)", async (value) => {
    enforce(value);
    const { vendor } = await memberSession("accountant", false);
    await expect(requireVendorContext()).resolves.toMatchObject({ vendor: { id: vendor.id } });
  });
});

describe("enforced enrolment cannot be bypassed", () => {
  it("every merchant guard sends a held owner to setup, and requireVendorOwner does too", async () => {
    enforce("true");
    await memberSession("owner", false);
    await expect(requireVendorFinance("/billing/usage")).rejects.toThrow(`redirect:${GATE}&next=%2Fbilling%2Fusage`);
    await expect(requireVendorOwner()).rejects.toThrow(`redirect:${GATE}`);
  });

  it("a Server Action stops before writing: the owner cannot deactivate a member", async () => {
    enforce("true");
    const { vendor } = await memberSession("owner", false);
    const otherUser = await createUser("support-target", { factor: false });
    const target = await addMember(vendor.id, otherUser.id, "support");
    const form = new FormData();
    form.set("id", target.id);
    form.set("confirmation", otherUser.email);

    await expect(deactivateVendorMemberAction(form)).rejects.toThrow(/^redirect:\/mfa\/setup\?reason=enrollment_required/u);
    expect((await db.vendorMember.findUniqueOrThrow({ where: { id: target.id } })).status).toBe("active");
  });

  it("a finance export route stops before reading buyer data for a held accountant", async () => {
    enforce("true");
    await memberSession("accountant", false);
    await expect(exportElectronicInvoices(new Request("https://app.example.test/billing/electronic-invoices/export"))).rejects.toThrow(`redirect:${GATE}&next=%2Fbilling%2Felectronic-invoices%2Fexport`);
  });

  it("requireMerchantApiActor answers 403 MFA_ENROLLMENT_REQUIRED", async () => {
    enforce("true");
    const { vendor } = await memberSession("owner", false);
    const response = await presignImage(jsonRequest("/api/media/images/presign", { fileName: "a.png", mimeType: "image/png", sizeBytes: 10 }));
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await expect(response.json()).resolves.toEqual({ error: { code: "MFA_ENROLLMENT_REQUIRED" } });
    expect(await db.imageAsset.count({ where: { vendorId: vendor.id } })).toBe(0);
  });

  it("a route that reads getCurrentAuth directly gets no vendor and writes nothing", async () => {
    enforce("true");
    const { vendor } = await memberSession("owner", false);
    const send = () => productUpsert(formRequest("/api/products/upsert", { csrfToken: "synthetic-csrf", name: "" }));
    const held = await send();
    expect(held.status).toBe(403);
    await expect(held.json()).resolves.toMatchObject({ error: "not_found" });
    expect(await db.product.count({ where: { vendorId: vendor.id } })).toBe(0);

    // Control: with the flag off the same owner passes authorization and reaches validation.
    enforce("false");
    expect((await send()).status).not.toBe(403);
  });

  it("the home page sends a held member to setup instead of the login page", async () => {
    enforce("true");
    await memberSession("accountant", false);
    await expect(HomePage()).rejects.toThrow(`redirect:${GATE}`);
  });
});

describe("return path", () => {
  it("uses the page the proxy recorded when the guard has no path of its own", async () => {
    enforce("true");
    await memberSession("owner", false);
    jar.headers.set(REQUEST_PATH_HEADER, "/lives/live_1/analytics?tab=chat");
    await expect(requireVendorContext()).rejects.toThrow(`redirect:${GATE}&next=%2Flives%2Flive_1%2Fanalytics%3Ftab%3Dchat`);
  });

  it.each(["//evil.example/x", "https://evil.example/", "/mfa/setup?reason=enrollment_required", "/api/products/upsert", "javascript:alert(1)"])(
    "ignores an unsafe or looping recorded path %j",
    async (value) => {
      enforce("true");
      await memberSession("owner", false);
      jar.headers.set(REQUEST_PATH_HEADER, value);
      await expect(requireVendorContext()).rejects.toThrow(new RegExp(`^redirect:${GATE.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"));
    },
  );
});

describe("cross-tenant: the hold follows the selected membership", () => {
  it("an owner of A who is admin of B is held at A and works normally at B", async () => {
    enforce("true");
    const vendorA = await createVendor("a");
    const vendorB = await createVendor("b");
    await addMember(vendorB.id, (await createUser("b-founder", { factor: true })).id, "owner");
    const user = await createUser("dual");
    await addMember(vendorA.id, user.id, "owner");
    const adminB = await addMember(vendorB.id, user.id, "admin");

    await signIn(user.id, vendorA.id);
    await expect(requireVendorContext("/dashboard")).rejects.toThrow(`redirect:${GATE}&next=%2Fdashboard`);

    await signIn(user.id, vendorB.id);
    const { auth, vendor } = await requireVendorContext("/dashboard");
    expect(vendor.id).toBe(vendorB.id);
    expect(auth.member?.id).toBe(adminB.id);
    expect(auth.mfaEnrollmentRequired).toBe(false);
  });

  it("holding vendor A's owner leaves vendor B's members untouched", async () => {
    enforce("true");
    const vendorA = await createVendor("a");
    const vendorB = await createVendor("b");
    const ownerA = await createUser("owner-a");
    await addMember(vendorA.id, ownerA.id, "owner");
    const ownerB = await createUser("owner-b", { factor: true });
    await addMember(vendorB.id, ownerB.id, "owner");
    const adminB = await createUser("admin-b");
    await addMember(vendorB.id, adminB.id, "admin");

    await signIn(ownerA.id, vendorA.id);
    await expect(requireVendorContext()).rejects.toThrow(/^redirect:\/mfa\/setup/u);

    await signIn(ownerB.id, vendorB.id, new Date());
    await expect(requireVendorContext()).resolves.toMatchObject({ vendor: { id: vendorB.id } });
    await signIn(adminB.id, vendorB.id);
    await expect(requireVendorContext()).resolves.toMatchObject({ vendor: { id: vendorB.id } });
  });
});

describe("accounts outside the scope", () => {
  it("a platform administrator who is also an owner without a factor is held at that vendor too (MINOR-1)", async () => {
    enforce("true");
    const vendor = await createVendor("platform");
    const admin = await createUser("platform-admin", { platformRole: "platform_admin" });
    await addMember(vendor.id, admin.id, "owner");
    await signIn(admin.id, vendor.id);
    const auth = await getCurrentAuth();
    expect(auth?.mfaEnrollmentRequired).toBe(true);
    expect(auth?.vendor).toBeNull();
    expect(auth?.isPlatformAdmin).toBe(true);
    await expect(requireVendorContext("/orders")).rejects.toThrow(`redirect:${GATE}&next=%2Forders`);
    // Setup stays reachable and is where a platform administrator manages its factor.
    await expect(requireAuth()).resolves.toMatchObject({ mfaEnrollmentRequired: true });
    await verifyEnrollmentEmail(admin.email);
    await expect(startMfaEnrollment(new FormData())).resolves.toEqual({ destination: "/mfa/setup", updated: "mfa_started" });
  });

  it("a platform administrator with a factor keeps the vendor context", async () => {
    enforce("true");
    const vendor = await createVendor("platform-enrolled");
    const admin = await createUser("platform-admin", { platformRole: "platform_admin", factor: true });
    await addMember(vendor.id, admin.id, "owner");
    await signIn(admin.id, vendor.id, new Date());
    await expect(requireVendorContext()).resolves.toMatchObject({ vendor: { id: vendor.id } });
  });

  it("a member of a suspended vendor still lands on the suspended page", async () => {
    enforce("true");
    const vendor = await createVendor("suspended", { suspended: true });
    const owner = await createUser("suspended-owner");
    await addMember(vendor.id, owner.id, "owner");
    await signIn(owner.id, vendor.id);
    await expect(requireVendorContext()).rejects.toThrow("redirect:/vendor-suspended");
    expect((await getCurrentAuth())?.mfaEnrollmentRequired).toBe(false);
  });

  it("a partner-only account keeps the partner portal", async () => {
    enforce("true");
    const vendor = await createVendor("partner");
    await addMember(vendor.id, (await createUser("partner-founder", { factor: true })).id, "owner");
    const partner = await createUser("partner");
    await addMember(vendor.id, partner.id, "partner");
    await signIn(partner.id, vendor.id);
    const auth = await getCurrentAuth();
    expect(auth?.mfaEnrollmentRequired).toBe(false);
    expect(auth?.partnerPortalOnly).toBe(true);
  });
});

describe("enrolment itself is never held", () => {
  it("a held accountant enrols on /mfa/setup, the audit entry names the vendor, and the back office opens afterwards", async () => {
    enforce("true");
    const { vendor, user } = await memberSession("accountant", false);

    // The setup page and its POST routes only need requireAuth.
    await expect(requireAuth({ nextPath: "/billing/usage" })).resolves.toMatchObject({ mfaEnrollmentRequired: true });
    await verifyEnrollmentEmail(user.email);
    await expect(startMfaEnrollment(new FormData())).resolves.toEqual({ destination: "/mfa/setup", updated: "mfa_started" });
    const pending = parsePendingMfaSetup(jar.cookies.get(MFA_SETUP_COOKIE));
    expect(pending?.userId).toBe(user.id);

    const form = new FormData();
    form.set("code", totpCodeForTimestamp(pending!.secret));
    await expect(completeMfaEnrollment(form)).resolves.toEqual({ ok: true, destination: "/mfa/setup" });

    const audit = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "mfa_enabled" } });
    expect(audit.vendorId).toBe(vendor.id);
    expect(audit.actorLabel).toBe("accountant");

    const { auth, vendor: context } = await requireVendorContext("/billing/usage");
    expect(context.id).toBe(vendor.id);
    expect(auth.mfaEnrollmentRequired).toBe(false);
  });

  it("an enrolled owner whose session is not yet verified still goes to /mfa/verify as before", async () => {
    enforce("true");
    const vendor = await createVendor("unverified");
    const owner = await createUser("owner", { factor: true });
    await addMember(vendor.id, owner.id, "owner");
    await signIn(owner.id, vendor.id, null);
    await expect(requireVendorContext("/orders")).rejects.toThrow("redirect:/mfa/verify?next=%2Forders");
  });
});

describe("switching vendor from the enrolment gate (MINOR-2)", () => {
  async function dualAccount() {
    const vendorA = await createVendor("held");
    const vendorB = await createVendor("admin");
    const vendorC = await createVendor("accountant");
    for (const vendor of [vendorB, vendorC]) await addMember(vendor.id, (await createUser("founder", { factor: true })).id, "owner");
    const user = await createUser("dual");
    await addMember(vendorA.id, user.id, "owner");
    await addMember(vendorB.id, user.id, "admin");
    await addMember(vendorC.id, user.id, "accountant");
    const session = await signIn(user.id, vendorA.id);
    return { vendorA, vendorB, vendorC, user, session };
  }

  function switchForm(vendorId: string) {
    const form = new FormData();
    form.set("vendorId", vendorId);
    return form;
  }

  it("moves this session to a vendor where the account is not held and records the switch there", async () => {
    enforce("true");
    const { vendorB, user, session } = await dualAccount();
    await expect(switchFromMfaEnrollmentGateAction(switchForm(vendorB.id))).rejects.toThrow("redirect:/dashboard");
    expect((await db.userSession.findUniqueOrThrow({ where: { id: session.id } })).vendorId).toBe(vendorB.id);
    await expect(requireVendorContext()).resolves.toMatchObject({ vendor: { id: vendorB.id } });
    const audit = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "session_vendor_switched" } });
    expect(audit.vendorId).toBe(vendorB.id);
    expect(audit.before).toEqual({ from: "mfa_enrollment_required" });
  });

  it("refuses a target where the account would be held too, re-checked in the transaction", async () => {
    enforce("true");
    const { vendorA, vendorC, session } = await dualAccount();
    await expect(switchFromMfaEnrollmentGateAction(switchForm(vendorC.id))).rejects.toThrow(`redirect:${GATE}`);
    expect((await db.userSession.findUniqueOrThrow({ where: { id: session.id } })).vendorId).toBe(vendorA.id);
  });

  it("refuses a vendor the user does not belong to (another tenant)", async () => {
    enforce("true");
    const { vendorA, session } = await dualAccount();
    const foreign = await createVendor("foreign");
    await addMember(foreign.id, (await createUser("foreign-owner", { factor: true })).id, "owner");
    await expect(switchFromMfaEnrollmentGateAction(switchForm(foreign.id))).rejects.toThrow(`redirect:${GATE}`);
    expect((await db.userSession.findUniqueOrThrow({ where: { id: session.id } })).vendorId).toBe(vendorA.id);
    expect(await db.auditLog.count({ where: { vendorId: foreign.id, action: "session_vendor_switched" } })).toBe(0);
  });

  it("refuses a suspended vendor and a deactivated membership", async () => {
    enforce("true");
    const { vendorA, user, session } = await dualAccount();
    const suspended = await createVendor("suspended-target", { suspended: true });
    await addMember(suspended.id, user.id, "admin");
    const left = await createVendor("left");
    await db.vendorMember.create({ data: { vendorId: left.id, userId: user.id, role: "admin", status: "inactive", deactivatedAt: new Date() } });
    for (const target of [suspended.id, left.id]) {
      await expect(switchFromMfaEnrollmentGateAction(switchForm(target))).rejects.toThrow(`redirect:${GATE}`);
    }
    expect((await db.userSession.findUniqueOrThrow({ where: { id: session.id } })).vendorId).toBe(vendorA.id);
  });

  it("is not a general vendor switcher: an account that is not held goes home", async () => {
    enforce("true");
    const { vendorB, session } = await dualAccount();
    enforce("false");
    await expect(switchFromMfaEnrollmentGateAction(switchForm(vendorB.id))).rejects.toThrow("redirect:/dashboard");
    // Redirected before any switch: the session keeps its vendor.
    expect((await db.userSession.findUniqueOrThrow({ where: { id: session.id } })).vendorId).not.toBe(vendorB.id);
  });
});

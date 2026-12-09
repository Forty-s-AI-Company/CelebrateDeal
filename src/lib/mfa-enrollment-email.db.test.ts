import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BETA_AGREEMENT_VERSION } from "@/lib/beta-agreement-content";

// A9-b ② (SEC-01 / F-169): an account without an MFA factor must type a code
// e-mailed to its login address, in the same sign-in, before it can enrol a
// factor; enrolment and removal e-mail the login address. Real PostgreSQL,
// the real session lookup in @/lib/auth and the real e-mail templates; only
// cookies, request headers, CSRF and the Resend HTTP API are synthetic.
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
// The login email change runs its request after the response (`after`); collect it so a test can await it.
const deferred = vi.hoisted(() => ({ tasks: [] as Promise<unknown>[] }));
vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  after: (task: () => unknown) => { deferred.tasks.push(Promise.resolve().then(task)); },
}));

import { requestAccountEmailChangeAction } from "@/app/actions/account-email-change-actions";
import {
  ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT,
  ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS,
  countAccountEmailCodeFailures,
} from "@/lib/account-email-code-failures";
import { ACCOUNT_LOCKS, ACCOUNT_RATE_LIMITS, accountRateLimitKeyHash } from "@/lib/account-rate-limit";
import { processAccountEmailChangeRequest } from "@/lib/account-email-change";
import { ACCOUNT_SECURITY_HOLD_STATUS, releaseAccountSecurityHold } from "@/lib/account-security-hold";
import { requireAuth, requireVendorContext } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { createMerchantEmailVerificationToken } from "@/lib/merchant-email-verification-token";
import { MFA_RECOVERY_COOKIE, MFA_SETUP_COOKIE, parsePendingMfaSetup, parseRecoveryCodes, serializePendingMfaSetup, totpCodeForTimestamp } from "@/lib/mfa";
import {
  completeMfaEnrollment,
  confirmMfaEnrollmentEmailCode,
  requestMfaEnrollmentEmailCode,
  startMfaEnrollment,
} from "@/lib/mfa-enrollment";
import {
  accountEmailCodeState,
  EMAIL_CHANGE_EMAIL_PURPOSE,
  MFA_ENROLLMENT_EMAIL_PURPOSE,
  mfaEnrollmentEmailCodeHash,
  mfaEnrollmentEmailState,
  sendMfaEnrollmentEmailCode,
  verifyAccountEmailCode,
  verifyMfaEnrollmentEmailCode,
  type AccountEmailCodePurpose,
} from "@/lib/mfa-enrollment-email";
import { MFA_ENROLLMENT_ENFORCED_ENV } from "@/lib/mfa-enrollment-enforcement";
import { hashPasswordAsync } from "@/lib/password";
import { consumePasswordResetToken, createPasswordResetToken } from "@/lib/password-reset";
import { AUTH_COOKIE } from "@/lib/session-cookie";
import { mfaEnrollmentCodeFrom, stubResendMailbox, type CapturedMail } from "@/test/resend-mailbox";

const db = getDb();
const vendorIds: string[] = [];
const userIds: string[] = [];
let mailbox: ReturnType<typeof stubResendMailbox>;

function stubBaseEnv() {
  vi.stubEnv("CELEBRATEDEAL_MEDIA_ORIGIN", "http://127.0.0.1:9");
  vi.stubEnv("CSRF_SECRET", "synthetic-a9b2-csrf-secret-32-bytes-or-more");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  mailbox = stubResendMailbox();
}

beforeAll(() => { stubBaseEnv(); });
beforeEach(() => { mailbox.mails.length = 0; mailbox.state.failNext = false; });
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  stubBaseEnv();
  jar.cookies.clear();
  jar.headers.clear();
  await Promise.allSettled(deferred.tasks.splice(0));
  const ids = userIds.splice(0);
  // Keys hash (user, session) or the user, so clear these scopes outright; DB test files run one at a time.
  await db.accountRateLimitBucket.deleteMany({ where: { scope: { in: ["mfa_enrollment_email_code", "account_email_change_request", "account_email_change_pair", "account_email_change_recipient", "account_email_code_failures", "account_email_code_lock", "account_email_code_daily_lock"] } } });
  await db.auditLog.deleteMany({ where: { OR: [{ vendorId: { in: vendorIds } }, { actorId: { in: ids } }, { targetId: { in: ids } }] } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
});
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function createVendor(label: string) {
  const key = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: `SEC-01 ${label}`, slug: `sec01-${label}-${key}`, email: `sec01-vendor-${key}@example.test` },
  });
  vendorIds.push(vendor.id);
  return vendor;
}

async function createUser(label: string, options: { factor?: boolean; platformRole?: string } = {}) {
  const user = await db.user.create({
    data: { name: label, email: `sec01-${label}-${randomUUID()}@example.test`, passwordHash: "synthetic-only", platformRole: options.platformRole ?? "none" },
  });
  userIds.push(user.id);
  if (options.factor) await db.userMfaFactor.create({ data: { userId: user.id, secretEncrypted: "synthetic-not-decrypted" } });
  return user;
}

async function addMember(vendorId: string, userId: string, role: string) {
  await db.vendorMember.create({ data: { vendorId, userId, role, status: "active" } });
  if (role === "owner") {
    await db.userPolicyConsent.create({ data: { userId, vendorId, context: "beta_agreement", agreementVersion: BETA_AGREEMENT_VERSION } });
  }
}

/** A new sign-in (session) for the user; the cookie jar now holds it. */
async function signIn(userId: string, vendorId: string | null, mfaVerifiedAt: Date | null = null) {
  const token = randomBytes(32).toString("base64url");
  const session = await db.userSession.create({
    data: { userId, vendorId, tokenHash: createHash("sha256").update(token).digest("hex"), mfaVerifiedAt, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  jar.cookies.set(AUTH_COOKIE, token);
  return { session, token };
}

function useSession(token: string) {
  jar.cookies.set(AUTH_COOKIE, token);
}

/** Owner of a fresh tenant, signed in with only the password (no factor). */
async function ownerOnlyPassword(label: string) {
  const vendor = await createVendor(label);
  const user = await createUser(`owner-${label}`);
  await addMember(vendor.id, user.id, "owner");
  const signedIn = await signIn(user.id, vendor.id);
  return { vendor, user, ...signedIn };
}

function form(fields: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function codeMailsTo(email: string) {
  return mailbox.mails.filter((mail) => mail.to === email && mail.subject.includes("Email 驗證碼"));
}

/** Requests a code for the signed-in session and returns it, as read from the mailbox. */
async function requestCode(email: string) {
  await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "updated=mfa_email_sent" });
  const mails = codeMailsTo(email);
  return mfaEnrollmentCodeFrom(mails[mails.length - 1]!);
}

/** Start + complete with a correct TOTP code; returns what completion said. */
async function enrolWithTotp() {
  const started = await startMfaEnrollment(form());
  if ("error" in started) return { started, completed: null };
  const pending = parsePendingMfaSetup(jar.cookies.get(MFA_SETUP_COOKIE));
  const completed = await completeMfaEnrollment(form({ code: totpCodeForTimestamp(pending!.secret) }));
  return { started, completed };
}

/** A pending-setup cookie made without the start step (what someone could replay from an older start). */
function forgePendingSetup(userId: string) {
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  jar.cookies.set(MFA_SETUP_COOKIE, serializePendingMfaSetup(secret, userId));
  return secret;
}

function expectNoSecrets(mail: CapturedMail, secrets: string[]) {
  for (const body of [mail.text, mail.html]) {
    expect(body).not.toMatch(/https?:\/\//u);
    expect(body).not.toMatch(/<a\s/iu);
    for (const secret of secrets) expect(body).not.toContain(secret);
  }
}

describe("SEC-01: only the password, no mailbox → no enrolment", () => {
  it("start refuses to issue a secret and complete writes no factor, even with a valid TOTP for a replayed setup cookie", async () => {
    const { user } = await ownerOnlyPassword("password-only");

    await expect(startMfaEnrollment(form())).resolves.toEqual({ destination: "/settings/security", error: "mfa_email_required" });
    expect(jar.cookies.has(MFA_SETUP_COOKIE)).toBe(false);

    const secret = forgePendingSetup(user.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toEqual({
      ok: false, destination: "/settings/security", error: "mfa_email_required",
    });
    expect(await db.userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
    expect(await db.userRecoveryCode.count({ where: { userId: user.id } })).toBe(0);
    expect(jar.cookies.has(MFA_RECOVERY_COOKIE)).toBe(false);
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enabled" } })).toBe(0);
    expect(mailbox.mails).toHaveLength(0);
  });

  it("asking for a code mails the real login address, which the attacker cannot read; guessing is bounded", async () => {
    const { user } = await ownerOnlyPassword("guess");
    await expect(requestMfaEnrollmentEmailCode(form({ email: "attacker@example.test" }))).resolves.toMatchObject({ query: "updated=mfa_email_sent" });
    expect(mailbox.mails.map((mail) => mail.to)).toEqual([user.email]);
    const real = mfaEnrollmentCodeFrom(mailbox.mails[0]!);
    const wrong = real === "000000" ? "111111" : "000000";

    const auth = await requireAuth();
    for (let left = 4; left >= 1; left -= 1) {
      await expect(verifyMfaEnrollmentEmailCode(auth, wrong)).resolves.toEqual({ status: "invalid", attemptsLeft: left, accountAttemptsLeft: left + 5, nextLockSeconds: 3600 });
    }
    // The fifth wrong code closes it; the right code no longer works afterwards.
    await expect(verifyMfaEnrollmentEmailCode(auth, wrong)).resolves.toEqual({ status: "expired" });
    await expect(verifyMfaEnrollmentEmailCode(auth, real)).resolves.toEqual({ status: "expired" });
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enrollment_email_code_exhausted" } })).toBe(1);
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
  });

  it("limits sends per sign-in (3 per 15 minutes) and supersedes older codes of that sign-in", async () => {
    const { user } = await ownerOnlyPassword("limit");
    const first = await requestCode(user.email);
    const second = await requestCode(user.email);
    await requestCode(user.email);
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_rate_limited" });
    expect(codeMailsTo(user.email)).toHaveLength(3);

    const auth = await requireAuth();
    const third = mfaEnrollmentCodeFrom(codeMailsTo(user.email)[2]!);
    for (const old of [first, second].filter((code) => code !== third)) {
      await expect(verifyMfaEnrollmentEmailCode(auth, old)).resolves.toMatchObject({ status: "invalid" });
    }
    await expect(verifyMfaEnrollmentEmailCode(auth, third)).resolves.toEqual({ status: "verified" });
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id, revokedAt: { not: null } } })).toBe(2);
  });

  it("m-1: another sign-in sending codes neither cancels this sign-in's verified code nor uses up its 15-minute allowance", async () => {
    const { user, vendor, token: ownerToken } = await ownerOnlyPassword("per-session");
    const code = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });

    // A second sign-in (for example someone with the password) sends its own codes until its own limit.
    await signIn(user.id, vendor.id);
    for (let index = 0; index < 3; index += 1) {
      await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "updated=mfa_email_sent" });
    }
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_rate_limited" });

    // The owner's verified code is untouched and still enrols.
    useSession(ownerToken);
    await expect(mfaEnrollmentEmailState(await requireAuth())).resolves.toMatchObject({ status: "verified" });
    expect((await enrolWithTotp()).completed).toMatchObject({ ok: true });
  });

  it("m-1: the daily cap of 10 codes is per account, across sign-ins", async () => {
    const { user, vendor } = await ownerOnlyPassword("daily");
    for (let sessionIndex = 0; sessionIndex < 4; sessionIndex += 1) {
      if (sessionIndex > 0) await signIn(user.id, vendor.id);
      for (let index = 0; index < 3; index += 1) {
        const expected = sessionIndex * 3 + index < 10 ? "updated=mfa_email_sent" : "error=mfa_email_rate_limited";
        await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: expected });
      }
    }
    expect(codeMailsTo(user.email)).toHaveLength(10);
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enrollment_email_code_suppressed" } })).toBe(2);
  });

  it("m-A: a completed password reset deletes every code of the account and lifts the daily cap", async () => {
    const { user, vendor, session: firstSession } = await ownerOnlyPassword("reset-lifts-cap");
    // An enrolment code and an email change code, then the rest of the day's allowance from other sign-ins.
    await requestCode(user.email);
    await expect(requestMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE }))).resolves.toMatchObject({ query: "updated=email_change_otp_sent" });
    for (let sent = 2; sent < 10; sent += 2) {
      await signIn(user.id, vendor.id);
      await requestCode(user.email);
      await requestCode(user.email);
    }
    await signIn(user.id, vendor.id);
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_rate_limited" });
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id } })).toBe(10);
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE } })).toBe(1);

    // The owner resets the password from the mailbox: every session ends and every code row goes.
    const reset = await createPasswordResetToken({ email: user.email });
    await expect(consumePasswordResetToken(reset!.token, "Synthetic-Reset-Passphrase-2026")).resolves.toMatchObject({ ok: true });
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id } })).toBe(0);
    expect((await db.userSession.findUniqueOrThrow({ where: { id: firstSession.id } })).revokedAt).not.toBeNull();

    // A new sign-in can ask for a code right away.
    await signIn(user.id, vendor.id);
    const code = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
  });
});

describe("A8-06: wrong codes lock the account, not just one code or sign-in", () => {
  const LOCK_SECONDS = ACCOUNT_LOCKS.account_email_code_lock.durationMs / 1_000;
  const failureKey = (userId: string) => accountRateLimitKeyHash("account_email_code_failures", userId);
  const lockKey = (userId: string) => accountRateLimitKeyHash("account_email_code_lock", userId);
  const dailyLockKey = (userId: string) => accountRateLimitKeyHash("account_email_code_daily_lock", userId);
  const bucket = (keyHash: string) => db.accountRateLimitBucket.findUnique({ where: { keyHash } });
  // Recheck NIT-D: the code compares bucket starts with the database clock,
  // so tests move them back on that clock too (no host/VM clock skew).
  const backdateBucket = (keyHash: string, ms: number) => db.$executeRaw`
    UPDATE "AccountRateLimitBucket"
       SET "windowStartedAt" = (now() AT TIME ZONE 'UTC') - (${ms}::double precision * interval '1 millisecond')
     WHERE "keyHash" = ${keyHash}`;
  // A10-02: wrong codes within the sliding 24 hours, and all rows kept for the account.
  const dailyCount = (userId: string) => countAccountEmailCodeFailures(db, userId);
  const failureRows = (userId: string) => db.accountEmailCodeFailure.count({ where: { userId } });
  /** `count` wrong codes recorded `agoMs` before now, on the database clock. */
  const addPastFailures = (userId: string, count: number, agoMs: number) => db.$executeRaw`
    INSERT INTO "AccountEmailCodeFailure" ("id", "userId", "failedAt")
    SELECT gen_random_uuid()::text, ${userId}, (now() AT TIME ZONE 'UTC') - (${agoMs}::double precision * interval '1 millisecond')
      FROM generate_series(1, ${count})`;

  function wrongFor(code: string) {
    return code === "000000" ? "111111" : "000000";
  }

  /** Sends a code for `purpose` in the signed-in session, then types `misses` wrong codes. */
  async function sendAndMiss(email: string, misses: number, purpose: AccountEmailCodePurpose = MFA_ENROLLMENT_EMAIL_PURPOSE) {
    const sent = purpose === MFA_ENROLLMENT_EMAIL_PURPOSE ? "updated=mfa_email_sent" : "updated=email_change_otp_sent";
    await expect(requestMfaEnrollmentEmailCode(form({ purpose }))).resolves.toMatchObject({ query: sent });
    const code = mfaEnrollmentCodeFrom(mailbox.mails.filter((mail) => mail.to === email).at(-1)!);
    const auth = await requireAuth();
    const results = [];
    for (let miss = 0; miss < misses; miss += 1) results.push(await verifyAccountEmailCode(auth, purpose, wrongFor(code)));
    return { code, auth, results };
  }

  /** Ten wrong codes over two sign-ins and both purposes; returns the last (email change) code. */
  async function lockByGuessing(email: string, userId: string, vendorId: string) {
    const first = await sendAndMiss(email, 4);
    await signIn(userId, vendorId);
    const second = await sendAndMiss(email, 4);
    const third = await sendAndMiss(email, 1, EMAIL_CHANGE_EMAIL_PURPOSE);
    for (const result of [...first.results, ...second.results, ...third.results]) expect(result.status).toBe("invalid");
    await expect(verifyAccountEmailCode(third.auth, EMAIL_CHANGE_EMAIL_PURPOSE, wrongFor(third.code))).resolves.toEqual({
      status: "locked", retryAfterSeconds: LOCK_SECONDS,
    });
    return third;
  }

  it("the tenth wrong code across sign-ins and purposes locks; while locked even the right code gets the same answer and nothing is sent", async () => {
    const { user, vendor, session } = await ownerOnlyPassword("lock");
    expect(ACCOUNT_RATE_LIMITS.account_email_code_failures).toEqual({ limit: 10, windowMs: 15 * 60_000 });
    // An open code that already expired is left alone by the lock (review NIT-2).
    // (Email change purpose: this sign-in only sends enrolment codes, which would supersede it.)
    const expired = await db.userMfaEnrollmentEmailChallenge.create({
      data: { userId: user.id, sessionId: session.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE, codeHash: `v1:${"A".repeat(43)}`, createdAt: new Date(Date.now() - 20 * 60_000), expiresAt: new Date(Date.now() - 10 * 60_000) },
    });
    const last = await lockByGuessing(user.email, user.id, vendor.id);
    expect(await bucket(lockKey(user.id))).not.toBeNull();
    expect(await bucket(dailyLockKey(user.id))).toBeNull();
    // The 15-minute count starts again after the lock; the 24-hour count keeps running.
    expect(await bucket(failureKey(user.id))).toBeNull();
    expect(await dailyCount(user.id)).toBe(10);
    // Every open, unexpired code of the account is closed.
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id, verifiedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } })).toBe(0);
    expect((await db.userMfaEnrollmentEmailChallenge.findUniqueOrThrow({ where: { id: expired.id } })).revokedAt).toBeNull();

    // Even an open code with the right digits is not compared while locked.
    const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE, sessionId: { not: session.id } } });
    await db.userMfaEnrollmentEmailChallenge.update({ where: { id: row.id }, data: { revokedAt: null } });
    const right = await verifyAccountEmailCode(last.auth, EMAIL_CHANGE_EMAIL_PURPOSE, last.code);
    const wrong = await verifyAccountEmailCode(last.auth, EMAIL_CHANGE_EMAIL_PURPOSE, wrongFor(last.code));
    for (const result of [right, wrong]) {
      expect(Object.keys(result).sort()).toEqual(["retryAfterSeconds", "status"]);
      expect(result.status).toBe("locked");
      expect((result as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(LOCK_SECONDS - 60);
    }
    expect(await db.userMfaEnrollmentEmailChallenge.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ verifiedAt: null, attemptCount: row.attemptCount });
    await expect(confirmMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE, emailCode: last.code }))).resolves.toMatchObject({ query: "error=email_change_otp_locked" });

    // No new code is sent for either purpose while locked.
    const mailsBefore = mailbox.mails.length;
    const rowsBefore = await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id } });
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_locked" });
    await expect(requestMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE }))).resolves.toMatchObject({ query: "error=email_change_otp_locked" });
    expect(mailbox.mails).toHaveLength(mailsBefore);
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id } })).toBe(rowsBefore);
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });

    // One audit entry for the lock, with ids and the count only.
    const audits = await db.auditLog.findMany({ where: { actorId: user.id, action: { endsWith: "_locked" } } });
    expect(audits.map((audit) => audit.action)).toEqual(["email_change_email_locked"]);
    expect(audits[0]!.vendorId).toBe(vendor.id);
    expect(audits[0]!.after).toMatchObject({ failures: 10, dailyFailures: 10, locks: ["account_email_code_lock"] });
    expect(JSON.stringify(audits[0]!.after)).not.toContain(last.code);
  });

  it("concurrent wrong codes cannot get past the limit", async () => {
    const { user, vendor } = await ownerOnlyPassword("lock-race");
    await sendAndMiss(user.email, 4);
    await signIn(user.id, vendor.id);
    await sendAndMiss(user.email, 4);
    const { auth, code } = await sendAndMiss(user.email, 0, EMAIL_CHANGE_EMAIL_PURPOSE);
    const results = await Promise.all(Array.from({ length: 4 }, () => verifyAccountEmailCode(auth, EMAIL_CHANGE_EMAIL_PURPOSE, wrongFor(code))));
    expect(results.filter((result) => result.status === "invalid")).toHaveLength(1);
    expect(results.filter((result) => result.status === "locked")).toHaveLength(3);
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "email_change_email_locked" } })).toBe(1);
    expect((await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE } })).attemptCount).toBe(2);
  });

  it("after the lock ends codes work again and the count starts from zero", async () => {
    const { user, vendor } = await ownerOnlyPassword("lock-expiry");
    await lockByGuessing(user.email, user.id, vendor.id);
    expect(await backdateBucket(lockKey(user.id), ACCOUNT_LOCKS.account_email_code_lock.durationMs + 1_000)).toBe(1);
    await signIn(user.id, vendor.id);
    // Four more wrong codes would make 14 without the reset; the right code still verifies.
    const { code, results } = await sendAndMiss(user.email, 4);
    for (const result of results) expect(result.status).toBe("invalid");
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
    expect(await bucket(failureKey(user.id))).toBeNull();
    expect((await enrolWithTotp()).completed).toMatchObject({ ok: true });
  });

  it("a right code clears the count", async () => {
    const { user, vendor } = await ownerOnlyPassword("lock-reset");
    const first = await sendAndMiss(user.email, 5);
    expect(first.results.at(-1)).toEqual({ status: "expired" });
    const second = await sendAndMiss(user.email, 4);
    expect((await bucket(failureKey(user.id)))?.count).toBe(9);
    await expect(verifyAccountEmailCode(second.auth, MFA_ENROLLMENT_EMAIL_PURPOSE, second.code)).resolves.toEqual({ status: "verified" });
    expect(await bucket(failureKey(user.id))).toBeNull();
    expect(await dailyCount(user.id)).toBe(0);
    expect(await failureRows(user.id)).toBe(0);

    // Nine more wrong codes stay below the limit; the tenth since the right one locks.
    await signIn(user.id, vendor.id);
    const third = await sendAndMiss(user.email, 5);
    const fourth = await sendAndMiss(user.email, 4);
    expect([...third.results, ...fourth.results].some((result) => result.status === "locked")).toBe(false);
    await expect(verifyAccountEmailCode(fourth.auth, MFA_ENROLLMENT_EMAIL_PURPOSE, wrongFor(fourth.code))).resolves.toMatchObject({ status: "locked" });
    // That try also used up the fourth code: both audit entries are written (review NIT-1).
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enrollment_email_code_exhausted" } })).toBe(3);
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enrollment_email_locked" } })).toBe(1);
  });

  it("two tenants: one account's lock and wrong codes never touch another account", async () => {
    const a = await ownerOnlyPassword("lock-tenant-a");
    await lockByGuessing(a.user.email, a.user.id, a.vendor.id);

    const b = await ownerOnlyPassword("lock-tenant-b");
    const { code, results } = await sendAndMiss(b.user.email, 1);
    expect(results).toEqual([{ status: "invalid", attemptsLeft: 4, accountAttemptsLeft: 9, nextLockSeconds: 3600 }]);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
    expect(await bucket(lockKey(b.user.id))).toBeNull();
    expect(await bucket(failureKey(b.user.id))).toBeNull();
    // B's code went to B only; A got just the three codes it asked for.
    expect(mailbox.mails.filter((mail) => mail.to === a.user.email)).toHaveLength(3);
    expect(mailbox.mails.filter((mail) => mail.to === b.user.email)).toHaveLength(1);

    // B's activity neither lifted nor extended A's lock.
    expect(await bucket(lockKey(a.user.id))).not.toBeNull();
    useSession(a.token);
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_locked" });
    expect(await db.auditLog.count({ where: { actorId: b.user.id, action: { endsWith: "_locked" } } })).toBe(0);
    expect(await db.auditLog.count({ where: { vendorId: b.vendor.id, actorId: a.user.id } })).toBe(0);
  });

  it("a completed password reset lifts the lock and clears the count", async () => {
    const { user, vendor } = await ownerOnlyPassword("lock-password-reset");
    await lockByGuessing(user.email, user.id, vendor.id);
    // A 15-minute count and a 24-hour lock (synthetic) go too.
    await db.accountRateLimitBucket.create({
      data: { keyHash: failureKey(user.id), scope: "account_email_code_failures", windowStartedAt: new Date(), count: 3, updatedAt: new Date() },
    });
    await db.accountRateLimitBucket.create({
      data: { keyHash: dailyLockKey(user.id), scope: "account_email_code_daily_lock", windowStartedAt: new Date(), count: 1, updatedAt: new Date() },
    });
    expect(await dailyCount(user.id)).toBe(10);

    const reset = await createPasswordResetToken({ email: user.email });
    await expect(consumePasswordResetToken(reset!.token, "Synthetic-Reset-Passphrase-2026")).resolves.toMatchObject({ ok: true });
    for (const key of [lockKey, failureKey, dailyLockKey]) expect(await bucket(key(user.id))).toBeNull();
    expect(await dailyCount(user.id)).toBe(0);

    await signIn(user.id, vendor.id);
    const code = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
  });

  it("review MINOR-1: pacing below the 15-minute limit still locks for 24 hours at the twentieth wrong code of the day", async () => {
    const { user, vendor } = await ownerOnlyPassword("lock-daily");
    expect(ACCOUNT_EMAIL_CODE_DAILY_FAILURE_LIMIT).toBe(20);
    expect(ACCOUNT_EMAIL_CODE_FAILURE_WINDOW_MS).toBe(24 * 60 * 60_000);
    const dailyLockSeconds = ACCOUNT_LOCKS.account_email_code_daily_lock.durationMs / 1_000;
    expect(dailyLockSeconds).toBe(24 * 60 * 60);
    // The guesser waits out each 15-minute window (simulated) before reaching ten.
    const waitOutShortWindow = async () => expect(await backdateBucket(failureKey(user.id), ACCOUNT_RATE_LIMITS.account_email_code_failures.windowMs + 1_000)).toBe(1);
    const results = [];
    results.push(...(await sendAndMiss(user.email, 4)).results, ...(await sendAndMiss(user.email, 4)).results);
    await waitOutShortWindow();
    results.push(...(await sendAndMiss(user.email, 4)).results);
    await signIn(user.id, vendor.id);
    results.push(...(await sendAndMiss(user.email, 4)).results);
    await waitOutShortWindow();
    const last = await sendAndMiss(user.email, 3);
    results.push(...last.results);
    expect(results.map((result) => result.status)).toEqual(Array.from({ length: 19 }, () => "invalid"));
    expect(await dailyCount(user.id)).toBe(19);
    expect(results.at(-1)).toEqual({ status: "invalid", attemptsLeft: 2, accountAttemptsLeft: 1, nextLockSeconds: 86_400 });

    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: wrongFor(last.code) }))).resolves.toMatchObject({ query: "error=mfa_email_locked" });
    expect(await bucket(dailyLockKey(user.id))).not.toBeNull();
    expect(await bucket(lockKey(user.id))).toBeNull();
    // The lock clears both counts: it starts again from zero once the day is over.
    expect(await bucket(failureKey(user.id))).toBeNull();
    expect(await dailyCount(user.id)).toBe(0);
    const audit = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "mfa_enrollment_email_locked" } });
    expect(audit.after).toMatchObject({ failures: 4, dailyFailures: 20, locks: ["account_email_code_daily_lock"] });

    // Still locked once an hour lock would have ended, even for the right code.
    expect(await backdateBucket(dailyLockKey(user.id), 2 * 60 * 60_000)).toBe(1);
    const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id }, orderBy: { createdAt: "desc" } });
    await db.userMfaEnrollmentEmailChallenge.update({ where: { id: row.id }, data: { revokedAt: null } });
    const right = await verifyAccountEmailCode(last.auth, MFA_ENROLLMENT_EMAIL_PURPOSE, last.code);
    expect(right.status).toBe("locked");
    // Both sides: what is left of the 24 hours, never more (recheck NIT-D).
    expect((right as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(dailyLockSeconds - 2 * 60 * 60 - 60);
    expect((right as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(dailyLockSeconds - 2 * 60 * 60);
    expect((await db.userMfaEnrollmentEmailChallenge.findUniqueOrThrow({ where: { id: row.id } })).verifiedAt).toBeNull();
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_locked" });

    // After the day, codes work again.
    expect(await backdateBucket(dailyLockKey(user.id), ACCOUNT_LOCKS.account_email_code_daily_lock.durationMs + 1_000)).toBe(1);
    await signIn(user.id, vendor.id);
    const code = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
  });

  it("review NIT-3: a wrong code close to the account limit warns about the lock", async () => {
    const { user, vendor } = await ownerOnlyPassword("lock-warning");
    await sendAndMiss(user.email, 4);
    await signIn(user.id, vendor.id);
    await sendAndMiss(user.email, 2);
    const { code } = await sendAndMiss(user.email, 0);
    // Six wrong so far: the seventh leaves 3 before the lock.
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: wrongFor(code) }))).resolves.toMatchObject({ query: "error=mfa_email_code_near_lock" });
  });

  it("recheck NIT-B: when the 24-hour count is the one about to lock, the warning names 24 hours", async () => {
    const { user } = await ownerOnlyPassword("lock-warning-daily");
    // 16 wrong codes earlier today, none in the last 15 minutes.
    expect(await addPastFailures(user.id, 16, 2 * 60 * 60_000)).toBe(16);
    const { code } = await sendAndMiss(user.email, 0);
    // The 17th leaves 3 of the day but 9 of the 15 minutes.
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: wrongFor(code) }))).resolves.toMatchObject({ query: "error=mfa_email_code_near_daily_lock" });
    expect(await dailyCount(user.id)).toBe(17);
    expect((await bucket(failureKey(user.id)))?.count).toBe(1);
  });

  it("review NIT-4: malformed input counts as a wrong code; a try with no open code does not count", async () => {
    const { user } = await ownerOnlyPassword("lock-malformed");
    const auth = await requireAuth();
    // No code sent yet: nothing to guess, nothing counted.
    await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, "123456")).resolves.toEqual({ status: "expired" });
    await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, "abc")).resolves.toEqual({ status: "expired" });
    expect(await bucket(failureKey(user.id))).toBeNull();
    expect(await failureRows(user.id)).toBe(0);

    await requestCode(user.email);
    for (const [index, input] of ["abc", "", "12345", "1234567"].entries()) {
      await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, input)).resolves.toEqual({ status: "invalid", attemptsLeft: 4 - index, accountAttemptsLeft: 9 - index, nextLockSeconds: 3600 });
    }
    await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, null)).resolves.toEqual({ status: "expired" });
    expect((await bucket(failureKey(user.id)))?.count).toBe(5);
    expect(await dailyCount(user.id)).toBe(5);
    // The code is used up now; further tries find no open code and do not count.
    await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, "abc")).resolves.toEqual({ status: "expired" });
    expect((await bucket(failureKey(user.id)))?.count).toBe(5);
  });

  describe("A10-02: the 24-hour limit is a sliding window (recheck NIT-A)", () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const DAY_SECONDS = ACCOUNT_LOCKS.account_email_code_daily_lock.durationMs / 1_000;

    it("wrong codes from late in an old fixed window still count: the 20th within any 24 hours locks, not the 39th", async () => {
      const { user, vendor } = await ownerOnlyPassword("sliding-edge");
      // 19 wrong codes 23 h 45 min to 23 h 30 min ago, paced below the 15-minute
      // limit. A fixed 24-hour count started at the first of them would end in
      // 15 minutes and let another 19 through before locking.
      expect(await addPastFailures(user.id, 10, 23 * HOUR + 45 * MINUTE)).toBe(10);
      expect(await addPastFailures(user.id, 9, 23 * HOUR + 30 * MINUTE)).toBe(9);
      expect(await dailyCount(user.id)).toBe(19);

      const { auth, code } = await sendAndMiss(user.email, 0);
      await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, wrongFor(code))).resolves.toEqual({ status: "locked", retryAfterSeconds: DAY_SECONDS });
      expect(await bucket(dailyLockKey(user.id))).not.toBeNull();
      expect(await bucket(lockKey(user.id))).toBeNull();
      // The lock forgets the counted wrong codes, so the count starts from zero once it ends.
      expect(await failureRows(user.id)).toBe(0);
      expect(await bucket(failureKey(user.id))).toBeNull();
      const audit = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "mfa_enrollment_email_locked" } });
      expect(audit.after).toMatchObject({ failures: 1, dailyFailures: 20, locks: ["account_email_code_daily_lock"] });

      // Locked for the day: the right code gets the same answer, and no new code is sent.
      const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id }, orderBy: { createdAt: "desc" } });
      await db.userMfaEnrollmentEmailChallenge.update({ where: { id: row.id }, data: { revokedAt: null } });
      await expect(verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, code)).resolves.toMatchObject({ status: "locked" });
      await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_locked" });

      // Once the day is over, an earlier day's wrong codes do not carry over.
      expect(await backdateBucket(dailyLockKey(user.id), ACCOUNT_LOCKS.account_email_code_daily_lock.durationMs + 1_000)).toBe(1);
      await signIn(user.id, vendor.id);
      const after = await sendAndMiss(user.email, 1);
      expect(after.results).toEqual([{ status: "invalid", attemptsLeft: 4, accountAttemptsLeft: 9, nextLockSeconds: 3600 }]);
      expect(await dailyCount(user.id)).toBe(1);
    });

    it("wrong codes older than 24 hours stop counting; long-past rows are deleted with the account's next wrong code", async () => {
      const { user } = await ownerOnlyPassword("sliding-expired");
      const other = await createUser("sliding-expired-other");
      expect(await addPastFailures(user.id, 19, 24 * HOUR + MINUTE)).toBe(19);
      expect(await addPastFailures(user.id, 1, 24 * HOUR - 2 * MINUTE)).toBe(1);
      expect(await addPastFailures(user.id, 3, 26 * HOUR)).toBe(3);
      expect(await addPastFailures(other.id, 3, 26 * HOUR)).toBe(3);
      expect(await dailyCount(user.id)).toBe(1);

      // 2 within 24 hours: far from the 24-hour limit, so the 15-minute one is named.
      const { results } = await sendAndMiss(user.email, 1);
      expect(results).toEqual([{ status: "invalid", attemptsLeft: 4, accountAttemptsLeft: 9, nextLockSeconds: 3600 }]);
      expect(await dailyCount(user.id)).toBe(2);
      // Rows past 25 hours went; those just past 24 hours stay until then. Another account's rows are untouched.
      expect(await failureRows(user.id)).toBe(19 + 1 + 1);
      expect(await failureRows(other.id)).toBe(3);
    });

    it("concurrent wrong codes at the 24-hour limit: one locks, none goes uncounted", async () => {
      const { user } = await ownerOnlyPassword("sliding-race");
      expect(await addPastFailures(user.id, 18, 2 * HOUR)).toBe(18);
      const { auth, code } = await sendAndMiss(user.email, 0);
      const results = await Promise.all(Array.from({ length: 4 }, () => verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, wrongFor(code))));
      // The 19th is told the 24-hour lock is next; the 20th sets it; the other two find it set.
      expect(results.filter((result) => result.status === "invalid")).toEqual([{ status: "invalid", attemptsLeft: 4, accountAttemptsLeft: 1, nextLockSeconds: DAY_SECONDS }]);
      expect(results.filter((result) => result.status === "locked")).toHaveLength(3);
      expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enrollment_email_locked" } })).toBe(1);
      const audit = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "mfa_enrollment_email_locked" } });
      expect(audit.after).toMatchObject({ failures: 2, dailyFailures: 20, locks: ["account_email_code_daily_lock"] });
      expect((await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id } })).attemptCount).toBe(2);
      expect(await bucket(dailyLockKey(user.id))).not.toBeNull();
      expect(await failureRows(user.id)).toBe(0);
    });

    it("concurrent wrong codes below the limits are each counted once", async () => {
      const { user } = await ownerOnlyPassword("sliding-count-race");
      const { auth, code } = await sendAndMiss(user.email, 0);
      const results = await Promise.all(Array.from({ length: 4 }, () => verifyAccountEmailCode(auth, MFA_ENROLLMENT_EMAIL_PURPOSE, wrongFor(code))));
      expect(results.map((result) => result.status)).toEqual(["invalid", "invalid", "invalid", "invalid"]);
      const left = results.map((result) => (result as { accountAttemptsLeft: number }).accountAttemptsLeft).sort((a, b) => a - b);
      expect(left).toEqual([6, 7, 8, 9]);
      expect(await dailyCount(user.id)).toBe(4);
      expect((await bucket(failureKey(user.id)))?.count).toBe(4);
      expect((await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id } })).attemptCount).toBe(4);
    });
  });

  it("asking for a code deletes only this account's rows whose day has passed", async () => {
    const a = await ownerOnlyPassword("retire-a");
    const b = await ownerOnlyPassword("retire-b");
    const dayAgo = Date.now() - 24 * 60 * 60_000;
    const row = (userId: string, sessionId: string, createdAt: number) => db.userMfaEnrollmentEmailChallenge.create({
      data: { userId, sessionId, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE, codeHash: `v1:${"A".repeat(43)}`, createdAt: new Date(createdAt), expiresAt: new Date(createdAt + 10 * 60_000), verifiedAt: new Date(createdAt + 30_000), consumedAt: new Date(createdAt + 60_000) },
    });
    const oldA = await row(a.user.id, a.session.id, dayAgo - 60 * 60_000);
    const recentA = await row(a.user.id, a.session.id, dayAgo + 60 * 60_000);
    const oldB = await row(b.user.id, b.session.id, dayAgo - 60 * 60_000);

    useSession(a.token);
    await requestCode(a.user.email);
    expect(await db.userMfaEnrollmentEmailChallenge.findUnique({ where: { id: oldA.id } })).toBeNull();
    expect(await db.userMfaEnrollmentEmailChallenge.findUnique({ where: { id: recentA.id } })).not.toBeNull();
    expect(await db.userMfaEnrollmentEmailChallenge.findUnique({ where: { id: oldB.id } })).not.toBeNull();
  });
});

describe("SEC-01: the e-mailed code, then enrolment", () => {
  it("enrols after the code is verified in this session, consumes it, and mails a notice without secrets", async () => {
    const { vendor, user, session } = await ownerOnlyPassword("happy");
    const code = await requestCode(user.email);
    const codeMail = codeMailsTo(user.email)[0]!;
    expect(codeMail.idempotencyKey).toMatch(/^mfa-enrollment-email-code:/u);
    expect(codeMail.text).toContain("10 分鐘內有效");
    expect(codeMail.text).toContain("如果不是你本人操作");
    expect(codeMail.text).toContain("忘記密碼");
    expectNoSecrets(codeMail, []);

    // Only a keyed hash is stored, never the code.
    const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.codeHash).toMatch(/^v1:[A-Za-z0-9_-]{43}$/u);
    expect(row.codeHash).not.toContain(code);
    expect(row).toMatchObject({ sessionId: session.id, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE, attemptCount: 0, verifiedAt: null });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeLessThanOrEqual(10 * 60_000 + 5_000);

    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: ` ${code.slice(0, 3)}-${code.slice(3)} ` }))).resolves.toEqual({
      destination: "/settings/security", query: "updated=mfa_email_verified",
    });
    await expect(mfaEnrollmentEmailState(await requireAuth())).resolves.toMatchObject({ status: "verified" });

    const { started, completed } = await enrolWithTotp();
    expect(started).toEqual({ destination: "/settings/security", updated: "mfa_started" });
    expect(completed).toEqual({ ok: true, destination: "/settings/security" });
    expect(await db.userMfaFactor.count({ where: { userId: user.id } })).toBe(1);
    expect((await db.userMfaEnrollmentEmailChallenge.findUniqueOrThrow({ where: { id: row.id } })).consumedAt).not.toBeNull();

    const notices = mailbox.mails.filter((mail) => mail.subject.includes("已開啟雙重驗證"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.to).toBe(user.email);
    expect(notices[0]!.text).toContain("如果不是你本人操作");
    expect(notices[0]!.text).toContain("聯絡 CelebrateDeal 客服");
    const recovery = parseRecoveryCodes(jar.cookies.get(MFA_RECOVERY_COOKIE)) ?? [];
    expect(recovery.length).toBeGreaterThan(0);
    const factor = await db.userMfaFactor.findUniqueOrThrow({ where: { userId: user.id } });
    expectNoSecrets(notices[0]!, [code, factor.secretEncrypted, ...recovery]);

    // Audit keeps ids only, in the owner's tenant.
    const audits = await db.auditLog.findMany({ where: { actorId: user.id, action: { startsWith: "mfa_" } } });
    expect(audits.map((audit) => audit.action).sort()).toEqual(["mfa_enabled", "mfa_enrollment_email_code_sent", "mfa_enrollment_email_verified"]);
    for (const audit of audits) {
      expect(audit.vendorId).toBe(vendor.id);
      expect(JSON.stringify(audit.after)).not.toContain(code);
    }
  });

  it("a verified code enrols once: it cannot be reused after enrolment", async () => {
    const { user } = await ownerOnlyPassword("reuse");
    const code = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "error=mfa_email_expired" });
    expect((await enrolWithTotp()).completed).toMatchObject({ ok: true });

    // The factor goes away (as support would remove it); the same session and code cannot enrol again.
    await db.userMfaFactor.deleteMany({ where: { userId: user.id } });
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "error=mfa_email_expired" });
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
    const secret = forgePendingSetup(user.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toMatchObject({ error: "mfa_email_required" });
    expect(await db.userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
  });

  it("an expired code is refused, and a verification older than 30 minutes no longer enrols", async () => {
    const { user } = await ownerOnlyPassword("expiry");
    const code = await requestCode(user.email);
    const auth = await requireAuth();
    await expect(verifyMfaEnrollmentEmailCode(auth, code, new Date(Date.now() + 10 * 60_000 + 1_000))).resolves.toEqual({ status: "expired" });

    const fresh = await requestCode(user.email);
    await expect(verifyMfaEnrollmentEmailCode(auth, fresh)).resolves.toEqual({ status: "verified" });
    await db.userMfaEnrollmentEmailChallenge.updateMany({ where: { userId: user.id, verifiedAt: { not: null } }, data: { verifiedAt: new Date(Date.now() - 31 * 60_000) } });
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
    const secret = forgePendingSetup(user.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toMatchObject({ error: "mfa_email_required" });
    expect(await db.userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
  });

  it("a code sent to an earlier login address stops working after the address changes", async () => {
    const { user } = await ownerOnlyPassword("address");
    const code = await requestCode(user.email);
    await db.user.update({ where: { id: user.id }, data: { email: `sec01-moved-${randomUUID()}@example.test` } });
    await expect(verifyMfaEnrollmentEmailCode(await requireAuth(), code)).resolves.toMatchObject({ status: "invalid" });
  });

  it("a send the provider refuses leaves no usable code", async () => {
    const { user } = await ownerOnlyPassword("send-failure");
    mailbox.state.failNext = true;
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "error=mfa_email_failed" });
    const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.revokedAt).not.toBeNull();
    await expect(mfaEnrollmentEmailState(await requireAuth())).resolves.toMatchObject({ status: "required" });
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "mfa_enrollment_email_code_failed" } })).toBe(1);
  });
});

describe("SEC-01: bound to user, session and purpose", () => {
  it("another sign-in of the same account (password holder) cannot use or consume the owner's code", async () => {
    const { user, vendor, token: ownerToken } = await ownerOnlyPassword("two-sessions");
    const code = await requestCode(user.email);

    // Someone else signs in with the password: a different session.
    await signIn(user.id, vendor.id);
    const intruder = await requireAuth();
    await expect(verifyMfaEnrollmentEmailCode(intruder, code)).resolves.toEqual({ status: "expired" });

    // The owner verifies in their own session; the intruder's session still cannot enrol.
    const intruderToken = jar.cookies.get(AUTH_COOKIE)!;
    useSession(ownerToken);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
    useSession(intruderToken);
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
    const secret = forgePendingSetup(user.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toMatchObject({ error: "mfa_email_required" });
    expect(await db.userMfaFactor.count({ where: { userId: user.id } })).toBe(0);

    // The owner's session still enrols.
    useSession(ownerToken);
    expect((await enrolWithTotp()).completed).toMatchObject({ ok: true });
  });

  it("two tenants: owner B can neither use owner A's code nor consume A's verified code", async () => {
    const a = await ownerOnlyPassword("tenant-a");
    const codeA = await requestCode(a.user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: codeA }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });

    const b = await ownerOnlyPassword("tenant-b");
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: codeA }))).resolves.toMatchObject({ query: "error=mfa_email_expired" });
    await requestCode(b.user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: codeA }))).resolves.toMatchObject({ query: expect.stringMatching(/^error=mfa_email_(code|expired)$/u) });
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
    const secret = forgePendingSetup(b.user.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toMatchObject({ error: "mfa_email_required" });
    expect(await db.userMfaFactor.count({ where: { userId: b.user.id } })).toBe(0);

    // A's verified code is untouched by B's attempts, and B's mail never went to A (or back).
    expect(codeMailsTo(a.user.email)).toHaveLength(1);
    expect(codeMailsTo(b.user.email)).toHaveLength(1);
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: a.user.id, verifiedAt: { not: null }, consumedAt: null } })).toBe(1);
    expect(await db.auditLog.count({ where: { vendorId: a.vendor.id, actorId: b.user.id } })).toBe(0);
  });

  it("a verified row for another purpose, and other e-mail tokens, never let enrolment through", async () => {
    const { user, session } = await ownerOnlyPassword("purpose");
    const challengeId = randomUUID();
    const otherPurposeCode = "424242";
    await db.userMfaEnrollmentEmailChallenge.create({
      data: {
        id: challengeId,
        userId: user.id,
        sessionId: session.id,
        purpose: "login_step_up",
        codeHash: mfaEnrollmentEmailCodeHash({ challengeId, userId: user.id, sessionId: session.id, purpose: "login_step_up", email: user.email, code: otherPurposeCode }),
        expiresAt: new Date(Date.now() + 5 * 60_000),
      },
    });
    const auth = await requireAuth();
    await expect(verifyMfaEnrollmentEmailCode(auth, otherPurposeCode)).resolves.toEqual({ status: "expired" });
    await db.userMfaEnrollmentEmailChallenge.update({ where: { id: challengeId }, data: { verifiedAt: new Date() } });
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
    const secret = forgePendingSetup(user.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toMatchObject({ error: "mfa_email_required" });

    // A hash made for another purpose does not match the enrolment purpose either.
    const code = await requestCode(user.email);
    const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id, purpose: MFA_ENROLLMENT_EMAIL_PURPOSE } });
    expect(mfaEnrollmentEmailCodeHash({ challengeId: row.id, userId: user.id, sessionId: session.id, purpose: "login_step_up", email: user.email, code })).not.toBe(row.codeHash);

    // A merchant e-mail verification link is not an enrolment code.
    const link = createMerchantEmailVerificationToken({ userId: user.id, email: user.email });
    await expect(verifyMfaEnrollmentEmailCode(auth, link.token)).resolves.toMatchObject({ status: "invalid" });
    expect(await db.userMfaFactor.count({ where: { userId: user.id } })).toBe(0);
  });
});

describe("unchanged: accounts with a factor, platform admins, enforcement", () => {
  it("an account with a factor gets no code and no mail, and its sessions keep their behaviour", async () => {
    const vendor = await createVendor("enrolled");
    const user = await createUser("enrolled-owner", { factor: true });
    await addMember(vendor.id, user.id, "owner");
    await signIn(user.id, vendor.id, new Date());
    await expect(requestMfaEnrollmentEmailCode(form())).resolves.toMatchObject({ query: "updated=mfa_exists" });
    await expect(startMfaEnrollment(form())).resolves.toEqual({ destination: "/settings/security", updated: "mfa_exists" });
    await expect(mfaEnrollmentEmailState(await requireAuth())).resolves.toEqual({ status: "not_required" });
    expect(mailbox.mails).toHaveLength(0);
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id } })).toBe(0);

    // Not yet verified this sign-in: still sent to /mfa/verify as before.
    await signIn(user.id, vendor.id, null);
    await expect(requestMfaEnrollmentEmailCode(form())).rejects.toThrow(/^redirect:\/mfa\/verify/u);
  });

  it("a platform administrator without a factor follows the same e-mail step on /mfa/setup", async () => {
    const admin = await createUser("platform-admin", { platformRole: "platform_admin" });
    await signIn(admin.id, null);
    await expect(startMfaEnrollment(form())).resolves.toEqual({ destination: "/mfa/setup", error: "mfa_email_required" });
    const code = await requestCode(admin.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toEqual({ destination: "/mfa/setup", query: "updated=mfa_email_verified" });
    const { completed } = await enrolWithTotp();
    expect(completed).toEqual({ ok: true, destination: "/mfa/setup" });
    expect(mailbox.mails.filter((mail) => mail.to === admin.email && mail.subject.includes("已開啟雙重驗證"))).toHaveLength(1);
  });

  it("a held owner (MFA_ENROLLMENT_ENFORCED) reaches every e-mail step without a redirect loop, then the back office", async () => {
    vi.stubEnv(MFA_ENROLLMENT_ENFORCED_ENV, "true");
    const { vendor, user } = await ownerOnlyPassword("held");
    await expect(requireVendorContext("/orders")).rejects.toThrow(/^redirect:\/mfa\/setup\?reason=enrollment_required/u);
    await expect(mfaEnrollmentEmailState(await requireAuth())).resolves.toMatchObject({ status: "required" });
    const code = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: code }))).resolves.toEqual({ destination: "/mfa/setup", query: "updated=mfa_email_verified" });
    expect((await enrolWithTotp()).completed).toEqual({ ok: true, destination: "/mfa/setup" });
    await expect(requireVendorContext("/orders")).resolves.toMatchObject({ vendor: { id: vendor.id } });
    const sent = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "mfa_enrollment_email_code_sent" } });
    expect(sent.vendorId).toBe(vendor.id);
  });

  it("a revoked session can neither request nor verify a code", async () => {
    const { user, session } = await ownerOnlyPassword("revoked");
    const auth = await requireAuth();
    await db.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    await expect(sendMfaEnrollmentEmailCode(auth)).resolves.toEqual({ status: "session_stale" });
    await expect(verifyMfaEnrollmentEmailCode(auth, "123456")).resolves.toEqual({ status: "session_stale" });
    expect(codeMailsTo(user.email)).toHaveLength(0);
  });
});

describe("SEC-01: removing a factor mails the login address", () => {
  it("releasing a security hold with factor removal sends a link-free notice; without removal it does not", async () => {
    const admin = await createUser("support-admin", { platformRole: "platform_admin", factor: true });
    const held = await createUser("held-account", { factor: true });
    await db.user.update({ where: { id: held.id }, data: { status: ACCOUNT_SECURITY_HOLD_STATUS } });
    await expect(releaseAccountSecurityHold({ userId: held.id, actorId: admin.id, removeMfaFactor: true })).resolves.toEqual({ status: "released" });
    expect(await db.userMfaFactor.count({ where: { userId: held.id } })).toBe(0);
    const notices = mailbox.mails.filter((mail) => mail.to === held.email);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.subject).toContain("兩步驟驗證已由客服移除");
    expect(notices[0]!.text).toContain("若不是你申請的，請立即聯絡客服");
    expectNoSecrets(notices[0]!, ["synthetic-not-decrypted"]);

    const keeps = await createUser("held-keeps-factor", { factor: true });
    await db.user.update({ where: { id: keeps.id }, data: { status: ACCOUNT_SECURITY_HOLD_STATUS } });
    await expect(releaseAccountSecurityHold({ userId: keeps.id, actorId: admin.id, removeMfaFactor: false })).resolves.toEqual({ status: "released" });
    expect(mailbox.mails.filter((mail) => mail.to === keeps.email)).toHaveLength(0);
  });
});

describe("A9-b ② review M-1: a login email change without a factor needs the current mailbox", () => {
  const PASSWORD = "Synthetic-Owner-Passphrase-2026";

  async function ownerWithPassword(label: string) {
    const owner = await ownerOnlyPassword(label);
    await db.user.update({ where: { id: owner.user.id }, data: { passwordHash: await hashPasswordAsync(PASSWORD) } });
    return owner;
  }

  function changeForm(newEmail: string) {
    return form({ newEmail, currentPassword: PASSWORD });
  }

  function changeCodeMailsTo(email: string) {
    return mailbox.mails.filter((mail) => mail.to === email && mail.subject.includes("變更登入 Email 的驗證碼"));
  }

  async function verifyChangeCode(email: string) {
    await expect(requestMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE }))).resolves.toEqual({ destination: "/settings/security", query: "updated=email_change_otp_sent" });
    const code = mfaEnrollmentCodeFrom(changeCodeMailsTo(email).at(-1)!);
    await expect(confirmMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE, emailCode: code }))).resolves.toEqual({ destination: "/settings/security", query: "updated=email_change_otp_verified" });
    return code;
  }

  async function action(newEmail: string) {
    try {
      await requestAccountEmailChangeAction(changeForm(newEmail));
      return "no-redirect";
    } catch (error) {
      await Promise.all(deferred.tasks.splice(0));
      return error instanceof Error ? error.message : String(error);
    }
  }

  async function requestsOf(userId: string) {
    return db.userEmailChangeRequest.count({ where: { userId } });
  }

  it("with only the password the change is refused before anything is stored or mailed", async () => {
    const { user } = await ownerWithPassword("change-password-only");
    const target = `sec01-target-${randomUUID()}@example.test`;
    await expect(action(target)).resolves.toBe("redirect:/settings/security?error=email_change_otp_required");
    expect(await requestsOf(user.id)).toBe(0);
    expect(mailbox.mails).toHaveLength(0);
  });

  it("after the code from the current mailbox, the change goes ahead once and consumes the code", async () => {
    const { user } = await ownerWithPassword("change-verified");
    const code = await verifyChangeCode(user.email);
    expect(changeCodeMailsTo(user.email)[0]!.text).toContain("變更 CelebrateDeal 帳號的登入 Email");
    const target = `sec01-target-${randomUUID()}@example.test`;
    await expect(action(target)).resolves.toBe("redirect:/settings/security?updated=email_change_sent");
    expect(await requestsOf(user.id)).toBe(1);
    expect(mailbox.mails.some((mail) => mail.to === target)).toBe(true);
    const row = await db.userMfaEnrollmentEmailChallenge.findFirstOrThrow({ where: { userId: user.id, purpose: EMAIL_CHANGE_EMAIL_PURPOSE } });
    expect(row.consumedAt).not.toBeNull();
    expect(row.codeHash).not.toContain(code);

    // Single use: the next change needs a new code.
    await expect(action(`sec01-again-${randomUUID()}@example.test`)).resolves.toBe("redirect:/settings/security?error=email_change_otp_required");
    expect(await requestsOf(user.id)).toBe(1);
    const sent = await db.auditLog.findFirstOrThrow({ where: { actorId: user.id, action: "email_change_email_code_sent" } });
    expect(JSON.stringify(sent.after)).not.toContain(code);
  });

  it("codes do not cross purposes: an enrolment code cannot change the email, and an email change code cannot enrol", async () => {
    const { user } = await ownerWithPassword("change-cross-purpose");
    const enrolmentCode = await requestCode(user.email);
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: enrolmentCode }))).resolves.toMatchObject({ query: "updated=mfa_email_verified" });
    await expect(action(`sec01-target-${randomUUID()}@example.test`)).resolves.toBe("redirect:/settings/security?error=email_change_otp_required");
    // Typing the enrolment code into the email change step finds no email change code.
    await expect(confirmMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE, emailCode: enrolmentCode }))).resolves.toMatchObject({ query: "error=email_change_otp_expired" });
    expect(await requestsOf(user.id)).toBe(0);

    const { user: other } = await ownerWithPassword("change-cross-purpose-2");
    const changeCode = await verifyChangeCode(other.email);
    await expect(startMfaEnrollment(form())).resolves.toMatchObject({ error: "mfa_email_required" });
    const secret = forgePendingSetup(other.id);
    await expect(completeMfaEnrollment(form({ code: totpCodeForTimestamp(secret) }))).resolves.toMatchObject({ error: "mfa_email_required" });
    await expect(confirmMfaEnrollmentEmailCode(form({ emailCode: changeCode }))).resolves.toMatchObject({ query: "error=mfa_email_expired" });
    expect(await db.userMfaFactor.count({ where: { userId: other.id } })).toBe(0);
    // The email change code stays usable for its own purpose.
    await expect(accountEmailCodeState(await requireAuth(), EMAIL_CHANGE_EMAIL_PURPOSE)).resolves.toMatchObject({ status: "verified" });
  });

  it("another sign-in cannot use the owner's verified code, neither in the action nor in the change transaction", async () => {
    const { user, vendor, token: ownerToken, session: ownerSession } = await ownerWithPassword("change-cross-session");
    await verifyChangeCode(user.email);
    const intruder = await signIn(user.id, vendor.id);
    await expect(action(`sec01-intruder-${randomUUID()}@example.test`)).resolves.toBe("redirect:/settings/security?error=email_change_otp_required");
    // Even past the action, the locked transaction consumes only the requesting session's code.
    await expect(processAccountEmailChangeRequest({
      userId: user.id, sessionId: intruder.session.id, currentEmail: user.email, newEmail: `sec01-intruder-${randomUUID()}@example.test`, emailCodeRequired: true,
    })).resolves.toEqual({ outcome: "email_code_required" });
    expect(await requestsOf(user.id)).toBe(0);
    expect(await db.auditLog.count({ where: { actorId: user.id, action: "account_email_change_suppressed" } })).toBe(1);

    useSession(ownerToken);
    await expect(action(`sec01-owner-${randomUUID()}@example.test`)).resolves.toBe("redirect:/settings/security?updated=email_change_sent");
    expect(await db.userEmailChangeRequest.count({ where: { userId: user.id, initiatingSessionId: ownerSession.id } })).toBe(1);
  });

  it("the change transaction also requires the code when the locked row shows no factor", async () => {
    const { user, session } = await ownerWithPassword("change-tx-check");
    await expect(processAccountEmailChangeRequest({
      userId: user.id, sessionId: session.id, currentEmail: user.email, newEmail: `sec01-direct-${randomUUID()}@example.test`, emailCodeRequired: false,
    })).resolves.toEqual({ outcome: "email_code_required" });
    expect(await requestsOf(user.id)).toBe(0);
  });

  it("an account with a factor keeps the step-up and needs no e-mail code", async () => {
    const vendor = await createVendor("change-enrolled");
    const user = await createUser("change-enrolled-owner", { factor: true });
    await addMember(vendor.id, user.id, "owner");
    await db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPasswordAsync(PASSWORD) } });
    await signIn(user.id, vendor.id, new Date());
    await expect(requestMfaEnrollmentEmailCode(form({ purpose: EMAIL_CHANGE_EMAIL_PURPOSE }))).resolves.toEqual({ destination: "/settings/security", query: "updated=email_change_otp_not_required" });
    await expect(action(`sec01-enrolled-${randomUUID()}@example.test`)).resolves.toBe("redirect:/settings/security?updated=email_change_sent");
    expect(await requestsOf(user.id)).toBe(1);
    expect(await db.userMfaEnrollmentEmailChallenge.count({ where: { userId: user.id } })).toBe(0);
    expect(changeCodeMailsTo(user.email)).toHaveLength(0);

    // A stale verification still goes through the existing step-up.
    await signIn(user.id, vendor.id, new Date(Date.now() - 60 * 60_000));
    await expect(action(`sec01-enrolled-${randomUUID()}@example.test`)).resolves.toBe("redirect:/mfa/verify?reason=step_up&next=%2Fsettings%2Fsecurity");
  });
});

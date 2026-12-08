import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  cookies: vi.fn(),
  requireAuth: vi.fn(),
  markCurrentSessionMfaVerified: vi.fn(),
  writeAuditLog: vi.fn(),
  getDb: vi.fn(),
  parsePendingMfaSetup: vi.fn(),
  verifyTotpCode: vi.fn(),
  generateTotpSecret: vi.fn(),
  generateRecoveryCodes: vi.fn(),
  hashRecoveryCodeAsync: vi.fn(),
  encryptMfaSecret: vi.fn(),
  serializePendingMfaSetup: vi.fn(),
  hasVerifiedMfaEnrollmentEmail: vi.fn(),
  consumeVerifiedMfaEnrollmentEmail: vi.fn(),
  sendMfaEnabledNotice: vi.fn(),
  sendAccountEmailCode: vi.fn(),
  verifyAccountEmailCode: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/lib/auth", () => ({
  markCurrentSessionMfaVerified: mocks.markCurrentSessionMfaVerified,
  requireAuth: mocks.requireAuth,
}));
vi.mock("@/lib/audit", () => ({
  auditSnapshot: (value: unknown) => value,
  writeAuditLog: mocks.writeAuditLog,
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/db", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/mfa", () => ({
  encryptMfaSecret: mocks.encryptMfaSecret,
  generateTotpSecret: mocks.generateTotpSecret,
  generateRecoveryCodes: mocks.generateRecoveryCodes,
  hashRecoveryCodeAsync: mocks.hashRecoveryCodeAsync,
  MFA_RECOVERY_COOKIE: "mfa_recovery_codes",
  MFA_SETUP_COOKIE: "mfa_setup",
  parsePendingMfaSetup: mocks.parsePendingMfaSetup,
  serializePendingMfaSetup: mocks.serializePendingMfaSetup,
  serializeRecoveryCodes: vi.fn((codes: string[]) => JSON.stringify(codes)),
  verifyTotpCode: mocks.verifyTotpCode,
}));
vi.mock("@/lib/mfa-enrollment-email", () => ({
  consumeVerifiedMfaEnrollmentEmail: mocks.consumeVerifiedMfaEnrollmentEmail,
  hasVerifiedMfaEnrollmentEmail: mocks.hasVerifiedMfaEnrollmentEmail,
  sendMfaEnabledNotice: mocks.sendMfaEnabledNotice,
  sendAccountEmailCode: mocks.sendAccountEmailCode,
  verifyAccountEmailCode: mocks.verifyAccountEmailCode,
  EMAIL_CHANGE_EMAIL_PURPOSE: "email_change",
  parseAccountEmailCodePurpose: (value: unknown) => (value === "email_change" ? "email_change" : "mfa_enrollment"),
}));

import {
  completeMfaEnrollment,
  confirmMfaEnrollmentEmailCode,
  dismissMfaRecoveryCodes,
  requestMfaEnrollmentEmailCode,
  startMfaEnrollment,
} from "./mfa-enrollment";

describe("completeMfaEnrollment", () => {
  const cookieStore = {
    delete: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
  };
  const tx = {
    $queryRaw: vi.fn(),
    userSession: { findFirst: vi.fn() },
    userMfaFactor: { upsert: vi.fn(), findUnique: vi.fn() },
    userMfaEnrollmentEmailChallenge: { updateMany: vi.fn() },
    userRecoveryCode: { deleteMany: vi.fn(), createMany: vi.fn() },
  };
  const database = {
    $transaction: vi.fn(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assertServerActionSecurity.mockResolvedValue(undefined);
    mocks.cookies.mockResolvedValue(cookieStore);
    mocks.requireAuth.mockResolvedValue({
      user: { id: "owner-1", mfaFactor: null },
      session: { id: "session-1" },
      vendor: { id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin: false,
    });
    mocks.parsePendingMfaSetup.mockReturnValue({ userId: "owner-1", secret: "synthetic-totp-secret" });
    mocks.generateTotpSecret.mockReturnValue("new-synthetic-totp-secret");
    mocks.serializePendingMfaSetup.mockReturnValue("serialized-pending-cookie");
    mocks.verifyTotpCode.mockReturnValue(true);
    mocks.generateRecoveryCodes.mockReturnValue(["recovery-1", "recovery-2"]);
    mocks.hashRecoveryCodeAsync.mockImplementation(async (code: string) => `hash:${code}`);
    mocks.encryptMfaSecret.mockReturnValue("encrypted-secret");
    mocks.markCurrentSessionMfaVerified.mockResolvedValue(undefined);
    mocks.writeAuditLog.mockResolvedValue(undefined);
    mocks.getDb.mockReturnValue(database);
    database.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
    tx.$queryRaw.mockResolvedValue([{ id: "owner-1" }]);
    tx.userSession.findFirst.mockResolvedValue({ id: "session-1" });
    cookieStore.get.mockReturnValue({ value: "synthetic-pending-cookie" });
    tx.userMfaFactor.upsert.mockResolvedValue({ id: "factor-new", enabledAt: new Date("2026-12-05T01:00:00.000Z") });
    tx.userMfaFactor.findUnique.mockResolvedValue(null);
    mocks.hasVerifiedMfaEnrollmentEmail.mockResolvedValue(true);
    mocks.consumeVerifiedMfaEnrollmentEmail.mockResolvedValue(true);
    mocks.sendMfaEnabledNotice.mockResolvedValue(undefined);
  });

  describe("SEC-01: first factor needs this session's verified e-mail code", () => {
    it("start refuses to create a secret until the e-mail code was verified in this session", async () => {
      mocks.hasVerifiedMfaEnrollmentEmail.mockResolvedValue(false);
      await expect(startMfaEnrollment(new FormData())).resolves.toEqual({ destination: "/settings/security", error: "mfa_email_required" });
      expect(mocks.hasVerifiedMfaEnrollmentEmail).toHaveBeenCalledWith({ userId: "owner-1", sessionId: "session-1" });
      expect(mocks.generateTotpSecret).not.toHaveBeenCalled();
      expect(cookieStore.set).not.toHaveBeenCalled();
    });

    it("complete consumes the verified code inside the locked transaction, before writing the factor", async () => {
      await expect(completeMfaEnrollment(new FormData())).resolves.toEqual({ ok: true, destination: "/settings/security" });
      expect(mocks.consumeVerifiedMfaEnrollmentEmail).toHaveBeenCalledWith(tx, { userId: "owner-1", sessionId: "session-1" });
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.consumeVerifiedMfaEnrollmentEmail.mock.invocationCallOrder[0]!);
      expect(mocks.consumeVerifiedMfaEnrollmentEmail.mock.invocationCallOrder[0]).toBeLessThan(tx.userMfaFactor.upsert.mock.invocationCallOrder[0]!);
      expect(mocks.sendMfaEnabledNotice).toHaveBeenCalledWith(expect.objectContaining({ user: expect.objectContaining({ id: "owner-1" }) }), { id: "factor-new", enabledAt: new Date("2026-12-05T01:00:00.000Z") });
    });

    it("complete writes nothing with only the password and a valid TOTP code (no verified e-mail code)", async () => {
      mocks.consumeVerifiedMfaEnrollmentEmail.mockResolvedValue(false);
      await expect(completeMfaEnrollment(new FormData())).resolves.toEqual({ ok: false, destination: "/settings/security", error: "mfa_email_required" });
      expect(tx.userMfaFactor.upsert).not.toHaveBeenCalled();
      expect(tx.userRecoveryCode.createMany).not.toHaveBeenCalled();
      expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
      expect(cookieStore.set).not.toHaveBeenCalled();
      expect(mocks.writeAuditLog).not.toHaveBeenCalled();
      expect(mocks.sendMfaEnabledNotice).not.toHaveBeenCalled();
    });

    it("an account that already has a factor keeps its previous behaviour (no e-mail code involved)", async () => {
      mocks.requireAuth.mockResolvedValue({
        user: { id: "owner-1", mfaFactor: { id: "factor-1" } },
        session: { id: "session-1" },
        vendor: { id: "vendor-1" },
        member: { role: "owner" },
        isPlatformAdmin: false,
      });
      // m-3: the locked row still shows the factor.
      tx.userMfaFactor.findUnique.mockResolvedValue({ id: "factor-1" });
      await expect(completeMfaEnrollment(new FormData())).resolves.toEqual({ ok: true, destination: "/settings/security" });
      expect(mocks.consumeVerifiedMfaEnrollmentEmail).not.toHaveBeenCalled();
      await expect(startMfaEnrollment(new FormData())).resolves.toEqual({ destination: "/settings/security", updated: "mfa_exists" });
      expect(mocks.hasVerifiedMfaEnrollmentEmail).not.toHaveBeenCalled();
    });

    it.each([
      [{ status: "sent", expiresAt: new Date() }, "updated=mfa_email_sent"],
      [{ status: "has_factor" }, "updated=mfa_exists"],
      // n-5: a sign-in that ended before the send says so, not "MFA was not enabled".
      [{ status: "session_stale" }, "error=mfa_email_session_stale"],
      [{ status: "rate_limited", retryAfterSeconds: 60 }, "error=mfa_email_rate_limited"],
      [{ status: "locked", retryAfterSeconds: 3600 }, "error=mfa_email_locked"],
      [{ status: "failed" }, "error=mfa_email_failed"],
    ])("maps a send result %j to a fixed query", async (sendResult, query) => {
      mocks.sendAccountEmailCode.mockResolvedValue(sendResult);
      const form = new FormData();
      form.set("email", "attacker@example.test");
      await expect(requestMfaEnrollmentEmailCode(form)).resolves.toEqual({ destination: "/settings/security", query });
      expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(form);
      // Only the session's own account; the form carries no recipient.
      expect(mocks.sendAccountEmailCode).toHaveBeenCalledWith(expect.objectContaining({ user: expect.objectContaining({ id: "owner-1" }), session: { id: "session-1" } }), "mfa_enrollment");
      expect(mocks.sendAccountEmailCode.mock.calls[0]).toHaveLength(2);
    });

    it.each([
      [{ status: "verified" }, "updated=mfa_email_verified"],
      [{ status: "has_factor" }, "updated=mfa_exists"],
      [{ status: "invalid", attemptsLeft: 3, accountAttemptsLeft: 9, nextLockSeconds: 3600 }, "error=mfa_email_code"],
      [{ status: "invalid", attemptsLeft: 3, accountAttemptsLeft: 4, nextLockSeconds: 86_400 }, "error=mfa_email_code"],
      [{ status: "invalid", attemptsLeft: 3, accountAttemptsLeft: 3, nextLockSeconds: 3600 }, "error=mfa_email_code_near_lock"],
      [{ status: "invalid", attemptsLeft: 4, accountAttemptsLeft: 1, nextLockSeconds: 3600 }, "error=mfa_email_code_near_lock"],
      [{ status: "invalid", attemptsLeft: 4, accountAttemptsLeft: 3, nextLockSeconds: 86_400 }, "error=mfa_email_code_near_daily_lock"],
      [{ status: "expired" }, "error=mfa_email_expired"],
      [{ status: "locked", retryAfterSeconds: 3600 }, "error=mfa_email_locked"],
    ])("maps a verify result %j to a fixed query", async (verifyResult, query) => {
      mocks.verifyAccountEmailCode.mockResolvedValue(verifyResult);
      const form = new FormData();
      form.set("emailCode", "123456");
      await expect(confirmMfaEnrollmentEmailCode(form)).resolves.toEqual({ destination: "/settings/security", query });
      expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(form);
      expect(mocks.verifyAccountEmailCode).toHaveBeenCalledWith(expect.objectContaining({ session: { id: "session-1" } }), "mfa_enrollment", "123456");
    });

    it("stops at CSRF before any e-mail code work", async () => {
      mocks.assertServerActionSecurity.mockRejectedValue(new Error("csrf"));
      await expect(requestMfaEnrollmentEmailCode(new FormData())).rejects.toThrow("csrf");
      await expect(confirmMfaEnrollmentEmailCode(new FormData())).rejects.toThrow("csrf");
      expect(mocks.sendAccountEmailCode).not.toHaveBeenCalled();
      expect(mocks.verifyAccountEmailCode).not.toHaveBeenCalled();
    });

    it.each([
      [{ status: "sent", expiresAt: new Date() }, "updated=email_change_otp_sent"],
      [{ status: "has_factor" }, "updated=email_change_otp_not_required"],
      [{ status: "session_stale" }, "error=email_change_otp_session_stale"],
      [{ status: "rate_limited", retryAfterSeconds: 60 }, "error=email_change_otp_rate_limited"],
      [{ status: "locked", retryAfterSeconds: 3600 }, "error=email_change_otp_locked"],
      [{ status: "failed" }, "error=email_change_otp_failed"],
    ])("M-1: a login email change code (%j) returns to the security settings page", async (sendResult, query) => {
      mocks.sendAccountEmailCode.mockResolvedValue(sendResult);
      const form = new FormData();
      form.set("purpose", "email_change");
      await expect(requestMfaEnrollmentEmailCode(form)).resolves.toEqual({ destination: "/settings/security", query });
      expect(mocks.sendAccountEmailCode).toHaveBeenCalledWith(expect.anything(), "email_change");
    });

    it.each([
      [{ status: "invalid", attemptsLeft: 2, accountAttemptsLeft: 5, nextLockSeconds: 3600 }, "error=email_change_otp_code"],
      [{ status: "invalid", attemptsLeft: 2, accountAttemptsLeft: 2, nextLockSeconds: 3600 }, "error=email_change_otp_code_near_lock"],
      [{ status: "invalid", attemptsLeft: 2, accountAttemptsLeft: 1, nextLockSeconds: 86_400 }, "error=email_change_otp_code_near_daily_lock"],
      [{ status: "locked", retryAfterSeconds: 86_400 }, "error=email_change_otp_locked"],
    ])("A8-06: a login email change verify result %j warns before the account lock", async (verifyResult, query) => {
      mocks.verifyAccountEmailCode.mockResolvedValue(verifyResult);
      const form = new FormData();
      form.set("purpose", "email_change");
      form.set("emailCode", "123456");
      await expect(confirmMfaEnrollmentEmailCode(form)).resolves.toEqual({ destination: "/settings/security", query });
    });

    it("an unknown purpose falls back to enrolment", async () => {
      mocks.verifyAccountEmailCode.mockResolvedValue({ status: "verified" });
      const form = new FormData();
      form.set("purpose", "password_reset");
      await expect(confirmMfaEnrollmentEmailCode(form)).resolves.toEqual({ destination: "/settings/security", query: "updated=mfa_email_verified" });
      expect(mocks.verifyAccountEmailCode).toHaveBeenCalledWith(expect.anything(), "mfa_enrollment", null);
    });

    it("m-3: a factor the session saw but the locked row no longer has still needs the e-mail code", async () => {
      mocks.requireAuth.mockResolvedValue({
        user: { id: "owner-1", mfaFactor: { id: "factor-removed" } },
        session: { id: "session-1" },
        vendor: { id: "vendor-1" },
        member: { role: "owner" },
        isPlatformAdmin: false,
      });
      tx.userMfaFactor.findUnique.mockResolvedValue(null);
      mocks.consumeVerifiedMfaEnrollmentEmail.mockResolvedValue(false);
      await expect(completeMfaEnrollment(new FormData())).resolves.toEqual({ ok: false, destination: "/settings/security", error: "mfa_email_required" });
      expect(tx.userMfaFactor.findUnique).toHaveBeenCalledWith({ where: { userId: "owner-1" }, select: { id: true } });
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.userMfaFactor.findUnique.mock.invocationCallOrder[0]!);
      expect(mocks.consumeVerifiedMfaEnrollmentEmail).toHaveBeenCalledOnce();
      expect(tx.userMfaFactor.upsert).not.toHaveBeenCalled();
    });

    it("m-3: a factor added under the lock by another sign-in does not let a session without one skip the code", async () => {
      tx.userMfaFactor.findUnique.mockResolvedValue({ id: "factor-from-elsewhere" });
      mocks.consumeVerifiedMfaEnrollmentEmail.mockResolvedValue(false);
      await expect(completeMfaEnrollment(new FormData())).resolves.toEqual({ ok: false, destination: "/settings/security", error: "mfa_email_required" });
      expect(tx.userMfaFactor.upsert).not.toHaveBeenCalled();
    });
  });

  it("returns a bounded success path after committing MFA state", async () => {
    const result = await completeMfaEnrollment(new FormData());

    expect(result).toEqual({ ok: true, destination: "/settings/security" });
    expect(database.$transaction).toHaveBeenCalledOnce();
    expect(cookieStore.delete).toHaveBeenCalledWith("mfa_setup");
    expect(cookieStore.set).toHaveBeenCalledWith(
      "mfa_recovery_codes",
      JSON.stringify(["recovery-1", "recovery-2"]),
      expect.any(Object),
    );
    expect(mocks.markCurrentSessionMfaVerified).toHaveBeenCalledOnce();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "mfa_enabled" }));
  });

  it("writes the factor only under the User row lock, after re-checking this session", async () => {
    await completeMfaEnrollment(new FormData());
    expect(tx.$queryRaw).toHaveBeenCalledOnce();
    expect(String((tx.$queryRaw.mock.calls[0]![0] as TemplateStringsArray).join("?"))).toContain("FOR UPDATE");
    expect(tx.userSession.findFirst).toHaveBeenCalledWith({
      where: { id: "session-1", userId: "owner-1", revokedAt: null, expiresAt: { gt: expect.any(Date) } },
      select: { id: true },
    });
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.userMfaFactor.upsert.mock.invocationCallOrder[0]!);
    expect(tx.userRecoveryCode.createMany).toHaveBeenCalledWith({ data: [{ userId: "owner-1", codeHash: "hash:recovery-1" }, { userId: "owner-1", codeHash: "hash:recovery-2" }] });
  });

  it.each([
    ["the session was revoked meanwhile (e.g. by a login email change revert)", () => tx.userSession.findFirst.mockResolvedValue(null)],
    ["the account is gone or suspended", () => tx.$queryRaw.mockResolvedValue([])],
  ])("writes nothing when %s", async (_label, arrange) => {
    arrange();
    await expect(completeMfaEnrollment(new FormData())).resolves.toEqual({ ok: false, destination: "/settings/security", error: "session_stale" });
    expect(tx.userMfaFactor.upsert).not.toHaveBeenCalled();
    expect(tx.userRecoveryCode.createMany).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
    expect(cookieStore.set).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("starts owner enrollment through the shared security and cookie transition", async () => {
    const result = await startMfaEnrollment(new FormData());

    expect(result).toEqual({ destination: "/settings/security", updated: "mfa_started" });
    expect(mocks.generateTotpSecret).toHaveBeenCalledOnce();
    expect(mocks.serializePendingMfaSetup).toHaveBeenCalledWith("new-synthetic-totp-secret", "owner-1");
    expect(cookieStore.set).toHaveBeenCalledWith(
      "mfa_setup",
      "serialized-pending-cookie",
      expect.any(Object),
    );
    expect(cookieStore.delete).toHaveBeenCalledWith("mfa_recovery_codes");
  });

  it("does not replace an existing factor and returns a bounded state", async () => {
    mocks.requireAuth.mockResolvedValue({
      user: { id: "owner-1", mfaFactor: { id: "factor-1" } },
      session: { id: "session-1" },
      vendor: { id: "vendor-1" },
      member: { role: "owner" },
      isPlatformAdmin: false,
    });

    const result = await startMfaEnrollment(new FormData());

    expect(result).toEqual({ destination: "/settings/security", updated: "mfa_exists" });
    expect(mocks.generateTotpSecret).not.toHaveBeenCalled();
    expect(cookieStore.set).not.toHaveBeenCalled();
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });

  it("returns an error without mutating MFA state for an invalid code", async () => {
    mocks.verifyTotpCode.mockReturnValue(false);

    const result = await completeMfaEnrollment(new FormData());

    expect(result).toEqual({ ok: false, destination: "/settings/security", error: "mfa_code" });
    expect(database.$transaction).not.toHaveBeenCalled();
    expect(cookieStore.delete).not.toHaveBeenCalled();
    expect(cookieStore.set).not.toHaveBeenCalled();
    expect(mocks.markCurrentSessionMfaVerified).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("dismisses recovery codes through the shared CSRF, auth and cookie boundary", async () => {
    mocks.requireAuth.mockResolvedValue({
      user: { id: "admin-1", mfaFactor: { id: "factor-1" } },
      vendor: null,
      member: null,
      isPlatformAdmin: true,
    });
    const formData = new FormData();

    const result = await dismissMfaRecoveryCodes(formData);

    expect(result).toEqual({ destination: "/mfa/verify" });
    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(cookieStore.delete).toHaveBeenCalledWith("mfa_recovery_codes");
  });

  it("keeps a requested return behind verification after recovery acknowledgement", async () => {
    const formData = new FormData();
    formData.set("next", "/orders?status=paid");
    expect(await dismissMfaRecoveryCodes(formData)).toEqual({ destination: "/mfa/verify?next=%2Forders%3Fstatus%3Dpaid" });
    expect(mocks.assertServerActionSecurity).toHaveBeenCalledWith(formData);
    expect(cookieStore.delete).toHaveBeenCalledWith("mfa_recovery_codes");
  });

  it("discards an external return after recovery acknowledgement", async () => {
    const formData = new FormData();
    formData.set("next", "//outside.invalid");
    expect(await dismissMfaRecoveryCodes(formData)).toEqual({ destination: "/settings/security" });
  });

  describe("partner-only accounts", () => {
    beforeEach(() => {
      mocks.requireAuth.mockResolvedValue({
        user: { id: "owner-1", mfaFactor: null },
      session: { id: "session-1" },
        vendor: null,
        member: null,
        isPlatformAdmin: false,
        partnerPortalOnly: true,
      });
    });

    it("starts, completes and dismisses enrollment on the standalone setup page", async () => {
      // Partners never open /settings/security, where QR codes and recovery codes live for staff.
      await expect(startMfaEnrollment(new FormData())).resolves.toEqual({ destination: "/mfa/setup", updated: "mfa_started" });
      await expect(completeMfaEnrollment(new FormData())).resolves.toMatchObject({ destination: "/mfa/setup" });
      await expect(dismissMfaRecoveryCodes(new FormData())).resolves.toEqual({ destination: "/mfa/setup" });
    });

    it("still returns behind verification when a return path is requested", async () => {
      const form = new FormData();
      form.set("next", "/affiliate-portal");
      await expect(dismissMfaRecoveryCodes(form)).resolves.toEqual({ destination: "/mfa/verify?next=%2Faffiliate-portal" });
    });
  });
});

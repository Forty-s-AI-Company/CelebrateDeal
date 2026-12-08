import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  security: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  change: vi.fn(),
  find: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string): never => { throw new Error(`redirect:${path}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.security }));
// The real step-up guard runs on top of the mocked platform-admin check.
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/audit", () => ({ requestAuditMeta: async () => ({ ipAddress: "203.0.113.9", userAgent: "synthetic-agent" }) }));
vi.mock("@/lib/account-login-email-support", () => ({
  changeAccountLoginEmailBySupport: mocks.change,
  lookupAccountForLoginEmailChange: mocks.find,
}));

import { changeAccountLoginEmailBySupportAction, lookupAccountForLoginEmailChangeAction } from "./account-login-email-support-actions";

const BASE = "/admin/account-holds";
const SECTION = "#login-email-change";

function admin(mfaVerifiedAt: Date | null = new Date()) {
  return { user: { id: "admin-1", mfaFactor: { id: "factor-admin" } }, session: { id: "session-admin", mfaVerifiedAt } };
}

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

const REASON = "Company domain expired; owner cannot receive mail.";
const NOTE = "Ticket CS-1024; matched beta agreement signer and last invoice.";

function change(fields: Record<string, string> = {}) {
  return form({
    userId: "user-1",
    confirmation: "o***@example.test",
    newEmail: "owner-new@example.test",
    newEmailRepeat: "owner-new@example.test",
    reason: REASON,
    verificationNote: NOTE,
    ...fields,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue(admin());
  mocks.change.mockResolvedValue({ status: "changed" });
  mocks.find.mockResolvedValue("user-1");
});

describe("changeAccountLoginEmailBySupportAction", () => {
  it("changes the named account as the signed-in platform admin and passes the form through untouched", async () => {
    await expect(changeAccountLoginEmailBySupportAction(change({ actorId: "forged" }))).rejects.toThrow(`redirect:${BASE}?emailChanged=1${SECTION}`);
    expect(mocks.change).toHaveBeenCalledWith({
      userId: "user-1",
      actorId: "admin-1",
      confirmation: "o***@example.test",
      newEmail: "owner-new@example.test",
      newEmailRepeat: "owner-new@example.test",
      reason: REASON,
      verificationNote: NOTE,
      ipAddress: "203.0.113.9",
      userAgent: "synthetic-agent",
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith(BASE);
  });

  it("checks CSRF, then the platform-admin guard, before reading the form", async () => {
    mocks.security.mockRejectedValue(new Error("csrf"));
    await expect(changeAccountLoginEmailBySupportAction(change())).rejects.toThrow("csrf");
    expect(mocks.requireFinanceAdmin).not.toHaveBeenCalled();
    mocks.security.mockResolvedValue(undefined);
    // A merchant owner (or any account that is not a platform admin) is sent away by the guard.
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));
    await expect(changeAccountLoginEmailBySupportAction(change())).rejects.toThrow("redirect:/dashboard");
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("requires a recent MFA step-up", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue(admin(new Date(Date.now() - 60 * 60_000)));
    await expect(changeAccountLoginEmailBySupportAction(change())).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Fadmin%2Faccount-holds");
    mocks.requireFinanceAdmin.mockResolvedValue(admin(null));
    await expect(changeAccountLoginEmailBySupportAction(change())).rejects.toThrow("redirect:/mfa/verify?reason=step_up");
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("refuses the admin's own account, malformed ids and a missing confirmation before the database", async () => {
    await expect(changeAccountLoginEmailBySupportAction(change({ userId: "admin-1" }))).rejects.toThrow(`redirect:${BASE}?emailUser=admin-1&emailError=self${SECTION}`);
    await expect(changeAccountLoginEmailBySupportAction(change({ userId: "../../x" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_found${SECTION}`);
    await expect(changeAccountLoginEmailBySupportAction(change({ confirmation: "  " }))).rejects.toThrow(`redirect:${BASE}?emailUser=user-1&emailError=confirmation_mismatch${SECTION}`);
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it.each([
    "not_found", "not_active", "self", "platform_role", "has_mfa", "actor_not_allowed", "confirmation_mismatch",
    "invalid_reason", "invalid_note", "invalid_email", "email_mismatch", "same_email", "email_taken", "retry",
  ] as const)("reports %s from the library without any address in the URL", async (status) => {
    mocks.change.mockResolvedValue({ status });
    const error = await changeAccountLoginEmailBySupportAction(change()).catch((caught: Error) => caught);
    expect((error as Error).message).toBe(`redirect:${BASE}?emailUser=user-1&emailError=${status}${SECTION}`);
    expect((error as Error).message).not.toContain("example.test");
  });
});

describe("lookupAccountForLoginEmailChangeAction", () => {
  it("finds the account by email as the signed-in admin and puts only its id in the URL", async () => {
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "owner@example.test", actorId: "forged" }))).rejects.toThrow(`redirect:${BASE}?emailUser=user-1${SECTION}`);
    expect(mocks.find).toHaveBeenCalledWith({ email: "owner@example.test", actorId: "admin-1", ipAddress: "203.0.113.9", userAgent: "synthetic-agent" });
    mocks.find.mockResolvedValue(null);
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "nobody@example.test" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_found${SECTION}`);
  });

  it("is guarded like the change itself", async () => {
    mocks.security.mockRejectedValue(new Error("csrf"));
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "owner@example.test" }))).rejects.toThrow("csrf");
    mocks.security.mockResolvedValue(undefined);
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "owner@example.test" }))).rejects.toThrow("redirect:/dashboard");
    mocks.requireFinanceAdmin.mockResolvedValue(admin(null));
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "owner@example.test" }))).rejects.toThrow("redirect:/mfa/verify?reason=step_up");
    expect(mocks.find).not.toHaveBeenCalled();
  });
});

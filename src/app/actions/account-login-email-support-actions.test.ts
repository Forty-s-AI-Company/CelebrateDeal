import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  security: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  request: vi.fn(),
  approve: vi.fn(),
  cancel: vi.fn(),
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
  requestSupportLoginEmailChange: mocks.request,
  approveSupportLoginEmailChange: mocks.approve,
  cancelSupportLoginEmailChange: mocks.cancel,
  lookupAccountForLoginEmailChange: mocks.find,
}));

import {
  approveSupportLoginEmailChangeAction,
  cancelSupportLoginEmailChangeAction,
  lookupAccountForLoginEmailChangeAction,
  requestSupportLoginEmailChangeAction,
} from "./account-login-email-support-actions";

const BASE = "/admin/account-holds";
const SECTION = "#login-email-change";
const ACTOR = { actorId: "admin-1", ipAddress: "203.0.113.9", userAgent: "synthetic-agent" };

function admin(mfaVerifiedAt: Date | null = new Date()) {
  return { user: { id: "admin-1", mfaFactor: { id: "factor-admin" } }, session: { id: "session-admin", mfaVerifiedAt } };
}

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

const REASON = "Company domain expired; owner cannot receive mail.";
const NOTE = "Ticket CS-1024; owner approval OA-77; matched beta agreement signer.";

function requestForm(fields: Record<string, string> = {}) {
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

function approveForm(fields: Record<string, string> = {}) {
  return form({ requestId: "req-1", confirmation: "o***@example.test", ...fields });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue(admin());
  mocks.request.mockResolvedValue({ status: "requested", requestId: "req-1" });
  mocks.approve.mockResolvedValue({ status: "changed", vendorNotSynced: false });
  mocks.cancel.mockResolvedValue({ status: "cancelled" });
  mocks.find.mockResolvedValue("user-1");
});

type Action = (formData: FormData) => Promise<void>;
const guarded: Array<[string, Action, () => FormData, () => unknown]> = [
  ["lookup", lookupAccountForLoginEmailChangeAction, () => form({ email: "owner@example.test" }), () => mocks.find],
  ["request", requestSupportLoginEmailChangeAction, requestForm, () => mocks.request],
  ["approve", approveSupportLoginEmailChangeAction, approveForm, () => mocks.approve],
  ["cancel", cancelSupportLoginEmailChangeAction, approveForm, () => mocks.cancel],
];

describe.each(guarded)("%s guard", (_name, action, build, library) => {
  it("checks CSRF before anything else", async () => {
    mocks.security.mockRejectedValue(new Error("csrf"));
    await expect(action(build())).rejects.toThrow("csrf");
    expect(mocks.requireFinanceAdmin).not.toHaveBeenCalled();
    expect(library()).not.toHaveBeenCalled();
  });

  it("sends a merchant owner or any other non platform admin away", async () => {
    mocks.requireFinanceAdmin.mockRejectedValue(new Error("redirect:/dashboard"));
    await expect(action(build())).rejects.toThrow("redirect:/dashboard");
    expect(library()).not.toHaveBeenCalled();
  });

  it("requires a recent MFA step-up", async () => {
    mocks.requireFinanceAdmin.mockResolvedValue(admin(new Date(Date.now() - 60 * 60_000)));
    await expect(action(build())).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Fadmin%2Faccount-holds");
    mocks.requireFinanceAdmin.mockResolvedValue(admin(null));
    await expect(action(build())).rejects.toThrow("redirect:/mfa/verify?reason=step_up");
    expect(library()).not.toHaveBeenCalled();
  });
});

describe("requestSupportLoginEmailChangeAction", () => {
  it("stores the request as the signed-in admin and passes the form through untouched", async () => {
    await expect(requestSupportLoginEmailChangeAction(requestForm({ actorId: "forged" }))).rejects.toThrow(`redirect:${BASE}?emailRequested=1${SECTION}`);
    expect(mocks.request).toHaveBeenCalledWith({
      userId: "user-1",
      confirmation: "o***@example.test",
      newEmail: "owner-new@example.test",
      newEmailRepeat: "owner-new@example.test",
      reason: REASON,
      verificationNote: NOTE,
      ...ACTOR,
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith(BASE);
  });

  it("refuses the admin's own account and malformed ids before the database", async () => {
    await expect(requestSupportLoginEmailChangeAction(requestForm({ userId: "admin-1" }))).rejects.toThrow(`redirect:${BASE}?emailUser=admin-1&emailError=self${SECTION}`);
    await expect(requestSupportLoginEmailChangeAction(requestForm({ userId: "../../x" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_found${SECTION}`);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    "not_found", "not_active", "self", "platform_role", "has_mfa", "actor_not_allowed", "confirmation_mismatch",
    "invalid_reason", "invalid_note", "invalid_email", "email_mismatch", "same_email", "email_taken",
    "recent_mfa_removal", "revert_window_open", "change_locked", "pending_exists", "retry",
  ] as const)("reports %s without any address in the URL", async (status) => {
    mocks.request.mockResolvedValue({ status });
    const error = await requestSupportLoginEmailChangeAction(requestForm()).catch((caught: Error) => caught);
    expect((error as Error).message).toBe(`redirect:${BASE}?emailUser=user-1&emailError=${status}${SECTION}`);
    expect((error as Error).message).not.toContain("example.test");
  });
});

describe("approveSupportLoginEmailChangeAction", () => {
  it("approves as the signed-in admin and passes only the request id and confirmation", async () => {
    await expect(approveSupportLoginEmailChangeAction(approveForm({ actorId: "forged", newEmail: "evil@example.test" }))).rejects.toThrow(`redirect:${BASE}?emailChanged=1${SECTION}`);
    expect(mocks.approve).toHaveBeenCalledWith({ requestId: "req-1", confirmation: "o***@example.test", ...ACTOR });
    expect(mocks.revalidatePath).toHaveBeenCalledWith(BASE);
  });

  it("tells the admin when the founder's vendor email was not synced", async () => {
    mocks.approve.mockResolvedValue({ status: "changed", vendorNotSynced: true });
    await expect(approveSupportLoginEmailChangeAction(approveForm())).rejects.toThrow(`redirect:${BASE}?emailChanged=1&vendorNotSynced=1${SECTION}`);
  });

  it("tells the admin how many minutes are left when approving too early (a number only)", async () => {
    mocks.approve.mockResolvedValue({ status: "too_early", waitMinutes: 12 });
    await expect(approveSupportLoginEmailChangeAction(approveForm())).rejects.toThrow(`redirect:${BASE}?emailError=too_early&emailWait=12${SECTION}`);
  });

  it("refuses a malformed request id before the database", async () => {
    await expect(approveSupportLoginEmailChangeAction(approveForm({ requestId: "x' OR 1=1" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_pending${SECTION}`);
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it.each([
    "not_pending", "own_request", "too_early", "actor_not_allowed", "requester_not_allowed", "confirmation_mismatch", "account_changed",
    "not_active", "platform_role", "has_mfa", "recent_mfa_removal", "revert_window_open", "change_locked",
    "email_taken", "vendor_email_taken", "retry",
  ] as const)("reports %s without any address in the URL", async (status) => {
    mocks.approve.mockResolvedValue({ status });
    const error = await approveSupportLoginEmailChangeAction(approveForm()).catch((caught: Error) => caught);
    expect((error as Error).message).toBe(`redirect:${BASE}?emailError=${status}${SECTION}`);
  });
});

describe("cancelSupportLoginEmailChangeAction", () => {
  it("cancels as the signed-in admin", async () => {
    await expect(cancelSupportLoginEmailChangeAction(form({ requestId: "req-1", actorId: "forged" }))).rejects.toThrow(`redirect:${BASE}?emailCancelled=1${SECTION}`);
    expect(mocks.cancel).toHaveBeenCalledWith({ requestId: "req-1", ...ACTOR });
  });

  it("refuses a malformed id and reports library refusals", async () => {
    await expect(cancelSupportLoginEmailChangeAction(form({ requestId: "" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_pending${SECTION}`);
    expect(mocks.cancel).not.toHaveBeenCalled();
    mocks.cancel.mockResolvedValue({ status: "not_pending" });
    await expect(cancelSupportLoginEmailChangeAction(form({ requestId: "req-1" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_pending${SECTION}`);
  });
});

describe("lookupAccountForLoginEmailChangeAction", () => {
  it("finds the account by email as the signed-in admin and puts only its id in the URL", async () => {
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "owner@example.test", actorId: "forged" }))).rejects.toThrow(`redirect:${BASE}?emailUser=user-1${SECTION}`);
    expect(mocks.find).toHaveBeenCalledWith({ email: "owner@example.test", ...ACTOR });
    mocks.find.mockResolvedValue(null);
    await expect(lookupAccountForLoginEmailChangeAction(form({ email: "nobody@example.test" }))).rejects.toThrow(`redirect:${BASE}?emailError=not_found${SECTION}`);
  });
});

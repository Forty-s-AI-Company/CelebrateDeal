import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertServerActionSecurity: vi.fn(),
  requireAuth: vi.fn(),
  getOrCreate: vi.fn(),
  revalidatePath: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
}));

vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/auth", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ marker: "db" }) }));
vi.mock("@/lib/platform-referral-self-serve", () => ({ getOrCreateSelfServePlatformReferralCode: mocks.getOrCreate }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

import { claimPlatformReferralCodeAction } from "./platform-referral-actions";

function forgedForm() {
  const form = new FormData();
  form.set("csrfToken", "token");
  // None of these may influence the result.
  form.set("ownerUserId", "user-victim");
  form.set("userId", "user-victim");
  form.set("codeId", "code-victim");
  form.set("commissionRateBps", "10000");
  form.set("code", "chosen-code");
  return form;
}

const vendorMember = { user: { id: "user-session" }, vendor: { id: "vendor-1" }, member: { id: "member-1" }, suspendedVendor: null, mfaEnrollmentRequired: false };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertServerActionSecurity.mockResolvedValue(undefined);
  mocks.requireAuth.mockResolvedValue(vendorMember);
  mocks.getOrCreate.mockResolvedValue({ code: { id: "code-1" }, created: true });
});

describe("claimPlatformReferralCodeAction", () => {
  it("creates the code for the session user only, ignoring forged owner, code and rate fields", async () => {
    await expect(claimPlatformReferralCodeAction(forgedForm())).rejects.toThrow("redirect:/referrals?status=code_ready");

    expect(mocks.getOrCreate).toHaveBeenCalledTimes(1);
    expect(mocks.getOrCreate).toHaveBeenCalledWith({ marker: "db" }, { userId: "user-session" });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/referrals");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/affiliate-portal/referrals");
  });

  it("returns a user without a back-office vendor to the standalone page", async () => {
    mocks.requireAuth.mockResolvedValue({ ...vendorMember, vendor: null, member: null, partnerPortalOnly: true });

    await expect(claimPlatformReferralCodeAction(forgedForm())).rejects.toThrow("redirect:/affiliate-portal/referrals?status=code_ready");
    expect(mocks.getOrCreate).toHaveBeenCalledWith({ marker: "db" }, { userId: "user-session" });
  });

  it("creates nothing without a valid CSRF token", async () => {
    mocks.assertServerActionSecurity.mockRejectedValue(new Error("Invalid CSRF token."));

    await expect(claimPlatformReferralCodeAction(forgedForm())).rejects.toThrow("Invalid CSRF token.");
    expect(mocks.requireAuth).not.toHaveBeenCalled();
    expect(mocks.getOrCreate).not.toHaveBeenCalled();
  });

  it("sends a member of a suspended vendor to the suspended page before creating anything", async () => {
    mocks.requireAuth.mockResolvedValue({ ...vendorMember, vendor: null, member: null, suspendedVendor: { id: "vendor-1" } });

    await expect(claimPlatformReferralCodeAction(forgedForm())).rejects.toThrow("redirect:/vendor-suspended");
    expect(mocks.getOrCreate).not.toHaveBeenCalled();
  });

  it("sends a member who must enrol MFA through the back-office guard first", async () => {
    mocks.requireAuth.mockResolvedValue({ ...vendorMember, vendor: null, member: null, mfaEnrollmentRequired: true });

    await expect(claimPlatformReferralCodeAction(forgedForm())).rejects.toThrow("redirect:/referrals");
    expect(mocks.getOrCreate).not.toHaveBeenCalled();
  });

  it("does not run when the user is signed out", async () => {
    mocks.requireAuth.mockImplementation(() => mocks.redirect("/login"));

    await expect(claimPlatformReferralCodeAction(forgedForm())).rejects.toThrow("redirect:/login");
    expect(mocks.getOrCreate).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  security: vi.fn(), limit: vi.fn(), findInvitation: vi.fn(), accept: vi.fn(), currentAuth: vi.fn(), hash: vi.fn(), consentCopies: vi.fn(),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/app-url", () => ({ getCanonicalAppUrl: () => "http://127.0.0.1:31027" }));
vi.mock("@/lib/auth", () => ({ getCurrentAuth: mocks.currentAuth }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.security }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/password", () => ({ hashPasswordAsync: mocks.hash }));
vi.mock("@/lib/policy-consent-copy", () => ({ scheduleRegistrationPolicyConsentCopies: mocks.consentCopies }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));
vi.mock("@/lib/vendor-member-invitation", () => ({ findPendingVendorMemberInvitation: mocks.findInvitation, acceptVendorMemberInvitation: mocks.accept }));

import { acceptVendorMemberInvitationAction } from "./vendor-member-invitation-actions";
import { InvalidCsrfTokenError } from "@/lib/csrf-error";

function form(values: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ token: "synthetic-invitation-token", name: "Synthetic Member", password: "synthetic-member-pass-2026", confirmPassword: "synthetic-member-pass-2026", acceptPolicies: "on", ...values })) data.set(key, value);
  return data;
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.limit.mockResolvedValue(null);
  mocks.findInvitation.mockResolvedValue(null);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

function expectNothingRan() {
  expect(mocks.limit).not.toHaveBeenCalled();
  expect(mocks.findInvitation).not.toHaveBeenCalled();
  expect(mocks.currentAuth).not.toHaveBeenCalled();
  expect(mocks.hash).not.toHaveBeenCalled();
  expect(mocks.accept).not.toHaveBeenCalled();
  expect(mocks.consentCopies).not.toHaveBeenCalled();
}

describe("invitation acceptance left open past its CSRF token", () => {
  it("returns to the same invitation with a plain notice and nothing the visitor typed", async () => {
    mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

    const error = await acceptVendorMemberInvitationAction(form()).then(() => new Error("no redirect"), (caught: unknown) => caught as Error);
    expect(error.message).toBe("redirect:/invitations/accept?token=synthetic-invitation-token&error=form_expired");
    expect(error.message).not.toMatch(/Synthetic Member|member-pass/u);
    expect(warn).toHaveBeenCalledWith("pre_session_form_token_rejected", { form: "/invitations/accept" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic-invitation-token");
    expectNothingRan();
  });

  it("encodes the token so it cannot add or replace query parameters", async () => {
    mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(acceptVendorMemberInvitationAction(form({ token: "abc&error=invalid&next=//evil.example" }))).rejects.toThrow(
      /^redirect:\/invitations\/accept\?token=abc%26error%3Dinvalid%26next%3D%2F%2Fevil\.example&error=form_expired$/u,
    );
    expectNothingRan();
  });

  it.each([["missing", ""], ["oversized", "x".repeat(257)]])("leaves a %s token out of the redirect", async (_label, token) => {
    mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(acceptVendorMemberInvitationAction(form({ token }))).rejects.toThrow(/^redirect:\/invitations\/accept\?error=form_expired$/u);
    expectNothingRan();
  });

  it("still throws a cross-origin failure unchanged", async () => {
    mocks.security.mockRejectedValueOnce(new Error("Invalid request origin."));

    await expect(acceptVendorMemberInvitationAction(form())).rejects.toThrow(/^Invalid request origin\.$/u);
    expect(warn).not.toHaveBeenCalled();
    expectNothingRan();
  });

  it("runs the acceptance checks as before with a valid token", async () => {
    await expect(acceptVendorMemberInvitationAction(form())).rejects.toThrow(
      /^redirect:\/invitations\/accept\?token=synthetic-invitation-token&error=invalid$/u,
    );
    expect(mocks.security).toHaveBeenCalledOnce();
    expect(mocks.limit).toHaveBeenCalledOnce();
    expect(mocks.findInvitation).toHaveBeenCalledWith(expect.anything(), "synthetic-invitation-token");
    expect(warn).not.toHaveBeenCalled();
  });
});

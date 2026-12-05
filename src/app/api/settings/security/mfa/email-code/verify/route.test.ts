import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  confirmMfaEnrollmentEmailCode: vi.fn(),
}));

vi.mock("@/lib/mfa-enrollment", () => ({
  confirmMfaEnrollmentEmailCode: mocks.confirmMfaEnrollmentEmailCode,
}));

import { POST } from "./route";

describe("MFA enrolment e-mail code verify route (SEC-01)", () => {
  beforeEach(() => {
    mocks.confirmMfaEnrollmentEmailCode.mockReset();
  });

  it.each([
    ["updated=mfa_email_verified", "updated", "mfa_email_verified"],
    ["error=mfa_email_code", "error", "mfa_email_code"],
    ["error=mfa_email_expired", "error", "mfa_email_expired"],
  ])("redirects with %s and never echoes the typed code", async (query, key, value) => {
    mocks.confirmMfaEnrollmentEmailCode.mockResolvedValue({ destination: "/mfa/setup", query });
    const body = new FormData();
    body.set("emailCode", "123456");
    body.set("next", "/admin/billing/dashboard");
    const response = await POST(new Request("https://app.example.test/api/settings/security/mfa/email-code/verify", { method: "POST", body }));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/mfa/setup");
    expect(location.searchParams.get(key)).toBe(value);
    expect(location.searchParams.get("next")).toBe("/admin/billing/dashboard");
    expect(location.href).not.toContain("123456");
    expect(mocks.confirmMfaEnrollmentEmailCode).toHaveBeenCalledWith(body);
  });
});

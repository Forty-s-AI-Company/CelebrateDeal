import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requestMfaEnrollmentEmailCode: vi.fn(),
}));

vi.mock("@/lib/mfa-enrollment", () => ({
  requestMfaEnrollmentEmailCode: mocks.requestMfaEnrollmentEmailCode,
}));

import { POST } from "./route";

describe("MFA enrolment e-mail code send route (SEC-01)", () => {
  beforeEach(() => {
    mocks.requestMfaEnrollmentEmailCode.mockReset();
  });

  it("redirects to the setup page with the fixed result and only a validated return path", async () => {
    mocks.requestMfaEnrollmentEmailCode.mockResolvedValue({ destination: "/mfa/setup", query: "updated=mfa_email_sent" });
    for (const next of ["/orders?status=paid", "//outside.invalid"]) {
      const body = new FormData();
      body.set("next", next);
      // A recipient in the form is never read: the helper e-mails the account's own login address.
      body.set("email", "someone-else@example.test");
      const response = await POST(new Request("https://app.example.test/api/settings/security/mfa/email-code/send", { method: "POST", body }));
      expect(response.status).toBe(303);
      const location = new URL(response.headers.get("location")!);
      expect(location.origin).toBe("https://app.example.test");
      expect(location.pathname).toBe("/mfa/setup");
      expect(location.searchParams.get("updated")).toBe("mfa_email_sent");
      expect(location.searchParams.get("next")).toBe(next.startsWith("//") ? null : next);
      expect([...location.searchParams.keys()]).not.toContain("email");
      expect(mocks.requestMfaEnrollmentEmailCode).toHaveBeenLastCalledWith(body);
    }
  });

  it("keeps the validated browser origin and reports a refused send", async () => {
    mocks.requestMfaEnrollmentEmailCode.mockResolvedValue({ destination: "/settings/security", query: "error=mfa_email_rate_limited" });
    const response = await POST(new Request("http://127.0.0.1:31023/api/settings/security/mfa/email-code/send", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:31023" },
      body: new FormData(),
    }));
    expect(response.headers.get("location")).toBe("http://127.0.0.1:31023/settings/security?error=mfa_email_rate_limited");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ security: vi.fn(), redirect: vi.fn((path: string) => { throw new Error(`redirect:${path}`); }) }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.security }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

import { InvalidCsrfTokenError, isInvalidCsrfTokenError } from "@/lib/csrf-error";
import { assertPreSessionFormSecurity } from "@/lib/pre-session-form-security";

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mocks.security.mockReset().mockResolvedValue(undefined);
  mocks.redirect.mockClear();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe("assertPreSessionFormSecurity", () => {
  it("lets a form with a valid token through without redirecting or logging", async () => {
    const formData = new FormData();

    await expect(assertPreSessionFormSecurity(formData, "/login?error=expired")).resolves.toBeUndefined();
    expect(mocks.security).toHaveBeenCalledWith(formData);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends a stale form back to its page and logs only the page path", async () => {
    mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(assertPreSessionFormSecurity(new FormData(), "/invitations/accept?token=secret-token&error=form_expired")).rejects.toThrow(
      /^redirect:\/invitations\/accept\?token=secret-token&error=form_expired$/u,
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("pre_session_form_token_rejected", { form: "/invitations/accept" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
  });

  it("logs the caller's page label instead of the path when one is given", async () => {
    mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(assertPreSessionFormSecurity(new FormData(), "/portal/teacher/login?error=form_expired", "/portal/[vendorSlug]/login")).rejects.toThrow(
      /^redirect:\/portal\/teacher\/login\?error=form_expired$/u,
    );
    expect(warn).toHaveBeenCalledWith("pre_session_form_token_rejected", { form: "/portal/[vendorSlug]/login" });
  });

  it("recognises the token error by name when the class instance differs", async () => {
    mocks.security.mockRejectedValueOnce(Object.assign(new Error("Invalid CSRF token."), { name: "InvalidCsrfTokenError" }));

    await expect(assertPreSessionFormSecurity(new FormData(), "/register?error=form_expired")).rejects.toThrow(/^redirect:\/register\?error=form_expired$/u);
  });

  it.each([
    ["a plain error with the same message", new Error("Invalid CSRF token.")],
    ["a cross-origin request", new Error("Invalid request origin.")],
    ["a missing production secret", new Error("CSRF_SECRET must be configured in production.")],
  ])("rethrows %s unchanged without redirecting or logging", async (_label, error) => {
    mocks.security.mockRejectedValueOnce(error);

    await expect(assertPreSessionFormSecurity(new FormData(), "/login?error=expired")).rejects.toBe(error);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("assertPreSessionFormSecurity for a sign-out (confirmation page)", () => {
  it("lets a sign-out with a valid token through, without logging or redirecting", async () => {
    await expect(assertPreSessionFormSecurity(new FormData(), "/logout")).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("sends only a stale token to the confirmation page and logs the page label", async () => {
    mocks.security.mockRejectedValueOnce(new InvalidCsrfTokenError());

    await expect(assertPreSessionFormSecurity(new FormData(), "/logout")).rejects.toThrow(/^redirect:\/logout$/u);
    expect(warn).toHaveBeenCalledWith("pre_session_form_token_rejected", { form: "/logout" });
    expect(mocks.redirect).toHaveBeenCalledExactlyOnceWith("/logout");
  });

  it("rethrows a cross-origin failure unchanged", async () => {
    const error = new Error("Invalid request origin.");
    mocks.security.mockRejectedValueOnce(error);

    await expect(assertPreSessionFormSecurity(new FormData(), "/logout")).rejects.toBe(error);
    expect(warn).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("exports only the redirecting check, so no caller can drop a stale-token result", async () => {
    expect(Object.keys(await import("@/lib/pre-session-form-security"))).toEqual(["assertPreSessionFormSecurity"]);
  });
});

describe("InvalidCsrfTokenError", () => {
  it("names itself and keeps the message older callers match", () => {
    const error = new InvalidCsrfTokenError();
    expect(error.name).toBe("InvalidCsrfTokenError");
    expect(error.message).toBe("Invalid CSRF token.");
    expect(isInvalidCsrfTokenError(error)).toBe(true);
  });

  it.each([new Error("Invalid CSRF token."), new Error("Invalid request origin."), "InvalidCsrfTokenError", { name: "InvalidCsrfTokenError" }, null])(
    "does not treat %j as the token error",
    (value) => {
      expect(isInvalidCsrfTokenError(value)).toBe(false);
    },
  );
});

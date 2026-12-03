import { describe, expect, it } from "vitest";
import {
  isMfaEnrollmentEnforcedRole,
  MFA_ENROLLMENT_ENFORCED_ENV,
  mfaEnrollmentEnforced,
  mfaEnrollmentGatePath,
  mfaEnrollmentRequiredApiResponse,
  mfaEnrollmentRequiredFor,
  mfaEnrollmentReturnPath,
  parseMfaEnrollmentEnforced,
  REQUEST_PATH_HEADER_MAX_LENGTH,
  requestPathHeaderValue,
} from "./mfa-enrollment-enforcement";

const on = { [MFA_ENROLLMENT_ENFORCED_ENV]: "true" } as unknown as NodeJS.ProcessEnv;
const off = {} as unknown as NodeJS.ProcessEnv;

describe("parseMfaEnrollmentEnforced", () => {
  it.each([
    [undefined, { valid: true, enforced: false }],
    ["", { valid: true, enforced: false }],
    ["  ", { valid: true, enforced: false }],
    ["false", { valid: true, enforced: false }],
    ["FALSE", { valid: true, enforced: false }],
    ["true", { valid: true, enforced: true }],
    [" True ", { valid: true, enforced: true }],
    ["1", { valid: false, enforced: false }],
    ["yes", { valid: false, enforced: false }],
    ["on", { valid: false, enforced: false }],
  ])("%j -> %j", (value, expected) => {
    expect(parseMfaEnrollmentEnforced(value)).toEqual(expected);
  });

  it("is off by default (decision 9 safe default)", () => {
    expect(mfaEnrollmentEnforced(off)).toBe(false);
    expect(mfaEnrollmentEnforced(on)).toBe(true);
  });
});

describe("mfaEnrollmentRequiredFor", () => {
  it.each(["owner", "accountant"])("holds %s without a factor only while enforced", (role) => {
    expect(mfaEnrollmentRequiredFor({ isPlatformAdmin: false, hasFactor: false, role }, on)).toBe(true);
    expect(mfaEnrollmentRequiredFor({ isPlatformAdmin: false, hasFactor: false, role }, off)).toBe(false);
    expect(mfaEnrollmentRequiredFor({ isPlatformAdmin: false, hasFactor: true, role }, on)).toBe(false);
  });

  it.each(["admin", "support", "partner", "viewer", "legacy_role", null, undefined])("never holds %j", (role) => {
    expect(isMfaEnrollmentEnforcedRole(role)).toBe(false);
    expect(mfaEnrollmentRequiredFor({ isPlatformAdmin: false, hasFactor: false, role }, on)).toBe(false);
  });

  it("never holds a platform administrator (requireFinanceAdmin has its own rule)", () => {
    expect(mfaEnrollmentRequiredFor({ isPlatformAdmin: true, hasFactor: false, role: "owner" }, on)).toBe(false);
  });
});

describe("gate path", () => {
  it("adds a safe return path", () => {
    expect(mfaEnrollmentGatePath()).toBe("/mfa/setup?reason=enrollment_required");
    expect(mfaEnrollmentGatePath("/orders?status=paid")).toBe("/mfa/setup?reason=enrollment_required&next=%2Forders%3Fstatus%3Dpaid");
  });

  it.each(["//evil.example", "https://evil.example/", "javascript:alert(1)", "/mfa/setup", "/mfa/verify?next=%2F", "/mfa", "/api/products/upsert", "/api"])(
    "drops %j",
    (value) => {
      expect(mfaEnrollmentReturnPath(value)).toBeUndefined();
      expect(mfaEnrollmentGatePath(value)).toBe("/mfa/setup?reason=enrollment_required");
    },
  );

  it("keeps paths that only start with the same letters", () => {
    expect(mfaEnrollmentReturnPath("/mfa-help")).toBe("/mfa-help");
    expect(mfaEnrollmentReturnPath("/apis")).toBe("/apis");
  });
});

describe("requestPathHeaderValue", () => {
  it("forwards path and query", () => {
    expect(requestPathHeaderValue({ pathname: "/orders", search: "?status=paid" })).toBe("/orders?status=paid");
  });

  it("drops an oversized query, then an oversized path", () => {
    const longQuery = `?q=${"a".repeat(REQUEST_PATH_HEADER_MAX_LENGTH)}`;
    expect(requestPathHeaderValue({ pathname: "/orders", search: longQuery })).toBe("/orders");
    expect(requestPathHeaderValue({ pathname: `/${"a".repeat(REQUEST_PATH_HEADER_MAX_LENGTH)}`, search: "" })).toBeNull();
  });
});

describe("API response", () => {
  it("is a private 403 with a stable code", async () => {
    const response = mfaEnrollmentRequiredApiResponse();
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ error: { code: "MFA_ENROLLMENT_REQUIRED" } });
  });
});

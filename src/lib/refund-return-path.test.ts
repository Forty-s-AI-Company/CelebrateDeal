import { describe, expect, it } from "vitest";
import { DEFAULT_REFUND_RETURN_PATH, refundReturnPath, refundReturnPathWithError, refundReturnPathWithSuccess } from "./refund-return-path";

describe("refund return path (A6)", () => {
  it("returns to an allowed refund page and keeps its query", () => {
    expect(refundReturnPath("/admin/billing/refunds")).toBe("/admin/billing/refunds");
    expect(refundReturnPath("/admin/billing/refunds?q=CD-261205-ABC&page=2")).toBe("/admin/billing/refunds?q=CD-261205-ABC&page=2");
    expect(refundReturnPath("/admin/billing/dashboard")).toBe("/admin/billing/dashboard");
  });

  it("drops a previous result and the fragment", () => {
    expect(refundReturnPath("/admin/billing/refunds?q=SC-1&error=refund#top")).toBe("/admin/billing/refunds?q=SC-1");
    expect(refundReturnPath("/admin/billing/refunds?q=SC-1&result=refunded")).toBe("/admin/billing/refunds?q=SC-1");
  });

  it("keeps only the refund search parameters, first value each, in a fixed order (review NIT-2)", () => {
    expect(refundReturnPath("/admin/billing/refunds?pendingPage=2&page=3&to=2026-02-28&from=2026-02-01&vendor=v1&status=paid&q=CD-1"))
      .toBe("/admin/billing/refunds?q=CD-1&status=paid&vendor=v1&from=2026-02-01&to=2026-02-28&page=3&pendingPage=2");
    expect(refundReturnPath("/admin/billing/refunds?q=CD-1&next=https%3A%2F%2Fevil.example&redirect=%2F%2Fevil&utm=x&q=CD-2"))
      .toBe("/admin/billing/refunds?q=CD-1");
    expect(refundReturnPath("/admin/billing/dashboard?from=mfa-return&tab=x")).toBe("/admin/billing/dashboard?from=mfa-return");
    expect(refundReturnPath("/admin/billing/dashboard?tab=x")).toBe("/admin/billing/dashboard");
  });

  it.each([
    undefined,
    null,
    "",
    "https://evil.example/admin/billing/refunds",
    "//evil.example/admin/billing/refunds",
    "/\\evil.example",
    "\\\\evil.example",
    "javascript:alert(1)",
    "/admin/billing/refunds\n",
    "/admin/billing/refunds/../../settings",
    "/admin/billing/settlements",
    "/admin/billing/refunds-other",
    "/admin/billing/refunds/extra",
    "/dashboard",
    "/api/payments/checkout",
    "admin/billing/refunds",
    `/admin/billing/refunds?q=${"x".repeat(2100)}`,
  ])("falls back to the dashboard for %j", (value) => {
    expect(refundReturnPath(value)).toBe(DEFAULT_REFUND_RETURN_PATH);
  });

  it("sets the result code on the validated path only", () => {
    expect(refundReturnPathWithError("/admin/billing/refunds?q=CD-1", "refund")).toBe("/admin/billing/refunds?q=CD-1&error=refund");
    expect(refundReturnPathWithError("/admin/billing/refunds?error=old", "refund_reconciliation_required")).toBe("/admin/billing/refunds?error=refund_reconciliation_required");
    expect(refundReturnPathWithError("https://evil.example/", "refund")).toBe("/admin/billing/dashboard?error=refund");
  });

  it("marks a completed refund with result=refunded on the validated path (review NIT-4)", () => {
    expect(refundReturnPathWithSuccess("/admin/billing/refunds?q=CD-1&error=refund")).toBe("/admin/billing/refunds?q=CD-1&result=refunded");
    expect(refundReturnPathWithSuccess("/admin/billing/dashboard")).toBe("/admin/billing/dashboard?result=refunded");
    expect(refundReturnPathWithSuccess("//evil.example/")).toBe("/admin/billing/dashboard?result=refunded");
  });
});

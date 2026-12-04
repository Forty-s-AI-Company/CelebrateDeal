import { describe, expect, it } from "vitest";
import { DEFAULT_REFUND_RETURN_PATH, refundReturnPath, refundReturnPathWithError } from "./refund-return-path";

describe("refund return path (A6)", () => {
  it("returns to an allowed refund page and keeps its query", () => {
    expect(refundReturnPath("/admin/billing/refunds")).toBe("/admin/billing/refunds");
    expect(refundReturnPath("/admin/billing/refunds?q=CD-261205-ABC&page=2")).toBe("/admin/billing/refunds?q=CD-261205-ABC&page=2");
    expect(refundReturnPath("/admin/billing/dashboard")).toBe("/admin/billing/dashboard");
  });

  it("drops a previous result and the fragment", () => {
    expect(refundReturnPath("/admin/billing/refunds?q=SC-1&error=refund#top")).toBe("/admin/billing/refunds?q=SC-1");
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
});

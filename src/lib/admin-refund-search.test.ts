import { describe, expect, it } from "vitest";
import {
  formatWaitingDuration,
  hasRefundSearchCriteria,
  parseRefundSearchParams,
  PENDING_REFUND_OVERDUE_HOURS,
  PENDING_REFUND_OVERDUE_MS,
  refundSearchHref,
} from "./admin-refund-search";

describe("admin refund search params (A6)", () => {
  it("keeps bounded, well-formed values and drops everything else", () => {
    expect(parseRefundSearchParams({
      q: "  CD-261205-ABC  ",
      status: "partially_refunded",
      vendor: "vendor-1",
      from: "2026-02-01",
      to: "2026-02-28",
      page: "3",
      pendingPage: "2",
    })).toEqual({ query: "CD-261205-ABC", status: "partially_refunded", vendorId: "vendor-1", from: "2026-02-01", to: "2026-02-28", page: 3, pendingPage: 2 });

    expect(parseRefundSearchParams({
      q: "x".repeat(129),
      status: "pending",
      vendor: "",
      from: "2026-02-31",
      to: "2026/02/01",
      page: "-1",
      pendingPage: "99999",
    })).toEqual({ query: null, status: null, vendorId: null, from: null, to: null, page: 1, pendingPage: 1 });

    expect(parseRefundSearchParams({ page: "9999" }).page).toBe(500);
    expect(parseRefundSearchParams({ q: ["first", "second"] }).query).toBe("first");
    expect(parseRefundSearchParams(undefined)).toEqual({ query: null, status: null, vendorId: null, from: null, to: null, page: 1, pendingPage: 1 });
  });

  it("only searches once something was entered", () => {
    expect(hasRefundSearchCriteria(parseRefundSearchParams({ page: "2" }))).toBe(false);
    expect(hasRefundSearchCriteria(parseRefundSearchParams({ status: "paid" }))).toBe(true);
  });

  it("builds page links that keep the filters", () => {
    const filters = parseRefundSearchParams({ q: "SC-20261205-AB12CD34", vendor: "v1" });
    expect(refundSearchHref({ ...filters, page: 2 })).toBe("/admin/billing/refunds?q=SC-20261205-AB12CD34&vendor=v1&page=2");
    expect(refundSearchHref({})).toBe("/admin/billing/refunds");
  });

  it("keeps the overdue threshold in one place and formats waiting time", () => {
    expect(PENDING_REFUND_OVERDUE_HOURS).toBe(24);
    expect(PENDING_REFUND_OVERDUE_MS).toBe(24 * 60 * 60 * 1000);
    expect(formatWaitingDuration(8 * 60_000)).toBe("8 分");
    expect(formatWaitingDuration((5 * 60 + 12) * 60_000)).toBe("5 小時 12 分");
    expect(formatWaitingDuration((3 * 24 + 4) * 60 * 60_000 + 59_000)).toBe("3 天 4 小時");
  });
});

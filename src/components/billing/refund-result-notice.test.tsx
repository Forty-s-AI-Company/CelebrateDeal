import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const searchParams = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
}));

import { RefundResultNotice } from "./refund-result-notice";

describe("RefundResultNotice", () => {
  beforeEach(() => {
    searchParams.get.mockReset();
  });

  it("renders nothing for unrelated or missing query errors", () => {
    for (const value of [null, "refund", "other"]) {
      searchParams.get.mockReturnValue(value);
      expect(renderToStaticMarkup(<RefundResultNotice />)).toBe("");
    }
    // Each render reads `error`, then the A6 success `result`.
    expect(searchParams.get).toHaveBeenCalledTimes(6);
    expect(searchParams.get).toHaveBeenCalledWith("error");
    expect(searchParams.get).toHaveBeenCalledWith("result");
  });

  it("confirms a completed refund only for result=refunded without an error", () => {
    searchParams.get.mockImplementation((key: string) => (key === "result" ? "refunded" : null));
    const html = renderToStaticMarkup(<RefundResultNotice />);
    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="billing-refund-completed"');
    expect(html).toContain("退款已完成");

    searchParams.get.mockImplementation((key: string) => (key === "result" ? "other" : null));
    expect(renderToStaticMarkup(<RefundResultNotice />)).toBe("");

    // A provider-state error wins over a success marker.
    searchParams.get.mockImplementation((key: string) => (key === "result" ? "refunded" : "refund_reconciliation_required"));
    expect(renderToStaticMarkup(<RefundResultNotice />)).toContain('data-testid="billing-refund-reconciliation-required"');
  });

  it("renders an accessible alert for an already-processed refund", () => {
    searchParams.get.mockReturnValue("refund_already_processed");

    const html = renderToStaticMarkup(<RefundResultNotice />);

    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="billing-refund-already-processed"');
    expect(html).toContain("此交易已完成退款");
    expect(html).toContain("系統沒有再次送出退款請求");
  });

  it("shows the fail-closed reconciliation handoff for an ambiguous provider result", () => {
    searchParams.get.mockReturnValue("refund_reconciliation_required");

    const html = renderToStaticMarkup(<RefundResultNotice />);

    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="billing-refund-reconciliation-required"');
    expect(html).toContain("系統已保留退款 reservation 並停止重送");
    expect(html).toContain("退款終態對帳");
  });
});

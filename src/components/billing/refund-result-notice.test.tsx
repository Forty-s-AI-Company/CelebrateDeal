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

  it("tells finance not to refund again when PayUni refunded but this system has not booked it (A8-03 review M-1)", () => {
    searchParams.get.mockReturnValue("refund_completion_pending");

    const html = renderToStaticMarkup(<RefundResultNotice />);

    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="billing-refund-completion-pending"');
    expect(html).toContain("PayUni 已退款、尚未記帳，請勿再退");
    expect(html).toContain("對帳事件");
    // Recheck n-1: the reconciliation item may not exist; the pending refunds list always does.
    expect(html).toContain("若清單中找不到，請到退款頁的「處理中的退款」");
    expect(html).not.toContain("退款沒有建立");
  });

  it.each([
    ["refund_in_progress", "處理中的退款"],
    ["refund_retry_later", "請重新整理頁面後再試一次"],
    ["refund_not_refundable", "不能退款"],
    ["refund_order_not_refundable", "訂單目前不能收這筆退款"],
    ["refund_accounting_mismatch", "課程分潤"],
  ])("explains the fixed pre-provider refusal %s in plain language", (code, text) => {
    searchParams.get.mockReturnValue(code);

    const html = renderToStaticMarkup(<RefundResultNotice />);

    expect(html).toContain('role="alert"');
    expect(html).toContain(`data-testid="billing-${code.replaceAll("_", "-")}"`);
    expect(html).toContain(text);
  });
});

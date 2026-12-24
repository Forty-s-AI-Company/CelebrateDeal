import { describe, expect, it } from "vitest";

import {
  PAYUNI_REFUND_ERROR_MESSAGES,
  payUniRefundErrorCode,
  payUniRefundErrorMessage,
} from "@/lib/payuni-refund-outcome";

describe("PayUni refund outcome codes (A8-03 review M-1, n-3)", () => {
  it("never reports a refund PayUni accepted but this system did not book as 'refund not created'", () => {
    expect(payUniRefundErrorCode({ disposition: "completion_pending_reconciliation" })).toBe("refund_completion_pending");
    expect(payUniRefundErrorMessage("refund_completion_pending")).toContain("PayUni 已退款、尚未記帳，請勿再退");
    expect(payUniRefundErrorMessage("refund_completion_pending")).toContain("對帳事件");
  });

  it.each([
    ["provider_result_ambiguous", undefined, "refund_reconciliation_required"],
    ["provider_request_rejected", undefined, "refund"],
    ["provider_unavailable", undefined, "refund"],
    ["validation_failed", "invalid_amount", "refund"],
    ["validation_failed", "transaction_not_found", "refund"],
    ["validation_failed", "provider_mismatch", "refund"],
    ["validation_failed", "amount_exceeds_remaining", "refund"],
    ["validation_failed", "fee_exceeds_remaining", "refund"],
    ["validation_failed", "transaction_not_refundable", "refund_not_refundable"],
    ["validation_failed", "refund_in_progress", "refund_in_progress"],
    ["validation_failed", "transaction_conflict", "refund_retry_later"],
    ["validation_failed", "order_not_refundable", "refund_order_not_refundable"],
    ["validation_failed", "platform_subscription_mismatch", "refund_accounting_mismatch"],
    ["validation_failed", "invoice_mismatch", "refund_accounting_mismatch"],
    ["validation_failed", "affiliate_calculation_mismatch", "refund_accounting_mismatch"],
    ["validation_failed", "course_allocation_mismatch", "refund_accounting_mismatch"],
  ] as const)("maps %s (%s) to %s", (disposition, reason, code) => {
    expect(payUniRefundErrorCode({ disposition, ...(reason ? { reason } : {}) })).toBe(code);
  });

  it("gives every dedicated code a plain-language message and nothing for unknown or inherited keys", () => {
    for (const code of Object.keys(PAYUNI_REFUND_ERROR_MESSAGES)) {
      expect(payUniRefundErrorMessage(code)).toEqual(expect.any(String));
    }
    for (const value of ["refund", "refund_reconciliation_required", "toString", "__proto__", "", null, undefined, 1]) {
      expect(payUniRefundErrorMessage(value)).toBeNull();
    }
  });
});

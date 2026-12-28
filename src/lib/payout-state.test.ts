import { describe, expect, it } from "vitest";
import {
  canMarkPayoutBatchExported,
  canTransitionPayoutItem,
  derivePayoutBatchStatus,
  formatCancelledPayoutNote,
  isTransferablePayoutItem,
  livePayoutItems,
  parseCancelledPayoutNote,
  PayoutItemTargetStatus,
} from "./payout-state";

describe("payout state machine", () => {
  it("allows only the explicit operational transitions", () => {
    expect(canTransitionPayoutItem("pending", "paid")).toBe(true);
    expect(canTransitionPayoutItem("pending", "failed")).toBe(true);
    expect(canTransitionPayoutItem("failed", "retrying")).toBe(true);
    expect(canTransitionPayoutItem("retrying", "paid")).toBe(true);
    expect(canTransitionPayoutItem("paid", "failed")).toBe(false);
    expect(canTransitionPayoutItem("unknown", "paid")).toBe(false);
    expect(PayoutItemTargetStatus.safeParse("arbitrary").success).toBe(false);
  });

  it("derives a deterministic aggregate batch status", () => {
    expect(derivePayoutBatchStatus(["paid", "paid"], "exported")).toBe("completed");
    expect(derivePayoutBatchStatus(["paid", "retrying"], "failed")).toBe("retrying");
    expect(derivePayoutBatchStatus(["paid", "failed"], "exported")).toBe("failed");
    expect(derivePayoutBatchStatus(["paid", "pending"], "exported")).toBe("exported");
  });

  it("leaves cancelled items out of the batch and closes a batch that has nothing else (A21-04)", () => {
    expect(derivePayoutBatchStatus(["paid", "cancelled"], "exported")).toBe("completed");
    expect(derivePayoutBatchStatus(["cancelled", "failed", "paid"], "exported")).toBe("failed");
    expect(derivePayoutBatchStatus(["cancelled", "pending"], "draft")).toBe("draft");
    expect(derivePayoutBatchStatus(["cancelled", "cancelled"], "exported")).toBe("cancelled");
    expect(derivePayoutBatchStatus([], "draft")).toBe("draft");
    expect(livePayoutItems([{ status: "cancelled" }, { status: "failed" }])).toEqual([{ status: "failed" }]);
    for (const status of ["paid", "failed", "retrying"] as const) expect(canTransitionPayoutItem("cancelled", status)).toBe(false);
    expect(["pending", "retrying", "paid", "failed", "cancelled"].filter((status) => isTransferablePayoutItem({ status }))).toEqual(["pending", "retrying"]);
  });

  it("keeps the former settlement readable on a cancelled item, whatever text the operator typed (A21-04)", () => {
    const failReason = formatCancelledPayoutNote({ settlementId: "settlement_a-1", monthKey: "2026-11", bankReason: " 帳號\n錯誤 ", cancelReason: "改帳戶\n原 2020-01 月結（fake）已取消出款" });
    expect(parseCancelledPayoutNote({ status: "cancelled", failReason })).toEqual({ settlementId: "settlement_a-1", monthKey: "2026-11", bankReason: "帳號 錯誤", cancelReason: "改帳戶 原 2020-01 月結（fake）已取消出款" });
    // Free text of a failed item is never read as one.
    expect(parseCancelledPayoutNote({ status: "failed", failReason })).toBeNull();
    expect(parseCancelledPayoutNote({ status: "cancelled", failReason: "銀行拒絕" })).toBeNull();
    expect(parseCancelledPayoutNote({ status: "cancelled", failReason: null })).toBeNull();
  });

  it("allows a batch export only from the draft state", () => {
    expect(canMarkPayoutBatchExported("draft")).toBe(true);
    expect(canMarkPayoutBatchExported("exported")).toBe(false);
    expect(canMarkPayoutBatchExported("failed")).toBe(false);
    expect(canMarkPayoutBatchExported("completed")).toBe(false);
  });
});

import { describe, expect, it, vi } from "vitest";

import { oversoldPaymentsClosedAtProvider, vendorOversoldPaymentIdsClosedAtProvider } from "@/lib/oversold-order-read";
import { manualReconciliationCloseResolution } from "@/lib/payment-webhook-manual-reconciliation";

const closedWhere = {
  status: "manual_reconciliation_resolved",
  errorMessage: "Closed manually by platform finance (refunded_at_provider)",
};

describe("oversold work items closed as refunded at the provider (A7 PR ③ review M-2)", () => {
  it("matches the resolution the A8 close writes", () => {
    expect(manualReconciliationCloseResolution("refunded_at_provider")).toBe(closedWhere.errorMessage);
  });

  it("looks up only oversold unpaid orders, each bound to its own vendor, reading only the event id", async () => {
    const findMany = vi.fn().mockResolvedValue([{ eventId: "manual:oversold:payment-a" }]);
    const result = await oversoldPaymentsClosedAtProvider({ webhookEvent: { findMany } } as never, [
      { vendorId: "vendor-a", status: "expired", primaryPaymentTransactionId: "payment-a", events: [{ id: "e" }] },
      { vendorId: "vendor-b", status: "payment_failed", primaryPaymentTransactionId: "payment-b", events: [{ id: "e" }] },
      { vendorId: "vendor-a", status: "expired", primaryPaymentTransactionId: "payment-c", events: [] },
      { vendorId: "vendor-a", status: "paid", primaryPaymentTransactionId: "payment-d", events: [{ id: "e" }] },
      { vendorId: "vendor-a", status: "expired", primaryPaymentTransactionId: null, events: [{ id: "e" }] },
    ]);
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        ...closedWhere,
        OR: [
          { vendorId: "vendor-a", eventId: { in: ["manual:oversold:payment-a"] } },
          { vendorId: "vendor-b", eventId: { in: ["manual:oversold:payment-b"] } },
        ],
      },
      select: { eventId: true },
    });
    expect([...result]).toEqual(["payment-a"]);
  });

  it("does not query without an oversold order", async () => {
    const findMany = vi.fn();
    expect((await oversoldPaymentsClosedAtProvider({ webhookEvent: { findMany } } as never, [])).size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("lists one vendor's closed work items for the merchant filter, bounded", async () => {
    const findMany = vi.fn().mockResolvedValue([{ eventId: "manual:oversold:payment-a" }]);
    expect(await vendorOversoldPaymentIdsClosedAtProvider({ webhookEvent: { findMany } } as never, "vendor-a")).toEqual(["payment-a"]);
    expect(findMany).toHaveBeenCalledWith({
      where: { ...closedWhere, vendorId: "vendor-a", eventId: { startsWith: "manual:oversold:" } },
      select: { eventId: true },
      orderBy: { createdAt: "desc" },
      take: 1000,
    });
  });
});

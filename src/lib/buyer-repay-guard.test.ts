import { describe, expect, it, vi } from "vitest";
import {
  buyerRepayDecision,
  loadBuyerRepayDecisions,
  loadPendingCheckoutHold,
  REPAY_CONFIRMATION_WINDOW_MS,
  sourceOrderAddOnHolds,
  type BuyerRepayFacts,
} from "@/lib/buyer-repay-guard";
import { INVENTORY_RESERVATION_TTL_MS, PAYMENT_NOTIFY_GRACE_MS, PAYUNI_TRADE_EXPIRE_SEC } from "@/lib/checkout-payment-window";
import { PAID_WEBHOOK_HOLD_MS } from "@/lib/inventory-paid-webhook-hold";
import { PAYMENT_RECONCILE_MAX_ATTEMPTS, PAYMENT_RECONCILE_MIN_AGE_MS } from "@/lib/payment-pending-reconciliation";
import { paymentReconcileDelayMs } from "@/lib/payment-reconcile-schedule";

// PAY-09: when a buyer may be led to pay again. Synthetic data only.
const MINUTE = 60_000;
const closedAt = new Date("2026-12-24T04:00:00.000Z");
const at = (offsetMs: number) => new Date(closedAt.getTime() + offsetMs);

function facts(overrides: Partial<BuyerRepayFacts> = {}): BuyerRepayFacts {
  return {
    orderStatus: "expired", hasOversoldEvent: false, paymentStatus: "expired", providerName: "payuni",
    awaitingPaidOutcome: false, lookupUnresolved: false, confirmedUnpaid: false, checkoutClosedAt: closedAt, ...overrides,
  };
}

describe("REPAY_CONFIRMATION_WINDOW_MS follows the payment timeline", () => {
  it("is 80 minutes: the page deadline, the notification grace and one reconciler gap", () => {
    expect(REPAY_CONFIRMATION_WINDOW_MS).toBe(80 * MINUTE);
  });

  it("always contains a reconciler query that starts after the last moment the buyer could pay", () => {
    // The job runs every 5 minutes; try every cadence offset for the query times and the release.
    for (let offset = 0; offset <= 5; offset += 1) {
      const queries: number[] = [];
      for (let attempt = 1, due = PAYMENT_RECONCILE_MIN_AGE_MS; attempt <= PAYMENT_RECONCILE_MAX_ATTEMPTS; attempt += 1) {
        const ran = Math.ceil((due - offset * MINUTE) / (5 * MINUTE)) * 5 * MINUTE + offset * MINUTE;
        queries.push(ran);
        due = ran + paymentReconcileDelayMs(attempt);
      }
      for (let late = 0; late <= 5; late += 1) {
        const released = INVENTORY_RESERVATION_TTL_MS + late * MINUTE;
        const lastPayable = released + PAYUNI_TRADE_EXPIRE_SEC * 1000 + PAYMENT_NOTIFY_GRACE_MS;
        expect(queries.some((query) => query >= lastPayable && query < released + REPAY_CONFIRMATION_WINDOW_MS)).toBe(true);
      }
    }
  });
});

describe("buyerRepayDecision", () => {
  it.each([
    ["at the moment the checkout closed", 0, "confirming_window"],
    ["one millisecond before the window ends", REPAY_CONFIRMATION_WINDOW_MS - 1, "confirming_window"],
    ["exactly when the window ends", REPAY_CONFIRMATION_WINDOW_MS, "retry"],
    ["days later", 3 * 24 * 60 * MINUTE, "retry"],
  ] as const)("expired order %s", (_label, offset, expected) => {
    expect(buyerRepayDecision(facts(), at(offset))).toBe(expected);
  });

  it("lets a buyer retry at once when the provider said the payment failed", () => {
    expect(buyerRepayDecision(facts({ orderStatus: "payment_failed", paymentStatus: "failed" }), at(0))).toBe("retry");
  });

  it.each(["payment_failed", "expired"])("keeps a %s order waiting while a paid notification has no outcome, even past the window", (orderStatus) => {
    expect(buyerRepayDecision(facts({ orderStatus, awaitingPaidOutcome: true }), at(10 * REPAY_CONFIRMATION_WINDOW_MS))).toBe("confirming_evidence");
  });

  it("lets waiting for a paid notification win over an earlier provider-expired answer", () => {
    expect(buyerRepayDecision(facts({ awaitingPaidOutcome: true, confirmedUnpaid: true }), at(0))).toBe("confirming_evidence");
  });

  it("keeps an unanswered lookup in the no-evidence state however late, below any evidence and above nothing (review m-1)", () => {
    const later = at(10 * REPAY_CONFIRMATION_WINDOW_MS);
    expect(buyerRepayDecision(facts({ lookupUnresolved: true }), later)).toBe("confirming_window");
    expect(buyerRepayDecision(facts({ lookupUnresolved: true, awaitingPaidOutcome: true }), later)).toBe("confirming_evidence");
    expect(buyerRepayDecision(facts({ lookupUnresolved: true, paymentStatus: "paid" }), later)).toBe("confirming_evidence");
    expect(buyerRepayDecision(facts({ lookupUnresolved: true, confirmedUnpaid: true }), later)).toBe("retry");
    expect(buyerRepayDecision(facts({ lookupUnresolved: true, orderStatus: "payment_failed", paymentStatus: "failed" }), later)).toBe("retry");
  });

  it("does not wait when nothing can have been paid", () => {
    expect(buyerRepayDecision(facts({ confirmedUnpaid: true }), at(0))).toBe("retry");
    expect(buyerRepayDecision(facts({ providerName: "demo" }), at(0))).toBe("retry");
  });

  it.each(["paid", "partially_refunded", "refunded"])("never offers a payment while the payment itself is already %s", (paymentStatus) => {
    expect(buyerRepayDecision(facts({ paymentStatus }), at(10 * REPAY_CONFIRMATION_WINDOW_MS))).toBe("confirming_evidence");
  });

  it.each(["payment_failed", "expired"])("leaves an oversold %s order to its own presentation", (orderStatus) => {
    expect(buyerRepayDecision(facts({ orderStatus, hasOversoldEvent: true, paymentStatus: "paid", awaitingPaidOutcome: true }), at(0))).toBe("none");
  });

  it.each(["paid", "pending_payment", "cancelled", "partially_refunded", "refunded"])("offers nothing for a %s order", (orderStatus) => {
    expect(buyerRepayDecision(facts({ orderStatus, awaitingPaidOutcome: true }), at(0))).toBe("none");
  });
});

function row(overrides: Record<string, unknown> = {}, payment: Record<string, unknown> | null = {}) {
  return {
    id: "order-a", vendorId: "vendor-a", status: "expired", createdAt: at(-30 * MINUTE), events: [], checkoutIdempotencyKey: "key-a",
    items: [{ productId: "product-a" }], postPurchaseCreditReceived: null,
    primaryPaymentTransaction: payment && {
      id: "payment-a", vendorId: "vendor-a", providerName: "payuni", orderNumber: "CD-A", grossAmountCents: 1000, currency: "TWD",
      createdAt: at(-30 * MINUTE), status: "expired",
      inventoryReservation: { expiresAt: closedAt, releasedAt: at(4 * MINUTE) }, pendingReconciliation: null, ...payment,
    },
    ...overrides,
  };
}

function database(rows: unknown[], events: { paid?: unknown[]; manual?: unknown[] } = {}, credits: unknown[] = []) {
  return {
    commerceOrder: { findMany: vi.fn(async () => rows) },
    webhookEvent: { findMany: vi.fn(async ({ where }: { where: { eventType?: string } }) => (where.eventType === "paid" ? events.paid : events.manual) ?? []) },
    postPurchaseCredit: { findMany: vi.fn(async () => credits) },
  };
}

const order = { id: "order-a", vendorId: "vendor-a", status: "expired", events: [] };
/** The checkout page and the order it replaces, always handed out together (A21-06 M7). */
const repurchaseA = { repurchaseHref: "/checkout/vendor-a/product-a", repurchaseOrder: { vendorId: "vendor-a", productId: "product-a", idempotencyKey: "key-a" } };
const manual = (reason: string, vendorId = "vendor-a") => ({ vendorId, payload: { reconciliation: { reason, matchedTransaction: "payment-a" } } });
async function decide(db: ReturnType<typeof database>, now = at(0)) {
  return (await loadBuyerRepayDecisions(db as never, [order], now)).get("order-a")?.decision;
}

describe("loadBuyerRepayDecisions", () => {
  it("reads nothing when no order ended unpaid", async () => {
    const db = database([]);
    const result = await loadBuyerRepayDecisions(db as never, [
      { ...order, status: "paid" }, { ...order, status: "pending_payment" }, { ...order, events: [{ id: "oversold" }] },
    ], at(0));
    expect(result.size).toBe(0);
    expect(db.commerceOrder.findMany).not.toHaveBeenCalled();
    expect(db.webhookEvent.findMany).not.toHaveBeenCalled();
  });

  it("counts from the real release, not the reservation deadline it ran late for", async () => {
    const db = database([row()]);
    expect(await decide(db, at(4 * MINUTE + REPAY_CONFIRMATION_WINDOW_MS - 1))).toBe("confirming_window");
    expect(await decide(db, at(4 * MINUTE + REPAY_CONFIRMATION_WINDOW_MS))).toBe("retry");
  });

  it("falls back to the reservation length after checkout when there is no reservation or payment", async () => {
    for (const payment of [null, { inventoryReservation: null }]) {
      const db = database([row({}, payment)]);
      expect(await decide(db, at(REPAY_CONFIRMATION_WINDOW_MS - 1))).toBe("confirming_window");
      expect(await decide(db, at(REPAY_CONFIRMATION_WINDOW_MS))).toBe("retry");
    }
  });

  it("trusts the order status it reads, not the one the page read earlier", async () => {
    expect(await decide(database([row({ status: "paid" }, { status: "paid" })]))).toBe("none");
  });

  it("releases an order the reconciler closed on PayUni's signed expiry, and only that outcome", async () => {
    expect(await decide(database([row({}, { pendingReconciliation: { status: "closed", lastOutcome: "provider_expired" } })]))).toBe("retry");
    for (const pendingReconciliation of [
      { status: "active", lastOutcome: "not_found" }, { status: "active", lastOutcome: "provider_pending" }, { status: "closed", lastOutcome: "not_found" },
      { status: "active", lastOutcome: "provider_expired" },
    ]) expect(await decide(database([row({}, { pendingReconciliation })]))).toBe("confirming_window");
  });

  const later = at(10 * REPAY_CONFIRMATION_WINDOW_MS);
  it("waits for finance on a collection the system refused to apply, however long it takes", async () => {
    for (const reason of ["payment_type_not_allowed", "amount_mismatch", "trade_status_unknown", "event_in_progress_exhausted", "not_found_after_trade_seen", "an_unknown_future_reason"]) {
      expect(await decide(database([row()], { manual: [manual(reason)] }), later)).toBe("confirming_evidence");
    }
  });

  it("lets the buyer buy again after confirming while a lookup ended without an answer (review m-1)", async () => {
    for (const reason of ["query_attempts_exhausted", "window_expired"]) {
      const open = await loadBuyerRepayDecisions(database([row()], { manual: [manual(reason)] }) as never, [order], later);
      expect(open.get("order-a")).toEqual({ decision: "confirming_window", ...repurchaseA });
      // Evidence next to it still wins.
      expect(await decide(database([row()], { manual: [manual(reason), manual("amount_mismatch")] }), later)).toBe("confirming_evidence");
    }
  });

  it.each(["exhausted", "received", "failed", "retrying"])("keeps an unprocessed paid notification (%s) as evidence long after the 72-hour stock hold (review M-2)", async (status) => {
    const db = database([row()], { paid: [{
      provider: "payuni", eventType: "paid", status, vendorId: null, updatedAt: at(0),
      payload: { normalized: { provider: "payuni", eventType: "paid", orderNumber: "CD-A", grossAmountCents: 1000 } },
    }] });
    for (const age of [PAID_WEBHOOK_HOLD_MS - MINUTE, PAID_WEBHOOK_HOLD_MS + MINUTE, 30 * 24 * 60 * MINUTE]) {
      const repay = (await loadBuyerRepayDecisions(db as never, [order], at(age))).get("order-a");
      expect(repay).toEqual({ decision: "confirming_evidence", repurchaseHref: null });
    }
    const paidRead = db.webhookEvent.findMany.mock.calls.map(([args]) => args.where).find((where) => where.eventType === "paid");
    expect(paidRead).not.toHaveProperty("updatedAt");
    // Still bounded, so the read stays on the (status, createdAt) index.
    expect(paidRead).toHaveProperty("createdAt");
  });

  it("does not wait for records that say no money was received", async () => {
    expect(await decide(database([row()], { manual: [manual("trade_expired")] }))).toBe("retry");
    expect(await decide(database([row()], { manual: [manual("provider_pending_exhausted")] }), later)).toBe("retry");
    // Another open record for the same payment still wins.
    expect(await decide(database([row()], { manual: [manual("trade_expired"), manual("amount_mismatch")] }), later)).toBe("confirming_evidence");
  });

  it("ignores a manual record of another vendor or without a payment", async () => {
    const foreign = [manual("amount_mismatch", "vendor-b"), { vendorId: null, payload: manual("amount_mismatch").payload }, { vendorId: "vendor-a", payload: null }];
    expect(await decide(database([row()], { manual: foreign }), later)).toBe("retry");
  });

  describe("repurchaseHref", () => {
    async function href(rows: unknown[], events?: Parameters<typeof database>[1], now = at(0)) {
      return (await loadBuyerRepayDecisions(database(rows, events) as never, [order], now)).get("order-a")?.repurchaseHref;
    }
    const paidNotification = {
      provider: "payuni", eventType: "paid", status: "failed", vendorId: null, updatedAt: at(0),
      payload: { normalized: { provider: "payuni", eventType: "paid", orderNumber: "CD-A", grossAmountCents: 1000 } },
    };

    it("is the product's checkout only while nothing says the buyer paid, and only inside the window", async () => {
      const released = 4 * MINUTE;
      expect(await href([row()])).toBe("/checkout/vendor-a/product-a");
      expect(await href([row()], {}, at(released + REPAY_CONFIRMATION_WINDOW_MS - 1))).toBe("/checkout/vendor-a/product-a");
      expect(await href([row()], {}, at(released + REPAY_CONFIRMATION_WINDOW_MS))).toBeNull();
    });

    it("is never given with any evidence of a payment, inside the window or after it", async () => {
      for (const now of [at(0), later]) {
        expect(await href([row()], { paid: [{ ...paidNotification, updatedAt: now }] }, now)).toBeNull();
        expect(await href([row()], { manual: [manual("amount_mismatch")] }, now)).toBeNull();
        for (const status of ["paid", "partially_refunded", "refunded"]) expect(await href([row({}, { status })], {}, now)).toBeNull();
      }
    });

    it("never sends a credited order, or one without a product, to a full-price checkout", async () => {
      expect(await href([row({ postPurchaseCreditReceived: { id: "credit" } })])).toBeNull();
      expect(await href([row({ items: [{ productId: null }] })])).toBeNull();
      expect(await href([row({ items: [] })])).toBeNull();
    });
  });

  it("binds every read to the order's vendor", async () => {
    const db = database([row()]);
    await decide(db);
    expect(db.commerceOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [{ vendorId: "vendor-a", id: "order-a" }] } }));
    expect(db.webhookEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      status: "needs_manual_reconciliation",
      OR: [{ vendorId: "vendor-a", payload: { path: ["reconciliation", "matchedTransaction"], equals: "payment-a" } }],
    } }));
  });
});

describe("loadPendingCheckoutHold (A20-06)", () => {
  const ref = { vendorId: "vendor-a", id: "order-a" };
  const pending = (overrides: Record<string, unknown> = {}, payment: Record<string, unknown> = {}) => row(
    { status: "pending_payment", ...overrides },
    { status: "pending", inventoryReservation: { expiresAt: closedAt, releasedAt: null }, ...payment },
  );
  const hold = (db: ReturnType<typeof database>, now: Date) => loadPendingCheckoutHold(db as never, ref, now);

  it("hands the stored form out until the reservation's deadline and not from that instant on", async () => {
    const db = database([pending()]);
    expect(await hold(db, at(-1))).toBeNull();
    const over = { decision: "confirming_window", ...repurchaseA };
    expect(await hold(db, at(0))).toEqual(over);
    // The release job may be late or switched off: the form never comes back.
    expect(await hold(db, at(10 * REPAY_CONFIRMATION_WINDOW_MS))).toEqual(over);
    expect(db.commerceOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: ref }));
  });

  it("refuses it before the deadline as soon as something says the buyer paid, without a new purchase", async () => {
    const evidence = { decision: "confirming_evidence", repurchaseHref: null };
    expect(await hold(database([pending()], { manual: [manual("amount_mismatch")] }), at(-1))).toEqual(evidence);
    expect(await hold(database([pending()], { manual: [manual("amount_mismatch")] }), at(0))).toEqual(evidence);
    expect(await hold(database([pending()], { paid: [{ provider: "payuni", eventType: "paid", status: "retrying", vendorId: null, updatedAt: at(-1),
      payload: { normalized: { provider: "payuni", eventType: "paid", orderNumber: "CD-A", grossAmountCents: 1000 } } }] }), at(-1))).toEqual(evidence);
    // Another vendor's record, or one that says nothing was collected, is no evidence.
    expect(await hold(database([pending()], { manual: [manual("amount_mismatch", "vendor-b")] }), at(-1))).toBeNull();
    expect(await hold(database([pending()], { manual: [manual("provider_pending_exhausted")] }), at(-1))).toBeNull();
  });

  it("offers no full-price purchase for a credited order past its deadline", async () => {
    expect(await hold(database([pending({ postPurchaseCreditReceived: { id: "credit" } })]), at(0))).toEqual({ decision: "confirming_window", repurchaseHref: null });
  });

  it.each(["paid", "failed", "expired"])("hands out no form when the payment became %s meanwhile", async (status) => {
    expect(await hold(database([pending({}, { status })]), at(-1))).toEqual({ decision: "confirming_evidence", repurchaseHref: null });
  });

  it("hands out no form for an order it cannot read, and always resumes a demo order (nothing can be paid there)", async () => {
    expect(await hold(database([]), at(-1))).toEqual({ decision: "confirming_evidence", repurchaseHref: null });
    expect(await hold(database([pending({}, { providerName: "demo" })]), at(REPAY_CONFIRMATION_WINDOW_MS))).toBeNull();
  });
});

describe("sourceOrderAddOnHolds", () => {
  const paidAgo = (hours: number) => ({ paidAt: at(-hours * 60 * MINUTE), items: [{ shippingFulfillment: null }] });
  const credit = { vendorId: "vendor-a", sourceOrderId: "source-a", targetOrderId: "order-a", sourceOrder: paidAgo(1) };
  const source = [{ vendorId: "vendor-a", id: "source-a" }];

  it("names the source order while its released add-on may have been paid, and not after", async () => {
    const db = database([row()], {}, [credit]);
    expect(await sourceOrderAddOnHolds(db as never, source, at(0))).toEqual(new Map([["source-a", "confirming"]]));
    expect(await sourceOrderAddOnHolds(db as never, source, at(2 * REPAY_CONFIRMATION_WINDOW_MS))).toEqual(new Map());
    expect(db.postPurchaseCredit.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { releasedAt: { not: null }, OR: [{ vendorId: "vendor-a", sourceOrderId: "source-a" }] },
    }));
  });

  it("also names it when there is evidence of a payment, however long ago", async () => {
    const db = database([row({ postPurchaseCreditReceived: { id: "credit" } })], { manual: [manual("amount_mismatch")] }, [credit]);
    expect(await sourceOrderAddOnHolds(db as never, source, at(10 * REPAY_CONFIRMATION_WINDOW_MS))).toEqual(new Map([["source-a", "confirming"]]));
  });

  it.each([
    ["its 24 hours are over", { paidAt: at(-24 * 60 * MINUTE - 1), items: [{ shippingFulfillment: null }] }],
    ["it was shipped", { ...paidAgo(1), items: [{ shippingFulfillment: { status: "shipped" } }] }],
    ["it has no paid time", { ...paidAgo(1), paidAt: null }],
  ])("says the add-on has ended once the source can no longer fund one because %s (A20-06 r-2)", async (_label, sourceOrder) => {
    const lapsed = { ...credit, sourceOrder };
    expect(await sourceOrderAddOnHolds(database([row()], {}, [lapsed]) as never, source, at(0))).toEqual(new Map([["source-a", "ended"]]));
    // A payment that may really have been made is still announced as being confirmed.
    expect(await sourceOrderAddOnHolds(database([row()], { manual: [manual("amount_mismatch")] }, [lapsed]) as never, source, at(0)))
      .toEqual(new Map([["source-a", "confirming"]]));
  });

  it("still waits exactly at the end of the 24 hours, like the offer itself (A20-06 r-2)", async () => {
    const db = database([row()], {}, [{ ...credit, sourceOrder: { paidAt: at(-24 * 60 * MINUTE), items: [] } }]);
    expect(await sourceOrderAddOnHolds(db as never, source, at(0))).toEqual(new Map([["source-a", "confirming"]]));
  });

  it("lets one add-on that may be paid win over the source's other, unproven one (A20-06 r-2)", async () => {
    const sourceOrder = { ...paidAgo(1), paidAt: null };
    const credits = [{ ...credit, sourceOrder }, { ...credit, targetOrderId: "order-b", sourceOrder }];
    const evidence = row({ id: "order-b" }, { id: "payment-b", status: "paid" });
    expect(await sourceOrderAddOnHolds(database([row(), evidence], {}, credits) as never, source, at(0))).toEqual(new Map([["source-a", "confirming"]]));
    expect(await sourceOrderAddOnHolds(database([row(), evidence], {}, credits.toReversed()) as never, source, at(0))).toEqual(new Map([["source-a", "confirming"]]));
  });

  it("reads no order without a released add-on, and nothing without a source", async () => {
    const db = database([row()]);
    expect(await sourceOrderAddOnHolds(db as never, source, at(0))).toEqual(new Map());
    expect(db.commerceOrder.findMany).not.toHaveBeenCalled();
    await sourceOrderAddOnHolds(db as never, [], at(0));
    expect(db.postPurchaseCredit.findMany).toHaveBeenCalledOnce();
  });
});

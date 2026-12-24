import { describe, expect, it, vi } from "vitest";
import {
  findPaymentsAwaitingPaidWebhook,
  PAID_WEBHOOK_HOLD_MS,
  paidWebhookEventHoldsPayment,
  type PaidWebhookHoldEvent,
  type PaidWebhookHoldPayment,
} from "@/lib/inventory-paid-webhook-hold";

// A17 (G-0 sign-off MINOR-1): which stored payment events keep an expired
// reservation for this run. Synthetic data only.
const now = new Date("2026-12-23T12:00:00.000Z");

function payment(overrides: Partial<PaidWebhookHoldPayment> = {}): PaidWebhookHoldPayment {
  return {
    id: "payment-a",
    vendorId: "vendor-a",
    providerName: "payuni",
    orderNumber: "CD-ORDER-A",
    grossAmountCents: 150_000,
    currency: "TWD",
    createdAt: new Date("2026-12-23T11:00:00.000Z"),
    ...overrides,
  };
}

/** A PayUni-shaped paid decision: no vendor hint, no currency, found by order number. */
function event(overrides: Partial<PaidWebhookHoldEvent> = {}, normalized: Record<string, unknown> = {}): PaidWebhookHoldEvent {
  return {
    provider: "payuni",
    eventType: "paid",
    status: "failed",
    vendorId: null,
    updatedAt: new Date(now.getTime() - 60_000),
    payload: {
      raw: { Status: "SUCCESS" },
      normalized: {
        provider: "payuni", eventId: "TRADE-A:1", eventType: "paid", orderNumber: "CD-ORDER-A",
        providerTradeNo: "TRADE-A", grossAmountCents: 150_000, ...normalized,
      },
    },
    ...overrides,
  };
}

describe("paidWebhookEventHoldsPayment: which event states hold", () => {
  const insideWindow = new Date(now.getTime() - PAID_WEBHOOK_HOLD_MS + 1);
  const pastWindow = new Date(now.getTime() - PAID_WEBHOOK_HOLD_MS);

  it.each([
    ["failed (retries left or not)", { status: "failed" }],
    ["retrying (claimed right now)", { status: "retrying" }],
    // A17 review MINOR-1: a PayUni redelivery or the reconciler can still
    // claim a `received` event, so it waits like the others.
    ["received, an hour after its request was lost", { status: "received", updatedAt: new Date(now.getTime() - 60 * 60 * 1000) }],
    ["received at the edge of the window", { status: "received", updatedAt: insideWindow }],
    ["retrying at the edge of the window", { status: "retrying", updatedAt: insideWindow }],
    ["failed at the edge of the window", { status: "failed", updatedAt: insideWindow }],
    ["exhausted at the edge of the window", { status: "exhausted", updatedAt: insideWindow }],
  ] as const)("holds a paid event that is %s", (_label, overrides) => {
    expect(paidWebhookEventHoldsPayment(event(overrides), payment(), now)).toBe(true);
  });

  it.each([
    ["processed", { status: "processed" }],
    ["waiting for manual reconciliation (the payment hold covers it)", { status: "needs_manual_reconciliation" }],
    ["closed by finance", { status: "manual_reconciliation_resolved" }],
    ["an unknown status", { status: "something_new" }],
    // A17 review NIT-1: every awaiting status has the same guard window.
    ["received past the window", { status: "received", updatedAt: pastWindow }],
    ["retrying past the window", { status: "retrying", updatedAt: pastWindow }],
    ["failed past the window", { status: "failed", updatedAt: pastWindow }],
    ["exhausted past the window", { status: "exhausted", updatedAt: pastWindow }],
  ] as const)("does not hold an event that is %s", (_label, overrides) => {
    expect(paidWebhookEventHoldsPayment(event(overrides), payment(), now)).toBe(false);
  });
});

describe("paidWebhookEventHoldsPayment: only a verified paid decision for this very payment", () => {
  it("holds a PayUni-shaped decision matched by provider and order number alone", () => {
    expect(paidWebhookEventHoldsPayment(event(), payment(), now)).toBe(true);
  });

  it("holds when the stored vendor hint and the event vendor are the payment's own", () => {
    expect(paidWebhookEventHoldsPayment(event({ vendorId: "vendor-a" }, { vendorId: "vendor-a", currency: "TWD" }), payment(), now)).toBe(true);
  });

  it.each([
    ["a failed (unpaid) event", { eventType: "failed" }, {}],
    ["a refund event", { eventType: "refunded" }, {}],
    ["a column that says paid over a payload that does not", {}, { eventType: "failed" }],
    ["another provider's event", { provider: "demo" }, { provider: "demo" }],
    ["a payload naming another provider", {}, { provider: "demo" }],
    ["another order", {}, { orderNumber: "CD-ORDER-B" }],
    ["an event already attributed to another vendor", { vendorId: "vendor-b" }, {}],
    ["a stored vendor hint naming another vendor", {}, { vendorId: "vendor-b" }],
    ["another amount (the pipeline would refuse it)", {}, { grossAmountCents: 1 }],
    ["a zero amount", {}, { grossAmountCents: 0 }],
    ["another currency", {}, { currency: "USD" }],
  ] as const)("does not hold %s", (_label, overrides, normalized) => {
    expect(paidWebhookEventHoldsPayment(event(overrides as Partial<PaidWebhookHoldEvent>, normalized), payment(), now)).toBe(false);
  });

  it("does not hold an event without a stored normalized decision", () => {
    expect(paidWebhookEventHoldsPayment(event({ payload: { provider: "payuni", eventType: "paid", orderNumber: "CD-ORDER-A", grossAmountCents: 150_000 } }), payment(), now)).toBe(false);
    expect(paidWebhookEventHoldsPayment(event({ payload: null }), payment(), now)).toBe(false);
    expect(paidWebhookEventHoldsPayment(event({ payload: { normalized: ["not", "an", "object"] } }), payment(), now)).toBe(false);
  });

  it("does not hold a payment without an order number", () => {
    expect(paidWebhookEventHoldsPayment(event(), payment({ orderNumber: null }), now)).toBe(false);
  });
});

describe("findPaymentsAwaitingPaidWebhook", () => {
  function dbReturning(events: PaidWebhookHoldEvent[]) {
    return { webhookEvent: { findMany: vi.fn(async () => events) } };
  }

  it("reads once for the whole batch, bounded by status, creation time, type and provider, and matches on the stored order number", async () => {
    const db = dbReturning([]);
    const a = payment();
    const b = payment({ id: "payment-b", vendorId: "vendor-b", orderNumber: "CD-ORDER-B", createdAt: new Date("2026-12-23T10:30:00.000Z") });
    const demo = payment({ id: "payment-c", providerName: "demo", orderNumber: "CD-ORDER-C" });

    await findPaymentsAwaitingPaidWebhook(db as never, [a, b, demo], now);

    expect(db.webhookEvent.findMany).toHaveBeenCalledOnce();
    expect(db.webhookEvent.findMany).toHaveBeenCalledWith({
      where: {
        status: { in: ["received", "retrying", "failed", "exhausted"] },
        // The earliest payment's creation minus the one-hour clock margin.
        createdAt: { gte: new Date("2026-12-23T09:30:00.000Z") },
        // Nothing older than the hold window can hold.
        updatedAt: { gt: new Date(now.getTime() - PAID_WEBHOOK_HOLD_MS) },
        eventType: "paid",
        provider: { in: ["payuni", "demo"] },
        OR: ["CD-ORDER-A", "CD-ORDER-B", "CD-ORDER-C"].map((orderNumber) => ({ payload: { path: ["normalized", "orderNumber"], equals: orderNumber } })),
      },
      select: { provider: true, eventType: true, status: true, vendorId: true, updatedAt: true, payload: true },
    });
  });

  it("drops only the idle limit when the caller asks for no limit; the default stays 72 hours (A19-01 review M-2)", async () => {
    const old = event({ status: "exhausted", updatedAt: new Date(now.getTime() - PAID_WEBHOOK_HOLD_MS) });
    const db = dbReturning([old, event({ status: "processed", updatedAt: old.updatedAt })]);
    expect(await findPaymentsAwaitingPaidWebhook(db as never, [payment()], now)).toEqual(new Set());
    expect(await findPaymentsAwaitingPaidWebhook(db as never, [payment()], now, {})).toEqual(new Set());
    expect(await findPaymentsAwaitingPaidWebhook(db as never, [payment()], now, { maxIdleMs: null })).toEqual(new Set(["payment-a"]));
    const wheres = (db.webhookEvent.findMany.mock.calls as unknown as Array<[{ where: Record<string, unknown> }]>).map(([{ where }]) => where);
    const { updatedAt, ...withoutLimit } = wheres[0]!;
    expect(updatedAt).toEqual({ gt: new Date(now.getTime() - PAID_WEBHOOK_HOLD_MS) });
    expect(wheres[2]).toEqual(withoutLimit);
  });

  it("skips the read when no payment has an order number", async () => {
    const db = dbReturning([]);
    expect(await findPaymentsAwaitingPaidWebhook(db as never, [payment({ orderNumber: null })], now)).toEqual(new Set());
    expect(await findPaymentsAwaitingPaidWebhook(db as never, [], now)).toEqual(new Set());
    expect(db.webhookEvent.findMany).not.toHaveBeenCalled();
  });

  it("returns only the payments whose own event awaits an outcome; other orders are unaffected", async () => {
    const a = payment();
    const b = payment({ id: "payment-b", vendorId: "vendor-b", orderNumber: "CD-ORDER-B" });
    const c = payment({ id: "payment-c", vendorId: "vendor-c", orderNumber: "CD-ORDER-C" });
    const db = dbReturning([
      event(),
      // B's event is already processed: B is released as before.
      event({ status: "processed" }, { orderNumber: "CD-ORDER-B" }),
      // Same order number as C under another provider: never C's.
      event({ provider: "demo" }, { provider: "demo", orderNumber: "CD-ORDER-C" }),
      // An event without a readable order number is ignored.
      event({}, { orderNumber: 42 }),
    ]);

    const held = await findPaymentsAwaitingPaidWebhook(db as never, [a, b, c], now);

    expect([...held]).toEqual(["payment-a"]);
  });

  it("does not let an event for the same order number attributed to another vendor hold the payment", async () => {
    const db = dbReturning([event({ vendorId: "vendor-intruder", status: "retrying" }, { vendorId: "vendor-intruder" })]);
    expect(await findPaymentsAwaitingPaidWebhook(db as never, [payment()], now)).toEqual(new Set());
  });
});

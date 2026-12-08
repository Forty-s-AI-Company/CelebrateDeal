import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getDb } from "../src/lib/db";
import { OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX } from "../src/lib/payment-webhook-invariants";
import {
  MANUAL_RECONCILIATION_RESOLVED_STATUS,
  MANUAL_RECONCILIATION_STATUS,
  manualReconciliationCloseResolution,
  OVERSOLD_RECONCILIATION_EVENT_PREFIX,
} from "../src/lib/payment-webhook-manual-reconciliation";
import {
  main,
  OVERSOLD_PROVIDER_REFUND_BOOKING_PREFIX,
  OVERSOLD_WORK_ITEM_PREFIX,
  readUnbookedOversoldCloses,
  reportOutcome,
  RESOLVED_STATUS,
} from "./oversold-unbooked-provider-closes";

const db = getDb();
// A gross amount that cannot appear inside a cuid, so the output can be searched for it.
const MARKER_AMOUNT = 987_654_321;

async function vendor(label: string) {
  const suffix = randomUUID();
  return db.vendor.create({ data: { name: `合成商家 ${label}`, slug: `a9-scan-${label}-${suffix}`, email: `a9-scan-${suffix}@example.test` } });
}

async function payment(vendorId: string, status: string, occurredAt = new Date(Date.UTC(2026, 10, 15))) {
  return db.paymentTransaction.create({
    data: {
      vendorId, providerName: "payuni", orderNumber: `A9-SCAN-${randomUUID()}`, paymentMode: "platform", purpose: "buyer_order",
      grossAmountCents: MARKER_AMOUNT, netAmountCents: MARKER_AMOUNT, currency: "TWD", status, occurredAt,
      refundedAmountCents: status === "refunded" ? MARKER_AMOUNT : 0,
      metadata: { paymentOversold: { recordedAt: occurredAt.toISOString() } },
    },
  });
}

async function workItem(input: { vendorId: string; paymentId: string; provider?: string; status?: string; reason?: string }) {
  const status = input.status ?? MANUAL_RECONCILIATION_RESOLVED_STATUS;
  return db.webhookEvent.create({
    data: {
      vendorId: input.vendorId, provider: input.provider ?? "payuni", eventId: `${OVERSOLD_RECONCILIATION_EVENT_PREFIX}${input.paymentId}`,
      eventType: "manual_reconciliation", status, maxRetries: 0,
      errorMessage: status === MANUAL_RECONCILIATION_RESOLVED_STATUS ? manualReconciliationCloseResolution(input.reason ?? "refunded_at_provider") : "Manual reconciliation required: oversold_after_expiry",
      payload: { reconciliation: { reason: "oversold_after_expiry", matchedTransaction: input.paymentId, buyerNote: "合成買家備註" } },
    },
  });
}

describe("oversold work items closed without a booked refund (A9-01 review MINOR-2)", { timeout: 60_000 }, () => {
  it("uses the same identifiers as the application", () => {
    expect(OVERSOLD_WORK_ITEM_PREFIX).toBe(OVERSOLD_RECONCILIATION_EVENT_PREFIX);
    expect(OVERSOLD_PROVIDER_REFUND_BOOKING_PREFIX).toBe(OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX);
    expect(RESOLVED_STATUS).toBe(MANUAL_RECONCILIATION_RESOLVED_STATUS);
  });

  it("lists only unbooked closes of the work item's own vendor, prints ids and counts only, and changes nothing", async () => {
    const a = await vendor("a");
    const b = await vendor("b");
    const legacy = await payment(a.id, "paid");
    const legacyItem = await workItem({ vendorId: a.id, paymentId: legacy.id });
    const other = await payment(a.id, "partially_refunded", new Date(Date.UTC(2026, 11, 2)));
    const otherItem = await workItem({ vendorId: a.id, paymentId: other.id, reason: "other" });
    // Booked by A9-01: the payment is refunded and carries the booking.
    const booked = await payment(a.id, "refunded");
    await workItem({ vendorId: a.id, paymentId: booked.id });
    await db.refundRecord.create({
      data: { vendorId: a.id, paymentTransactionId: booked.id, providerEventId: `${OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX}${booked.id}`, monthKey: "2026-12", refundAmountCents: MARKER_AMOUNT },
    });
    // A booking on a payment still marked paid (data repaired by hand) is not listed either.
    const bookedPaid = await payment(a.id, "paid");
    await workItem({ vendorId: a.id, paymentId: bookedPaid.id });
    await db.refundRecord.create({
      data: { vendorId: a.id, paymentTransactionId: bookedPaid.id, providerEventId: `${OVERSOLD_PROVIDER_REFUND_EVENT_PREFIX}${bookedPaid.id}`, monthKey: "2026-12", refundAmountCents: 1 },
    });
    // Still open: the settlement lock check handles it, not this report.
    const open = await payment(a.id, "paid");
    await workItem({ vendorId: a.id, paymentId: open.id, status: MANUAL_RECONCILIATION_STATUS });
    // Vendor B's work item naming vendor A's payment.
    await workItem({ vendorId: b.id, paymentId: legacy.id, provider: "demo" });
    const before = await db.paymentTransaction.findMany({ where: { vendorId: { in: [a.id, b.id] } }, orderBy: { id: "asc" } });

    const report = await readUnbookedOversoldCloses(db);

    const mine = report.items.filter((item) => item.vendorId === a.id || item.vendorId === b.id);
    expect(mine).toEqual([
      { vendorId: a.id, workItemId: legacyItem.id, paymentTransactionId: legacy.id, closeReason: "refunded_at_provider", paymentStatus: "paid", revenueMonth: "2026-11" },
      { vendorId: a.id, workItemId: otherItem.id, paymentTransactionId: other.id, closeReason: "other", paymentStatus: "partially_refunded", revenueMonth: "2026-12" },
    ]);
    expect(report.vendors.find((row) => row.vendorId === a.id)).toEqual({ vendorId: a.id, refunded_at_provider: 1, other: 1 });
    expect(report.vendors.some((row) => row.vendorId === b.id)).toBe(false);
    expect(report.counts.refunded_at_provider).toBeGreaterThanOrEqual(1);
    expect(report.counts.other).toBeGreaterThanOrEqual(1);
    expect(report.truncated).toBe(false);

    // Only identifiers, codes, months and counts leave the snapshot.
    expect(Object.keys(report).sort()).toEqual(["counts", "items", "scannedWorkItems", "truncated", "vendors"]);
    for (const item of report.items) {
      expect(Object.keys(item).sort()).toEqual(["closeReason", "paymentStatus", "paymentTransactionId", "revenueMonth", "vendorId", "workItemId"]);
    }
    const printed = JSON.stringify(report);
    expect(printed).not.toContain(String(MARKER_AMOUNT));
    expect(printed).not.toContain("合成");
    expect(printed).not.toContain(a.name);
    expect(await db.paymentTransaction.findMany({ where: { vendorId: { in: [a.id, b.id] } }, orderBy: { id: "asc" } })).toEqual(before);
  });

  it("runs every read inside a database-enforced read-only transaction", async () => {
    const statements: string[] = [];
    const transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback({
      $executeRaw: (strings: TemplateStringsArray) => { statements.push(strings.join("?")); return Promise.resolve(0); },
      webhookEvent: { findMany: vi.fn(async () => { statements.push("webhookEvent.findMany"); return []; }) },
      paymentTransaction: { findMany: vi.fn(async () => []) },
      refundRecord: { findMany: vi.fn(async () => []) },
    }));
    await expect(readUnbookedOversoldCloses({ $transaction: transaction } as never)).resolves.toMatchObject({ items: [], truncated: false });
    expect(statements).toEqual(["SET TRANSACTION READ ONLY", "webhookEvent.findMany"]);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead", timeout: 30_000 });
  });

  it("sets exit code 1 only for unbooked refunded-at-provider closes or a truncated scan (recheck NIT-2)", () => {
    expect(reportOutcome({ counts: { refunded_at_provider: 0, other: 0 }, truncated: false })).toEqual({ status: "CLEAN", exitCode: 0 });
    // "other" closes are listed for review but never keep the monthly check failing.
    expect(reportOutcome({ counts: { refunded_at_provider: 0, other: 3 }, truncated: false })).toEqual({ status: "CLEAN_OTHER_CLOSES_LISTED", exitCode: 0 });
    expect(reportOutcome({ counts: { refunded_at_provider: 1, other: 0 }, truncated: false })).toEqual({ status: "UNBOOKED_PROVIDER_REFUND_CLOSES_FOUND", exitCode: 1 });
    expect(reportOutcome({ counts: { refunded_at_provider: 0, other: 0 }, truncated: true })).toEqual({ status: "UNBOOKED_PROVIDER_REFUND_CLOSES_FOUND", exitCode: 1 });
  });

  it("refuses to run without an injected DATABASE_URL", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(main({})).resolves.toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("DATABASE_URL must be injected"));
    error.mockRestore();
  });
});

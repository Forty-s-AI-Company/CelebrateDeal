import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-12 on real PostgreSQL: the rows the merchant settlement page shows must
// add up to the payout and the invoice that generation actually wrote.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));

import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { getDb } from "@/lib/db";
import { ledgerRowToNumbers } from "@/lib/ledger-cents";
import { readMerchantCollectedMonths, settlementBreakdown } from "@/lib/settlement-breakdown";

const db = getDb();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-09-05T04:00:00.000Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

async function tenant(paymentMode: "platform" | "byo") {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `A2112 ${paymentMode}`, slug: `a2112-${key}`, email: `a2112-${key}@example.test`, betaFeatureGrants: ["billing"] } });
  const plan = await db.billingPlan.create({ data: { name: `A2112 ${key}`, code: `a2112-${key}`, monthlyPriceCents: 99_900, paymentServiceFeeCents: 5_000, transactionFeeRateBps: 0, isActive: false } });
  await db.vendorSubscription.create({ data: { vendorId: vendor.id, planId: plan.id, paymentMode, status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } });
  return vendor;
}

function sale(vendorId: string, grossAmountCents: number, occurredAt: string) {
  return db.paymentTransaction.create({
    data: {
      vendorId, purpose: "buyer_order", providerName: "demo", orderNumber: `A2112-${randomUUID()}`, paymentMode: "platform",
      grossAmountCents, netAmountCents: grossAmountCents, currency: "TWD", status: "paid",
      gatewayFeeCents: grossAmountCents * 0.03, platformFeeCents: grossAmountCents * 0.01, occurredAt: new Date(occurredAt),
    },
  });
}

/** Generates the month and returns what the page would show for it. */
async function shown(vendorId: string, monthKey: string) {
  await generateSettlementForVendor(vendorId, monthKey);
  const settlement = ledgerRowToNumbers(await db.settlement.findUniqueOrThrow({ where: { vendorId_monthKey: { vendorId, monthKey } } }));
  const merchantCollected = (await readMerchantCollectedMonths(db, vendorId)).has(monthKey);
  const invoice = await db.invoice.findFirst({ where: { vendorId, monthKey } });
  return { settlement, merchantCollected, invoice, ...settlementBreakdown(settlement, !merchantCollected) };
}

const total = (rows: Array<{ cents: number }>) => rows.reduce((sum, row) => sum + row.cents, 0);
const amounts = (rows: Array<{ label: string; cents: number }>) => Object.fromEntries(rows.map((row) => [row.label, row.cents]));

describe("merchant settlement rows against generated settlements (A21-12)", () => {
  it("adds up through a negative month and the month that deducts its carry", async () => {
    const vendor = await tenant("platform");
    const payment = await sale(vendor.id, 300_000, "2026-06-10T00:00:00.000Z");
    await sale(vendor.id, 100_000, "2026-07-10T00:00:00.000Z");
    await db.refundRecord.create({
      data: { vendorId: vendor.id, paymentTransactionId: payment.id, monthKey: "2026-07", status: "processed", refundAmountCents: 300_000, gatewayFeeRefundCents: 9_000, platformFeeRefundCents: 3_000 },
    });

    const july = await shown(vendor.id, "2026-07");
    expect(july.merchantCollected).toBe(false);
    expect(july.settlement.carriedOutCents).toBeLessThan(0);
    expect(july.settlement.finalPayoutAmountCents).toBe(0);
    expect(total(july.payoutRows)).toBe(0);
    expect(july.invoicedTotalCents).toBe(july.invoice?.totalCents);

    await sale(vendor.id, 900_000, "2026-08-10T00:00:00.000Z");
    const august = await shown(vendor.id, "2026-08");
    expect(amounts(august.payoutRows)["上期負餘額扣抵"]).toBe(july.settlement.carriedOutCents);
    expect(august.settlement.finalPayoutAmountCents).toBeGreaterThan(0);
    expect(total(august.payoutRows)).toBe(august.settlement.finalPayoutAmountCents);
    expect(august.invoicedTotalCents).toBe(august.invoice?.totalCents);
  });

  it("keeps a merchant-collected month out of the payout, and reads only the vendor's own months", async () => {
    const [own, other] = [await tenant("byo"), await tenant("platform")];
    await sale(own.id, 200_000, "2026-08-10T00:00:00.000Z");

    const august = await shown(own.id, "2026-08");
    expect(august.merchantCollected).toBe(true);
    expect(total(august.payoutRows)).toBe(august.settlement.finalPayoutAmountCents);
    expect(amounts(august.invoicedRows)["交易服務費"]).toBe(2_000);
    expect(august.invoicedTotalCents).toBe(august.invoice?.totalCents);
    await expect(readMerchantCollectedMonths(db, other.id)).resolves.toEqual(new Set());
  });
});

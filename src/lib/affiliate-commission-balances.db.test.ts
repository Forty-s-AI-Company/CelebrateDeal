import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";

import { commissionRowBalances, commissionStatusBalance } from "@/lib/affiliate-commission-balances";
import { getDb } from "@/lib/db";

// A21-07 on real PostgreSQL: the merchant page's figures come from the ledger
// and never include another vendor's rows. The append-only ledger blocks
// cleanup, so the disposable database keeps these synthetic rows.
const db = getDb();

async function tenant(label: string) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `A21 balances ${label}`, slug: `a21-bal-${suffix}`, email: `a21-bal-${suffix}@example.test` } });
  const commission = async (status: "approved" | "pending", amountCents: number, entries: { entryType: "accrual" | "refund"; amountCents: number }[]) => {
    const row = await db.affiliateCommission.create({
      data: { vendorId: vendor.id, monthKey: "2099-08", deduplicationKey: `a21-${randomUUID()}`, sourceType: "webhook", orderAmountCents: amountCents * 10, commissionBaseAmountCents: amountCents * 10, netReferenceAmountCents: amountCents * 10, commissionAmountCents: amountCents, status },
    });
    for (const entry of entries) {
      await db.affiliateCommissionLedgerEntry.create({
        data: { ...entry, vendorId: vendor.id, affiliateCommissionId: row.id, deduplicationKey: randomUUID(), providerName: "synthetic", eventIdentity: randomUUID(), occurredAt: new Date("2099-08-01T00:00:00.000Z") },
      });
    }
    return row;
  };
  return { vendor, commission };
}

afterAll(async () => {
  await db.$disconnect();
});

describe("affiliate commission balances", () => {
  it("sums the ledger per state inside one vendor and reports rows without a ledger", async () => {
    const own = await tenant("own");
    const other = await tenant("other");
    const refunded = await own.commission("approved", 1_000, [{ entryType: "accrual", amountCents: 1_000 }, { entryType: "refund", amountCents: -400 }]);
    const whole = await own.commission("approved", 500, [{ entryType: "accrual", amountCents: 500 }]);
    const waiting = await own.commission("pending", 300, [{ entryType: "accrual", amountCents: 300 }]);
    const unknown = await own.commission("pending", 900, []);
    const foreign = await other.commission("approved", 7_000, [{ entryType: "accrual", amountCents: 7_000 }]);

    await expect(commissionStatusBalance(db, own.vendor.id, "approved")).resolves.toEqual({ balanceCents: 1_100, missingCount: 0 });
    await expect(commissionStatusBalance(db, own.vendor.id, "pending")).resolves.toEqual({ balanceCents: 300, missingCount: 1 });

    const rows = [refunded, whole, waiting, unknown, foreign];
    const balances = await commissionRowBalances(db, own.vendor.id, rows);
    expect(rows.map((row) => balances.get(row.id))).toEqual([600, 500, 300, null, null]);
  });
});

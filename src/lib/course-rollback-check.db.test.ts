import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  COURSE_ENTRIES_WITHOUT_MONTH_SQL,
  COURSE_MONTHS_LOCKED_WITHOUT_PAYER_SQL,
  COURSE_PAYOUTS_CHANGED_AFTER_LOCK_SQL,
  readCourseRollbackLeftovers,
} from "@/lib/course-rollback-check";
import { getDb } from "@/lib/db";
import { createCourseTenant, type CourseTenant } from "@/test/course-settlement-fixture";

// A22-06 review MINOR-1 on real PostgreSQL: code from before A22-06 keeps
// booking course refunds while rolled back. It writes them without a month
// and rewrites the payout of the sale's (locked) month, and its lock withholds
// nothing. The read-only checks must find exactly what it left behind.
const db = getDb();

async function lockedSale(t: CourseTenant) {
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: `A2206-${randomUUID()}`, paymentMode: "platform", currency: "TWD", status: "paid",
      grossAmountCents: 100_000, netAmountCents: 100_000, occurredAt: new Date("2026-07-10T00:00:00.000Z"),
    },
  });
  const allocation = await db.courseCommissionAllocation.create({
    data: {
      vendorId: t.vendor.id, paymentTransactionId: payment.id, productId: t.product.id, recipientMembershipId: t.student.id, recipientRole: "promoter", policyVersion: 1,
      grossAmountCents: 100_000, shareBps: 1_000, amountCents: 10_000, currency: "TWD", deduplicationKey: randomUUID(),
    },
  });
  const entry = (data: { entryType: "accrual" | "refund" | "reversal" | "dispute_opened"; amountCents: number; settlementMonthKey?: string | null }) => db.courseCommissionLedgerEntry.create({
    data: { vendorId: t.vendor.id, courseCommissionAllocationId: allocation.id, deduplicationKey: randomUUID(), providerName: "demo", eventIdentity: randomUUID(), occurredAt: new Date(), ...data },
  });
  await entry({ entryType: "accrual", amountCents: 10_000 });
  return { payment, entry };
}

const ofVendor = <Row extends { vendorId: string }>(t: CourseTenant, rows: Row[]) => rows.filter((row) => row.vendorId === t.vendor.id);

describe("course rollback leftovers (A22-06 review MINOR-1)", { timeout: 60_000 }, () => {
  it("finds nothing after the current code, and exactly what older code left behind", async () => {
    const clean = await createCourseTenant(db, {});
    const fine = await lockedSale(clean);
    await fine.entry({ entryType: "refund", amountCents: -1_000, settlementMonthKey: "2026-08" });
    await fine.entry({ entryType: "dispute_opened", amountCents: 0 });
    await db.settlement.create({ data: { vendorId: clean.vendor.id, monthKey: "2026-07", status: "locked", lockedAt: new Date(), coursePromoterPayer: "platform", coursePromoterShareCents: 10_000 } });
    await db.coursePayout.createMany({ data: [{ vendorId: clean.vendor.id, recipientMembershipId: clean.student.id, monthKey: "2026-07", recipientRole: "promoter", payer: "platform", commissionAmountCents: 10_000, finalAmountCents: 10_000 }] });
    // A transfer recorded later is an outcome, not a change of the amount.
    await db.coursePayout.updateMany({ where: { vendorId: clean.vendor.id }, data: { status: "paid", outcomeReference: "WIRE", paidAt: new Date() } });

    const rolledBack = await createCourseTenant(db, {});
    const old = await lockedSale(rolledBack);
    const refund = await old.entry({ entryType: "refund", amountCents: -2_000, settlementMonthKey: null });
    const reversal = await old.entry({ entryType: "reversal", amountCents: -1_000, settlementMonthKey: null });
    // Locked by the older code: no payer, nothing withheld.
    await db.settlement.create({ data: { vendorId: rolledBack.vendor.id, monthKey: "2026-07", status: "locked", lockedAt: new Date() } });
    const payout = await db.coursePayout.create({
      data: { vendorId: rolledBack.vendor.id, recipientMembershipId: rolledBack.student.id, monthKey: "2026-06", recipientRole: "promoter", payer: "platform", commissionAmountCents: 5_000, finalAmountCents: 5_000 },
    });
    await db.coursePayout.update({ where: { id: payout.id }, data: { commissionAmountCents: 3_000, finalAmountCents: 3_000, updatedAt: new Date(payout.createdAt.getTime() + 3_600_000) } });

    const leftovers = await readCourseRollbackLeftovers(db);
    expect(ofVendor(clean, leftovers.entriesWithoutMonth)).toEqual([]);
    expect(ofVendor(clean, leftovers.monthsLockedWithoutPayer)).toEqual([]);
    expect(ofVendor(clean, leftovers.payoutsChangedAfterLock)).toEqual([]);
    expect(ofVendor(rolledBack, leftovers.entriesWithoutMonth).map((row) => row.id).sort()).toEqual([refund.id, reversal.id].sort());
    expect(ofVendor(rolledBack, leftovers.monthsLockedWithoutPayer)).toEqual([expect.objectContaining({ monthKey: "2026-07" })]);
    expect(ofVendor(rolledBack, leftovers.payoutsChangedAfterLock)).toEqual([expect.objectContaining({ id: payout.id, monthKey: "2026-06", finalAmountCents: 3_000 })]);

    // The checks are read-only: running them changed nothing.
    await expect(db.courseCommissionLedgerEntry.findUniqueOrThrow({ where: { id: refund.id } })).resolves.toMatchObject({ settlementMonthKey: null });
  });

  it("is the same SQL the rollback runbook gives", () => {
    const invariants = readFileSync(path.join(process.cwd(), "docs/codex-goal/PRISMA_INVARIANTS.md"), "utf8").replaceAll("\r\n", "\n");
    for (const sql of [COURSE_ENTRIES_WITHOUT_MONTH_SQL, COURSE_MONTHS_LOCKED_WITHOUT_PAYER_SQL, COURSE_PAYOUTS_CHANGED_AFTER_LOCK_SQL]) {
      expect(sql).not.toMatch(/"public"/u);
      expect(invariants).toContain(sql);
    }
  });
});

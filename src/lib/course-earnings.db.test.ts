import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { readCourseEarnings } from "@/lib/course-earnings";
import { getDb } from "@/lib/db";
import { createCourseTenant, type CourseTenant } from "@/test/course-settlement-fixture";

// A22-06 on real PostgreSQL: the read model of a member's own earnings page.
// The rows are written directly, so every state of a sale can be shown; how the
// settlement reaches them is course-settlement.db.test.ts. Append-only ledgers
// block deleting the merchants; they stay in the disposable database.
const db = getDb();
const JUNE = "2026-06", JULY = "2026-07", AUGUST = "2026-08";

type Entry = { entryType: "refund" | "dispute_opened" | "dispute_released" | "dispute_lost" | "reversal"; amountCents: number; month?: string; disputeCaseId?: string };

async function share(t: CourseTenant, input: { day: string; amountCents: number; membershipId?: string; role?: "promoter" | "content_owner"; paymentMonth?: string; entries?: Entry[] }) {
  const { day, amountCents, membershipId = t.student.id, role = "promoter", entries = [] } = input;
  const occurredAt = new Date(`${day}T04:00:00.000Z`);
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber: `A2206-${randomUUID()}`, paymentMode: "platform", currency: "TWD", status: "paid",
      grossAmountCents: 1_000_000, netAmountCents: 1_000_000, occurredAt, settlementMonthKey: input.paymentMonth ?? null, metadata: { buyerEmail: "buyer@example.test" },
    },
  });
  const allocation = await db.courseCommissionAllocation.create({
    data: {
      vendorId: t.vendor.id, paymentTransactionId: payment.id, productId: t.product.id, recipientMembershipId: membershipId, recipientRole: role, policyVersion: 1,
      grossAmountCents: 1_000_000, shareBps: amountCents / 100, amountCents, currency: "TWD", deduplicationKey: randomUUID(),
    },
  });
  for (const entry of [{ entryType: "accrual" as const, amountCents }, ...entries]) {
    const { month, ...data } = { month: undefined, ...entry };
    await db.courseCommissionLedgerEntry.create({
      data: { vendorId: t.vendor.id, courseCommissionAllocationId: allocation.id, deduplicationKey: randomUUID(), providerName: "demo", eventIdentity: randomUUID(), occurredAt, settlementMonthKey: month ?? null, ...data },
    });
  }
  return allocation;
}

const lockedMonth = (t: CourseTenant, monthKey: string, coursePromoterPayer: "platform" | "merchant" = "platform") =>
  db.settlement.create({ data: { vendorId: t.vendor.id, monthKey, status: "locked", lockedAt: new Date(), coursePromoterPayer } });

const payout = (t: CourseTenant, monthKey: string, finalAmountCents: number, data: { payer?: string; status?: string; voidSettlementMonthKey?: string; membershipId?: string } = {}) => {
  const { membershipId = t.student.id, payer = "platform", ...rest } = data;
  return db.coursePayout.create({
    data: { vendorId: t.vendor.id, recipientMembershipId: membershipId, monthKey, recipientRole: "promoter", payer, commissionAmountCents: finalAmountCents, finalAmountCents, ...rest },
  });
};

const earnings = (t: CourseTenant, options: { page?: number; pageSize?: number } = {}, vendorMemberId = t.student.vendorMemberId) =>
  readCourseEarnings(db, { vendorId: t.vendor.id, vendorMemberId, ...options });

async function ledgerTotal(t: CourseTenant, membershipIds = [t.student.id]) {
  const total = await db.courseCommissionLedgerEntry.aggregate({
    where: { vendorId: t.vendor.id, allocation: { recipientRole: "promoter", recipientMembershipId: { in: membershipIds } } }, _sum: { amountCents: true },
  });
  return total._sum.amountCents ?? 0;
}

const statuses = (result: Awaited<ReturnType<typeof earnings>>) => result.items.map((item) => item.status);

describe("a member's course earnings (A22-06)", { timeout: 60_000 }, () => {
  it("is empty for a member who never promoted a course", async () => {
    const t = await createCourseTenant(db, {});
    await share(t, { day: "2026-07-10", amountCents: 90_000, membershipId: t.teacher.id, role: "content_owner" });
    await expect(earnings(t, {}, t.teacher.vendorMemberId)).resolves.toEqual({
      totals: { pendingConfirmationCents: 0, payableCents: 0, accumulatingCents: 0, disputeHeldCents: 0, paidByMerchantCents: 0, paidCents: 0, lifetimeCents: 0 },
      minimumPayoutCents: 50_000, accumulation: { unpaidTeamCount: 0, waitingTeamCount: 0, waitingCents: 0, owedBackCents: 0, heldByRefund: false }, items: [], page: 1, pageSize: 20, itemCount: 0, pageCount: 1,
    });
  });

  it("separates open, unpaid and paid months, adds up to the ledger, and shows nothing about the buyer", async () => {
    const t = await createCourseTenant(db, {});
    await share(t, { day: "2026-06-10", amountCents: 70_000, entries: [{ entryType: "refund", amountCents: -7_000, month: AUGUST }] });
    await share(t, { day: "2026-07-10", amountCents: 60_000 });
    // Paid in July, booked into August because July was locked already.
    await share(t, { day: "2026-07-31", amountCents: 5_000, paymentMonth: AUGUST });
    await share(t, { day: "2026-08-02", amountCents: 20_000 });
    await lockedMonth(t, JUNE);
    await lockedMonth(t, JULY);
    await payout(t, JUNE, 70_000, { status: "paid" });
    await payout(t, JULY, 60_000);

    const result = await earnings(t);
    expect(result.totals).toEqual({
      pendingConfirmationCents: 18_000, payableCents: 60_000, accumulatingCents: 0, disputeHeldCents: 0, paidByMerchantCents: 0, paidCents: 70_000, lifetimeCents: 148_000,
    });
    expect(result.totals.lifetimeCents).toBe(await ledgerTotal(t));
    expect(statuses(result)).toEqual(["pending_confirmation", "pending_confirmation", "payable", "paid"]);
    expect(result.items[3]).toEqual({
      allocationId: expect.any(String), occurredAt: new Date("2026-06-10T04:00:00.000Z"), courseName: "合成課程", teamName: "合成團隊", priceCents: 1_000_000, shareBps: 700,
      amountCents: 70_000, refundedCents: 7_000, currency: "TWD", status: "paid",
    });
    expect(JSON.stringify(result)).not.toMatch(/buyer|example\.test|A2206-/u);
  });

  it("accumulates below NT$500, also when known refunds take it below, and holds an undecided chargeback", async () => {
    const below = await createCourseTenant(db, {});
    await share(below, { day: "2026-07-10", amountCents: 49_999 });
    await lockedMonth(below, JULY);
    await payout(below, JULY, 49_999);
    const belowResult = await earnings(below);
    expect(belowResult.totals).toMatchObject({ payableCents: 0, accumulatingCents: 49_999 });
    expect(belowResult.accumulation).toEqual({ unpaidTeamCount: 1, waitingTeamCount: 1, waitingCents: 49_999, owedBackCents: 0, heldByRefund: false });
    expect(statuses(belowResult)).toEqual(["accumulating"]);

    const refunded = await createCourseTenant(db, {});
    await share(refunded, { day: "2026-07-10", amountCents: 50_000, entries: [{ entryType: "refund", amountCents: -1, month: AUGUST }] });
    await lockedMonth(refunded, JULY);
    await payout(refunded, JULY, 50_000);
    await expect(earnings(refunded)).resolves.toMatchObject({
      totals: { payableCents: 0, accumulatingCents: 50_000, disputeHeldCents: 0, pendingConfirmationCents: -1, lifetimeCents: 49_999 },
      accumulation: { unpaidTeamCount: 1, waitingTeamCount: 1, waitingCents: 50_000, owedBackCents: 0, heldByRefund: true },
    });

    const disputed = await createCourseTenant(db, {});
    const opened: Entry = { entryType: "dispute_opened", amountCents: 0, disputeCaseId: "case-1" };
    await share(disputed, { day: "2026-07-10", amountCents: 80_000, entries: [opened] });
    await lockedMonth(disputed, JULY);
    await payout(disputed, JULY, 80_000);
    const held = await earnings(disputed);
    // A22-07 review MINOR-1: held for a chargeback is not the same as waiting for the minimum.
    expect(held.totals).toMatchObject({ payableCents: 0, accumulatingCents: 0, disputeHeldCents: 80_000, lifetimeCents: 80_000 });
    expect(statuses(held)).toEqual(["dispute_open"]);

    const released = await createCourseTenant(db, {});
    await share(released, { day: "2026-07-10", amountCents: 80_000, entries: [opened, { ...opened, entryType: "dispute_released" }] });
    await lockedMonth(released, JULY);
    await payout(released, JULY, 80_000);
    await expect(earnings(released)).resolves.toMatchObject({ totals: { payableCents: 80_000, accumulatingCents: 0, disputeHeldCents: 0 } });
  });

  it("keeps byo months, full refunds and voided payouts apart", async () => {
    const t = await createCourseTenant(db, {});
    await share(t, { day: "2026-06-10", amountCents: 30_000 });
    await share(t, { day: "2026-07-10", amountCents: 60_000, entries: [{ entryType: "reversal", amountCents: -60_000, month: AUGUST }] });
    await share(t, { day: "2026-08-02", amountCents: 10_000, entries: [{ entryType: "refund", amountCents: -10_000, month: AUGUST }] });
    await lockedMonth(t, JUNE, "merchant");
    await lockedMonth(t, JULY);
    await payout(t, JUNE, 30_000, { payer: "merchant" });
    await payout(t, JULY, 60_000, { status: "void", voidSettlementMonthKey: AUGUST });
    const result = await earnings(t);
    // The voided 60,000 is gone at once, before August is locked.
    expect(result.totals).toEqual({ pendingConfirmationCents: 0, payableCents: 0, accumulatingCents: 0, disputeHeldCents: 0, paidByMerchantCents: 30_000, paidCents: 0, lifetimeCents: 30_000 });
    expect(result.totals.lifetimeCents).toBe(await ledgerTotal(t));
    expect(statuses(result)).toEqual(["refunded", "void", "paid_by_merchant"]);
  });

  describe("teams of one member, each against the minimum on its own (A23)", () => {
    async function withSecondTeam() {
      const t = await createCourseTenant(db, {});
      const secondTeam = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "合成第二團隊", slug: `a23-second-${randomUUID()}` } });
      const second = await db.teamMembership.create({ data: { vendorId: t.vendor.id, teamId: secondTeam.id, vendorMemberId: t.student.vendorMemberId } });
      await lockedMonth(t, JULY);
      return { t, second: second.id };
    }

    it("one team payable and one accumulating", async () => {
      const { t, second } = await withSecondTeam();
      await share(t, { day: "2026-07-10", amountCents: 60_000 });
      await share(t, { day: "2026-07-11", amountCents: 20_000, membershipId: second });
      await payout(t, JULY, 60_000);
      await payout(t, JULY, 20_000, { membershipId: second });
      const result = await earnings(t);
      // NT$800 in all, but the second team's NT$200 waits for that team's own NT$500.
      expect(result.totals).toMatchObject({ payableCents: 60_000, accumulatingCents: 20_000, lifetimeCents: 80_000 });
      expect(result.accumulation).toEqual({ unpaidTeamCount: 2, waitingTeamCount: 1, waitingCents: 20_000, owedBackCents: 0, heldByRefund: false });
      expect(statuses(result)).toEqual(["accumulating", "payable"]);
    });

    it("two teams both under the minimum, together over it", async () => {
      const { t, second } = await withSecondTeam();
      await share(t, { day: "2026-07-10", amountCents: 30_000 });
      await share(t, { day: "2026-07-11", amountCents: 30_000, membershipId: second });
      await payout(t, JULY, 30_000);
      await payout(t, JULY, 30_000, { membershipId: second });
      const result = await earnings(t);
      expect(result.totals).toMatchObject({ payableCents: 0, accumulatingCents: 60_000 });
      // Nothing was refunded: both simply wait.
      expect(result.accumulation).toEqual({ unpaidTeamCount: 2, waitingTeamCount: 2, waitingCents: 60_000, owedBackCents: 0, heldByRefund: false });
    });

    it("one team owes money back while the other waits", async () => {
      const { t, second } = await withSecondTeam();
      // A locked month can be negative: refunds of older sales booked into it.
      await share(t, { day: "2026-06-10", amountCents: 60_000, entries: [{ entryType: "refund", amountCents: -60_000, month: JULY }] });
      await share(t, { day: "2026-07-11", amountCents: 20_000, membershipId: second });
      await lockedMonth(t, JUNE);
      await payout(t, JUNE, 60_000, { status: "paid" });
      await payout(t, JULY, -60_000);
      await payout(t, JULY, 20_000, { membershipId: second });
      const result = await earnings(t);
      expect(result.totals).toMatchObject({ payableCents: 0, accumulatingCents: -40_000 });
      // The first team still takes back all of its NT$600, not the NT$400 of the total.
      expect(result.accumulation).toEqual({ unpaidTeamCount: 2, waitingTeamCount: 1, waitingCents: 20_000, owedBackCents: 60_000, heldByRefund: false });
    });

    it("a team over the minimum held back by a refund that is not locked yet", async () => {
      const { t, second } = await withSecondTeam();
      await share(t, { day: "2026-07-10", amountCents: 60_000 });
      await share(t, { day: "2026-07-11", amountCents: 60_000, membershipId: second, entries: [{ entryType: "refund", amountCents: -20_000, month: AUGUST }] });
      await payout(t, JULY, 60_000);
      await payout(t, JULY, 60_000, { membershipId: second });
      const result = await earnings(t);
      expect(result.totals).toMatchObject({ payableCents: 60_000, accumulatingCents: 60_000, pendingConfirmationCents: -20_000 });
      expect(result.accumulation).toEqual({ unpaidTeamCount: 2, waitingTeamCount: 1, waitingCents: 60_000, owedBackCents: 0, heldByRefund: true });
    });
  });

  it("covers all of the member's memberships and nobody else, page by page", async () => {
    const t = await createCourseTenant(db, {}), other = await createCourseTenant(db, {});
    const secondTeam = await db.salesTeam.create({ data: { vendorId: t.vendor.id, name: "合成第二團隊", slug: `a2206-second-${randomUUID()}` } });
    const second = await db.teamMembership.create({ data: { vendorId: t.vendor.id, teamId: secondTeam.id, vendorMemberId: t.student.vendorMemberId, status: "INACTIVE", joinedAt: new Date("2026-01-01T00:00:00.000Z"), leftAt: new Date("2026-08-01T00:00:00.000Z") } });
    const classmate = await t.addMember("合成同學");
    for (const [day, membershipId] of [["2026-07-01", t.student.id], ["2026-07-02", second.id], ["2026-07-03", t.student.id], ["2026-07-04", classmate.id]] as const) {
      await share(t, { day, amountCents: 10_000, membershipId });
    }
    await share(other, { day: "2026-07-05", amountCents: 10_000 });

    const first = await earnings(t, { pageSize: 2 });
    expect(first).toMatchObject({ page: 1, pageSize: 2, pageCount: 2, itemCount: 3, totals: { pendingConfirmationCents: 30_000 } });
    const last = await earnings(t, { page: 99, pageSize: 2 });
    expect(last).toMatchObject({ page: 2, totals: { pendingConfirmationCents: 30_000 } });
    expect([...first.items, ...last.items].map((item) => item.occurredAt.toISOString().slice(0, 10))).toEqual(["2026-07-03", "2026-07-02", "2026-07-01"]);
    // Each sale names the member's own team, also one they have left.
    expect([...first.items, ...last.items].map((item) => item.teamName)).toEqual(["合成團隊", "合成第二團隊", "合成團隊"]);
    // A member id of another merchant finds nothing under this merchant.
    await expect(readCourseEarnings(db, { vendorId: other.vendor.id, vendorMemberId: t.student.vendorMemberId })).resolves.toMatchObject({ itemCount: 0, totals: { lifetimeCents: 0 } });
    await expect(earnings(t, { page: Number.NaN, pageSize: -1 })).resolves.toMatchObject({ page: 1, pageSize: 20 });
  });
});

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A22-06 on real PostgreSQL: a course sale is split between the teacher and
// the student who promoted it. The teacher's part is inside the merchant
// payout; the student's part is taken from it and paid by the platform. Sales,
// refunds and chargebacks go through the real webhook path, months through the
// real generation and lock action, outcomes through the real finance action;
// only the clock, session, step-up, CSRF, navigation and cache are synthetic.
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({
  requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "a2206-finance", role: "finance_admin" }, user: { id: "a2206-finance" }, session: {} })),
}));

import { headers } from "next/headers";

import { lockSettlementAction } from "@/app/actions";
import { recordCoursePayoutOutcomeAction } from "@/app/actions/course-payout-actions";
import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { readCourseEarnings } from "@/lib/course-earnings";
import { readPromoterBalances } from "@/lib/course-promoter-balance";
import { readOpenPromoterShares } from "@/lib/course-share-month";
import { getDb } from "@/lib/db";
import { ledgerRowToNumbers } from "@/lib/ledger-cents";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { settlementBreakdown } from "@/lib/settlement-breakdown";
import { readMonthsWithoutSettlement, vendorIdsWithSettlementMoney } from "@/lib/settlement-money";
import { courseSaleMetadata, createCourseTenant, type CourseTenant } from "@/test/course-settlement-fixture";
import { readMissedSettlementPayments } from "../../scripts/settlement-missed-payments";

const db = getDb();
const JULY = "2026-07", AUGUST = "2026-08", SEPTEMBER = "2026-09", OCTOBER = "2026-10";
const LOCKED = "/admin/billing/settlements", PAGE = "/admin/billing/course-payouts";

/** Only `Date` is synthetic: timers, and so the database driver, stay real. */
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-course-settlement-test-secret-0123456789");
  setNow("2026-08-05T04:00:00.000Z");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  // Append-only ledgers block deleting the merchants; they stay in the disposable database.
});

async function redirectOf(run: () => Promise<unknown>) {
  try {
    await run();
    return "returned";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  }
}

function event(t: CourseTenant, orderNumber: string, input: Record<string, unknown>) {
  return PaymentWebhookPayload.parse({ provider: "demo", eventId: `a2206-${randomUUID()}`, vendorId: t.vendor.id, orderNumber, currency: "TWD", ...input });
}

/** A paid course order; the provider takes 3%. `promoter: null` is a sale without a student. */
async function sale(t: CourseTenant, grossAmountCents: number, occurredAt: string, promoter: string | null = t.student.id) {
  const orderNumber = `A2206-${randomUUID()}`;
  const { id } = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id, purpose: "buyer_order", providerName: "demo", orderNumber, paymentMode: "platform",
      grossAmountCents, netAmountCents: grossAmountCents, currency: "TWD", status: "pending", metadata: await courseSaleMetadata(db, t, promoter),
    },
  });
  await processPaymentWebhook(event(t, orderNumber, { eventType: "paid", grossAmountCents, occurredAt, gatewayFeeCents: Math.round(grossAmountCents * 0.03), platformFeeCents: 0 }));
  return { id, orderNumber };
}
type Sale = Awaited<ReturnType<typeof sale>>;

const refundEvent = (t: CourseTenant, payment: Sale, eventType: "refunded" | "partially_refunded", refundAmountCents: number) =>
  event(t, payment.orderNumber, { eventType, refundAmountCents });
const refund = (...input: Parameters<typeof refundEvent>) => processPaymentWebhook(refundEvent(...input));
const dispute = (t: CourseTenant, payment: Sale, eventType: "dispute_opened" | "dispute_released" | "dispute_lost") =>
  processPaymentWebhook(event(t, payment.orderNumber, { eventType, disputeCaseId: `case-${payment.id}` }));

const draft = async (t: CourseTenant, monthKey: string) => (await generateSettlementForVendor(t.vendor.id, monthKey)).settlement;
function lock(id: string) {
  const form = new FormData();
  form.set("id", id);
  return redirectOf(() => lockSettlementAction(form));
}

/** Locks the month and checks that every cent the platform collected in it has exactly one owner. */
async function lockMonth(t: CourseTenant, monthKey: string) {
  await expect(lock((await draft(t, monthKey)).id)).resolves.toBe(LOCKED);
  const settlement = ledgerRowToNumbers(await db.settlement.findUniqueOrThrow({ where: { vendorId_monthKey: { vendorId: t.vendor.id, monthKey } } }));
  const merchantCents = settlement.payoutableAmountCents - settlement.carriedInCents;
  if (settlement.coursePromoterPayer === "platform") {
    expect(merchantCents + settlement.coursePromoterShareCents + settlement.paymentGatewayFeeCents + settlement.transactionServiceFeeCents).toBe(settlement.grossRevenueCents);
  }
  const rows = await db.coursePayout.aggregate({ where: { vendorId: t.vendor.id, monthKey, payer: "platform" }, _sum: { commissionAmountCents: true } });
  expect(rows._sum.commissionAmountCents ?? 0).toBe(settlement.coursePromoterShareCents);
  const breakdown = settlementBreakdown(settlement, settlement.coursePromoterPayer === "platform");
  expect(breakdown.payoutRows.reduce((sum, row) => sum + row.cents, 0)).toBe(settlement.finalPayoutAmountCents);
  // Review NIT-1: money given back is not something the platform paid.
  const shareLabel = settlement.coursePromoterShareCents < 0 ? "退回的學生分潤" : "學生分潤（平台代付）";
  expect(breakdown.payoutRows.find((row) => row.label === shareLabel)?.cents ?? 0).toBe(0 - settlement.coursePromoterShareCents);
  expect(breakdown.payoutRows.filter((row) => row.label.includes("學生分潤"))).toHaveLength(settlement.coursePromoterShareCents === 0 ? 0 : 1);
  return settlement;
}

const payouts = (t: CourseTenant, membershipId = t.student.id) =>
  db.coursePayout.findMany({ where: { vendorId: t.vendor.id, recipientMembershipId: membershipId }, orderBy: [{ monthKey: "asc" }, { payer: "asc" }] });
const balanceOf = async (t: CourseTenant) => (await readPromoterBalances(db, [t.student.id]))[0];
const earningsOf = async (t: CourseTenant) => (await readCourseEarnings(db, { vendorId: t.vendor.id, vendorMemberId: t.student.vendorMemberId })).totals;

async function record(t: CourseTenant, status: "paid" | "void", text: string, input: { membershipId?: string; payoutIds?: string[] } = {}) {
  const form = new FormData();
  form.set("membershipId", input.membershipId ?? t.student.id);
  for (const id of input.payoutIds ?? (await balanceOf(t))?.payouts.map((payout) => payout.id) ?? []) form.append("payoutId", id);
  form.set("status", status);
  form.set(status === "paid" ? "outcomeReference" : "outcomeReason", text);
  return redirectOf(() => recordCoursePayoutOutcomeAction(form));
}

/** The platform keeps nothing: all it took from the merchant was paid to the student, or still is owed to one of the two. */
async function expectPlatformKeepsNothing(t: CourseTenant) {
  const [withheld, open, paid] = await Promise.all([
    db.settlement.aggregate({ where: { vendorId: t.vendor.id, lockedAt: { not: null } }, _sum: { coursePromoterShareCents: true } }),
    readOpenPromoterShares(db, { vendorId: t.vendor.id, membershipIds: [t.student.id] }),
    db.coursePayout.aggregate({ where: { vendorId: t.vendor.id, status: "paid" }, _sum: { finalAmountCents: true } }),
  ]);
  const totals = await earningsOf(t);
  const openPlatformCents = open.filter((share) => share.payer === "platform").reduce((sum, share) => sum + share.amountCents, 0);
  const openMerchantCents = open.filter((share) => share.payer === "merchant").reduce((sum, share) => sum + share.amountCents, 0);
  expect(Number(withheld._sum.coursePromoterShareCents ?? 0) + openPlatformCents)
    .toBe((paid._sum.finalAmountCents ?? 0) + totals.payableCents + totals.accumulatingCents + totals.disputeHeldCents + totals.pendingConfirmationCents - openMerchantCents);
  const ledger = await db.courseCommissionLedgerEntry.aggregate({ where: { vendorId: t.vendor.id, allocation: { recipientMembershipId: t.student.id, recipientRole: "promoter" } }, _sum: { amountCents: true } });
  expect(totals.lifetimeCents).toBe(ledger._sum.amountCents ?? 0);
}

async function changePaymentMode(t: CourseTenant, paymentMode: "platform" | "byo", at: string) {
  await db.vendorSubscription.updateMany({ where: { vendorId: t.vendor.id, status: "active" }, data: { status: "ended", endedAt: new Date(at) } });
  await db.vendorSubscription.create({ data: { vendorId: t.vendor.id, planId: t.plan.id, paymentMode, status: "active", startedAt: new Date(at) } });
}

describe("a course sale in the month's settlement (A22-06)", { timeout: 60_000 }, () => {
  it("pays the same course income once: teacher in the merchant payout, student by the platform, fee from the teacher", async () => {
    const t = await createCourseTenant(db, {});
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    const july = await lockMonth(t, JULY);
    expect(july).toMatchObject({ grossRevenueCents: 100_000, coursePromoterShareCents: 10_000, coursePromoterPayer: "platform", finalPayoutAmountCents: 87_000 });
    await expect(payouts(t)).resolves.toEqual([expect.objectContaining({
      monthKey: JULY, recipientRole: "promoter", payer: "platform", status: "pending", commissionAmountCents: 10_000, adjustmentAmountCents: 0, finalAmountCents: 10_000, grossSalesAmountCents: 100_000,
    })]);
    await expect(payouts(t, t.teacher.id)).resolves.toEqual([expect.objectContaining({ recipientRole: "content_owner", payer: "settlement", finalAmountCents: 90_000 })]);
    // What the platform still has to pay to anyone, plus the fee, is what it collected.
    const owed = await db.coursePayout.aggregate({ where: { vendorId: t.vendor.id, payer: "platform" }, _sum: { finalAmountCents: true } });
    expect(july.finalPayoutAmountCents + (owed._sum.finalAmountCents ?? 0) + july.paymentGatewayFeeCents).toBe(100_000);
    await expectPlatformKeepsNothing(t);
    // The audit script does not take the withheld share for a missing payout.
    const report = await readMissedSettlementPayments(db);
    expect([...report.items, ...report.unpaidPlatformMonths, ...report.feeDifferences].filter((row) => row.vendorId === t.vendor.id)).toEqual([]);
  });

  it("takes nothing for a sale without a student, and keeps teaching and promoting apart for one member", async () => {
    const t = await createCourseTenant(db, {});
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z", null);
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ coursePromoterShareCents: 0, finalPayoutAmountCents: 97_000 });
    await expect(payouts(t)).resolves.toEqual([]);

    const both = await createCourseTenant(db, {});
    await sale(both, 100_000, "2026-07-10T00:00:00.000Z");
    // The student also teaches a course that the teacher promotes.
    await sale({ ...both, teacher: both.student, student: both.teacher }, 200_000, "2026-07-11T00:00:00.000Z", both.teacher.id);
    await expect(lockMonth(both, JULY)).resolves.toMatchObject({ coursePromoterShareCents: 30_000, finalPayoutAmountCents: 261_000 });
    expect((await payouts(both)).map(({ payer, finalAmountCents }) => [payer, finalAmountCents])).toEqual([["platform", 10_000], ["settlement", 180_000]]);
  });

  it("refuses a draft whose course shares or payer changed since", async () => {
    const t = await createCourseTenant(db, {});
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    const july = await draft(t, JULY);
    await db.settlement.update({ where: { id: july.id }, data: { coursePromoterShareCents: 9_999 } });
    await expect(lock(july.id)).resolves.toBe(`${LOCKED}?error=stale_settlement`);
    await expect(db.settlement.findUniqueOrThrow({ where: { id: july.id } })).resolves.toMatchObject({ lockedAt: null });
    await expect(payouts(t)).resolves.toEqual([]);
    await draft(t, JULY);
    await db.settlement.update({ where: { id: july.id }, data: { coursePromoterPayer: "merchant" } });
    await expect(lock(july.id)).resolves.toBe(`${LOCKED}?error=stale_settlement`);
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ coursePromoterShareCents: 10_000 });
  });

  it("settles a sale booked after the lock in the next open month", async () => {
    const t = await createCourseTenant(db, {});
    const july = await lockMonth(t, JULY);
    await sale(t, 100_000, "2026-07-31T15:00:00.000Z");
    setNow("2026-09-05T04:00:00.000Z");
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ coursePromoterShareCents: 10_000, finalPayoutAmountCents: 87_000 });
    expect((await payouts(t)).map((row) => row.monthKey)).toEqual([AUGUST]);
    await expect(db.settlement.findUniqueOrThrow({ where: { id: july.id } })).resolves.toMatchObject({ coursePromoterShareCents: BigInt(0) });
  });
});

describe("refunds and chargebacks after the lock (A22-06)", { timeout: 60_000 }, () => {
  it("gives the student's part of a refund back to the merchant in the month that deducts the refund", async () => {
    const t = await createCourseTenant(db, {});
    const first = await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
    const july = await lockMonth(t, JULY);
    const julyRows = await db.coursePayout.findMany({ where: { vendorId: t.vendor.id, monthKey: JULY }, orderBy: { id: "asc" } });
    const partial = refundEvent(t, first, "partially_refunded", 200_000);
    await processPaymentWebhook(partial);
    await processPaymentWebhook(partial);
    await sale(t, 100_000, "2026-08-10T00:00:00.000Z");

    setNow("2026-09-05T04:00:00.000Z");
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: -100_000, coursePromoterShareCents: -10_000, finalPayoutAmountCents: 0, carriedOutCents: -93_000 });
    // Nothing of the locked month changed.
    await expect(db.coursePayout.findMany({ where: { vendorId: t.vendor.id, monthKey: JULY }, orderBy: { id: "asc" } })).resolves.toEqual(julyRows);
    expect(ledgerRowToNumbers(await db.settlement.findUniqueOrThrow({ where: { id: july.id } }))).toEqual(july);
    expect((await payouts(t)).map(({ monthKey, finalAmountCents }) => [monthKey, finalAmountCents])).toEqual([[JULY, 100_000], [AUGUST, -10_000]]);
    // 90,000 is left to pay, and one transfer pays both months.
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 90_000, openDeductionCents: 0, state: "payable" });
    await expect(record(t, "paid", "WIRE-1")).resolves.toBe(PAGE);
    await expectPlatformKeepsNothing(t);
  });

  it("follows the refund's own month also while the sale's month is still open", async () => {
    const t = await createCourseTenant(db, {});
    const payment = await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await refund(t, payment, "refunded", 100_000);
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ coursePromoterShareCents: 10_000, finalPayoutAmountCents: 87_000 });
    setNow("2026-09-05T04:00:00.000Z");
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: -100_000, coursePromoterShareCents: -10_000, carriedOutCents: -90_000 });
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 0, state: "accumulating" });
    await expectPlatformKeepsNothing(t);
  });

  it("never asks a paid student for money back: the balance goes negative and later months fill it", async () => {
    const t = await createCourseTenant(db, {});
    const payment = await sale(t, 600_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await expect(record(t, "paid", "WIRE-JULY")).resolves.toBe(PAGE);
    await refund(t, payment, "refunded", 600_000);
    setNow("2026-09-05T04:00:00.000Z");
    await sale(t, 500_000, "2026-09-02T00:00:00.000Z");
    await lockMonth(t, AUGUST);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: -60_000, state: "accumulating" });
    await expect(record(t, "paid", "WIRE-AUGUST")).resolves.toBe(`${PAGE}?error=below_minimum`);
    await expect(record(t, "void", "負數不能作廢")).resolves.toBe(`${PAGE}?error=nothing_to_void`);

    await sale(t, 700_000, "2026-09-03T00:00:00.000Z");
    setNow("2026-10-05T04:00:00.000Z");
    await lockMonth(t, SEPTEMBER);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 60_000, state: "payable" });
    await expect(record(t, "paid", "WIRE-SEPTEMBER")).resolves.toBe(PAGE);
    expect((await payouts(t)).map(({ finalAmountCents, outcomeReference }) => [finalAmountCents, outcomeReference])).toEqual([
      [60_000, "WIRE-JULY"], [-60_000, "WIRE-SEPTEMBER"], [120_000, "WIRE-SEPTEMBER"],
    ]);
    await expectPlatformKeepsNothing(t);
  });

  it("does not transfer money that a refund since the lock already took below the minimum", async () => {
    const t = await createCourseTenant(db, {});
    const payment = await sale(t, 600_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await refund(t, payment, "partially_refunded", 200_000);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 60_000, openDeductionCents: -20_000, state: "accumulating" });
    await expect(record(t, "paid", "WIRE")).resolves.toBe(`${PAGE}?error=below_minimum`);
  });

  it("holds the payment while a chargeback is open, then follows its outcome", async () => {
    const t = await createCourseTenant(db, {});
    const lost = await sale(t, 600_000, "2026-07-10T00:00:00.000Z");
    const kept = await sale(t, 600_000, "2026-07-11T00:00:00.000Z");
    await lockMonth(t, JULY);
    await dispute(t, lost, "dispute_opened");
    await dispute(t, kept, "dispute_opened");
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 120_000, state: "dispute_open" });
    await expect(record(t, "paid", "WIRE")).resolves.toBe(`${PAGE}?error=dispute_open`);
    await dispute(t, kept, "dispute_released");
    await expect(record(t, "paid", "WIRE")).resolves.toBe(`${PAGE}?error=dispute_open`);
    await dispute(t, lost, "dispute_lost");
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 120_000, openDeductionCents: -60_000, state: "payable" });
    await expect(record(t, "paid", "WIRE")).resolves.toBe(PAGE);

    setNow("2026-09-05T04:00:00.000Z");
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ coursePromoterShareCents: -60_000, finalPayoutAmountCents: 60_000 });
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: -60_000 });
    await expectPlatformKeepsNothing(t);
  });
});

describe("a merchant that collects by itself (A22-06)", { timeout: 60_000 }, () => {
  it("is not charged for its students, and the platform never pays them", async () => {
    const t = await createCourseTenant(db, { paymentMode: "byo" });
    await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ coursePromoterShareCents: 0, coursePromoterPayer: "merchant", finalPayoutAmountCents: 0 });
    const [row] = await payouts(t);
    expect(row).toMatchObject({ payer: "merchant", finalAmountCents: 100_000, status: "pending" });
    await expect(balanceOf(t)).resolves.toBeUndefined();
    await expect(record(t, "paid", "WIRE", { payoutIds: [row!.id] })).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(db.coursePayout.update({ where: { id: row!.id }, data: { status: "paid" } })).rejects.toThrow(/CoursePayout_outcome_payer_check/u);
    await expect(earningsOf(t)).resolves.toMatchObject({ paidByMerchantCents: 100_000, payableCents: 0, paidCents: 0 });
  });

  it("gives back what an earlier month withheld, also after the merchant started collecting itself", async () => {
    const t = await createCourseTenant(db, {});
    const payment = await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
    await sale(t, 1_000_000, "2026-08-02T00:00:00.000Z");
    await changePaymentMode(t, "byo", "2026-08-01T00:00:00.000Z");
    await lockMonth(t, JULY);
    await refund(t, payment, "partially_refunded", 200_000);
    await expect(record(t, "void", "資料不符")).resolves.toBe(PAGE);
    setNow("2026-09-05T04:00:00.000Z");
    // 20,000 with the refund and 80,000 with the void; the month's own share stays with the merchant.
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ coursePromoterPayer: "merchant", coursePromoterShareCents: -100_000, payoutableAmountCents: 100_000, finalPayoutAmountCents: 100_000 });
    expect((await payouts(t)).map(({ monthKey, payer, status, finalAmountCents }) => [monthKey, payer, status, finalAmountCents])).toEqual([
      [JULY, "platform", "void", 100_000], [AUGUST, "merchant", "pending", 100_000], [AUGUST, "platform", "pending", 0],
    ]);
    await expectPlatformKeepsNothing(t);
  });

  it("does not give back a share that was never withheld", async () => {
    const t = await createCourseTenant(db, { paymentMode: "byo" });
    const payment = await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await changePaymentMode(t, "platform", "2026-08-01T00:00:00.000Z");
    await refund(t, payment, "partially_refunded", 200_000);
    await sale(t, 1_000_000, "2026-08-02T00:00:00.000Z");
    setNow("2026-09-05T04:00:00.000Z");
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ coursePromoterPayer: "platform", coursePromoterShareCents: 100_000, finalPayoutAmountCents: 670_000 });
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 100_000 });
    await expect(earningsOf(t)).resolves.toMatchObject({ paidByMerchantCents: 80_000 });
    await expectPlatformKeepsNothing(t);
  });
});

describe("recording a transfer to a student (A22-06)", { timeout: 60_000 }, () => {
  it("adds months up to NT$500 and marks all of them with one transfer, once", async () => {
    // Review NIT-5: the audit row names the browser, as for the other finance outcomes.
    vi.mocked(headers).mockResolvedValue(new Headers({ "user-agent": "synthetic-finance-browser" }) as never);
    const t = await createCourseTenant(db, {});
    await sale(t, 499_990, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 49_999, state: "accumulating" });
    await expect(record(t, "paid", "WIRE")).resolves.toBe(`${PAGE}?error=below_minimum`);
    const julyOnly = (await payouts(t)).map((row) => row.id);

    await sale(t, 10, "2026-08-10T00:00:00.000Z");
    setNow("2026-09-05T04:00:00.000Z");
    await lockMonth(t, AUGUST);
    const ids = (await balanceOf(t))!.payouts.map((row) => row.id);
    expect(ids).toHaveLength(2);
    // The page was opened before August was locked: the amount transferred was another one.
    await expect(record(t, "paid", "WIRE", { payoutIds: julyOnly })).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(record(t, "paid", "WIRE", { payoutIds: ids })).resolves.toBe(PAGE);
    expect(await payouts(t)).toEqual([expect.objectContaining({ status: "paid", outcomeReference: "WIRE" }), expect.objectContaining({ status: "paid", outcomeReference: "WIRE" })]);

    await expect(record(t, "paid", "WIRE", { payoutIds: ids })).resolves.toBe(PAGE);
    await expect(record(t, "paid", "OTHER-WIRE", { payoutIds: ids })).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(record(t, "void", "改成不付", { payoutIds: ids })).resolves.toBe(`${PAGE}?error=conflict`);
    const audit = await db.auditLog.findMany({ where: { vendorId: t.vendor.id, action: { startsWith: "mark_course_payout" } } });
    expect(audit).toEqual([expect.objectContaining({
      action: "mark_course_payout_paid", actorId: "a2206-finance", targetType: "TeamMembership", targetId: t.student.id, userAgent: "synthetic-finance-browser",
    })]);
    expect(audit[0]!.after).toMatchObject({ outcomeReference: "WIRE", totalCents: 50_000 });
  });

  it("refuses rows of another student, another merchant or the teacher, and a row that no longer matches the ledger", async () => {
    const t = await createCourseTenant(db, {}), other = await createCourseTenant(db, {});
    for (const tenant of [t, other]) {
      await sale(tenant, 1_000_000, "2026-07-10T00:00:00.000Z");
      await lockMonth(tenant, JULY);
    }
    const [mine] = await payouts(t), [foreign] = await payouts(other), [teacher] = await payouts(t, t.teacher.id);
    for (const payoutIds of [[foreign!.id], [mine!.id, foreign!.id], [teacher!.id]]) {
      await expect(record(t, "paid", "WIRE", { payoutIds })).resolves.toBe(`${PAGE}?error=conflict`);
    }
    await expect(record(t, "paid", "WIRE", { membershipId: other.student.id, payoutIds: [mine!.id] })).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(record(t, "paid", "WIRE", { membershipId: t.teacher.id, payoutIds: [teacher!.id] })).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(record(t, "paid", "WIRE", { payoutIds: [] })).resolves.toBe(`${PAGE}?error=invalid_outcome`);
    await expect(record(t, "paid", " ")).resolves.toBe(`${PAGE}?error=invalid_outcome`);

    await db.coursePayout.update({ where: { id: mine!.id }, data: { commissionAmountCents: 100_001, finalAmountCents: 100_001 } });
    await expect(record(t, "paid", "WIRE")).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(db.coursePayout.count({ where: { vendorId: { in: [t.vendor.id, other.vendor.id] }, status: { not: "pending" } } })).resolves.toBe(0);
  });
});

describe("voiding what a student would get (A22-06)", { timeout: 60_000 }, () => {
  it("returns the withheld money to the merchant with the next month, and only once", async () => {
    const t = await createCourseTenant(db, {});
    await sale(t, 300_000, "2026-07-10T00:00:00.000Z");
    await sale(t, 400_000, "2026-07-11T00:00:00.000Z");
    await lockMonth(t, JULY);
    const ids = (await payouts(t)).map((row) => row.id);
    await expect(record(t, "void", "重複帳號")).resolves.toBe(PAGE);
    await expect(record(t, "void", "重複帳號", { payoutIds: ids })).resolves.toBe(PAGE);
    await expect(record(t, "paid", "WIRE", { payoutIds: ids })).resolves.toBe(`${PAGE}?error=conflict`);
    await expect(balanceOf(t)).resolves.toBeUndefined();
    await expect(earningsOf(t)).resolves.toMatchObject({ pendingConfirmationCents: 0, lifetimeCents: 0 });
    await expectPlatformKeepsNothing(t);

    // Nothing was sold in August and the merchant has no plan any more: the month still has to be settled.
    await db.vendorSubscription.updateMany({ where: { vendorId: t.vendor.id }, data: { status: "ended", endedAt: new Date("2026-08-02T00:00:00.000Z") } });
    setNow("2026-09-05T04:00:00.000Z");
    await expect(vendorIdsWithSettlementMoney(db, AUGUST, [t.vendor.id])).resolves.toEqual([t.vendor.id]);
    expect((await readMonthsWithoutSettlement(db, new Date())).rows.filter((row) => row.vendorId === t.vendor.id)).toEqual([
      expect.objectContaining({ monthKey: AUGUST, paymentCount: 0, refundCount: 0, courseShareReturnedCents: 70_000 }),
    ]);
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: 0, coursePromoterShareCents: -70_000, finalPayoutAmountCents: 70_000 });
    // 300,000 + 400,000 less 3%: the merchant got everything, over the two months.
    const total = await db.settlement.aggregate({ where: { vendorId: t.vendor.id }, _sum: { finalPayoutAmountCents: true } });
    expect(Number(total._sum.finalPayoutAmountCents)).toBe(679_000);
    await expectPlatformKeepsNothing(t);
  });

  it("leaves the student's later earnings whole and still accepts any refund of the voided sale", async () => {
    const t = await createCourseTenant(db, {});
    const voided = await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    // One refund before the void and one after it.
    await refund(t, voided, "partially_refunded", 100_000);
    await expect(record(t, "void", "資料不符")).resolves.toBe(PAGE);
    await refund(t, voided, "partially_refunded", 890_000);
    await sale(t, 600_000, "2026-08-20T00:00:00.000Z");
    await expect(earningsOf(t)).resolves.toMatchObject({ pendingConfirmationCents: 60_000 });
    setNow("2026-09-05T04:00:00.000Z");
    // The refunds (990,000) and the void (90,000) return exactly the 100,000 July took.
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ coursePromoterShareCents: 60_000 - 100_000 });
    expect((await payouts(t)).at(-1)).toMatchObject({ monthKey: AUGUST, commissionAmountCents: -40_000, adjustmentAmountCents: 100_000, finalAmountCents: 60_000 });
    await expect(record(t, "paid", "WIRE-AUGUST")).resolves.toBe(PAGE);
    await expectPlatformKeepsNothing(t);
  });

  it("voids only what is left after the refunds of months already paid", async () => {
    const t = await createCourseTenant(db, {});
    const paid = await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await expect(record(t, "paid", "WIRE")).resolves.toBe(PAGE);
    await refund(t, paid, "partially_refunded", 300_000);
    await sale(t, 800_000, "2026-08-10T00:00:00.000Z");
    setNow("2026-09-05T04:00:00.000Z");
    await lockMonth(t, AUGUST);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 50_000 });
    await expect(record(t, "void", "資料不符")).resolves.toBe(PAGE);
    setNow("2026-10-05T04:00:00.000Z");
    await expect(lockMonth(t, SEPTEMBER)).resolves.toMatchObject({ coursePromoterShareCents: -50_000, finalPayoutAmountCents: 50_000 });
    // The platform took 100,000 + 50,000 - 50,000 and transferred 100,000.
    await expectPlatformKeepsNothing(t);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 0 });
  });
});

describe("overlapping writes (A22-06)", { timeout: 120_000 }, () => {
  it("a refund during the lock is in exactly one month", async () => {
    for (let round = 0; round < 6; round += 1) {
      const t = await createCourseTenant(db, {});
      const payment = await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
      const july = await draft(t, JULY);
      const event = refundEvent(t, payment, "partially_refunded", 200_000);
      const [locked, refunded] = await Promise.allSettled([lock(july.id), processPaymentWebhook(event)]);
      if (refunded.status === "rejected") await processPaymentWebhook(event);
      expect(locked.status).toBe("fulfilled");
      if ((locked as PromiseFulfilledResult<string>).value !== LOCKED) await lockMonth(t, JULY);
      setNow("2026-09-05T04:00:00.000Z");
      await lockMonth(t, AUGUST);
      setNow("2026-08-05T04:00:00.000Z");
      expect((await payouts(t)).map((row) => row.finalAmountCents)).toEqual([100_000, -20_000]);
      await expectPlatformKeepsNothing(t);
    }
  });

  it("two people recording different transfers: one wins; the same transfer twice is one", async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await createCourseTenant(db, {});
      await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
      await lockMonth(t, JULY);
      const payoutIds = (await payouts(t)).map((row) => row.id);
      const same = round % 2 === 0;
      const results = await Promise.all([record(t, "paid", "WIRE-A", { payoutIds }), record(t, "paid", same ? "WIRE-A" : "WIRE-B", { payoutIds })]);
      expect(results.sort()).toEqual(same ? [PAGE, PAGE] : [PAGE, `${PAGE}?error=conflict`]);
      await expect(db.auditLog.count({ where: { vendorId: t.vendor.id, action: "mark_course_payout_paid" } })).resolves.toBe(1);
    }
  });

  it("paying and voiding at the same time: the student or the merchant gets the money, never both", async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await createCourseTenant(db, {});
      await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
      await lockMonth(t, JULY);
      const payoutIds = (await payouts(t)).map((row) => row.id);
      const results = await Promise.all([record(t, "paid", "WIRE", { payoutIds }), record(t, "void", "資料不符", { payoutIds })]);
      expect(results.sort()).toEqual([PAGE, `${PAGE}?error=conflict`]);
      await expectPlatformKeepsNothing(t);
    }
  });

  it("a void during the lock of its return month is given back in that month or the next", async () => {
    for (let round = 0; round < 4; round += 1) {
      const t = await createCourseTenant(db, {});
      await sale(t, 1_000_000, "2026-07-10T00:00:00.000Z");
      await lockMonth(t, JULY);
      setNow("2026-09-05T04:00:00.000Z");
      // September is the return month of a void made in September; keep August open and lock both.
      await lockMonth(t, AUGUST);
      setNow("2026-10-01T00:00:00.000Z");
      const september = await draft(t, SEPTEMBER);
      setNow("2026-09-30T23:59:59.000Z");
      const voiding = record(t, "void", "資料不符");
      setNow("2026-10-01T00:00:00.000Z");
      const [locked, voided] = await Promise.all([lock(september.id), voiding]);
      if (voided !== PAGE) await expect(record(t, "void", "資料不符")).resolves.toBe(PAGE);
      if (locked !== LOCKED) await lockMonth(t, SEPTEMBER);
      setNow("2026-11-05T04:00:00.000Z");
      await lockMonth(t, OCTOBER);
      const total = await db.settlement.aggregate({ where: { vendorId: t.vendor.id }, _sum: { finalPayoutAmountCents: true } });
      expect(Number(total._sum.finalPayoutAmountCents)).toBe(970_000);
      await expectPlatformKeepsNothing(t);
      setNow("2026-08-05T04:00:00.000Z");
    }
  });
});

describe("review findings (A22-06 review)", { timeout: 60_000 }, () => {
  it("MINOR-2: a refund of a share the merchant paid is not listed as money to give back", async () => {
    const t = await createCourseTenant(db, { paymentMode: "byo" });
    const payment = await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await refund(t, payment, "partially_refunded", 50_000);
    setNow("2026-09-05T04:00:00.000Z");
    expect((await readMonthsWithoutSettlement(db, new Date())).rows.filter((row) => row.vendorId === t.vendor.id)).toEqual([
      expect.objectContaining({ monthKey: AUGUST, refundCount: 1, courseShareReturnedCents: 0 }),
    ]);
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({ coursePromoterShareCents: 0, coursePromoterPayer: "merchant" });

    // Without a refund record, a merchant-paid reversal alone is no money of the platform's to settle.
    const allocation = await db.courseCommissionAllocation.findFirstOrThrow({ where: { vendorId: t.vendor.id, recipientRole: "promoter" } });
    await db.courseCommissionLedgerEntry.create({
      data: {
        vendorId: t.vendor.id, courseCommissionAllocationId: allocation.id, entryType: "reversal", deduplicationKey: randomUUID(), providerName: "synthetic",
        eventIdentity: randomUUID(), amountCents: -1_000, occurredAt: new Date(), settlementMonthKey: SEPTEMBER,
      },
    });
    await expect(vendorIdsWithSettlementMoney(db, SEPTEMBER, [t.vendor.id])).resolves.toEqual([]);
  });

  it("MINOR-3: an open chargeback on a merchant-paid sale does not hold the platform's transfer", async () => {
    const t = await createCourseTenant(db, {});
    const july = await sale(t, 600_000, "2026-07-10T00:00:00.000Z");
    await changePaymentMode(t, "byo", "2026-08-01T00:00:00.000Z");
    await lockMonth(t, JULY);
    await refund(t, july, "partially_refunded", 100_000);
    const august = await sale(t, 100_000, "2026-08-12T00:00:00.000Z");
    await dispute(t, august, "dispute_opened");
    setNow("2026-09-05T04:00:00.000Z");
    await lockMonth(t, AUGUST);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 50_000, state: "payable" });
    await expect(record(t, "paid", "WIRE")).resolves.toBe(PAGE);
    // The chargeback still holds the sale's own share, which the merchant pays.
    await expect(earningsOf(t)).resolves.toMatchObject({ paidCents: 50_000, paidByMerchantCents: 10_000 });
  });

  it("NIT-3: refuses to void a sale whose whole price is the student's, so a later refund still finds the money", async () => {
    const t = await createCourseTenant(db, { promoterShareBps: 9_999 });
    const payment = await sale(t, 100, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    await expect(payouts(t, t.teacher.id)).resolves.toEqual([]);
    await expect(record(t, "void", "資料不符")).resolves.toBe(`${PAGE}?error=sole_share`);
    await expect(db.coursePayout.count({ where: { vendorId: t.vendor.id, status: "void" } })).resolves.toBe(0);
    await refund(t, payment, "partially_refunded", 40);
    await expect(balanceOf(t)).resolves.toMatchObject({ unpaidCents: 100, openDeductionCents: -40 });
  });
});


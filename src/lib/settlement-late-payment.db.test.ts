import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A20-11 on real PostgreSQL: a buyer payment that is booked after its month's
// settlement was locked used to be in no settlement, ever, so the merchant was
// never paid the money the platform collected. Payments and refunds go through
// the real webhook path, months through the real generation and lock action;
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
  requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "a2011-finance", role: "finance_admin" }, user: { id: "a2011-finance" }, session: {} })),
}));

import { lockSettlementAction } from "@/app/actions";
import { recordCoursePayoutOutcomeAction } from "@/app/actions/course-payout-actions";
import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { getDb } from "@/lib/db";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";

const db = getDb();
const JULY = "2026-07", AUGUST = "2026-08", SEPTEMBER = "2026-09";
const LOCKED = "/admin/billing/settlements";
const STALE = `${LOCKED}?error=stale_settlement`;

/** Only `Date` is synthetic: timers, and so the database driver, stay real. */
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-late-payment-settlement-test-secret-0123456789");
  setNow("2026-08-05T04:00:00.000Z");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  // Append-only ledgers block deleting the vendors; they stay in the disposable database.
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

async function tenant(label: string, paymentMode = "platform") {
  const key = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `A2011 ${key}`, code: `a2011-${key}`, monthlyPriceCents: 0, transactionFeeRateBps: 0, isActive: false } });
  return db.vendor.create({
    data: {
      name: `A2011 ${label}`, slug: `a2011-${key}`, email: `a2011-${key}@example.test`,
      subscriptions: { create: { planId: plan.id, paymentMode, status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } },
    },
  });
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

type Checkout = { grossAmountCents: number; purpose?: "buyer_order" | "platform_subscription" | "invoice_payment" | "unclassified"; metadata?: object };

/** The pending row the checkout route writes; it never carries a payment time yet. */
function checkout(t: Tenant, { grossAmountCents, purpose = "buyer_order", metadata }: Checkout) {
  return db.paymentTransaction.create({
    data: {
      vendorId: t.id, purpose, providerName: "demo", orderNumber: `A2011-${randomUUID()}`, paymentMode: "platform",
      grossAmountCents, netAmountCents: grossAmountCents, currency: "TWD", status: "pending", ...(metadata ? { metadata } : {}),
    },
  });
}
type Payment = Awaited<ReturnType<typeof checkout>>;

function event(t: Tenant, payment: Payment, input: Record<string, unknown>) {
  return PaymentWebhookPayload.parse({ provider: "demo", eventId: `a2011-${randomUUID()}`, vendorId: t.id, orderNumber: payment.orderNumber, currency: "TWD", ...input });
}

const paidEvent = (t: Tenant, payment: Payment, occurredAt: string, fees: Record<string, unknown> = {}) =>
  event(t, payment, { eventType: "paid", grossAmountCents: payment.grossAmountCents, occurredAt, ...fees });

/** A payment through the real callback; the provider reports 3% and the platform fee 1%. */
async function sale(t: Tenant, grossAmountCents: number, occurredAt: string, options: Omit<Checkout, "grossAmountCents"> = {}) {
  const payment = await checkout(t, { grossAmountCents, ...options });
  const paid = paidEvent(t, payment, occurredAt, { gatewayFeeCents: grossAmountCents * 0.03, platformFeeCents: grossAmountCents * 0.01 });
  await processPaymentWebhook(paid);
  return { payment, paid };
}

function refund(t: Tenant, payment: Payment, eventType: "refunded" | "partially_refunded", refundAmountCents: number) {
  return processPaymentWebhook(event(t, payment, {
    eventType, refundAmountCents, gatewayFeeRefundCents: refundAmountCents * 0.03, platformFeeRefundCents: refundAmountCents * 0.01,
  }));
}

const NET_RATE = 0.96;

async function draft(t: Tenant, monthKey: string) {
  return (await generateSettlementForVendor(t.id, monthKey)).settlement;
}

function lock(id: string) {
  const form = new FormData();
  form.set("id", id);
  return redirectOf(() => lockSettlementAction(form));
}

async function lockMonth(t: Tenant, monthKey: string) {
  await expect(lock((await draft(t, monthKey)).id)).resolves.toBe(LOCKED);
  return db.settlement.findUniqueOrThrow({ where: { vendorId_monthKey: { vendorId: t.id, monthKey } } });
}

const transaction = (payment: Payment) => db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } });

/** What every locked month of the merchant pays out. */
async function lockedPayoutCents(t: Tenant) {
  const total = await db.settlement.aggregate({ where: { vendorId: t.id, lockedAt: { not: null } }, _sum: { finalPayoutAmountCents: true } });
  return Number(total._sum.finalPayoutAmountCents ?? 0);
}

describe("a payment booked after its month was locked (A20-11)", { timeout: 60_000 }, () => {
  it("is settled once, with its own fees, in the next open month; the locked month never changes", async () => {
    const t = await tenant("late"), other = await tenant("other");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await sale(other, 50_000, "2026-07-10T00:00:00.000Z");
    const july = await lockMonth(t, JULY);
    expect(july).toMatchObject({ grossRevenueCents: BigInt(100_000), finalPayoutAmountCents: BigInt(96_000) });

    const late = await sale(t, 200_000, "2026-07-31T15:00:00.000Z");
    // The other merchant's July is still open, so nothing of this merchant's lock matters to it.
    const otherLate = await sale(other, 30_000, "2026-07-31T15:00:00.000Z");
    // A redelivery books nothing again.
    await processPaymentWebhook(late.paid);
    await processPaymentWebhook({ ...late.paid, eventId: `again-${randomUUID()}` });
    await sale(t, 10_000, "2026-08-04T00:00:00.000Z");

    // The payment keeps the time it was made.
    await expect(transaction(late.payment)).resolves.toMatchObject({ status: "paid", occurredAt: new Date("2026-07-31T15:00:00.000Z"), settlementMonthKey: AUGUST });
    await expect(transaction(otherLate.payment)).resolves.toMatchObject({ settlementMonthKey: null });

    setNow("2026-09-05T04:00:00.000Z");
    const august = await lockMonth(t, AUGUST);
    expect(august).toMatchObject({
      grossRevenueCents: BigInt(210_000), paymentGatewayFeeCents: BigInt(6_300), transactionServiceFeeCents: BigInt(2_100),
      payoutableAmountCents: BigInt(201_600), finalPayoutAmountCents: BigInt(201_600),
    });
    // The invoice of the month reads the same calculation.
    await expect(db.invoice.findFirstOrThrow({ where: { vendorId: t.id, monthKey: AUGUST } })).resolves.toMatchObject({ transactionServiceFeeCents: 2_100 });
    await expect(draft(t, SEPTEMBER)).resolves.toMatchObject({ grossRevenueCents: BigInt(0), finalPayoutAmountCents: BigInt(0) });
    await expect(db.settlement.findUniqueOrThrow({ where: { id: july.id } })).resolves.toEqual(july);
    expect(await lockedPayoutCents(t)).toBe(310_000 * NET_RATE);
    await expect(lockMonth(other, JULY)).resolves.toMatchObject({ grossRevenueCents: BigInt(80_000), finalPayoutAmountCents: BigInt(76_800) });
    await expect(lockMonth(other, AUGUST)).resolves.toMatchObject({ grossRevenueCents: BigInt(0) });
  });

  it("never moves a payment that was settled on time, whatever is delivered again (review MINOR-1)", async () => {
    const t = await tenant("on-time");
    const { payment, paid } = await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ finalPayoutAmountCents: BigInt(96_000) });
    await processPaymentWebhook(paid);
    await processPaymentWebhook({ ...paid, eventId: `again-${randomUUID()}` });
    await expect(transaction(payment)).resolves.toMatchObject({ status: "paid", settlementMonthKey: null });
    await expect(draft(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: BigInt(0), finalPayoutAmountCents: BigInt(0) });
  });

  it("skips every locked month", async () => {
    const t = await tenant("two-locked");
    setNow("2026-09-05T04:00:00.000Z");
    await lockMonth(t, JULY);
    await lockMonth(t, AUGUST);
    const late = await sale(t, 20_000, "2026-07-31T15:00:00.000Z");
    await expect(transaction(late.payment)).resolves.toMatchObject({ settlementMonthKey: SEPTEMBER });
    await expect(draft(t, SEPTEMBER)).resolves.toMatchObject({ grossRevenueCents: BigInt(20_000), finalPayoutAmountCents: BigInt(19_200) });
  });

  it("only moves merchant revenue: platform payments and unclassified payments keep their rules", async () => {
    const t = await tenant("purpose");
    await lockMonth(t, JULY);
    const plan = await sale(t, 5_000, "2026-07-31T15:00:00.000Z", { purpose: "platform_subscription" });
    const invoice = await sale(t, 6_000, "2026-07-31T15:00:00.000Z", { purpose: "invoice_payment" });
    const unclassified = await sale(t, 7_000, "2026-07-31T15:00:00.000Z", { purpose: "unclassified" });
    for (const { payment } of [plan, invoice, unclassified]) await expect(transaction(payment)).resolves.toMatchObject({ status: "paid", settlementMonthKey: null });
    await expect(draft(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: BigInt(0) });
  });

  it("pays the merchant the right net after refunds in the joined month and in later months", async () => {
    const t = await tenant("refunds");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    const partial = await sale(t, 40_000, "2026-07-31T10:00:00.000Z");
    const full = await sale(t, 20_000, "2026-07-31T11:00:00.000Z");
    const later = await sale(t, 30_000, "2026-07-31T12:00:00.000Z");

    // In the joined month: one partial, one full refund.
    await refund(t, partial.payment, "partially_refunded", 10_000);
    await refund(t, full.payment, "refunded", 20_000);
    setNow("2026-09-05T04:00:00.000Z");
    await expect(lockMonth(t, AUGUST)).resolves.toMatchObject({
      grossRevenueCents: BigInt(60_000), refundAmountCents: BigInt(30_000), finalPayoutAmountCents: BigInt(57_600),
    });

    // After the joined month was locked and paid out: September is negative and carries into October.
    await refund(t, partial.payment, "refunded", 30_000);
    await refund(t, later.payment, "partially_refunded", 5_000);
    setNow("2026-10-05T04:00:00.000Z");
    await expect(lockMonth(t, SEPTEMBER)).resolves.toMatchObject({ grossRevenueCents: BigInt(-35_000), finalPayoutAmountCents: BigInt(0), carriedOutCents: BigInt(-33_600) });
    await sale(t, 50_000, "2026-10-02T00:00:00.000Z");
    setNow("2026-11-05T04:00:00.000Z");
    await lockMonth(t, "2026-10");
    // 100,000 + 40,000 + 20,000 + 30,000 + 50,000 sold; 65,000 refunded.
    expect(await lockedPayoutCents(t)).toBe(175_000 * NET_RATE);
  });
});

describe("locking a month (A20-11)", { timeout: 60_000 }, () => {
  it("refuses a draft whose payments changed since, then locks the regenerated one", async () => {
    const t = await tenant("stale");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    const first = await draft(t, JULY);
    const late = await sale(t, 200_000, "2026-07-31T15:00:00.000Z");
    await expect(transaction(late.payment)).resolves.toMatchObject({ settlementMonthKey: null });
    await expect(lock(first.id)).resolves.toBe(STALE);
    await expect(db.settlement.findUniqueOrThrow({ where: { id: first.id } })).resolves.toMatchObject({ lockedAt: null, status: "draft" });
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ grossRevenueCents: BigInt(300_000), finalPayoutAmountCents: BigInt(288_000) });
  });

  it("refuses a draft whose recorded fees changed since", async () => {
    const t = await tenant("stale-fee");
    const { payment } = await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    const first = await draft(t, JULY);
    // The provider reports the fee again, with another amount.
    await processPaymentWebhook(paidEvent(t, payment, "2026-07-10T00:00:00.000Z", { gatewayFeeCents: 2_500, platformFeeCents: 1_000 }));
    await expect(lock(first.id)).resolves.toBe(STALE);
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ paymentGatewayFeeCents: BigInt(2_500), finalPayoutAmountCents: BigInt(96_500) });
  });

  it("locks a month the merchant collects itself, and checks its payments as well", async () => {
    const t = await tenant("byo", "byo");
    await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
    const first = await draft(t, JULY);
    expect(first).toMatchObject({ grossRevenueCents: BigInt(100_000), finalPayoutAmountCents: BigInt(0) });
    await sale(t, 1_000, "2026-07-11T00:00:00.000Z");
    await expect(lock(first.id)).resolves.toBe(STALE);
    await expect(lockMonth(t, JULY)).resolves.toMatchObject({ grossRevenueCents: BigInt(101_000), finalPayoutAmountCents: BigInt(0) });
  });

  it("refuses a month that has not ended in UTC", async () => {
    const t = await tenant("month-end");
    const july = await draft(t, JULY);
    setNow("2026-07-31T23:59:59.999Z");
    await expect(lock(july.id)).resolves.toBe(`${LOCKED}?error=month_not_ended`);
    await expect(db.settlement.findUniqueOrThrow({ where: { id: july.id } })).resolves.toMatchObject({ lockedAt: null });
    setNow("2026-08-01T00:00:00.000Z");
    await expect(lock(july.id)).resolves.toBe(LOCKED);
  });
});

describe("a payment booked while its month is being locked (A20-11)", { timeout: 120_000 }, () => {
  it("is in exactly one month, whichever commits first", async () => {
    for (let round = 0; round < 8; round += 1) {
      const t = await tenant(`race-${round}`);
      await sale(t, 100_000, "2026-07-10T00:00:00.000Z");
      const july = await draft(t, JULY);
      const payment = await checkout(t, { grossAmountCents: 200_000 });
      const paid = paidEvent(t, payment, "2026-07-31T15:00:00.000Z", { gatewayFeeCents: 6_000, platformFeeCents: 2_000 });
      const [locked, booked] = await Promise.allSettled([lock(july.id), processPaymentWebhook(paid)]);
      // A stored event is delivered again, and finance regenerates and locks again, as in production.
      if (booked.status === "rejected") await processPaymentWebhook(paid);
      expect(locked.status).toBe("fulfilled");
      const result = (locked as PromiseFulfilledResult<string>).value;
      expect([LOCKED, STALE, `${LOCKED}?error=conflict`]).toContain(result);
      if (result !== LOCKED) await lockMonth(t, JULY);

      const row = await transaction(payment);
      const settled = await db.settlement.findUniqueOrThrow({ where: { id: july.id } });
      expect(settled.grossRevenueCents).toBe(BigInt(row.settlementMonthKey === null ? 300_000 : 100_000));
      await expect(draft(t, AUGUST)).resolves.toMatchObject({ grossRevenueCents: BigInt(row.settlementMonthKey === null ? 0 : 200_000) });
    }
  });

  it.each(["lock first", "payment first"] as const)("forced overlap, %s: one of the two transactions is aborted", async (order) => {
    const t = await tenant(`overlap-${order}`);
    const july = await draft(t, JULY);
    const payment = await checkout(t, { grossAmountCents: 200_000 });
    const { assertSettlementLockable, latePaymentSettlementMonthKey } = await import("@/lib/settlement-period");
    const reads = { lock: Promise.withResolvers<void>(), payment: Promise.withResolvers<void>() };
    const bothRead = Promise.all([reads.lock.promise, reads.payment.promise]);
    const lockDone = Promise.withResolvers<void>(), paymentDone = Promise.withResolvers<void>();
    const serializable = { isolationLevel: "Serializable" as const, timeout: 20_000 };
    const locking = db.$transaction(async (tx) => {
      await assertSettlementLockable(tx, july);
      reads.lock.resolve();
      await bothRead;
      if (order === "payment first") await paymentDone.promise;
      await tx.settlement.update({ where: { id: july.id }, data: { lockedAt: new Date(), status: "locked" } });
    }, serializable).finally(lockDone.resolve);
    const paying = db.$transaction(async (tx) => {
      const settlementMonthKey = await latePaymentSettlementMonthKey(tx, t.id, new Date("2026-07-31T15:00:00.000Z"));
      reads.payment.resolve();
      await bothRead;
      if (order === "lock first") await lockDone.promise;
      await tx.paymentTransaction.update({ where: { id: payment.id }, data: { status: "paid", occurredAt: new Date("2026-07-31T15:00:00.000Z"), settlementMonthKey } });
    }, serializable).finally(paymentDone.resolve);
    const [lockResult, payResult] = await Promise.allSettled([locking, paying]);
    // Both read a state that the other was about to change, so both can never commit.
    expect([lockResult.status, payResult.status].sort()).toEqual(["fulfilled", "rejected"]);
    const failure = [lockResult, payResult].find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason).toMatchObject({ code: "P2034" });
  });
});

describe("course payouts of a late payment (A20-11)", { timeout: 60_000 }, () => {
  it("joins the recipient's next payout and leaves the locked month's payout payable", async () => {
    const t = await tenant("course");
    const key = randomUUID();
    const team = await db.salesTeam.create({ data: { vendorId: t.id, name: "合成團隊", slug: `a2011-${key}` } });
    const user = await db.user.create({ data: { name: "合成講師", email: `a2011-teacher-${key}@example.test`, passwordHash: "disposable-test-only" } });
    const member = await db.vendorMember.create({ data: { vendorId: t.id, userId: user.id, role: "member" } });
    const teacher = await db.teamMembership.create({ data: { vendorId: t.id, teamId: team.id, vendorMemberId: member.id } });
    const product = await db.product.create({
      data: {
        vendorId: t.id, name: "合成課程", slug: `a2011-course-${key}`, priceCents: 10_000, currency: "TWD", inventory: 50, isActive: true,
        commerceDomain: "course", fulfillmentType: "course", fulfillmentTypeConfirmed: true, courseContentOwnerMembershipId: teacher.id, coursePromoterShareBps: 2_000,
      },
    });
    const metadata = { productId: product.id, coursePolicySnapshot: { productId: product.id, contentOwnerMembershipId: teacher.id, promoterShareBps: 2_000, policyVersion: product.coursePolicyVersion } };
    const payoutOf = (monthKey: string) => db.coursePayout.findUnique({
      where: { vendorId_recipientMembershipId_monthKey: { vendorId: t.id, recipientMembershipId: teacher.id, monthKey } },
    });
    const pay = async (monthKey: string) => {
      const form = new FormData();
      form.set("id", (await payoutOf(monthKey))!.id);
      form.set("status", "paid");
      form.set("outcomeReference", `synthetic-${monthKey}`);
      return redirectOf(() => recordCoursePayoutOutcomeAction(form));
    };

    await sale(t, 10_000, "2026-07-10T00:00:00.000Z", { metadata });
    await lockMonth(t, JULY);
    await expect(payoutOf(JULY)).resolves.toMatchObject({ status: "pending", finalAmountCents: 10_000 });
    const late = await sale(t, 20_000, "2026-07-31T15:00:00.000Z", { metadata });
    await expect(pay(JULY)).resolves.toBe("/admin/billing/course-payouts");

    await refund(t, late.payment, "partially_refunded", 5_000);
    setNow("2026-09-05T04:00:00.000Z");
    await lockMonth(t, AUGUST);
    await expect(payoutOf(AUGUST)).resolves.toMatchObject({ status: "pending", finalAmountCents: 15_000, grossSalesAmountCents: 20_000 });
    // A refund after that lock still lowers the pending payout that holds the payment.
    await refund(t, late.payment, "partially_refunded", 5_000);
    await expect(payoutOf(AUGUST)).resolves.toMatchObject({ status: "pending", finalAmountCents: 10_000 });
    await expect(pay(AUGUST)).resolves.toBe("/admin/billing/course-payouts");
    await expect(payoutOf(JULY)).resolves.toMatchObject({ status: "paid", finalAmountCents: 10_000 });
  });
});

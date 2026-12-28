import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { commissionLedgerBalance } from "@/lib/affiliate-commission-accounting";
import { approveAffiliatePayeeProfile, submitAffiliatePayeeProfile } from "@/lib/affiliate-payee-profile";
import { createAffiliateRemunerationQuote, exportAffiliateRemunerationQuote, signAffiliateRemunerationQuote } from "@/lib/affiliate-remuneration-quotes";
import { createBankAccountKeyring } from "@/lib/bank-account";
import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { createCommerceOrderForCheckout } from "@/lib/commerce-orders";
import { getDb } from "@/lib/db";
import { readOverdueAffiliateCommissions } from "@/lib/overdue-affiliate-commissions";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { setMerchantAffiliatePayoutPolicy } from "@/lib/merchant-affiliate-payout-policy";
import { freezeMerchantAffiliateCheckout } from "@/lib/merchant-affiliate-policy-service";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";

// A20-04 on real PostgreSQL: a commission of a month that is already locked
// used to stay `pending` in that month, in no payout, forever. Payments go
// through the real webhook path and months through the real lock action; only
// the session, step-up, CSRF, navigation and cache boundaries are synthetic.
const runtime = vi.hoisted(() => ({
  merchant: null as unknown,
  admin: { member: { id: "a20-finance-admin", role: "finance_admin" }, user: { id: "a20-finance-admin" }, session: {} },
}));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
  notFound: (): never => {
    throw new Error("not_found");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: vi.fn(async () => runtime.admin) }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireVendorFinance: vi.fn(async () => runtime.merchant),
}));

import AffiliatePayoutDetailPage from "@/app/(app)/affiliates/commissions/[id]/page";
import { lockSettlementAction, recordAffiliatePayoutOutcomeAction } from "@/app/actions";

const db = getDb();
// A20-11: only months that already ended can be locked.
const JULY = "2026-07", AUGUST = "2026-08", SEPTEMBER = "2026-09";
const LOCKED = "/admin/billing/settlements";
/** What a lock that lost against a payment answers: both overlapped, or the payment is in the month but not in the draft (A20-11). */
const LOST_TO_PAYMENT = [`${LOCKED}?error=conflict`, `${LOCKED}?error=stale_settlement`];
const payeeKeyring = createBankAccountKeyring({ activeKeyId: "synthetic", keys: { synthetic: Buffer.alloc(32, 7).toString("base64url") } });

beforeEach(() => { vi.stubEnv("CSRF_SECRET", "synthetic-late-commission-db-test-secret-0123456789"); });
afterEach(() => {
  vi.unstubAllEnvs();
  runtime.merchant = null;
  // The append-only ledger blocks deleting the vendors; they stay in the disposable database.
});

async function outcome(run: () => Promise<unknown>) {
  try {
    await run();
    return "returned";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  }
}

async function tenant(label: string) {
  const suffix = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `A20 late ${suffix}`, code: `a20-late-${suffix}`, monthlyPriceCents: 0, transactionFeeRateBps: 0, isActive: false } });
  const vendor = await db.vendor.create({
    data: {
      name: `A20 late ${label}`, slug: `a20-late-${suffix}`, email: `a20-late-${suffix}@example.test`,
      subscriptions: { create: { planId: plan.id, paymentMode: "platform", status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } },
    },
  });
  const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: `A20 promoter ${label}`, code: `A20-${suffix}`.toUpperCase(), commissionRateBps: 1000 } });
  const product = await db.product.create({
    data: { vendorId: vendor.id, name: "Synthetic physical", slug: `a20-${suffix}`, priceCents: 5_000, currency: "TWD", inventory: 50, isActive: true, fulfillmentTypeConfirmed: true, commerceDomain: "merchant", fulfillmentType: "physical" },
  });
  const owner = await db.user.create({
    data: { email: `a20-owner-${suffix}@example.test`, name: "Synthetic owner", passwordHash: "synthetic-password-hash", memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } } },
    include: { memberships: true },
  });
  const merchant = { vendor, member: owner.memberships[0]!, user: { ...owner, mfaFactor: { secretEncrypted: "synthetic-not-decrypted" } }, session: { mfaVerifiedAt: new Date() } };
  return { vendor, affiliate, product, owner, merchant };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

type Source = "flat" | "plan";

/** A pending checkout through the promoter: the flat-rate path, or a frozen merchant plan. */
async function checkout(t: Tenant, source: Source, grossAmountCents: number) {
  const orderNumber = `A20-${randomUUID()}`;
  const metadata = { productId: t.product.id, referralCode: t.affiliate.code };
  const data = { vendorId: t.vendor.id, purpose: "buyer_order" as const, providerName: "demo", orderNumber, currency: "TWD", status: "pending", grossAmountCents, netAmountCents: grossAmountCents, metadata };
  if (source === "flat") return db.paymentTransaction.create({ data });
  await db.product.update({ where: { id: t.product.id }, data: { priceCents: grossAmountCents } });
  return createReservedPaymentTransaction({
    vendorId: t.vendor.id, productId: t.product.id, checkoutIdempotencyKey: orderNumber, transactionData: { ...data, checkoutIdempotencyKey: orderNumber },
    createCommerceOrder: async (tx, payment) => {
      const order = await createCommerceOrderForCheckout(tx, {
        vendorId: t.vendor.id, productId: t.product.id, orderNumber, checkoutIdempotencyKey: orderNumber, paymentTransactionId: payment.id, totalAmountCents: grossAmountCents, currency: "TWD",
        buyer: { name: "Synthetic buyer", email: "buyer@example.test", phone: "0912345678" },
        shipping: { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" },
      });
      await freezeMerchantAffiliateCheckout(tx, { vendorId: t.vendor.id, orderId: order.id, transactionId: payment.id, affiliateId: t.affiliate.id, referralCode: t.affiliate.code });
    },
  });
}

type Payment = Awaited<ReturnType<typeof checkout>>;

function paidEvent(t: Tenant, payment: Payment, occurredAt: string) {
  return PaymentWebhookPayload.parse({
    provider: "demo", eventId: `a20-paid-${randomUUID()}`, eventType: "paid", vendorId: t.vendor.id, orderNumber: payment.orderNumber, currency: "TWD", grossAmountCents: payment.grossAmountCents, occurredAt,
  });
}

function callback(t: Tenant, payment: Payment, event: Record<string, unknown>) {
  return processPaymentWebhook(PaymentWebhookPayload.parse({
    provider: "demo", eventId: `a20-${randomUUID()}`, vendorId: t.vendor.id, orderNumber: payment.orderNumber, currency: "TWD", occurredAt: "2026-08-05T00:00:00.000Z", ...event,
  }));
}

/** A paid order through the real callback; returns its single commission. */
async function sale(t: Tenant, grossAmountCents: number, occurredAt: string, source: Source = "flat") {
  const payment = await checkout(t, source, grossAmountCents);
  const event = paidEvent(t, payment, occurredAt);
  await processPaymentWebhook(event);
  return { payment, event, commission: await commissionOf(payment) };
}

function commissionOf(payment: Payment) {
  return db.affiliateCommission.findFirstOrThrow({ where: { vendorId: payment.vendorId, sourceType: "webhook", sourceId: payment.id } });
}

/** The month's draft as finance generates it, from the payments booked so far (A20-11 refuses to lock any other amount). */
async function settle(t: Tenant, monthKey: string) {
  const { settlement } = await generateSettlementForVendor(t.vendor.id, monthKey);
  return { id: settlement.id, lock: () => lock(settlement.id) };
}

/** A20-11: one late order, one month. The payment is settled in the month that pays its commission. */
async function expectPaymentSettledWithCommission(payment: Payment) {
  const { occurredAt, settlementMonthKey } = await db.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } });
  expect(settlementMonthKey ?? occurredAt.toISOString().slice(0, 7)).toBe((await commissionOf(payment)).monthKey);
}

function lock(id: string) {
  const form = new FormData();
  form.set("id", id);
  return outcome(() => lockSettlementAction(form));
}

async function lockMonth(t: Tenant, monthKey: string) {
  await expect((await settle(t, monthKey)).lock()).resolves.toBe(LOCKED);
}

function payoutOf(t: Tenant, monthKey: string) {
  return db.affiliatePayout.findUnique({ where: { vendorId_affiliateId_monthKey: { vendorId: t.vendor.id, affiliateId: t.affiliate.id, monthKey } } });
}

async function tenantSnapshot(vendorId: string) {
  const byVendor = { where: { vendorId }, orderBy: { id: "asc" as const } };
  return JSON.stringify([await db.affiliatePayout.findMany(byVendor), await db.affiliateCommission.findMany(byVendor), await db.affiliateCommissionLedgerEntry.findMany(byVendor)]);
}

function outcomeForm(id: string, status: "paid" | "void") {
  const form = new FormData();
  form.set("id", id);
  form.set("status", status);
  form.set("reason", "synthetic merchant outcome");
  if (status === "paid") form.set("outcomeReference", "a20-transfer-ref");
  return form;
}

async function enrol(t: Tenant) {
  const scope = { vendorId: t.vendor.id, affiliateId: t.affiliate.id };
  const manager = { userId: t.owner.id };
  const partner = await db.user.create({
    data: { email: `a20-partner-${randomUUID()}@example.test`, name: "Synthetic partner", passwordHash: "synthetic-password-hash", memberships: { create: { vendorId: t.vendor.id, role: "partner", status: "active" } } },
    include: { memberships: true },
  });
  await db.affiliatePortalAccess.create({ data: { ...scope, vendorMemberId: partner.memberships[0]!.id } });
  await setMerchantAffiliatePayoutPolicy(db, manager, t.vendor.id, { expectedRevision: 0, bankFeeCents: 0, enabled: true });
  await submitAffiliatePayeeProfile(db, { userId: partner.id }, scope, { expectedRevision: 0, bank: { accountName: "Synthetic", bankCode: "999", accountNumber: "123456789" }, taxIdentity: "SYNTHETIC123", recipientType: "resident_individual", nhiTreatment: "subject_execution_business" }, payeeKeyring);
  await approveAffiliatePayeeProfile(db, manager, scope, 1);
  return async function exportQuote(payoutId: string) {
    const quote = await createAffiliateRemunerationQuote(db, { userId: partner.id }, scope, payoutId, { bankFeeCents: 0 });
    await signAffiliateRemunerationQuote(db, { userId: partner.id }, scope, quote!.id, quote!.revision);
    expect(await exportAffiliateRemunerationQuote(db, manager, scope, quote!.id, { bankFeeCents: 0 }, payeeKeyring)).not.toBeNull();
    return quote!;
  };
}

/** Records the payout as paid against an exported quote of its current amount. */
function pay(t: Tenant, payoutId: string, quote: { id: string; netPayoutAmountCents: number }) {
  runtime.merchant = t.merchant;
  const form = outcomeForm(payoutId, "paid");
  form.set("remunerationSnapshotId", quote.id);
  form.set("paidNetAmountCents", String(quote.netPayoutAmountCents));
  form.set("paidNetConfirmed", "on");
  return outcome(() => recordAffiliatePayoutOutcomeAction(form));
}

function voidPayout(t: Tenant, payoutId: string) {
  runtime.merchant = t.merchant;
  return outcome(() => recordAffiliatePayoutOutcomeAction(outcomeForm(payoutId, "void")));
}

/** The row the previous code left behind: unsettled in a month that is already locked. */
async function stuckCommission(t: Tenant, monthKey: string, status: "pending" | "approved" = "pending") {
  const late = await sale(t, 3_000, `${monthKey}-20T00:00:00.000Z`);
  await db.affiliateCommission.update({ where: { id: late.commission.id }, data: { monthKey, status } });
  return late;
}

describe("a commission that arrives after its month was locked (A20-04)", { timeout: 60_000 }, () => {
  it.each([
    ["flat", "pending"], ["flat", "paid"], ["flat", "void"],
    ["plan", "pending"], ["plan", "paid"], ["plan", "void"],
  ] as const)("a %s commission is paid once, in the next open month, while the locked month's payout is %s", async (source, payoutStatus) => {
    const t = await tenant(`${source}-${payoutStatus}`);
    const other = await tenant("other");
    await sale(other, 7_000, "2026-07-10T00:00:00.000Z");
    const otherBefore = await tenantSnapshot(other.vendor.id);
    const onTime = await sale(t, 5_000, "2026-07-10T00:00:00.000Z", source);
    expect(onTime.commission).toMatchObject({ monthKey: JULY, commissionAmountCents: 500, status: "pending" });
    await lockMonth(t, JULY);
    const july = (await payoutOf(t, JULY))!;
    expect(july).toMatchObject({ status: "pending", finalAmountCents: 500 });
    const exportQuote = await enrol(t);
    const quote = await exportQuote(july.id);
    if (payoutStatus === "paid") await expect(pay(t, july.id, quote)).resolves.toBe("/affiliates/commissions?success=saved");
    if (payoutStatus === "void") await expect(voidPayout(t, july.id)).resolves.toBe("/affiliates/commissions?success=saved");
    const settled = await payoutOf(t, JULY);

    const late = await sale(t, 3_000, "2026-07-31T10:00:00.000Z", source);

    expect(late.commission).toMatchObject({ monthKey: AUGUST, commissionAmountCents: 300, status: "pending" });
    await expectPaymentSettledWithCommission(late.payment);
    // The month the payment was made in stays on the immutable accrual entry.
    await expect(db.affiliateCommissionLedgerEntry.findMany({ where: { affiliateCommissionId: late.commission.id } })).resolves.toEqual([
      expect.objectContaining({ entryType: "accrual", amountCents: 300, occurredAt: new Date("2026-07-31T10:00:00.000Z") }),
    ]);
    expect(await payoutOf(t, JULY)).toEqual(settled);
    // A redelivery of the same event books nothing again.
    await processPaymentWebhook(late.event);
    await expect(commissionOf(late.payment)).resolves.toMatchObject({ id: late.commission.id, monthKey: AUGUST });
    expect(await commissionLedgerBalance(db, t.vendor.id, late.commission.id)).toBe(300);

    // The quote already exported for July still stands, so July can be paid.
    if (payoutStatus === "pending") await expect(pay(t, july.id, quote)).resolves.toBe("/affiliates/commissions?success=saved");

    await sale(t, 2_000, "2026-08-10T00:00:00.000Z", source);
    await lockMonth(t, AUGUST);
    const august = (await payoutOf(t, AUGUST))!;
    expect(august).toMatchObject({ status: "pending", commissionAmountCents: 500, finalAmountCents: 500, grossSalesAmountCents: 5_000 });
    await expect(pay(t, august.id, await exportQuote(august.id))).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(commissionOf(late.payment)).resolves.toMatchObject({ status: "paid", monthKey: AUGUST });
    await expect(db.affiliatePayout.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(2);
    expect(await tenantSnapshot(other.vendor.id)).toBe(otherBefore);
  });

  it("skips every locked month, and another merchant's locked months do not matter", async () => {
    const t = await tenant("two-locked");
    const other = await tenant("two-locked-other");
    await lockMonth(t, JULY);
    await lockMonth(t, AUGUST);
    await expect(sale(t, 3_000, "2026-07-31T10:00:00.000Z")).resolves.toMatchObject({ commission: { monthKey: SEPTEMBER } });
    await expect(sale(other, 3_000, "2026-07-31T10:00:00.000Z")).resolves.toMatchObject({ commission: { monthKey: JULY } });
  });

  it("settles refunds and chargebacks of a late commission in the month that pays it", async () => {
    const t = await tenant("late-reversals");
    await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    const july = await payoutOf(t, JULY);
    const partial = await sale(t, 10_000, "2026-07-31T01:00:00.000Z");
    const full = await sale(t, 10_000, "2026-07-31T02:00:00.000Z");
    const disputed = await sale(t, 10_000, "2026-07-31T03:00:00.000Z");
    await callback(t, partial.payment, { eventType: "partially_refunded", refundAmountCents: 4_000 });
    await callback(t, full.payment, { eventType: "refunded", refundAmountCents: 10_000 });
    const disputeCaseId = `case-${randomUUID()}`;
    await callback(t, disputed.payment, { eventType: "dispute_opened", disputeCaseId });
    await lockMonth(t, AUGUST);
    await expect(payoutOf(t, AUGUST)).resolves.toMatchObject({ status: "pending", commissionAmountCents: 1_600, heldAmountCents: 1_000, finalAmountCents: 1_600 });
    await callback(t, disputed.payment, { eventType: "dispute_lost", disputeCaseId });
    await expect(payoutOf(t, AUGUST)).resolves.toMatchObject({ status: "pending", commissionAmountCents: 600, heldAmountCents: 0, finalAmountCents: 600 });
    // Refunding the rest leaves nothing to pay in August; July never changed.
    await callback(t, partial.payment, { eventType: "refunded", refundAmountCents: 6_000 });
    await expect(payoutOf(t, AUGUST)).resolves.toMatchObject({ status: "void", finalAmountCents: 0 });
    expect(await payoutOf(t, JULY)).toEqual(july);
  });

  it("never strands a commission that is booked while its month is being locked", async () => {
    const outcomes = { inMonth: 0, nextMonth: 0 };
    for (let round = 0; round < 8; round += 1) {
      const t = await tenant(`race-${round}`);
      await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
      const month = await settle(t, JULY);
      const payment = await checkout(t, "flat", 3_000);
      const event = paidEvent(t, payment, "2026-07-31T10:00:00.000Z");
      const [lockResult, paid] = await Promise.allSettled([month.lock(), processPaymentWebhook(event)]);
      expect(lockResult.status).toBe("fulfilled");
      const locked = (lockResult as PromiseFulfilledResult<string>).value;
      expect([LOCKED, ...LOST_TO_PAYMENT]).toContain(locked);
      // Finance generates the month again and locks it, and the stored event is delivered again, as in production.
      if (locked !== LOCKED) await lockMonth(t, JULY);
      if (paid.status === "rejected") await processPaymentWebhook(event);
      await expectPaymentSettledWithCommission(payment);

      const commission = await commissionOf(payment);
      const july = (await payoutOf(t, JULY))!;
      if (commission.monthKey === JULY) {
        outcomes.inMonth += 1;
        expect(commission.status).toBe("locked");
        expect(july).toMatchObject({ finalAmountCents: 800 });
      } else {
        outcomes.nextMonth += 1;
        expect(commission).toMatchObject({ monthKey: AUGUST, status: "pending" });
        expect(july).toMatchObject({ finalAmountCents: 500 });
      }
    }
    expect(outcomes.inMonth + outcomes.nextMonth).toBe(8);
  });
});

describe("booking a commission while its month is locked, forced to overlap (A20-04)", { timeout: 60_000 }, () => {
  /** Backends stuck on a row lock while writing one of `tables`, in whatever schema the suite runs (CI also uses wp18_ci). */
  async function waitForBlocked(count: number, tables: string) {
    let waiting = 0;
    for (const started = Date.now(); waiting < count && Date.now() - started < 10_000;) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const [row] = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~ ${`INSERT INTO "[^"]+"[.]"(${tables})"`}`;
      waiting = row!.waiting;
    }
    expect(waiting).toBe(count);
  }

  /** Both inserts need the promoter row (foreign key), so holding it stops each side after its reads. */
  async function whilePromoterHeld(t: Tenant, run: () => Promise<void>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Affiliate" WHERE "id" = ${t.affiliate.id} FOR UPDATE`;
      held();
      await released;
    }, { timeout: 30_000 });
    await holding;
    try {
      await run();
    } finally {
      release();
      await holder;
    }
  }

  it("a lock that commits after the callback chose the month sends the commission to the next month", async () => {
    const t = await tenant("overlap-lock-first");
    const month = await settle(t, JULY);
    const payment = await checkout(t, "flat", 3_000);
    let paid!: Promise<unknown>;
    await whilePromoterHeld(t, async () => {
      paid = processPaymentWebhook(paidEvent(t, payment, "2026-07-31T10:00:00.000Z"));
      paid.catch(() => undefined);
      await waitForBlocked(1, "AffiliateCommission");
      await expect(month.lock()).resolves.toBe(LOCKED);
    });
    await paid;
    await expect(commissionOf(payment)).resolves.toMatchObject({ monthKey: AUGUST, status: "pending" });
    await expectPaymentSettledWithCommission(payment);
    await expect(db.affiliateCommissionLedgerEntry.count({ where: { vendorId: t.vendor.id } })).resolves.toBe(1);
  });

  it("when both already read, only one of them commits its view of the month", async () => {
    const t = await tenant("overlap-both");
    await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
    const month = await settle(t, JULY);
    const payment = await checkout(t, "flat", 3_000);
    const event = paidEvent(t, payment, "2026-07-31T10:00:00.000Z");
    let paid!: Promise<unknown>, locking!: Promise<string>;
    await whilePromoterHeld(t, async () => {
      paid = processPaymentWebhook(event);
      paid.catch(() => undefined);
      await waitForBlocked(1, "AffiliateCommission");
      locking = month.lock();
      locking.catch(() => undefined);
      await waitForBlocked(2, "AffiliateCommission|AffiliatePayout");
    });
    const locked = await locking;
    await paid;
    if (locked !== LOCKED) {
      expect(locked).toBe(`${LOCKED}?error=conflict`);
      // The payment is in July now, so the old draft is refused and the regenerated one locks (A20-11).
      await expect(month.lock()).resolves.toBe(`${LOCKED}?error=stale_settlement`);
      await lockMonth(t, JULY);
    }
    await expectPaymentSettledWithCommission(payment);
    const inJuly = (await commissionOf(payment)).monthKey === JULY;
    await expect(commissionOf(payment)).resolves.toMatchObject(inJuly ? { status: "locked" } : { monthKey: AUGUST, status: "pending" });
    await expect(payoutOf(t, JULY)).resolves.toMatchObject({ finalAmountCents: inJuly ? 800 : 500 });
  });
});

describe("commissions of an older month that are in no payout yet (A21-11)", { timeout: 60_000 }, () => {
  it("lists them per merchant and month until the month is locked, and never last month's", async () => {
    const t = await tenant("overdue");
    const other = await tenant("overdue-other");
    const now = new Date("2026-09-15T00:00:00.000Z");
    const listed = async () => (await readOverdueAffiliateCommissions(db, { vendorIds: [t.vendor.id, other.vendor.id], now })).rows;
    const first = await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
    const second = await sale(t, 3_000, "2026-07-11T00:00:00.000Z");
    const refunded = await sale(t, 2_000, "2026-07-12T00:00:00.000Z");
    await callback(t, refunded.payment, { eventType: "refunded", refundAmountCents: 2_000 });
    await callback(t, second.payment, { eventType: "partially_refunded", refundAmountCents: 1_000 });
    await sale(t, 9_000, "2026-08-10T00:00:00.000Z");
    await sale(other, 9_000, "2026-08-10T00:00:00.000Z");
    const row = { vendorId: t.vendor.id, vendorName: t.vendor.name, monthKey: JULY, commissionCount: 2 };
    const owed = await commissionLedgerBalance(db, t.vendor.id, first.commission.id) + await commissionLedgerBalance(db, t.vendor.id, second.commission.id);
    expect(owed).toBe(700);

    await expect(listed()).resolves.toEqual([{ ...row, balanceCents: owed, settlement: "none" }]);
    const july = await settle(t, JULY);
    await expect(listed()).resolves.toEqual([{ ...row, balanceCents: owed, settlement: "draft" }]);
    await expect(july.lock()).resolves.toBe(LOCKED);
    await expect(listed()).resolves.toEqual([]);

    const stranded = await stuckCommission(t, JULY);
    await expect(listed()).resolves.toEqual([{ ...row, commissionCount: 1, balanceCents: await commissionLedgerBalance(db, t.vendor.id, stranded.commission.id), settlement: "locked" }]);
  });
});

describe("a commission stranded in a locked month before this rule (A20-04)", { timeout: 60_000 }, () => {
  it.each(["pending", "approved"] as const)("a %s one no longer blocks paying the month, and the next lock pays it once", async (status) => {
    const t = await tenant(`stuck-${status}`);
    const other = await tenant("stuck-other");
    await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
    for (const each of [t, other]) await lockMonth(each, JULY);
    const late = await stuckCommission(t, JULY, status);
    const otherLate = await stuckCommission(other, JULY, status);
    const otherBefore = await tenantSnapshot(other.vendor.id);
    const july = (await payoutOf(t, JULY))!;
    runtime.merchant = t.merchant;
    const page = renderToStaticMarkup(await AffiliatePayoutDetailPage({ params: Promise.resolve({ id: july.id }) }));
    expect(page).toContain("帳目餘額 NT$5，目前狀態預期 NT$5");
    expect(page).toContain("金額一致。");

    // The quote counts only the payout's own commissions: 500, not 800.
    const exportQuote = await enrol(t);
    const quote = await exportQuote(july.id);
    expect(quote.grossAmountCents).toBe(500);
    await expect(pay(t, july.id, quote)).resolves.toBe("/affiliates/commissions?success=saved");
    const paid = await payoutOf(t, JULY);
    expect(paid).toMatchObject({ status: "paid", finalAmountCents: 500 });
    await expect(commissionOf(late.payment)).resolves.toMatchObject({ status, monthKey: JULY });

    await lockMonth(t, AUGUST);
    await expect(commissionOf(late.payment)).resolves.toMatchObject({ status: "locked", monthKey: AUGUST });
    await expect(payoutOf(t, AUGUST)).resolves.toMatchObject({ status: "pending", finalAmountCents: 300 });
    expect(await payoutOf(t, JULY)).toEqual(paid);
    await expect(db.auditLog.findMany({ where: { vendorId: t.vendor.id, action: "move_late_affiliate_commissions" } })).resolves.toEqual([
      expect.objectContaining({ actorId: runtime.admin.member.id, before: expect.objectContaining({ monthKey: JULY }), after: expect.objectContaining({ monthKey: AUGUST, commissionIds: [late.commission.id] }) }),
    ]);
    // Later locks do not pick it up again, and the other merchant is untouched.
    await lockMonth(t, SEPTEMBER);
    await expect(payoutOf(t, SEPTEMBER)).resolves.toBeNull();
    await expect(db.auditLog.count({ where: { vendorId: t.vendor.id, action: "move_late_affiliate_commissions" } })).resolves.toBe(1);
    expect(await tenantSnapshot(other.vendor.id)).toBe(otherBefore);
    await expect(commissionOf(otherLate.payment)).resolves.toMatchObject({ monthKey: JULY, status });
  });

  it("does not keep a payout of 0 open, by hand or automatically, and is still paid later", async () => {
    const t = await tenant("stuck-zero");
    const onTime = await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    const late = await stuckCommission(t, JULY);
    await callback(t, onTime.payment, { eventType: "refunded", refundAmountCents: 5_000 });
    const july = (await payoutOf(t, JULY))!;
    expect(july).toMatchObject({ status: "void", finalAmountCents: 0 });
    // The state the previous code left: open at 0. The merchant can close it.
    await db.affiliatePayout.update({ where: { id: july.id }, data: { status: "pending", outcomeReason: null } });
    await expect(voidPayout(t, july.id)).resolves.toBe("/affiliates/commissions?success=saved");
    await expect(payoutOf(t, JULY)).resolves.toMatchObject({ status: "void", finalAmountCents: 0 });
    // Closing July never touched the 300 that is really owed.
    expect(await commissionLedgerBalance(db, t.vendor.id, late.commission.id)).toBe(300);
    await lockMonth(t, AUGUST);
    await expect(payoutOf(t, AUGUST)).resolves.toMatchObject({ status: "pending", finalAmountCents: 300 });
  });

  it("voiding the month reverses only the payout's own commissions", async () => {
    const t = await tenant("stuck-void");
    const onTime = await sale(t, 5_000, "2026-07-10T00:00:00.000Z");
    await lockMonth(t, JULY);
    const late = await stuckCommission(t, JULY);
    await expect(voidPayout(t, (await payoutOf(t, JULY))!.id)).resolves.toBe("/affiliates/commissions?success=saved");
    expect(await commissionLedgerBalance(db, t.vendor.id, onTime.commission.id)).toBe(0);
    expect(await commissionLedgerBalance(db, t.vendor.id, late.commission.id)).toBe(300);
    await expect(commissionOf(late.payment)).resolves.toMatchObject({ status: "pending" });
  });

  it("goes to the first open month, not to a later one that is locked first", async () => {
    const t = await tenant("stuck-order");
    await lockMonth(t, JULY);
    const late = await stuckCommission(t, JULY);
    await lockMonth(t, SEPTEMBER);
    await expect(commissionOf(late.payment)).resolves.toMatchObject({ monthKey: AUGUST, status: "pending" });
    await expect(payoutOf(t, SEPTEMBER)).resolves.toBeNull();
    await lockMonth(t, AUGUST);
    await expect(payoutOf(t, AUGUST)).resolves.toMatchObject({ finalAmountCents: 300 });
  });
});

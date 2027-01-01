import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "./db";
import { capturePlatformReferralAttribution, recordPlatformReferralClick } from "./platform-referral";
import { accruePlatformReferralCommission } from "./platform-referral-commission";
import { selfServeReferralCommissionRateBps } from "./platform-referral-program";
import {
  getOrCreateSelfServePlatformReferralCode,
  loadPlatformReferralDashboard,
  PLATFORM_REFERRAL_CODE_ALPHABET,
  PLATFORM_REFERRAL_CODE_LENGTH,
} from "./platform-referral-self-serve";

/** A selection charged at the list price. */
const PRICING = { listPriceCents: 100_000, discountBps: 0 };

const db = getDb();
const userIds: string[] = [];
const vendorIds: string[] = [];
const planIds: string[] = [];

async function createUser(label: string) {
  const suffix = randomUUID();
  const user = await db.user.create({
    data: { name: `Referral ${label} ${suffix}`, email: `referral-${label}-${suffix}@example.test`, passwordHash: "synthetic" },
  });
  userIds.push(user.id);
  return user;
}

async function createVendor(ownerUserId: string) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Referred vendor ${suffix}`, slug: `referred-${suffix}`, email: `vendor-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: ownerUserId, role: "owner", status: "active" } });
  return vendor;
}

async function createPlan() {
  const plan = await db.billingPlan.create({ data: { code: `referral-${randomUUID()}`, name: "Synthetic plan", monthlyPriceCents: 10_000, includedStreamMinutes: 10 } });
  planIds.push(plan.id);
  return plan;
}

async function createSubscription(vendorId: string) {
  const plan = await createPlan();
  return db.vendorSubscription.create({ data: { vendorId, planId: plan.id, status: "pending_payment" } });
}

async function clickFor(codeId: string) {
  return db.platformReferralClick.create({
    data: { referralCodeId: codeId, visitorId: randomUUID(), landingPath: "/billing/plans", expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
  });
}

/** Renewals recorded per synthetic vendor, to give each its own service month. */
const renewalCounts = new Map<string, number>();

/** A distinct, valid YYYY-MM per renewal of one vendor (one commission per vendor and month). */
function syntheticServiceMonth(index: number) {
  return `${2100 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/**
 * A paid referral with an accrual ledger entry; extra entries model refunds
 * or voided payouts. The first commission of a vendor is its first payment;
 * passing `vendorId` again records a renewal (a paid monthly invoice of the
 * same referred vendor), as the payment webhook would.
 */
async function createCommission(input: {
  ownerUserId: string;
  code: { id: string; code: string; commissionRateBps: number };
  monthKey: string;
  amountCents: number;
  status?: string;
  extraEntries?: { entryType: string; amountCents: number; disputeCaseId?: string }[];
  vendorId?: string;
  currency?: string;
}) {
  const vendorOwner = input.vendorId ? null : await createUser("referred-owner");
  const vendorId = input.vendorId ?? (await createVendor(vendorOwner!.id)).id;
  const firstPayment = await db.platformReferralCommission.findFirst({ where: { vendorId, kind: "first_payment" } });
  let subscriptionId: string;
  let renewal: { invoiceId: string; serviceMonthKey: string } | null = null;
  if (firstPayment) {
    subscriptionId = firstPayment.subscriptionId;
    const index = renewalCounts.get(vendorId) ?? 0;
    renewalCounts.set(vendorId, index + 1);
    const serviceMonthKey = syntheticServiceMonth(index);
    const invoice = await db.invoice.create({
      data: {
        vendorId, monthKey: serviceMonthKey, invoiceNumber: `SYN-${randomUUID()}`, monthlyFeeCents: input.amountCents * 5,
        subtotalCents: input.amountCents * 5, totalCents: input.amountCents * 5, status: "paid", paidAt: new Date(),
      },
    });
    renewal = { invoiceId: invoice.id, serviceMonthKey };
  } else {
    const subscription = await createSubscription(vendorId);
    subscriptionId = subscription.id;
    const click = await clickFor(input.code.id);
    await db.platformReferralAttribution.create({
      data: {
        referralCodeId: input.code.id,
        clickId: click.id,
        subscriptionId: subscription.id,
        ownerUserId: input.ownerUserId,
        codeSnapshot: input.code.code,
        commissionRateBpsSnapshot: input.code.commissionRateBps,
      },
    });
  }
  const transaction = await db.paymentTransaction.create({
    data: {
      vendorId, providerName: "demo", paymentMode: "platform", grossAmountCents: input.amountCents * 5, currency: "TWD", status: "paid",
      metadata: renewal ? { billingPurpose: "invoice_payment", invoiceId: renewal.invoiceId } : { platformSubscriptionId: subscriptionId },
    },
  });
  const commission = await db.platformReferralCommission.create({
    data: {
      ownerUserId: input.ownerUserId,
      vendorId,
      subscriptionId,
      paymentTransactionId: transaction.id,
      kind: renewal ? "renewal" : "first_payment",
      invoiceId: renewal?.invoiceId ?? null,
      codeSnapshot: input.code.code,
      commissionRateBpsSnapshot: input.code.commissionRateBps,
      grossAmountCents: input.amountCents * 5,
      paidAmountCents: input.amountCents * 5,
      commissionAmountCents: input.amountCents,
      currency: input.currency ?? "TWD",
      monthKey: input.monthKey,
      serviceMonthKey: renewal?.serviceMonthKey ?? input.monthKey,
      status: input.status ?? "pending",
    },
  });
  const entries = [{ entryType: "accrual", amountCents: input.amountCents }, ...(input.extraEntries ?? [])];
  for (const [index, entry] of entries.entries()) {
    await db.platformReferralCommissionLedgerEntry.create({
      data: {
        platformReferralCommissionId: commission.id,
        entryType: entry.entryType,
        amountCents: entry.amountCents,
        providerName: "demo",
        eventIdentity: `synthetic-${index}`,
        deduplicationKey: `synthetic-${commission.id}-${index}`,
        disputeCaseId: "disputeCaseId" in entry ? entry.disputeCaseId : null,
        occurredAt: new Date(),
      },
    });
  }
  return { commission, vendorId };
}

afterEach(async () => {
  const users = userIds.splice(0);
  const vendors = vendorIds.splice(0);
  const plans = planIds.splice(0);
  await db.platformReferralCommission.deleteMany({ where: { OR: [{ ownerUserId: { in: users } }, { vendorId: { in: vendors } }] } });
  await db.platformReferralPayout.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.platformReferralAttribution.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.paymentTransaction.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: users } } });
  await db.vendorMember.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  await db.billingPlan.deleteMany({ where: { id: { in: plans } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
});

describe("self-serve platform referral code (PostgreSQL)", () => {
  it("creates one random code at the program rate on first use and returns the same code afterwards", async () => {
    const user = await createUser("first");

    const first = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
    const again = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });

    expect(first.created).toBe(true);
    expect(again).toEqual({ code: first.code, created: false });
    expect(first.code).toMatchObject({ commissionRateBps: selfServeReferralCommissionRateBps(), isActive: true });
    expect(first.code.code).toHaveLength(PLATFORM_REFERRAL_CODE_LENGTH);
    expect([...first.code.code].every((char) => PLATFORM_REFERRAL_CODE_ALPHABET.includes(char))).toBe(true);
    // No personal data in the code.
    expect(user.email.toLowerCase()).not.toContain(first.code.code);
    expect(first.code.code).not.toContain("referral");
    const stored = await db.platformReferralCode.findMany({ where: { ownerUserId: user.id } });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ selfServeOwnerUserId: user.id, ownerUserId: user.id });
  });

  it("creates exactly one valid code when many requests race", async () => {
    const user = await createUser("race");

    const results = await Promise.all(Array.from({ length: 8 }, () => getOrCreateSelfServePlatformReferralCode(db, { userId: user.id })));

    expect(new Set(results.map((result) => result.code.id)).size).toBe(1);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await db.platformReferralCode.count({ where: { ownerUserId: user.id } })).toBe(1);
  });

  it("is backed by the database: a second self-serve row or one for another owner is rejected", async () => {
    const user = await createUser("constraint");
    const other = await createUser("constraint-other");
    await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });

    await expect(db.platformReferralCode.create({
      data: { ownerUserId: user.id, selfServeOwnerUserId: user.id, code: `dup${randomUUID()}`, commissionRateBps: 2000 },
    })).rejects.toMatchObject({ code: "P2002" });
    await expect(db.platformReferralCode.create({
      data: { ownerUserId: other.id, selfServeOwnerUserId: user.id, code: `fake${randomUUID()}`, commissionRateBps: 2000 },
    })).rejects.toThrow();
    // The CHECK (or the unique index) refuses it; nothing was stored for `other`.
    expect(await db.platformReferralCode.count({ where: { ownerUserId: other.id } })).toBe(0);
    await expect(db.$executeRaw`INSERT INTO "PlatformReferralCode" ("id", "ownerUserId", "selfServeOwnerUserId", "code", "updatedAt") VALUES (${randomUUID()}, ${other.id}, ${randomUUID()}, ${`raw${randomUUID()}`}, now())`)
      .rejects.toThrow(/PlatformReferralCode_selfServeOwner_check/u);
  });

  it("retries with a new code when the random code collides", async () => {
    const holder = await createUser("holder");
    const user = await createUser("collision");
    const taken = (await getOrCreateSelfServePlatformReferralCode(db, { userId: holder.id })).code.code;
    const candidates = [taken, "zz23456789"];

    const result = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id, generateCode: () => candidates.shift() ?? "unused0000" });

    expect(result).toMatchObject({ created: true, code: { code: "zz23456789" } });
  });

  it("leaves administrator-created codes as they are and keeps a deactivated self-serve code", async () => {
    const user = await createUser("legacy");
    const legacy = await db.platformReferralCode.create({ data: { ownerUserId: user.id, code: `LEGACY${randomUUID()}`, commissionRateBps: 1000 } });
    const legacyInactive = await db.platformReferralCode.create({ data: { ownerUserId: user.id, code: `LEGACY${randomUUID()}`, commissionRateBps: 500, isActive: false } });

    const selfServe = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });

    expect(selfServe.created).toBe(true);
    expect(selfServe.code.id).not.toBe(legacy.id);
    expect(await db.platformReferralCode.findUniqueOrThrow({ where: { id: legacy.id } })).toEqual(legacy);
    expect(await db.platformReferralCode.findUniqueOrThrow({ where: { id: legacyInactive.id } })).toEqual(legacyInactive);

    await db.platformReferralCode.update({ where: { id: selfServe.code.id }, data: { isActive: false } });
    const afterDeactivation = await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
    expect(afterDeactivation).toMatchObject({ created: false, code: { id: selfServe.code.id, isActive: false } });
    expect(await db.platformReferralCode.count({ where: { ownerUserId: user.id } })).toBe(3);
  });
});

describe("platform referral dashboard (PostgreSQL)", () => {
  it("totals every commission by status and shows only the signed-in user's data", async () => {
    const referrer = await createUser("referrer");
    const stranger = await createUser("stranger");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const strangerCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: stranger.id })).code;

    const recorded = await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-12", amountCents: 2_000 });
    // Same referred vendor again: counted once.
    await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-12", amountCents: 1_000, vendorId: recorded.vendorId, extraEntries: [{ entryType: "refund", amountCents: -400 }] });
    await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-11", amountCents: 3_000, status: "void", extraEntries: [{ entryType: "refund", amountCents: -3_000 }] });
    await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-10", amountCents: 1_500 });
    await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-09", amountCents: 700 });
    await db.platformReferralPayout.createMany({
      data: [
        { ownerUserId: referrer.id, monthKey: "2026-10", commissionAmountCents: 1_500, finalAmountCents: 1_500, status: "paid", paidAt: new Date() },
        { ownerUserId: referrer.id, monthKey: "2026-09", commissionAmountCents: 700, finalAmountCents: 700, status: "batched" },
      ],
    });
    // An attribution without payment (plan selected, not paid yet).
    const unpaidVendor = await createVendor((await createUser("unpaid-owner")).id);
    await db.platformReferralAttribution.create({
      data: {
        referralCodeId: code.id,
        clickId: (await clickFor(code.id)).id,
        subscriptionId: (await createSubscription(unpaidVendor.id)).id,
        ownerUserId: referrer.id,
        codeSnapshot: code.code,
        commissionRateBpsSnapshot: code.commissionRateBps,
      },
    });
    await createCommission({ ownerUserId: stranger.id, code: strangerCode, monthKey: "2026-12", amountCents: 9_999 });

    const dashboard = await loadPlatformReferralDashboard(db, referrer.id);

    expect(dashboard.code?.id).toBe(code.id);
    expect(dashboard.level).toMatchObject({ tier: "novice", commissionRateBps: 2_000, discountBps: 500, negotiated: false });
    // Reading the page stores nothing.
    expect(await db.platformReferralMonthlyTier.count({ where: { ownerUserId: referrer.id } })).toBe(0);
    expect(dashboard.referredVendorCount).toBe(5);
    // The fully refunded (void) commission's vendor is not a paying vendor (m-4).
    expect(dashboard.paidVendorCount).toBe(3);
    expect(dashboard.totals).toEqual({ recorded: 2_000 + 600, processing: 700, paid: 1_500, reversed: 400 + 3_000 });
    expect(dashboard.commissionCount).toBe(5);
    expect(dashboard.rows.map((row) => [row.monthKey, row.status, row.netCents, row.partiallyReversed]).sort()).toEqual([
      ["2026-09", "processing", 700, false],
      ["2026-10", "paid", 1_500, false],
      ["2026-11", "reversed", 0, false],
      ["2026-12", "recorded", 2_000, false],
      ["2026-12", "recorded", 600, true],
    ].sort());
    // The same vendor's monthly fee is a renewal row; it adds money, not a referred vendor.
    expect(dashboard.rows.filter((row) => row.kind === "renewal").map((row) => row.originalCents)).toEqual([1_000]);
    expect(dashboard.rows.every((row) => row.originalCents !== 9_999)).toBe(true);
    expect(JSON.stringify(dashboard)).not.toContain(strangerCode.code);
    // Nothing identifies the referred merchants.
    expect(JSON.stringify(dashboard)).not.toMatch(/example\.test|Referred vendor|vendorId/u);

    const strangerDashboard = await loadPlatformReferralDashboard(db, stranger.id);
    expect(strangerDashboard.code?.code).toBe(strangerCode.code);
    expect(strangerDashboard.totals.recorded).toBe(9_999);
    expect(strangerDashboard.referredVendorCount).toBe(1);
    expect(strangerDashboard.rows).toHaveLength(1);
  });

  it("adds only TWD into the totals, flags open chargebacks, and reads at most the newest 50 rows (n-2, n-3, n-4)", async () => {
    const referrer = await createUser("bulk");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const vendorOwner = await createUser("bulk-vendor-owner");
    const vendor = await createVendor(vendorOwner.id);
    // The 49 oldest first; the newest three must be among the 50 rows read.
    for (let index = 0; index < 49; index += 1) {
      await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-11", amountCents: 100, vendorId: vendor.id });
    }
    const disputed = await createCommission({
      ownerUserId: referrer.id, code, monthKey: "2026-12", amountCents: 900, vendorId: vendor.id,
      extraEntries: [{ entryType: "dispute_opened", amountCents: 0, disputeCaseId: "case-open" }],
    });
    await createCommission({
      ownerUserId: referrer.id, code, monthKey: "2026-12", amountCents: 800, vendorId: vendor.id,
      extraEntries: [
        { entryType: "dispute_opened", amountCents: 0, disputeCaseId: "case-closed" },
        { entryType: "dispute_released", amountCents: 0, disputeCaseId: "case-closed" },
      ],
    });
    const usd = await createCommission({ ownerUserId: referrer.id, code, monthKey: "2026-12", amountCents: 5_000, vendorId: vendor.id, currency: "USD" });

    const dashboard = await loadPlatformReferralDashboard(db, referrer.id);

    expect(dashboard.commissionCount).toBe(52);
    expect(dashboard.rows).toHaveLength(50);
    expect(dashboard.otherCurrencyCommissionCount).toBe(1);
    // 900 + 800 + 49 × 100 in TWD; the USD 5,000 is listed but never added.
    expect(dashboard.totals).toEqual({ recorded: 900 + 800 + 4_900, processing: 0, paid: 0, reversed: 0 });
    const byId = new Map(dashboard.rows.map((row) => [row.id, row]));
    expect(byId.get(usd.commission.id)).toMatchObject({ currency: "USD", netCents: 5_000 });
    expect(byId.get(disputed.commission.id)).toMatchObject({ disputeOpen: true, status: "recorded" });
    expect(dashboard.rows.filter((row) => row.disputeOpen)).toHaveLength(1);
  });

  /** A referrer with one referred vendor: commissions, payouts and what the page then shows. */
  async function referrerWithPayouts() {
    const referrer = await createUser("late");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const vendor = await createVendor((await createUser("late-vendor-owner")).id);
    return {
      earn: (monthKey: string, amountCents: number, refundedCents = 0) => createCommission({
        ownerUserId: referrer.id, code, monthKey, amountCents, vendorId: vendor.id,
        extraEntries: refundedCents ? [{ entryType: "refund", amountCents: -refundedCents }] : [],
      }),
      refund: ({ commission }: { commission: { id: string } }, amountCents: number) => db.platformReferralCommissionLedgerEntry.create({
        data: { platformReferralCommissionId: commission.id, entryType: "refund", amountCents: -amountCents, providerName: "demo", eventIdentity: "later-refund", deduplicationKey: `later-refund-${commission.id}`, occurredAt: new Date() },
      }),
      payout: (monthKey: string, status: string, commissionAmountCents: number, adjustmentAmountCents = 0) => {
        const data = { status, commissionAmountCents, adjustmentAmountCents, finalAmountCents: commissionAmountCents + adjustmentAmountCents, paidAt: status === "paid" ? new Date() : null };
        return db.platformReferralPayout.upsert({ where: { ownerUserId_monthKey: { ownerUserId: referrer.id, monthKey } }, create: { ownerUserId: referrer.id, monthKey, ...data }, update: data });
      },
      shown: async () => {
        const { totals, rows } = await loadPlatformReferralDashboard(db, referrer.id);
        return { totals, rows: rows.map((row) => [row.monthKey, row.netCents, row.status]).reverse() };
      },
    };
  }

  it("counts late commission of a paid month as unpaid until a later payout pays it (A22-05)", async () => {
    const r = await referrerWithPayouts();
    await r.earn("2026-08", 1_000);
    await r.payout("2026-08", "paid", 1_000);
    await r.earn("2026-08", 700);
    const late = [["2026-08", 1_000, "paid"], ["2026-08", 700, "recorded"]];
    expect(await r.shown()).toEqual({ totals: { recorded: 700, processing: 0, paid: 1_000, reversed: 0 }, rows: late });

    // Carried by the next month: pending, batched, voided (owed again), then paid with the month after.
    await r.earn("2026-09", 300);
    await r.payout("2026-09", "pending", 300, 700);
    expect((await r.shown()).totals).toEqual({ recorded: 1_000, processing: 0, paid: 1_000, reversed: 0 });
    await r.payout("2026-09", "batched", 300, 700);
    expect(await r.shown()).toEqual({ totals: { recorded: 0, processing: 1_000, paid: 1_000, reversed: 0 }, rows: [...late, ["2026-09", 300, "processing"]] });
    await r.payout("2026-09", "paid", 300);
    await r.payout("2026-10", "void", 0, 700);
    expect((await r.shown()).totals).toEqual({ recorded: 700, processing: 0, paid: 1_300, reversed: 0 });
    await r.payout("2026-11", "paid", 0, 700);
    expect(await r.shown()).toEqual({
      totals: { recorded: 0, processing: 0, paid: 2_000, reversed: 0 },
      rows: [["2026-08", 1_000, "paid"], ["2026-08", 700, "paid"], ["2026-09", 300, "paid"]],
    });
  });

  it("adds up several late months, of which only the older one has been paid since (A22-05)", async () => {
    const r = await referrerWithPayouts();
    for (const monthKey of ["2026-07", "2026-08"]) {
      await r.earn(monthKey, 1_000);
      await r.payout(monthKey, "paid", 1_000);
    }
    await r.earn("2026-07", 200);
    await r.payout("2026-09", "paid", 0, 200);
    await r.earn("2026-08", 500);
    expect(await r.shown()).toEqual({
      totals: { recorded: 500, processing: 0, paid: 2_200, reversed: 0 },
      rows: [["2026-07", 1_000, "paid"], ["2026-08", 1_000, "paid"], ["2026-07", 200, "paid"], ["2026-08", 500, "recorded"]],
    });
  });

  it("keeps what was really transferred as paid after a refund, without hiding another month's late commission (A22-05)", async () => {
    const r = await referrerWithPayouts();
    const overpaid = await r.earn("2026-07", 1_000);
    await r.payout("2026-07", "paid", 1_000);
    await r.earn("2026-08", 600);
    await r.payout("2026-08", "paid", 600);
    await r.refund(overpaid, 400);
    await r.earn("2026-08", 500);
    expect((await r.shown()).totals).toEqual({ recorded: 500, processing: 0, paid: 1_600, reversed: 400 });

    // The late amount is carried and paid, then refunded: it left the platform all the same.
    const carried = await r.earn("2026-08", 100);
    await r.payout("2026-09", "paid", 0, 600);
    await r.refund(carried, 100);
    expect((await r.shown()).totals).toEqual({ recorded: 0, processing: 0, paid: 2_200, reversed: 500 });
  });

  it("shows empty results for a user without a code", async () => {
    const user = await createUser("empty");
    await expect(loadPlatformReferralDashboard(db, user.id)).resolves.toEqual({
      code: null,
      level: null,
      referredVendorCount: 0,
      paidVendorCount: 0,
      totals: { recorded: 0, processing: 0, paid: 0, reversed: 0 },
      otherCurrencyCommissionCount: 0,
      commissionCount: 0,
      rows: [],
    });
  });
});

describe("self-referral at plan selection (PostgreSQL)", () => {
  it("does not capture the buyer's own code or a code owned by an owner of the buying vendor", async () => {
    const referrer = await createUser("self");
    const referrerVendor = await createVendor(referrer.id);
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });

    // 1. The referrer buys a plan for their own vendor with their own link.
    const ownSubscription = await createSubscription(referrerVendor.id);
    await expect(capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(code.id)).id,
      subscriptionId: ownSubscription.id,
      buyer: { userId: referrer.id, vendorId: referrerVendor.id },
    })).resolves.toBeNull();

    // 2. Another owner of the referrer's vendor buys with the referrer's link.
    const coOwner = await createUser("co-owner");
    await db.vendorMember.create({ data: { vendorId: referrerVendor.id, userId: coOwner.id, role: "owner", status: "active" } });
    const coOwnerSubscription = await createSubscription(referrerVendor.id);
    await expect(capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(code.id)).id,
      subscriptionId: coOwnerSubscription.id,
      buyer: { userId: coOwner.id, vendorId: referrerVendor.id },
    })).resolves.toBeNull();

    // 3. The referrer is support staff (not owner) of a friend's vendor: the referral counts.
    const friend = await createUser("friend");
    const friendVendor = await createVendor(friend.id);
    await db.vendorMember.create({ data: { vendorId: friendVendor.id, userId: referrer.id, role: "support", status: "active" } });
    const friendSubscription = await createSubscription(friendVendor.id);
    const attribution = await capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(code.id)).id,
      subscriptionId: friendSubscription.id,
      buyer: { userId: friend.id, vendorId: friendVendor.id },
    });

    expect(attribution).toMatchObject({ ownerUserId: referrer.id, subscriptionId: friendSubscription.id, commissionRateBpsSnapshot: 2000 });
    expect(await db.platformReferralAttribution.count({ where: { ownerUserId: referrer.id } })).toBe(1);
    expect(await db.platformReferralAttribution.count({ where: { subscriptionId: { in: [ownSubscription.id, coOwnerSubscription.id] } } })).toBe(0);
  });
});

describe("platform referral eligibility (PostgreSQL)", () => {
  async function paidPlatformPayment(vendorId: string) {
    return db.paymentTransaction.create({
      data: { vendorId, providerName: "demo", paymentMode: "platform", purpose: "platform_subscription", grossAmountCents: 10_000, currency: "TWD", status: "paid" },
    });
  }

  it("treats admin and accountant roles of the buying vendor as self-referral, support still counts (m-1)", async () => {
    const referrer = await createUser("role-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    for (const role of ["admin", "accountant"]) {
      const owner = await createUser(`role-owner-${role}`);
      const vendor = await createVendor(owner.id);
      await db.vendorMember.create({ data: { vendorId: vendor.id, userId: referrer.id, role, status: "active" } });
      await expect(capturePlatformReferralAttribution(db, { pricing: PRICING,
        clickId: (await clickFor(code.id)).id,
        subscriptionId: (await createSubscription(vendor.id)).id,
        buyer: { userId: owner.id, vendorId: vendor.id },
      })).resolves.toBeNull();
    }
    expect(await db.platformReferralAttribution.count({ where: { ownerUserId: referrer.id } })).toBe(0);
  });

  it("refers only a vendor's first purchase: never after a paid plan, never twice (m-2)", async () => {
    const referrer = await createUser("first-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });

    // A vendor that already paid for a plan changes plans through a link.
    const payingOwner = await createUser("paying-owner");
    const payingVendor = await createVendor(payingOwner.id);
    await paidPlatformPayment(payingVendor.id);
    await expect(capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(code.id)).id,
      subscriptionId: (await createSubscription(payingVendor.id)).id,
      buyer: { userId: payingOwner.id, vendorId: payingVendor.id },
    })).resolves.toBeNull();

    // A new vendor: first selection is attributed; a later purchase after it became a subscription is not.
    const newOwner = await createUser("new-owner");
    const newVendor = await createVendor(newOwner.id);
    const firstSubscription = await createSubscription(newVendor.id);
    const first = await capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(code.id)).id,
      subscriptionId: firstSubscription.id,
      buyer: { userId: newOwner.id, vendorId: newVendor.id },
    });
    expect(first).toMatchObject({ subscriptionId: firstSubscription.id });
    await db.vendorSubscription.update({ where: { id: firstSubscription.id }, data: { status: "active" } });
    const otherReferrer = await createUser("second-referrer");
    const otherCode = (await getOrCreateSelfServePlatformReferralCode(db, { userId: otherReferrer.id })).code;
    await expect(capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(otherCode.id)).id,
      subscriptionId: (await createSubscription(newVendor.id)).id,
      buyer: { userId: newOwner.id, vendorId: newVendor.id },
    })).resolves.toBeNull();
    expect(await db.platformReferralAttribution.count({ where: { subscription: { vendorId: newVendor.id } } })).toBe(1);
  });

  it("moves the referral to the new selection when the vendor picks another plan before paying", async () => {
    const referrer = await createUser("reselect-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const owner = await createUser("reselect-owner");
    const vendor = await createVendor(owner.id);
    const click = await clickFor(code.id);
    const firstSubscription = await createSubscription(vendor.id);
    await capturePlatformReferralAttribution(db, { pricing: PRICING, clickId: click.id, subscriptionId: firstSubscription.id, buyer: { userId: owner.id, vendorId: vendor.id } });
    // The checkout supersedes the unpaid selection before creating the new one.
    await db.vendorSubscription.update({ where: { id: firstSubscription.id }, data: { status: "payment_superseded" } });
    const secondSubscription = await createSubscription(vendor.id);

    // Same click again: no unique-constraint failure, the referral follows the new selection.
    const second = await capturePlatformReferralAttribution(db, { pricing: PRICING, clickId: click.id, subscriptionId: secondSubscription.id, buyer: { userId: owner.id, vendorId: vendor.id } });

    expect(second).toMatchObject({ subscriptionId: secondSubscription.id, clickId: click.id, ownerUserId: referrer.id });
    expect(await db.platformReferralAttribution.findMany({ where: { subscription: { vendorId: vendor.id } }, select: { subscriptionId: true } }))
      .toEqual([{ subscriptionId: secondSubscription.id }]);
  });

  it("records no click, attribution or new commission for a disabled referrer account (m-5)", async () => {
    const referrer = await createUser("held-referrer");
    const { code } = await getOrCreateSelfServePlatformReferralCode(db, { userId: referrer.id });
    const owner = await createUser("held-buyer");
    const vendor = await createVendor(owner.id);
    const click = await clickFor(code.id);
    const subscription = await createSubscription(vendor.id);
    // Attributed while the referrer was active.
    await capturePlatformReferralAttribution(db, { pricing: PRICING, clickId: click.id, subscriptionId: subscription.id, buyer: { userId: owner.id, vendorId: vendor.id } });

    await db.user.update({ where: { id: referrer.id }, data: { status: "held" } });

    await expect(recordPlatformReferralClick(db, { code: code.code, visitorId: randomUUID(), landingPath: "/billing/plans" })).resolves.toBeNull();
    const laterOwner = await createUser("held-later-buyer");
    const laterVendor = await createVendor(laterOwner.id);
    await expect(capturePlatformReferralAttribution(db, { pricing: PRICING,
      clickId: (await clickFor(code.id)).id,
      subscriptionId: (await createSubscription(laterVendor.id)).id,
      buyer: { userId: laterOwner.id, vendorId: laterVendor.id },
    })).resolves.toBeNull();
    const payment = await paidPlatformPayment(vendor.id);
    await expect(accruePlatformReferralCommission(db, {
      vendorId: vendor.id,
      subscriptionId: subscription.id,
      paymentTransactionId: payment.id,
      providerName: "demo",
      eventIdentity: `held-${payment.id}`,
      grossAmountCents: 10_000,
      currency: "TWD",
      occurredAt: new Date(),
      hasRefundedOrder: false,
    })).resolves.toBeNull();
    expect(await db.platformReferralCommission.count({ where: { ownerUserId: referrer.id } })).toBe(0);
  });
});

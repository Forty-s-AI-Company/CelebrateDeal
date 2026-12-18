import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "./db";
import { capturePlatformReferralAttribution } from "./platform-referral";
import { PLATFORM_REFERRAL_DEFAULT_COMMISSION_RATE_BPS } from "./platform-referral-program";
import {
  getOrCreateSelfServePlatformReferralCode,
  loadPlatformReferralDashboard,
  PLATFORM_REFERRAL_CODE_ALPHABET,
  PLATFORM_REFERRAL_CODE_LENGTH,
} from "./platform-referral-self-serve";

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

/** A paid referral with an accrual ledger entry; extra entries model refunds or voided payouts. */
async function createCommission(input: {
  ownerUserId: string;
  code: { id: string; code: string; commissionRateBps: number };
  monthKey: string;
  amountCents: number;
  status?: string;
  extraEntries?: { entryType: string; amountCents: number }[];
  vendorId?: string;
}) {
  const vendorOwner = input.vendorId ? null : await createUser("referred-owner");
  const vendorId = input.vendorId ?? (await createVendor(vendorOwner!.id)).id;
  const subscription = await createSubscription(vendorId);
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
  const transaction = await db.paymentTransaction.create({
    data: { vendorId, providerName: "demo", paymentMode: "platform", grossAmountCents: input.amountCents * 5, currency: "TWD", status: "paid", metadata: { platformSubscriptionId: subscription.id } },
  });
  const commission = await db.platformReferralCommission.create({
    data: {
      ownerUserId: input.ownerUserId,
      vendorId,
      subscriptionId: subscription.id,
      paymentTransactionId: transaction.id,
      codeSnapshot: input.code.code,
      commissionRateBpsSnapshot: input.code.commissionRateBps,
      grossAmountCents: input.amountCents * 5,
      commissionAmountCents: input.amountCents,
      currency: "TWD",
      monthKey: input.monthKey,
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
    expect(first.code).toMatchObject({ commissionRateBps: PLATFORM_REFERRAL_DEFAULT_COMMISSION_RATE_BPS, isActive: true });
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
    expect(dashboard.referredVendorCount).toBe(5);
    expect(dashboard.paidVendorCount).toBe(4);
    expect(dashboard.totals).toEqual({ recorded: 2_000 + 600, processing: 700, paid: 1_500, reversed: 400 + 3_000 });
    expect(dashboard.commissionCount).toBe(5);
    expect(dashboard.rows.map((row) => [row.monthKey, row.status, row.netCents, row.partiallyReversed]).sort()).toEqual([
      ["2026-09", "processing", 700, false],
      ["2026-10", "paid", 1_500, false],
      ["2026-11", "reversed", 0, false],
      ["2026-12", "recorded", 2_000, false],
      ["2026-12", "recorded", 600, true],
    ].sort());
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

  it("shows empty results for a user without a code", async () => {
    const user = await createUser("empty");
    await expect(loadPlatformReferralDashboard(db, user.id)).resolves.toEqual({
      code: null,
      referredVendorCount: 0,
      paidVendorCount: 0,
      totals: { recorded: 0, processing: 0, paid: 0, reversed: 0 },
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
    await expect(capturePlatformReferralAttribution(db, {
      clickId: (await clickFor(code.id)).id,
      subscriptionId: ownSubscription.id,
      buyer: { userId: referrer.id, vendorId: referrerVendor.id },
    })).resolves.toBeNull();

    // 2. Another owner of the referrer's vendor buys with the referrer's link.
    const coOwner = await createUser("co-owner");
    await db.vendorMember.create({ data: { vendorId: referrerVendor.id, userId: coOwner.id, role: "owner", status: "active" } });
    const coOwnerSubscription = await createSubscription(referrerVendor.id);
    await expect(capturePlatformReferralAttribution(db, {
      clickId: (await clickFor(code.id)).id,
      subscriptionId: coOwnerSubscription.id,
      buyer: { userId: coOwner.id, vendorId: referrerVendor.id },
    })).resolves.toBeNull();

    // 3. The referrer is support staff (not owner) of a friend's vendor: the referral counts.
    const friend = await createUser("friend");
    const friendVendor = await createVendor(friend.id);
    await db.vendorMember.create({ data: { vendorId: friendVendor.id, userId: referrer.id, role: "support", status: "active" } });
    const friendSubscription = await createSubscription(friendVendor.id);
    const attribution = await capturePlatformReferralAttribution(db, {
      clickId: (await clickFor(code.id)).id,
      subscriptionId: friendSubscription.id,
      buyer: { userId: friend.id, vendorId: friendVendor.id },
    });

    expect(attribution).toMatchObject({ ownerUserId: referrer.id, subscriptionId: friendSubscription.id, commissionRateBpsSnapshot: 2000 });
    expect(await db.platformReferralAttribution.count({ where: { ownerUserId: referrer.id } })).toBe(1);
    expect(await db.platformReferralAttribution.count({ where: { subscriptionId: { in: [ownSubscription.id, coOwnerSubscription.id] } } })).toBe(0);
  });
});

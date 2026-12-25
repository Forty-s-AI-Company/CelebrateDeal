import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPayingReferredVendors, deleteReferralFixtures } from "@/test/platform-referral-fixtures";
import { getDb } from "./db";
import { ensurePlatformReferralMonths } from "./platform-referral-tier-job";
import { getOrCreateSelfServePlatformReferralCode } from "./platform-referral-self-serve";
import { endPlatformReferralTerms, setPlatformReferralTerms } from "./platform-referral-terms";
import { countPayingReferredVendors, ensurePlatformReferralMonth, readPlatformReferralMonth, selfServeDiscountBpsAt } from "./platform-referral-tier";
import { isRetryableTransactionConflict, runSerializable } from "./serializable-retry";
import { resumePlatformReferralForVendor, stopPlatformReferralForVendor } from "./platform-referral-vendor-stop";

// A21-10 against PostgreSQL: how many referred merchants count, and the one
// stored level per referrer and month. All data is synthetic; the months are
// in the future so that no other test's data belongs to them.
const db = getDb();
const ids = { userIds: [] as string[], vendorIds: [] as string[], planIds: [] as string[] };
const MONTH = "2031-05";
const MONTH_START = new Date("2031-05-01T00:00:00.000Z");
const DAY = 86_400_000;
const before = (days: number, extraMs = 0) => new Date(MONTH_START.getTime() - days * DAY - extraMs);
const inMonth = new Date("2031-05-12T03:00:00.000Z");
let planId: string;

beforeAll(() => { planId = ""; });
afterEach(async () => {
  await deleteReferralFixtures(db, ids);
  planId = "";
});

async function createReferrer() {
  const key = randomUUID();
  const user = await db.user.create({ data: { name: `Tier ${key}`, email: `tier-${key}@example.test`, passwordHash: "synthetic" } });
  ids.userIds.push(user.id);
  await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  return user.id;
}

async function paidPlan() {
  if (!planId) {
    const plan = await db.billingPlan.create({ data: { code: `tier-${randomUUID()}`, name: "Tier plan", monthlyPriceCents: 100_000 } });
    ids.planIds.push(plan.id);
    planId = plan.id;
  }
  return planId;
}

async function payingVendors(ownerUserId: string, count: number, firstPaidAt = before(60)) {
  const rows = await createPayingReferredVendors(db, { ownerUserId, count, firstPaidAt, planId: await paidPlan() });
  ids.vendorIds.push(...rows.map((row) => row.vendorId));
  return rows;
}

const count = async (ownerUserId: string, asOf = MONTH_START) => (await countPayingReferredVendors(db, { ownerUserIds: [ownerUserId], asOf })).get(ownerUserId) ?? 0;
const ensure = (ownerUserId: string, monthKey = MONTH, now = inMonth) => runSerializable(db, (tx) => ensurePlatformReferralMonth(tx, { ownerUserId, monthKey, now }), { attempts: 5, retryOn: isRetryableTransactionConflict });
const storedMonths = (ownerUserId: string) => db.platformReferralMonthlyTier.findMany({ where: { ownerUserId }, orderBy: { monthKey: "asc" } });
const invoice = (vendorId: string, data: { status: string; dueAt: Date | null; totalCents?: number }) => db.invoice.create({
  data: { vendorId, monthKey: "2031-02", invoiceNumber: `INV-${randomUUID()}`, monthlyFeeCents: 100_000, subtotalCents: 100_000, totalCents: 100_000, ...data },
});

describe("which referred merchants count (PostgreSQL)", () => {
  it("counts a merchant only once its first payment is more than 7 days old when the month begins", async () => {
    const owner = await createReferrer();
    await payingVendors(owner, 1, before(7, 1));
    await payingVendors(owner, 1, before(7));
    await payingVendors(owner, 1, before(3));
    expect(await count(owner)).toBe(1);
    // A month later all three are old enough.
    expect(await count(owner, new Date("2031-06-01T00:00:00.000Z"))).toBe(3);
  });

  it("leaves out void and fully reversed commissions, but keeps a partly refunded one", async () => {
    const owner = await createReferrer();
    const [voided, reversed, partly] = await payingVendors(owner, 4);
    await db.platformReferralCommission.update({ where: { id: voided!.commissionId }, data: { status: "void" } });
    const reverse = (row: { commissionId: string; key: string }, amountCents: number) => db.platformReferralCommissionLedgerEntry.create({
      data: { platformReferralCommissionId: row.commissionId, entryType: "refund", amountCents, providerName: "demo", eventIdentity: `refund:${row.key}`, deduplicationKey: `tier-refund:${row.key}`, occurredAt: before(20) },
    });
    await reverse(reversed!, -20_000);
    await reverse(partly!, -19_999);
    expect(await count(owner)).toBe(2);
  });

  it("needs an active subscription to a plan that costs money", async () => {
    const owner = await createReferrer();
    const [ended, free, pending] = await payingVendors(owner, 4);
    const freePlan = await db.billingPlan.create({ data: { code: `tier-free-${randomUUID()}`, name: "Free", monthlyPriceCents: 0 } });
    ids.planIds.push(freePlan.id);
    await db.vendorSubscription.update({ where: { id: ended!.subscriptionId }, data: { status: "ended" } });
    await db.vendorSubscription.update({ where: { id: free!.subscriptionId }, data: { planId: freePlan.id } });
    await db.vendorSubscription.update({ where: { id: pending!.subscriptionId }, data: { status: "pending_payment" } });
    expect(await count(owner)).toBe(1);
  });

  it("leaves out a merchant whose unpaid invoice is more than 30 days past due when the month begins", async () => {
    const owner = await createReferrer();
    const rows = await payingVendors(owner, 7);
    await invoice(rows[0]!.vendorId, { status: "overdue", dueAt: before(30, 1) });
    await invoice(rows[1]!.vendorId, { status: "issued", dueAt: before(45) });
    // None of these keeps a merchant out.
    await invoice(rows[2]!.vendorId, { status: "overdue", dueAt: before(30) });
    await invoice(rows[3]!.vendorId, { status: "paid", dueAt: before(90) });
    await invoice(rows[4]!.vendorId, { status: "overdue", dueAt: before(90), totalCents: 0 });
    await invoice(rows[5]!.vendorId, { status: "issued", dueAt: null });
    expect(await count(owner)).toBe(5);
  });

  it("leaves out a stopped merchant until it is resumed, and one the referrer manages money for", async () => {
    const owner = await createReferrer();
    const rows = await payingVendors(owner, 4);
    await stopPlatformReferralForVendor(db, { vendorId: rows[0]!.vendorId, reason: "分身帳號", actorId: "synthetic-admin", now: before(10) });
    await db.vendorMember.create({ data: { vendorId: rows[1]!.vendorId, userId: owner, role: "accountant", status: "inactive" } });
    await db.vendorMember.create({ data: { vendorId: rows[2]!.vendorId, userId: owner, role: "support", status: "active" } });
    expect(await count(owner)).toBe(2);
    await resumePlatformReferralForVendor(db, { vendorId: rows[0]!.vendorId, actorId: "synthetic-admin", now: before(5) });
    expect(await count(owner)).toBe(3);
  });

  it("counts each referrer's own merchants only, and a merchant once", async () => {
    const [one, two, none] = [await createReferrer(), await createReferrer(), await createReferrer()];
    const [mine] = await payingVendors(one, 2);
    await payingVendors(two, 3);
    // A renewal, a plan change and a second active subscription do not count the merchant again.
    await db.vendorSubscription.create({ data: { vendorId: mine!.vendorId, planId: await paidPlan(), paymentMode: "platform", status: "active" } });
    const counts = await countPayingReferredVendors(db, { ownerUserIds: [one, two, none], asOf: MONTH_START });
    expect([counts.get(one), counts.get(two), counts.get(none)]).toEqual([2, 3, undefined]);
    expect(await countPayingReferredVendors(db, { ownerUserIds: [], asOf: MONTH_START })).toEqual(new Map());
  });
});

describe("the level of a month (PostgreSQL)", () => {
  it("stores the right level on both sides of every boundary", async () => {
    const owner = await createReferrer();
    const months = ["2031-05", "2031-06", "2031-07", "2031-08", "2031-09", "2031-10", "2031-11"];
    const expected = [
      [9, "novice", 500, 2_000], [10, "advanced", 800, 2_200], [29, "advanced", 800, 2_200], [30, "expert", 1_000, 2_500],
      [99, "expert", 1_000, 2_500], [100, "master", 1_000, 3_000],
    ] as const;
    let total = 0;
    for (const [index, [payingVendorCount, tier, discountBps, commissionRateBps]] of expected.entries()) {
      await payingVendors(owner, payingVendorCount - total);
      total = payingVendorCount;
      expect(await ensure(owner, months[index]!)).toMatchObject({ payingVendorCount, tier, discountBps, commissionRateBps, source: "tier" });
    }
    // The level can go down again as well.
    await db.vendorSubscription.updateMany({ where: { vendorId: { in: ids.vendorIds.slice(0, 71) } }, data: { status: "ended" } });
    expect(await ensure(owner, months[6]!)).toMatchObject({ payingVendorCount: 29, tier: "advanced" });
    expect((await storedMonths(owner)).map((row) => row.tier)).toEqual(["novice", "advanced", "advanced", "expert", "expert", "master", "advanced"]);
  });

  it("keeps the stored level for the whole month, whatever changes, and calculates the next month again", async () => {
    const owner = await createReferrer();
    const rows = await payingVendors(owner, 10);
    const first = await ensure(owner);
    expect(first).toMatchObject({ tier: "advanced", calculatedAt: inMonth });
    await db.vendorSubscription.update({ where: { id: rows[0]!.subscriptionId }, data: { status: "ended" } });

    expect(await ensure(owner, MONTH, new Date("2031-05-31T23:59:59.999Z"))).toEqual(first);
    expect(await ensure(owner, "2031-06", new Date("2031-06-01T00:00:00.000Z"))).toMatchObject({ payingVendorCount: 9, tier: "novice" });
    expect(await storedMonths(owner)).toHaveLength(2);
  });

  it("gives the same level on the first and the last day of the month", async () => {
    const owner = await createReferrer();
    // Paid 5 days before the month: never counts for it, however late in the month it is calculated.
    await payingVendors(owner, 10, before(5));
    const onTheLastDay = new Date("2031-05-31T23:00:00.000Z");
    expect(await readPlatformReferralMonth(db, { ownerUserId: owner, monthKey: MONTH, now: MONTH_START })).toMatchObject({ payingVendorCount: 0, tier: "novice" });
    expect(await ensure(owner, MONTH, onTheLastDay)).toMatchObject({ payingVendorCount: 0, tier: "novice" });
  });

  it("does not store anything when a page only reads", async () => {
    const owner = await createReferrer();
    await payingVendors(owner, 10);
    expect(await readPlatformReferralMonth(db, { ownerUserId: owner, monthKey: MONTH, now: inMonth })).toMatchObject({ tier: "advanced", payingVendorCount: 10 });
    expect(await selfServeDiscountBpsAt(db, { ownerUserId: owner, now: inMonth, store: false })).toBe(800);
    expect(await storedMonths(owner)).toEqual([]);
    expect(await selfServeDiscountBpsAt(db, { ownerUserId: owner, now: inMonth, store: true })).toBe(800);
    expect(await storedMonths(owner)).toHaveLength(1);
  });

  it("refuses a month that is not YYYY-MM", async () => {
    const owner = await createReferrer();
    for (const monthKey of ["2031-13", "2031-5", "2031-05-01", ""]) await expect(ensure(owner, monthKey)).rejects.toThrow("月份");
  });

  it("stores one row when payments and the job need the month at the same moment", async () => {
    const owner = await createReferrer();
    await payingVendors(owner, 10);
    const [, ...results] = await Promise.all([
      ensurePlatformReferralMonths(db, { now: inMonth }),
      ...Array.from({ length: 6 }, () => ensure(owner)),
    ]);
    const rows = await storedMonths(owner);
    expect(rows).toHaveLength(1);
    for (const result of results) expect(result).toMatchObject({ tier: "advanced", payingVendorCount: 10, calculatedAt: rows[0]!.calculatedAt });
  });
});

describe("the daily job (PostgreSQL)", () => {
  it("stores the current month for referrers with a referred payment or agreed rates, and nothing the second time", async () => {
    const [paid, agreed, idle] = [await createReferrer(), await createReferrer(), await createReferrer()];
    await payingVendors(paid, 10);
    await setPlatformReferralTerms(db, { ownerUserId: agreed, expectedTermsId: null, discountBps: 1_200, commissionRateBps: 3_300, reason: "合作夥伴", actorId: "synthetic-admin", now: before(3) });

    const first = await ensurePlatformReferralMonths(db, { now: inMonth });
    expect(first.monthKey).toBe(MONTH);
    expect(first.created).toBeGreaterThanOrEqual(2);
    expect(await storedMonths(paid)).toMatchObject([{ monthKey: MONTH, tier: "advanced", source: "tier" }]);
    expect(await storedMonths(agreed)).toMatchObject([{ monthKey: MONTH, tier: "novice", source: "negotiated", discountBps: 1_200, commissionRateBps: 3_300 }]);
    expect(await storedMonths(idle)).toEqual([]);
    expect(await ensurePlatformReferralMonths(db, { now: inMonth })).toMatchObject({ monthKey: MONTH, created: 0, remaining: 0 });
  });

  it("continues where a limited run stopped", async () => {
    const owners = [await createReferrer(), await createReferrer(), await createReferrer()];
    for (const owner of owners) await payingVendors(owner, 1);
    await ensurePlatformReferralMonths(db, { now: new Date("2031-04-12T00:00:00.000Z") });
    // Only this test's referrers are left to do in this month, whatever the database held before.
    const others = await db.platformReferralCommission.groupBy({ by: ["ownerUserId"], where: { kind: "first_payment", ownerUserId: { notIn: owners } } });
    for (const other of others) await ensure(other.ownerUserId, "2031-12");
    const now = new Date("2031-12-10T00:00:00.000Z");
    expect(await ensurePlatformReferralMonths(db, { now, limit: 2 })).toMatchObject({ created: 2, remaining: 1 });
    expect(await ensurePlatformReferralMonths(db, { now, limit: 2 })).toMatchObject({ created: 1, remaining: 0 });
    for (const owner of owners) expect((await storedMonths(owner)).map((row) => row.monthKey)).toContain("2031-12");
  });
});

describe("individually agreed rates (PostgreSQL)", () => {
  const agree = (ownerUserId: string, now: Date, values: { discountBps?: number; commissionRateBps?: number; expectedTermsId?: string | null; reason?: string } = {}) => setPlatformReferralTerms(db, {
    ownerUserId, expectedTermsId: null, discountBps: 1_500, commissionRateBps: 3_500, reason: "重點合作夥伴", actorId: "synthetic-admin", now, ...values,
  });
  const discountAt = (ownerUserId: string, now: Date) => selfServeDiscountBpsAt(db, { ownerUserId, now, store: false });

  it("changes the friends' discount at once and the commission rate from the next month, and back when ended", async () => {
    const owner = await createReferrer();
    expect(await ensure(owner)).toMatchObject({ commissionRateBps: 2_000 });
    const { after } = await agree(owner, inMonth);
    expect(await discountAt(owner, inMonth)).toBe(1_500);
    expect(await ensure(owner)).toMatchObject({ commissionRateBps: 2_000, source: "tier" });

    const june = new Date("2031-06-10T00:00:00.000Z");
    expect(await ensure(owner, "2031-06", june)).toMatchObject({ commissionRateBps: 3_500, discountBps: 1_500, tier: "novice", source: "negotiated" });

    await endPlatformReferralTerms(db, { ownerUserId: owner, expectedTermsId: after.id, reason: "合作結束", actorId: "synthetic-admin", now: june });
    // The discount goes back at once, although June's record still carries the agreed rates.
    expect(await discountAt(owner, june)).toBe(500);
    expect(await ensure(owner, "2031-06", june)).toMatchObject({ commissionRateBps: 3_500 });
    expect(await ensure(owner, "2031-07", new Date("2031-07-01T00:00:00.000Z"))).toMatchObject({ commissionRateBps: 2_000, source: "tier" });
  });

  it("does not apply rates agreed during a month to that month when it is calculated later", async () => {
    const owner = await createReferrer();
    await agree(owner, MONTH_START); // in the month's first moment: not before it
    expect(await ensure(owner, MONTH, inMonth)).toMatchObject({ commissionRateBps: 2_000, source: "tier" });
    expect(await ensure(owner, "2031-06", new Date("2031-06-02T00:00:00.000Z"))).toMatchObject({ commissionRateBps: 3_500, source: "negotiated" });
  });

  it("uses the agreement that was in force when the month began, also when it was replaced since", async () => {
    const owner = await createReferrer();
    const first = await agree(owner, before(20), { commissionRateBps: 2_600, discountBps: 700 });
    const second = await agree(owner, inMonth, { commissionRateBps: 3_100, discountBps: 900, expectedTermsId: first.after.id });
    expect(second.before).toMatchObject({ id: first.after.id, endedAt: null });
    expect(await ensure(owner)).toMatchObject({ commissionRateBps: 2_600, source: "negotiated" });
    expect(await discountAt(owner, inMonth)).toBe(900);
    expect(await ensure(owner, "2031-06", new Date("2031-06-02T00:00:00.000Z"))).toMatchObject({ commissionRateBps: 3_100 });
    // The history keeps both, with who and why.
    expect(await db.platformReferralNegotiatedTerms.findMany({ where: { ownerUserId: owner }, orderBy: { startedAt: "asc" } })).toMatchObject([
      { commissionRateBps: 2_600, activeOwnerUserId: null, endedAt: inMonth, endedById: "synthetic-admin", endReason: "重點合作夥伴" },
      { commissionRateBps: 3_100, activeOwnerUserId: owner, startedAt: inMonth, endedAt: null },
    ]);
  });

  it("refuses values over the limits, a missing reason, a user without a self-serve code and an outdated page", async () => {
    const owner = await createReferrer();
    for (const discountBps of [-1, 1_501, 1.5]) await expect(agree(owner, inMonth, { discountBps })).rejects.toMatchObject({ code: "invalid_discount" });
    for (const commissionRateBps of [0, 99, 3_501]) await expect(agree(owner, inMonth, { commissionRateBps })).rejects.toMatchObject({ code: "invalid_rate" });
    for (const reason of ["", "   ", "長".repeat(501)]) await expect(agree(owner, inMonth, { reason })).rejects.toMatchObject({ code: "invalid_reason" });
    const outsider = await db.user.create({ data: { name: "Outsider", email: `outsider-${randomUUID()}@example.test`, passwordHash: "synthetic" } });
    ids.userIds.push(outsider.id);
    await expect(agree(outsider.id, inMonth)).rejects.toMatchObject({ code: "not_referrer" });

    const { after } = await agree(owner, inMonth);
    await expect(agree(owner, inMonth)).rejects.toMatchObject({ code: "conflict" });
    await expect(agree(owner, inMonth, { expectedTermsId: "another" })).rejects.toMatchObject({ code: "conflict" });
    await expect(endPlatformReferralTerms(db, { ownerUserId: owner, expectedTermsId: "another", reason: "x", actorId: "a", now: inMonth })).rejects.toMatchObject({ code: "conflict" });
    // Another referrer's agreement cannot be ended with this one's id.
    const other = await createReferrer();
    await expect(endPlatformReferralTerms(db, { ownerUserId: other, expectedTermsId: after.id, reason: "x", actorId: "a", now: inMonth })).rejects.toMatchObject({ code: "conflict" });
    expect(await db.platformReferralNegotiatedTerms.count({ where: { ownerUserId: owner } })).toBe(1);
  });

  it("is limited by the database as well", async () => {
    const owner = await createReferrer();
    const row = { ownerUserId: owner, activeOwnerUserId: owner, discountBps: 1_000, commissionRateBps: 2_500, reason: "ok", startedAt: inMonth, createdById: "a" };
    const create = (data: Partial<Prisma.PlatformReferralNegotiatedTermsUncheckedCreateInput>) => db.platformReferralNegotiatedTerms.create({ data: { ...row, ...data } });
    await expect(create({ discountBps: 1_501 })).rejects.toThrow(/discountBps_check/u);
    await expect(create({ discountBps: -1 })).rejects.toThrow(/discountBps_check/u);
    await expect(create({ commissionRateBps: 3_501 })).rejects.toThrow(/commissionRateBps_check/u);
    await expect(create({ commissionRateBps: 0 })).rejects.toThrow(/commissionRateBps_check/u);
    await expect(create({ reason: "  " })).rejects.toThrow(/reason_check/u);
    await expect(create({ activeOwnerUserId: null })).rejects.toThrow(/state_check/u);
    await expect(create({ endedAt: inMonth, endedById: "a", endReason: "x" })).rejects.toThrow(/state_check/u);
    await expect(create({ activeOwnerUserId: null, endedAt: before(1), endedById: "a", endReason: "x" })).rejects.toThrow(/state_check/u);
    await create({});
    await expect(create({})).rejects.toMatchObject({ code: "P2002" });

    const month = { ownerUserId: owner, monthKey: MONTH, payingVendorCount: 0, tier: "novice", discountBps: 500, commissionRateBps: 2_000, source: "tier", calculatedAt: inMonth };
    const createMonth = (data: Partial<typeof month>) => db.platformReferralMonthlyTier.create({ data: { ...month, ...data } });
    await expect(createMonth({ discountBps: 1_501 })).rejects.toThrow(/discountBps_check/u);
    await expect(createMonth({ commissionRateBps: 3_501 })).rejects.toThrow(/commissionRateBps_check/u);
    await expect(createMonth({ monthKey: "2031-13" })).rejects.toThrow(/monthKey_check/u);
    await expect(createMonth({ tier: "gold" })).rejects.toThrow(/tier_check/u);
    await expect(createMonth({ source: "x" })).rejects.toThrow(/source_check/u);
    await expect(createMonth({ payingVendorCount: -1 })).rejects.toThrow(/payingVendorCount_check/u);
    await createMonth({});
    await expect(createMonth({})).rejects.toMatchObject({ code: "P2002" });
  });
});

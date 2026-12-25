import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { generateSettlementForVendor } from "@/lib/billing-cycle";
import { getDb } from "@/lib/db";

// A21-11 (A20-04 review E-1) on real PostgreSQL: the lock used to read the
// ledger twice per commission and once per course share, one after another, in
// a transaction Prisma ends after 5 seconds. A month with about 600
// commissions could therefore never be locked: with 1,000 commissions, or 500
// course sales, both tests failed with P2028. Rows are inserted directly; the
// month is generated and locked by the real code.
const runtime = vi.hoisted(() => ({
  admin: { member: { id: "a21-lock-finance", role: "finance_admin" }, user: { id: "a21-lock-finance" }, session: {} },
}));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: vi.fn(async () => runtime.admin) }));

import { lockSettlementAction } from "@/app/actions";

const db = getDb();
const JULY = "2026-07";
const occurredAt = new Date("2026-07-10T00:00:00.000Z");
const COMMISSIONS = 1_000;
const AFFILIATES = 20;
const COURSE_SALES = 500;

beforeEach(() => { vi.stubEnv("CSRF_SECRET", "synthetic-lock-volume-db-test-secret-0123456789"); });

async function tenant() {
  const suffix = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `Lock volume ${suffix}`, code: `lock-volume-${suffix}`, monthlyPriceCents: 0, transactionFeeRateBps: 0, isActive: false } });
  const vendor = await db.vendor.create({
    data: {
      name: `Lock volume ${suffix}`, slug: `lock-volume-${suffix}`, email: `lock-volume-${suffix}@example.test`,
      subscriptions: { create: { planId: plan.id, paymentMode: "platform", status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } },
    },
  });
  return { vendorId: vendor.id, suffix };
}

/** `count` July commissions spread over the affiliates: 1,000 accrued each, every tenth partly refunded, every hundredth in an open dispute. */
async function commissions(vendorId: string, suffix: string, count: number) {
  const affiliateIds = Array.from({ length: AFFILIATES }, (_, index) => `${suffix}-affiliate-${String(index).padStart(2, "0")}`);
  await db.affiliate.createMany({ data: affiliateIds.map((id, index) => ({ id, vendorId, name: `Affiliate ${index}`, code: id.toUpperCase(), commissionRateBps: 1_000 })) });
  const rows = Array.from({ length: count }, (_, index) => ({
    id: `${suffix}-commission-${index}`, affiliateId: affiliateIds[index % AFFILIATES]!, refunded: index % 10 === 0, disputed: index % 100 === 1,
  }));
  await db.affiliateCommission.createMany({
    data: rows.map(({ id, affiliateId }) => ({
      id, vendorId, affiliateId, monthKey: JULY, deduplicationKey: id, orderAmountCents: 10_000, commissionBaseAmountCents: 10_000, netReferenceAmountCents: 9_000,
      commissionRateBps: 1_000, commissionAmountCents: 1_000, attributedAt: occurredAt,
    })),
  });
  const entry = (id: string, entryType: "accrual" | "refund" | "dispute_opened", amountCents: number, disputeCaseId?: string) => ({
    vendorId, affiliateCommissionId: id, entryType, deduplicationKey: `${id}:${entryType}`, providerName: "synthetic", eventIdentity: `${id}:${entryType}`,
    amountCents, occurredAt, ...(disputeCaseId ? { disputeCaseId } : {}),
  });
  await db.affiliateCommissionLedgerEntry.createMany({ data: rows.map(({ id }) => entry(id, "accrual", 1_000)) });
  await db.affiliateCommissionLedgerEntry.createMany({
    data: rows.flatMap(({ id, refunded, disputed }) => [
      ...(refunded ? [entry(id, "refund", -400)] : []),
      ...(disputed ? [entry(id, "dispute_opened", 0, `case-${id}`)] : []),
    ]),
  });
  const expected = affiliateIds.map((affiliateId) => {
    const own = rows.filter((row) => row.affiliateId === affiliateId);
    return {
      affiliateId, monthKey: JULY, status: "pending", adjustmentAmountCents: 0,
      commissionAmountCents: own.length * 1_000 - own.filter((row) => row.refunded).length * 400,
      heldAmountCents: own.filter((row) => row.disputed).length * 1_000,
      finalAmountCents: own.length * 1_000 - own.filter((row) => row.refunded).length * 400,
      grossSalesAmountCents: own.length * 10_000, netReferenceAmountCents: own.length * 9_000,
    };
  });
  return { rows, expected };
}

/** Paid course orders of July, each with a content owner and a promoter share. */
async function courseSales(vendorId: string, suffix: string) {
  const team = await db.salesTeam.create({ data: { vendorId, name: "Lock team", slug: `lock-${suffix}` } });
  const members: { id: string }[] = [];
  for (const role of ["f", "g"]) {
    const user = await db.user.create({ data: { name: `Lock ${role}`, email: `lock-${role}-${suffix}@example.test`, passwordHash: "synthetic" } });
    const member = await db.vendorMember.create({ data: { vendorId, userId: user.id, role: "partner", status: "active" } });
    members.push(await db.teamMembership.create({ data: { vendorId, teamId: team.id, vendorMemberId: member.id } }));
  }
  const product = await db.product.create({ data: { vendorId, name: "Lock course", slug: `lock-course-${suffix}`, priceCents: 10_000, currency: "TWD", inventory: 1, isActive: true } });
  const payments = Array.from({ length: COURSE_SALES }, (_, index) => `${suffix}-payment-${index}`);
  await db.paymentTransaction.createMany({
    data: payments.map((id) => ({
      id, vendorId, purpose: "buyer_order" as const, providerName: "synthetic", orderNumber: id, paymentMode: "platform",
      grossAmountCents: 10_000, gatewayFeeCents: 300, netAmountCents: 9_700, currency: "TWD", status: "paid", occurredAt,
    })),
  });
  const shares = payments.flatMap((paymentTransactionId) => members.map((member, index) => ({
    id: `${paymentTransactionId}-${index}`, vendorId, paymentTransactionId, productId: product.id, recipientMembershipId: member.id, recipientRole: index === 0 ? "content_owner" : "promoter",
    policyVersion: 1, grossAmountCents: 10_000, shareBps: index === 0 ? 8_000 : 2_000, amountCents: index === 0 ? 8_000 : 2_000, currency: "TWD", deduplicationKey: `${paymentTransactionId}-${index}`,
  })));
  await db.courseCommissionAllocation.createMany({ data: shares });
  await db.courseCommissionLedgerEntry.createMany({
    data: shares.map((share) => ({
      vendorId, courseCommissionAllocationId: share.id, entryType: "accrual" as const, deduplicationKey: `${share.id}:accrual`, providerName: "synthetic",
      eventIdentity: `${share.id}:accrual`, amountCents: share.amountCents, occurredAt,
    })),
  });
  return members.map((member, index) => ({
    recipientMembershipId: member.id, monthKey: JULY, status: "pending", finalAmountCents: COURSE_SALES * (index === 0 ? 8_000 : 2_000),
    commissionAmountCents: COURSE_SALES * (index === 0 ? 8_000 : 2_000), grossSalesAmountCents: COURSE_SALES * 10_000, netReferenceAmountCents: COURSE_SALES * 9_700,
  }));
}

async function lock(vendorId: string) {
  const { settlement } = await generateSettlementForVendor(vendorId, JULY);
  const form = new FormData();
  form.set("id", settlement.id);
  await expect(lockSettlementAction(form)).rejects.toThrow(/^redirect:\/admin\/billing\/settlements$/u);
}

describe("locking a month with many rows (A20-04 E-1)", { timeout: 180_000 }, () => {
  it(`locks ${COMMISSIONS} affiliate commissions into one correct payout per affiliate`, async () => {
    const { vendorId, suffix } = await tenant();
    const { expected } = await commissions(vendorId, suffix, COMMISSIONS);
    const other = await tenant();
    await commissions(other.vendorId, other.suffix, AFFILIATES);

    await lock(vendorId);

    const payouts = await db.affiliatePayout.findMany({ where: { vendorId }, orderBy: { affiliateId: "asc" } });
    expect(payouts).toHaveLength(AFFILIATES);
    expect(payouts).toMatchObject(expected);
    expect(await db.affiliateCommission.count({ where: { vendorId, status: "locked", settledAt: { not: null } } })).toBe(COMMISSIONS);
    // The other merchant's month is still open.
    expect(await db.affiliateCommission.count({ where: { vendorId: other.vendorId, status: "pending" } })).toBe(AFFILIATES);
    expect(await db.affiliatePayout.count({ where: { vendorId: other.vendorId } })).toBe(0);
  });

  it(`locks ${COURSE_SALES} course sales into one correct payout per recipient`, async () => {
    const { vendorId, suffix } = await tenant();
    const expected = await courseSales(vendorId, suffix);

    await lock(vendorId);

    const payouts = await db.coursePayout.findMany({ where: { vendorId }, orderBy: { commissionAmountCents: "desc" } });
    expect(payouts).toHaveLength(2);
    expect(payouts).toMatchObject(expected);
  });
});

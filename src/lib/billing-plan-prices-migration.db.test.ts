import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { BETA_PLAN } from "@/lib/beta-plan";
import { getDb } from "@/lib/db";

/**
 * A22-01: 20261229100000_billing_plan_prices_and_emails over the prices and
 * quotas of before. The database is already migrated, so the statements of the
 * file itself are replayed over old rows, inside a transaction that is rolled back.
 */
const read = (file: string) => readFileSync(path.resolve(__dirname, "../../prisma", file), "utf8");
const MIGRATION = read("migrations/20261229100000_billing_plan_prices_and_emails/migration.sql");
const SEED = read("seed.ts");
const STATEMENTS = MIGRATION.match(/^(?:ALTER TABLE|UPDATE) [\s\S]*?;$/gmu) ?? [];

const db = getDb();
const OLD_DATE = new Date("2026-07-01T00:00:00.000Z");
const RESET_AT = new Date("2027-01-01T00:00:00.000Z");
const unchangedQuota = { includedEvents: 80, includedAffiliates: 30, includedCredits: 20_000 };
const overage = {
  overageCreditCostCents: 2, overflowWatchHourPriceCents: 40_000, overflowEventUnitPriceCents: 40_000,
  overflowAffiliateUnitPriceCents: 30_000, overflowStorageMinutePriceCents: 150,
};
const noFees = { paymentServiceFeeCents: 0, transactionFeeRateBps: 0, affiliateManagementFeeCents: 0 };
const OLD_PLANS = [
  { code: "starter", monthlyPriceCents: 248_000, includedStreamMinutes: 18_000, includedStorageMinutes: 1_200, paymentServiceFeeCents: 49_900, transactionFeeRateBps: 120, affiliateManagementFeeCents: 0, description: "適合個人講師、小型團購主，支援自帶金流並可加購平台金流。" },
  { code: "growth", monthlyPriceCents: 598_000, includedStreamMinutes: 90_000, includedStorageMinutes: 3_000, paymentServiceFeeCents: 99_900, transactionFeeRateBps: 100, affiliateManagementFeeCents: 99_000, description: "平台自己改過的說明" },
  { code: "team-pro", monthlyPriceCents: 1_280_000, includedStreamMinutes: 300_000, includedStorageMinutes: 10_000, paymentServiceFeeCents: 0, transactionFeeRateBps: 80, affiliateManagementFeeCents: 199_000, description: "適合品牌商、高頻賣課團隊與直銷團隊，可客製平台金流與費率。" },
  { code: "beta-growth", monthlyPriceCents: 0, includedStreamMinutes: 90_000, includedStorageMinutes: 3_000, ...noFees, description: BETA_PLAN.description },
];
const NEW_PLANS = {
  starter: { monthlyPriceCents: 298_000, includedStreamMinutes: 18_000, includedStorageMinutes: 1_200, includedEmails: 10_000, description: "適合個人講師、小型團購主，支援自帶金流或平台金流。" },
  growth: { monthlyPriceCents: 798_000, includedStreamMinutes: 60_000, includedStorageMinutes: 3_000, includedEmails: 30_000, description: "平台自己改過的說明" },
  "team-pro": { monthlyPriceCents: 1_780_000, includedStreamMinutes: 140_000, includedStorageMinutes: 6_000, includedEmails: 60_000, description: "適合品牌商、高頻賣課團隊與直銷團隊，內含最高播放與推廣額度。" },
  "beta-growth": { monthlyPriceCents: 0, includedStreamMinutes: 60_000, includedStorageMinutes: 3_000, includedEmails: 30_000, description: BETA_PLAN.description },
} as const;

class Rollback extends Error {}

async function rolledBack(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  await expect(db.$transaction(async (tx) => {
    await work(tx);
    throw new Rollback("rollback");
  }, { timeout: 60_000, maxWait: 10_000 })).rejects.toBeInstanceOf(Rollback);
}

async function replay(tx: Prisma.TransactionClient) {
  const changed: number[] = [];
  for (const statement of STATEMENTS) changed.push(await tx.$executeRawUnsafe(statement));
  return changed;
}

/** The four plans as they were before, plus a staging test plan. */
async function oldPlans(tx: Prisma.TransactionClient) {
  const ids: Record<string, string> = {};
  for (const plan of OLD_PLANS) {
    const data = { name: plan.code, ...unchangedQuota, ...overage, includedEmails: 0, updatedAt: OLD_DATE, ...plan };
    ids[plan.code] = (await tx.billingPlan.upsert({ where: { code: plan.code }, create: data, update: data })).id;
  }
  const test = await tx.billingPlan.create({ data: {
    name: "Growth", code: `a2201-staging-${randomUUID()}`, monthlyPriceCents: 200, includedStreamMinutes: 90_000, includedStorageMinutes: 3_000,
    paymentServiceFeeCents: 99_900, transactionFeeRateBps: 100, affiliateManagementFeeCents: 99_000, isActive: false, description: "synthetic-permit", updatedAt: OLD_DATE,
  } });
  return { ...ids, test: test.id } as Record<keyof typeof NEW_PLANS | "test", string>;
}

async function vendorWithLimit(tx: Prisma.TransactionClient, billingPlanId: string | null, streamMinutesLimit: number, storageMinutesLimit: number, entitlementStatus = "active") {
  const key = randomUUID();
  const vendor = await tx.vendor.create({ data: { name: "A2201", slug: `a2201-${key}`, email: `a2201-${key}@example.test` } });
  await tx.vendorUsageLimit.create({ data: {
    vendorId: vendor.id, billingPlanId, entitlementStatus, streamMinutesLimit, storageMinutesLimit, creditsLimit: 20_000,
    streamMinutesUsed: 70_000, resetAt: RESET_AT, updatedAt: OLD_DATE,
  } });
  return vendor.id;
}

describe("20261229100000_billing_plan_prices_and_emails (PostgreSQL)", () => {
  it("adds one defaulted column and only updates plans and copied limits, limits first, with a lock timeout", () => {
    expect(STATEMENTS.map((statement) => /^(?:ALTER TABLE|UPDATE) "\w+"/u.exec(statement)?.[0])).toEqual([
      'ALTER TABLE "BillingPlan"', 'UPDATE "VendorUsageLimit"', 'UPDATE "BillingPlan"', 'UPDATE "BillingPlan"', 'UPDATE "BillingPlan"',
    ]);
    expect(MIGRATION).toMatch(/set_config\('lock_timeout', '5s', true\)/u);
    expect(MIGRATION.replace(/--.*$/gmu, "")).not.toMatch(/\b(?:DELETE|DROP|TRUNCATE|INSERT)\b|"public"|public\./u);
  });

  it("gives the four plans their new price and quota, and every plan no platform fee, also a test plan whose price stays", async () => {
    await rolledBack(async (tx) => {
      const ids = await oldPlans(tx);
      await replay(tx);
      for (const [code, expected] of Object.entries(NEW_PLANS)) {
        await expect(tx.billingPlan.findUniqueOrThrow({ where: { code } })).resolves.toMatchObject({ ...expected, ...unchangedQuota, ...overage, ...noFees });
      }
      await expect(tx.billingPlan.findUniqueOrThrow({ where: { id: ids.test } })).resolves.toMatchObject({
        monthlyPriceCents: 200, includedStreamMinutes: 90_000, includedStorageMinutes: 3_000, includedEmails: 0, isActive: false, description: "synthetic-permit", ...noFees,
      });
      await expect(tx.billingPlan.count({ where: { OR: [{ paymentServiceFeeCents: { not: 0 } }, { transactionFeeRateBps: { not: 0 } }, { affiliateManagementFeeCents: { not: 0 } }] } })).resolves.toBe(0);
    });
  });

  it("moves a vendor's limit that is still the plan's old quota, and leaves one set by hand, another plan's and the usage alone", async () => {
    await rolledBack(async (tx) => {
      const ids = await oldPlans(tx);
      const cases: [string, [number, number]][] = [
        [await vendorWithLimit(tx, ids.growth, 90_000, 3_000), [60_000, 3_000]],
        [await vendorWithLimit(tx, ids["team-pro"], 300_000, 10_000), [140_000, 6_000]],
        [await vendorWithLimit(tx, ids["beta-growth"], 90_000, 3_000), [60_000, 3_000]],
        [await vendorWithLimit(tx, ids.growth, 90_000, 3_000, "revoked"), [60_000, 3_000]],
        // Each limit on its own.
        [await vendorWithLimit(tx, ids["team-pro"], 500_000, 10_000), [500_000, 6_000]],
      ];
      const untouched: [string, [number, number]][] = [
        [await vendorWithLimit(tx, ids.starter, 18_000, 1_200), [18_000, 1_200]],
        [await vendorWithLimit(tx, ids.growth, 120_000, 5_000), [120_000, 5_000]],
        [await vendorWithLimit(tx, ids.test, 90_000, 3_000), [90_000, 3_000]],
        [await vendorWithLimit(tx, null, 90_000, 3_000), [90_000, 3_000]],
      ];
      await replay(tx);
      const limitOf = (vendorId: string) => tx.vendorUsageLimit.findUniqueOrThrow({ where: { vendorId } });
      for (const [vendorId, [streamMinutesLimit, storageMinutesLimit]] of [...cases, ...untouched]) {
        await expect(limitOf(vendorId)).resolves.toMatchObject({ streamMinutesLimit, storageMinutesLimit, creditsLimit: 20_000, streamMinutesUsed: 70_000, resetAt: RESET_AT });
      }
      expect((await limitOf(cases[3]![0])).entitlementStatus).toBe("revoked");
      for (const [vendorId] of untouched) expect((await limitOf(vendorId)).updatedAt).toEqual(OLD_DATE);
      // A rerun changes nothing.
      expect(await replay(tx)).toEqual([0, 0, 0, 0, 0]);
    });
  });

  it("leaves an issued invoice and a locked settlement of the old prices as they are", async () => {
    await rolledBack(async (tx) => {
      const ids = await oldPlans(tx);
      const vendorId = await vendorWithLimit(tx, ids.growth, 90_000, 3_000);
      await tx.vendorSubscription.create({ data: { vendorId, planId: ids.growth, status: "active" } });
      const fees = { monthlyFeeCents: 598_000, paymentServiceFeeCents: 99_900, affiliateManagementFeeCents: 99_000 };
      const invoice = await tx.invoice.create({ data: { vendorId, monthKey: "2026-11", invoiceNumber: `INV-${randomUUID()}`, ...fees, subtotalCents: 796_900, totalCents: 796_900, status: "issued" } });
      const settlement = await tx.settlement.create({ data: { vendorId, monthKey: "2026-11", ...fees, status: "locked", lockedAt: OLD_DATE } });
      await replay(tx);
      await expect(tx.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).resolves.toEqual(invoice);
      await expect(tx.settlement.findUniqueOrThrow({ where: { id: settlement.id } })).resolves.toEqual(settlement);
    });
  });

  it("ends with the same plans as the seed", () => {
    const { monthlyPriceCents, includedStreamMinutes, includedStorageMinutes, includedEmails } = NEW_PLANS["beta-growth"];
    expect(BETA_PLAN).toMatchObject({ monthlyPriceCents, includedStreamMinutes, includedStorageMinutes, includedEmails, ...noFees });
    for (const code of ["starter", "growth", "team-pro"] as const) {
      const block = new RegExp(`code: "${code}",[\\s\\S]*?\\n  \\},`, "u").exec(SEED)?.[0] ?? "";
      const expected: Record<string, number | string> = { ...NEW_PLANS[code], ...noFees };
      if (code === "growth") {
        // The Growth quota is the shared constant the beta plan is checked with above.
        expect(block).toContain("...GROWTH_PLAN_QUOTA");
        for (const key of ["includedStreamMinutes", "includedStorageMinutes", "includedEmails", "description"]) delete expected[key];
      }
      for (const [key, value] of Object.entries(expected)) expect(block).toContain(`${key}: ${typeof value === "string" ? `"${value}"` : value},`);
    }
  });
});

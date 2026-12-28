import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A21-16 on real PostgreSQL: a stream usage difference that appears after the
// draft was calculated used to be locked in, with the invoice's usage fee.
// Months go through the real job and admin actions, reports through the real
// import and decision; only the clock, session, step-up, CSRF, navigation and
// cache are synthetic.
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/finance-step-up", () => ({
  requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "a2116-finance", role: "finance_admin" }, user: { id: "a2116-finance" }, session: {} })),
}));

import { generateSettlementAction, lockSettlementAction, updateSettlementAdjustmentAction } from "@/app/actions";
import { generateSettlementForVendor, settlementInvoiceBasis, settlementLockBillingError } from "@/lib/billing-cycle";
import { runBillingCycleJob } from "@/lib/billing-cycle-job";
import { getDb } from "@/lib/db";
import { isSettlementMutationConflict, lockSettlement } from "@/lib/settlement-lock";
import { importStreamUsageReconciliation, resolveStreamUsageReconciliation } from "@/lib/stream-usage-reconciliation";

const db = getDb();
const JULY = "2026-07";
const PAGE = "/admin/billing/settlements";
const FEE = 99_900;
/** What the provider's 600 minutes cost: the plan prices every started 100 hours. */
const USAGE_FEE = 2_000;
const actor = { id: "a2116-finance", role: "finance_admin" };

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-05T04:00:00.000Z") }); });
afterEach(() => {
  vi.useRealTimers();
  // Append-only ledgers block deleting the vendors; they stay in the disposable database.
});

/** Later than everything before it, as real reports and generations are. */
const minutesPass = (minutes = 5) => { vi.setSystemTime(Date.now() + minutes * 60_000); };

async function redirectOf(run: () => Promise<unknown>) {
  try {
    await run();
    return "returned";
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message.slice("redirect:".length);
    throw error;
  }
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

async function merchant(label: string) {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `A2116 ${label}`, slug: `a2116-${key}`, email: `a2116-${key}@example.test`, betaFeatureGrants: ["billing"] } });
  return vendor.id;
}

async function billedMerchant(label: string) {
  const vendorId = await merchant(label);
  const key = randomUUID();
  const plan = await db.billingPlan.create({ data: { name: `A2116 ${key}`, code: `a2116-${key}`, monthlyPriceCents: FEE, overflowWatchHourPriceCents: USAGE_FEE, isActive: false } });
  await db.vendorSubscription.create({ data: { vendorId, planId: plan.id, paymentMode: "platform", status: "active", startedAt: new Date("2026-01-01T00:00:00.000Z") } });
  return vendorId;
}

/** A merchant whose July is over, generated and invoiced without any stream usage. */
async function generatedMonth(label: string, { withPlan = true } = {}) {
  const vendorId = await (withPlan ? billedMerchant(label) : merchant(label));
  if (withPlan) {
    await generate(vendorId);
    await expect(invoice(vendorId)).resolves.toMatchObject({ totalCents: FEE, overflowFeeCents: 0 });
  } else {
    await db.settlement.create({ data: { vendorId, monthKey: JULY } });
  }
  minutesPass();
  return vendorId;
}

const generate = (vendorId: string) => redirectOf(() => generateSettlementAction(form({ vendorId, monthKey: JULY })));
const settlement = (vendorId: string) => db.settlement.findUniqueOrThrow({ where: { vendorId_monthKey: { vendorId, monthKey: JULY } } });
const invoice = (vendorId: string) => db.invoice.findFirstOrThrow({ where: { vendorId, monthKey: JULY } });
const lock = async (vendorId: string) => { const { id } = await settlement(vendorId); return redirectOf(() => lockSettlementAction(form({ id }))); };

let reports = 0;
const report = (vendorId: string, providerWatchMinutes: number) => importStreamUsageReconciliation({
  vendorId, provider: "CLOUDFLARE", monthKey: JULY, providerWatchMinutes,
  sourceDigest: createHash("sha256").update(`${vendorId}:${reports += 1}`).digest("hex"),
  capturedAt: new Date("2026-08-01T00:00:00.000Z"), actorId: actor.id, actorLabel: actor.role,
});
async function decide(id: string, resolution: "ACCEPT_INTERNAL" | "ACCEPT_PROVIDER" | "ESCALATED") {
  minutesPass();
  await resolveStreamUsageReconciliation({ id, resolution, note: "Synthetic decision for the lock check.", actorId: actor.id, actorLabel: actor.role });
  minutesPass();
}

const waitsForReconciliation = (vendorId: string) => `${PAGE}?error=stream_reconciliation_required&vendor=${vendorId}&month=${JULY}`;
const waitsForGeneration = async (vendorId: string) => `${PAGE}?error=stream_usage_changed&settlement=${(await settlement(vendorId)).id}`;

describe("locking a month whose stream usage was reconciled after its draft (A21-16)", { timeout: 60_000 }, () => {
  it("refuses while a difference is open and changes nothing; keeping the internal minutes then needs no new draft", async () => {
    const [vendorId, other] = [await generatedMonth("internal kept"), await generatedMonth("unrelated merchant")];
    const { id } = await report(vendorId, 600);
    const draft = await settlement(vendorId);
    await expect(lock(vendorId)).resolves.toBe(waitsForReconciliation(vendorId));
    await expect(settlement(vendorId)).resolves.toEqual(draft);
    // Another merchant's difference is not this one's.
    await expect(lock(other)).resolves.toBe(PAGE);

    await decide(id, "ACCEPT_INTERNAL");
    await expect(lock(vendorId)).resolves.toBe(PAGE);
    await expect(settlement(vendorId)).resolves.toMatchObject({ status: "locked", overflowFeeCents: BigInt(0) });
  });

  it("keeps refusing an escalated difference", async () => {
    const vendorId = await generatedMonth("escalated");
    const { id } = await report(vendorId, 600);
    await decide(id, "ESCALATED");
    await expect(lock(vendorId)).resolves.toBe(waitsForReconciliation(vendorId));
    await expect(settlement(vendorId)).resolves.toMatchObject({ lockedAt: null });
  });

  it("needs the month generated by hand once the provider's minutes were accepted; the job and an adjustment are not enough", async () => {
    const vendorId = await generatedMonth("provider accepted");
    const { id } = await report(vendorId, 600);
    await decide(id, "ACCEPT_PROVIDER");
    await expect(lock(vendorId)).resolves.toBe(await waitsForGeneration(vendorId));

    // The daily job updates the settlement but never an issued invoice (A21-01).
    await runBillingCycleJob(new Date(), { vendorIds: [vendorId] });
    await redirectOf(async () => updateSettlementAdjustmentAction(form({ id: (await settlement(vendorId)).id, adjustmentAmount: "0", adjustmentReason: "synthetic" })));
    await expect(invoice(vendorId)).resolves.toMatchObject({ overflowFeeCents: 0 });
    await expect(lock(vendorId)).resolves.toBe(await waitsForGeneration(vendorId));

    minutesPass();
    await generate(vendorId);
    await expect(invoice(vendorId)).resolves.toMatchObject({ overflowFeeCents: USAGE_FEE, totalCents: FEE + USAGE_FEE });
    await expect(lock(vendorId)).resolves.toBe(PAGE);
    await expect(settlement(vendorId)).resolves.toMatchObject({ status: "locked", overflowFeeCents: BigInt(USAGE_FEE) });
  });

  it("needs it again when a newer report agrees with the internal minutes after the provider's were used", async () => {
    const vendorId = await generatedMonth("provider replaced");
    const { id } = await report(vendorId, 600);
    await decide(id, "ACCEPT_PROVIDER");
    await generate(vendorId);
    minutesPass();
    await expect(report(vendorId, 0)).resolves.toMatchObject({ status: "MATCHED" });
    minutesPass();
    await expect(lock(vendorId)).resolves.toBe(await waitsForGeneration(vendorId));
    await generate(vendorId);
    await expect(invoice(vendorId)).resolves.toMatchObject({ overflowFeeCents: 0, totalCents: FEE });
    await expect(lock(vendorId)).resolves.toBe(PAGE);
  });

  it("locks at once when the daily job first issued the invoice after the provider's minutes were accepted, until a report changes again", async () => {
    // Reports are stamped by the database client, so this one needs the real clock throughout.
    vi.useRealTimers();
    const [vendorId, changed] = [await billedMerchant("decided before the invoice"), await billedMerchant("changed after the invoice")];
    for (const id of [vendorId, changed]) {
      const { id: reportId } = await report(id, 600);
      await resolveStreamUsageReconciliation({ id: reportId, resolution: "ACCEPT_PROVIDER", note: "Synthetic decision for the lock check.", actorId: actor.id, actorLabel: actor.role });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await generateSettlementForVendor(id, JULY, { scheduled: true });
      await expect(invoice(id)).resolves.toMatchObject({ overflowFeeCents: USAGE_FEE, totalCents: FEE + USAGE_FEE });
    }
    await expect(lock(vendorId)).resolves.toBe(PAGE);
    await expect(settlement(vendorId)).resolves.toMatchObject({ status: "locked", overflowFeeCents: BigInt(USAGE_FEE) });

    await expect(report(changed, 0)).resolves.toMatchObject({ status: "MATCHED" });
    await expect(lock(changed)).resolves.toBe(await waitsForGeneration(changed));
  });

  it("names the open difference, not the missing invoice, when the month has no invoice yet", async () => {
    const vendorId = await billedMerchant("no invoice yet");
    await db.settlement.create({ data: { vendorId, monthKey: JULY } });
    await report(vendorId, 600);
    await expect(lock(vendorId)).resolves.toBe(waitsForReconciliation(vendorId));
  });

  it("locks at once when every report agreed, and a month that is never billed whatever its reports say", async () => {
    const matched = await generatedMonth("matched");
    await expect(report(matched, 1)).resolves.toMatchObject({ status: "MATCHED" });
    await expect(lock(matched)).resolves.toBe(PAGE);

    const unbilled = await generatedMonth("no plan", { withPlan: false });
    await report(unbilled, 600);
    await expect(lock(unbilled)).resolves.toBe(PAGE);
  });
});

describe("a difference that appears while the month is being locked (A21-16)", { timeout: 60_000 }, () => {
  /** Lets the test act while another transaction waits at a table this one holds. */
  async function whileHolding(table: "AffiliateCommission" | "AuditLog", start: () => Promise<unknown>, meanwhile: () => Promise<unknown>) {
    let held!: Promise<PromiseSettledResult<unknown>[]>;
    await db.$transaction(async (holder) => {
      await holder.$executeRawUnsafe(`LOCK TABLE "${table}" IN SHARE MODE`);
      held = Promise.allSettled([start()]);
      await vi.waitFor(async () => {
        const [row] = await holder.$queryRaw<[{ waiting: number }]>`SELECT COUNT(*)::int AS "waiting" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row.waiting).toBe(1);
      }, { timeout: 10_000, interval: 20 });
      await meanwhile();
    }, { timeout: 30_000 });
    return (await held)[0]!;
  }

  async function checkedLock(vendorId: string) {
    const draft = await settlement(vendorId);
    const invoiceBasis = await settlementInvoiceBasis(db, draft);
    await expect(settlementLockBillingError(draft)).resolves.toBeNull();
    return { draft, lock: () => lockSettlement(db, { settlement: draft, invoiceBasis, actor }) };
  }

  it("refuses one imported after the checks and before the lock transaction", async () => {
    const vendorId = await generatedMonth("between check and lock");
    const checked = await checkedLock(vendorId);
    await report(vendorId, 600);
    await expect(checked.lock()).rejects.toMatchObject({ name: "SettlementStreamUsageError", code: "stream_reconciliation_required" });
    await expect(settlement(vendorId)).resolves.toEqual(checked.draft);
  });

  it("rolls the lock back when the import commits after the lock's own check", async () => {
    const vendorId = await generatedMonth("import commits first");
    const checked = await checkedLock(vendorId);
    // The lock has read the reports and waits at the commissions it is about to lock.
    const locked = await whileHolding("AffiliateCommission", checked.lock, () => report(vendorId, 600));
    expect(locked.status).toBe("rejected");
    expect(isSettlementMutationConflict((locked as PromiseRejectedResult).reason)).toBe(true);
    await expect(settlement(vendorId)).resolves.toEqual(checked.draft);
    await expect(lock(vendorId)).resolves.toBe(waitsForReconciliation(vendorId));
  });

  it("records that the month was already locked when the lock commits first", async () => {
    const vendorId = await generatedMonth("lock commits first");
    const checked = await checkedLock(vendorId);
    const imported = await whileHolding("AuditLog", () => report(vendorId, 600), checked.lock);
    expect(imported).toMatchObject({ status: "fulfilled", value: { status: "MISMATCH", duplicate: false } });
    await expect(settlement(vendorId)).resolves.toMatchObject({ status: "locked" });
    const audits = await db.auditLog.findMany({ where: { vendorId, action: "import_stream_usage_reconciliation" }, select: { after: true } });
    expect(audits).toEqual([{ after: expect.objectContaining({ settlementLocked: true }) }]);
  });
});

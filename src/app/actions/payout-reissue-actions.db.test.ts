import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptBankAccount, resolveStoredBankAccount } from "@/lib/bank-account";
import { getDb } from "@/lib/db";

// A21-04 on real PostgreSQL: a payout the bank returned is cancelled and paid
// again to the merchant's current account, and the transfer file never holds a
// payout that was already paid. Only session, step-up, CSRF, navigation and
// cache boundaries are synthetic; all rows are synthetic test data.
const runtime = vi.hoisted(() => ({ finance: vi.fn(), redirect: (url: string): never => { throw new Error(`redirect:${url}`); } }));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: runtime.redirect, notFound: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: runtime.finance }));
vi.mock("@/lib/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/auth")>()), requireFinanceAdmin: runtime.finance }));

import { createPayoutBatchAction, updatePayoutItemStatusAction } from "@/app/actions";
import { GET as downloadTransferFile } from "@/app/admin/billing/payouts/[id]/csv/route";
import AdminBillingPayoutsPage from "@/app/admin/billing/payouts/page";
import { cancelFailedPayoutItemAction } from "./payout-reissue-actions";

const db = getDb();
const PAYOUTS = "/admin/billing/payouts";
const actor = { id: "a21-04-finance", role: "finance_admin" };
const monthKey = "2093-04";
const vendorIds: string[] = [];

beforeEach(() => {
  runtime.finance.mockReset();
  runtime.finance.mockResolvedValue({ member: actor, user: { id: actor.id }, session: {} });
});

afterEach(async () => {
  const ids = vendorIds.splice(0);
  const batches = await db.payoutBatch.findMany({ where: { items: { some: { vendorId: { in: ids } } } }, select: { id: true } });
  await db.payoutBatch.deleteMany({ where: { id: { in: batches.map((batch) => batch.id) } } });
  await db.auditLog.deleteMany({ where: { actorId: actor.id } });
  await db.vendor.deleteMany({ where: { id: { in: ids } } });
});

/** Where the action or route sends the operator; the complete URL. */
async function outcome(run: () => Promise<unknown>) {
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

const account = (accountNumber: string) => ({ accountName: "合成商家", bankCode: "812", accountNumber });

async function setPayoutAccount(vendorId: string, accountNumber: string) {
  const data = {
    status: "active", bankAccountEncrypted: encryptBankAccount(account(accountNumber), vendorId),
    bankAccountLegacyName: "合＊＊＊", bankCodeLegacy: "812", bankAccountLegacyNumber: `****${accountNumber.slice(-4)}`,
  };
  const existing = await db.paymentAccount.findFirst({ where: { vendorId } });
  if (existing) await db.paymentAccount.update({ where: { id: existing.id }, data });
  else await db.paymentAccount.create({ data: { vendorId, mode: "platform", providerName: "synthetic", accountLabel: "合成出款帳戶", ...data } });
}

/** One merchant with a payout account and one locked settlement. */
async function merchant(accountNumber: string, amountCents: number) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `A21-04 synthetic ${suffix.slice(0, 8)}`, slug: `a21-04-${suffix}`, email: `a21-04-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  await setPayoutAccount(vendor.id, accountNumber);
  const settlement = await db.settlement.create({
    data: { vendorId: vendor.id, monthKey, status: "locked", lockedAt: new Date("2093-05-01T00:00:00.000Z"), lockedBy: actor.id, payoutableAmountCents: amountCents, finalPayoutAmountCents: amountCents },
  });
  return { vendor, settlement, accountNumber, amountCents };
}
type Merchant = Awaited<ReturnType<typeof merchant>>;

async function createBatch(merchants: Merchant[]) {
  const data = new FormData();
  for (const { settlement } of merchants) data.append("settlementIds", settlement.id);
  return outcome(() => createPayoutBatchAction(data));
}

const liveItem = (m: Merchant) => db.payoutItem.findFirstOrThrow({ where: { vendorId: m.vendor.id, settlementId: m.settlement.id } });
const mark = (id: string, status: "paid" | "failed" | "retrying") => outcome(() => updatePayoutItemStatusAction(form({
  id, status, ...(status === "paid" ? { outcomeReference: `bank-${randomUUID()}` } : {}), ...(status === "failed" ? { failReason: "帳號錯誤，銀行退回" } : {}),
})));
const cancelForm = (id: string, values: Record<string, string> = {}) => form({ id, reason: "商家已更正帳戶", bankReturnConfirmed: "on", ...values });
const cancel = (id: string, values: Record<string, string> = {}) => outcome(() => cancelFailedPayoutItemAction(cancelForm(id, values)));
const download = (batchId: string) => downloadTransferFile(new Request("https://app.example.test/csv"), { params: Promise.resolve({ id: batchId }) });

/** A batch of these merchants with each item at the given status, through the real actions. */
async function batchWith(states: Array<[Merchant, "pending" | "paid" | "failed" | "retrying"]>) {
  expect(await createBatch(states.map(([m]) => m))).toBe(PAYOUTS);
  const items = [];
  for (const [m, status] of states) {
    const { id } = await liveItem(m);
    for (const step of status === "pending" ? [] : status === "retrying" ? ["failed", "retrying"] as const : [status]) expect(await mark(id, step)).toBe(PAYOUTS);
    items.push(await db.payoutItem.findUniqueOrThrow({ where: { id } }));
  }
  return { batchId: items[0]!.payoutBatchId, items };
}

/** Everything a cancel may write, for "nothing changed" checks. */
async function snapshot() {
  const where = { vendorId: { in: vendorIds } };
  const orderBy = { id: "asc" as const };
  return JSON.stringify([
    await db.payoutItem.findMany({ where, orderBy }),
    await db.settlement.findMany({ where, orderBy }),
    await db.payoutBatch.findMany({ where: { items: { some: where } }, orderBy }),
    await db.auditLog.count({ where: { action: "cancel_failed_payout_item", actorId: actor.id } }),
  ], (_key, value) => (typeof value === "bigint" ? value.toString() : value));
}

describe("bank transfer file (A21-04)", () => {
  it("contains only items still to be paid and audits exactly those", async () => {
    const [paid, failed, retrying, pending] = [await merchant("10000001", 1_000), await merchant("10000002", 2_000), await merchant("10000003", 3_000), await merchant("10000004", 4_000)];
    const { batchId, items } = await batchWith([[paid, "paid"], [failed, "failed"], [retrying, "retrying"], [pending, "pending"]]);

    const response = await download(batchId);
    const csv = await response.text();

    expect(response.status).toBe(200);
    const lines = csv.split("\n").slice(1).sort();
    expect(lines.map((line) => line.split(",")[4])).toEqual(expect.arrayContaining(['"10000003"', '"10000004"']));
    expect(lines).toHaveLength(2);
    for (const missing of [paid, failed]) expect(csv).not.toContain(missing.accountNumber);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "download_payout_csv", targetId: batchId } });
    expect(audit).toMatchObject({ actorId: actor.id, targetType: "PayoutBatch", after: { itemCount: 2, totalAmountCents: 7_000 } });
    expect([...(audit.after as { itemIds: string[] }).itemIds].sort()).toEqual([items[2]!.id, items[3]!.id].sort());
  });

  it("produces no file and no audit row when nothing is left to transfer", async () => {
    const [paid, failed] = [await merchant("10000005", 1_000), await merchant("10000006", 2_000)];
    const { batchId } = await batchWith([[paid, "paid"], [failed, "failed"]]);

    await expect(outcome(() => download(batchId))).resolves.toBe(`${PAYOUTS}?error=nothing_to_transfer`);
    expect(await db.auditLog.count({ where: { action: "download_payout_csv", targetId: batchId } })).toBe(0);
    expect((await download("unknown-batch")).status).toBe(404);
  });
});

describe("cancelFailedPayoutItemAction (A21-04)", () => {
  it("cancels the returned payout and pays it again to the merchant's new account, never the paid one", async () => {
    const [paid, returned] = [await merchant("20000001", 1_000), await merchant("20000002", 2_500)];
    const { batchId, items: [, returnedItem] } = await batchWith([[paid, "paid"], [returned, "failed"]]);
    // The merchant corrects the account; the item keeps the account it was sent to.
    await setPayoutAccount(returned.vendor.id, "29999999");
    expect(await createBatch([returned])).toBe(`${PAYOUTS}?error=no_locked`);

    expect(await cancel(returnedItem!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);

    const cancelled = await db.payoutItem.findUniqueOrThrow({ where: { id: returnedItem!.id } });
    expect(cancelled).toEqual({
      ...returnedItem!, status: "cancelled", settlementId: null, updatedAt: cancelled.updatedAt,
      failReason: `原 ${monthKey} 月結（${returned.settlement.id}）已取消出款\n銀行退回原因：帳號錯誤，銀行退回\n取消原因：商家已更正帳戶`,
    });
    expect(await db.settlement.findUniqueOrThrow({ where: { id: returned.settlement.id } }))
      .toEqual({ ...returned.settlement, updatedAt: expect.any(Date) });
    // The old batch is what was really paid.
    expect(await db.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).toMatchObject({ status: "completed", totalCount: 1, totalAmountCents: BigInt(1_000), executedAt: expect.any(Date) });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "cancel_failed_payout_item", targetId: returnedItem!.id } });
    expect(audit).toMatchObject({
      vendorId: returned.vendor.id, actorId: actor.id, actorLabel: actor.role, targetType: "PayoutItem",
      before: { item: { status: "failed", settlementId: returned.settlement.id, payoutAmountCents: 2_500 }, batch: { status: "failed", totalCount: 2, totalAmountCents: 3_500 } },
      after: { status: "cancelled", reason: "商家已更正帳戶", releasedSettlementId: returned.settlement.id, monthKey, payoutAmountCents: 2_500 },
    });
    expect(JSON.stringify(audit)).not.toContain("20000002");
    expect(JSON.stringify(audit)).not.toContain("bankAccountEncrypted");

    // The page still says which month the cancelled item was for.
    const html = renderToStaticMarkup(await AdminBillingPayoutsPage({ searchParams: Promise.resolve({ result: "item_cancelled" }) }));
    expect(html).toContain(`原 ${monthKey} 月結`);
    expect(html).toContain("取消原因：商家已更正帳戶");

    expect(await createBatch([returned])).toBe(PAYOUTS);
    const reissued = await liveItem(returned);
    expect(reissued).toMatchObject({ status: "pending", payoutAmountCents: BigInt(2_500) });
    expect(reissued.payoutBatchId).not.toBe(batchId);
    expect(resolveStoredBankAccount({
      vendorId: reissued.vendorId, bankAccountEncrypted: reissued.bankAccountEncrypted,
      legacyAccountName: reissued.bankAccountDisplayName, legacyBankCode: reissued.bankCodeDisplay, legacyAccountNumber: reissued.bankAccountDisplayNumber,
    })).toMatchObject({ accountNumber: "29999999" });
    const csv = await (await download(reissued.payoutBatchId)).text();
    expect(csv).toContain("29999999");
    for (const old of ["20000001", "20000002"]) expect(csv).not.toContain(old);
    expect(await mark(reissued.id, "paid")).toBe(PAYOUTS);
    expect(await db.settlement.findUniqueOrThrow({ where: { id: returned.settlement.id } })).toMatchObject({ status: "paid", payoutBatchId: reissued.payoutBatchId });
    // The cancelled item stays history: no status form can bring it back.
    for (const status of ["retrying", "paid", "failed"] as const) expect(await mark(cancelled.id, status)).toBe(`${PAYOUTS}?error=invalid_transition`);
  });

  it("cancels only a failed item", async () => {
    const merchants = [await merchant("30000001", 1_000), await merchant("30000002", 1_000), await merchant("30000003", 1_000)];
    const { items } = await batchWith([[merchants[0]!, "pending"], [merchants[1]!, "retrying"], [merchants[2]!, "paid"]]);
    const before = await snapshot();
    for (const item of [...items, { id: "unknown-item" }]) expect(await cancel(item.id)).toBe(`${PAYOUTS}?error=cancel_not_cancellable`);
    expect(await snapshot()).toBe(before);
  });

  it("needs a reason, the bank-return statement and the finance step-up before anything is read or written", async () => {
    const m = await merchant("30000004", 1_000);
    const { items: [item] } = await batchWith([[m, "failed"]]);
    const before = await snapshot();
    for (const values of [{ reason: "" }, { reason: "   " }, { reason: "長".repeat(501) }, { bankReturnConfirmed: "" }, { id: "bad id" }]) {
      expect(await cancel(item!.id, values as Record<string, string>)).toBe(`${PAYOUTS}?error=cancel_input`);
    }
    runtime.finance.mockRejectedValue(new Error("redirect:/mfa/verify?reason=step_up"));
    expect(await cancel(item!.id)).toBe("/mfa/verify?reason=step_up");
    await expect(outcome(() => download(item!.payoutBatchId))).resolves.toBe("/mfa/verify?reason=step_up");
    expect(await snapshot()).toBe(before);
  });

  it("leaves the other merchants of the batch alone and keeps the batch open for them", async () => {
    const [returned, waiting] = [await merchant("30000005", 1_000), await merchant("30000006", 2_000)];
    const { batchId, items: [item, other] } = await batchWith([[returned, "failed"], [waiting, "pending"]]);
    const settlement = await db.settlement.findUniqueOrThrow({ where: { id: waiting.settlement.id } });

    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);

    expect(await db.payoutItem.findUniqueOrThrow({ where: { id: other!.id } })).toEqual(other);
    expect(await db.settlement.findUniqueOrThrow({ where: { id: waiting.settlement.id } })).toEqual(settlement);
    // Nothing failed is left, so the batch is back to where it was before the failure.
    expect(await db.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).toMatchObject({ status: "draft", totalCount: 1, totalAmountCents: BigInt(2_000), executedAt: null });
    expect(await mark(other!.id, "paid")).toBe(PAYOUTS);
    expect(await db.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).toMatchObject({ status: "completed" });
  });

  it("writes nothing when the settlement no longer matches the item", async () => {
    const [m, foreign] = [await merchant("30000007", 1_000), await merchant("30000008", 1_000)];
    const { batchId, items: [item] } = await batchWith([[m, "failed"]]);
    const { batchId: foreignBatchId } = await batchWith([[foreign, "pending"]]);
    for (const [broken, restored] of [
      [{ payoutBatchId: foreignBatchId }, { payoutBatchId: batchId }],
      [{ finalPayoutAmountCents: BigInt(999) }, { finalPayoutAmountCents: BigInt(1_000) }],
      [{ status: "paid", paidAt: new Date() }, { status: "ready_for_payout", paidAt: null }],
    ]) {
      await db.settlement.update({ where: { id: m.settlement.id }, data: broken! });
      const before = await snapshot();
      expect(await cancel(item!.id)).toBe(`${PAYOUTS}?error=cancel_conflict`);
      expect(await snapshot()).toBe(before);
      await db.settlement.update({ where: { id: m.settlement.id }, data: restored! });
    }
    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);
  });

  it("handles batches from before this change: paid and failed together, already exported, and an item without a settlement", async () => {
    const [paid, returned] = [await merchant("40000001", 1_000), await merchant("40000002", 2_000)];
    const exportedAt = new Date("2093-05-02T00:00:00.000Z");
    const batch = await db.payoutBatch.create({ data: { batchNumber: `A2104-${randomUUID()}`, batchDate: exportedAt, exportedAt, status: "failed", totalAmountCents: 3_300, totalCount: 3 } });
    const legacyItem = (m: Merchant, status: string, amount: number, settlementId: string | null) => db.payoutItem.create({
      data: { payoutBatchId: batch.id, vendorId: m.vendor.id, settlementId, status, payoutAmountCents: amount, bankAccountDisplayName: "合＊＊＊", bankCodeDisplay: "812", bankAccountDisplayNumber: "****0001", ...(status === "paid" ? { paidAt: exportedAt } : {}) },
    });
    await legacyItem(paid, "paid", 1_000, paid.settlement.id);
    const failed = await legacyItem(returned, "failed", 2_000, returned.settlement.id);
    const unbound = await legacyItem(returned, "failed", 300, null);
    await db.settlement.update({ where: { id: paid.settlement.id }, data: { status: "paid", paidAt: exportedAt, payoutBatchId: batch.id } });
    await db.settlement.update({ where: { id: returned.settlement.id }, data: { status: "ready_for_payout", payoutBatchId: batch.id } });

    expect(await cancel(unbound.id)).toBe(`${PAYOUTS}?error=cancel_no_settlement`);
    // The bank gave no reason in the old row.
    expect(await cancel(failed.id)).toBe(`${PAYOUTS}?result=item_cancelled`);
    expect((await db.payoutItem.findUniqueOrThrow({ where: { id: failed.id } })).failReason).toContain("銀行退回原因：未記錄");
    expect(await db.payoutBatch.findUniqueOrThrow({ where: { id: batch.id } })).toMatchObject({ status: "failed", totalCount: 2, totalAmountCents: BigInt(1_300) });
    expect(await createBatch([returned])).toBe(PAYOUTS);
    expect(await createBatch([paid])).toBe(`${PAYOUTS}?error=no_locked`);
  });
});

describe("simultaneous requests (A21-04)", () => {
  it("lets one of two cancels win", async () => {
    for (let round = 0; round < 4; round += 1) {
      const m = await merchant(`5000000${round}`, 1_000);
      const { items: [item] } = await batchWith([[m, "failed"]]);
      const results = await Promise.all([cancel(item!.id), cancel(item!.id)]);
      expect(results.filter((url) => url === `${PAYOUTS}?result=item_cancelled`)).toHaveLength(1);
      expect(results.filter((url) => url === `${PAYOUTS}?error=cancel_not_cancellable`)).toHaveLength(1);
      expect(await db.auditLog.count({ where: { action: "cancel_failed_payout_item", targetId: item!.id } })).toBe(1);
    }
  });

  it("lets either the retry or the cancel win, never both", async () => {
    for (let round = 0; round < 6; round += 1) {
      const m = await merchant(`5100000${round}`, 1_000);
      const { items: [item] } = await batchWith([[m, "failed"]]);
      const [retried, cancelled] = await Promise.all([mark(item!.id, "retrying"), cancel(item!.id)]);
      const saved = await db.payoutItem.findUniqueOrThrow({ where: { id: item!.id } });
      const settlement = await db.settlement.findUniqueOrThrow({ where: { id: m.settlement.id } });
      if (saved.status === "retrying") {
        expect([retried, cancelled]).toEqual([PAYOUTS, `${PAYOUTS}?error=cancel_not_cancellable`]);
        expect(settlement).toMatchObject({ status: "ready_for_payout", payoutBatchId: saved.payoutBatchId });
        expect(saved.settlementId).toBe(m.settlement.id);
      } else {
        expect([retried, cancelled]).toEqual([`${PAYOUTS}?error=invalid_transition`, `${PAYOUTS}?result=item_cancelled`]);
        expect(saved).toMatchObject({ status: "cancelled", settlementId: null });
        expect(settlement).toMatchObject({ status: "locked", payoutBatchId: null });
      }
    }
  });

  it("cancels every item of a batch at once and closes the batch as cancelled", async () => {
    const [first, second] = [await merchant("52000001", 1_000), await merchant("52000002", 2_000)];
    const { batchId, items } = await batchWith([[first, "failed"], [second, "failed"]]);
    await expect(Promise.all(items.map((item) => cancel(item.id)))).resolves.toEqual([`${PAYOUTS}?result=item_cancelled`, `${PAYOUTS}?result=item_cancelled`]);
    expect(await db.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).toMatchObject({ status: "cancelled", totalCount: 0, totalAmountCents: BigInt(0), executedAt: null });
  });

  it("puts the released settlement into one new batch only, and the database refuses a second live item", async () => {
    const m = await merchant("53000001", 1_000);
    const { items: [item] } = await batchWith([[m, "failed"]]);
    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);

    const results = await Promise.all([createBatch([m]), createBatch([m])]);
    expect(results.filter((url) => url === PAYOUTS)).toHaveLength(1);
    expect(await createBatch([m])).toBe(`${PAYOUTS}?error=no_locked`);
    const live = await liveItem(m);
    expect(await db.payoutItem.count({ where: { vendorId: m.vendor.id } })).toBe(2);

    // Bypassing the application: the index and the CHECK hold on their own.
    await expect(db.payoutItem.update({ where: { id: item!.id }, data: { settlementId: m.settlement.id } })).rejects.toThrow(/PayoutItem_cancelled_released_check|Unique constraint/u);
    await expect(db.payoutItem.update({ where: { id: live.id }, data: { status: "cancelled" } })).rejects.toThrow(/PayoutItem_cancelled_released_check/u);
    await expect(db.payoutItem.update({ where: { id: item!.id }, data: { status: "failed", settlementId: m.settlement.id } })).rejects.toMatchObject({ code: "P2002" });
  });
});

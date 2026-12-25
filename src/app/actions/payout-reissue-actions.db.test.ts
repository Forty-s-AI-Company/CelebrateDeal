import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptBankAccount, resolveStoredBankAccount } from "@/lib/bank-account";
import { getDb } from "@/lib/db";

// A21-04 on real PostgreSQL: a payout the bank returned is cancelled and paid
// again to the merchant's current account, and the transfer file never holds a
// payout that was already paid. Only session, step-up, CSRF, navigation and
// cache boundaries are synthetic; all rows are synthetic test data.
const runtime = vi.hoisted(() => ({ finance: vi.fn(), csrf: vi.fn(async () => undefined), redirect: (url: string): never => { throw new Error(`redirect:${url}`); } }));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: runtime.redirect, notFound: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: runtime.csrf }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: runtime.finance }));
vi.mock("@/lib/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/auth")>()), requireFinanceAdmin: runtime.finance }));

import { createPayoutBatchAction, markPayoutBatchExportedAction, updatePayoutItemStatusAction } from "@/app/actions";
import { GET as downloadTransferFile } from "@/app/admin/billing/payouts/[id]/csv/route";
import AdminBillingPayoutsPage from "@/app/admin/billing/payouts/page";
import AdminBillingSettlementsPage from "@/app/admin/billing/settlements/page";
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

async function createBatch(merchants: Merchant[], values: Record<string, string> = {}) {
  const data = form(values);
  for (const { settlement } of merchants) data.append("settlementIds", settlement.id);
  return outcome(() => createPayoutBatchAction(data));
}

const liveItem = (m: Merchant) => db.payoutItem.findFirstOrThrow({ where: { vendorId: m.vendor.id, settlementId: m.settlement.id } });
const mark = (id: string, status: "paid" | "failed" | "retrying") => outcome(() => updatePayoutItemStatusAction(form({
  id, status, ...(status === "paid" ? { outcomeReference: `bank-${randomUUID()}` } : {}), ...(status === "failed" ? { failReason: "帳號錯誤，銀行退回" } : {}),
})));
const cancelForm = (id: string, values: Record<string, string> = {}) => form({ id, reason: "商家已更正帳戶", bankReturnConfirmed: "on", ...values });
const cancel = (id: string, values: Record<string, string> = {}) => outcome(() => cancelFailedPayoutItemAction(cancelForm(id, values)));

const csvPath = (batchId: string) => `${PAYOUTS}/${batchId}/csv`;
const get = (path: string) => downloadTransferFile(new Request(`https://app.example.test${path}`), { params: Promise.resolve({ id: path.split("/").at(-2)! }) });
const pageHtml = async (searchParams: Record<string, string> = {}) => renderToStaticMarkup(await AdminBillingPayoutsPage({ searchParams: Promise.resolve(searchParams) }));

/** What the batch page offers for this batch now: its card, the default download link and the confirmed full download. */
async function offered(batchId: string) {
  const card = (await pageHtml()).split('<section id="batch-').find((part) => part.startsWith(`${batchId}"`)) ?? "";
  const seen = new RegExp(`href="(${csvPath(batchId)}\\?seen=[0-9a-f]+)"`, "u").exec(card)?.[1];
  const confirm = /name="confirm"[^>]* value="([0-9a-f]+)"/u.exec(card)?.[1];
  return { card, needed: seen, all: confirm ? `${csvPath(batchId)}?scope=all&confirm=${confirm}` : undefined };
}
/** The default download, as an operator who just opened the page starts it. */
const download = async (batchId: string) => get((await offered(batchId)).needed ?? csvPath(batchId));
const accountsIn = async (response: Response) => (await response.text()).split("\n").slice(1).map((line) => line.split(",")[4]!.replaceAll('"', "")).sort();
const downloadAudits = (batchId: string) => db.auditLog.findMany({ where: { action: "download_payout_csv", targetId: batchId }, orderBy: { createdAt: "asc" } });
const back = (error: string, batchId: string) => `${PAYOUTS}?error=${error}&batch=${batchId}#batch-${batchId}`;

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
    // `attempt` is the item's retry count: the same item sent again after a bank return is a new attempt.
    expect((audit.after as { items: unknown[] }).items).toEqual(expect.arrayContaining([{ id: items[2]!.id, attempt: 1 }, { id: items[3]!.id, attempt: 0 }]));
    expect(JSON.stringify(audit)).not.toMatch(/1000000[34]/u);
  });

  it("produces no file and no audit row when nothing is left to transfer", async () => {
    const [paid, failed] = [await merchant("10000005", 1_000), await merchant("10000006", 2_000)];
    const { batchId } = await batchWith([[paid, "paid"], [failed, "failed"]]);

    await expect(outcome(() => download(batchId))).resolves.toBe(back("nothing_to_transfer", batchId));
    expect(await db.auditLog.count({ where: { action: "download_payout_csv", targetId: batchId } })).toBe(0);
    expect((await download("unknown-batch")).status).toBe(404);
  });

  it("downloads only the returned payout again, and the rest of the batch only after a confirmation that names it", async () => {
    const [returned, paid, waiting] = [await merchant("11000001", 1_000), await merchant("11000002", 2_000), await merchant("11000003", 4_000)];
    const { batchId, items } = await batchWith([[returned, "pending"], [paid, "pending"], [waiting, "pending"]]);
    const first = await offered(batchId);
    expect(first.card).toContain("還沒有下載過匯款檔");
    expect(first.all).toBeUndefined();
    expect(await accountsIn(await get(first.needed!))).toEqual(["11000001", "11000002", "11000003"]);
    // The file is at the bank: one paid, one returned and retried, one without a result yet.
    expect(await mark(items[1]!.id, "paid")).toBe(PAYOUTS);
    for (const step of ["failed", "retrying"] as const) expect(await mark(items[0]!.id, step)).toBe(PAYOUTS);

    const second = await offered(batchId);
    expect(second.card).toMatch(/上次下載：.*（3 筆，NT\$70）/u);
    expect(second.card).toContain("下載需要再匯的項目（1 筆）");
    expect(second.card).toContain(`${returned.vendor.name} ${monthKey}（銀行退回後第 1 次重匯）`);
    expect(second.card).toContain(`${waiting.vendor.name} ${monthKey}`);
    // Without the confirmation there is no file and no audit row, whatever the address says.
    for (const query of ["", "?scope=all", `?scope=all&confirm=`, `?scope=all&confirm=${"0".repeat(32)}`, second.needed!.replace(csvPath(batchId), "").replace("?", "?scope=all&")]) {
      const expected = query === "" ? "download_changed" : "confirm_repeat";
      expect(await outcome(() => get(`${csvPath(batchId)}${query}`))).toBe(back(expected, batchId));
    }
    expect(await downloadAudits(batchId)).toHaveLength(1);
    const refused = await pageHtml({ error: "confirm_repeat", batch: batchId });
    expect(refused.slice(refused.indexOf('role="alert"'), refused.indexOf("<section"))).toContain(`${waiting.vendor.name} ${monthKey}`);

    // The default file: the returned payout only.
    expect(await accountsIn(await get(second.needed!))).toEqual(["11000001"]);
    // Nothing is new now, so there is no default download left, and the old link no longer works.
    const third = await offered(batchId);
    expect(third.needed).toBeUndefined();
    expect(await outcome(() => get(second.needed!))).toBe(back("already_downloaded", batchId));
    // The confirmed full file: both, and the audit says what was repeated and confirmed.
    expect(await accountsIn(await get(third.all!))).toEqual(["11000001", "11000003"]);
    expect((await downloadAudits(batchId)).map((row) => row.after)).toMatchObject([
      { scope: "needed", itemCount: 3, totalAmountCents: 7_000, repeatConfirmed: false, repeatedItemIds: [] },
      { scope: "needed", itemCount: 1, totalAmountCents: 1_000, repeatConfirmed: false, repeatedItemIds: [] },
      { scope: "all", itemCount: 2, totalAmountCents: 5_000, repeatConfirmed: true, repeatedItemIds: expect.arrayContaining([items[0]!.id, items[2]!.id]) },
    ]);
  });

  it("asks again when the list or the last download changed after the page was opened", async () => {
    const [a, b] = [await merchant("12000001", 1_000), await merchant("12000002", 2_000)];
    const { batchId, items } = await batchWith([[a, "pending"], [b, "pending"]]);
    const before = await offered(batchId);
    // The list changed: one of the two was marked paid meanwhile.
    expect(await mark(items[0]!.id, "paid")).toBe(PAYOUTS);
    expect(await outcome(() => get(before.needed!))).toBe(back("download_changed", batchId));
    expect(await accountsIn(await download(batchId))).toEqual(["12000002"]);

    // The same list, but a confirmation is good for one download only.
    const { all } = await offered(batchId);
    expect(await accountsIn(await get(all!))).toEqual(["12000002"]);
    expect(await outcome(() => get(all!))).toBe(back("confirm_repeat", batchId));
    const stale = (await offered(batchId)).all!;
    for (const step of ["failed", "retrying"] as const) expect(await mark(items[1]!.id, step)).toBe(PAYOUTS);
    expect(await outcome(() => get(stale))).toBe(back("confirm_repeat", batchId));
    expect(await downloadAudits(batchId)).toHaveLength(2);
  });

  it("gives one of two simultaneous downloads the file and shows the other one the reminder", async () => {
    for (let round = 0; round < 6; round += 1) {
      const m = await merchant(`1300000${round}`, 1_000);
      const { batchId } = await batchWith([[m, "pending"]]);
      for (const [kind, error] of [["needed", "already_downloaded"], ["all", "confirm_repeat"]] as const) {
        const path = (await offered(batchId))[kind]!;
        const results = await Promise.all([outcome(async () => { expect((await get(path)).status).toBe(200); }), outcome(async () => { expect((await get(path)).status).toBe(200); })]);
        expect(results.sort()).toEqual([back(error, batchId), "returned"].sort());
      }
      expect(await downloadAudits(batchId)).toHaveLength(2);
    }
  });

  it("treats a download from before this change, which named no items, as the whole batch", async () => {
    const [old, retried] = [await merchant("14000001", 1_000), await merchant("14000002", 2_000)];
    const { batchId, items } = await batchWith([[old, "pending"], [retried, "pending"]]);
    await db.auditLog.create({ data: { actorId: actor.id, actorLabel: actor.role, action: "download_payout_csv", targetType: "PayoutBatch", targetId: batchId, after: { batchNumber: "old", itemCount: 2 } } });
    expect((await offered(batchId)).needed).toBeUndefined();
    for (const step of ["failed", "retrying"] as const) expect(await mark(items[1]!.id, step)).toBe(PAYOUTS);

    const now = await offered(batchId);
    expect(now.card).toContain("（2 筆，金額未記錄）");
    expect(await accountsIn(await get(now.needed!))).toEqual(["14000002"]);
  });

  it("never lets a download of another batch count, and keeps each batch's confirmation to itself", async () => {
    const [a, b] = [await merchant("15000001", 1_000), await merchant("15000002", 1_000)];
    const { batchId: first } = await batchWith([[a, "pending"]]);
    const { batchId: second } = await batchWith([[b, "pending"]]);
    expect((await download(first)).status).toBe(200);
    const { all } = await offered(first);
    expect(await outcome(() => get(`${csvPath(second)}${all!.slice(all!.indexOf("?"))}`))).toBe(back("confirm_repeat", second));
    expect(await accountsIn(await download(second))).toEqual(["15000002"]);
  });
});

describe("paying a returned settlement again without a new account (A21-04)", () => {
  const SETTLEMENTS = "/admin/billing/settlements";
  const settlementCard = async (m: Merchant) => {
    const html = renderToStaticMarkup(await AdminBillingSettlementsPage({ searchParams: Promise.resolve({}) }));
    return html.split(`${m.vendor.name} · ${monthKey}`).at(-1)!.split(" · 2093-")[0]!;
  };
  const confirmValue = (card: string) => /name="returnedAccountConfirmed"[^>]* value="([^"]+)"/u.exec(card)?.[1];

  it("warns and needs a confirmation, which is bound to the returned payout", async () => {
    const [returned, foreign] = [await merchant("16000001", 1_000), await merchant("16000002", 1_000)];
    const { items: [item, foreignItem] } = await batchWith([[returned, "failed"], [foreign, "failed"]]);
    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);
    expect(await cancel(foreignItem!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);

    const card = await settlementCard(returned);
    expect(card).toContain("出款帳戶和上次被銀行退回的一樣");
    expect(card).toContain("帳號錯誤，銀行退回");
    expect(card).not.toContain("16000001");
    expect(confirmValue(card)).toBe(item!.id);

    const before = await snapshot();
    for (const values of [{}, { returnedAccountConfirmed: "on" }, { returnedAccountConfirmed: foreignItem!.id }] as Array<Record<string, string>>) {
      expect(await createBatch([returned], values)).toBe(`${SETTLEMENTS}?error=returned_account`);
    }
    // One confirmation does not cover the other merchant of the same request.
    expect(await createBatch([returned, foreign], { returnedAccountConfirmed: item!.id })).toBe(`${SETTLEMENTS}?error=returned_account`);
    expect(await snapshot()).toBe(before);
    expect(await createBatch([returned], { returnedAccountConfirmed: item!.id })).toBe(PAYOUTS);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "create_payout_batch", actorId: actor.id }, orderBy: { createdAt: "desc" } });
    expect(audit.after).toMatchObject({ returnedAccountConfirmed: [item!.id] });
  });

  it("does not ask once the account changed, or once that account was paid again", async () => {
    const m = await merchant("17000001", 1_000);
    const { items: [item] } = await batchWith([[m, "failed"]]);
    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);
    // Same last four digits and bank: only the full number tells them apart.
    await setPayoutAccount(m.vendor.id, "97000001");
    expect(confirmValue(await settlementCard(m))).toBeUndefined();
    await setPayoutAccount(m.vendor.id, "17000001");
    expect(await createBatch([m])).toBe(`${SETTLEMENTS}?error=returned_account`);
    expect(await createBatch([m], { returnedAccountConfirmed: item!.id })).toBe(PAYOUTS);
    expect(await mark((await liveItem(m)).id, "paid")).toBe(PAYOUTS);

    const next = await db.settlement.create({ data: { vendorId: m.vendor.id, monthKey: "2093-05", status: "locked", lockedAt: new Date("2093-06-01T00:00:00.000Z"), lockedBy: actor.id, payoutableAmountCents: 500, finalPayoutAmountCents: 500 } });
    expect(await createBatch([{ ...m, settlement: next }])).toBe(PAYOUTS);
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
    for (const values of [{ reason: "" }, { reason: "   " }, { reason: "長".repeat(501) }, { bankReturnConfirmed: "" }, { id: "bad id" }] as Array<Record<string, string>>) {
      expect(await cancel(item!.id, values)).toBe(`${PAYOUTS}?error=cancel_input`);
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

  it("keeps an exported batch exported while another item still waits", async () => {
    const [returned, waiting] = [await merchant("30000009", 1_000), await merchant("30000010", 2_000)];
    const { batchId, items: [item] } = await batchWith([[returned, "pending"], [waiting, "pending"]]);
    expect(await outcome(() => markPayoutBatchExportedAction(form({ id: batchId })))).toBe(PAYOUTS);
    const { exportedAt } = await db.payoutBatch.findUniqueOrThrow({ where: { id: batchId } });
    expect(await mark(item!.id, "failed")).toBe(PAYOUTS);
    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);
    expect(await db.payoutBatch.findUniqueOrThrow({ where: { id: batchId } })).toMatchObject({ status: "exported", exportedAt, totalCount: 1 });
  });

  it("reads and writes nothing when the CSRF check refuses the form", async () => {
    const m = await merchant("30000011", 1_000);
    const { items: [item] } = await batchWith([[m, "failed"]]);
    const before = await snapshot();
    runtime.finance.mockClear();
    runtime.csrf.mockRejectedValueOnce(new Error("synthetic CSRF refusal"));
    const reads = vi.spyOn(db, "$transaction");
    await expect(cancel(item!.id)).rejects.toThrow("synthetic CSRF refusal");
    expect(runtime.finance).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(await snapshot()).toBe(before);
  });

  it("audits at most the last four digits of an account stored before encryption", async () => {
    const m = await merchant("30000012", 1_000);
    const { items: [item] } = await batchWith([[m, "failed"]]);
    await db.payoutItem.update({ where: { id: item!.id }, data: { bankAccountEncrypted: null, bankAccountDisplayName: "合成商家", bankAccountDisplayNumber: "30000012" } });
    expect(await cancel(item!.id)).toBe(`${PAYOUTS}?result=item_cancelled`);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "cancel_failed_payout_item", targetId: item!.id } });
    expect(audit.before).toMatchObject({ item: { bankAccountDisplayNumber: "****0012" } });
    expect(JSON.stringify(audit)).not.toContain("30000012");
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
    expect(await createBatch([returned], { returnedAccountConfirmed: failed.id })).toBe(PAYOUTS);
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

    const confirmed = { returnedAccountConfirmed: item!.id };
    const results = await Promise.all([createBatch([m], confirmed), createBatch([m], confirmed)]);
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

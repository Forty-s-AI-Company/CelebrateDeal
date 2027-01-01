import Link from "next/link";
import { Banknote, Calculator, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react";
import {
  approveSettlementAdjustmentAction,
  createPayoutBatchAction,
  generateSettlementAction,
  lockSettlementAction,
  rejectSettlementAdjustmentAction,
  updateSettlementAdjustmentAction,
} from "@/app/actions";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { LateSettlementPaymentsNote } from "@/components/late-settlement-payments-note";
import { MonthsWithoutSettlement } from "@/components/months-without-settlement";
import { OpenInvoiceDifferences } from "@/components/open-invoice-differences";
import { PlanFeePrepaidNote } from "@/components/plan-fee-prepaid-note";
import { DuplicateMonthInvoices, OverdueAffiliateCommissions } from "@/components/settlement-attention-lists";
import { Badge, Card, PageHeader, SubmitButton } from "@/components/ui";
import { requireFinanceAdmin } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { RETURNED_ACCOUNT_CONFIRMED_FIELD, returnedPayoutAccounts } from "@/lib/payout-returned-account";
import { readLateSettlementPayments } from "@/lib/late-settlement-payments";
import { readDuplicateMonthInvoices, readOpenInvoiceDifferences, type OpenInvoiceDifference } from "@/lib/invoice-amount-differences";
import { readOverdueAffiliateCommissions } from "@/lib/overdue-affiliate-commissions";
import { ledgerRowToNumbers } from "@/lib/ledger-cents";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { planFeePrepaidReader } from "@/lib/plan-fee-month";
import { financeSecondApprovalThresholdCents } from "@/lib/settlement-adjustment";
import { readMonthsWithoutSettlement } from "@/lib/settlement-money";
import { OPEN_OVERSOLD_LOCK_SCAN_LIMIT, openCarrySourceMonths, oversoldRefundsBlockingLock, settlementMonthEnded } from "@/lib/settlement-period";

function currentMonthKey() {
  return new Date().toISOString().slice(0, 7);
}

function statusTone(status: string) {
  if (status === "paid" || status === "locked") return "green" as const;
  if (status === "ready_for_payout" || status === "reviewing") return "blue" as const;
  if (status === "failed") return "orange" as const;
  return "gray" as const;
}

const settlementErrorMessages: Record<string, string> = {
  conflict: "月結資料已被其他操作更新，請重新整理後再試一次。",
  invalid_payout_account: "無法建立出款批次：每個商家都必須恰好設定一筆有效的平台出款帳戶。",
  returned_account: "沒有建立出款批次：商家的出款帳戶和上次被銀行退回的一樣，再匯很可能又被退回。請先請商家更新帳戶；確定要匯到同一個帳戶時，在該筆月結勾選確認後再建立出款。",
  locked: "這筆月結已鎖定，不能再重新計算或調整。",
  missing: "找不到指定的商家或月結資料。",
  missing_subscription: "這個商家在這個月份沒有生效中的方案，也沒有收款、退款或上期結轉，所以不需要月結；沒有產生任何資料。",
  negative_payout: "調整後的結算金額不可小於 0 元，資料未儲存。",
  invalid_adjustment: "調整金額必須是整數新台幣（可為負數，可用千分位逗號），不接受小數或科學記號；資料未儲存。",
  adjustment_reason_required: "請填寫調整原因（500 字以內），資料未儲存。",
  same_approver: "大額調整必須由另一位平台管理員覆核，申請人不能自行核准。",
  not_pending: "這筆調整申請已處理或已被新的申請取代，請重新整理。",
  unsupported_currency: "這個月份有非新台幣（TWD）的交易，月結不會混加不同幣別；請先人工核對該商家的交易。",
  stale_settlement: "月結計算後又有新的付款、手續費、退款或上期結轉，金額已經不同。請先重新產生月結再鎖定。",
  month_not_ended: "這個月份還沒結束，仍可能有新的付款，不能鎖定月結。月份以 UTC 計算，請在台灣時間次月 1 日上午 8 點之後重新產生月結再鎖定。",
  draft_before_month_end: "這筆月結是月份結束前產生的草稿，還沒有算進之後的費用，也還沒有開帳單，所以沒有鎖定。請先重新產生這個月份的月結再鎖定；不處理的話，每日排程會在帳單日之後自動重新產生上個月的月結。",
  invoice_missing: "這個月份有要向商家收的平台費用，但還沒有開帳單。鎖定後就不能再開，所以沒有鎖定。請先重新產生這個月份的月結再鎖定；不處理的話，每日排程會在帳單日之後自動重新產生上個月的月結。",
  oversold_refund_pending: "這個商家還有「付款後商品已售完」（或訂單取消後才收到款項）的退款工作沒處理完，月結暫不鎖定。這些款項目前算在商家營收裡；先完成退款（或在金流後台退款後結案）把退款記進月結，才能確定之後的月結會扣回。處理完再鎖一次；若提示要重新產生月結，請先重新產生。",
  carry_source_unlocked: "這個月份會扣掉較早月份的負餘額，但那個月份還沒鎖定，金額還可能改變，所以不能先鎖這個月份。請先鎖定較早的月份，再回來鎖這個月份；若提示要重新產生月結，請先重新產生。",
  carry_forward_target_locked: "這個月份的負餘額結轉已由下一期月結扣抵，而下一期已經鎖定，因此不能再重新計算或調整。資料未變更。請在下一個未鎖定的月份以人工調整補差額。",
  unclassified_payment_purpose: "這個月份有無法判定用途的付款（不是買家訂單、方案費或帳單款），月結不會猜測是否計入商家營收；請先由工程人員核對並更新交易用途後再產生月結。",
  stream_reconciliation_required: "這個商家在這個月份的影片服務使用量和平台帳本不一致，還沒有處理完，所以沒有產生、更新或鎖定月結。請先到「影片服務使用量對帳」處理這個月份的差異，再回來重新產生月結。",
  stream_usage_changed: "影片服務使用量的對帳結果在月結產生之後有變，這筆月結的用量費用還是照舊的使用量計算，所以沒有鎖定。請先手動重新產生這個月份的月結再鎖定。",
  lock_busy: "資料庫忙碌，這次沒有在時限內完成鎖定，沒有任何變更。請稍後再鎖定一次。",
};

const settlementStatusMessages: Record<string, string> = {
  generated_without_plan: "已產生月結。這個商家在這個月份沒有生效中的方案，所以平台費用是 0，也沒有開立或修改帳單；買家付款、退款與手續費照常計算撥款。",
  generated_without_billing: "已產生月結，但沒有開立或修改帳單。商家要在這個月份結束前已開放「平台方案、帳單、用量與月結」模組才會收平台費用，之後才開放不會補開以前月份的帳單；買家付款、退款與手續費照常計算撥款。",
  generated_month_not_ended: "已產生月結草稿供查看，但沒有開立或修改帳單。這個月份還沒結束，月份結束後（台灣時間次月 1 日上午 8 點）才會開帳單；到時請重新產生一次，或由每日排程在帳單日開立。",
  generated_without_amount: "已產生月結。這個月份沒有要向商家收的平台費用，所以沒有開立帳單；買家付款、退款與手續費照常計算撥款。",
  invoice_payment_pending: "已更新月結與撥款金額，但帳單沒有變。商家正在支付這張帳單（付款還沒有結果），現在改金額會讓收到的款項和帳單對不上；請等付款完成或失敗後再重新產生一次。",
  invoice_voided: "已更新月結與撥款金額。這個月份重新計算後沒有要收的平台費用，所以尚未付款的帳單已改為作廢，商家不用再付款。",
  invoice_void_kept: "已更新月結與撥款金額。這個月份的帳單先前已經作廢，作廢的帳單不會恢復，也不會重開一張；如果仍要收費，請先由工程人員確認。",
  invoice_kept: "已更新月結與撥款金額。這個月份的平台帳單已經付款（或已退款），所以帳單金額沒有變；重新計算後的差額已寫入稽核紀錄，請財務確認是否需要另外處理。",
  adjustment_pending: "調整金額超過覆核門檻，已送出待覆核申請；需由另一位平台管理員核准後才會生效。",
  adjustment_approved: "已核准調整並更新月結金額。",
  adjustment_rejected: "已退回調整申請，月結金額未變更。",
};

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,191}$/u;

/**
 * A9-01 review MINOR-1: the open oversold refund work items that refused this
 * settlement's lock, each linked to its work item page. The settlement id from
 * the address is only a lookup key; the vendor and month come from the record.
 */
async function loadOversoldLockBlockers(settlementId: string | undefined) {
  if (!settlementId || !OPAQUE_ID.test(settlementId)) return null;
  const db = getDb();
  const settlement = await db.settlement.findUnique({
    where: { id: settlementId },
    select: { vendorId: true, monthKey: true, vendor: { select: { name: true } } },
  });
  if (!settlement) return null;
  return { vendorName: settlement.vendor.name, monthKey: settlement.monthKey, ...await oversoldRefundsBlockingLock(db, settlement) };
}

/** A20-11: the earlier months to lock first. Re-read on every load, from the settlement's own vendor and month. */
async function loadOpenCarrySources(settlementId: string | undefined) {
  if (!settlementId || !OPAQUE_ID.test(settlementId)) return null;
  const db = getDb();
  const settlement = await db.settlement.findUnique({
    where: { id: settlementId },
    select: { vendorId: true, monthKey: true, vendor: { select: { name: true } } },
  });
  if (!settlement) return null;
  const months = await openCarrySourceMonths(db, settlement);
  const title = `${settlement.vendor.name} ${settlement.monthKey}`;
  return months.length > 0 ? `${title}：請先鎖定 ${months.join("、")} 的月結。` : `${title}：較早月份都已鎖定，請再鎖定一次。`;
}

/** A21-01: the month to generate again before it can be locked. Read from the settlement, never from the address. */
async function loadUnbilledSettlement(settlementId: string | undefined) {
  if (!settlementId || !OPAQUE_ID.test(settlementId)) return null;
  return getDb().settlement.findUnique({
    where: { id: settlementId },
    select: { vendorId: true, monthKey: true, vendor: { select: { name: true } } },
  });
}

function UnbilledSettlement({ settlement }: { settlement: Awaited<ReturnType<typeof loadUnbilledSettlement>> }) {
  if (!settlement) return null;
  return (
    <p className="mb-6 rounded-md border border-red-200 bg-white px-3 py-2 text-sm text-slate-800" data-testid="unbilled-settlement">
      <span className="font-semibold">{settlement.vendor.name} {settlement.monthKey}</span> 沒有鎖定，其他商家與月份不受影響。
      <Link
        href={`/admin/billing/settlements?${new URLSearchParams({ vendor: settlement.vendorId, month: settlement.monthKey }).toString()}#generate-settlement`}
        className="ml-2 inline-flex min-h-11 items-center font-semibold text-primary hover:underline"
      >
        帶入產生月結
      </Link>
    </p>
  );
}

/** A21-01 (review NIT-1): said before the lock, because a locked month is never generated again. */
function LockKeepsInvoiceNote({ differences, settlement }: { differences: OpenInvoiceDifference[]; settlement: { vendorId: string; monthKey: string } }) {
  const difference = differences.find((row) => row.vendorId === settlement.vendorId && row.monthKey === settlement.monthKey);
  if (!difference) return null;
  return (
    <p className="mb-2 max-w-56 text-sm text-orange-900" role="note">
      帳單金額是 {formatCurrency(difference.invoiceTotalCents)}，最新計算是 {formatCurrency(difference.calculatedTotalCents)}。鎖定後帳單就固定在原金額；要改請先重新產生月結（商家正在付款時，請等付款有結果）。
    </p>
  );
}

function OversoldLockBlockers({ blockers }: { blockers: NonNullable<Awaited<ReturnType<typeof loadOversoldLockBlockers>>> }) {
  // Re-read on every load: the work items may have been finished since the refusal (recheck NIT-1).
  if (blockers.items.length === 0 && !blockers.scanLimitReached) {
    return (
      <p className="mb-6 rounded-md border border-green-200 bg-white px-3 py-2 text-sm text-slate-800" data-testid="oversold-lock-blockers-cleared">
        {blockers.vendorName} {blockers.monthKey} 月結目前已沒有擋住的售完退款工作，請再鎖定一次。
      </p>
    );
  }
  return (
    <div className="mb-6 rounded-md border border-red-200 bg-white px-3 py-2 text-sm text-slate-800" data-testid="oversold-lock-blockers">
      <p className="font-semibold">{blockers.vendorName} {blockers.monthKey} 月結被這些售完退款工作擋住（{blockers.items.length} 筆）：</p>
      {blockers.scanLimitReached ? (
        <p className="mt-1 text-red-700">未處理的售完退款工作已達 {OPEN_OVERSOLD_LOCK_SCAN_LIMIT} 筆上限，系統無法逐筆確認，所以一律不鎖定。請先處理下列項目。</p>
      ) : null}
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {blockers.items.map((item) => (
          <li key={item.webhookEventId}>
            <Link href={`/admin/billing/webhooks/${item.webhookEventId}`} className="font-semibold text-primary hover:underline">
              處理這筆售完退款工作
            </Link>
            <span className="ml-2 font-mono text-xs text-slate-600">交易 {item.paymentTransactionId}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default async function AdminBillingSettlementsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; status?: string; settlement?: string; vendor?: string; month?: string }>;
}) {
  const { member } = await requireFinanceAdmin();
  const { error, status, settlement: blockedSettlementId, vendor: requestedVendorId, month: requestedMonth } = await searchParams;
  const errorMessage = error ? settlementErrorMessages[error] : null;
  const oversoldBlockers = error === "oversold_refund_pending" ? await loadOversoldLockBlockers(blockedSettlementId) : null;
  const openCarrySources = error === "carry_source_unlocked" ? await loadOpenCarrySources(blockedSettlementId) : null;
  const unbilledSettlement = error === "draft_before_month_end" || error === "invoice_missing" || error === "stream_usage_changed" ? await loadUnbilledSettlement(blockedSettlementId) : null;
  const statusMessage = status ? settlementStatusMessages[status] : null;
  const approvalThresholdCents = financeSecondApprovalThresholdCents();
  const db = getDb();
  const now = new Date();
  const [vendors, settlementRows, latePaymentsOf, unsettled, invoiceDifferences, planFeePrepaidFor, duplicateInvoices, overdueCommissions] = await Promise.all([
    db.vendor.findMany({
      orderBy: { createdAt: "desc" },
      include: { subscriptions: { where: { status: "active" }, include: { plan: true }, take: 1 } },
    }),
    db.settlement.findMany({
      orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }],
      include: {
        vendor: true,
        payoutBatch: true,
        // Pending requests plus those closed when the settlement was locked (review m-4).
        adjustmentRequests: {
          where: { status: { in: ["pending", "rejected_by_lock"] } },
          orderBy: { requestedAt: "desc" },
          take: 5,
        },
      },
    }),
    readLateSettlementPayments(db, "all-vendors"),
    readMonthsWithoutSettlement(db, now),
    readOpenInvoiceDifferences(db),
    planFeePrepaidReader(db, "all-vendors"),
    readDuplicateMonthInvoices(db),
    readOverdueAffiliateCommissions(db, { now }),
  ]);
  // The address only pre-fills the form; the action validates both values again.
  const formVendor = vendors.find((vendor) => vendor.id === requestedVendorId);
  const formVendorId = formVendor?.id;
  const formMonthKey = /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth ?? "") ? requestedMonth : currentMonthKey();
  const streamReconciliationMonth = formVendor && requestedMonth === formMonthKey ? `${formVendor.name} ${formMonthKey}` : null;

  // F-068: Settlement amounts are BigInt; this page formats and adds exact numbers.
  const settlements = settlementRows.map((settlement) => ledgerRowToNumbers(settlement));
  const lockedReady = settlements.filter((settlement) => settlement.lockedAt && !settlement.payoutBatchId && settlement.finalPayoutAmountCents > 0);
  const returnedAccounts = await returnedPayoutAccounts(db, [...new Set(lockedReady.map((settlement) => settlement.vendorId))]);
  const pendingPayoutAmount = lockedReady.reduce((sum, settlement) => sum + settlement.finalPayoutAmountCents, 0);

  return (
    <>
      <PageHeader
        title="平台月結管理"
        description="產生商家月結、覆核人工調整、鎖單，並將已鎖定月結送入批次出款。"
        action={<Link href="/billing/settlements" className="text-sm font-semibold text-primary hover:underline">查看商家端月結</Link>}
      />

      {errorMessage ? (
        <p className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
          {errorMessage}
        </p>
      ) : null}
      {openCarrySources ? (
        <p className="mb-6 rounded-md border border-red-200 bg-white px-3 py-2 text-sm font-semibold text-slate-800" data-testid="open-carry-sources">{openCarrySources}</p>
      ) : null}
      <UnbilledSettlement settlement={unbilledSettlement} />
      {error === "stream_reconciliation_required" ? (
        <p className="mb-6 rounded-md border border-red-200 bg-white px-3 py-2 text-sm text-slate-800" data-testid="stream-reconciliation-required">
          {streamReconciliationMonth ? <span className="mr-2 font-semibold">{streamReconciliationMonth}</span> : null}
          <Link href="/admin/billing/stream-reconciliation" className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline">
            前往影片服務使用量對帳
          </Link>
        </p>
      ) : null}
      {oversoldBlockers ? <OversoldLockBlockers blockers={oversoldBlockers} /> : null}
      {statusMessage ? (
        <p className="mb-6 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800" role="status">
          {statusMessage}
        </p>
      ) : null}

      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        <Card className="bg-gradient-to-br from-white to-blue-50">
          <p className="text-sm font-medium text-slate-500">商家數</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{vendors.length}</p>
        </Card>
        <Card className="bg-gradient-to-br from-white to-orange-50">
          <p className="text-sm font-medium text-slate-500">待出款月結</p>
          <p className="mt-2 text-3xl font-bold text-orange-700">{lockedReady.length}</p>
        </Card>
        <Card>
          <p className="text-sm font-medium text-slate-500">待出款金額</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(pendingPayoutAmount)}</p>
        </Card>
      </div>

      <MonthsWithoutSettlement {...unsettled} />
      <DuplicateMonthInvoices {...duplicateInvoices} />
      <OpenInvoiceDifferences {...invoiceDifferences} />
      <OverdueAffiliateCommissions {...overdueCommissions} />

      <Card className="mb-6">
        <div id="generate-settlement" className="flex scroll-mt-24 items-center gap-2">
          <Calculator className="text-primary" size={18} />
          <h2 className="text-lg font-semibold text-slate-950">產生 / 重算月結</h2>
        </div>
        <form key={`${formVendorId}:${formMonthKey}`} action={generateSettlementAction} className="mt-4 grid gap-3 md:grid-cols-[1.4fr_1fr_auto] md:items-end">
          <CsrfField />
          <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
            商家
            <select name="vendorId" defaultValue={formVendorId} className="h-10 w-full min-w-0 max-w-full truncate rounded-md border border-border-control bg-white px-3 text-sm">
              {vendors.map((vendor) => (
                <option key={vendor.id} value={vendor.id}>
                  {vendor.name} · {vendor.subscriptions[0]?.plan.name ?? "未設定方案"}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            月份
            <input name="monthKey" type="month" defaultValue={formMonthKey} className="h-10 rounded-md border border-border-control bg-white px-3 text-sm" />
          </label>
          <SubmitButton pendingChildren="產生中…" pendingMessage="正在產生月結，請勿重複送出。">
            <RefreshCw size={16} />
            產生月結
          </SubmitButton>
        </form>
      </Card>

      <div className="grid gap-5">
        {settlements.map((settlement) => {
          const returnedAccount = returnedAccounts.get(settlement.vendorId);
          return (
          <Card key={settlement.id} className="grid gap-5">
            <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold text-slate-950">{settlement.vendor.name} · {settlement.monthKey}</h2>
                  <Badge tone={statusTone(settlement.status)}>{statusLabel("finance", settlement.status)}</Badge>
                  {settlement.lockedAt ? <Badge tone="green"><LockKeyhole size={12} /> 已鎖單</Badge> : null}
                </div>
                <p className="mt-1 text-sm text-slate-500">
                  建立 {formatDateTime(settlement.createdAt)}
                  {settlement.lockedAt ? ` · 鎖定 ${formatDateTime(settlement.lockedAt)}` : ""}
                  {settlement.payoutBatch ? ` · 批次 ${settlement.payoutBatch.batchNumber}` : ""}
                </p>
              </div>
              <div className="text-left xl:text-right">
                <p className="text-sm text-slate-500">實際撥款</p>
                <p className="text-3xl font-bold text-slate-950">{formatCurrency(settlement.finalPayoutAmountCents)}</p>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Metric label="月費" value={settlement.monthlyFeeCents} />
              <Metric label="超額" value={settlement.overflowFeeCents} />
              {/* Fees the platform no longer charges (A22-01): only older months that have them. */}
              {settlement.paymentServiceFeeCents !== 0 ? <Metric label="金流月費" value={settlement.paymentServiceFeeCents} /> : null}
              {settlement.transactionServiceFeeCents !== 0 ? <Metric label="交易服務費" value={settlement.transactionServiceFeeCents} /> : null}
              <Metric label="金流手續費" value={settlement.paymentGatewayFeeCents} />
              {settlement.coursePromoterShareCents > 0 ? <Metric label="學生分潤（平台代付）" value={settlement.coursePromoterShareCents} /> : null}
              {settlement.coursePromoterShareCents < 0 ? <Metric label="退回的學生分潤" value={0 - settlement.coursePromoterShareCents} /> : null}
              <Metric label="調整" value={settlement.adjustmentAmountCents} />
            </div>

            {planFeePrepaidFor(settlement) ? <PlanFeePrepaidNote /> : null}
            <LateSettlementPaymentsNote groups={latePaymentsOf(settlement)} />

            {settlement.carriedInCents !== 0 || settlement.carriedOutCents !== 0 ? (
              <div className="grid gap-1 rounded-lg border border-orange-200 bg-orange-50 p-4 text-sm text-orange-950" role="note">
                {settlement.carriedInCents !== 0 ? <p>上期負餘額扣抵：{formatCurrency(settlement.carriedInCents)}</p> : null}
                {settlement.carriedOutCents !== 0 ? (
                  <p>本期退款高於營收，待扣款 {formatCurrency(-settlement.carriedOutCents)} 結轉至下一期扣抵，本期不撥款。</p>
                ) : null}
              </div>
            ) : null}

            {settlement.adjustmentRequests.map((request) => request.status === "pending" ? (
              <PendingAdjustment
                key={request.id}
                request={request}
                requestedByCurrentAdmin={request.requestedBy === member.id}
                locked={Boolean(settlement.lockedAt)}
              />
            ) : (
              <div key={request.id} className="grid gap-1 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700" role="note">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="gray">鎖定時自動退回</Badge>
                  <span className="font-semibold text-slate-950">{formatCurrency(request.amountCents)}</span>
                  <span className="text-slate-500">申請於 {formatDateTime(request.requestedAt)}</span>
                </div>
                <p>原因：{request.reason}</p>
                <p>
                  月結鎖定時這筆申請尚未覆核，已自動退回，金額沒有生效
                  {request.requestedBy === member.id ? "（由你申請）" : ""}。如仍需調整，請於下期月結重新申請。
                </p>
              </div>
            ))}

            <div className="grid gap-4 xl:grid-cols-[1fr_auto_auto] xl:items-end">
              <form action={updateSettlementAdjustmentAction} className="grid gap-3 md:grid-cols-[150px_1fr_auto] md:items-end">
                <CsrfField />
                <input type="hidden" name="id" value={settlement.id} />
                <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                  調整金額
                  <input
                    name="adjustmentAmount"
                    type="number"
                    step="1"
                    defaultValue={settlement.adjustmentAmountCents / 100}
                    disabled={Boolean(settlement.lockedAt)}
                    className="h-10 rounded-md border border-border bg-white px-3 text-sm disabled:bg-slate-100"
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                  調整原因（必填）
                  <input
                    name="adjustmentReason"
                    defaultValue={settlement.adjustmentReason ?? ""}
                    disabled={Boolean(settlement.lockedAt)}
                    required
                    maxLength={500}
                    placeholder="例如：補扣退款手續費"
                    className="h-10 rounded-md border border-border bg-white px-3 text-sm disabled:bg-slate-100"
                  />
                </label>
                <FormSubmitButton
                  disabled={Boolean(settlement.lockedAt)}
                  pendingChildren="儲存中…"
                  pendingMessage="正在儲存月結調整，請勿重複送出。"
                  className="inline-flex h-10 items-center justify-center rounded-md border border-border px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
                >
                  儲存調整
                </FormSubmitButton>
                <p className="text-xs text-slate-500 md:col-span-3">
                  整數新台幣；金額絕對值超過 {formatCurrency(approvalThresholdCents)} 時需另一位平台管理員覆核後才生效。
                </p>
              </form>

              {!settlement.lockedAt && !settlementMonthEnded(settlement.monthKey, now) ? (
                <p className="max-w-56 text-sm text-slate-600">月份還沒結束，這是目前為止的草稿。台灣時間次月 1 日上午 8 點後才會開帳單，也才能鎖定月結。</p>
              ) : !settlement.lockedAt ? (
                <form action={lockSettlementAction}>
                  <CsrfField />
                  <input type="hidden" name="id" value={settlement.id} />
                  <LockKeepsInvoiceNote differences={invoiceDifferences.rows} settlement={settlement} />
                  <FormSubmitButton
                    pendingChildren="鎖定中…"
                    pendingMessage="正在鎖定月結並建立分潤應付款，請勿重複送出。"
                    confirmMessage={`確認鎖定「${settlement.vendor.name}」${settlement.monthKey} 的月結？鎖定後金額固定，不能再重新計算或調整，也無法解除。`}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-slate-950 px-4 text-sm font-semibold text-white hover:bg-slate-800"
                  >
                    <ShieldCheck size={16} />
                    鎖定月結
                  </FormSubmitButton>
                </form>
              ) : null}

              {settlement.lockedAt && !settlement.payoutBatchId && settlement.finalPayoutAmountCents > 0 ? (
                <form action={createPayoutBatchAction} className="grid gap-2">
                  <CsrfField />
                  <input type="hidden" name="settlementIds" value={settlement.id} />
                  {returnedAccount ? (
                    <div className="grid gap-1 rounded-md border border-orange-200 bg-orange-50 p-3 text-sm text-orange-950 xl:max-w-80">
                      <p>
                        <span className="font-semibold">出款帳戶和上次被銀行退回的一樣</span>
                        {returnedAccount.monthKey ? `（${returnedAccount.monthKey} 月結，${returnedAccount.bankReason}）` : ""}。再匯很可能又被退回，請先請商家更新帳戶。
                      </p>
                      <label className="flex min-h-11 items-center gap-2">
                        <input name={RETURNED_ACCOUNT_CONFIRMED_FIELD} type="checkbox" required value={returnedAccount.itemId} className="h-4 w-4 shrink-0 accent-orange-600" />
                        已確認這個帳戶可以收款，仍要匯到同一個帳戶
                      </label>
                    </div>
                  ) : null}
                  <FormSubmitButton
                    pendingChildren="建立中…"
                    pendingMessage="正在建立出款批次，請勿重複送出。"
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-cta px-4 text-sm font-semibold text-white hover:bg-cta-dark"
                  >
                    <Banknote size={16} />
                    建立出款
                  </FormSubmitButton>
                </form>
              ) : null}
            </div>
          </Card>
          );
        })}
      </div>
    </>
  );
}

function PendingAdjustment({
  request,
  requestedByCurrentAdmin,
  locked,
}: {
  request: { id: string; amountCents: number; reason: string; requestedAt: Date; requestedBy: string; status: string };
  requestedByCurrentAdmin: boolean;
  locked: boolean;
}) {
  return (
    <div className="grid gap-3 rounded-lg border border-orange-200 bg-orange-50 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="orange">待覆核調整</Badge>
        <span className="font-semibold text-slate-950">{formatCurrency(request.amountCents)}</span>
        <span className="text-sm text-slate-500">申請於 {formatDateTime(request.requestedAt)}</span>
      </div>
      <p className="text-sm text-slate-700">原因：{request.reason}</p>
      {requestedByCurrentAdmin ? (
        <p className="text-sm text-slate-600">這筆申請由你送出，需由另一位平台管理員核准；你可以撤回。</p>
      ) : null}
      {locked ? <p className="text-sm text-slate-600">月結已鎖定，這筆申請無法再核准，請退回。</p> : null}
      <div className="flex flex-wrap gap-3">
        {!requestedByCurrentAdmin && !locked ? (
          <form action={approveSettlementAdjustmentAction}>
            <CsrfField />
            <input type="hidden" name="requestId" value={request.id} />
            <FormSubmitButton
              pendingChildren="核准中…"
              pendingMessage="正在核准調整並更新月結，請勿重複送出。"
              confirmMessage="確認核准這筆調整？核准後會直接改變商家這個月份的撥款金額。"
              className="inline-flex h-10 items-center justify-center rounded-md bg-slate-950 px-4 text-sm font-semibold text-white hover:bg-slate-800"
            >
              核准調整
            </FormSubmitButton>
          </form>
        ) : null}
        <form action={rejectSettlementAdjustmentAction}>
          <CsrfField />
          <input type="hidden" name="requestId" value={request.id} />
          <FormSubmitButton
            pendingChildren="處理中…"
            pendingMessage="正在退回調整申請，請勿重複送出。"
            className="inline-flex h-10 items-center justify-center rounded-md border border-border bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            {requestedByCurrentAdmin ? "撤回申請" : "退回申請"}
          </FormSubmitButton>
        </form>
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-slate-50 p-3">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="mt-1 font-semibold text-slate-950">{formatCurrency(value)}</p>
    </div>
  );
}

import { Prisma } from "@prisma/client";
import Link from "next/link";
import { AlertTriangle, Banknote, ReceiptText, ShieldCheck, WalletCards } from "lucide-react";
import { retryWebhookEventAction } from "@/app/actions/admin-billing-actions";
import { CommissionVoidNotice } from "@/components/billing/commission-void-notice";
import { RefundResultNotice } from "@/components/billing/refund-result-notice";
import { RefundTransactionForm } from "@/components/billing/refund-transaction-form";
import { VoidAffiliateCommissionForm } from "@/components/billing/void-affiliate-commission-form";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, PageHeader } from "@/components/ui";
import { ADMIN_AFFILIATE_COMMISSIONS_PATH, COMMISSION_VOID_ERROR_MESSAGES, COMMISSION_VOID_RESULTS, findVoidedCommission, openCommissionDisputeSql, type CommissionVoidResult } from "@/lib/admin-affiliate-commissions";
import { auditActionLabel, auditActorLabel, auditTargetTypeLabel } from "@/lib/audit-action-labels";
import { requireFinanceAdmin } from "@/lib/auth";
import { paymentProviderLabel, statusLabel } from "@/lib/status-labels";
import { getDb } from "@/lib/db";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { ledgerCentsToNumber, sumLedgerCents } from "@/lib/ledger-cents";

// The webhook retry Server Action can schedule the paid receipt email with
// `after()` inside this limit (see IMMEDIATE_EMAIL_DISPATCH_MAX_DURATION_SECONDS).
export const maxDuration = 60;

function sevenDaysAgo() {
  const date = new Date();
  date.setDate(date.getDate() - 7);
  return date;
}

function statusTone(status: string) {
  if (status === "paid" || status === "approved") return "green" as const;
  if (status.includes("refund") || status === "failed" || status === "void") return "orange" as const;
  if (status === "locked" || status === "ready_for_payout") return "blue" as const;
  return "gray" as const;
}

/**
 * A17 MINOR-1: the `?error=` codes this page's own actions return with, each
 * with fixed plain-language text. Refund codes are shown by RefundResultNotice.
 * An unknown value shows nothing; the raw parameter is never rendered.
 * - voidAffiliateCommissionAction: COMMISSION_VOID_ERROR_MESSAGES
 * - retryWebhookEventAction: webhook, max_retries
 */
const DASHBOARD_ERROR_MESSAGES = {
  ...COMMISSION_VOID_ERROR_MESSAGES,
  webhook: "找不到這筆系統通知事件，沒有重新處理。",
  max_retries: "這筆系統通知已達重試上限，沒有再次重送；請到完整對帳中心處理。",
} as const;

function dashboardErrorMessage(code: unknown) {
  return typeof code === "string" && Object.hasOwn(DASHBOARD_ERROR_MESSAGES, code)
    ? { code, message: DASHBOARD_ERROR_MESSAGES[code as keyof typeof DASHBOARD_ERROR_MESSAGES] }
    : null;
}

type RecentCommissionReadModel = {
  id: string;
  referralCode: string | null;
  monthKey: string;
  commissionAmountCents: number;
  hasOpenDispute: boolean;
  vendorName: string;
  affiliateName: string | null;
  status: string;
};

export default async function AdminBillingDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  await requireFinanceAdmin();
  const { error, result, commission: voidedId } = await searchParams;
  const dashboardError = dashboardErrorMessage(error);
  const resultCode = !error && typeof result === "string" && Object.hasOwn(COMMISSION_VOID_RESULTS, result) ? result as CommissionVoidResult : null;
  const db = getDb();
  const voided = resultCode && typeof voidedId === "string" ? await findVoidedCommission(db, voidedId, resultCode) : null;
  const start = sevenDaysAgo();
  // Staging 的 Transaction Pooler 設為單連線；此頁同時發出九個查詢會造成
  // Prisma P2024 pool timeout。依序讀取可維持同一條可用連線，避免 MFA 成功後
  // 進入後台卻因頁面載入失敗而看似沒有反應。
  const subscriptions = await db.vendorSubscription.findMany({
    where: { status: "active" },
    select: { plan: { select: { monthlyPriceCents: true } } },
  });
  const unlockedSettlements = await db.settlement.findMany({
    where: { lockedAt: null }, orderBy: { createdAt: "desc" }, take: 8,
    select: { id: true, status: true, monthKey: true, finalPayoutAmountCents: true, vendor: { select: { name: true } } },
  });
  const readySettlements = await db.settlement.findMany({
    where: { lockedAt: { not: null }, payoutBatchId: null, finalPayoutAmountCents: { gt: 0 } }, orderBy: { updatedAt: "desc" }, take: 8,
    select: { id: true, status: true, monthKey: true, finalPayoutAmountCents: true, vendor: { select: { name: true } } },
  });
  // The dashboard only displays the failed-item total. Count it directly so
  // this read model neither selects nor serializes encrypted payout-bank data.
  // It also keeps this operational summary compatible with a safely detected
  // local schema drift while the migration gate remains fail-closed elsewhere.
  const failedPayoutCount = await db.payoutItem.count({ where: { status: "failed" } });
  const recentTransactions = await db.paymentTransaction.findMany({
    where: { occurredAt: { gte: start } }, orderBy: { occurredAt: "desc" }, take: 10,
    select: {
      id: true,
      orderNumber: true,
      providerTradeNo: true,
      providerName: true,
      status: true,
      occurredAt: true,
      refundedAmountCents: true,
      grossAmountCents: true,
      vendor: { select: { name: true } },
      _count: { select: { refunds: { where: { status: "pending" } } } },
    },
  });
  // This fixed, field-limited query intentionally compares status as text.
  // Older local development schemas predate AffiliateCommissionStatus, while
  // the dashboard needs only this operational summary—not the newer enum or
  // any other commission fields. The migration drift rehearsal remains the
  // gate that reports schema divergence instead of concealing it.
  const recentCommissions = await db.$queryRaw<RecentCommissionReadModel[]>`
    SELECT
      commission."id",
      commission."referralCode",
      commission."monthKey",
      commission."commissionAmountCents",
      vendor."name" AS "vendorName",
      affiliate."name" AS "affiliateName",
      commission."status"::text AS "status",
      ${openCommissionDisputeSql(Prisma.sql`commission."vendorId"`, Prisma.sql`commission."id"`)} AS "hasOpenDispute"
    FROM public."AffiliateCommission" AS commission
    INNER JOIN public."Vendor" AS vendor ON vendor."id" = commission."vendorId"
    LEFT JOIN public."Affiliate" AS affiliate ON affiliate."id" = commission."affiliateId"
    WHERE commission."status"::text IN ('pending', 'approved', 'locked')
    ORDER BY commission."createdAt" DESC
    LIMIT 8
  `;
  const webhookEvents = await db.webhookEvent.findMany({
    orderBy: { createdAt: "desc" }, take: 8,
    select: { id: true, provider: true, eventId: true, eventType: true, status: true, errorMessage: true, nextRetryAt: true, createdAt: true, vendor: { select: { name: true } } },
  });
  const failedWebhookCount = await db.webhookEvent.count({ where: { status: "failed" } });
  const auditLogs = await db.auditLog.findMany({
    orderBy: { createdAt: "desc" }, take: 10,
    select: { id: true, action: true, targetType: true, targetId: true, actorLabel: true, createdAt: true },
  });

  const mrr = subscriptions.reduce((sum, subscription) => sum + subscription.plan.monthlyPriceCents, 0);
  const pendingPayoutAmount = ledgerCentsToNumber(sumLedgerCents(readySettlements.map((settlement) => settlement.finalPayoutAmountCents)));

  return (
    <>
      <PageHeader
        title="財務總覽"
        description="平台月費收入、月結狀態、出款異常、退款調整與稽核紀錄集中檢視。"
        action={<Link href="/admin/billing/settlements" className="inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark">月結管理</Link>}
      />
      <RefundResultNotice />
      {resultCode && voided ? <CommissionVoidNotice result={resultCode} voided={voided} /> : null}
      {dashboardError ? (
        <p
          role="alert"
          data-testid={`billing-dashboard-error-${dashboardError.code.replaceAll("_", "-")}`}
          className="mb-6 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          {dashboardError.message}
        </p>
      ) : null}

      <div className="mb-6 grid gap-4 md:grid-cols-2 xl:grid-cols-5">
        <Card className="bg-gradient-to-br from-white to-blue-50">
          <p className="flex items-center gap-2 text-sm font-medium text-slate-500"><ReceiptText size={16} />每月固定月費</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{formatCurrency(mrr)}</p>
          <p className="mt-1 text-xs text-slate-500">啟用中方案的月費合計，不代表已收款</p>
        </Card>
        <Card>
          <p className="flex items-center gap-2 text-sm font-medium text-slate-500"><ShieldCheck size={16} />待鎖單</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{unlockedSettlements.length}</p>
        </Card>
        <Card className="bg-gradient-to-br from-white to-orange-50">
          <p className="flex items-center gap-2 text-sm font-medium text-slate-500"><Banknote size={16} />待出款金額</p>
          <p className="mt-2 text-3xl font-bold text-orange-700">{formatCurrency(pendingPayoutAmount)}</p>
        </Card>
        <Card>
          <p className="flex items-center gap-2 text-sm font-medium text-slate-500"><AlertTriangle size={16} />出款異常</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{failedPayoutCount}</p>
        </Card>
        <Card>
          <p className="flex items-center gap-2 text-sm font-medium text-slate-500"><AlertTriangle size={16} />系統通知異常</p>
          <p className="mt-2 text-3xl font-bold text-slate-950">{failedWebhookCount}</p>
        </Card>
      </div>

      <div className="grid gap-6 xl:grid-cols-[1.1fr_0.9fr]">
        <Card className="min-w-0 overflow-hidden p-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-4">
            <h2 className="text-lg font-semibold text-slate-950">近 7 天金流交易</h2>
            <Link href="/admin/billing/refunds" data-testid="billing-search-all-refunds-link" className="text-sm font-semibold text-primary hover:underline">搜尋全部訂單／看處理中退款</Link>
          </div>
          <div className="divide-y divide-border">
            {recentTransactions.map((transaction) => {
              const hasPendingRefund = transaction._count.refunds > 0;
              const canRefund = !hasPendingRefund
                && (transaction.status === "paid" || transaction.status === "partially_refunded")
                && transaction.refundedAmountCents < transaction.grossAmountCents;
              return (
              <div key={transaction.id} className="grid gap-4 px-5 py-4 lg:grid-cols-[1fr_auto] lg:items-start">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold text-slate-950">{transaction.orderNumber ?? transaction.providerTradeNo ?? transaction.id}</p>
                    <Badge tone={statusTone(transaction.status)}>{statusLabel("finance", transaction.status)}</Badge>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    {transaction.vendor.name} · {formatDateTime(transaction.occurredAt)} · 已退 {formatCurrency(transaction.refundedAmountCents)}
                  </p>
                </div>
                <div className="min-w-[280px]">
                  <p className="text-right text-lg font-bold text-slate-950">{formatCurrency(transaction.grossAmountCents)}</p>
                  {hasPendingRefund && transaction.providerName === "payuni" ? (
                    <div data-testid={`billing-refund-reconciliation-${transaction.id}`} className="mt-3 grid gap-2 rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm text-orange-950">
                      <p>退款結果尚未確認，系統已停止再次送出。</p>
                      <Link href={`/admin/billing/refund-reconciliation/${transaction.id}`} className="font-semibold underline">
                        開啟退款終態對帳
                      </Link>
                    </div>
                  ) : canRefund ? (
                    <RefundTransactionForm transactionId={transaction.id} returnTo="/admin/billing/dashboard" />
                  ) : (
                    <p data-testid={`billing-refund-unavailable-${transaction.id}`} className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
                      此交易目前不可建立新退款。
                    </p>
                  )}
                </div>
              </div>
              );
            })}
          </div>
        </Card>

        <div className="grid gap-6">
          <Card>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-slate-950">待處理月結</h2>
              <Link href="/admin/billing/settlements" className="text-sm font-semibold text-primary hover:underline">管理</Link>
            </div>
            <div className="grid gap-3">
              {[...unlockedSettlements, ...readySettlements].slice(0, 8).map((settlement) => (
                <div key={settlement.id} className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
                  <div>
                    <p className="font-semibold text-slate-950">{settlement.vendor.name}</p>
                    <p className="text-sm text-slate-500">{settlement.monthKey}</p>
                  </div>
                  <div className="text-right">
                    <Badge tone={statusTone(settlement.status)}>{statusLabel("finance", settlement.status)}</Badge>
                    <p className="mt-1 text-sm font-semibold">{formatCurrency(ledgerCentsToNumber(settlement.finalPayoutAmountCents))}</p>
                  </div>
                </div>
              ))}
            </div>
          </Card>

          <Card>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-slate-950">聯盟佣金調整</h2>
              <Link href={ADMIN_AFFILIATE_COMMISSIONS_PATH} className="text-sm font-semibold text-primary hover:underline">查看全部佣金</Link>
            </div>
            <p className="mb-4 text-sm text-slate-500">只列最新 8 筆未結佣金。作廢等於不付推廣者這筆錢。</p>
            <div className="grid gap-3">
              {recentCommissions.map((commission) => (
                <div key={commission.id} className="rounded-lg border border-border p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-semibold text-slate-950">{commission.affiliateName ?? commission.referralCode ?? "未綁定推廣者"}</p>
                      <p className="mt-1 text-sm text-slate-500">{commission.vendorName} · {commission.monthKey}</p>
                    </div>
                    <p className="font-bold text-slate-950">{formatCurrency(commission.commissionAmountCents)}</p>
                  </div>
                  <div className="mt-3">
                    {commission.hasOpenDispute
                      ? <p className="text-sm text-slate-500">拒付處理中，暫時不能作廢。</p>
                      : <VoidAffiliateCommissionForm commission={{ id: commission.id, status: commission.status, label: commission.affiliateName ?? commission.referralCode ?? "未綁定推廣者", vendorName: commission.vendorName, monthKey: commission.monthKey, commissionAmountCents: commission.commissionAmountCents }} />}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>

      <Card className="mt-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-950">系統通知事件監控</h2>
          <Link href="/admin/billing/webhooks" className="text-sm font-semibold text-primary hover:underline">完整對帳中心</Link>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[920px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">付款服務</th>
                <th className="px-4 py-3">事件</th>
                <th className="px-4 py-3">商家</th>
                <th className="px-4 py-3">狀態</th>
                <th className="px-4 py-3">錯誤</th>
                <th className="px-4 py-3">時間</th>
                <th className="px-4 py-3">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {webhookEvents.map((event) => (
                <tr key={event.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3 font-semibold text-slate-950">{paymentProviderLabel(event.provider)}</td>
                  <td className="px-4 py-3">
                    <Link href={`/admin/billing/webhooks/${event.id}`} className="font-mono text-xs font-semibold text-primary hover:underline">{event.eventId}</Link>
                    <p className="mt-1 text-xs text-slate-500">{statusLabel("webhookEventType", event.eventType)}</p>
                  </td>
                  <td className="px-4 py-3">{event.vendor?.name ?? "-"}</td>
                  <td className="px-4 py-3"><Badge tone={statusTone(event.status)}>{statusLabel("finance", event.status)}</Badge></td>
                  <td className="px-4 py-3 text-slate-500">
                    {event.errorMessage ?? "-"}
                    {event.nextRetryAt ? <p className="mt-1 text-xs">下次重試 {formatDateTime(event.nextRetryAt)}</p> : null}
                  </td>
                  <td className="px-4 py-3 text-slate-500">{formatDateTime(event.createdAt)}</td>
                  <td className="px-4 py-3">
                    {event.status === "failed" ? (
                      <form action={retryWebhookEventAction}>
                        <CsrfField />
                        <input type="hidden" name="id" value={event.id} />
                        <FormSubmitButton pendingChildren="重送中…" pendingMessage="正在重新處理系統通知，請勿重複送出。" className="h-9 rounded-md border border-border px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50">重試</FormSubmitButton>
                      </form>
                    ) : (
                      <span className="text-xs text-slate-500">-</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="mt-6">
        <div className="mb-4 flex items-center gap-2">
          <WalletCards className="text-primary" size={18} />
          <h2 className="text-lg font-semibold text-slate-950">最近稽核紀錄</h2>
        </div>
        <div className="grid gap-2">
          {auditLogs.map((log) => (
            <div key={log.id} className="grid gap-2 rounded-lg border border-border p-3 md:grid-cols-[1fr_auto] md:items-center">
              <div>
                <p className="font-semibold text-slate-950">{auditActionLabel(log.action)}</p>
                <p className="mt-1 text-sm text-slate-500">{auditTargetTypeLabel(log.targetType)} · {log.targetId ?? "-"} · {auditActorLabel(log.actorLabel) ?? log.actorLabel ?? "系統"}</p>
              </div>
              <p className="text-sm text-slate-500">{formatDateTime(log.createdAt)}</p>
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}

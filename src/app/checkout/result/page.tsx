import type { Metadata } from "next";
import { FormSubmitButton } from "@/components/form-submit-button";
import Link from "next/link";
import { cookies } from "next/headers";

import { PublicPolicyShell } from "@/components/public-policy";
import { Card } from "@/components/ui";
import { PaymentConfirmingNotice } from "@/components/payment-confirming-notice";
import { RepurchaseButton } from "@/components/repurchase-button";
import { ADD_ON_ENDED_MESSAGE, ADD_ON_PAYMENT_CONFIRMING_MESSAGE, PAYMENT_CONFIRMING_LABEL, REPAY_AFTER_EXPIRY_CAUTION } from "@/lib/buyer-repay-copy";
import { isRepayConfirming, loadBuyerRepayDecisions, sourceOrderAddOnHolds, type BuyerRepay } from "@/lib/buyer-repay-guard";
import { resolveBuyerSupportGrants } from "@/lib/buyer-support-access";
import { getDb } from "@/lib/db";
import { postPurchaseRecoveryAvailable } from "@/lib/post-purchase-checkout-recovery";
import { paymentReturnOutcome, type PaymentReturnOutcome } from "@/lib/payment-return-outcome";
import { CsrfField } from "@/components/csrf-field";
import { enterStudentPortalFromCheckoutAction } from "@/app/actions/student-portal-actions";
import { LineLoginButton } from "@/components/line-login-button";
import { formatCurrency } from "@/lib/format";
import { oversoldBuyerPresentation, oversoldOrderView, oversoldRefundText, type OversoldPaymentState } from "@/lib/oversold-payment-state";
import { oversoldPaymentsClosedAtProvider } from "@/lib/oversold-order-read";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "付款結果 | CelebrateDeal",
  description: "安全顯示目前瀏覽器可存取的訂單付款狀態。",
};

const orderStatusLabels: Record<string, string> = {
  pending_payment: "等待付款確認",
  paid: "付款完成",
  payment_failed: "付款失敗",
  expired: "付款逾期",
  cancelled: "訂單取消",
  partially_refunded: "部分退款",
  refunded: "已退款",
};

const outcomePresentation: Record<PaymentReturnOutcome, { title: string; message: string; tone: string; role: "status" | "alert" }> = {
  updated: {
    title: "已收到付款結果",
    message: "下方狀態來自已驗證的付款回傳與訂單資料；請以每筆訂單顯示的實際狀態為準。",
    tone: "border-emerald-200 bg-emerald-50 text-emerald-900",
    role: "status",
  },
  pending: {
    title: "付款結果仍在確認",
    message: "付款服務回傳暫時未完成處理。系統不會因此重複建立訂單；請稍後重新整理，或從下方安全入口聯絡客服。",
    tone: "border-orange-200 bg-orange-50 text-orange-900",
    role: "status",
  },
  unverified: {
    title: "無法驗證這次付款回傳",
    message: "這不代表扣款成功或失敗。請勿重複付款，先查看下方訂單狀態；若狀態沒有更新，請使用安全客服入口。",
    tone: "border-red-200 bg-red-50 text-red-900",
    role: "alert",
  },
  review: {
    title: "付款處理中",
    message: "我們已收到付款服務的通知，這筆付款需要人工確認。請勿重複付款，客服將與你聯絡；你也可以從下方安全入口查看訂單或聯絡客服。",
    tone: "border-orange-200 bg-orange-50 text-orange-900",
    role: "status",
  },
  unknown: {
    title: "查看訂單付款狀態",
    message: "這個頁面只顯示目前瀏覽器持有安全訂單憑證的資料，不接受訂單編號或 Email 猜測查詢。",
    tone: "border-blue-200 bg-blue-50 text-blue-900",
    role: "status",
  },
};

const FORM_EXPIRED_MESSAGE = "頁面停留太久，為了安全已經失效。請再按一次下方的「前往學員中心，驗證 Email」。";

function formatAmount(amountCents: number, currency: string) {
  return formatCurrency(amountCents, currency);
}

function orderStatusTone(status: string) {
  if (status === "paid") return "bg-emerald-100 text-emerald-800";
  if (status === "pending_payment" || status === "partially_refunded") return "bg-orange-100 text-orange-800";
  if (["payment_failed", "expired", "cancelled", "refunded"].includes(status)) return "bg-red-100 text-red-800";
  return "bg-slate-100 text-slate-700";
}

function oversoldBadgeTone(state: OversoldPaymentState) {
  return state === "pending_refund" ? "bg-orange-100 text-orange-800" : "bg-slate-100 text-slate-700";
}

function retryCheckoutHref(grantId: string, order: { vendorId: string; items: Array<{ productId: string | null }>;
  postPurchaseCreditReceived?: { id: string } | null }, repay: BuyerRepay | undefined, creditedRecoveryAvailable: boolean) {
  // PAY-09: not while the buyer may already have paid, and never for an
  // oversold order (A7: collected, to be refunded). See buyer-repay-guard.ts.
  if (repay?.decision !== "retry") return null;
  const productId = order.items[0]?.productId;
  if (!productId) return null;
  // A credited order never falls back to a full-price checkout. Its recovery
  // link is shown only when the provider/readiness can actually resume it; a
  // released credit is offered again from the original paid order instead.
  if (order.postPurchaseCreditReceived) return creditedRecoveryAvailable ? `/checkout/recover/${encodeURIComponent(grantId)}` : null;
  return `/checkout/${encodeURIComponent(order.vendorId)}/${encodeURIComponent(productId)}`;
}

export default async function PaymentResultPage({ searchParams }: {
  searchParams?: Promise<{ payment?: string | string[]; error?: string | string[] }>;
}) {
  const query = await searchParams;
  const outcome = paymentReturnOutcome(query?.payment);
  const formExpired = query?.error === "form_expired";
  const presentation = outcomePresentation[outcome];
  const grants = await resolveBuyerSupportGrants(getDb(), await cookies());
  const sortedGrants = [...grants].sort((left, right) => right.order.createdAt.getTime() - left.order.createdAt.getTime());
  // A7 review M-2: oversold payments finance closed as refunded at the provider.
  const closedAtProvider = await oversoldPaymentsClosedAtProvider(getDb(), grants.map((grant) => grant.order));
  const now = new Date();
  const [repayDecisions, addOnHolds] = await Promise.all([
    loadBuyerRepayDecisions(getDb(), grants.map((grant) => grant.order), now),
    sourceOrderAddOnHolds(getDb(), grants.map((grant) => grant.order)
      .filter((order) => order.status === "paid" && order.refundedAmountCents === 0), now),
  ]);
  const recoverableGrantIds = new Set(await Promise.all(sortedGrants
    .filter(grant => grant.order.postPurchaseCreditReceived && repayDecisions.get(grant.order.id)?.decision === "retry")
    .map(async grant => await postPurchaseRecoveryAvailable(getDb(), { vendorId: grant.order.vendorId, orderId: grant.order.id }) ? grant.id : null)));

  return (
    <PublicPolicyShell>
      <main className="mx-auto max-w-4xl" aria-labelledby="payment-result-title">
        <p className="text-sm font-semibold text-primary">安全付款結果</p>
        <h1 id="payment-result-title" className="mt-2 text-3xl font-bold tracking-tight text-slate-950">{presentation.title}</h1>
        <div role={presentation.role} aria-live={presentation.role === "alert" ? "assertive" : "polite"} className={`mt-5 rounded-xl border p-4 text-sm leading-6 ${presentation.tone}`}>
          {presentation.message}
        </div>
        {formExpired ? <p role="alert" className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-4 text-sm leading-6 text-orange-900">{FORM_EXPIRED_MESSAGE}</p> : null}

        {sortedGrants.length === 0 ? (
          <Card className="mt-6">
            <h2 className="font-semibold text-slate-950">目前瀏覽器找不到可顯示的訂單</h2>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              請使用開始結帳時的同一個瀏覽器與裝置重新開啟此頁。基於安全理由，這裡不會要求卡號、CVV、密碼、登入憑證或 Cookie。
            </p>
            <Link href="/support" className="mt-4 inline-flex min-h-11 items-center font-semibold text-slate-950 underline underline-offset-2 hover:text-blue-800">查看一般客服與安全受理方式 →</Link>
          </Card>
        ) : (
          <section className="mt-6 grid gap-4" aria-labelledby="payment-orders-title">
            <h2 id="payment-orders-title" className="text-xl font-bold text-slate-950">可安全查看的訂單</h2>
            {sortedGrants.map((grant) => {
              const repay = repayDecisions.get(grant.order.id);
              const confirming = isRepayConfirming(repay);
              const retryHref = retryCheckoutHref(grant.id, grant.order, repay, recoverableGrantIds.has(grant.id));
              const creditedRecovery = Boolean(grant.order.postPurchaseCreditReceived);
              // A7: a collected payment for stock that sold out first. Never a
              // fulfilled order: no upsell, portal, LINE reminder or retry.
              const view = oversoldOrderView(grant.order, closedAtProvider.has(grant.order.primaryPaymentTransactionId ?? ""));
              const oversold = view?.state ?? null;
              // The order is never refunded (it was never paid); the refund is on the payment
              // (or was made at the provider when finance closed the work item that way).
              const refundedText = view
                ? oversoldRefundText(view, (cents) => formatAmount(cents, grant.order.currency))
                : formatAmount(grant.order.refundedAmountCents, grant.order.currency);
              return (
              <Card key={grant.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="font-semibold text-slate-950">{grant.order.vendor.name}</p>
                    <p className="mt-1 text-sm text-slate-600">訂單 {grant.order.orderNumber} · {grant.order.buyerMaskedEmail}</p>
                  </div>
                  {oversold ? (
                    <span className={`rounded-full px-3 py-1 text-xs font-semibold ${oversoldBadgeTone(oversold)}`}>
                      {oversoldBuyerPresentation(oversold, grant.order.status).label}
                    </span>
                  ) : (
                    <span className={`rounded-full px-3 py-1 text-xs font-semibold ${confirming ? "bg-orange-100 text-orange-800" : orderStatusTone(grant.order.status)}`}>
                      {confirming ? PAYMENT_CONFIRMING_LABEL : orderStatusLabels[grant.order.status] ?? "訂單處理中"}
                    </span>
                  )}
                </div>
                {oversold ? (
                  <p role="status" className={`mt-4 rounded-lg border p-3 text-sm leading-6 ${oversold === "pending_refund" ? "border-orange-200 bg-orange-50 text-orange-950" : "border-slate-200 bg-slate-50 text-slate-800"}`}>
                    {oversoldBuyerPresentation(oversold, grant.order.status).message}
                  </p>
                ) : null}
                {confirming ? <PaymentConfirmingNotice className="mt-4" repurchase={repay?.repurchaseHref ? <RepurchaseButton href={repay.repurchaseHref} order={repay.repurchaseOrder} /> : null} /> : null}
                <dl className="mt-5 grid gap-3 text-sm sm:grid-cols-2">
                  <div><dt className="text-slate-500">訂單金額</dt><dd className="mt-1 font-semibold text-slate-950">{formatAmount(grant.order.totalAmountCents, grant.order.currency)}</dd></div>
                  <div><dt className="text-slate-500">退款金額</dt><dd className="mt-1 font-semibold text-slate-950">{refundedText}</dd></div>
                </dl>
                <div className="mt-5 flex flex-wrap gap-4 border-t border-slate-200 pt-4 text-sm">
                  {!oversold && grant.order.status === "paid" && grant.order.refundedAmountCents === 0 && !addOnHolds.has(grant.order.id) ? <Link
                    href={`/checkout/upsell?grant=${encodeURIComponent(grant.id)}`}
                    className="inline-flex min-h-11 items-center font-semibold text-blue-700 underline underline-offset-2">
                    查看購買後加購 →
                  </Link> : null}
                  {!oversold && ["paid", "partially_refunded", "refunded"].includes(grant.order.status) ? (
                    <form action={enterStudentPortalFromCheckoutAction}>
                      <CsrfField /><input type="hidden" name="grantId" value={grant.id} />{outcome === "unknown" ? null : <input type="hidden" name="payment" value={outcome} />}
                      <FormSubmitButton pendingChildren="前往中…" pendingMessage="正在前往學員中心，請稍候。" className="inline-flex min-h-11 items-center font-semibold text-blue-700 underline underline-offset-2">前往學員中心，驗證 Email →</FormSubmitButton>
                    </form>
                  ) : null}
                  {oversold ? null : <LineLoginButton request={{ mode: "buyer", grantId: grant.id, redirectPath: "/checkout/result" }}>🟢 接收 LINE 開播提醒與電子票券</LineLoginButton>}
                  <Link href={`/support/orders/${encodeURIComponent(grant.id)}`} className="inline-flex min-h-11 items-center font-semibold text-blue-700 underline underline-offset-2 hover:text-blue-800">
                    查看商品與履約進度 →
                  </Link>
                  {retryHref ? (
                    <a href={retryHref} className="inline-flex min-h-11 items-center font-semibold text-blue-700 underline underline-offset-2 hover:text-blue-800">
                      {creditedRecovery ? "恢復原加購訂單 →" : "回到商品重新嘗試付款 →"}
                    </a>
                  ) : null}
                  <Link href="/support/requests" className="inline-flex min-h-11 items-center font-semibold text-blue-700 underline underline-offset-2 hover:text-blue-800">查看訂單協助與客服案件 →</Link>
                </div>
                {addOnHolds.has(grant.order.id) ? <p className="mt-2 text-sm leading-6 text-slate-700">{addOnHolds.get(grant.order.id) === "ended" ? ADD_ON_ENDED_MESSAGE : ADD_ON_PAYMENT_CONFIRMING_MESSAGE}</p> : null}
                {retryHref && grant.order.status === "expired" ? <p className="mt-2 text-sm font-semibold leading-6 text-slate-800">{REPAY_AFTER_EXPIRY_CAUTION}</p> : null}
                {retryHref ? <p className="mt-2 text-xs leading-5 text-slate-600">{creditedRecovery
                  ? "恢復會沿用原訂單、原金額與抵扣額，並再次核對付款狀態。"
                  : "這會建立新的安全付款嘗試；原訂單與失敗紀錄仍會保留，不會直接重送舊交易。"}</p> : null}
              </Card>
              );
            })}
          </section>
        )}
      </main>
    </PublicPolicyShell>
  );
}

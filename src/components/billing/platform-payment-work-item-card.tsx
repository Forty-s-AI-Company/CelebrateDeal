import Link from "next/link";
import { Card } from "@/components/ui";
import { refundSearchHref } from "@/lib/admin-refund-search";
import { formatCurrency } from "@/lib/format";
import type { PlatformPaymentWorkItemReason } from "@/lib/platform-payment-work-items";

/**
 * A21-02: what a platform finance administrator should do with a verified
 * collection that was not used (a replaced plan, an invoice payment that did
 * not settle its invoice, or a second trade of one order).
 */
const EXPLANATIONS: Record<PlatformPaymentWorkItemReason, { title: string; body: string }> = {
  plan_superseded_payment: {
    title: "這筆方案付款沒有用上",
    body: "款項已確認收到，但沒有用來開通方案：商家在付款完成前已改選別的方案，或同一個方案付了兩次。請先和商家確認，再把這筆全額退還。",
  },
  invoice_amount_mismatch: {
    title: "帳單付款金額與帳單總額不同",
    body: "款項已確認收到，但金額和帳單目前的總額不同（帳單可能在商家付款期間重新產生過），所以帳單仍是未付款。請全額退還，再請商家依帳單目前的金額重新付款。這筆事件結案前，商家不能重新付這張帳單。",
  },
  invoice_already_paid: {
    title: "帳單已由另一筆付款付清",
    body: "同一張帳單收到兩筆付款。帳單已由另一筆付清，這筆是多收的，請全額退還這筆。",
  },
  invoice_not_payable: {
    title: "收到款項時帳單不能付款",
    body: "款項已確認收到，但帳單當時不是可付款狀態，所以帳單沒有變更。請核對帳單後把這筆全額退還。",
  },
  duplicate_capture: {
    title: "同一訂單被扣款兩次",
    body: "這筆訂單已經入帳，金流又收了另一筆交易。訂單、方案、帳單與庫存都沒有變更。",
  },
};

export type PlatformPaymentWorkItemPayment = {
  id: string;
  orderNumber: string | null;
  providerTradeNo: string | null;
  currency: string;
  grossAmountCents: number;
  refundedAmountCents: number;
};

function reconciliationDetails(payload: unknown) {
  const reconciliation = payload && typeof payload === "object" ? (payload as { reconciliation?: unknown }).reconciliation : null;
  const details = reconciliation && typeof reconciliation === "object" ? reconciliation as Record<string, unknown> : {};
  return {
    secondTradeNo: typeof details.providerTradeNo === "string" ? details.providerTradeNo : null,
    reportedAmountCents: typeof details.reportedAmountCents === "number" ? details.reportedAmountCents : null,
    invoiceNumber: typeof details.invoiceNumber === "string" ? details.invoiceNumber : null,
    invoiceTotalCents: typeof details.expectedAmountCents === "number" ? details.expectedAmountCents : null,
  };
}

export function PlatformPaymentWorkItemCard({ reason, open, payload, payment }: {
  reason: PlatformPaymentWorkItemReason;
  open: boolean;
  payload: unknown;
  /** Read from server records bound to the event's own vendor. */
  payment: PlatformPaymentWorkItemPayment | null;
}) {
  const { title, body } = EXPLANATIONS[reason];
  const details = reconciliationDetails(payload);
  const duplicate = reason === "duplicate_capture";
  const rows: [string, string][] = payment ? [
    ["訂單編號", payment.orderNumber ?? "-"],
    [duplicate ? "已入帳金額" : "已收款", formatCurrency(payment.grossAmountCents, payment.currency)],
    ["已退款", formatCurrency(payment.refundedAmountCents, payment.currency)],
    ["已入帳的 PayUni 交易序號", payment.providerTradeNo ?? "-"],
    ...(duplicate ? [
      ["要退的第二筆交易序號", details.secondTradeNo ?? "-"],
      ["第二筆金額", details.reportedAmountCents === null ? "-" : formatCurrency(details.reportedAmountCents, payment.currency)],
    ] as [string, string][] : []),
    ...(details.invoiceNumber ? [["帳單編號", details.invoiceNumber]] as [string, string][] : []),
    ...(details.invoiceNumber && details.invoiceTotalCents !== null
      ? [["收款當時的帳單總額", formatCurrency(details.invoiceTotalCents, payment.currency)]] as [string, string][] : []),
  ] : [];
  return (
    <Card className="mb-6 border-orange-200 bg-orange-50">
      <h2 className="font-semibold text-orange-950">{title}{open ? "：待處理" : "（已結案）"}</h2>
      <p className="mt-1 text-sm leading-6 text-orange-900">{body}</p>
      {!open ? null : duplicate ? (
        <p data-testid="duplicate-capture-instructions" className="mt-2 text-sm font-semibold leading-6 text-orange-950">
          請只到 PayUni 後台，用下方「要退的第二筆交易序號」退款，再回到這裡結案。不要用本系統的退款功能：本系統只會退已入帳的那一筆，會把正常的訂單退掉。
        </p>
      ) : (
        <p className="mt-2 text-sm leading-6 text-orange-900">
          在本系統全額退款後，這筆事件會自動結案，退款也會留下紀錄，請優先使用。若已在 PayUni 後台退款，請回到這裡結案；這種結案不會在本系統記下退款。
        </p>
      )}
      {payment ? (
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
          {rows.map(([label, value]) => (
            <div key={label}><dt className="text-orange-800">{label}</dt><dd className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{value}</dd></div>
          ))}
        </dl>
      ) : (
        <p className="mt-3 text-sm text-orange-900">找不到這筆事件對應的交易，請從退款搜尋頁以訂單編號查詢。</p>
      )}
      {duplicate ? null : (
        <Link href={refundSearchHref({ query: payment?.orderNumber ?? null })} className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-primary hover:underline">前往退款 →</Link>
      )}
    </Card>
  );
}

import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleCheck, RotateCcw } from "lucide-react";
import { recoverExhaustedPaidWebhookAction, retryWebhookEventAction } from "@/app/actions/admin-billing-actions";
import { closeManualReconciliationAction } from "@/app/actions/webhook-reconciliation-actions";
import { RefundTransactionForm } from "@/components/billing/refund-transaction-form";
import { PlatformPaymentWorkItemCard } from "@/components/billing/platform-payment-work-item-card";
import { ReconciliationMatchedPaymentCard } from "@/components/billing/reconciliation-matched-payment-card";
import { CsrfField } from "@/components/csrf-field";
import { FormSubmitButton } from "@/components/form-submit-button";
import { Badge, Card, PageHeader } from "@/components/ui";
import { auditActionLabel, auditActorLabel } from "@/lib/audit-action-labels";
import { requireFinanceAdmin } from "@/lib/auth";
import { statusLabel } from "@/lib/status-labels";
import { invoiceStatusLabel } from "@/lib/invoice-presentation";
import { getDb } from "@/lib/db";
import { refundSearchHref } from "@/lib/admin-refund-search";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { MANUAL_RECONCILIATION_RESOLVED_STATUS, MANUAL_RECONCILIATION_STATUS } from "@/lib/payment-webhook-manual-reconciliation";
import {
  allowedManualReconciliationCloseReasons,
  isOversoldReconciliationEvent,
  isRefundCompletionReconciliationEvent,
  MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH,
  MANUAL_RECONCILIATION_CLOSE_REASONS,
  reconciliationMatchedTransactionId,
  refundCompletionFailureCategory,
  type ManualReconciliationCloseReason,
} from "@/lib/payment-webhook-manual-reconciliation-close";
import type { PayUniRefundCompletionFailure } from "@/lib/payuni-refund-completion-failure";
import { REFUND_RESULT_REFUNDED } from "@/lib/refund-return-path";
import { oversoldOrderReason } from "@/lib/oversold-payment-state";
import { PAYUNI_REFUND_ERROR_MESSAGES } from "@/lib/payuni-refund-outcome";
import { platformPaymentWorkItemReason } from "@/lib/platform-payment-work-items";
import { findExhaustedPaidRecoveryPaymentStatus, isRecoverableExhaustedPaidEvent } from "@/lib/payment-webhook-exhausted-recovery";
import { loadOversoldRefundDefaults, type RefundFormDefaults } from "@/lib/oversold-refund-prefill";
import { reconcileWebhookEvent } from "@/lib/reconciliation";
import { redactSensitivePayload } from "@/lib/redaction";

// The webhook retry Server Action can schedule the paid receipt email with
// `after()` inside this limit (see IMMEDIATE_EMAIL_DISPATCH_MAX_DURATION_SECONDS).
export const maxDuration = 60;

function statusTone(status: string) {
  if (status === "processed") return "green" as const;
  if (status === "failed") return "orange" as const;
  if (status === "received") return "blue" as const;
  if (status === MANUAL_RECONCILIATION_STATUS) return "red" as const;
  if (status === MANUAL_RECONCILIATION_RESOLVED_STATUS) return "green" as const;
  return "gray" as const;
}

const CLOSED_HOLD_MESSAGES = {
  removed: "已結案：事件已移出待處理清單，交易的人工對帳保留已移除。被保留的庫存會在保留期限過後，由系統排程的逾期清理依未付款流程釋放（交易與訂單轉為過期、升級折抵額度退回）。金額、付款狀態與退款紀錄都沒有變更。",
  kept: "已結案：事件已移出待處理清單。同一筆交易還有其他待人工對帳事件，交易保留與庫存維持不變；全部結案後才會移除保留。",
  none: "已結案：事件已移出待處理清單。這筆事件沒有需要移除的交易保留（找不到對應交易、交易沒有保留，或交易已不是待付款），交易與庫存都沒有變更。",
} as const;

const CLOSE_RESULT_MESSAGES = {
  already_closed: "這筆事件先前已經結案，這次沒有再做任何變更。",
  not_pending: "這筆事件目前不在「待人工對帳」狀態，沒有變更。",
  // A9-01: closing an oversold work item as refunded at the provider books that refund.
  refund_booked: "已結案，並在本系統記下這筆金流後台退款：剩餘款項、金流費與平台費全數退回商家（商家不負擔售完訂單的費用），交易標為已退款。這筆退款記在本月的月結（本月已鎖定時記在之後第一個未鎖定的月份）；若收款月份已經撥款給商家，會從記帳的這個月扣回。",
} as const;

const CLOSE_ERROR_MESSAGES = {
  reason: "請選擇結案原因。",
  note: `備註最多 ${MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH} 字。`,
  note_required: "選擇「其他」時請在備註說明原因。",
  confirm: "請勾選確認後再結案。",
  reason_not_allowed: "這筆是「付款後商品已售完」的退款工作，款項已確認收到，只能選「已在金流後台全額退款給買家」或「其他（請在備註說明）」。",
  reason_not_allowed_refund_completion: "這筆是「金流已退款、本系統沒有記帳」的對帳工作，錢已經退出去了，只能選「其他（請在備註說明）」並寫下處理方式。",
  // A21-02: collected money that was not used (platform-payment-work-items.ts).
  reason_not_allowed_collected: "這筆款項已確認收到，只能選「已在金流後台全額退款」或「其他（請在備註說明）」。",
  note_required_collected: "選「已在金流後台全額退款」時，請在備註填寫金流的退款編號或退款日期，方便之後對帳。這次沒有結案。",
  conflict: "結案時剛好有其他處理（例如金流重送同一筆通知）在更新同一筆資料，這次沒有任何變更。請重新整理頁面確認狀態後再試一次。",
  refund_in_progress: "這筆交易還有一筆平台退款在等金流結果，這次沒有結案也沒有記帳。請先到退款對帳頁確認那筆退款的結果，再回來處理。",
  // A9-01 review MINOR-4: this close books a refund, so it needs something to reconcile it with.
  note_required_provider_refund: "選「已在金流後台全額退款給買家」會在本系統記下這筆退款，請在備註填寫金流的退款編號或退款日期，方便之後對帳。這次沒有結案也沒有記帳。",
} as const;

/** Outcome codes `refundPaymentTransactionAction` adds when it returns to this page (A7). */
const REFUND_ERROR_MESSAGES = {
  refund: "退款沒有建立：請確認退款金額、退金流費與退平台費沒有超過可退金額，且交易狀態可以退款。",
  refund_provider_unsupported: "這筆交易的付款方式在目前環境不能退款，系統沒有建立任何退款。",
  refund_already_processed: "此交易已完成退款，系統沒有再次送出退款請求。",
  refund_reconciliation_required: "付款服務結果尚未確認。系統已保留退款並停止重送，請使用該交易的退款終態對帳。",
  // A8-03: PayUni refund outcomes (payuni-refund-outcome.ts), incl. "refunded, not booked".
  ...PAYUNI_REFUND_ERROR_MESSAGES,
} as const;

/** F-5: outcomes of `recoverExhaustedPaidWebhookAction` (`?recover=` / `?recoverError=`). */
const RECOVER_RESULT_MESSAGES = {
  recovered: "已重新入帳：這筆付款通知已經走完一般入帳流程，交易轉為已付款，開通、收據、佣金與付款後自動化都照一般付款處理（只會發生一次）。",
  already_processed: "這筆付款通知先前已經入帳（可能是補單排程或金流重送先完成），這次沒有再做任何變更。",
  // F-5 review m-1: this administrator's booking committed; a step after it failed.
  recovered_post_commit_failed: "這次已重新入帳，交易轉為已付款（只會發生一次）；但入帳之後的步驟（例如電子發票）發生錯誤，已記入稽核紀錄並通知工程。請不要再按重新入帳，請找工程確認後續步驟。",
} as const;

/** F-5 review n-3: payment states that already hold a booking, and how they read. */
const BOOKED_PAYMENT_STATUS_LABELS: Record<string, string> = {
  paid: "已付款",
  partially_refunded: "部分退款",
  refunded: "已退款",
};

const RECOVER_ERROR_MESSAGES = {
  confirm: "請先勾選「已在 PayUni 後台確認這筆已付款且金額相符」再重新入帳。",
  already_settled: "這筆交易已經是已付款（或已退款），系統沒有重新入帳，也沒有變更任何資料。",
  claimed_elsewhere: "這筆付款通知正在由補單排程，或另一位管理員的重新入帳處理中，這次沒有入帳，也沒有變更任何資料。通常幾分鐘內會完成，請稍後重新整理頁面確認結果。若處理中途中斷，約 10～15 分鐘後系統會把它退回「重試已用盡」並發出告警，屆時可以再重新入帳；超過 30 分鐘仍沒有變化，請找工程協助。",
  failed: "重新入帳時又失敗了，交易沒有任何變更，這筆通知維持「重試已用盡」。請稍後再試；若一直失敗請找工程協助。",
  amount_mismatch: "通知的金額或幣別和本系統的交易紀錄不一致，系統不會入帳。請到金流後台核對後找工程協助。",
  vendor_mismatch: "這筆通知記錄的商家和交易的商家不一致，系統不會入帳。請找工程協助。",
  transaction_mismatch: "這筆通知對不上本系統的交易（訂單編號或金流不同，或交易已不是待付款／逾期狀態），系統不會入帳。",
  transaction_not_found: "找不到這筆通知對應的唯一一筆交易，系統不會入帳。",
  invalid_payload: "這筆通知保存的內容無法重新驗證，系統不會入帳。請找工程協助。",
  legacy_unprovable: "這是舊格式的付款通知，無法重新證明付款結果，系統不會自動入帳。請改用待人工對帳流程處理。",
  not_paid_event: "只有「已付款」通知可以重新入帳。",
  not_exhausted: "這筆通知目前不是「重試已用盡」，請改用一般的手動重送，或等系統自動重試。",
  event_mismatch: "這筆通知的內容和通知紀錄不一致，系統不會入帳。請找工程協助。",
} as const;

function closeResultMessage(query: { close?: string; hold?: string } | undefined) {
  if (query?.close === "closed") return lookupMessage(CLOSED_HOLD_MESSAGES, query.hold) ?? CLOSED_HOLD_MESSAGES.none;
  return lookupMessage(CLOSE_RESULT_MESSAGES, query?.close);
}

function lookupMessage<T extends Record<string, string>>(messages: T, value: unknown) {
  return typeof value === "string" && Object.hasOwn(messages, value) ? messages[value as keyof T] : null;
}

function ManualReconciliationCloseCard({ eventId, allowedReasons, oversold, collectedPayment }: {
  eventId: string;
  allowedReasons: readonly ManualReconciliationCloseReason[];
  /** A9-01: closing an oversold work item as refunded at the provider books that refund. */
  oversold: boolean;
  /** A21-02: a collected payment that was not used; refunding it at the provider needs a note. */
  collectedPayment: boolean;
}) {
  const noteRequiredForRefund = oversold || collectedPayment;
  // A7 / A8-03: only the reasons that fit this kind of event are offered
  // (the close action enforces the same list).
  const reasons = Object.entries(MANUAL_RECONCILIATION_CLOSE_REASONS)
    .filter(([value]) => allowedReasons.includes(value as ManualReconciliationCloseReason));
  return (
    <Card className="mb-6 border-red-200 bg-red-50">
      <h2 className="font-semibold text-red-900">待人工對帳：結案</h2>
      <p className="mt-1 text-sm text-red-800">
        先在金流後台確認並處理完這筆交易，再回來結案。結案只會把這筆事件移出待處理清單，並在同一筆交易沒有其他待處理事件時移除人工對帳保留；
        {oversold ? "除了下方「已在金流後台全額退款」的記帳之外，" : ""}不會更改任何金額、付款狀態或退款紀錄，也不會呼叫金流。被保留的庫存之後由系統的逾期清理依未付款流程釋放。
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-800">
        {collectedPayment ? (
          <li>結案後，金流再送來同一筆通知也不會重新開啟這筆事件。</li>
        ) : (
          <li>若金流之後又送來同一筆通知、或補單排程再次查到同樣的異常，系統會重新列入待人工對帳（可能是同一筆或另開一筆），屆時需要再處理一次。</li>
        )}
        {oversold ? (
          <li data-testid="close-books-provider-refund">選「已在金流後台全額退款給買家」時：結案會在本系統記下這筆全額退款（剩餘款項、金流費與平台費全數退回商家），交易標為已退款，月結照平台退款一樣扣回；不會呼叫金流。請確認退款已在金流後台完成，並在備註<strong>必填</strong>退款日期或金流的退款編號。選「其他」不會記帳。</li>
        ) : (
          <li>選「已在金流後台全額退款給買家」時：結案不會在本系統建立退款紀錄、也不會把交易標成已退款；請確認退款已在金流後台完成，並在備註記下退款日期或金流的退款編號。</li>
        )}
      </ul>
      <form action={closeManualReconciliationAction} className="mt-4 grid gap-4 md:max-w-xl">
        <CsrfField />
        <input type="hidden" name="id" value={eventId} />
        <label className="grid gap-1.5 text-sm font-medium text-slate-700">
          結案原因
          <select name="reason" required defaultValue="" className="h-11 rounded-md border border-border-control bg-white px-3 text-sm focus:border-primary">
            <option value="" disabled>請選擇</option>
            {reasons.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1.5 text-sm font-medium text-slate-700">
          {noteRequiredForRefund ? "備註（選「其他」或「已在金流後台全額退款」時必填）" : "備註（選填，選「其他」時必填）"}
          <textarea
            name="note"
            rows={3}
            maxLength={MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH}
            className="rounded-md border border-border-control bg-white px-3 py-2 text-sm focus:border-primary"
          />
          <span className="text-xs font-normal text-slate-600">最多 {MANUAL_RECONCILIATION_CLOSE_NOTE_MAX_LENGTH} 字，請勿填寫卡號或買家個資。</span>
        </label>
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
          我已在金流後台確認並處理完這筆交易，了解結案後交易保留會移除、庫存會在保留期限過後釋放。
        </label>
        <div>
          <FormSubmitButton pendingChildren="結案中…" pendingMessage="正在結案這筆待人工對帳事件，請勿重複送出。" className="inline-flex min-h-11 items-center gap-2 rounded-md bg-red-700 px-4 text-sm font-semibold text-white hover:bg-red-800">
            <CircleCheck size={16} />
            結案
          </FormSubmitButton>
        </div>
      </form>
    </Card>
  );
}

type OversoldPayment = {
  id: string;
  vendorId: string;
  status: string;
  orderNumber: string | null;
  providerName: string;
  currency: string;
  grossAmountCents: number;
  refundedAmountCents: number;
  gatewayFeeCents: number;
  platformFeeCents: number;
  _count: { refunds: number };
};

/**
 * A7: the refund work item of a payment collected after its stock sold out.
 * The payment is read from server records bound to the event's vendor; the
 * refund itself goes through the one platform refund action, which re-reads
 * and validates everything and returns here.
 */
function OversoldRefundCard({ eventId, open, payment, defaults, cancelledOrder }: {
  eventId: string;
  open: boolean;
  payment: OversoldPayment | null;
  defaults: RefundFormDefaults | undefined;
  /**
   * A8-04: the payment's order is cancelled (same refund work, different
   * wording). Read from the order status, the same basis as the buyer and
   * merchant pages (oversoldOrderReason).
   */
  cancelledOrder: boolean;
}) {
  const subject = cancelledOrder ? "訂單取消後才收到款項" : "付款後商品已售完";
  const refundSearch = refundSearchHref({ query: payment?.orderNumber ?? null });
  const remainingCents = payment ? payment.grossAmountCents - payment.refundedAmountCents : 0;
  const refundable = Boolean(payment)
    && open
    && payment!._count.refunds === 0
    && (payment!.status === "paid" || payment!.status === "partially_refunded")
    && remainingCents > 0;
  return (
    <Card className="mb-6 border-orange-200 bg-orange-50">
      <h2 className="font-semibold text-orange-950">{open ? `${subject}：待退款` : `${subject}（已結案）`}</h2>
      {open ? (
        <p className="mt-1 text-sm leading-6 text-orange-900">
          {cancelledOrder
            ? "買家的款項已確認收到，但這筆訂單在付款完成前已取消，不會出貨或開通。請把款項全額退給買家。"
            : "買家的款項已確認收到，但商品在付款完成前已售完，訂單不會成立、不會出貨或開通。請把款項全額退給買家。"}
          在本系統完成全額退款後，這筆事件會自動結案；若是在金流後台退款，請回到這裡用「已在金流後台全額退款給買家」結案。
        </p>
      ) : (
        <p className="mt-1 text-sm leading-6 text-orange-900">這筆退款工作已結案。下方是這筆交易目前的收款與退款金額。</p>
      )}
      {payment ? (
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
          <div><dt className="text-orange-800">訂單編號</dt><dd className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{payment.orderNumber ?? "-"}</dd></div>
          <div><dt className="text-orange-800">已收款</dt><dd className="font-semibold text-slate-950">{formatCurrency(payment.grossAmountCents, payment.currency)}</dd></div>
          <div><dt className="text-orange-800">已退款</dt><dd className="font-semibold text-slate-950">{formatCurrency(payment.refundedAmountCents, payment.currency)}</dd></div>
        </dl>
      ) : (
        <p className="mt-3 text-sm text-orange-900">找不到這筆事件對應的交易，請從退款搜尋頁以訂單編號查詢。</p>
      )}
      <div className="mt-4 flex flex-wrap gap-4 text-sm">
        <Link href={refundSearch} className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline">前往退款 →</Link>
        {payment && payment._count.refunds > 0 && payment.providerName === "payuni" ? (
          <Link href={`/admin/billing/refund-reconciliation/${encodeURIComponent(payment.id)}`} className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline">開啟退款對帳（有處理中的退款）→</Link>
        ) : null}
      </div>
      {refundable && payment ? (
        <div className="mt-2 md:max-w-xl">
          <p className="text-sm font-medium text-orange-950">
            也可以直接在這裡退款，完成後會回到本頁。已預填全額退款，金流費與平台費也全數退回商家（{cancelledOrder ? "已取消的訂單" : "售完"}不是成立的銷售，商家不負擔任何費用）。
          </p>
          <RefundTransactionForm
            transactionId={payment.id}
            returnTo={`/admin/billing/webhooks/${encodeURIComponent(eventId)}`}
            defaults={defaults}
          />
        </div>
      ) : null}
    </Card>
  );
}

const REFUND_COMPLETION_STATE_CHANGED = "送出後這筆交易的狀態或已退金額變了（例如另一個處理已先記了退款），本系統不能照原樣記這筆退款。請到退款對帳頁核對 PayUni 實際退款金額；對不上請找工程協助。";
const REFUND_COMPLETION_ACCOUNTING_MISMATCH = "方案訂閱、商家帳單、聯盟佣金或課程分潤紀錄無法承接這筆退款，退款對帳通常也記不進去，請找工程協助。";

/** A8-03 (review m-3): fixed plain-language causes; the raw error is never shown. */
const REFUND_COMPLETION_FAILURE_MESSAGES: Record<PayUniRefundCompletionFailure, string> = {
  transaction_conflict: "記帳時一直有其他處理同時更新這筆交易（重試 3 次仍衝突）。通常可以直接到退款對帳頁向 PayUni 查詢後記帳。",
  unexpected: "記帳時發生非預期的系統錯誤。可以先到退款對帳頁試著記帳；仍失敗請找工程協助。",
  provider_event_already_booked: "PayUni 回覆的退款序號，本系統已經記在這筆交易的另一筆退款上。請到退款對帳頁核對 PayUni 實際退了幾筆；對不上請找工程協助。",
  transaction_not_found: REFUND_COMPLETION_STATE_CHANGED,
  provider_mismatch: REFUND_COMPLETION_STATE_CHANGED,
  transaction_not_refundable: REFUND_COMPLETION_STATE_CHANGED,
  refund_in_progress: REFUND_COMPLETION_STATE_CHANGED,
  amount_exceeds_remaining: REFUND_COMPLETION_STATE_CHANGED,
  fee_exceeds_remaining: REFUND_COMPLETION_STATE_CHANGED,
  order_not_refundable: "送出後訂單狀態變了，訂單無法收這筆退款，退款對帳通常也記不進去，請找工程協助處理訂單與退款紀錄。",
  platform_subscription_mismatch: REFUND_COMPLETION_ACCOUNTING_MISMATCH,
  invoice_mismatch: REFUND_COMPLETION_ACCOUNTING_MISMATCH,
  affiliate_calculation_mismatch: REFUND_COMPLETION_ACCOUNTING_MISMATCH,
  course_allocation_mismatch: REFUND_COMPLETION_ACCOUNTING_MISMATCH,
};
const REFUND_COMPLETION_FAILURE_UNKNOWN = "失敗原因沒有記錄或無法辨識。請到退款對帳頁核對；無法記帳時請找工程協助。";

/**
 * A8-03: PayUni accepted a platform refund that this system could not book.
 * The payment is read from server records bound to the event's vendor.
 */
function RefundCompletionCard({ open, payment, failure }: {
  open: boolean;
  payment: { id: string; orderNumber: string | null } | null;
  failure: string | null;
}) {
  const cause = lookupMessage(REFUND_COMPLETION_FAILURE_MESSAGES, failure) ?? REFUND_COMPLETION_FAILURE_UNKNOWN;
  return (
    <Card className="mb-6 border-red-200 bg-red-50">
      <h2 className="font-semibold text-red-950">{open ? "金流已退款，本系統尚未記帳" : "金流已退款、本系統未記帳（已結案）"}</h2>
      <p className="mt-1 text-sm leading-6 text-red-900">
        平台退款送出後，PayUni 已接受退款，但本系統記帳時檢查沒有通過，所以交易、訂單與佣金都還沒有扣掉這筆退款。請勿再退款（包括 PayUni 後台）。
        請到退款對帳頁向 PayUni 查詢後記帳；處理完再回到這裡，以「其他」並在備註寫下處理方式結案。
      </p>
      <p data-testid="refund-completion-failure" className="mt-2 text-sm leading-6 text-red-900">
        <span className="font-semibold">沒有記帳的原因：</span>{cause}
      </p>
      <p data-testid="refund-completion-hold-reminder" className="mt-2 text-sm font-semibold leading-6 text-red-950">
        結案只會關閉這張對帳工作，不會解除退款保留：這筆交易仍有一筆「處理中的退款」，在退款對帳頁記帳（或依該頁規則解除保留）之前，這筆交易都不能再退款。
      </p>
      {payment ? (
        <div className="mt-3 flex flex-wrap gap-4 text-sm">
          <span className="text-red-900">訂單編號：<span className="font-semibold text-slate-950 [overflow-wrap:anywhere]">{payment.orderNumber ?? "-"}</span></span>
          <Link href={`/admin/billing/refund-reconciliation/${encodeURIComponent(payment.id)}`} className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline">開啟退款對帳 →</Link>
        </div>
      ) : (
        <p className="mt-3 text-sm text-red-900">找不到這筆事件對應的交易，請從退款搜尋頁以訂單編號查詢。</p>
      )}
    </Card>
  );
}

/** A8-03: the unbooked refund's payment, bound to the event's own vendor (no vendor, no payment). */
async function loadRefundCompletionPayment(event: { vendorId: string | null; payload: Parameters<typeof reconciliationMatchedTransactionId>[0] }) {
  const transactionId = reconciliationMatchedTransactionId(event.payload);
  if (!transactionId || !event.vendorId) return null;
  return getDb().paymentTransaction.findFirst({
    where: { id: transactionId, vendorId: event.vendorId },
    select: { id: true, orderNumber: true },
  });
}

/** A21-02: the unused payment, bound to the event's own vendor (no vendor, no payment). */
async function loadPlatformPaymentWorkItem(event: { eventId: string; vendorId: string | null; payload: Parameters<typeof reconciliationMatchedTransactionId>[0] }) {
  const reason = platformPaymentWorkItemReason(event);
  if (!reason) return null;
  const transactionId = reconciliationMatchedTransactionId(event.payload);
  if (!transactionId || !event.vendorId) return { reason, payment: null };
  const payment = await getDb().paymentTransaction.findFirst({
    where: { id: transactionId, vendorId: event.vendorId },
    select: { id: true, orderNumber: true, providerTradeNo: true, currency: true, grossAmountCents: true, refundedAmountCents: true },
  });
  return { reason, payment };
}

/**
 * A21-14: the payment of a manual event that no other card explains
 * (`explained`), bound to the event's own vendor (no vendor, no payment).
 */
async function loadMatchedPayment(
  event: { status: string; vendorId: string | null; payload: Parameters<typeof reconciliationMatchedTransactionId>[0] },
  explained: readonly unknown[],
) {
  const manual = [MANUAL_RECONCILIATION_STATUS, MANUAL_RECONCILIATION_RESOLVED_STATUS].includes(event.status) && !explained.some(Boolean);
  const transactionId = manual ? reconciliationMatchedTransactionId(event.payload) : null;
  if (!transactionId || !event.vendorId) return null;
  return getDb().paymentTransaction.findFirst({
    where: { id: transactionId, vendorId: event.vendorId },
    select: { orderNumber: true, status: true, providerTradeNo: true, createdAt: true, pendingReconciliation: { select: { status: true } } },
  });
}

function PlatformPaymentWorkItemSection({ workItem, event }: {
  workItem: Awaited<ReturnType<typeof loadPlatformPaymentWorkItem>>;
  event: { status: string; payload: unknown };
}) {
  if (!workItem) return null;
  return <PlatformPaymentWorkItemCard reason={workItem.reason} open={event.status === MANUAL_RECONCILIATION_STATUS} payload={event.payload} payment={workItem.payment} />;
}

function closeErrorMessage(closeError: string | undefined, kind: { refundCompletion: boolean; collectedPayment: boolean }) {
  const wording: Record<string, string> = kind.refundCompletion
    ? { reason_not_allowed: "reason_not_allowed_refund_completion" }
    : kind.collectedPayment
      ? { reason_not_allowed: "reason_not_allowed_collected", note_required_provider_refund: "note_required_collected" }
      : {};
  return lookupMessage(CLOSE_ERROR_MESSAGES, closeError && Object.hasOwn(wording, closeError) ? wording[closeError] : closeError);
}

const CHECK_VALUE_LABELS: Record<string, string> = {
  missing: "找不到",
  none: "無",
  "Invalid payload": "內容格式不正確",
  "Valid internal payment payload": "格式正確的付款資料",
  "missing webhook vendor scope": "尚未歸屬商家",
  "invoiceId in trusted checkout metadata": "付款資料中的帳單編號",
  "issued or overdue while payment is not settled": "付款完成前應為待付款或已逾期",
};

/** Names shown for the checks; `check.label` stays as it is in the exported file. */
const CHECK_LABELS: Record<string, string> = {
  payload: "通知內容格式",
  system_reconciliation_item: "待人工對帳事項",
  transaction_exists: "通知的訂單是否對得到交易",
  invoice_identity: "帳單付款是否對得到帳單",
  invoice_amount: "帳單總額與交易金額",
  invoice_status: "帳單狀態與交易狀態",
  transaction_amount: "通知金額與交易金額",
  refund_total: "退款紀錄與交易已退金額",
  affiliate_commission: "推廣碼與推廣佣金",
};

/** A21-12: statuses and placeholders in the checks are shown in Chinese; ids and amounts as they are. */
function checkValue(key: string, value: string) {
  if (Object.hasOwn(CHECK_VALUE_LABELS, value)) return CHECK_VALUE_LABELS[value];
  return key === "invoice_status" ? invoiceStatusLabel(value) : value;
}

function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-[520px] max-w-full overflow-auto rounded-lg bg-slate-950 p-4 text-xs leading-6 text-slate-100">
      {JSON.stringify(redactSensitivePayload(value), null, 2)}
    </pre>
  );
}

function PayUniDiagnosticsCard({ diagnostics }: { diagnostics: unknown }) {
  const data = diagnostics as {
    payuni?: {
      receivedFields?: string[];
      expectedCheckoutFormFields?: string[];
      encryptInfo?: { present?: boolean; length?: number };
      hashInfo?: { present?: boolean; length?: number };
      hashInfoVerification?: string;
      dashboardChecklist?: string[];
    };
  };
  if (!data?.payuni) return null;

  return (
    <Card className="mb-6 border-blue-100 bg-blue-50/60">
      <div className="grid gap-5 xl:grid-cols-[1.1fr_1fr]">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-950">PayUni EncryptInfo / HashInfo 診斷</h2>
            <Badge tone={data.payuni.hashInfoVerification === "pass" ? "green" : data.payuni.hashInfoVerification === "fail" ? "orange" : "gray"}>
              {statusLabel("finance", data.payuni.hashInfoVerification ?? "not_checked")}
            </Badge>
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-blue-100 bg-white p-3">
              <p className="text-xs font-semibold uppercase text-slate-500">EncryptInfo</p>
              <p className="mt-1 font-mono text-sm text-slate-800">{data.payuni.encryptInfo?.present ? `有提供 · ${data.payuni.encryptInfo.length} 字元` : "沒有提供"}</p>
            </div>
            <div className="rounded-lg border border-blue-100 bg-white p-3">
              <p className="text-xs font-semibold uppercase text-slate-500">HashInfo</p>
              <p className="mt-1 font-mono text-sm text-slate-800">{data.payuni.hashInfo?.present ? `有提供 · ${data.payuni.hashInfo.length} 字元` : "沒有提供"}</p>
            </div>
          </div>
          <p className="mt-3 text-sm text-slate-600">
            此區只顯示欄位存在、長度與驗簽結果；HashKey / HashIV 不會被儲存或顯示。
          </p>
        </div>
        <div className="rounded-xl border border-blue-100 bg-white p-4">
          <p className="text-sm font-semibold text-slate-950">PayUni 後台設定檢查</p>
          <ul className="mt-3 space-y-2 text-sm text-slate-600">
            {(data.payuni.dashboardChecklist ?? []).map((item) => <li key={item}>- {item}</li>)}
          </ul>
          <p className="mt-4 text-xs text-slate-500">
            收到的欄位：{(data.payuni.receivedFields ?? []).join(", ") || "-"}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            應有的欄位：{(data.payuni.expectedCheckoutFormFields ?? []).join(", ") || "-"}
          </p>
        </div>
      </div>
    </Card>
  );
}

/**
 * F-5 (money audit 2026-12-16): a verified paid callback whose automatic
 * retries ran out. Platform finance confirms the payment at PayUni and
 * re-books it through the normal payment pipeline (the action re-checks the
 * event, the payment, its vendor and the amount from server records).
 */
function ExhaustedPaidRecoveryCard({ eventId }: { eventId: string }) {
  return (
    <Card className="mb-6 border-orange-200 bg-orange-50">
      <h2 className="font-semibold text-orange-950">付款通知重試已用盡：確認付款後重新入帳</h2>
      <p className="mt-1 text-sm leading-6 text-orange-900">
        這筆「已付款」通知在系統暫時故障時用完了自動重試次數，金流再送來也不會處理，所以交易可能還停在待付款或逾期。
        請先到 PayUni 後台確認這筆交易<strong>已付款、金額與訂單金額相同</strong>，再按「重新入帳」。
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-orange-900">
        <li>系統會用這筆通知走一次一般的入帳流程，並重新檢查金額、商店代號、訂單編號與商家；任何一項不符都不會入帳。</li>
        <li>商品若已售完或訂單已過期，會照一般「晚到付款」的規則處理（例如建立售完退款工作），不會直接開通。</li>
        <li>同一筆付款只會入帳一次；補單排程或金流重送先完成時，這裡不會再做任何變更。操作會寫入稽核紀錄。</li>
      </ul>
      <form action={recoverExhaustedPaidWebhookAction} className="mt-4 grid gap-3 md:max-w-xl">
        <CsrfField />
        <input type="hidden" name="id" value={eventId} />
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
          我已在 PayUni 後台確認這筆已付款且金額相符。
        </label>
        <div>
          <FormSubmitButton pendingChildren="入帳中…" pendingMessage="正在重新入帳這筆付款通知，請勿重複送出。" className="inline-flex min-h-11 items-center gap-2 rounded-md bg-orange-700 px-4 text-sm font-semibold text-white hover:bg-orange-800">
            <RotateCcw size={16} />
            重新入帳
          </FormSubmitButton>
        </div>
      </form>
    </Card>
  );
}

/**
 * F-5: the re-booking result and error banners and, for an exhausted paid
 * event, the re-booking card; once its payment is booked (n-3), one line
 * saying so instead. Both banners show whenever the query names a known
 * outcome, also once the event has moved on (`retrying` while another
 * recovery holds it, `processed` once that one booked it), when the card is gone.
 */
function ExhaustedPaidRecoverySection({ eventId, exhaustedPaid, paymentStatus, query }: {
  eventId: string;
  exhaustedPaid: boolean;
  paymentStatus: string | null;
  query: { recover?: string; recoverError?: string } | undefined;
}) {
  const recoverResult = lookupMessage(RECOVER_RESULT_MESSAGES, query?.recover);
  const recoverError = lookupMessage(RECOVER_ERROR_MESSAGES, query?.recoverError);
  const bookedLabel = paymentStatus && Object.hasOwn(BOOKED_PAYMENT_STATUS_LABELS, paymentStatus) ? BOOKED_PAYMENT_STATUS_LABELS[paymentStatus] : null;
  return (
    <>
      {recoverResult ? (
        <p role="status" data-testid="webhook-recover-result" className="mb-6 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{recoverResult}</p>
      ) : null}
      {recoverError ? (
        <p role="alert" data-testid="webhook-recover-error" className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800">{recoverError}</p>
      ) : null}
      {exhaustedPaid && bookedLabel ? (
        <p data-testid="webhook-recover-already-booked" className="mb-6 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
          這筆付款通知對應的交易已經入帳（目前狀態：{bookedLabel}），不需要重新入帳。
        </p>
      ) : null}
      {exhaustedPaid && !bookedLabel ? <ExhaustedPaidRecoveryCard eventId={eventId} /> : null}
    </>
  );
}

/** A8-04: the oversold payment belongs to an order that was cancelled before it was paid. */
function isCancelledOrderPayment(payment: { primaryCommerceOrder: { status: string } | null } | null) {
  return oversoldOrderReason(payment?.primaryCommerceOrder?.status ?? "") === "order_cancelled";
}

export default async function AdminBillingWebhookDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ close?: string; hold?: string; closeError?: string; result?: string; error?: string; recover?: string; recoverError?: string }>;
}) {
  await requireFinanceAdmin();
  const { id } = await params;
  const query = await searchParams;
  const closeResult = closeResultMessage(query);
  const event = await getDb().webhookEvent.findUnique({
    where: { id },
    include: { vendor: true },
  });
  if (!event) notFound();

  const audits = await getDb().auditLog.findMany({
    where: { targetType: "WebhookEvent", targetId: event.id },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  const reconciliation = await reconcileWebhookEvent(event);

  const payload = event.payload as { raw?: unknown; normalized?: unknown; diagnostics?: unknown };
  const oversold = isOversoldReconciliationEvent(event);
  const refundCompletion = isRefundCompletionReconciliationEvent(event);
  const workItem = await loadPlatformPaymentWorkItem(event);
  const closeError = closeErrorMessage(query?.closeError, { refundCompletion, collectedPayment: workItem !== null });
  const refundCompletionPayment = refundCompletion ? await loadRefundCompletionPayment(event) : null;
  const matchedPayment = await loadMatchedPayment(event, [oversold, refundCompletion, workItem]);
  // A7: the payment named by the event, bound to the event's own vendor (no vendor, no payment).
  const matchedTransactionId = oversold ? reconciliationMatchedTransactionId(event.payload) : null;
  const oversoldPayment = matchedTransactionId && event.vendorId
    ? await getDb().paymentTransaction.findFirst({
      where: { id: matchedTransactionId, vendorId: event.vendorId },
      select: {
        id: true, vendorId: true, status: true, orderNumber: true, providerName: true, currency: true,
        grossAmountCents: true, refundedAmountCents: true, gatewayFeeCents: true, platformFeeCents: true,
        _count: { select: { refunds: { where: { status: "pending" } } } },
        // The order is reached through the payment's vendor-bound relation.
        primaryCommerceOrder: { select: { status: true } },
      },
    })
    : null;
  const oversoldForCancelledOrder = isCancelledOrderPayment(oversoldPayment);
  // A7 review M-1: an oversold refund returns the remaining amount and both remaining fees.
  const oversoldDefaults = oversoldPayment && event.status === MANUAL_RECONCILIATION_STATUS
    ? (await loadOversoldRefundDefaults(getDb(), [oversoldPayment])).get(oversoldPayment.id)
    : undefined;
  const refundError = lookupMessage(REFUND_ERROR_MESSAGES, query?.error);
  const refundCompleted = query?.result === REFUND_RESULT_REFUNDED;
  const exhaustedPaid = isRecoverableExhaustedPaidEvent(event);
  const exhaustedPaidPaymentStatus = exhaustedPaid ? await findExhaustedPaidRecoveryPaymentStatus(getDb(), event) : null;

  return (
    <>
      <PageHeader
        title="系統通知詳情"
        description={`${event.provider} · ${event.eventId}`}
        action={(
          <div className="flex flex-wrap items-center gap-4">
            {/* No `download` attribute: the route already answers with
                content-disposition: attachment, and a stale MFA step-up must
                be able to navigate to /mfa/verify instead of saving that
                page as a file (A9-a). */}
            <a
              href={`/admin/billing/webhooks/${event.id}/reconciliation`}
              className="text-sm font-semibold text-primary hover:underline"
            >
              匯出對帳 JSON
            </a>
            <Link href="/admin/billing/webhooks" className="text-sm font-semibold text-primary hover:underline">返回列表</Link>
          </div>
        )}
      />

      <div className="mb-6 grid gap-4 md:grid-cols-4">
        <Card>
          <p className="text-sm text-slate-500">狀態</p>
          <p className="mt-2"><Badge tone={statusTone(event.status)}>{statusLabel("finance", event.status)}</Badge></p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">商家</p>
          <p className="mt-2 font-semibold text-slate-950">{event.vendor?.name ?? "-"}</p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">重試次數</p>
          <p className="mt-2 font-semibold text-slate-950">{event.retryCount} / {event.maxRetries}</p>
        </Card>
        <Card>
          <p className="text-sm text-slate-500">處理時間</p>
          <p className="mt-2 text-sm font-semibold text-slate-950">{event.processedAt ? formatDateTime(event.processedAt) : "尚未完成"}</p>
        </Card>
      </div>

      {closeResult ? (
        <p role="status" className="mb-6 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{closeResult}</p>
      ) : null}
      {/* A conflict is explained whatever the event's state now is: the race that
          caused it may have closed or reopened the event meanwhile. */}
      {closeError && (event.status === MANUAL_RECONCILIATION_STATUS || query?.closeError === "conflict") ? (
        <p role="alert" className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800">{closeError}</p>
      ) : null}

      {refundCompleted ? (
        <p role="status" data-testid="webhook-refund-completed" className="mb-6 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900">
          退款已完成，交易狀態與已退金額已更新。全額退款時這筆事件會自動結案；部分退款時事件維持待處理。
        </p>
      ) : null}
      {refundError ? (
        <p role="alert" data-testid="webhook-refund-error" className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-900">{refundError}</p>
      ) : null}

      {oversold ? <OversoldRefundCard eventId={event.id} open={event.status === MANUAL_RECONCILIATION_STATUS} payment={oversoldPayment} defaults={oversoldDefaults} cancelledOrder={oversoldForCancelledOrder} /> : null}

      {refundCompletion ? <RefundCompletionCard open={event.status === MANUAL_RECONCILIATION_STATUS} payment={refundCompletionPayment} failure={refundCompletionFailureCategory(event.payload)} /> : null}

      <PlatformPaymentWorkItemSection workItem={workItem} event={event} />

      <ReconciliationMatchedPaymentCard payload={event.payload} payment={matchedPayment} />

      {event.status === MANUAL_RECONCILIATION_STATUS ? <ManualReconciliationCloseCard eventId={event.id} allowedReasons={allowedManualReconciliationCloseReasons(event)} oversold={oversold} collectedPayment={workItem !== null} /> : null}

      <ExhaustedPaidRecoverySection eventId={event.id} exhaustedPaid={exhaustedPaid} paymentStatus={exhaustedPaidPaymentStatus} query={query} />

      {event.status === "failed" && !exhaustedPaid ? (
        <Card className="mb-6 border-orange-200 bg-orange-50">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <h2 className="font-semibold text-orange-900">處理失敗</h2>
              <p className="mt-1 text-sm text-orange-700">{event.errorMessage ?? "未記錄錯誤訊息"}</p>
            </div>
            <form action={retryWebhookEventAction}>
              <CsrfField />
              <input type="hidden" name="id" value={event.id} />
              <FormSubmitButton pendingChildren="重送中…" pendingMessage="正在重新處理這筆系統通知，請勿重複送出。" className="inline-flex h-10 items-center gap-2 rounded-md bg-orange-600 px-4 text-sm font-semibold text-white hover:bg-orange-700">
                <RotateCcw size={16} />
                手動重送
              </FormSubmitButton>
            </form>
          </div>
        </Card>
      ) : null}

      <PayUniDiagnosticsCard diagnostics={payload.diagnostics} />

      <div className="grid gap-6 xl:grid-cols-2">
        <Card className="min-w-0">
          <h2 className="mb-4 text-lg font-semibold text-slate-950">原始資料</h2>
          <JsonBlock value={payload.raw ?? event.payload} />
        </Card>
        <Card className="min-w-0">
          <h2 className="mb-4 text-lg font-semibold text-slate-950">整理後資料</h2>
          <JsonBlock value={payload.normalized ?? event.payload} />
        </Card>
      </div>

      <Card className="mt-6">
        <h2 className="mb-4 text-lg font-semibold text-slate-950">對帳檢查</h2>
        <div className="grid gap-3">
          {reconciliation.map((check) => (
            <div key={check.key} className="grid min-w-0 gap-3 rounded-lg border border-border p-4 [overflow-wrap:anywhere] md:grid-cols-[minmax(0,1fr)_minmax(0,auto)] md:items-start">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-slate-950">{CHECK_LABELS[check.key] ?? check.label}</p>
                  {check.key === "system_reconciliation_item" ? null : <Badge tone={check.status === "pass" ? "green" : check.status === "warning" ? "orange" : "gray"}>{statusLabel("finance", check.status)}</Badge>}
                </div>
                {check.detail ? <p className="mt-2 text-sm text-slate-500">{check.detail}</p> : null}
              </div>
              {check.key === "system_reconciliation_item" ? null : <div className="min-w-0 text-sm text-slate-500 md:text-right">
                <p>應為：<span className="font-mono text-slate-800">{checkValue(check.key, check.expected)}</span></p>
                <p>目前：<span className="font-mono text-slate-800">{checkValue(check.key, check.actual)}</span></p>
              </div>}
            </div>
          ))}
        </div>
      </Card>

      <Card className="mt-6">
        <h2 className="mb-4 text-lg font-semibold text-slate-950">相關稽核紀錄</h2>
        <div className="grid gap-3">
          {audits.map((audit) => (
            <div key={audit.id} className="grid gap-2 rounded-lg border border-border p-3 md:grid-cols-[1fr_auto] md:items-center">
              <div>
                <p className="font-semibold text-slate-950">{auditActionLabel(audit.action)}</p>
                <p className="mt-1 text-sm text-slate-500">{auditActorLabel(audit.actorLabel) ?? audit.actorLabel ?? "系統"} · {audit.ipAddress ?? "沒有 IP 紀錄"}</p>
              </div>
              <p className="text-sm text-slate-500">{formatDateTime(audit.createdAt)}</p>
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}

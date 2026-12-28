import { createCipheriv, createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { isSupportedCheckoutCurrency, UnsupportedCurrencyError } from "@/lib/checkout-currency";
import { recordUnsupportedCurrencyRefusal } from "@/lib/checkout-currency-audit";
import { PaymentWebhookPayload } from "@/lib/payment-providers/contract";
import { getDb } from "@/lib/db";
import { activePayUniCredentials } from "@/lib/payuni-credentials";
import { payUniStagingPlanSessionAllowed } from "@/lib/payuni-staging-plan-test";
import type { PaymentMethodSetupVerificationInput } from "@/lib/payment-method-reference";
import { isPayUniSetupOrderNumber, payUniSetupNonce } from "@/lib/payuni-setup-correlation";
import { PAYUNI_MAX_CREDIT_TRADE_AMOUNT, PAYUNI_MIN_TRADE_AMOUNT } from "@/lib/payment-providers/payuni-amount";
import { PAYUNI_TRADE_EXPIRE_SEC } from "@/lib/checkout-payment-window";
import {
  PaymentQueryProviderError,
  PaymentMethodSetupMalformedPayloadError,
  PaymentMethodSetupProviderResultError,
  PaymentWebhookNotActionableError,
  PaymentWebhookUnreadableCollectionError,
  paymentTradeReference,
  PENDING_QUERY_REPORTED_TRADES_MAX,
  type PaymentWebhookNotActionableReason,
  type PaymentMethodReferenceRevocationInput,
  type PaymentMethodSetupProviderDiagnostics,
  type PaymentMethodSetupProviderOutcome,
  RefundProviderError,
  type PaymentProviderAdapter,
  type PendingPaymentManualReason,
  type PendingPaymentQueryInput,
  type PendingPaymentQueryResult,
  type PendingQueryReportedTrades,
  type RefundPaymentInput,
  type QueryPaymentInput,
} from "@/lib/payment-providers/types";

const PAYUNI_UPP_VERSION = "2.0";
const PAYUNI_API_BASE_URLS = {
  sandbox: "https://sandbox-api.payuni.com.tw/api",
  production: "https://api.payuni.com.tw/api",
} as const;
// Production reconciliation is intentionally pinned to one read-only query
// endpoint; it must not inherit a caller- or environment-configurable URL.
const PAYUNI_PRODUCTION_QUERY_URL = `${PAYUNI_API_BASE_URLS.production}/trade/query`;
const PAYUNI_ORDER_NUMBER = /^[A-Za-z0-9_-]{1,25}$/;
const PAYUNI_REFUND_VERSION = "1.0";
const PAYUNI_QUERY_VERSION = "2.0";
const PAYUNI_BIND_CANCEL_VERSION = "1.0";
const PAYUNI_WEBHOOK_AUDIT_KEYS = new Set([
  "MerID",
  "EventId",
  "EventType",
  "Status",
  "PayStatus",
  "MerTradeNo",
  "OrderNo",
  "orderNumber",
  "TradeNo",
  "TradeStatus",
  "PaymentType",
  // Unsigned envelope Status, kept only on reconciliation records.
  "OuterStatus",
  "TsNo",
  "Amount",
  "TradeAmt",
  "GatewayFee",
  "PlatformFee",
  "NetAmount",
  "RefundAmount",
  "CloseNo",
  "RefundNo",
  "GatewayFeeRefund",
  "PlatformFeeRefund",
  "OccurredAt",
]);

/**
 * Optional provider amount. An absent field stays undefined so the webhook
 * pipeline keeps the stored or server-derived value instead of writing 0
 * (F-040: real UPP callbacks carry no NetAmount or GatewayFee).
 */
function optionalCents(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  // Same complete-token rule as trade amounts: "12abc" or "1e3" never parse.
  const amount = queryAmountCents(value);
  if (amount === undefined) throw new Error("Invalid PayUni amount field.");
  return amount;
}

// PayUni UPP 2.0 Notify/Return result codes (docs.payuni.com.tw/web/#/7/34,
// re-read 2026-11-03, docs/launch/payuni-tradestatus-mapping.md). TradeStatus:
// 0 number issued (ATM/CVS, not paid), 1 paid, 2 payment failed, 3 payment
// cancelled, 8 awaiting confirmation. 9 is "unpaid" in the trade query table
// (#/7/164): not yet paid, never a failure, so it is pending like 0 and a later
// Notify still settles the order. 4 is not in the UPP table (it is "expired"
// only in the query table and the Version 1.0 expiry notice): no money was
// received, so it is recorded for reconciliation without holding the payment
// (RR-03). Every other well-formed but unmapped code is unknown: never paid,
// never failed, recorded and held for manual reconciliation.
// 待 Sandbox 樣本驗證 (no 4/9 UPP sample yet).
// PaymentType: 1 credit card, 2 ATM, 3 CVS code, 5 CVS pickup COD, 6 icash,
// 7 AFTEE, 8 C2B return collection (query only), 9 LINE Pay, 10 home-delivery
// COD, 11 JKOPAY. Apple/Google/Samsung Pay are card AuthType 4/5/6, so their
// PaymentType is inferred to be 1 (not stated verbatim; 待 Sandbox 實測).
const PAYUNI_PAID_TRADE_STATUS = "1";
const PAYUNI_FAILED_TRADE_STATUSES = new Set(["2", "3"]);
const PAYUNI_PENDING_TRADE_STATUSES = new Set(["0", "8", "9"]);
const PAYUNI_EXPIRED_TRADE_STATUS = "4";
// A well-formed provider code outside the table above; anything else is malformed.
const PAYUNI_TRADE_STATUS_CODE = /^[0-9]{1,2}$/;
// Closed beta accepts credit card only; buyer checkout sends Credit=1.
const PAYUNI_PAYABLE_PAYMENT_TYPES = new Set(["1"]);

/**
 * Decides a signed UPP 2.0 payment callback. Only signed Status=SUCCESS with
 * TradeStatus=1, an allowlisted PaymentType and a TradeNo is paid, and the
 * unsigned outer Status must agree. Failed/cancelled are failed; issued, awaiting
 * confirmation and unpaid change nothing; an unmapped code goes to manual
 * reconciliation; a malformed one fails closed.
 */
function payUniUppEventType(envelope: Record<string, unknown>, payload: Record<string, unknown>): "paid" | "failed" {
  // Bounded identifiers and the allowlisted snapshot travel with a refusal so
  // a captured payment is recorded for reconciliation, never silently dropped.
  const notActionable = (reason: PaymentWebhookNotActionableReason) => new PaymentWebhookNotActionableError(reason, {
    orderNumber: optionalPayloadText(payload.MerTradeNo),
    providerTradeNo: optionalPayloadText(payload.TradeNo),
    tradeStatus: optionalPayloadText(payload.TradeStatus),
    paymentType: optionalPayloadText(payload.PaymentType),
  }, payUniWebhookAuditSnapshot({ ...payload, OuterStatus: envelope.Status }));
  if (payload.EventType !== undefined) {
    // Real UPP callbacks never carry the former synthetic EventType field.
    throw new Error("Unsupported PayUni payment status.");
  }
  const tradeStatus = optionalPayloadText(payload.TradeStatus) ?? "";
  if (PAYUNI_PENDING_TRADE_STATUSES.has(tradeStatus)) throw notActionable("trade_pending");
  if (PAYUNI_FAILED_TRADE_STATUSES.has(tradeStatus)) return "failed";
  if (tradeStatus !== PAYUNI_PAID_TRADE_STATUS) {
    // An unmapped provider code (for example 4) is neither success nor
    // failure: keep the signed snapshot for manual reconciliation.
    if (tradeStatus === PAYUNI_EXPIRED_TRADE_STATUS) throw notActionable("trade_expired");
    if (PAYUNI_TRADE_STATUS_CODE.test(tradeStatus)) throw notActionable("trade_status_unknown");
    throw new Error("Unsupported PayUni payment status.");
  }
  // The outer Status is not covered by HashInfo and passes through the payer's
  // browser on ReturnURL. It can only veto a paid decision, never create one.
  if (optionalPayloadText(payload.Status) !== "SUCCESS") throw notActionable("provider_status_not_success");
  if (!PAYUNI_PAYABLE_PAYMENT_TYPES.has(optionalPayloadText(payload.PaymentType) ?? "")) {
    throw notActionable("payment_type_not_allowed");
  }
  if (optionalPayloadText(envelope.Status) !== "SUCCESS") throw notActionable("outer_status_mismatch");
  // The money was collected, but a payment is booked by its trade number.
  if (!optionalPayloadText(payload.TradeNo)) throw notActionable("trade_number_missing");
  return "paid";
}

/**
 * A21-14: a paid callback that cannot be booked because a signed field is
 * missing or malformed is refused with its own error, so the route can alert:
 * the money was collected. The checks are normalizePayload's own.
 */
function assertReadableCollection(payload: Record<string, unknown>) {
  const orderNumber = optionalPayloadText(payload.MerTradeNo ?? payload.OrderNo ?? payload.orderNumber);
  const refuse = (problem: PaymentWebhookUnreadableCollectionError["problem"], message: string) =>
    new PaymentWebhookUnreadableCollectionError(problem, { orderNumber, providerTradeNo: optionalPayloadText(payload.TradeNo) }, message);
  if (!orderNumber) throw refuse("order_number_missing", "Missing PayUni order number.");
  if (!queryAmountCents(payload.Amount ?? payload.TradeAmt)) throw refuse("field_invalid", "Invalid PayUni trade amount.");
  try {
    for (const amount of [payload.GatewayFee, payload.PlatformFee, payload.NetAmount, payload.RefundAmount, payload.GatewayFeeRefund, payload.PlatformFeeRefund]) optionalCents(amount);
    if (payload.OccurredAt) new Date(String(payload.OccurredAt)).toISOString();
  } catch (error) {
    throw refuse("field_invalid", error instanceof Error ? error.message : "Invalid PayUni field.");
  }
}

const LEGACY_NOTICE_STATUS_WORDS = new Set([
  "partially_refunded", "partial_refund", "partially-refunded", "refunded", "refund",
  "failed", "fail", "failure", "cancelled", "canceled", "cancel",
  "paid", "success", "succeeded", "completed",
]);

type PayUniPaymentProviderResult = {
  status?: string;
  messageCode?: string;
  tradeStatus?: string;
  resCode?: string;
  outerStatusMismatch?: true;
};

/**
 * F-047: bounded signed provider codes kept with a failed payment callback,
 * the same reduction as the card-binding path (payUniSetupProviderResult).
 * Message is free text, so it is kept only when it is itself a code.
 */
function payUniPaymentProviderResult(envelope: Record<string, unknown>, decrypted: Record<string, unknown>) {
  const status = optionalPayloadText(decrypted.Status);
  const message = optionalPayloadText(decrypted.Message);
  const outerStatus = optionalPayloadText(envelope.Status);
  const result: PayUniPaymentProviderResult = {
    status: payUniDiagnosticCode(status, PAYUNI_STATUS_CODE),
    messageCode: message && PAYUNI_MESSAGE_CODE.test(message) && !/\d{12,19}/.test(message) ? message : undefined,
    tradeStatus: payUniDiagnosticCode(decrypted.TradeStatus, /^[0-9]{1,2}$/),
    resCode: payUniDiagnosticCode(decrypted.ResCode, /^[A-Za-z0-9]{1,8}$/),
    ...(outerStatus !== undefined && outerStatus !== status ? { outerStatusMismatch: true as const } : {}),
  };
  for (const key of Object.keys(result) as (keyof PayUniPaymentProviderResult)[]) {
    if (result[key] === undefined) delete result[key];
  }
  return result;
}

/**
 * F-047: a signed (HashInfo-verified) result without a TradeStatus whose
 * signed Status is a PayUni error code is a provider rejection of the
 * payment: a failed event, not an invalid payload. UNKNOWN/UNAPPROVED are not
 * a decision and change nothing. Legacy synthetic notices keep their path.
 */
function payUniSignedPaymentRejection(envelope: Record<string, unknown>, decrypted: Record<string, unknown>) {
  if (!envelope.EncryptInfo || decrypted.EventType !== undefined || decrypted.PayStatus !== undefined) return null;
  const status = optionalPayloadText(decrypted.Status);
  if (status === undefined || LEGACY_NOTICE_STATUS_WORDS.has(status.toLowerCase())) return null;
  if (PAYUNI_PENDING_STATUSES.has(status.toUpperCase())) {
    throw new PaymentWebhookNotActionableError("trade_pending", {
      orderNumber: optionalPayloadText(decrypted.MerTradeNo),
      providerTradeNo: optionalPayloadText(decrypted.TradeNo),
    }, payUniWebhookAuditSnapshot({ ...decrypted, OuterStatus: envelope.Status }));
  }
  return payUniPaymentProviderResult(envelope, decrypted);
}

/**
 * A signed TradeStatus marks the documented UPP 2.0 callback. Without it,
 * only a signed provider rejection (F-047) or the legacy synthetic
 * refund/failure notices remain; they can never produce a paid event (F-037).
 */
function classifyPayUniCallback(envelope: Record<string, unknown>, decrypted: Record<string, unknown>) {
  const isUppCallback = Object.hasOwn(decrypted, "TradeStatus");
  const signedRejection = isUppCallback ? null : payUniSignedPaymentRejection(envelope, decrypted);
  const eventType = isUppCallback
    ? payUniUppEventType(envelope, decrypted)
    : signedRejection ? "failed" : normalizeEventType(decrypted.EventType ?? decrypted.Status ?? decrypted.PayStatus);
  if (!isUppCallback && eventType === "paid") {
    throw new Error("Unsupported PayUni payment status.");
  }
  return { isUppCallback, signedRejection, eventType };
}

/**
 * F-047: a failed payment keeps the bounded signed provider codes on its
 * WebhookEvent so declines can be analysed; never card data or free text.
 */
function failedPaymentProviderResult(
  envelope: Record<string, unknown>,
  decrypted: Record<string, unknown>,
  callback: ReturnType<typeof classifyPayUniCallback>,
) {
  if (callback.eventType !== "failed") return null;
  if (callback.signedRejection) return callback.signedRejection;
  return callback.isUppCallback ? payUniPaymentProviderResult(envelope, decrypted) : null;
}

function normalizeEventType(value: unknown) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (["partially_refunded", "partial_refund", "partially-refunded"].includes(raw)) {
    return "partially_refunded";
  }
  if (["refunded", "refund"].includes(raw)) return "refunded";
  if (["failed", "fail", "failure", "cancelled", "canceled", "cancel"].includes(raw)) {
    return "failed";
  }
  if (["paid", "success", "succeeded", "completed"].includes(raw)) return "paid";

  // 金流狀態必須 fail closed；若 PAYUNi 新增或改名狀態，寧可保留交易
  // pending 並留下 webhook 失敗紀錄，也不能把未知狀態誤認為已付款。
  throw new Error("Unsupported PayUni payment status.");
}

/**
 * Event identity for the legacy (non-UPP) refund/failure notice shape (F-067).
 * A refund notice is keyed by the provider refund serial (CloseNo, then
 * RefundNo): the same value a refund started here stores as
 * RefundRecord.providerEventId, so a notice for a refund we already booked is
 * recognised as a duplicate. Without a serial the refund cannot be told apart
 * from another refund of the same trade (or from a refund we booked under the
 * TradeNo), so it is never applied automatically: it becomes a manual
 * reconciliation record and alert (PR #454 A-1/A-2). A failure notice keeps a
 * state-specific identity so it never collides with the paid `${TradeNo}:1`.
 * 待 Sandbox 確認: PayUni 是否會對同一 TradeNo 主動推送退款／爭議通知，以及
 * 退款序號的實際欄位名稱。
 */
function legacyNoticeEventId(rawPayload: Record<string, unknown>, eventType: string, orderNumber: string) {
  const tradeNo = optionalPayloadText(rawPayload.TradeNo);
  if (eventType === "refunded" || eventType === "partially_refunded") {
    const refundSerial = optionalPayloadText(rawPayload.CloseNo) ?? optionalPayloadText(rawPayload.RefundNo);
    if (refundSerial) return refundSerial;
    throw new PaymentWebhookNotActionableError("refund_reference_missing", {
      orderNumber, providerTradeNo: tradeNo, tradeStatus: "legacy_refund",
    }, payUniWebhookAuditSnapshot(rawPayload));
  }
  return optionalPayloadText(rawPayload.EventId)
    ?? `${eventType}:${tradeNo ?? optionalPayloadText(rawPayload.TsNo) ?? orderNumber}`;
}

function requiredPayloadText(value: unknown, field: string) {
  const normalized = typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
  if (!normalized) {
    throw new Error(`Missing PayUni ${field}.`);
  }
  return normalized;
}

function optionalPayloadText(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function payUniOpaqueReference(value: string) {
  const normalized = value.trim();
  // Keep the provider token opaque. In particular, never accept a contiguous
  // card-like number as a stored token or forward it to a provider endpoint.
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(normalized) || /\d{12,19}/.test(normalized)) {
    throw new Error("Invalid PayUni payment method reference.");
  }
  return normalized;
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseRawPayload(rawBody: string) {
  try {
    return JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return Object.fromEntries(new URLSearchParams(rawBody).entries()) as Record<string, unknown>;
  }
}

function payUniWebhookAuditSnapshot(rawPayload: Record<string, unknown>) {
  const snapshot: Record<string, string | number | boolean> = {};
  let omittedFieldCount = 0;

  for (const [key, value] of Object.entries(rawPayload)) {
    if (
      PAYUNI_WEBHOOK_AUDIT_KEYS.has(key)
      && (typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && value.length <= 256))
    ) {
      snapshot[key] = value;
    } else {
      omittedFieldCount += 1;
    }
  }

  return { ...snapshot, omittedFieldCount };
}

function payUniKeyMaterial() {
  const { key, iv } = activePayUniCredentials();
  return { key, iv };
}

function payUniApiBaseUrl() {
  const environment = process.env.PAYUNI_ENV?.trim();
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error("PAYUNI_ENV must be sandbox or production.");
  }

  return PAYUNI_API_BASE_URLS[environment];
}

function payUniOrderNumber(transaction: { id: string; orderNumber: string | null }) {
  const value = transaction.orderNumber ?? transaction.id;
  if (!PAYUNI_ORDER_NUMBER.test(value)) {
    throw new Error("PayUni order number is invalid.");
  }
  return value;
}

function payUniTradeAmount(grossAmountCents: number, currency: string) {
  // PayUni only settles TWD. Refuse before any provider call instead of
  // sending another currency's cents as whole TWD.
  if (!isSupportedCheckoutCurrency(currency)) throw new UnsupportedCurrencyError("PayUni trade amount");
  if (!Number.isSafeInteger(grossAmountCents) || grossAmountCents % 100 !== 0) {
    throw new Error("PayUni trade amount must use whole TWD units.");
  }
  const amount = grossAmountCents / 100;
  if (amount < PAYUNI_MIN_TRADE_AMOUNT || amount > PAYUNI_MAX_CREDIT_TRADE_AMOUNT) {
    throw new Error("PayUni trade amount is outside the supported credit-card range.");
  }
  return amount;
}

function encryptInfo(payload: Record<string, string | number>) {
  const { key, iv } = payUniKeyMaterial();
  const tagLength = 16;
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv), { authTagLength: tagLength });
  const query = new URLSearchParams(Object.entries(payload).map(([payloadKey, value]) => [payloadKey, String(value)])).toString();
  const encrypted = Buffer.concat([cipher.update(query, "utf8"), cipher.final()]).toString("base64");
  const tag = cipher.getAuthTag().toString("base64");
  return Buffer.from(`${encrypted}:::${tag}`).toString("hex");
}

function decryptInfo(encryptStr: string) {
  const { key, iv } = payUniKeyMaterial();
  const decoded = Buffer.from(encryptStr, "hex").toString("utf8");
  const [encrypted, tag] = decoded.split(":::");
  if (!encrypted || !tag) {
    throw new Error("Invalid PayUni EncryptInfo payload.");
  }
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(encrypted, "base64")), decipher.final()]).toString("utf8");
  return Object.fromEntries(new URLSearchParams(decrypted).entries()) as Record<string, unknown>;
}

function hashInfo(encryptStr: string) {
  const { key, iv } = payUniKeyMaterial();
  return createHash("sha256").update(`${key}${encryptStr}${iv}`).digest("hex").toUpperCase();
}

/**
 * Every Result row of a decrypted query response, in provider order. Callers
 * that only trust one row use `payUniResultRow`; the pending reconciler needs
 * the count so two trades on one order number are never silently reduced to one.
 * Exported (read-only, pure) only so scripts/payuni-result-rows-parity.test.ts can
 * pin the lost-callback drill's reader to this one (A4-05).
 */
export function payUniResultRows(value: Record<string, unknown>): unknown[] {
  const result = value.Result;
  if (Array.isArray(result)) return result;
  if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result) as unknown;
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      const parsed = Object.fromEntries(new URLSearchParams(result).entries());
      return Object.keys(parsed).length > 0 ? [parsed] : [];
    }
  }
  if (result && typeof result === "object") return [result];

  // PayUni may encode Result as PHP-style bracket fields in the encrypted
  // query string (for example Result[TradeNo] or Result[0][TradeNo]).
  // URLSearchParams intentionally keeps those keys flat, so normalize the
  // documented Result rows before validating any provider identity.
  const rows = new Map<number, Record<string, unknown>>();
  for (const [key, fieldValue] of Object.entries(value)) {
    const match = /^Result(?:\[(\d+)\])?\[([^\]]+)\]$/.exec(key);
    if (!match) continue;
    const index = Number(match[1] ?? "0");
    if (!Number.isSafeInteger(index) || index < 0) continue;
    const row = rows.get(index) ?? {};
    row[match[2]!] = fieldValue;
    rows.set(index, row);
  }
  return [...rows.keys()].sort((left, right) => left - right).map((index) => rows.get(index)!);
}

function payUniResultRow(value: Record<string, unknown>) {
  return payUniResultRows(value)[0] as Record<string, unknown> | undefined;
}

function queryAmountCents(value: unknown) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
    return value <= Number.MAX_SAFE_INTEGER / 100 ? value * 100 : undefined;
  }
  if (typeof value !== "string" || value.trim() !== value) return undefined;
  // PayUni TWD amounts are whole units. Accept only a complete decimal
  // token (optional .0/.00), never parseFloat prefixes such as `1680junk`.
  if (!/^(?:0|[1-9]\d*)(?:\.0{1,2})?$/.test(value)) return undefined;
  const wholeUnits = Number(value.split(".")[0]);
  if (!Number.isSafeInteger(wholeUnits) || wholeUnits < 0 || wholeUnits > Number.MAX_SAFE_INTEGER / 100) {
    return undefined;
  }
  return wholeUnits * 100;
}

function payUniQueryRow(payload: Record<string, unknown>, orderNumber: string) {
  const row = payUniResultRow(payload) ?? payload;
  if (!row || typeof row !== "object") throw new PaymentQueryProviderError("provider_response");
  const normalized = row as Record<string, unknown>;
  if (optionalPayloadText(normalized.MerTradeNo) !== orderNumber) {
    throw new PaymentQueryProviderError("provider_response");
  }
  const providerTradeNo = optionalPayloadText(normalized.TradeNo);
  const grossAmountCents = queryAmountCents(normalized.TradeAmt);
  const refundStatus = optionalPayloadText(normalized.RefundStatus);
  const tradeStatus = optionalPayloadText(normalized.TradeStatus);
  if (tradeStatus === "1" && optionalPayloadText(normalized.PaymentType) !== "1") {
    // A collected non-card payment (R448-01): surface it for manual
    // reconciliation instead of a generic provider error.
    throw new PaymentQueryProviderError("manual_reconciliation");
  }
  if (!providerTradeNo || grossAmountCents === undefined || tradeStatus !== "1"
    || optionalPayloadText(normalized.DataSource) !== "A"
    || optionalPayloadText(normalized.PaymentType) !== "1") {
    throw new PaymentQueryProviderError("provider_response");
  }

  // PAYUNi query v2.0: RefundStatus 1/8 are pending, 2 is successful.
  // CREDIT RefundAmt describes only the last refund; RemainAmt is needed
  // to determine the cumulative amount without losing earlier refunds.
  const remainingRefundableAmountCents = queryAmountCents(normalized.RemainAmt);
  const latestRefundAmountCents = queryAmountCents(normalized.RefundAmt);
  if (remainingRefundableAmountCents === undefined || remainingRefundableAmountCents > grossAmountCents) {
    throw new PaymentQueryProviderError("provider_response");
  }
  const refundedAmountCents = grossAmountCents - remainingRefundableAmountCents;
  let status: "paid" | "partially_refunded" | "refunded";
  if (!refundStatus && refundedAmountCents === 0
    && (normalized.RefundAmt === undefined || normalized.RefundAmt === "" || latestRefundAmountCents === 0)) {
    status = "paid";
  } else if (refundStatus === "2") {
    if (latestRefundAmountCents === undefined || latestRefundAmountCents <= 0
      || latestRefundAmountCents > refundedAmountCents) throw new PaymentQueryProviderError("provider_response");
    status = remainingRefundableAmountCents === 0 ? "refunded" : "partially_refunded";
  } else {
    // Application/processing/cancelled/unknown states never prove a refund.
    throw new PaymentQueryProviderError("provider_response");
  }

  return {
    providerTradeNo,
    orderNumber,
    grossAmountCents,
    refundedAmountCents,
    remainingRefundableAmountCents,
    status,
  };
}

async function queryPayUniTransaction({ transaction }: QueryPaymentInput) {
  const environment = process.env.PAYUNI_ENV?.trim();
  if (environment !== "sandbox" && environment !== "production") {
    throw new PaymentQueryProviderError("request_contract");
  }
  const orderNumber = typeof transaction.orderNumber === "string" ? transaction.orderNumber.trim() : "";
  const providerTradeNo = typeof transaction.providerTradeNo === "string" ? transaction.providerTradeNo.trim() : "";
  if (
    !orderNumber
    || transaction.orderNumber !== orderNumber
    || !PAYUNI_ORDER_NUMBER.test(orderNumber)
    || transaction.providerName !== "payuni"
    || !providerTradeNo
    || transaction.providerTradeNo !== providerTradeNo
    || !Number.isSafeInteger(transaction.grossAmountCents)
    || transaction.grossAmountCents <= 0
  ) {
    throw new PaymentQueryProviderError("request_contract");
  }

  let merchantId: string;
  try { merchantId = activePayUniCredentials().merchantId; }
  catch { throw new PaymentQueryProviderError("authentication"); }

  const payload = await fetchPayUniQueryPayload(environment, merchantId, orderNumber);
  if (optionalPayloadText(payload.Status) !== "SUCCESS") {
    throw new PaymentQueryProviderError("provider_response");
  }
  const snapshot = payUniQueryRow(payload, orderNumber);
  if (
    snapshot.providerTradeNo !== providerTradeNo
    || snapshot.grossAmountCents !== transaction.grossAmountCents
  ) {
    throw new PaymentQueryProviderError("provider_response");
  }
  return snapshot;
}

/** Shared read-only transport; callers retain their own identity and environment guards. */
async function fetchPayUniQueryPayload(environment: "sandbox" | "production", merchantId: string, orderNumber: string, timeoutMs = 30_000) {
  let encrypted: string;
  try {
    encrypted = encryptInfo({
      MerID: merchantId,
      MerTradeNo: orderNumber,
      Timestamp: Math.floor(Date.now() / 1000),
    });
  } catch {
    throw new PaymentQueryProviderError("authentication");
  }

  let response: Response;
  try {
    const queryUrl = environment === "production"
      ? PAYUNI_PRODUCTION_QUERY_URL
      : `${PAYUNI_API_BASE_URLS.sandbox}/trade/query`;
    response = await fetch(queryUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "payuni",
      },
      body: new URLSearchParams({
        MerID: merchantId,
        Version: PAYUNI_QUERY_VERSION,
        EncryptInfo: encrypted,
        HashInfo: hashInfo(encrypted),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new PaymentQueryProviderError("network");
  }
  if (!response.ok) throw new PaymentQueryProviderError("provider_response");

  let outer: Record<string, unknown>;
  try {
    outer = parseRawPayload(await response.text());
  } catch {
    throw new PaymentQueryProviderError("provider_response");
  }
  const responseEncrypted = optionalPayloadText(outer.EncryptInfo);
  const responseHash = optionalPayloadText(outer.HashInfo);
  if (!responseEncrypted || !responseHash || !safeEqual(hashInfo(responseEncrypted), responseHash)) {
    throw new PaymentQueryProviderError("authentication");
  }

  let payload: Record<string, unknown>;
  try {
    payload = decryptInfo(responseEncrypted);
  } catch {
    throw new PaymentQueryProviderError("authentication");
  }
  return payload;
}

/** Observe an unreferenced Sandbox order. Null means authenticated not-found, never permission to retry payment. */
async function queryUnreferencedPayUniSandboxPayment({ transaction }: QueryPaymentInput) {
  const orderNumber = transaction.orderNumber;
  if (process.env.PAYUNI_ENV !== "sandbox" || process.env.VERCEL_ENV !== "preview"
    || process.env.WP4_SANDBOX_EXECUTOR_ENABLED !== "true"
    || transaction.providerName !== "payuni" || transaction.providerTradeNo !== null
    || transaction.status !== "pending" || !orderNumber || !PAYUNI_ORDER_NUMBER.test(orderNumber)
    || !Number.isSafeInteger(transaction.grossAmountCents) || transaction.grossAmountCents <= 0) {
    throw new PaymentQueryProviderError("request_contract");
  }
  let merchantId: string;
  try { merchantId = activePayUniCredentials().merchantId; }
  catch { throw new PaymentQueryProviderError("authentication"); }
  const payload = await fetchPayUniQueryPayload("sandbox", merchantId, orderNumber);
  // Only the authenticated encrypted status can establish absence; unsigned outer errors cannot.
  if (optionalPayloadText(payload.Status) === "QUERY03001") return null;
  if (optionalPayloadText(payload.Status) !== "SUCCESS") throw new PaymentQueryProviderError("provider_response");
  const snapshot = payUniQueryRow(payload, orderNumber);
  if (snapshot.grossAmountCents !== transaction.grossAmountCents) throw new PaymentQueryProviderError("provider_response");
  return snapshot;
}

// Provider trade numbers become event ids and stored references; anything else is not a PayUni trade number.
const PAYUNI_TRADE_NO = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * A-2 05: authenticated status of a pending checkout whose callback never
 * arrived, asked by merchant order number only (the provider TradeNo is
 * unknown until a callback or this query). Read-only: it never writes, and
 * every decision mirrors the UPP callback contract (payUniUppEventType):
 * TradeStatus 1 + PaymentType 1 + complete data (DataSource A) is paid, 2/3
 * failed, 4 expired, 0/8/9 or DataSource B pending, any other well-formed code
 * or a non-card collection manual. The paid/failed payload uses the callback's
 * own event identity (`TradeNo:TradeStatus`), so a reconciled payment and a
 * late Notify for the same trade state converge on one WebhookEvent. The
 * returned TradeAmt is not trusted: the caller compares it with the server record.
 */
async function queryPendingPayUniPayment({ transaction, timeoutMs }: PendingPaymentQueryInput): Promise<PendingPaymentQueryResult> {
  const environment = process.env.PAYUNI_ENV?.trim();
  if (environment !== "sandbox" && environment !== "production") throw new PaymentQueryProviderError("request_contract");
  // Preview + live merchant is reserved for the consented probe (checkoutReadiness, refunds).
  if (process.env.VERCEL_ENV === "preview" && environment === "production") throw new PaymentQueryProviderError("request_contract");
  const orderNumber = pendingQueryOrderNumber(transaction);
  let merchantId: string;
  try { merchantId = activePayUniCredentials().merchantId; }
  catch { throw new PaymentQueryProviderError("authentication"); }

  const payload = await fetchPayUniQueryPayload(environment, merchantId, orderNumber, timeoutMs);
  // Only the authenticated encrypted status can establish absence.
  const status = optionalPayloadText(payload.Status);
  if (status === "QUERY03001") return { outcome: "not_found", orderNumber };
  if (status !== "SUCCESS") throw new PaymentQueryProviderError("provider_response");

  const rows = payUniResultRows(payload);
  if (rows.length === 0 || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row)
    || optionalPayloadText((row as Record<string, unknown>).MerTradeNo) !== orderNumber)) {
    throw new PaymentQueryProviderError("provider_response");
  }
  const row = rows[0] as Record<string, unknown>;
  const providerTradeNo = optionalPayloadText(row.TradeNo);
  if (providerTradeNo !== undefined && !PAYUNI_TRADE_NO.test(providerTradeNo)) throw new PaymentQueryProviderError("provider_response");
  const input: PendingQueryRow = {
    row, orderNumber, providerTradeNo,
    tradeStatus: optionalPayloadText(row.TradeStatus) ?? "",
    paymentType: optionalPayloadText(row.PaymentType),
    rawSnapshot: payUniWebhookAuditSnapshot(row),
  };
  // Two trades on one merchant order number cannot be reduced to one decision.
  // Money may be captured only when one of them reports TradeStatus 1 (#664 m-4).
  if (rows.length > 1) {
    const collected = rows.some((candidate) => optionalPayloadText((candidate as Record<string, unknown>).TradeStatus) === PAYUNI_PAID_TRADE_STATUS);
    return { ...pendingQueryManual(input, "multiple_trades", collected), reportedTrades: reportedQueryTrades(rows as Record<string, unknown>[]) };
  }
  return classifyPendingQueryRow(input);
}

/** What finance needs to find every trade of one order at PayUni. */
function reportedQueryTrades(rows: readonly Record<string, unknown>[]): PendingQueryReportedTrades {
  return {
    count: rows.length,
    trades: rows.slice(0, PENDING_QUERY_REPORTED_TRADES_MAX).map((row) => {
      const tradeStatus = optionalPayloadText(row.TradeStatus) ?? "";
      return {
        providerTradeNo: paymentTradeReference(optionalPayloadText(row.TradeNo)) ?? null,
        tradeStatus: PAYUNI_TRADE_STATUS_CODE.test(tradeStatus) ? tradeStatus : null,
      };
    }),
  };
}

/** Request guard: only a server-owned PayUni platform checkout in TWD may be queried. */
function pendingQueryOrderNumber(transaction: PendingPaymentQueryInput["transaction"]) {
  const orderNumber = transaction.orderNumber ?? "";
  if (transaction.providerName !== "payuni" || transaction.paymentMode !== "platform"
    || !PAYUNI_ORDER_NUMBER.test(orderNumber)
    || !Number.isSafeInteger(transaction.grossAmountCents) || transaction.grossAmountCents <= 0
    || !isSupportedCheckoutCurrency(transaction.currency)) {
    throw new PaymentQueryProviderError("request_contract");
  }
  return orderNumber;
}

type PendingQueryRow = {
  row: Record<string, unknown>;
  orderNumber: string;
  providerTradeNo: string | undefined;
  tradeStatus: string;
  paymentType: string | undefined;
  rawSnapshot: Record<string, string | number | boolean>;
};

/** `collectionReported` defaults to true: every single-row manual reason is a TradeStatus 1 or an unmapped code that may be one. */
function pendingQueryManual(input: PendingQueryRow, reason: PendingPaymentManualReason, collectionReported = true): Extract<PendingPaymentQueryResult, { outcome: "manual_reconciliation" }> {
  return {
    outcome: "manual_reconciliation", reason, collectionReported, orderNumber: input.orderNumber, providerTradeNo: input.providerTradeNo,
    tradeStatus: PAYUNI_TRADE_STATUS_CODE.test(input.tradeStatus) ? input.tradeStatus : undefined,
    paymentType: input.paymentType && /^[0-9]{1,2}$/.test(input.paymentType) ? input.paymentType : undefined,
    rawSnapshot: input.rawSnapshot,
  };
}

/** Maps the single authenticated query row with the UPP callback's TradeStatus table. */
function classifyPendingQueryRow(input: PendingQueryRow): PendingPaymentQueryResult {
  const { orderNumber, providerTradeNo, tradeStatus } = input;
  if (PAYUNI_PENDING_TRADE_STATUSES.has(tradeStatus)) return { outcome: "pending", orderNumber, providerTradeNo, tradeStatus };
  if (PAYUNI_FAILED_TRADE_STATUSES.has(tradeStatus)) {
    return {
      outcome: "failed", orderNumber, providerTradeNo, tradeStatus, rawSnapshot: input.rawSnapshot,
      // Same identity as a failed UPP callback for this trade state (normalizePayload).
      payload: PaymentWebhookPayload.parse({
        provider: "payuni", eventId: `${providerTradeNo ?? orderNumber}:${tradeStatus}`, eventType: "failed",
        orderNumber, providerTradeNo, paymentMode: "platform", grossAmountCents: 0,
        metadata: { providerResult: { tradeStatus, source: "query" } },
      }),
    };
  }
  if (tradeStatus === PAYUNI_EXPIRED_TRADE_STATUS) return { outcome: "expired", orderNumber, providerTradeNo, tradeStatus };
  if (tradeStatus === PAYUNI_PAID_TRADE_STATUS) return classifyPendingPaidRow(input);
  if (PAYUNI_TRADE_STATUS_CODE.test(tradeStatus)) return pendingQueryManual(input, "trade_status_unknown");
  throw new PaymentQueryProviderError("provider_response");
}

// PAYUNi trade query Ver 2.0, credit card block (docs.payuni.com.tw/web/#/7/164,
// read 2026-11-19): CloseStatus 請款狀態 1 請款申請中, 2 請款成功, 3 請款取消,
// 7 請款處理中, 9 未申請; RefundType 2 退款, 3 預計退款; RefundStatus 1 申請中,
// 2 成功, 3 取消, 8 處理中 (only the last refund is reported); RemainAmt 剩餘可退款金額.
// 待 Sandbox 驗證: what RemainAmt/CloseAmt hold before capture (CloseStatus 1/7/9),
// whether an authorization cancel shows as CloseStatus 3 or only in another
// field, and which CloseStatus an auto-capture store reports minutes after paying.
const PAYUNI_CLOSE_CAPTURED = "2";
const PAYUNI_CLOSE_CANCELLED = "3";
const PAYUNI_CLOSE_NOT_YET_CAPTURED = new Set(["1", "7", "9"]);

/**
 * #664 m-1: refund evidence is RefundStatus/RefundType/RefundAmt; RemainAmt is
 * compared only after capture (CloseStatus 2), because its value before capture
 * is undocumented. A cancelled capture or an unmapped CloseStatus is never paid.
 * Returns the manual reason, or null for a clean paid card trade.
 */
function classifyCardSettlement(row: Record<string, unknown>, grossAmountCents: number): PendingPaymentManualReason | null {
  const refundAmount = row.RefundAmt;
  const latestRefundCents = queryAmountCents(refundAmount);
  if (refundAmount !== undefined && refundAmount !== null && refundAmount !== "" && latestRefundCents === undefined) {
    throw new PaymentQueryProviderError("provider_response");
  }
  if (optionalPayloadText(row.RefundStatus) !== undefined || optionalPayloadText(row.RefundType) !== undefined
    || (latestRefundCents !== undefined && latestRefundCents > 0)) {
    return "refunded_at_provider";
  }
  const closeStatus = optionalPayloadText(row.CloseStatus);
  if (closeStatus === PAYUNI_CLOSE_CANCELLED) return "capture_cancelled";
  if (closeStatus === PAYUNI_CLOSE_CAPTURED) {
    const remaining = row.RemainAmt;
    if (remaining === undefined || remaining === null || remaining === "") return null;
    const remainingAmountCents = queryAmountCents(remaining);
    if (remainingAmountCents === undefined) throw new PaymentQueryProviderError("provider_response");
    return remainingAmountCents === grossAmountCents ? null : "refunded_at_provider";
  }
  if (closeStatus === undefined || PAYUNI_CLOSE_NOT_YET_CAPTURED.has(closeStatus)) return null;
  return "close_status_unknown";
}

/** TradeStatus 1: a collection. Only complete (DataSource A), unrefunded card data is a paid decision. */
function classifyPendingPaidRow(input: PendingQueryRow): PendingPaymentQueryResult {
  const { row, orderNumber, providerTradeNo, tradeStatus } = input;
  if (!PAYUNI_PAYABLE_PAYMENT_TYPES.has(input.paymentType ?? "")) return pendingQueryManual(input, "payment_type_not_allowed");
  const dataSource = optionalPayloadText(row.DataSource);
  // B: processing, data not complete yet (official advice: query again in 10 minutes).
  if (dataSource === "B") return { outcome: "pending", orderNumber, providerTradeNo, tradeStatus };
  const grossAmountCents = queryAmountCents(row.TradeAmt);
  if (dataSource !== "A" || !providerTradeNo || grossAmountCents === undefined || grossAmountCents <= 0) {
    throw new PaymentQueryProviderError("provider_response");
  }
  const settlement = classifyCardSettlement(row, grossAmountCents);
  if (settlement) return pendingQueryManual(input, settlement);
  return {
    outcome: "paid", orderNumber, providerTradeNo, grossAmountCents, rawSnapshot: input.rawSnapshot,
    // Same identity and fields as a verified paid UPP callback (normalizePayload):
    // no fees (F-040 derives them), no currency, no tenant, no referral (F-048).
    payload: PaymentWebhookPayload.parse({
      provider: "payuni", eventId: `${providerTradeNo}:${PAYUNI_PAID_TRADE_STATUS}`, eventType: "paid",
      orderNumber, providerTradeNo, paymentMode: "platform", grossAmountCents,
    }),
  };
}

/**
 * Sends only the documented PayUni close/refund envelope.  Errors deliberately
 * stay generic so provider responses, URLs and cryptographic material cannot
 * leak into Server Action responses or runtime logs.
 */
async function refundPayUniTransaction({ transaction, refundAmountCents }: RefundPaymentInput) {
  const tradeNo = transaction.providerTradeNo?.trim();
  if (!tradeNo) throw new RefundProviderError("request_contract");
  let merchantId: string;
  try { merchantId = activePayUniCredentials().merchantId; }
  catch { throw new RefundProviderError("authentication"); }

  let amount: number;
  try { amount = payUniTradeAmount(refundAmountCents, transaction.currency); }
  catch { throw new RefundProviderError("request_contract"); }
  const encrypted = encryptInfo({
    MerID: merchantId,
    TradeNo: tradeNo,
    Timestamp: Math.floor(Date.now() / 1000),
    CloseType: 2,
    TradeAmt: amount,
  });

  let response: Response;
  try {
    response = await fetch(`${payUniApiBaseUrl().replace(/\/$/, "")}/trade/close`, {
      method: "POST",
      // PayUni 的信用卡退款 API 要求明確提供 User-Agent；沒有時可能被
      // 閘道拒絕，即使 EncryptInfo／HashInfo 都正確。
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "payuni",
      },
      body: new URLSearchParams({
        MerID: merchantId,
        Version: PAYUNI_REFUND_VERSION,
        EncryptInfo: encrypted,
        HashInfo: hashInfo(encrypted),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new RefundProviderError("network");
  }

  if (!response.ok) throw new RefundProviderError("provider_response");

  let outer: Record<string, unknown>;
  try {
    outer = parseRawPayload(await response.text());
  } catch {
    throw new RefundProviderError("provider_response");
  }

  const responseEncrypted = optionalPayloadText(outer.EncryptInfo);
  const responseHash = optionalPayloadText(outer.HashInfo);
  if (!responseEncrypted || !responseHash || !safeEqual(hashInfo(responseEncrypted), responseHash)) {
    throw new RefundProviderError("authentication");
  }

  let payload: Record<string, unknown>;
  try {
    payload = decryptInfo(responseEncrypted);
  } catch {
    throw new RefundProviderError("authentication");
  }

  // 文件中的成功回覆將 Status、TradeNo、CloseType 直接放在解密內容，
  // 舊版整合則可能包在 Result。兩者都要驗證同一組回傳欄位。
  const result = payUniResultRow(payload) ?? payload;
  if (
    optionalPayloadText(payload.Status) !== "SUCCESS"
    || optionalPayloadText(result?.TradeNo) !== tradeNo
    || optionalPayloadText(result?.CloseType) !== "2"
  ) {
    throw new RefundProviderError("provider_response");
  }

  return {
    providerEventId: optionalPayloadText(result?.CloseNo)
      ?? optionalPayloadText(result?.RefundNo)
      ?? tradeNo,
  };
}

async function revokePayUniPaymentMethod({ providerPaymentMethodRef }: PaymentMethodReferenceRevocationInput) {
  const merchantId = activePayUniCredentials().merchantId;
  if (!merchantId) throw new Error("PayUni payment method revocation is not configured.");

  const encrypted = encryptInfo({
    MerID: merchantId,
    Timestamp: Math.floor(Date.now() / 1000),
    UseTokenType: 1,
    // Match the single-merchant token scope used by the setup request.
    CreditTokenType: 2,
    BindVal: payUniOpaqueReference(providerPaymentMethodRef),
  });

  let response: Response;
  try {
    response = await fetch(`${payUniApiBaseUrl().replace(/\/$/, "")}/credit_bind/cancel`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "payuni",
      },
      body: new URLSearchParams({
        MerID: merchantId,
        Version: PAYUNI_BIND_CANCEL_VERSION,
        EncryptInfo: encrypted,
        HashInfo: hashInfo(encrypted),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("PayUni payment method revocation failed.");
  }

  if (!response.ok) throw new Error("PayUni payment method revocation failed.");

  let outer: Record<string, unknown>;
  try {
    outer = parseRawPayload(await response.text());
  } catch {
    throw new Error("PayUni payment method revocation failed.");
  }

  const responseEncrypted = optionalPayloadText(outer.EncryptInfo);
  const responseHash = optionalPayloadText(outer.HashInfo);
  if (!responseEncrypted || !responseHash || !safeEqual(hashInfo(responseEncrypted), responseHash)) {
    throw new Error("PayUni payment method revocation failed.");
  }

  let payload: Record<string, unknown>;
  try {
    payload = decryptInfo(responseEncrypted);
  } catch {
    throw new Error("PayUni payment method revocation failed.");
  }

  const result = payUniResultRow(payload);
  const status = optionalPayloadText(payload.Status) ?? optionalPayloadText(result?.Status);
  const responseMerchantId = optionalPayloadText(payload.MerID) ?? optionalPayloadText(result?.MerID);
  if (status !== "SUCCESS" || (responseMerchantId && responseMerchantId !== merchantId)) {
    throw new Error("PayUni payment method revocation failed.");
  }

  return {};
}

function payUniCallbackUrl(appUrl: string, source: "notify" | "return") {
  const url = new URL("/api/webhooks/payments", appUrl);
  url.searchParams.set("provider", "payuni");
  url.searchParams.set("source", source);
  // ReturnURL is shown to the payer and NotifyURL is stored by PayUni. Neither
  // URL may contain a Vercel automation bypass secret. Sandbox callbacks must
  // therefore use a public, non-production Staging host.
  return url.toString();
}

const PAYUNI_STATUS_CODE = /^[A-Za-z0-9_-]{1,32}$/;
const PAYUNI_MESSAGE_CODE = /^[A-Z]{2,10}[0-9]{2,10}$/;
const PAYUNI_PENDING_STATUSES = new Set(["UNKNOWN", "UNAPPROVED"]);

function payUniDiagnosticCode(value: unknown, pattern: RegExp) {
  const text = optionalPayloadText(value);
  if (text === undefined) return undefined;
  // Same card-number guard as payUniOpaqueReference: a 12-19 digit run is
  // never recorded, even when it would fit the code pattern.
  return pattern.test(text) && !/\d{12,19}/.test(text) ? text : "unrecognized";
}

/** Opaque, non-reversible key for de-duplicating replays of one signed result. */
function payUniSetupResultKey(parts: string[]) {
  return createHash("sha256").update(["payuni", "payment-method-setup-result", "v1", ...parts].join("\u0000")).digest("hex").slice(0, 32);
}

/**
 * Reduces an authenticated setup result to provider status codes. Only the
 * signed EncryptInfo fields decide the outcome: the outer Status is not covered
 * by HashInfo and passes through the payer's browser on ReturnURL, so it is
 * never classified or recorded, only flagged when it disagrees. Message is free
 * text in PAYUNi's contract, so it is kept only when it is itself a code.
 */
function payUniSetupProviderResult(
  envelope: Record<string, unknown>,
  decrypted: Record<string, unknown>,
): { outcome: PaymentMethodSetupProviderOutcome; diagnostics: PaymentMethodSetupProviderDiagnostics; resultKey: string } | null {
  const status = optionalPayloadText(decrypted.Status);
  const tradeStatus = optionalPayloadText(decrypted.TradeStatus);
  // Without a signed provider status this is not a provider decision; the
  // caller treats it as a malformed payload.
  if (status === undefined) return null;
  // Signed SUCCESS is a provider decision only for TradeStatus 2/3
  // (failed/cancelled) or 8 (awaiting confirmation). Every other signed
  // SUCCESS combination, including TradeStatus 0 (a non-card "number issued"
  // result) and a mismatched outer Status, must satisfy the strict setup
  // contract and is otherwise intentionally invalid, not declined.
  if (status === "SUCCESS" && tradeStatus !== "2" && tradeStatus !== "3" && tradeStatus !== "8") return null;

  const message = optionalPayloadText(decrypted.Message);
  const outerStatus = optionalPayloadText(envelope.Status);
  const diagnostics: PaymentMethodSetupProviderDiagnostics = {
    status: payUniDiagnosticCode(status, PAYUNI_STATUS_CODE),
    messageCode: message && PAYUNI_MESSAGE_CODE.test(message) && !/\d{12,19}/.test(message) ? message : undefined,
    tradeStatus: payUniDiagnosticCode(tradeStatus, /^[0-9]{1,2}$/),
    resCode: payUniDiagnosticCode(decrypted.ResCode, /^[A-Za-z0-9]{1,8}$/),
    ...(outerStatus !== undefined && outerStatus !== status ? { outerStatusMismatch: true } : {}),
  };
  for (const key of Object.keys(diagnostics) as (keyof PaymentMethodSetupProviderDiagnostics)[]) {
    if (diagnostics[key] === undefined) delete diagnostics[key];
  }
  const pending = PAYUNI_PENDING_STATUSES.has(status.toUpperCase()) || tradeStatus === "8";
  // A request-level rejection may omit MerTradeNo. Correlate such results by
  // the signed EncryptInfo instead, so one tenant's result never de-duplicates
  // another tenant's identical status code.
  const merTradeNo = optionalPayloadText(decrypted.MerTradeNo);
  const correlation = merTradeNo && isPayUniSetupOrderNumber(merTradeNo)
    ? merTradeNo
    : `encrypted:${createHash("sha256").update(String(envelope.EncryptInfo ?? "")).digest("hex")}`;
  return {
    outcome: pending ? "pending" : "declined",
    diagnostics,
    resultKey: payUniSetupResultKey([
      "result", correlation, status, tradeStatus ?? "", diagnostics.resCode ?? "", diagnostics.messageCode ?? "",
    ]),
  };
}

/**
 * Best-effort audit attribution. Only a stored PAYUNi intent that is still
 * pending and unexpired can name a vendor; a replay of an old result cannot.
 */
async function payUniSetupDiagnosticScope(merTradeNo: unknown) {
  const orderNumber = optionalPayloadText(merTradeNo);
  if (!orderNumber || !isPayUniSetupOrderNumber(orderNumber)) return null;
  try {
    const intent = await getDb().paymentMethodSetupIntent.findUnique({
      where: { id: orderNumber },
      select: { id: true, vendorId: true, providerName: true, status: true, expiresAt: true },
    });
    return intent && intent.providerName === "payuni" && intent.status === "pending" && intent.expiresAt > new Date()
      ? { setupIntentId: intent.id, vendorId: intent.vendorId }
      : null;
  } catch {
    return null;
  }
}

function payUniSetupCallbackUrl(appUrl: string, source: "notify" | "return") {
  const url = new URL("/api/webhooks/payment-methods", appUrl);
  url.searchParams.set("provider", "payuni");
  url.searchParams.set("source", source);
  return url.toString();
}

export type PayUniLiveProbeChargeResult =
  | { status: "confirmed"; providerTradeNo: string }
  | { status: "failed" | "ambiguous" };

/** Verifies a delayed Credit API notification without retaining card fields. */
export function normalizePayUniLiveProbeCallback(rawBody: string) {
  try {
    const envelope = parseRawPayload(rawBody);
    const merchantId = activePayUniCredentials().merchantId;
    const encrypted = requiredPayloadText(envelope.EncryptInfo, "probe notification");
    const version = optionalPayloadText(envelope.Version);
    if (!merchantId || optionalPayloadText(envelope.MerID) !== merchantId
      || (version !== "1.2" && version !== "1.3")
      || !safeEqual(optionalPayloadText(envelope.HashInfo) ?? "", hashInfo(encrypted))) return null;
    const payload = decryptInfo(encrypted);
    const orderNumber = optionalPayloadText(payload.MerTradeNo);
    if (optionalPayloadText(payload.MerID) !== merchantId
      || !orderNumber || !/^pc[A-Za-z0-9_-]{22}$/.test(orderNumber)
      || optionalPayloadText(payload.TradeAmt) !== "1") return null;
    if (optionalPayloadText(envelope.Status) !== "SUCCESS"
      || optionalPayloadText(payload.Status) !== "SUCCESS"
      || optionalPayloadText(payload.TradeStatus) !== "1"
      || optionalPayloadText(payload.PaymentType) !== "1") return { orderNumber, status: "unconfirmed" as const };
    const providerTradeNo = requiredPayloadText(payload.TradeNo, "probe trade number");
    return { orderNumber, status: "confirmed" as const, providerTradeNo };
  } catch {
    return null;
  }
}

/** One already-reserved, one-dollar live probe. Callers must never retry an ambiguous result. */
export async function chargePayUniLiveProbe(input: {
  orderNumber: string;
  creditHash: string;
  appUrl: string;
}): Promise<PayUniLiveProbeChargeResult> {
  if (process.env.PAYUNI_ENV !== "production" || !/^pc[A-Za-z0-9_-]{22}$/.test(input.orderNumber)) {
    throw new Error("PayUni live probe is unavailable.");
  }
  const merchantId = activePayUniCredentials().merchantId;
  if (!merchantId) throw new Error("PayUni live probe merchant is unavailable.");
  const encrypted = encryptInfo({
    MerID: merchantId,
    MerTradeNo: input.orderNumber,
    TradeAmt: 1,
    Timestamp: Math.floor(Date.now() / 1000),
    ProdDesc: "CelebrateDeal one-time payment method verification",
    CreditHash: payUniOpaqueReference(input.creditHash),
    NotifyURL: new URL("/api/webhooks/payuni-live-probe", input.appUrl).toString(),
  });
  const form = new URLSearchParams({
    MerID: merchantId,
    Version: "1.3",
    EncryptInfo: encrypted,
    HashInfo: hashInfo(encrypted),
  });
  let response: Response;
  try {
    response = await fetch(`${payUniApiBaseUrl()}/credit`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "payuni" },
      body: form,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    // The provider may have received the request. Never send it a second time.
    return { status: "ambiguous" };
  }
  if (!response.ok) return { status: "ambiguous" };
  let body: string;
  try {
    body = await response.text();
    if (body.length > 65_536) return { status: "ambiguous" };
    const envelope = parseRawPayload(body);
    const encryptedResponse = requiredPayloadText(envelope.EncryptInfo, "probe response");
    if (optionalPayloadText(envelope.MerID) !== merchantId
      || !safeEqual(optionalPayloadText(envelope.HashInfo) ?? "", hashInfo(encryptedResponse))) {
      return { status: "ambiguous" };
    }
    const result = decryptInfo(encryptedResponse);
    if (optionalPayloadText(result.MerID) !== merchantId
      || optionalPayloadText(result.MerTradeNo) !== input.orderNumber
      || optionalPayloadText(result.TradeAmt) !== "1") return { status: "ambiguous" };
    if (optionalPayloadText(envelope.Status) === "SUCCESS"
      && optionalPayloadText(result.Status) === "SUCCESS"
      && optionalPayloadText(result.TradeStatus) === "1"
      && optionalPayloadText(result.PaymentType) === "1") {
      return { status: "confirmed", providerTradeNo: requiredPayloadText(result.TradeNo, "probe trade number") };
    }
    if (optionalPayloadText(envelope.Status) === "UNKNOWN"
      || optionalPayloadText(result.Status) === "UNKNOWN") return { status: "ambiguous" };
    return { status: "failed" };
  } catch {
    return { status: "ambiguous" };
  }
}

function verifyPayUniSignature(rawBody: string) {
  try {
    const outerPayload = parseRawPayload(rawBody);
    const merchantId = activePayUniCredentials().merchantId;
    const outerMerchantId = optionalPayloadText(outerPayload.MerID);
    const version = optionalPayloadText(outerPayload.Version);
    const encryptPayload = optionalPayloadText(outerPayload.EncryptInfo);
    const hashPayload = optionalPayloadText(outerPayload.HashInfo);

    if (
      !merchantId
      || outerMerchantId !== merchantId
      || version !== PAYUNI_UPP_VERSION
      || !encryptPayload
      || !hashPayload
      || !safeEqual(hashInfo(encryptPayload), hashPayload)
    ) {
      return false;
    }

    // HashInfo authenticates EncryptInfo. The merchant ID is checked both outside
    // and inside the encrypted payload so callbacks cannot be attributed to a
    // different shop even when an integration key is accidentally reused.
    const decrypted = decryptInfo(encryptPayload);
    return optionalPayloadText(decrypted.MerID) === merchantId;
  } catch {
    // Invalid key lengths, malformed encryption and decoding failures are all
    // authentication failures. Do not leak provider details or turn them into 500s.
    return false;
  }
}

async function normalizePayUniSetupResult(envelope: Record<string, unknown>): Promise<PaymentMethodSetupVerificationInput> {
  const decrypted = decryptInfo(requiredPayloadText(envelope.EncryptInfo, "setup payload"));
  const merchantId = activePayUniCredentials().merchantId;
  if (!merchantId || optionalPayloadText(decrypted.MerID) !== merchantId) {
    throw new Error("PayUni setup merchant does not match.");
  }
  // A signed non-SUCCESS result is a provider decision (for example a
  // UPP0xxxx request rejection or a card decline), not a forged payload.
  const providerResult = payUniSetupProviderResult(envelope, decrypted);
  if (providerResult) {
    throw new PaymentMethodSetupProviderResultError(
      providerResult.outcome,
      providerResult.diagnostics,
      providerResult.resultKey,
      await payUniSetupDiagnosticScope(decrypted.MerTradeNo),
    );
  }
  const intentId = requiredPayloadText(decrypted.MerTradeNo, "setup order number");
  if (optionalPayloadText(envelope.Status) !== "SUCCESS"
    || optionalPayloadText(decrypted.Status) !== "SUCCESS"
    || optionalPayloadText(decrypted.PaymentType) !== "1"
    || optionalPayloadText(decrypted.TradeStatus) !== "1"
    || optionalPayloadText(decrypted.TradeAmt) !== "1") {
    throw new Error("PayUni setup transaction is not a paid one-dollar card authorization.");
  }
  const tradeNo = requiredPayloadText(decrypted.TradeNo, "setup trade number");
  const creditHash = payUniOpaqueReference(requiredPayloadText(decrypted.CreditHash, "CreditHash"));
  const intent = await getDb().paymentMethodSetupIntent.findUnique({
    where: { id: intentId },
    select: { id: true, vendorId: true, providerName: true, scopeType: true, teamId: true, membershipId: true },
  });
  if (!intent || intent.providerName !== "payuni"
    || (intent.scopeType !== "VENDOR" && intent.scopeType !== "MEMBERSHIP")) {
    throw new Error("PayUni setup intent is unavailable.");
  }
  return {
    setupIntentId: intent.id,
    setupNonce: payUniSetupNonce(intent.id),
    providerName: "payuni",
    eventId: `setup:${tradeNo}`,
    vendorId: intent.vendorId,
    scopeType: intent.scopeType,
    teamId: intent.teamId,
    membershipId: intent.membershipId,
    providerPaymentMethodRef: creditHash,
    verifiedAt: new Date().toISOString(),
  };
}

export const payUniPaymentProvider: PaymentProviderAdapter = {
  id: "payuni",
  checkoutSessionPreparation: "local",
  checkoutReadiness() {
    // Preview + live merchant is reserved exclusively for the consented probe.
    if (process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production") return "unavailable";
    try {
      activePayUniCredentials();
      payUniApiBaseUrl();
      return "ready";
    } catch {
      return "unavailable";
    }
  },
  async createCheckoutSession({ transaction, product, billingPlan, description, vendor, appUrl, returnAppUrl }) {
    if (process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production"
      && (product || description || !payUniStagingPlanSessionAllowed(vendor.id, billingPlan, transaction))) {
      throw new Error("General PayUni checkout is disabled in live-probe Preview.");
    }
    // F-041: assert TWD before credentials or any provider work, for every
    // caller (product, plan, upsell and recovery checkouts), and audit it.
    if (!isSupportedCheckoutCurrency(transaction.currency)) {
      await recordUnsupportedCurrencyRefusal({ vendorId: vendor.id, targetType: "PaymentTransaction", targetId: transaction.id,
        currency: transaction.currency, surface: "payuni_checkout_session" });
      throw new UnsupportedCurrencyError("PayUni checkout session");
    }
    const merchantId = activePayUniCredentials().merchantId;

    const productDescription = product?.name ?? billingPlan?.name ?? description;
    if (!productDescription) {
      throw new Error("PayUni checkout requires a server-selected product or billing plan.");
    }

    const encrypted = encryptInfo({
      MerID: merchantId,
      MerTradeNo: payUniOrderNumber(transaction),
      TradeAmt: payUniTradeAmount(transaction.grossAmountCents, transaction.currency),
      Timestamp: Math.floor(Date.now() / 1000),
      ProdDesc: productDescription.slice(0, 80),
      // A7: the UPP page stops taking payment before the stock reservation
      // expires (checkout-payment-window.ts keeps the two in step).
      TradeLExpireSec: PAYUNI_TRADE_EXPIRE_SEC,
      // Closed beta: credit card only. Sending one payment-tool flag replaces
      // the shop defaults (ATM/CVS/wallets); the callback also rejects any
      // other PaymentType. 待 Sandbox 樣本驗證 that the UPP page shows no
      // other tool and how Apple/Google Pay report PaymentType.
      Credit: 1,
      ReturnURL: payUniCallbackUrl(returnAppUrl ?? appUrl, "return"),
      NotifyURL: payUniCallbackUrl(appUrl, "notify"),
    });
    const baseUrl = payUniApiBaseUrl();

    return {
      provider: "payuni",
      mode: "form_post",
      checkoutUrl: null,
      formAction: `${baseUrl.replace(/\/$/, "")}/upp`,
      formMethod: "POST",
      formPayload: {
        MerID: merchantId,
        Version: PAYUNI_UPP_VERSION,
        EncryptInfo: encrypted,
        HashInfo: hashInfo(encrypted),
      },
      nextAction: "submit_payuni_upp_form",
      externalRequired: process.env.PAYUNI_ENV === "production",
    };
  },
  async createPaymentMethodSetupSession({ intentId, setupNonce, appUrl }) {
    const merchantId = activePayUniCredentials().merchantId;
    if (!merchantId || setupNonce !== payUniSetupNonce(intentId)) {
      throw new Error("PayUni setup is unavailable.");
    }
    // UPP requires a first authorized transaction. The payer may decline the
    // optional agreement on PAYUNi's page; that result must not create a token.
    const encrypted = encryptInfo({
      MerID: merchantId,
      MerTradeNo: intentId,
      TradeAmt: 1,
      Timestamp: Math.floor(Date.now() / 1000),
      ProdDesc: "CelebrateDeal payment method verification",
      TradeLExpireSec: 600,
      Credit: 1,
      CreditToken: setupNonce,
      UseTokenType: 1,
      CreditTokenType: 2,
      ReturnURL: payUniSetupCallbackUrl(appUrl, "return"),
      NotifyURL: payUniSetupCallbackUrl(appUrl, "notify"),
    });
    return {
      provider: "payuni",
      mode: "form_post",
      setupUrl: null,
      formAction: `${payUniApiBaseUrl()}/upp`,
      formMethod: "POST",
      formPayload: {
        MerID: merchantId,
        Version: PAYUNI_UPP_VERSION,
        EncryptInfo: encrypted,
        HashInfo: hashInfo(encrypted),
      },
      nextAction: "submit_payuni_upp_setup_form",
      externalRequired: process.env.PAYUNI_ENV === "production",
    };
  },
  async verifyPaymentMethodSetupSignature(_request, rawBody) {
    return verifyPayUniSignature(rawBody);
  },
  async normalizePaymentMethodSetupPayload(rawBody) {
    const envelope = parseRawPayload(rawBody);
    try {
      return await normalizePayUniSetupResult(envelope);
    } catch (error) {
      if (error instanceof PaymentMethodSetupProviderResultError) throw error;
      // Keyed on the signed EncryptInfo so editing unsigned outer fields does
      // not defeat replay de-duplication.
      throw new PaymentMethodSetupMalformedPayloadError(
        payUniSetupResultKey(["malformed", optionalPayloadText(envelope.EncryptInfo) ?? rawBody]),
      );
    }
  },
  async verifySignature(_request, rawBody) {
    return verifyPayUniSignature(rawBody);
  },
  async normalizePayload(rawBody) {
    const outerPayload = parseRawPayload(rawBody);
    const rawPayload = outerPayload.EncryptInfo ? decryptInfo(String(outerPayload.EncryptInfo)) : outerPayload;
    const { isUppCallback, signedRejection, eventType } = classifyPayUniCallback(outerPayload, rawPayload);
    if (eventType === "paid") assertReadableCollection(rawPayload);
    const tradeAmount = rawPayload.Amount ?? rawPayload.TradeAmt;
    const parsedTradeAmountCents = queryAmountCents(tradeAmount);
    // Paid callbacks require signed proof of the full order amount. Refund
    // callbacks may omit the original trade amount; their refund amount is
    // checked against the stored transaction later in the webhook pipeline.
    if ((eventType === "paid" && (!parsedTradeAmountCents || parsedTradeAmountCents <= 0))
      || (tradeAmount !== undefined && tradeAmount !== null && tradeAmount !== "" && parsedTradeAmountCents === undefined)) {
      throw new Error("Invalid PayUni trade amount.");
    }
    const grossAmountCents = parsedTradeAmountCents ?? 0;
    const orderNumber = rawPayload.MerTradeNo ?? rawPayload.OrderNo ?? rawPayload.orderNumber;
    const normalizedOrderNumber = requiredPayloadText(orderNumber, "order number");
    // One event per provider trade state: "issued -> paid" or "failed -> paid"
    // on one TradeNo must not be swallowed by WebhookEvent de-duplication,
    // while Return and Notify of the same state converge on one event.
    const normalizedEventId = isUppCallback
      ? `${eventType === "paid"
        ? requiredPayloadText(rawPayload.TradeNo, "trade number")
        : optionalPayloadText(rawPayload.TradeNo) ?? normalizedOrderNumber}:${requiredPayloadText(rawPayload.TradeStatus, "trade status")}`
      : signedRejection
        ? `${optionalPayloadText(rawPayload.TradeNo) ?? normalizedOrderNumber}:result:${signedRejection.status ?? "unrecognized"}`
        : legacyNoticeEventId(rawPayload, eventType, normalizedOrderNumber);
    const providerResult = failedPaymentProviderResult(outerPayload, rawPayload, { isUppCallback, signedRejection, eventType });
    const normalized = {
      provider: "payuni",
      eventId: normalizedEventId,
      eventType,
      // Tenant scope, referral and commission are never read from the callback:
      // the order number must match a server-created checkout transaction (F-048).
      orderNumber: normalizedOrderNumber,
      providerTradeNo: optionalPayloadText(rawPayload.TradeNo),
      paymentMode: "platform",
      grossAmountCents,
      gatewayFeeCents: optionalCents(rawPayload.GatewayFee),
      platformFeeCents: optionalCents(rawPayload.PlatformFee),
      netAmountCents: optionalCents(rawPayload.NetAmount),
      refundAmountCents: optionalCents(rawPayload.RefundAmount),
      gatewayFeeRefundCents: optionalCents(rawPayload.GatewayFeeRefund),
      platformFeeRefundCents: optionalCents(rawPayload.PlatformFeeRefund),
      refundReason: rawPayload.RefundReason ? String(rawPayload.RefundReason) : undefined,
      occurredAt: rawPayload.OccurredAt ? new Date(String(rawPayload.OccurredAt)).toISOString() : undefined,
      ...(providerResult ? { metadata: { providerResult } } : {}),
    };

    return {
      payload: PaymentWebhookPayload.parse(normalized),
      rawPayload: payUniWebhookAuditSnapshot(rawPayload),
    };
  },
  async revokePaymentMethodReference(input) {
    return revokePayUniPaymentMethod(input);
  },
  async refundPayment(input) {
    if (process.env.VERCEL_ENV === "preview" && process.env.PAYUNI_ENV === "production") {
      throw new RefundProviderError("request_contract");
    }
    return refundPayUniTransaction(input);
  },
  async queryPayment(input) {
    return queryPayUniTransaction(input);
  },
  async queryUnreferencedSandboxPayment(input) {
    return queryUnreferencedPayUniSandboxPayment(input);
  },
  async queryPendingPayment(input) {
    return queryPendingPayUniPayment(input);
  },
};

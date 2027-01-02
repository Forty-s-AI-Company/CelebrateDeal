import { createHmac, timingSafeEqual } from "node:crypto";
import { PaymentWebhookPayload } from "@/lib/payment-providers/contract";
import type { PaymentProviderAdapter } from "@/lib/payment-providers/types";

function cents(value: unknown) {
  const amount = typeof value === "number" ? value : Number.parseFloat(String(value ?? "0"));
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
}

/**
 * Fee, net and refund fields: a missing field is "not reported" (undefined),
 * never a reported 0 (A23 MINOR-3, like PayUni's `optionalCents`). A value
 * that is present but not a finite amount is refused instead of read as 0.
 */
function optionalCents(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value.trim() : undefined;
  if (text === "") return undefined;
  const amount = typeof value === "number" ? value : text !== undefined && /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(amount)) throw new Error("Invalid ECPay-like amount field.");
  return Math.round(amount * 100);
}

function eventType(value: unknown) {
  const raw = String(value ?? "").toLowerCase();
  if (raw.includes("partial")) return "partially_refunded";
  if (raw.includes("refund")) return "refunded";
  if (raw.includes("fail")) return "failed";
  return "paid";
}

function verifyHmac(rawBody: string, signature: string | null) {
  const secret = process.env.ECPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const incoming = signature.trim();
  const expectedBuffer = Buffer.from(expected);
  const incomingBuffer = Buffer.from(incoming);
  return expectedBuffer.length === incomingBuffer.length && timingSafeEqual(expectedBuffer, incomingBuffer);
}

export const ecpayLikePaymentProvider: PaymentProviderAdapter = {
  id: "ecpay-like",
  checkoutReadiness() {
    return "unavailable";
  },
  async createCheckoutSession({ transaction }) {
    return {
      provider: "ecpay-like",
      mode: "manual",
      checkoutUrl: null,
      nextAction: "ecpay_like_checkout_adapter_pending",
      formPayload: { orderNumber: transaction.orderNumber ?? transaction.id },
      externalRequired: true,
    };
  },
  async verifySignature(request, rawBody) {
    return verifyHmac(rawBody, request.headers.get("x-ecpay-signature") ?? request.headers.get("x-payment-signature"));
  },
  async normalizePayload(rawBody) {
    const rawPayload = JSON.parse(rawBody) as Record<string, unknown>;
    const normalized = {
      provider: "ecpay-like",
      eventId: String(rawPayload.EventId ?? rawPayload.MerchantTradeNo ?? rawPayload.TradeNo),
      eventType: eventType(rawPayload.EventType ?? rawPayload.RtnCode),
      vendorSlug: rawPayload.VendorSlug ? String(rawPayload.VendorSlug) : undefined,
      orderNumber: String(rawPayload.MerchantTradeNo ?? rawPayload.OrderNumber),
      providerTradeNo: rawPayload.TradeNo ? String(rawPayload.TradeNo) : undefined,
      paymentMode: "platform",
      grossAmountCents: cents(rawPayload.TradeAmt),
      gatewayFeeCents: optionalCents(rawPayload.GatewayFee),
      platformFeeCents: optionalCents(rawPayload.PlatformFee),
      netAmountCents: optionalCents(rawPayload.NetAmount),
      refundAmountCents: optionalCents(rawPayload.RefundAmount),
      gatewayFeeRefundCents: optionalCents(rawPayload.GatewayFeeRefund),
      platformFeeRefundCents: optionalCents(rawPayload.PlatformFeeRefund),
      refundReason: rawPayload.RefundReason ? String(rawPayload.RefundReason) : undefined,
      occurredAt: rawPayload.OccurredAt ? new Date(String(rawPayload.OccurredAt)).toISOString() : undefined,
      metadata: rawPayload,
    };
    const payload = PaymentWebhookPayload.parse(normalized);
    return { payload, rawPayload };
  },
};

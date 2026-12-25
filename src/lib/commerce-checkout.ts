import { z } from "zod";
import {
  CHECKOUT_ADMISSION_EXPIRED_CODE,
  CHECKOUT_DETAILS_DIFFER_CODE,
  CHECKOUT_FINISHED_CODE,
  CHECKOUT_NOT_SELLABLE_CODE,
  CHECKOUT_OFFER_CHANGED_CODE,
  CHECKOUT_PAID_CODE,
  CHECKOUT_PRODUCT_CHANGED_CODE,
  CHECKOUT_SOLD_OUT_CODE,
  PAYMENT_CONFIRMING_CODE,
  REPLACED_ORDER_CHANGED_CODE,
} from "@/lib/buyer-repay-copy";

import { allowedPaymentUrl } from "@/lib/payment-checkout-presentation";
import { FunnelCheckoutReferenceSchema } from "@/lib/funnel-commerce";
import { CustomCheckoutFieldsSchema } from "@/lib/commerce-custom-checkout-fields";

export const COMMERCE_FULFILLMENT_TYPES = ["physical", "digital", "service", "course"] as const;
export type CommerceCheckoutFulfillmentType = (typeof COMMERCE_FULFILLMENT_TYPES)[number];

const checkoutText = z.string().trim().min(1).max(128);

export const CommerceOrderBumpSelectionSchema = z.object({
  productId: checkoutText.optional(),
  sku: checkoutText.optional(),
}).refine((value) => Boolean(value.productId || value.sku), {
  message: "An order bump productId or sku is required.",
}).strict();

export type CommerceOrderBumpSelection = z.infer<typeof CommerceOrderBumpSelectionSchema>;

export const CommerceCheckoutRequestSchema = z.object({
  vendorId: checkoutText,
  productId: checkoutText,
  idempotencyKey: z.string().uuid(),
  admissionToken: z.string().regex(/^ca1\.[A-Za-z0-9_-]{1,768}\.[A-Za-z0-9_-]{43}$/u).max(900),
  buyer: z.unknown(),
  invoice: z.unknown().optional(),
  shipping: z.unknown().nullable().optional(),
  customCheckoutAnswers: z.unknown().optional(),
  orderBump: CommerceOrderBumpSelectionSchema.optional(),
  /** A locator only; POST re-resolves the published Funnel before any write. */
  funnel: FunnelCheckoutReferenceSchema.optional(),
  agreementAccepted: z.boolean().optional(),
  /** Signed locator only; POST verifies the current buyer grant and paid source. */
  postPurchaseToken: z.string().regex(/^ppu1\.[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/u).max(2100).optional(),
  /** A4-01: the code the buyer typed. The discount itself is read only from the server's record. */
  discountCode: z.string().trim().min(1).max(64).optional(),
  /** Only compared with the server's discount; a mismatch refuses the order instead of charging another amount. */
  expectedDiscountAmountCents: z.number().int().safe().nonnegative().optional(),
  /**
   * The checkout identity of the unpaid order this purchase replaces, never an order id (A21-06 review m-2).
   * It can only refuse the new order; an older page does not send it.
   */
  replacedIdempotencyKey: z.string().uuid().optional(),
  /** Signed preview token: only lets this checkout skip the guessing throttle; never decides an amount. */
  discountCodeToken: z.string().max(1024).optional(),
}).strict();

/** A4-01: preview of a discount code on the checkout page. Display only; POST recomputes everything. */
export const DiscountCodePreviewRequestSchema = z.object({
  vendorId: checkoutText,
  productId: checkoutText,
  discountCode: z.string().trim().min(1).max(64),
  orderBumpProductId: checkoutText.optional(),
}).strict();

export const DiscountCodePreviewResponseSchema = z.object({
  ok: z.literal(true),
  code: z.string().min(1).max(64),
  discountAmountCents: z.number().int().safe().positive(),
  subtotalAmountCents: z.number().int().safe().positive(),
  totalAmountCents: z.number().int().safe().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  token: z.string().min(1).max(1024),
}).strict();
export type DiscountCodePreview = z.infer<typeof DiscountCodePreviewResponseSchema>;

const DISCOUNT_CODE_ERROR_MESSAGES: Record<string, string> = {
  DISCOUNT_CODE_INVALID: "折扣碼無效或不適用於這個商品。",
  DISCOUNT_CODE_MIN_SUBTOTAL: "訂單金額未達這個折扣碼的最低消費。",
  // Also the per-buyer limit (review m-2): the answer never confirms that an e-mail used the code.
  DISCOUNT_CODE_USAGE_LIMIT: "這個折扣碼已達使用上限。",
  DISCOUNT_CODE_TRY_LATER: "這個商品的折扣碼嘗試次數太多，請約 10 分鐘後再試，或先不使用折扣碼結帳。",
  DISCOUNT_CODE_NOT_COMBINABLE: "折扣碼不能與快閃優惠或加購折抵同時使用；請移除折扣碼後再結帳。",
  DISCOUNT_CODE_CHANGED: "折扣碼內容已變更，請重新套用後再結帳。",
};

export function isDiscountCodeErrorCode(code: unknown): code is string {
  return typeof code === "string" && Object.hasOwn(DISCOUNT_CODE_ERROR_MESSAGES, code);
}

export function discountCodeErrorMessage(code: string | undefined) {
  return (code && DISCOUNT_CODE_ERROR_MESSAGES[code]) ?? "目前無法確認折扣碼，請稍後再試。";
}

const CheckoutPriceSchema = z.object({
  priceCents: z.number().int().safe().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/u),
}).strict();
export type CheckoutPrice = z.infer<typeof CheckoutPriceSchema>;

/**
 * The price the buyer sees, sent when a new checkout is admitted (A21-06 p-1).
 * Never used as an amount: it only asks for the current one. A page loaded
 * before this field existed does not send it and gets the answer it knows.
 */
export const CheckoutDisplayedPriceSchema = CheckoutPriceSchema;

/** Code of the 422 answered before any stock or voucher is used: PayUni cannot charge this total at once. */
export const CHECKOUT_AMOUNT_OVER_LIMIT_CODE = "CHECKOUT_AMOUNT_OVER_LIMIT";

export type CommerceCheckoutAdmissionResponse = z.infer<typeof CommerceCheckoutAdmissionResponseSchema>;
export const CommerceCheckoutAdmissionResponseSchema = z.object({
  admissionToken: z.string().regex(/^ca1\.[A-Za-z0-9_-]{1,768}\.[A-Za-z0-9_-]{43}$/u).max(900),
  idempotencyKey: z.string().uuid(),
  expiresAt: z.string().datetime({ offset: true }),
  offer: z.object({
    priceCents: z.number().int().safe().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/u),
    hash: z.string().regex(/^[a-f0-9]{64}$/u),
  }).strict().optional(),
  /** The product's current price; only for a new checkout without a signed offer, and only when asked. */
  currentPrice: CheckoutPriceSchema.optional(),
}).strict();

export const CommerceCheckoutResponseSchema = z.object({
  ok: z.literal(true),
  provider: z.string().min(1).max(64),
  orderNumber: z.string().min(1).max(128),
  transactionId: z.string().min(1).max(128),
  amountCents: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  checkoutUrl: z.string().url().nullable().optional(),
  formAction: z.string().url().optional(),
  formMethod: z.literal("POST").optional(),
  formPayload: z.record(z.string(), z.string()).optional(),
  nextAction: z.string().min(1).max(128),
  externalRequired: z.boolean(),
}).strict();

export type CommerceCheckoutResponse = z.infer<typeof CommerceCheckoutResponseSchema>;

// Contains only non-sensitive order terms. Buyer, shipping and custom answers
// remain encrypted in the order and must be re-entered by the buyer.
export const CommerceCheckoutRecoveryResponseSchema = z.object({
  vendorId: checkoutText,
  productId: checkoutText,
  productName: z.string().trim().min(1).max(500),
  fulfillmentType: z.enum(COMMERCE_FULFILLMENT_TYPES),
  customCheckoutFields: CustomCheckoutFieldsSchema,
  priceCents: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  orderBump: z.object({
    productId: checkoutText,
    sku: checkoutText,
    title: z.string().trim().min(1).max(500),
    description: z.string(),
    priceCents: z.number().int().nonnegative(),
  }).optional(),
  funnel: FunnelCheckoutReferenceSchema.optional(),
  agreementLabel: z.string().min(1).max(500).optional(),
  initialOrderBumpSelected: z.boolean(),
  // From when a buyer who has not paid may buy this product again (A20-06); absent when never.
  repurchaseAvailableAt: z.string().datetime().optional(),
}).strict();

export function checkoutRequiresShipping(fulfillmentType: CommerceCheckoutFulfillmentType) {
  return fulfillmentType === "physical";
}

export function checkoutRequiresPhone(fulfillmentType: CommerceCheckoutFulfillmentType) {
  return fulfillmentType === "physical" || fulfillmentType === "service";
}

export function isAllowedCheckoutDestination(value: string, currentOrigin: string, provider: string) {
  try {
    const destination = new URL(value, currentOrigin);
    const origin = new URL(currentOrigin).origin;
    if (destination.origin === origin) return true;
    if (provider === "stripe") {
      return destination.protocol === "https:" && destination.hostname === "checkout.stripe.com";
    }
    return provider === "payuni" && allowedPaymentUrl(destination.toString()) !== null;
  } catch {
    return false;
  }
}

const KEEPS_IDENTITY_CODES: ReadonlySet<unknown> = new Set([PAYMENT_CONFIRMING_CODE, CHECKOUT_PAID_CODE, CHECKOUT_FINISHED_CODE, CHECKOUT_ADMISSION_EXPIRED_CODE, CHECKOUT_DETAILS_DIFFER_CODE]);

/** This checkout identity has an order, or may have one: dropping it would let the next click open a second order (A20-06). */
function keepsCheckoutIdentity(code: unknown): code is string {
  return KEEPS_IDENTITY_CODES.has(code);
}

/** Only the terms are over: no order exists for this identity, so the next click asks for a new admission with it (A21-06 review m-1). */
const ADMISSION_ONLY_CODES: ReadonlySet<unknown> = new Set(["FLASH_SALE_UNAVAILABLE", "FEATURE_DISABLED", CHECKOUT_PRODUCT_CHANGED_CODE, CHECKOUT_OFFER_CHANGED_CODE,
  CHECKOUT_SOLD_OUT_CODE, CHECKOUT_NOT_SELLABLE_CODE, REPLACED_ORDER_CHANGED_CODE]);

function givesUpOnlyAdmission(code: unknown): code is string {
  return ADMISSION_ONLY_CODES.has(code);
}

/** 只識別白名單代碼，不把任意伺服器錯誤文字顯示給買家。 */
export async function readCheckoutErrorCode(response: Pick<Response, "json">) {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object" && "code" in body && (body.code === "LIVE_VOUCHER_ALREADY_USED" || givesUpOnlyAdmission(body.code) || body.code === "POST_PURCHASE_UNAVAILABLE" || body.code === "CHECKOUT_BUSY" || body.code === CHECKOUT_AMOUNT_OVER_LIMIT_CODE || keepsCheckoutIdentity(body.code) || isDiscountCodeErrorCode(body.code))
      ? body.code : undefined;
  } catch { return undefined; }
}

/** What the buyer reads for a 409 with a known code. */
const REFUSED_MESSAGES: Record<string, string> = {
  [PAYMENT_CONFIRMING_CODE]: "正在確認原訂單的付款結果，請先不要重複付款。請重新整理此頁查看付款狀態；有疑問請先聯絡客服。",
  [CHECKOUT_ADMISSION_EXPIRED_CODE]: "安全確認已失效，可能是這個結帳頁停留太久。請再按一次；系統會沿用同一筆結帳資料。",
  [CHECKOUT_PAID_CODE]: "這筆訂單已付款，不需要再付一次。請查看訂單狀態；如果想另外再買一次，請重新整理此頁。",
  [CHECKOUT_FINISHED_CODE]: "原訂單已結束，這次沒有建立新訂單。請先查看訂單狀態，避免重複付款；如果還沒付款、想再買，請重新整理此頁。",
  [CHECKOUT_DETAILS_DIFFER_CODE]: "剛才已經用這個結帳頁建立過一筆訂單，這次填的資料和那筆訂單不同，所以沒有再建立新訂單。請改回當時填的 Email 與資料再送出，或重新整理此頁查看原訂單。如果已經付款，請不要重複付款。",
  POST_PURCHASE_UNAVAILABLE: "加購優惠已變更或原訂單權益已失效。請先查看原訂單與待付款加購訂單，避免重複付款。",
  FLASH_SALE_UNAVAILABLE: "快閃優惠已變更、結束或綁定先前訂單。請先確認原訂單狀態；若尚未建立訂單，請返回直播重新確認優惠。",
  LIVE_VOUCHER_ALREADY_USED: "優惠券已綁定先前訂單。請先確認原訂單付款狀態，或聯絡商家協助；重新整理不會解除綁定。",
  // The terms of a new order: no order was made and nothing was charged in any of them.
  [CHECKOUT_PRODUCT_CHANGED_CODE]: "商家剛剛修改了商品的價格或內容，這次沒有建立訂單，也沒有扣款。請再按一次：價格不同時會先顯示新價格讓你確認；想看最新的商品內容，請重新整理此頁。",
  [CHECKOUT_OFFER_CHANGED_CODE]: "這個頁面的優惠、加購或銷售內容已變更，這次沒有建立訂單，也沒有扣款。請重新整理此頁，確認最新內容後再購買。",
  [CHECKOUT_SOLD_OUT_CODE]: "商品目前已售完，這次沒有建立訂單，也沒有扣款。如果之後恢復庫存，可以再按一次購買。",
  [CHECKOUT_NOT_SELLABLE_CODE]: "這個商品目前無法在這裡結帳，這次沒有建立訂單，也沒有扣款。請聯絡商家確認購買方式。",
  FEATURE_DISABLED: "加購商品目前無法購買，這次沒有建立訂單，也沒有扣款。請取消加購後再試一次。",
  [REPLACED_ORDER_CHANGED_CODE]: "原訂單的狀態剛剛有更新，可能已經付款成功，所以這次沒有建立新訂單，也沒有再扣款。請先查看訂單與付款狀態，不要重複付款；確認後想另外再買一次，請重新整理此頁。",
};

export function checkoutErrorMessage(status: number, code?: string) {
  const refused = status === 409 && code ? REFUSED_MESSAGES[code] : undefined;
  if (refused) return refused;
  if ((status === 409 || status === 429) && isDiscountCodeErrorCode(code)) return discountCodeErrorMessage(code);
  if (status === 422 && code === CHECKOUT_AMOUNT_OVER_LIMIT_CODE) return "這筆訂單超過單筆付款上限 NT$199,999，無法在線上付款；沒有建立訂單，也沒有扣款。如果有加購商品，可以取消加購後再試，或聯絡商家協助。";
  if (status === 400) return "請確認聯絡與收件資料是否完整。";
  if (status === 404) return "這個商品目前無法購買。";
  if (status === 409) return "商品可能已售完，或這次結帳資料已變更；請重新整理後再試一次。";
  if (status === 425) return "訂單正在建立中，請稍候後重試；系統會沿用同一筆訂單。";
  if (status === 429) return "操作太頻繁，請稍候再試。";
  // B-2: the reservation used its retry budget and rolled back; the form keeps the same idempotency key.
  if (status === 503 && code === "CHECKOUT_BUSY") return "目前同時下單的人很多，這次沒有建立訂單，也沒有扣款。請稍等幾秒再按一次付款，系統會沿用同一筆結帳資料。";
  if (status === 503) return "付款服務暫時無法完成請求；請先查看訂單狀態，或聯絡商家確認。";
  return "目前無法確認付款結果；請先查看訂單狀態，避免重複付款。";
}

/** A new admission was refused as well: clicking on will not help (most likely the browser blocks our cookie). */
export const CHECKOUT_ADMISSION_REFUSED_AGAIN_MESSAGE =
  "安全確認還是無法完成。請確認瀏覽器允許 Cookie，再重新整理此頁；仍然不行請聯絡客服。如果已經付款，請不要重複付款。";

/** The form of a recovered order: a refusal without a known reason is most likely a detail that differs from that order. */
export function recoveryErrorMessage(status: number, code?: string) {
  if (status !== 409 || (code && code !== CHECKOUT_DETAILS_DIFFER_CODE)) return checkoutErrorMessage(status, code);
  return "填寫的資料可能和原訂單不同，或原訂單已結束。請確認 Email、聯絡、收件與發票資料和當時填的完全相同後重新送出；不確定時請先查看訂單狀態或聯絡客服，避免重複付款。";
}

/**
 * A 5xx response can happen after the checkout transaction committed but
 * before its response reached the browser. Keep the server-issued identity so
 * the next submit resolves that same checkout instead of reserving stock twice.
 */
export function shouldDiscardCheckoutAdmission(status: number, code?: string) {
  // A refused discount code rolled the whole order back; the buyer can fix or
  // remove the code and submit again with the same admission.
  // For the codes about the saved order the identity is what stops a second one.
  return status === 409 && !keepsCheckoutIdentity(code) && code !== "LIVE_VOUCHER_ALREADY_USED" && code !== "POST_PURCHASE_UNAVAILABLE" && !isDiscountCodeErrorCode(code);
}

/** Whether the refused identity itself is of no use: only when it belongs to another checkout, which the server answers without a known code. */
export function shouldDiscardCheckoutIdentity(status: number, code?: string) {
  return shouldDiscardCheckoutAdmission(status, code) && !givesUpOnlyAdmission(code);
}

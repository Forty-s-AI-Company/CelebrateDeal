/**
 * Buyer wording and the API code of the "do not pay again yet" state
 * (buyer-repay-guard.ts). No imports: the checkout entry runs in the browser.
 */

/** Code of the 409 the checkout recovery API answers while the original payment is being confirmed. */
export const PAYMENT_CONFIRMING_CODE = "PAYMENT_CONFIRMING";

/**
 * Codes of the 409 the checkout API answers when a resent checkout is over and
 * nothing is left to confirm. The browser keeps the saved order for both: the
 * reloaded page shows it and offers a new purchase only on purpose (A20-06 m-2).
 */
export const CHECKOUT_PAID_CODE = "CHECKOUT_PAID";
export const CHECKOUT_FINISHED_CODE = "CHECKOUT_FINISHED";

/**
 * Code of the 409 the checkout API answers when the admission itself is not
 * valid any more (expired, or not for this browser or checkout). It is checked
 * before any order is read, so it says nothing about one: the browser asks for
 * a new admission with the same identity (A20-06 m-4).
 */
export const CHECKOUT_ADMISSION_EXPIRED_CODE = "CHECKOUT_ADMISSION_EXPIRED";

/**
 * Code of the 409 the checkout API answers when this identity already has an
 * order and the resent details differ from it. The browser keeps the identity:
 * dropping it would let the next click open a second order (A21-06 p-2).
 */
export const CHECKOUT_DETAILS_DIFFER_CODE = "CHECKOUT_DETAILS_DIFFER";

/**
 * Codes of the 409s the checkout API answers for a new order that its current
 * terms do not allow. It answers them only after it found no order for the
 * identity, so the browser keeps the identity and drops only the admission:
 * two tabs that buy again would otherwise each go on with a random one and
 * open two orders (A21-06 review m-1).
 */
/** The product's price or content changed since the admission; the next click shows the new price. */
export const CHECKOUT_PRODUCT_CHANGED_CODE = "CHECKOUT_PRODUCT_CHANGED";
/** A sales page, add-on, voucher or referral term changed; the page itself must be loaded again. */
export const CHECKOUT_OFFER_CHANGED_CODE = "CHECKOUT_OFFER_CHANGED";
export const CHECKOUT_SOLD_OUT_CODE = "CHECKOUT_SOLD_OUT";
/** The merchant moved the product to another checkout, or its delivery is not set up any more. */
export const CHECKOUT_NOT_SELLABLE_CODE = "CHECKOUT_NOT_SELLABLE";

/**
 * Code of the 409 the checkout API answers when the order that this purchase
 * replaces may not be bought again (any more): most likely it was just paid.
 * The same answer for an order it does not know, so it says nothing about one
 * (A21-06 review m-2). The browser goes back to the old order's identity.
 */
export const REPLACED_ORDER_CHANGED_CODE = "REPLACED_ORDER_CHANGED";

/** Code of the 409 the post-purchase offer API answers once the add-on can no longer be bought. */
export const ADD_ON_ENDED_CODE = "ADD_ON_ENDED";

export const PAYMENT_CONFIRMING_LABEL = "付款結果確認中";
export const PAYMENT_CONFIRMING_TITLE = "正在確認付款結果，請先不要重複付款";
export const PAYMENT_CONFIRMING_MESSAGE =
  "如果你已完成付款，結果確認後訂單狀態會更新，不需要再付一次。有疑問請聯絡客服，我們會協助確認。";
/** The same state without any sign of a payment: the buyer may also say they have not paid. */
export const PAYMENT_UNPROVEN_TITLE = "正在確認付款結果，若已完成付款請不要重複付款";
export const PAYMENT_UNPROVEN_MESSAGE =
  "如果你已完成付款，結果確認後訂單狀態會更新，不需要再付一次；不確定時請先聯絡客服。";
export const REPURCHASE_LABEL = "我確定還沒付款，重新購買";
export const REPURCHASE_CONFIRM_TITLE = "確定還沒有付款嗎？";
export const REPURCHASE_CONFIRM_MESSAGE =
  "如果你已經付款，重新購買會重複付款。已付款或不確定時，請先聯絡客服確認。";
export const REPURCHASE_CONFIRM_LABEL = "還沒付款，重新購買";
/** Instead of a new purchase while the product has no stock: the buyer's own unpaid order may still hold it (A20-06 m-1). */
export const STOCK_HELD_MESSAGE =
  "這個商品目前沒有庫存，可能是原訂單的保留還沒釋放。如果還沒付款、想再買，請稍後再重新整理此頁，有庫存時就能購買。";
/** Shown with the retry link of an expired order once the confirmation window has passed. */
export const REPAY_AFTER_EXPIRY_CAUTION = "若你已完成付款，請先聯絡我們確認，不要重複付款。";
/** Shown on the paid source order instead of the add-on link while its earlier add-on payment is being confirmed. */
export const ADD_ON_PAYMENT_CONFIRMING_MESSAGE = "這筆訂單的加購付款結果還在確認中，請先不要重複加購。";
/** The same place once the source order can no longer fund an add-on (24 hours, or shipped): there is nothing left to wait for. */
export const ADD_ON_ENDED_TITLE = "加購已結束";
export const ADD_ON_ENDED_MESSAGE =
  "加購期限已過，這筆訂單不能再加購。如果先前的加購已完成付款，結果確認後訂單狀態會更新，請不要重複付款。";

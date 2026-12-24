/**
 * Buyer wording and the API code of the "do not pay again yet" state
 * (buyer-repay-guard.ts). No imports: the checkout entry runs in the browser.
 */

/** Code of the 409 the checkout recovery API answers while the original payment is being confirmed. */
export const PAYMENT_CONFIRMING_CODE = "PAYMENT_CONFIRMING";

export const PAYMENT_CONFIRMING_LABEL = "付款結果確認中";
export const PAYMENT_CONFIRMING_TITLE = "正在確認付款結果，請先不要重複付款";
export const PAYMENT_CONFIRMING_MESSAGE =
  "如果你已完成付款，結果確認後訂單狀態會更新，不需要再付一次。如果還沒付款，請稍後再回來查看，確認沒有收到款項後就能重新購買。";
/** Shown with the retry link of an expired order once the confirmation window has passed. */
export const REPAY_AFTER_EXPIRY_CAUTION = "若你已完成付款，請先聯絡我們確認，不要重複付款。";
/** Shown on the paid source order instead of the add-on link while its earlier add-on payment is being confirmed. */
export const ADD_ON_PAYMENT_CONFIRMING_MESSAGE = "這筆訂單的加購付款結果還在確認中，請先不要重複加購。";

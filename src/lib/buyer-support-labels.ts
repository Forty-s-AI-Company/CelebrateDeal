import { COMMERCE_ORDER_STATUSES } from "@/lib/commerce-order-domain";
import {
  SUPPORT_CASE_CATEGORIES,
  SUPPORT_CASE_PRIORITIES,
  SUPPORT_CASE_STATUSES,
} from "@/lib/support-case-domain";

/**
 * 買家客服頁（/support/requests）的白話標籤。畫面一律透過這裡顯示，
 * 不直接輸出資料庫代碼；未知代碼回傳中性的「其他」，不外露原始字串。
 */

export const BUYER_ORDER_STATUS_LABELS: Record<(typeof COMMERCE_ORDER_STATUSES)[number], string> = {
  draft: "尚未送出",
  pending_payment: "等待付款確認",
  paid: "付款完成",
  payment_failed: "付款失敗",
  expired: "付款逾期",
  cancelled: "訂單取消",
  partially_refunded: "部分退款",
  refunded: "已退款",
};

export const BUYER_SUPPORT_CATEGORY_LABELS: Record<(typeof SUPPORT_CASE_CATEGORIES)[number], string> = {
  payment: "付款問題",
  refund: "退款問題",
  fulfillment: "出貨／履約",
  access: "內容／服務存取",
  general: "其他問題",
};

export const BUYER_SUPPORT_STATUS_LABELS: Record<(typeof SUPPORT_CASE_STATUSES)[number], string> = {
  open: "已收到，待受理",
  in_progress: "處理中",
  waiting_customer: "等待您回覆",
  waiting_finance: "等待財務確認",
  resolved: "已解決",
  closed: "已結案",
};

export const BUYER_SUPPORT_PRIORITY_LABELS: Record<(typeof SUPPORT_CASE_PRIORITIES)[number], string> = {
  p0: "緊急",
  p1: "優先處理",
  p2: "一般",
};

const FALLBACK = "其他";

function lookup(table: Record<string, string>, value: string | null | undefined) {
  if (typeof value !== "string" || !Object.prototype.hasOwnProperty.call(table, value)) return FALLBACK;
  return table[value];
}

export const buyerOrderStatusLabel = (value: string | null | undefined) => lookup(BUYER_ORDER_STATUS_LABELS, value);
export const buyerSupportCategoryLabel = (value: string | null | undefined) => lookup(BUYER_SUPPORT_CATEGORY_LABELS, value);
export const buyerSupportStatusLabel = (value: string | null | undefined) => lookup(BUYER_SUPPORT_STATUS_LABELS, value);
export const buyerSupportPriorityLabel = (value: string | null | undefined) => lookup(BUYER_SUPPORT_PRIORITY_LABELS, value);

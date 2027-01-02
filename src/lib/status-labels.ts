// 集中式狀態中文對照（F-106）。畫面一律透過 statusLabel 顯示，不直接輸出資料庫原始值。
export const STATUS_LABELS = {
  live: { draft: "草稿", scheduled: "已排程", live: "直播中", ended: "已結束", archived: "已封存" },
  streamMode: { live: "即時直播", vod: "預錄影片", simulive: "擬真直播" },
  script: { draft: "草稿", published: "已發布", archived: "已封存" },
  video: { ready: "可使用", processing: "處理中", archived: "已封存", failed: "處理失敗" },
  consultationBooking: { scheduled: "已預約", completed: "已完成", cancelled: "已取消", no_show: "未出席" },
  // 帳務／出款／月結／系統通知／對帳等後台狀態（A11-03）。鍵值是資料庫原始值，只在畫面轉成白話。
  finance: {
    draft: "草稿", pending: "待處理", pending_payment: "待付款", pending_verification: "待驗證",
    batched: "已併入批次", exported: "已匯出", paid: "已付款", void: "已作廢", voided: "已作廢",
    completed: "已完成", failed: "失敗", locked: "已鎖帳", reviewing: "審核中", ready_for_payout: "可出款",
    approved: "已核准", refunded: "已退款", partially_refunded: "部分退款", processed: "已處理",
    received: "已接收", retrying: "重試中", needs_manual_reconciliation: "待人工對帳",
    manual_reconciliation_resolved: "人工對帳已處理", recorded: "已記錄", requested: "已申請",
    declined: "已拒絕", cancelled: "已取消", expired: "已過期", active: "啟用中", rejected_by_lock: "因鎖帳被拒絕",
    pass: "通過", warning: "需留意", fail: "未通過", error: "錯誤", not_checked: "未檢查",
    matched: "相符", mismatch: "不符", resolved: "已解決",
  },
  // 系統通知的事件類型（WebhookEvent.eventType）
  webhookEventType: {
    paid: "已付款", failed: "付款失敗", refunded: "已退款", partially_refunded: "部分退款",
    dispute_opened: "付款爭議處理中", dispute_released: "付款爭議已解除", dispute_lost: "付款爭議敗訴",
    payment_method_setup_verified: "付款方式綁定完成", manual_reconciliation: "人工對帳",
  },
  // 影片服務對帳的人工決策（StreamUsageReconciliationResolution）
  streamResolution: { ACCEPT_INTERNAL: "採用系統帳目", ACCEPT_PROVIDER: "採用影片服務數據", ESCALATED: "轉交進一步處理" },
  // 佣金（AffiliateCommissionStatus）
  commission: { pending: "待核准", approved: "已核准", locked: "已鎖帳", paid: "已付款", void: "已作廢" },
  // 後台退款搜尋的付款狀態、商家出款帳戶狀態
  refundTransaction: { paid: "已付款", partially_refunded: "部分退款", refunded: "已全額退款", pending: "待付款", failed: "付款失敗", expired: "已逾時" },
  payoutAccount: { active: "啟用中", pending_verification: "等待生效", pending: "待設定", verified: "已驗證" },
  teamMember: { active: "啟用中", inactive: "已停用", invited: "已邀請", suspended: "已停權" },
} as const;

export type StatusKind = keyof typeof STATUS_LABELS;

/** 找不到對照時回傳「其他（代碼）」，讓使用者能回報代碼，又不會直接顯示英文原始值。 */
export function statusLabel(kind: StatusKind, value: string | null | undefined): string {
  if (!value) return "—";
  const table = STATUS_LABELS[kind] as Record<string, string>;
  return table[value] ?? table[value.toLowerCase()] ?? `其他（${value}）`;
}

const PAYMENT_PROVIDER_LABELS: Record<string, string> = {
  demo: "示範付款（測試用）",
  payuni: "統一金流 PAYUNi",
  "ecpay-like": "綠界風格金流",
};

/** 付款服務代碼轉白話名稱；找不到時顯示「其他（代碼）」。 */
export function paymentProviderLabel(id: string | null | undefined): string {
  if (!id) return "—";
  return PAYMENT_PROVIDER_LABELS[id] ?? PAYMENT_PROVIDER_LABELS[id.toLowerCase()] ?? `其他（${id}）`;
}

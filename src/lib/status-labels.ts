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
    pass: "通過", warning: "需留意", fail: "未通過", error: "錯誤",
    matched: "相符", mismatch: "不符", resolved: "已解決",
  },
  teamMember: { active: "啟用中", inactive: "已停用", invited: "已邀請", suspended: "已停權" },
} as const;

export type StatusKind = keyof typeof STATUS_LABELS;

/** 找不到對照時回傳「未知狀態」而不是洩漏內部原始值。 */
export function statusLabel(kind: StatusKind, value: string | null | undefined): string {
  if (!value) return "—";
  const table = STATUS_LABELS[kind] as Record<string, string>;
  return table[value] ?? table[value.toLowerCase()] ?? "未知狀態";
}

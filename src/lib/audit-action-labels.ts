/**
 * Plain-language labels for audit `action` strings shown on the platform
 * audit log search (WO-D5). The list is not exhaustive: an action missing
 * here is shown as its raw string, and can still be searched from the URL.
 */
export const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  // 登入與帳號安全
  video_archived: "封存影片",
  video_restored: "恢復影片",
  video_deleted: "永久刪除影片",
  video_delete_failed: "永久刪除影片失敗（可重試）",
  video_delete_conflict: "永久刪除影片衝突（狀態被改動）",
  video_delete_retry_exhausted: "永久刪除影片：自動重試已用盡",
  login_success: "登入成功",
  login_failed: "登入失敗",
  login_without_active_vendor: "登入（沒有可用商家）",
  session_vendor_switched: "切換商家",
  revoke_other_sessions: "登出其他裝置",
  revoke_all_sessions: "登出所有裝置",
  update_password: "變更密碼",
  password_reset_requested: "申請重設密碼",
  password_reset_requested_unknown_email: "申請重設密碼（查無帳號）",
  password_reset_email_failed: "重設密碼信寄送失敗",
  password_reset_completed: "完成重設密碼",
  password_reset_smoke_email_sent: "寄出重設密碼測試信",
  password_reset_smoke_email_failed: "重設密碼測試信寄送失敗",
  mfa_enabled: "開啟兩步驟驗證",
  mfa_enabled_notice_failed: "兩步驟驗證開啟通知寄送失敗",
  mfa_verify_failed: "兩步驟驗證失敗",
  mfa_verification_locked: "兩步驟驗證暫時鎖定",
  mfa_enrollment_email_locked: "Email 驗證碼錯誤過多，暫停驗證（登記雙重驗證）",
  email_change_email_locked: "Email 驗證碼錯誤過多，暫停驗證（變更登入 Email）",
  mfa_recovery_codes_regenerated: "重新產生備用碼",
  mfa_recovery_codes_regeneration_failed: "重新產生備用碼失敗",
  account_email_changed: "變更登入 Email",
  account_email_change_password_failed: "變更登入 Email 時密碼錯誤",
  account_email_revert_notice_failed: "登入 Email 還原通知寄送失敗",
  account_security_hold_placed: "帳號安全暫停",
  account_security_hold_released: "解除帳號安全暫停",
  account_mfa_removal_lookup: "客服查詢移除兩步驟驗證的帳號",
  account_mfa_removed_by_support: "客服移除兩步驟驗證",
  account_mfa_removed_notice_failed: "移除兩步驟驗證通知寄送失敗",
  beta_agreement_accepted: "同意封測合作協議",
  // 商家與成員
  registration_completed: "完成商家註冊",
  merchant_email_verified: "商家 Email 驗證完成",
  merchant_email_verification_sent: "寄出商家 Email 驗證信",
  merchant_email_verification_suppressed: "略過商家 Email 驗證信",
  merchant_email_verification_email_failed: "商家 Email 驗證信寄送失敗",
  merchant_registration_invite_created: "建立商家邀請",
  merchant_registration_invite_revoked: "撤銷商家邀請",
  invite_vendor_member: "邀請成員",
  accept_vendor_member_invitation: "接受成員邀請",
  revoke_vendor_member_invitation: "撤銷成員邀請",
  vendor_member_invitation_email_failed: "成員邀請信寄送失敗",
  vendor_member_invitation_suppressed: "略過成員邀請信",
  downgrade_vendor_member_role: "調降成員角色",
  deactivate_vendor_member: "停用成員",
  vendor_suspended: "凍結商家",
  vendor_suspension_lifted: "解除商家凍結",
  update_vendor_beta_feature_grants: "調整商家封測模組",
  // 付款、退款與對帳
  refund_payment_transaction: "建立退款",
  reconcile_payuni_refund: "退款對帳",
  start_invoice_payment_checkout: "開始繳納平台帳單",
  payment_webhook_failed: "付款通知處理失敗",
  payment_webhook_invalid: "付款通知格式錯誤",
  payment_webhook_not_actionable: "付款通知無需處理",
  payment_webhook_signature_failed: "付款通知簽章錯誤",
  payment_webhook_signature_failures_suppressed: "付款通知簽章錯誤過多（彙總）",
  payment_reconcile_applied: "付款主動查詢已補登",
  payment_reconcile_manual_review: "付款主動查詢需人工確認",
  payment_oversold_recorded: "付款後商品已售完或訂單已取消",
  product_inventory_negative_reset: "庫存負數歸零（資料修正）",
  payment_webhook_manual_reconciliation_closed: "人工對帳結案",
  payment_webhook_manual_reconciliation_reopened: "人工對帳重新開啟",
  inventory_hold_backlog_alerted: "保留庫存堆積，已送出告警",
  inventory_hold_backlog_cleared: "保留庫存堆積已解除",
  webhook_retry_manual_reconciliation: "通知重送轉人工對帳",
  retry_webhook_event: "重送系統通知",
  payment_method_setup_failed: "付款方式綁定失敗",
  payment_method_setup_invalid: "付款方式綁定資料錯誤",
  payment_method_setup_signature_failed: "付款方式綁定簽章錯誤",
  payment_method_setup_signature_failures_suppressed: "付款方式綁定簽章錯誤過多（彙總）",
  payment_method_setup_event_collision: "付款方式綁定事件重複",
  revoke_payment_method_reference: "移除付款方式",
  checkout_unsupported_currency_refused: "拒絕不支援的幣別結帳",
  // 月結、出款與佣金
  generate_settlement: "產生月結",
  lock_settlement: "鎖定月結",
  request_settlement_adjustment: "申請月結調整",
  approve_settlement_adjustment: "核准月結調整",
  reject_settlement_adjustment: "退回月結調整",
  reject_settlement_adjustment_on_lock: "月結鎖定時退回調整",
  update_settlement_adjustment: "修改月結調整",
  create_payout_batch: "建立出款批次",
  export_payout_batch: "匯出出款批次",
  download_payout_csv: "下載出款檔",
  create_platform_referral_payout_batch: "建立平台推薦出款批次",
  stop_platform_referral_vendor: "停止商家的平台推薦佣金",
  resume_platform_referral_vendor: "恢復商家的平台推薦佣金",
  vendor_payout_account_saved: "儲存收款帳戶",
  vendor_payout_account_step_up_failed: "儲存收款帳戶時驗證失敗",
  approve_affiliate_payee_profile: "核准推廣夥伴收款資料",
  void_affiliate_commission: "作廢佣金",
  close_affiliate_payout_nothing_payable: "聯盟月結無應付款項，自動結案",
  download_vendor_invoice_csv: "下載平台帳單明細",
  download_electronic_invoices_csv: "下載電子發票紀錄",
  download_registrations_csv: "下載報名名單",
  download_customers_csv: "下載學員名單",
  download_orders_csv: "下載訂單名單",
  import_stream_usage_reconciliation: "匯入影片用量對帳",
  resolve_stream_usage_reconciliation: "處理影片用量對帳",
  // 內容、直播與行銷
  discount_code_created: "建立折扣碼",
  discount_code_updated: "修改折扣碼",
  blacklist_created: "新增黑名單",
  create_automation_rule: "建立自動化規則",
  delete_automation_rule: "刪除自動化規則",
  create_automation_rule_step: "新增自動化步驟",
  update_automation_rule_step: "修改自動化步驟",
  delete_automation_rule_step: "刪除自動化步驟",
  create_automation_recipe: "套用自動化範本",
  save_line_official_account: "儲存 LINE 官方帳號設定",
  download_live_chat_csv: "下載直播聊天紀錄",
  evergreen_webinar_settings_updated: "修改常青自動場設定",
  live_interaction_started: "開始直播互動",
  live_interaction_winner_drawn: "抽出得獎者",
  live_interaction_winner_claimed: "得獎者領獎",
  live_poll_ended: "結束投票",
  live_question_moderated: "審核觀眾提問",
  live_chat_message_hidden: "隱藏直播留言",
  live_chat_message_unhidden: "取消隱藏直播留言",
  email_delivery_sent: "寄出信件",
  email_delivery_requeued: "重新排入寄送",
  email_delivery_retry_rejected_stale: "拒絕重寄過期信件",
  // 團隊
  create_sales_team: "建立銷售團隊",
  add_team_member: "新增團隊成員",
  transfer_team_member: "轉移團隊成員",
  deactivate_team_membership: "停用團隊成員",
  create_team_live_share: "分享直播給團隊",
  disable_team_live_share: "停止分享直播給團隊",
  // 平台營運
  staging_first_success_cleanup: "清理測試環境資料",
  staging_first_success_vendor_deleted: "刪除測試環境商家",
  platform_audit_log_searched: "查詢稽核紀錄",
  platform_audit_log_detail_viewed: "檢視稽核詳情",
};

/** Plain-language label, or the raw action string when it is not mapped. */
export function auditActionLabel(action: string): string {
  return (Object.hasOwn(AUDIT_ACTION_LABELS, action) ? AUDIT_ACTION_LABELS[action] : undefined) ?? action;
}

/** Options for the action filter, sorted by label. */
export function auditActionOptions(): Array<{ value: string; label: string }> {
  return Object.entries(AUDIT_ACTION_LABELS)
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label, "zh-Hant"));
}

const ACTOR_LABELS: Readonly<Record<string, string>> = {
  owner: "商家負責人",
  admin: "商家管理員",
  accountant: "商家會計",
  support: "商家客服",
  platform_admin: "平台管理員",
  finance_admin: "平台財務",
  system: "系統",
  scheduled_retry: "系統（自動重試）",
  anonymous: "未登入訪客",
};

/** Plain-language actor label; unknown labels are returned as-is (the caller masks e-mails). */
export function auditActorLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  return (Object.hasOwn(ACTOR_LABELS, label) ? ACTOR_LABELS[label] : undefined) ?? null;
}

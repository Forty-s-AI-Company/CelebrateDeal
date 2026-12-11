# 使用者可見詞彙表

講師與買家看到的畫面不使用工程術語。下表是「工程詞 → 畫面用語」的對照；`src/lib/ui-copy-glossary.test.ts` 會掃描 `src/components/**`、`src/app/**` 的可見字串，以及白名單內會輸出畫面文字的 `.ts`（清單見測試的 `SCREEN_TEXT_TS_FILES`，含 `merchant-onboarding.ts`、`funnel-flow.ts`、`announcement-feed.ts` 等），出現左欄詞彙就會失敗。

| 工程詞 | 畫面用語 | 備註 |
|---|---|---|
| provider／payment provider | 付款服務（金流）／影片服務／串接服務 | 依語境選擇 |
| reference（付款方式 reference） | 付款方式紀錄 | |
| ledger／append-only／immutable | 帳目／只增不改 | 避免直接說 ledger |
| session（登入） | 登入狀態 | 「撤銷 session」寫成「結束登入狀態」 |
| 播放 session／admission | 觀看人次／成功進入直播間 | |
| F／G 分潤 | 課程分潤 | 課程內容所有人、課程推廣者；欄位只在選「課程」時出現 |
| basis points | 萬分比 | 並附例子（2000 = 20%） |
| slug | 網址 | |
| webhook | 系統通知 | 僅 LINE 設定頁保留英文並加說明 |
| payload | 原始資料 | |
| token／Access Token | 登入憑證／連結碼 | LINE 設定頁因對照 LINE 後台保留 |
| ref 追蹤 | 推薦連結來源追蹤 | |
| VOD／Live Input | 預錄影片／即時直播 | |
| streamKey／streamKeyRef | 直播串流金鑰（不顯示給講師時整段拿掉） | |
| fail closed／heartbeat | 不使用，改寫成結果 | 「額度用完時會暫停播放」 |
| release gate／release owner／SLA | 上線前確認／上線負責人／回覆時限 | |
| Workspace | 商家工作區 | |
| CTA | 按鈕 | |
| Stream／Cloudflare Stream | 影片服務 | 直播串流金鑰另寫「直播串流金鑰」 |
| Webinar | 線上講座 | |
| Funnel | 一頁式網站 | |
| Studio | 直播設定 | |
| onboarding | 上線導引 | |
| stepper／Step N | 步驟精靈／步驟 N | |
| post_live_followup／live_reminder | 課後通知／開播提醒 | 內部代碼不顯示在畫面 |
| Live Commerce OS | 直播成交平台 | |
| payable／read model | 應付款／彙總資料 | 後台帳務頁 |
| payout／outcome／batch | 出款／結果／批次 | |
| gross／net reference／snapshot | 銷售總額／參考淨額／出款當時的金額 | 課程出款、分潤頁；「Gross 分潤基礎」寫成「分潤基礎金額」 |
| recipient／outcome／reference（出款） | 收款人／出款結果／出款編號 | 「人工 reference」寫成「人工出款編號」 |
| confirmed／pending（訂單統計） | 已確認／待確認 | |
| 付款服務代碼（demo、payuni…） | 示範付款（測試用）／統一金流 PAYUNi | 用 `paymentProviderLabel()`；找不到顯示「其他（代碼）」 |
| 找不到對照的狀態值 | 其他（代碼） | `statusLabel()` 的回退；新增狀態請補對照 |
| paid／void（畫面按鈕與狀態） | 已付款／作廢 | 資料庫值不變，畫面一律透過 `statusLabel("finance", …)` 轉換，不直接顯示原始狀態 |

## 例外

- `src/app/admin/**` 與 `src/app/(app)/billing/**` 已改寫並移除整區豁免，與其他畫面一樣受測試掃描（聯盟 `affiliates` 先前也已改寫）。
- 以下 `.ts` 的文字是系統內部或維運人員看的（錯誤訊息、環境檢查、對帳、金流 webhook），不在白名單：`env.ts`、`payment-webhook*.ts`、`*-commission*.ts`、`*-payout*.ts`、`cloudflare-*.ts`、`usage-estimation.ts`。新增會顯示給講師或買家的 `.ts` 時請加入白名單。
- LINE 官方帳號設定頁需對照 LINE Developers Console 的英文欄位名稱，保留 Webhook／Provider／Token 並附說明。
- 單行例外可在該行或上一行加註解 `glossary-allow: 理由`。

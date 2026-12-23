# G-0.2／G-0.3 付款關卡簽核（唯讀審查）

- 日期：2026-12-23
- 對象：master `e92a2775`
- 方式：只讀程式與測試原始碼、`git log`。**沒有跑測試、build、migration，也沒連資料庫**；測試只確認「有寫、斷言內容對得上」，是否通過以 CI 為準。
- 相關 PR 確認都在 master 上：#765、#766、#767、#769、#810、#815、#887、#891；R448-03 的修正其實更早，在 #454（`8d72080bc`）。

## 1. 結論表

| 項目 | 判定 | 一句話 |
|---|---|---|
| G-0.2 條件一：付款事實先記帳 | **PASS** | 晚到的 paid 在同一個 Serializable 交易內先把交易記成 `paid`（金額取自伺服器紀錄），庫存不足時回傳「不可用」而不是丟錯，不會整筆回滾 |
| G-0.2 條件二：超賣標記＋退款工作、不履行、冪等 | **PASS** | 同一交易寫入 `paymentOversold` 標記、訂單事件 `payment.oversold`、一筆 `manual:oversold:<交易 id>` 待退款工作；跳過訂單轉 paid、佣金、交付、通知、發票與自動化；重送不重複入帳、不重複建工作、不重複告警 |
| G-0.2 條件三：`TradeLExpireSec` ≤ 保留 TTL | **PASS**（PayUni 端行為部分未驗證） | 所有 UPP 結帳都經同一個 `createCheckoutSession`，送 600 秒；保留 TTL 是 30 分鐘；模組載入時就檢查 600 秒＋10 分鐘寬限 ≤ 30 分鐘。PayUni 對舊表單是否照 Timestamp 計時仍未驗證，但最壞結果是走售完退款，錢不會遺失 |
| webhook-retry 可否在正式站啟用 | **可以，而且應該啟用** | B03-07 所要求的保護都已在程式裡。反過來說，**不排這支 job 才是目前的風險**：沒付款的結帳會永遠佔住庫存、失敗的付款通知不會自動重試、RR-03 結案後的保留不會釋放、`payment_paid` 補跑不會執行。殘餘風險見第 3 節 |
| RR-03（人工對帳結案） | **PASS**（文件要補一句） | 平台管理員＋15 分鐘內 MFA、同一交易內寫 audit、只關閉事件並移除 hold。例外：售完工作以「已在金流後台全額退款」結案時，會依 A9-01 在本系統記一筆退款（這是後來刻意加的設計，但 §2〈結案步驟〉第 3 點和 §4 還寫「不改金額、退款紀錄」） |
| R448-03（回呼不採信 payload 的商家／推薦碼） | **PASS**；runbook §4 的說法**已過時** | PayUni 正規化後的 payload 沒有 vendorId／vendorSlug／referralCode／佣金比例；正式 provider 遇到未知訂單會丟 `UnknownCheckoutTransactionError`，不會建付款或佣金；推薦碼只從伺服器建立的 checkout metadata 讀 |

沒有找到 BLOCKER。MAJOR 只有一項，是文件問題（第 4 節 D-1）。MINOR 和 NIT 列在第 2.7 節。

## 2. 證據

### 2.1 付款事實先記帳（G-0.2 條件一）— PASS

交易邊界：
- 入口 `src/app/api/webhooks/payments/route.ts:329`（驗簽）→ `:343`（正規化）→ `:362-375`（建立或認領 WebhookEvent）→ `:378` `processPaymentWebhook`。
- `src/lib/payment-webhooks.ts:1399-1706`：整段處理在**一個** `db.$transaction(..., { isolationLevel: Serializable, timeout: 15_000 })` 裡。
- 金額只來自伺服器紀錄：`payment-webhooks.ts:1429` `grossAmountCents = currentTransaction?.grossAmountCents || payload.grossAmountCents`；payload 的金額一定要等於既有交易，否則丟錯（`src/lib/payment-webhook-invariants.ts:102-104`）。PayUni paid 的金額必須 > 0（`src/lib/payment-providers/payuni.ts:1369-1372`），下單金額也有最小值檢查（`payuni.ts:355-364`），沒有 0 元或負數付款的路徑。
- 狀態：`expired`／`failed` 遇到 paid 一律轉 `paid`（`payment-webhook-invariants.ts:175-180`），交易列先在 `payment-webhooks.ts:1459-1479` 更新成 paid。
- 庫存不足不丟錯：`src/lib/inventory-reservations.ts:641-658` 對已釋放的保留先逐列 `FOR NO KEY UPDATE` 鎖住、檢查（`:532-549`），不足或已下架時**回傳** `{ kind: "unavailable" }`，完全不寫庫存；`payment-webhooks.ts:1245-1252` 接著呼叫 `recordOversoldPayment`。
- 訂單狀態：`expired`／`payment_failed` 的訂單可以收 paid（`src/lib/commerce-orders.ts:672`），所以有庫存的晚到付款照常履行；折扣碼使用次數也照算，不會因超過上限而回滾（`src/lib/discount-codes.ts:349-375`）。

測試（只讀過，沒有執行）：
- `src/lib/payment-webhooks.oversold.db.test.ts:288-337`：保留過期、庫存被買走之後才收到 paid → 交易 `paid`、金額為伺服器金額、訂單維持 `expired`、庫存仍是 0。
- 同檔 `:491-535`：兩筆晚到付款搶最後一件，一筆履行一筆售完；晚到付款不會搶走別人還有效的保留。
- 同檔 `:537-602`：加購沒庫存時整筆售完（全有或全無）、商品下架時原因為 `inactive`、快照指到別的商家的商品時整筆回滾（這是資料損毀，刻意回滾）。
- `src/lib/product-inventory-guard.db.test.ts:107-260`：庫存非負 CHECK（migration `prisma/migrations/20261209102000_product_inventory_nonnegative`、`20261209102100_..._validate`）。

仍會回滾的情況（刻意設計，都屬於資料不一致，不是競爭）：快照指到不存在或別的商家的商品（`inventory-reservations.ts:544`）、已交付的訂單事後被改成取消（`:592`）、訂單狀態與售完原因對不上（`commerce-orders.ts:759-764`）。runbook §2 A8-04 已有說明。

### 2.2 超賣標記、退款工作、跳過履行、冪等（G-0.2 條件二）— PASS

- 標記與工作在同一個交易內：`payment-webhooks.ts:1294-1341`。F-1 建工作 `manual:oversold:<交易 id>`（`:1260-1292`，`createMany ... skipDuplicates`，已存在就不改、不重開）；F-2 交易 metadata `paymentOversold`（`:1307-1319`）；F-3 訂單事件 `payment.oversold`（`commerce-orders.ts:743-781`，以交易 id 去重）；F-4 交易內 audit `payment_oversold_recorded`。
- 「把訂單標成超賣」的實際做法：**訂單狀態不變**（維持 expired／payment_failed／cancelled），用訂單事件＋交易標記表示。#769 的呈現層會讀這兩樣東西。這符合 G-0.2 的意思，但不是改訂單狀態。
- 跳過履行：`applyLifecycleStock` 回傳 `fulfilsPaidOrder=false`、`transitionsOrder=false`（`payment-webhooks.ts:1188-1209`），因此 `:1518-1535`（訂單轉 paid、追蹤、成交信）、`:1577-1659`（團隊歸因、課程分潤、商家聯盟方案、舊版佣金、平台推薦、點擊轉換）都不執行；`:1719` 不開發票；`firstPaidOrderId` 維持 null，所以 `:1738` 不跑 `payment_paid` 自動化。
- 告警只送一次，且只在第一次記錄時（`:1712-1713`）；內容只有 provider、釋放原因、工作事件 id（`:1347-1360`）。
- 冪等：重送時已有標記 → 只確認工作存在（`:1224-1229`）。測試：`payment-webhooks.oversold.db.test.ts:437-472`（5 次 route 重送＋5 次直接重播，商家補貨之後也一樣：1 筆付款、1 筆工作、1 個訂單事件、1 次告警、1 筆 audit）、`:474-489`（財務結案後再重送不會重開）、`:724-740`（兩筆同時送達）、`:935-963`（已取消訂單版本）。
- 跳過履行的測試：`:359-413`（逐一檢查每個履行步驟沒有被呼叫，並用同樣條件但有庫存的付款作為對照組）、`:415-433`（停權商家恢復後也不會履行）。
- 退款收尾：`:604-847`（平台全額退款會自動結案工作、部分退款不結案、只能用允許的原因結案）；`src/lib/oversold-settlement.db.test.ts`（月結擋鎖）。

### 2.3 付款期限 ≤ 保留 TTL（G-0.2 條件三）— PASS（PayUni 端部分未驗證）

| 路徑 | 送出的 `TradeLExpireSec` | 佔庫存？ | 位置 |
|---|---|---|---|
| 買家商品結帳（UPP） | 600 | 是（30 分鐘） | `src/app/api/payments/checkout/route.ts:598` → `payuni.ts:1277` |
| 平台方案結帳 | 600 | 否 | `src/lib/platform-plan-checkout.ts:524` → 同一個函式 |
| 帳單付款 | 600 | 否 | `src/app/actions/invoice-actions.ts:209` → 同一個函式 |
| 加購恢復 | 600（保留重新取得並延長 30 分鐘） | 是 | `src/lib/post-purchase-checkout-recovery.ts:77`、`inventory-reservations.ts:408-439` |
| 綁卡 | 600（寫死） | 否 | `payuni.ts:1317` |
| live probe | 不是 UPP（直接扣 1 元），不適用 | 否 | `payuni.ts:1097` |

- 常數與檢查：`src/lib/checkout-payment-window.ts:24`（TTL 30 分鐘）、`:31`（600 秒）、`:34`（寬限 10 分鐘）、`:57-66`（載入時檢查 600 秒＋10 分鐘 ≤ 30 分鐘，否則整個模組丟錯）。
- 測試：`src/lib/checkout-payment-window.test.ts:19-70`；`src/lib/payment-providers/payuni.test.ts:274-286`（解密表單後確認 `TradeLExpireSec: "600"`）；`payuni-setup.test.ts:394-395`。
- 沒有找到不送或送出大於 TTL 的路徑。
- 未驗證：PayUni 對「舊表單重送」的計時方式（runbook §5 第 10 項、work-queue A5-A7 列）。買家結帳的冪等重送會回傳當初存下來的表單，**沒有檢查表單的年齡**（`checkout/route.ts:835-856`，只要求交易還是 `pending`）。見 MINOR-2。

### 2.4 webhook-retry job 實際做的事 — 可啟用

`src/app/api/jobs/webhook-retry/route.ts:94-139`，依序執行：

1. **釋放過期保留**（`inventory-reservations.ts:720-813`）：每列一個 Serializable 交易，每輪最多 100 列，60 秒後不再開始新的一列。人工對帳 hold 中的跳過（`:765`，回報 `held`）；交易已經 paid 的改為 committed 並補做訂單轉換（`:766-782`）；其餘釋放庫存、交易 `pending → expired`、訂單 `expired`、退回升級折抵（`:784-804`）。
2. **重試失敗的付款通知**（`src/lib/webhook-retry.ts:277-318`）：每輪最多 20 筆；租約 10 分鐘；樂觀鎖（status＋retryCount＋updatedAt）；舊格式 PayUni paid 不重播，改成人工對帳（`:133-156`）；用盡時發 error 告警（`:157-165`、`:250-257`）。
3. **`payment_paid` 補跑**（`src/lib/payment-paid-automation-catchup.ts`）：只處理狀態仍是 `paid`、沒有退款、10 分鐘到 48 小時內付款的訂單（`:209-213`）。售完的付款訂單不是 paid，不會被選到。

**這支 job 不做**「重試用盡後的補入帳」：那是 `payment-reconcile`（要 `PAYMENT_RECONCILE_ENABLED=true`，`src/lib/payment-pending-reconciliation.ts:73-102`）或財務手動按鈕（`src/app/actions/admin-billing-actions.ts:53-80`）。

為什麼現在安全：B03-07 原本的危險是「釋放保留之後晚到的 paid 因 `InventoryUnavailableError` 整筆回滾，重試用盡變成 exhausted，買家付了錢、訂單卻停在未付款」。現在 paid 路徑已經不會丟 `InventoryUnavailableError`（只剩 `createReservedPaymentTransaction` 和 `reacquireReleasedCheckoutInventory` 會丟，兩者都不在 webhook 處理裡），改走 2.1／2.2 的記帳＋售完退款。

釋放與晚到付款的競爭：兩邊都是 Serializable，而且都會讀寫同一筆保留和交易，所以一定有一邊因衝突中止並重試。
- 付款先提交：釋放端重讀時保留已是 committed → `unchanged`。
- 釋放先提交：付款端重試時看到 released → 重新取得庫存，或記成售完。

測試：`payment-webhooks.oversold.db.test.ts:339-355`（之後再跑過期清理也不會動到售完付款）、`src/lib/payment-webhook-manual-reconciliation.resolve.db.test.ts:291-341`（結案後由過期清理釋放庫存，另一個商家仍維持 hold）、`src/lib/webhook-retry.test.ts:73-365`。

### 2.5 RR-03 — PASS

- action：`src/app/actions/webhook-reconciliation-actions.ts:27-90`。先 `assertServerActionSecurity`（CSRF），再 `requireFinanceAdminStepUp`（`src/lib/finance-step-up.ts:18-22`，即 `requireFinanceAdmin`＝平台管理員且有已確認的 MFA factor，`src/lib/auth.ts:492-517`），加上 15 分鐘內的 MFA step-up。讀任何資料之前就先做這些檢查。
- 實作：`src/lib/payment-webhook-manual-reconciliation-close.ts:301-382`。Serializable；已結案的再結一次會回 `already_closed`，什麼都不寫；交易一定綁定事件自己的 vendor（`:174-188`）；只有沒有其他開啟中的事件時才移除 hold（`:194-223`）；audit 寫在同一交易內（`:354-366`）。
- 不改金額：一般事件確實不改。**例外**：售完工作以 `refunded_at_provider` 結案時，會呼叫 `bookOversoldProviderRefund` 記一筆本地退款，交易變成 `refunded`（`:225-268`、`:350-352`，A9-01／#815），而且必須填備註（`:247-252`）。這是刻意的設計，runbook §2 售完段落第 3 點也有寫，但 §2〈結案步驟〉第 3 點和 §4 RR-03 那一行沒有提到這個例外。
- 測試：`src/app/actions/finance-step-up-coverage.test.ts:257`（這個 action 列在必須做 step-up 的清單裡）、`payment-webhook-manual-reconciliation.resolve.db.test.ts:256-500`（不改金額、狀態、訂單、退款、庫存；冪等；另一個事件仍開啟時保留 hold；回呼又來時重新開啟；跨商家的 payload 不會被採用）、`payment-webhooks.oversold.db.test.ts:686-721`。

### 2.6 R448-03 — PASS；runbook §4 那句已過時

- PayUni 正規化：`payuni.ts:1387-1406` 明確組出欄位，沒有 vendorId、vendorSlug、referralCode、commissionRateBps；`metadata` 只有 `providerResult`。
- 契約：`src/lib/payment-providers/contract.ts:10-33` 沒有 referralCode／commissionRateBps（zod 預設會丟掉未知欄位）。
- 商家範圍：沒有提示時，以 `providerName + orderNumber` 查詢且必須唯一（`payment-webhooks.ts:361-381`；schema 有 `@@unique([providerName, orderNumber])`，`prisma/schema.prisma:2542`）；有 vendorId 時，也一定要找得到該商家既有的 checkout 交易，否則丟 `UnknownCheckoutTransactionError`（`:388-398`、交易內再檢查一次 `:1422`、`:349-354`）。只有 `demo` 可以從回呼建立交易（`:337-339`），而正式站會拒絕非 PayUni provider（`route.ts:302-304`、`payment-webhooks.ts:1760`、`src/lib/payment-providers/runtime-policy.ts:34-42`）。
- 推薦碼與佣金只讀 checkout metadata：`payment-webhooks.ts:1436-1451`、`:1612-1622`、`:1640-1659`；比例只讀資料庫裡的 affiliate（`:422-433`）。
- 重試路徑：`webhook-retry.ts:190-217` 重播的是存下來的 normalized payload，一樣經過上面的檢查。
- 測試：`payuni.test.ts:896-918`（偽造 VendorId／VendorSlug／ReferralCode／CommissionRateBps 都不會被採用）、`src/lib/payment-webhooks.test.ts:920-943`（未知 PayUni 訂單，不論帶 vendorId、vendorSlug 或不帶提示，都不建付款也不建佣金）、`:973-996`（偽造的比例無效）、`:998-`（偽造的推薦碼無效）、`src/lib/reconciliation.test.ts:88`、`src/lib/owner-learner-access-policy.db.test.ts:285`。
- 結論：`docs/launch/payuni-payment-callback-runbook.md:158`「UPP paid 路徑仍從已簽章的 payload 讀 `VendorId`／`VendorSlug`／`ReferralCode`…未知訂單仍可能…建立權威付款與佣金」**已過時**（#454 已修）。

### 2.7 其他發現（只列有程式證據的）

**BLOCKER**：沒有。

**MAJOR**
- **D-1（文件）**：多份文件要求正式站排除 `webhook-retry`（清單見第 4 節）。照做會讓有限庫存的商品被沒付款的結帳永遠佔住（只有這支 job 會呼叫 `releaseExpiredInventoryReservations`，見 `webhook-retry/route.ts:103`；全 `src/` 沒有其他呼叫者）。另外，付款通知短暫失敗後只能等 PayUni 重送或人工處理；RR-03 結案後的保留不會釋放；`payment_paid` 補跑不會執行；交易一直是 `pending`，舊表單可以一直重送（`checkout/route.ts:836` 只擋非 pending）。修正：改文件，正式站照常排 `webhook-retry`。`ops/cloudflare/scheduled-jobs-worker/wrangler.toml` 的 `[env.production.vars] SCHEDULED_JOBS_EXCLUDE = ""` 維持現狀即可。

**MINOR**
- **MINOR-1 釋放保留時不看「正在等重試的 paid 事件」**：`inventory-reservations.ts:759-805` 只看交易狀態和 hold。情境：買家在期限內付款，Notify 處理時因 Serializable 衝突連續 3 次失敗（`payment-webhooks.ts:1744-1768`，搶購高峰時特別可能；work-queue A5-A7 列也記為已知問題），事件變成 `failed`，15 分鐘後才重試（`webhook-retry.ts:28-30`）。如果這段期間保留剛好到期被釋放、又被別人買走，這位**準時付款**的買家會被記成售完並退款。錢不會遺失，但客戶體驗不好。建議：釋放前檢查同一筆 `orderNumber` 是否有 `failed`／`retrying` 狀態的 paid WebhookEvent，有的話回 `held`（或延後一輪）。
- **MINOR-2 舊表單重送沒有年齡檢查**：`checkout/route.ts:835-856`。如果 PayUni 從「打開付款頁」才開始計時（Sandbox 未驗證），買家可能在第 25 分鐘重開表單、第 34 分鐘付款。最壞結果是走售完退款，錢安全，但會增加退款工作。建議：依 Sandbox 結果決定要不要加「表單超過 `PAYUNI_TRADE_EXPIRE_SEC` 就不回傳」的檢查（設計 §11）。
- **MINOR-3 告警語意漂移**：`webhook-retry.ts:247-257` 的 `inventory_unavailable` 告警，和 route `:68-73` 的 `inventoryUnavailable` 計數，在 A7 之後實際上不會再觸發（paid 路徑不再丟 `InventoryUnavailableError`）。售完現在改由 `payment-webhooks.ts:1347-1356` 發出 fingerprint `payment-oversold-after-expiry`／`payment-paid-order-cancelled`（source `payment_webhook`）。`docs/launch/production-env-checklist.md:88` 和 `docs/goal-beta-prep-2026Q4/OWNER-ACTIONS.md:107`（O-17）以 `InventoryUnavailableError` 為條件的 Sentry 規則永遠不會觸發。修正：正式站的 Sentry 規則改為（或加上）這兩個 fingerprint，以及 `payment-webhook-manual-reconciliation`、`webhook-retry-requires-attention`。
- **MINOR-4 測試缺口**：售完 DB 測試的 paid payload 都帶 `vendorId`（`payment-webhooks.oversold.db.test.ts:234-238`），沒有用真實 PayUni 形狀（不帶商家提示，靠 `orderNumber` 反查，`payment-webhooks.ts:361-381`）走完售完流程的 DB 測試。交易內的邏輯相同，風險低。建議補一個 case：`vendorId` 留空、provider `payuni`。
- **MINOR-5（文件）**：RR-03「不改金額、退款紀錄」沒寫出 A9-01 的例外（見 2.5）。

**NIT**
- `src/lib/webhook-retry.test.ts:312` 測的是已經不會發生的路徑（mock `InventoryUnavailableError`）。可以保留作為防護，但測試名稱或註解應註明「A7 之後 paid 路徑不再丟這個錯」。

## 3. 啟用 webhook-retry 的殘餘風險與監看項目

殘餘風險（都不會讓錢遺失，只會增加退款或人工處理）：
1. **準時付款被當成售完**（MINOR-1）：機率低，只在「通知處理失敗＋保留剛好到期＋庫存被買走」三件事同時發生時出現。
2. **通知遺失**：`payment-reconcile` 在正式站沒有開（D-9，owner 11-25 決定），PayUni 的重送次數與間隔也未驗證（runbook §5 第 5 項）。PayUni 已扣款、但我們沒收到任何通知時，這支 job 會把交易轉成 `expired`，畫面上看起來像已結束，而且沒有告警。不排 job 時交易會一直 `pending`，同樣沒有告警，所以這不是 job 造成的，但 job 會讓狀態看起來是最終結果。建議：開放真實結帳後，D-9 至少要開；不開的話，財務每天拿 PayUni 後台已付款清單比對本系統 `expired`／`pending` 交易。
3. **舊表單**（MINOR-2）：最壞是售完退款。
4. **第一次啟用時的補跑**：`payment_paid` 補跑會處理 10 分鐘到 48 小時內、還沒跑過自動化的 paid 訂單（有冪等鍵，不會重複）。第一次啟用時可能一次處理一批。
5. **容量**：每輪最多釋放 100 列（60 秒上限）、重試 20 筆，每 5 分鐘一輪。

建議監看：
- Sentry（規則要設為「每次事件」或依頻率）：`payment-oversold-after-expiry`、`payment-paid-order-cancelled`、`payment-webhook-manual-reconciliation`、`payment-webhook-processing-failed`、`webhook-retry-requires-attention`（reason `exhausted`）、`webhook_retry_job` 的 `inventory_cleanup`／`webhook_retry` 失敗。
- job 回應：`inventory.deferred` 連續大於 0（積壓）、`inventory.held` 持續增加（待人工對帳沒人處理）、`exhausted > 0`、`paymentPaidCatchup.skipped` 連續出現、HTTP 503。
- 資料庫（唯讀）：`WebhookEvent` 中 `needs_manual_reconciliation` 的筆數，以及 `manual:oversold:%` 開啟中的筆數（runbook §2 的 SQL）；`status='failed'` 且 `nextRetryAt` 已過期很久的事件（代表 job 沒在跑）。
- Worker 停擺 heartbeat（README「Production 排程與停擺告警」）。注意 Worker 不解析回應內容（README:46），`needs_attention` 只會出現在 GitHub runner 的日誌；正式站要靠 Sentry。

## 4. 文件修改建議

| 檔案:行 | 過時的內容 | 建議的新說法 |
|---|---|---|
| `docs/launch/production-cutover-runbook.md:67`（G-0.2） | 「本次未找到已完成證據，待主對話在切換前重新查證」「完成前不得在 Production 啟用 webhook-retry」 | 「**已滿足**（2026-12-23 唯讀簽核，`docs/review-2026-12/g0-payment-gates-signoff-20261223.md`）：#767／#810 付款先記帳、售完標記並建立退款工作；#766 所有 UPP 結帳送 `TradeLExpireSec=600` ≤ 30 分鐘保留。**Production 必須排 webhook-retry**（它負責釋放過期保留）。PayUni 對舊表單的計時方式仍待 Sandbox 驗證（不影響金額正確性）」 |
| 同檔 `:68`（G-0.3） | 「同上，待查證；未完成時 Production 不開放真實結帳」 | 「**已滿足**：RR-03 由 #765 完成（平台管理員＋15 分鐘 MFA、audit、只關閉事件與 hold；售完工作以『已在金流後台退款』結案時依 A9-01 記本地退款）；R448-03 由 #454 完成（PayUni 回呼不讀 VendorId／VendorSlug／ReferralCode，未知訂單丟 `UnknownCheckoutTransactionError`）」 |
| 同檔 `:212`、`:213` | 「若 G-0.2／G-0.3 未完成，Production 不開放商家結帳」「webhook-retry 受 G-0.2 限制」 | 刪掉條件句；`:213` 改成「webhook-retry 必須在 Production 啟用（釋放過期保留、重試失敗通知）」 |
| `docs/launch/scheduled-jobs-runbook.md:80` | 「`InventoryUnavailableError` 會讓整筆付款處理 rollback，重試 5 次後變成 `exhausted`：買家已付款，訂單卻停在未付」 | 「A7（#767）起，晚到 paid 遇到售完時**先記帳**，交易 paid、訂單維持逾期、建立 `manual:oversold:<交易 id>` 待退款工作並發 Sentry `payment-oversold-after-expiry`；不再 rollback」 |
| 同檔 `:82-83` | `inventory_unavailable` 告警與 `inventoryUnavailable` 計數是售完的訊號 | 註明這兩個在 A7 之後實際上不會再大於 0；售完的訊號改看 Sentry `payment-oversold-after-expiry` 與 Webhook 對帳中心的待人工對帳 |
| 同檔 `:97` | 「Production 上線前硬性 gate：B03-07 必修…完成前 Production 不得啟用 webhook-retry 排程」 | 「B03-07 已於 #766／#767／#810 完成（簽核見上述報告）；Production 要啟用 webhook-retry」 |
| `docs/launch/scheduled-jobs-external-trigger.md:21` | 「啟用（Production 受 B03-07 gate 限制，見 §8）」 | 「啟用（Production 亦需啟用）」 |
| 同檔 `:220` | 「該 gate 完成前，Production 不要建立 `webhook-retry` 的排程」 | 「B03-07 已完成；Production 要建立 `webhook-retry` 排程，否則未付款結帳的庫存保留不會釋放」 |
| `ops/cloudflare/scheduled-jobs-worker/README.md:68` | 「受 B03-07 gate 限制…若 gate 還沒確認完成，把 `SCHEDULED_JOBS_EXCLUDE` 改成 `"webhook-retry"`」 | 「B03-07 已完成，`SCHEDULED_JOBS_EXCLUDE` 維持 `""`。只有事故處理時才暫時排除，排除期間沒付款的結帳不會釋放庫存」 |
| `docs/launch/payuni-payment-callback-runbook.md:36` | 「正式環境目前沒有排這支 job（R-02），排程上線前結案後的庫存不會自動釋放」 | 改成「Production 排程上線後自動釋放；排程停擺時才需要手動觸發」（看 R-02 實際狀態決定措辭） |
| 同檔 `:110` | 「正式環境目前沒有重試排程（R-02）」 | 同上 |
| 同檔 `:35`（§2〈結案步驟〉第 3 點） | 「不改金額、付款狀態、退款紀錄」 | 加上「例外：售完工作（`manual:oversold:*`）選『已在金流後台全額退款』時，依 A9-01 記一筆本地退款，交易轉 refunded（見下方售完段落第 3 點）」 |
| 同檔 `:157`（§4 RR-03） | 「剩下的前提：…正式環境要先排 webhook-retry（R-02）」 | 「已完成（#765）。前提：Production 已排 webhook-retry」；並補上 A9-01 例外 |
| 同檔 `:158`（§4 R448-03） | 「UPP paid 路徑仍從已簽章的 payload 讀…正式收款前必修」 | 「**已完成**（#454，F-048）：`payuni.ts` 正規化不輸出 vendorId／vendorSlug／referralCode；`payment-webhooks.ts` 對非 demo provider 只接受既有 checkout 交易；推薦碼與比例只讀 checkout metadata 與 affiliate 紀錄」 |
| 同檔 §4 標題 | 「正式收款前必修」 | 改成「正式收款前必修（狀態）」，RR-03／R448-03 標已完成，只剩 R448-07 |
| `docs/launch/payuni-tradestatus-mapping.md:137` | 「R448-03 是否已完成未在本次查證」 | 「已完成（#454），見 g0 簽核報告」 |
| `docs/launch/production-env-checklist.md:67` | 「正式收款前另有工程 gate：RR-03、R448-03、B03-07」 | 「三項工程 gate 已於 2026-12-23 簽核完成；仍需 Production 排 webhook-retry 與 Sentry 規則」 |
| 同檔 `:88` | Sentry 規則以 `InventoryUnavailableError` 為條件 | 改為 fingerprint `payment-oversold-after-expiry`、`payment-paid-order-cancelled`、`payment-webhook-manual-reconciliation`、`payment-webhook-processing-failed`、`webhook-retry-requires-attention` |
| `docs/goal-beta-prep-2026Q4/OWNER-ACTIONS.md:107`（O-17） | 同上 | 同上（staging 規則也要更新） |

## 5. 未驗證清單

1. 沒有執行任何測試、typecheck、lint；上面引用的測試只確認有寫、斷言內容符合，是否通過以 CI 為準。
2. PayUni 端行為（runbook §5 第 10 項）：超過 600 秒後送出是否被拒、舊表單的計時方式、方案結帳 10 分鐘後恢復的結果。
3. PayUni 對非 2xx 的 Notify 重送次數與間隔（§5 第 5 項），會影響 MINOR-1 與通知遺失的機率。
4. 正式站 Cloudflare Worker 是否已部署、`JOB_SECRET` 是否已設定，以及 Sentry 規則是否存在（這些屬於設定，不在程式裡）。
5. 只讀過 work-queue 的 Sandbox 紀錄（`PAID_CALLBACK_WITHHELD`、`RECONCILED_ONCE`），沒有重跑；沒有在 Sandbox 造過一筆真正的售完付款。
6. 直播限時搶購名額與晚到付款的互動（work-queue A5-A7 列的後續），本次沒有追。
7. 加購恢復對同一個 `MerTradeNo` 重新產生表單時，前一張表單在 PayUni 端是否仍可付款，本次沒有追。

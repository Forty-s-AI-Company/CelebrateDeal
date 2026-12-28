# PayUni 付款回呼（UPP 2.0）營運手冊

適用：`/api/webhooks/payments?provider=payuni`（Notify 與 Return）、`/api/jobs/webhook-retry`、財務後台 Webhook 對帳中心。
依據：F-037（B03-01）、R448-01～R448-07（`docs/review-2026Q4/31-pr448-lineA-review.md`）。

## 1. 判斷規則（程式：`src/lib/payment-providers/payuni.ts` 的 `payUniUppEventType`）

| 回呼內容（已驗簽） | 系統處理 | HTTP |
|---|---|---|
| 內外層 `Status=SUCCESS`、`TradeStatus=1`、`PaymentType=1`（信用卡）、有 `TradeNo` | paid，eventId `TradeNo:1` | 200 |
| 同上，但沒有 `TradeNo`（reason `trade_number_missing`，A21-14） | **人工對帳**：錢已收到但無法入帳，建立 `manual:<MerTradeNo>:1:1`、保留 pending 交易、Sentry error 告警；補單排程會去查編號（見 §2〈沒有交易編號的收款〉） | Notify 200；Return 導向 `payment=review` |
| `TradeStatus` 2／3（付款失敗、取消） | failed，eventId `TradeNo:<狀態>` | 200 |
| `TradeStatus` 0／8／9（取號、待確認、未付款） | 不改任何狀態（9 不是失敗：不標 failed、不寄失敗信、不提前釋放庫存（與 0／8 相同，仍依保留期限到期），之後的 paid Notify 仍可結案）；audit `payment_webhook_not_actionable`（reason `trade_pending`） | Notify 200；Return 導向 `payment=pending` |
| 已簽章內容是信用卡 paid，只有未簽章的外層 Status 不符或缺漏，來源是 Return | 不記錄、不告警，交給 Notify 決定（RR-01） | Return 導向 `payment=pending` |
| `TradeStatus=1` 但 `PaymentType≠1`；內層 Status 不是 SUCCESS；Notify 的外層 Status 不符／缺漏；或 `TradeStatus` 是格式正確（1～2 位數字）但不在官方 UPP 表、也不是 4 的代碼（例如 5、6、7、10～99，reason `trade_status_unknown`；之後的 paid Notify 仍會入帳並解除保留，但這筆對帳紀錄不會自動結案，需財務人工關閉，見 §4 RR-03） | **人工對帳**：建立 `WebhookEvent`（eventId `manual:<TradeNo>:<TradeStatus>:<PaymentType>`，獨立 namespace，不佔用真正付款的 `TradeNo:1`；status `needs_manual_reconciliation`、eventType `manual_reconciliation`）、該筆 pending 交易加上 `metadata.paymentManualReconciliation` 不會被庫存逾期釋放、Sentry error 告警、audit 記 MerTradeNo／TradeNo／TradeStatus／PaymentType | Notify 200；Return 導向 `payment=review`（平台方案付款導回 `/billing/plans`） |
| `TradeStatus` 4（官方查詢表「交易逾期」，沒收到錢；reason `trade_expired`） | **只記錄、不保留**：建立同樣的 `manual:<TradeNo>:4:<PaymentType>` 對帳事件（重送收斂到同一筆）、audit、Sentry **warning**；pending 交易**不加** `metadata.paymentManualReconciliation`，庫存依既有保留期限到期釋放、交易轉 expired；之後若收到 paid Notify，走既有「逾期後 paid」路徑重新取得庫存並入帳。對帳事件不會自動結案，需財務人工關閉（見 §4 RR-03） | Notify 200；Return 導向 `payment=review` |
| 已收款的信用卡通知，但沒有 `MerTradeNo`，或金額／手續費格式錯誤（A21-14） | fail closed，讓 PayUni 重送。Sentry error（`operation=unreadable_collection`，`status`＝`order_number_missing` 或 `field_invalid`），稽核 `payment_webhook_invalid` 記 TradeNo 與 MerTradeNo。同一筆交易 24 小時內只告警一次。用 TradeNo 到 PayUni 後台查這筆錢 | 400 |
| 格式錯誤的 TradeStatus（空白、非數字、3 位數以上）、帶 `EventType` 的 UPP payload | fail closed（400 invalid_payload） | 400 |

人工對帳紀錄寫入失敗時回 500，讓 PayUni 重送，不會無聲丟掉。
需要人工對帳的回呼若缺少建立紀錄所需的識別碼（例如沒有 MerTradeNo 或 TradeStatus），不回 200：回 400（code `reconciliation_unrecorded`）、Sentry error 告警並寫 audit，讓 PayUni 重送，Return 導向 `payment=unverified`。

- 之後同一個 TradeNo 收到合法 paid（`TradeNo:1`）時照常入帳；在同一個交易內，會把這個 TradeNo 的 `manual:<TradeNo>:1:*` 事件改成 `manual_reconciliation_resolved`，並移除交易的 hold 標記（RR-01）。以 MerTradeNo 為鍵的事件，只有保存的原始資料就是這個 TradeNo 時才一起結案；沒有編號的維持開啟，由財務確認（A21-14）。
- 交易已經是 paid 之後，才來一個不可入帳的回呼：
  - **TradeNo 和已入帳的相同**：不建事件、不告警，Notify 回 `already_processed`，Return 導向 `payment=updated`（RR-02）。
  - **TradeNo 不同**：是另一筆錢，建立 `manual:<第二筆 TradeNo>:1:<PaymentType>` 並告警。重送收斂到同一筆，第三個編號另開一筆。
  - **沒有 TradeNo**：無法證明是同一筆，一樣建立事件（`manual:<MerTradeNo>:1:<PaymentType>`）並告警（A21-14）。

### 交易編號一律完整保存（A21-14）

- PayUni 官方 PHP SDK 範例（`examples/trade/Trade.php`，2026-12-25 查證）的 `TradeNo` 是 **19 與 20 位純數字**。已驗簽的 `TradeNo` 與 `MerTradeNo` 是交易識別碼，1～64 個英數字、`-`、`_` 都原樣保存，不會因為像卡號而丟掉。
- 格式不同的 `TradeNo` 改用 `sha256-…` 當識別，不同編號仍各開一筆；PayUni 送來的原文在事件的「原始資料」（最長 256 字元）。
- 卡號防護（連續 12～19 位數字不保存）仍用在識別欄位、稽核與告警的 `TradeStatus`、`PaymentType`，付款失敗的診斷碼（`Status`、`ResCode`、`Message`），以及綁卡的付款方式參照。**例外**：事件的「原始資料」照 PayUni 送來的內容保存 `Status`、`OuterStatus`、`TradeStatus`、`PaymentType`（256 字元內），沒有套用這個防護；`CardNo`、`Card6No`、`Card4No`、`AuthCode`、`Message` 與 Email 不在保存清單內。
- A21-14 之前，純數字的 `TradeNo` 會被丟掉：已付款訂單又收到一筆被拒收的款項時，回 200 卻沒有任何紀錄。舊紀錄可在 audit `payment_webhook_not_actionable` 找 `alreadyPaid: true` 且沒有 `providerTradeNo` 的列，再到 PayUni 後台以 MerTradeNo 核對。

### 已付款通知還沒入帳時的庫存保留（A18-07）

- 已付款通知停在 `received`、`retrying`、`failed` 或 `exhausted`，而且 72 小時內有變動時，買家的庫存保留不會被到期清理釋放；這些列計入 webhook-retry 回應的 `inventory.heldForPaidWebhook`（欄位說明見 `docs/launch/scheduled-jobs-runbook.md` §3.1）。
- 處理方式：讓通知入帳成功即可。可以等 PayUni 重送、交給補單排程，或對 `exhausted` 的事件做財務重新入帳；成功後保留會自動轉為已使用。
- 72 小時內沒有任何變動時，保留照舊釋放。之後若再入帳，走晚到付款流程：重新取得庫存，或售完並建立退款工作。
- 同時收到 Sentry `webhook_retry_requires_attention`（`reason=inventory_hold_backlog`）時，代表大量付款通知同時卡住（tag `waiting_for=paid_notification`）或人工對帳案件堆積（`waiting_for=manual_reconciliation`），`waiting_for=scan_limit` 代表到期庫存已停止釋放，要優先處理。不論哪一種都要看 extra 的 `heldForPaidWebhook`。
- 已知限制：同一筆訂單的已付款通知還在等重試時，若 PayUni 又送來一筆付款失敗通知並處理成功，保留會被釋放（PayUni 是否會這樣送沒有驗證）。

## 2. 人工對帳（needs_manual_reconciliation）

1. 財務後台「Webhook 對帳中心」的「待人工對帳」卡片列出筆數；事件 payload 的 `reconciliation` 有 reason、MerTradeNo、TradeNo、TradeStatus、PaymentType 與比對到的交易 ID。
2. 以 PayUni 後台或交易查詢確認是否真的收款、付款方式與金額。`queryPayment` 對非信用卡的已收款交易回 `manual_reconciliation` 類別。
3. 處置二選一並寫 audit：在 PayUni 退款給買家（非信用卡依 PayUni 規則）；或經 owner 同意後人工補單。這兩種處置目前都沒有自動流程。
   - `reconciliation` 有 `bookedProviderTradeNo` 時，代表訂單已經由那一筆付清，這個事件是**另一筆錢**：到 PayUni 後台退 `providerTradeNo` 那一筆，**不要用平台退款**（平台只會退已入帳的那一筆）。`providerTradeNo` 是空的時，照下方〈沒有交易編號的收款〉處理。
   - 事件比入帳早建立時沒有 `bookedProviderTradeNo`。詳細頁的「對應的付款」一律顯示付款**目前**已入帳的編號，以它為準，不要退那一筆。
4. 處置完成後在事件詳細頁按「結案」（A8-b，見下方〈結案步驟〉），不要直接改 DB。標記還在時，庫存逾期 job 會回報 `held`，不會釋放。

### 沒有交易編號的收款（A21-14）

PayUni 說已收款，但通知沒有 `TradeNo`。**先確認有幾筆，不要先退款。**

付款還沒入帳（reason `trade_number_missing`）時，補單排程會每隔一段時間向 PayUni 查詢（要開啟 `PAYMENT_RECONCILE_ENABLED`，結帳滿 15 分鐘後、3 天內）：

- 查到**剛好一筆**已收款交易、金額相同：照常入帳與開通，並在同一個交易內把這個事件結案（稽核 `payment_webhook_manual_reconciliation_auto_closed`，記下查到的編號）。
- 查到多筆、金額不同、已退款、失敗或逾期：不入帳、不釋放庫存，事件維持待處理。查到的內容寫在同一個事件的 `reconciliation.providerQuery`，並送 error 告警，之後不再查。
- 查不到、處理中或查詢失敗：繼續查，最多 10 次，之後同上維持待處理。
- 財務先結案時，系統不會改寫結案結果。查詢途中結案時，那次的答案一律作廢，下次再依一般規則查：可以入帳就入帳；查到有收款但不能自動入帳（多筆、金額不同、已退款等）會另開 `manual:reconcile:…` 待處理。
- **不會查的情況**：付款已經是「付款失敗」、PayUni 先前已回答「逾期」、補單已把它轉為人工、結帳超過 3 天。詳細頁會寫「系統不會再自動查詢」。

財務處理順序：

1. 開啟事件，看「對應的付款」目前是否已入帳。
2. 用訂單編號（MerTradeNo）到 PayUni 後台查這張訂單有幾筆已收款。
3. **已入帳，而且 PayUni 只有那一筆**：這個事件和已入帳的是同一筆錢，以「重複或測試通知」結案，**不要因為這個事件退款**。這筆付款若另有待退款事項（例如售完、方案已改選），退款照那個事項處理。
4. **已入帳，PayUni 有另一筆**：到 PayUni 後台退另一筆，以「已在金流後台全額退款」結案並填退款編號。
5. **還沒入帳，PayUni 只有一筆、金額正確**：先等補單排程入帳。急需處理時以「其他」結案，讓補單依一般規則入帳；要在結帳後 3 天內，而且庫存保留可能在結案後先被釋放。**結案後隔天要回來確認付款已入帳**；沒有入帳就找工程協助。
   - **詳細頁寫「系統不會再自動查詢」時不要結案**（付款已失敗、PayUni 先前回答過「逾期」等）：結案後不會入帳，也不會再出現在清單上。先到 PayUni 後台確認收款，要入帳時找工程協助；要退款就在 PayUni 後台退款。確認付款已入帳或退款完成後才結案。
6. **還沒入帳，`providerQuery` 已有多筆或金額不符**：補單不會再查這筆，到 PayUni 後台核對並退款後結案；要入帳時請找工程協助。

其他原因（例如付款方式不允許）的保留照舊不查，沒有編號時也用第 2～4 點判斷。同一筆付款另外有被拒收的收款時，補單也不查，由財務處理。

### A21-14 部署後檢查舊事件

舊版會丟掉純數字的 `TradeNo`，用訂單編號當事件的鍵。部署後同一通知重送時，會以 `TradeNo` 另開一筆。部署後各環境跑一次唯讀查詢（Production 需 owner 授權）：

```sql
SELECT id, "vendorId", "eventId", status, "createdAt" FROM "WebhookEvent"
WHERE provider = 'payuni' AND "eventType" = 'manual_reconciliation'
  AND payload->'reconciliation'->>'providerTradeNo' IS NULL
  AND COALESCE(payload->'raw'->>'TradeNo', '') <> ''
  AND starts_with("eventId", 'manual:' || (payload->'reconciliation'->>'orderNumber') || ':')
ORDER BY "createdAt";
```

1. 沒有資料就不用處理。
2. 有資料時逐筆開啟，用「原始資料」的 `TradeNo` 到 PayUni 後台核對，再照〈人工對帳〉處理。
3. 新舊兩個事件「原始資料」的 `TradeNo` 相同時，是**同一筆錢**，只處理一次，另一個以「重複或測試通知」結案。
4. 已結案的舊事件不用重開；之後若因重送又出現一筆相同 `TradeNo` 的新事件，照第 3 點結案。

### 結案步驟（A8-b）

1. 以平台管理員登入，在「Webhook 對帳中心」點「待人工對帳」篩選，開啟事件詳細頁。結案前 15 分鐘內必須做過 MFA 驗證，否則會先導到驗證頁，驗證後回到同一個詳細頁。
2. 選結案原因（已向金流確認沒有收款／已在金流後台全額退款／重複或測試通知／其他）。備註選填、最多 500 字，選「其他」時必填；不要寫卡號或買家個資。選「已在金流後台全額退款」時，請在備註記下退款日期或 PayUni 退款編號：一般事件的結案**不會**在本系統建立退款紀錄，也不會把交易標成已退款；**例外是售完工作（`manual:oversold:*`）**：選這個原因時，依 A9-01 會在本系統記一筆本地退款、交易轉 `refunded`，且備註必填（見「付款後商品已售完（A7）」段落）。
3. 勾選確認後送出。系統在同一個交易內：把事件改成 `manual_reconciliation_resolved`；同一筆交易沒有其他待人工對帳事件時，移除 `paymentManualReconciliation` 標記；寫 AuditLog `payment_webhook_manual_reconciliation_closed`（操作者、原因、備註、前後狀態）。**一般事件不改金額、付款狀態、退款紀錄（售完工作選「已在金流後台全額退款」的例外見第 2 點），不呼叫 PayUni，也不直接釋放庫存。**
4. 標記移除後，庫存由既有的逾期清理（`releaseExpiredInventoryReservations`，跟 webhook-retry job 同一支 `/api/jobs/webhook-retry`）在保留期限過後依未付款流程處理：釋放庫存、交易與訂單轉為 `expired`、升級折抵額度退回。**Production 的排程 Worker 部署後會自動釋放；部署前或排程停擺時，結案後的庫存不會自動釋放，需要時由 owner 授權手動觸發一次 job。**
5. 頁面提示「保留維持不變」代表同一筆交易還有其他待人工對帳事件，全部結案後才會移除標記。
6. 結案後若 PayUni 又送來同一筆不可入帳的通知，事件會自動回到待人工對帳（AuditLog `payment_webhook_manual_reconciliation_reopened`）並重新加上標記；補單排程（A-2 05）若再查到同樣異常，可能另開一筆 `manual:reconcile:…` 事件。兩者都要再處理一次。
7. 送出時若顯示「剛好有其他處理在更新同一筆資料」，代表沒有任何變更，重新整理頁面確認狀態後再試。

### 付款後商品已售完（A7，`oversold_after_expiry`）

情境：買家付款頁開太久，庫存保留 30 分鐘到期、名額被釋放並賣給別人，之後 PayUni 才送來「已收款」。系統不會讓這筆款消失，也不會超賣：

- 交易照常記為 `paid`（金額取自伺服器的交易紀錄），**訂單維持「付款逾期」或「付款失敗」，不開通、不出貨、不寄成交信、不開發票、不算佣金或推廣成交、不跑付款完成自動化**；庫存不扣（不會變負數）。
- 同一個交易內寫下：交易 metadata `paymentOversold`、訂單事件 `payment.oversold`、一筆待人工對帳事件 `manual:oversold:<交易 id>`（reason `oversold_after_expiry`）——這筆就是「待退款工作」。
- Sentry 送一次 error（fingerprint `payment-oversold-after-expiry`，只有 `provider`、`status`＝保留釋放原因、`webhookEventId`＝這筆待退款工作的事件 id，沒有商家、訂單編號、金額或買家資料）。同一筆付款之後的重送、補單、重試都不會再告警或再扣庫存，即使商家之後補了庫存也不會改成出貨。

處理步驟：

1. 從告警的 `webhookEventId` 或「Webhook 對帳中心」的待人工對帳清單開啟事件，payload 的 `reconciliation.matchedTransaction` 是交易 id。
2. 到平台退款頁對這筆交易做**全額退款**。退款完成時系統在同一個交易內自動把這筆事件結案（`Resolved by full refund of the oversold payment`），不用另外按結案；訂單不會出現訂單退款紀錄（訂單本來就沒成立），改記訂單事件 `refund.oversold`；不會加回庫存。部分退款時事件維持開啟。
3. 若已直接在 PayUni 後台**全額**退款，在事件詳細頁結案，原因只能選「已在金流後台全額退款給買家」或「其他（請在備註說明）」；選「已向金流確認沒有收款」或「重複或測試通知」會被拒絕（`closeError=reason_not_allowed`），因為這筆款已經驗證收到。A9-01 起選「已在金流後台全額退款給買家」會在本系統記下這筆退款（剩餘款項、金流費、平台費全數退回商家，交易變成已退款，月結和平台退款一樣扣回，不呼叫 PayUni）；確認 PayUni 後台真的已全額退款再選，**備註必填 PayUni 的退款編號或退款日期**（沒填會被退回 `closeError=note_required_provider_refund`，什麼都不寫）。只有部分退款或其他處理方式時選「其他」並寫備註（不記帳）。這筆交易若還有處理中的平台退款，結案會被拒絕（`closeError=refund_in_progress`），先到退款對帳頁確認那筆退款。之後 PayUni 若對這筆後台退款送來退款通知，系統當成已記帳退款的重送處理完成，不會再記一次，也不會變成待處理的失敗事件。PayUni 的全額退款通知若在結案**之前**就到，系統照通知記帳並自動結案，兩項費用一樣全數退回商家。
4. 不要人工把訂單改成已付款或照樣出貨（產品決定：售完一律退款）。
5. 這個商家有開啟中的售完退款工作、而款項是在要鎖的月份或更早收的，月結無法鎖定（`error=oversold_refund_pending`）；月結頁會列出擋住的每一筆工作，點進去處理。處理完再鎖一次；若回 `stale_settlement`，先重新產生月結再鎖。注意：退款記在處理當月（D-32），所以「月初鎖上個月」時，上個月會照原數字撥出這筆款項，本月月結再扣回（本月不夠扣就轉成負餘額結轉）。這個檢查只保證扣回一定會進月結，不保證款項不先付出去。

**部署 A9-01 前（與之後每月鎖定前）的清查**：

- 開啟中的售完工作會擋住該商家之後每個月的鎖定。部署前先列出各商家還沒處理的件數，請財務先處理（Production 需 owner 授權，以唯讀方式跑）：

  ```sql
  SELECT "vendorId", count(*) FROM "WebhookEvent"
  WHERE "eventId" LIKE 'manual:oversold:%' AND status = 'needs_manual_reconciliation'
  GROUP BY 1;
  ```

- A9-01 之前以「已在金流後台全額退款」結案、沒有記退款的舊工作，月結仍把那筆款項算成商家營收，鎖定檢查也抓不到。用唯讀腳本列出（只輸出 id、結案原因代碼、交易狀態、收款月份與數量，沒有個資或金額；整段在資料庫的唯讀交易內，不會寫入）：

  ```sh
  DATABASE_URL=<由核准的 shell 注入> node --import tsx scripts/oversold-unbooked-provider-closes.ts
  ```

  結束碼**只看「已在金流後台全額退款」結案卻沒記退款的工作**：0＝沒有（`status` 是 `CLEAN`，或 `CLEAN_OTHER_CLOSES_LISTED`），1＝有（`counts.refunded_at_provider` 大於 0，`status` 為 `UNBOOKED_PROVIDER_REFUND_CLOSES_FOUND`；讀取數量達 5000 筆上限、可能漏看時也回 1），2＝設定或資料庫錯誤。`items` 裡 `closeReason` 是 `refunded_at_provider` 的是確定要補記退款的；`other` 的只列出來供第一次清查時逐筆人工判斷（是否其實也在後台退過款），**不影響結束碼**，因為 A9-01 之後正當的「其他」結案本來就不記帳，每月例行檢查只看結束碼或 `counts.refunded_at_provider`。腳本不讀 `.env`。結果記到 work-queue。**補記退款不在這次做**：會改動月結金額，需要 owner 另外授權（後續項目）。

### 訂單已取消後才收到款項（A8-04，`paid_after_order_cancelled`）

情境：訂單已經是「已取消」（目前只有手動修資料會產生），PayUni 之後才送來「已收款」。處理方式和上面的「付款後商品已售完」**相同**，只是原因記成 `order_cancelled`：

- 交易記為 `paid`（金額取自伺服器的交易紀錄），**訂單維持「已取消」**，不開通、不出貨、不寄成交信、不開發票、不算佣金或推廣成交、不跑付款完成自動化。不重扣庫存；保留若還佔著名額，就放回可售。
- 一樣寫下 `paymentOversold`（`cause: order_cancelled`）、訂單事件 `payment.oversold`，以及一筆待退款工作 `manual:oversold:<交易 id>`（reason 仍是 `oversold_after_expiry`，`reconciliation.cause = order_cancelled`）。付款通知回 200，PayUni 不會一直重送。
- Sentry 送一次 error：訊息 `Paid checkout for a cancelled order`、`operation=paid_after_order_cancelled`、fingerprint `payment-paid-order-cancelled`、`status=order_cancelled`、`webhookEventId`＝待退款工作的事件 id（沒有商家、訂單編號、金額或買家資料）。`operation` 和 fingerprint 都與售完告警分開；Sentry 的通知規則若依 `operation` 或 fingerprint 篩選，要把這一個也加進去。
- 處理步驟同上面 1～5：開啟事件、到平台退款頁**全額退款**（完成後自動結案，訂單不出現訂單退款紀錄），或已在 PayUni 後台退款時以允許的原因結案。**不要人工把訂單改成已付款或出貨。** A8 詳細頁的標題會是「訂單取消後才收到款項」。
- 另一種相關失敗：已付款、已交付的訂單事後被手動改成「已取消」，又收到新的付款事件 id（重試、補單）時，付款處理會失敗並回滾（`Cancelled orders cannot be paid.`，或 `Cancelled order payment has a committed reservation; manual review required.`），歸類 `inventory_conflict`／`processing_failed`。這是資料不一致，重送也不會好：請確認訂單實際狀態並修正資料，不要為了讓通知成功而改動庫存。PayUni 對同一筆的重送（同一事件 id）會直接回 200，不受影響。

A7 上線前因庫存不足卡在 `failed`／`retrying`、錯誤是 `InventoryUnavailableError` 的舊付款事件，下一次重試時會改走上面的流程變成「售完待退款」；已用盡重試的，需要 owner 授權後在 Webhook 對帳中心手動重送一次。

### 方案或帳單的收款用不上、同一訂單被扣兩次（A21-02）

錢已經驗證收到，交易照記 `paid`，付款通知回 200。Sentry 送一次 error（`operation`＝下表的 reason，fingerprint `platform-payment-work-item`，`webhookEventId`＝事件 id，沒有商家、訂單編號或金額）。

| 事件 id | reason | 情況 | 處理 |
|---|---|---|---|
| `manual:plan-superseded:<交易 id>` | `plan_superseded_payment` | 商家付款完成前已改選別的方案，沒有開通 | 和商家確認後全額退款 |
| `manual:invoice-payment:<交易 id>` | `invoice_amount_mismatch` | 金額和帳單目前總額不同，帳單仍未付款 | 全額退款，再請商家依目前金額重新付款 |
| 同上 | `invoice_already_paid` | 帳單已由另一筆付清 | 全額退款這一筆 |
| 同上 | `invoice_not_payable` | 帳單當時不是可付款狀態 | 核對帳單後全額退款 |
| `manual:duplicate-capture:<交易 id>:<第二筆 TradeNo>` | `duplicate_capture` | 同一訂單被 PayUni 扣了第二筆（方案、帳單或買家訂單） | **只能在 PayUni 後台**退第二筆 TradeNo |

1. 從告警的 `webhookEventId` 或「待人工對帳」清單開啟事件，詳細頁會說明原因、金額與兩個 TradeNo。
2. 前四種優先在平台退款頁**全額退款**：退款會留下紀錄，事件自動結案，帳單、商家目前的方案與直播用量額度都不會改變。部分退款時事件維持開啟。平台退款還在等 PayUni 結果時不能手動結案（`closeError=refund_in_progress`）；到退款對帳頁記帳後會自動結案。
3. `duplicate_capture` **不要用平台退款**：平台只會退已入帳的那一筆，會把正常的訂單退掉。到 PayUni 後台以詳細頁的「要退的第二筆交易序號」退款，再回來結案。
4. 已在 PayUni 後台退款時，選「已在金流後台全額退款」並在備註填退款編號或日期（必填）。這種結案不會在本系統記下退款，交易仍是已付款。其他處理方式選「其他」並寫備註；另外兩個原因會被拒絕（`closeError=reason_not_allowed`）。
5. 帳單事件沒有結案前，商家不能再付同一張帳單。
6. 結案後，PayUni 重送同一筆通知不會重新開啟事件。
7. 退款通知失敗、代碼是 `order_ambiguous` 時，先核對通知裡的 TradeNo：和付款紀錄的不同，代表退的是另一筆沒有記錄到的扣款。到 PayUni 後台確認那筆已收款又退款即可，**不要**對本系統的付款再退款。
8. 商家重試付款時，PayUni 回報請款已取消（`capture_cancelled`）也會開一筆待人工對帳事件。到 PayUni 後台確認沒有收款後，選「已向金流確認沒有收款（或授權已取消）」結案，商家再按付款就會建立新的付款。

上線前就已經「付了被取代的方案」的舊紀錄不會自動補建事件。可用唯讀查詢找出來（Production 需 owner 授權）：

```sql
SELECT p.id, p."vendorId" FROM "PaymentTransaction" p
JOIN "VendorSubscription" s ON s.id = p.metadata->>'platformSubscriptionId' AND s."vendorId" = p."vendorId"
WHERE p.status = 'paid' AND s.status = 'payment_superseded'
  AND p.metadata->'platformPaymentWorkItem' IS NULL;
```

### 平台退款：PayUni 已退款但本系統沒有記帳（A8-03，`refund_completed_at_provider_not_booked`）

平台退款會先檢查交易、訂單、金額、費用、處理中的退款與訂閱／聯盟／課程分潤紀錄都能記帳，才送 PayUni；檢查不過就不送，畫面顯示沒有送出的原因。極少數情況下，PayUni 接受退款後、本系統記帳時失敗，例如資料庫同時有其他處理一直衝突（重試 3 次仍失敗）、PayUni 回覆的退款序號已記在另一筆退款上、送出後訂單狀態或課程分潤（拒付沖銷）被改掉，或資料庫暫時錯誤。（同一筆交易有處理中的退款時，PayUni 的退款通知會被擋下等候對帳，不會在這段期間先記帳。）此時退款頁會顯示「PayUni 已退款、尚未記帳，請勿再退」，並且：

- 這筆退款保留維持「處理中」（`RefundRecord` 為 `pending`），同一筆交易在處理完之前不能再退款；交易、訂單與佣金都還沒扣掉這筆退款。
- 建立一筆待人工對帳事件 `manual:refund-completion:<退款保留 id>`（reason `refund_completed_at_provider_not_booked`，`failure` 寫失敗原因，`matchedTransaction` 是交易 id），並送一次 Sentry error（fingerprint `payuni-refund-completion-failed` + 失敗原因，只有 `provider`、`status`＝失敗原因、`refundRecordId`＝退款保留 id，以及寫入事件成功時的 `webhookEventId`）。A8 詳細頁會用白話顯示失敗原因，並提醒：結案不會解除退款保留，這筆交易在退款對帳記帳或解除保留前仍不能再退款。

處理步驟：

1. 從告警的 `webhookEventId` 或「Webhook 對帳中心」的待人工對帳清單開啟事件，按「開啟退款對帳」。告警沒有 `webhookEventId`（寫入對帳事件也失敗）時，沒有事件可開：到退款頁「處理中的退款」找告警時間前後送出的那筆（畫面不顯示保留 id；需要時工程可用告警的 `refundRecordId` 直接查到交易），開該交易的退款對帳（系統不會自動補建事件）。
2. 看 A8 詳細頁上「沒有記帳的原因」。交易衝突或系統錯誤通常可以直接在退款對帳頁向 PayUni 查詢、確認退款金額後記帳；訂單不能收退款、訂閱／佣金／課程分潤無法承接或退款序號重複時，退款對帳通常也記不進去，先查明原因並找工程協助。不論哪一種，**不要再送一次退款**。
3. 處理完回到事件頁結案：只能選「其他（請在備註說明）」，備註寫下處理方式與 PayUni 退款編號；其他原因會被拒絕（`closeError=reason_not_allowed`）。結案不會改任何金額或退款紀錄。

#### 中性告警：退款送出 30 分鐘後仍在處理中（`payuni-refund-reservation-stale`）

平台退款在等 PayUni 回應時，如果程式被中斷（平台逾時、當機），不會留下上面的對帳事件或 error 告警，只剩一筆「處理中的退款」。payment-reconcile 排程（每 5 分鐘）會對送出 30～45 分鐘、仍在處理中的這種保留送一則 **warning**（`operation=refund_reservation_stale`、`status=result_unknown`、`refundRecordId`），每筆只在這段時間內報幾次。它的意思是「**結果未知**」，不是「PayUni 已退款」：

1. 到退款頁「處理中的退款」找告警時間前約 30 分鐘送出的那筆，開該交易的退款對帳，向 PayUni 查詢。
2. PayUni 有退款就在退款對帳頁記帳；確認沒有退款，依退款對帳頁的規則（多次查詢確認後）解除保留。
3. 這段期間**不要再送一次退款**（系統也會擋下：同一筆交易有處理中的退款時不能再退）。

### 告警設定（A8-a）

付款通知處理失敗（`operation=processing_failed`）、需要人工對帳（`payment-webhook-manual-reconciliation`）與重試用盡（webhook-retry `exhausted`）都送到 Sentry，同一個供應商＋錯誤碼歸在同一個 issue。**Sentry 的通知規則要設為「每次事件」或「依頻率（例如 1 小時內 N 次）」，不能只設「新 issue」**，否則同一類錯誤第二次以後不會再通知。處理失敗只在事件第一次被處理時告警，PayUni 重送同一筆不再告警；之後靠 webhook-retry job 重試並在用盡時告警，而 Production 的排程 Worker 部署後才會自動重試；**部署前或排程停擺時沒有自動重試**，收到處理失敗告警時要人工到 Webhook 對帳中心確認並按「手動重送」。

## 3. 部署前檢查：舊格式 PayUni paid 事件（R448-02）

F-037 之前的程式把任何 `Status=SUCCESS` 都判為 paid，eventId 為 `TradeNo`（不含 `:`），舊 snapshot 也沒有保存 TradeStatus／PaymentType。新程式的 retry 會把這類事件改成 `needs_manual_reconciliation`，不會重送；但部署前仍須在 staging 與 production 各跑一次以下**唯讀**查詢，結果應為 0 列：

```sql
SELECT status, count(*) AS events
FROM "WebhookEvent"
WHERE provider = 'payuni'
  AND "eventId" !~ '^.+:[0-9]{1,2}$'
  AND status IN ('received', 'failed', 'retrying')
  AND ("eventType" = 'paid' OR payload #>> '{normalized,eventType}' = 'paid')
GROUP BY status;
```

不為 0 時：逐筆以 PayUni 交易查詢確認後人工處置，在 PR／STATE 記錄筆數與處置結果（只記事件 ID 與結論，不記 payload）。

staging 另外列出會受影響的 WP4／Q1 Sandbox 固定 recovery 事件（RR-04），把事件 ID 記到 STATE。這類事件被重送時，runner 會回 `RETRY_FAILED`／`MANUAL_RECONCILIATION`：

```sql
SELECT id, "eventId", status, "retryCount"
FROM "WebhookEvent"
WHERE provider = 'payuni'
  AND "eventId" !~ '^.+:[0-9]{1,2}$'
  AND ("eventType" = 'paid' OR payload #>> '{normalized,eventType}' = 'paid')
  AND status <> 'processed';
```

部署前另外確認沒有依舊判斷（`TradeStatus` 4／9 當 failed）建立、但還沒處理完的 PayUni 事件（本分支把 9 改成待付款、4 改成對帳紀錄；尚未處理的舊事件被重送時仍會依舊的 normalized eventType 走 failed）。結果應為 0 列；不為 0 時逐筆以 PayUni 交易查詢確認後人工處置，只記事件 ID 與結論：

```sql
SELECT id, "eventId", "eventType", status, "retryCount"
FROM "WebhookEvent"
WHERE provider = 'payuni'
  AND ("eventId" LIKE '%:9' OR "eventId" LIKE '%:4')
  AND status IN ('received', 'failed', 'retrying');
```

部署後追蹤待人工對帳的筆數：

```sql
SELECT count(*) FROM "WebhookEvent" WHERE status = 'needs_manual_reconciliation';
```

## 4. 正式收款前必修（狀態）

- **RR-03**：已由 A8-b 補上財務後台「結案」action（平台管理員＋15 分鐘內 MFA、寫 audit、只關閉事件並移除 hold，不改金額），操作見 §2〈結案步驟〉。**已完成（#765，2026-12-23 簽核）**；例外：售完工作以「已在金流後台全額退款」結案時，依 A9-01 記一筆本地退款。前提：結案後庫存靠逾期清理 job 釋放，Production 要排 `/api/jobs/webhook-retry`（排程 Worker 部署後生效，R-02）。
- **R448-03（B03-13）**：**已完成**（#454，F-048；2026-12-23 簽核，`docs/review-2026-12/g0-payment-gates-signoff-20261223.md`）。`payuni.ts` 正規化不輸出 vendorId／vendorSlug／referralCode；`payment-webhooks.ts` 對非 demo provider 只接受既有 checkout 交易（未知訂單丟 `UnknownCheckoutTransactionError`）；推薦碼與比例只讀 checkout metadata 與 affiliate 紀錄。
- **R448-07（B03-04）**：只修了一半。NetAmount 缺漏時改回 undefined，已不會寫成 0；但 `gatewayFeeCents` 仍是 0，月結不扣金流手續費。手續費費率與負擔方仍是 owner 決策。

## 5. 待 Sandbox 樣本驗證

1. Notify 與 Return 是否都帶外層 `Status`（R448-05）。若 Notify 沒帶，所有付款都會進人工對帳，必須在第一筆 Sandbox 付款時確認。
2. TradeStatus 4／9 是否會出現在 UPP 回呼（R448-04）。卡片失敗（2）之後，能不能用同一個 MerTradeNo 在 UPP 頁重試成 1（官方公開文件沒有答案，2026-12-24 查證見 `payuni-tradestatus-mapping.md` §5.1）。如果能，failed 會先釋放升級折抵，必須先調整這條路徑。
3. TradeStatus 8 之後，PayUni 會不會再送一次最終 Notify。
4. `Credit=1` 是否真的只顯示信用卡；Apple／Google／Samsung Pay 回報的 PaymentType 是什麼。
5. NotifyURL 回非 2xx 時，PayUni 的重送次數與間隔。
6. 真實回呼有沒有 `NetAmount`／`GatewayFee`／`VendorId`／`ReferralCode`。
7. GitHub environment 與 Vercel staging 的 `CSRF_SECRET` 是否一致（R448-06，QA 財務帳號的 TOTP factor 用它加密）。
8. TradeNo 的格式（RR-05）：**已處理（A21-14）**。官方 PHP SDK 範例是 19 與 20 位純數字，識別碼不再套用卡號防護（見 §1〈交易編號一律完整保存〉）。官方文件沒有寫明長度與字元，真實回呼的樣本仍待 Sandbox 確認；程式接受任何 1～64 位英數字。
9. 手續費欄位（RR-06）：只接受整數或 `.0`／`.00`。如果 Sandbox 證實 UPP 會帶小數手續費，改成「格式錯誤就忽略該欄位」，不要拒絕整個回呼。
10. 付款期限（A7 PR ①）：所有 PayUni UPP 結帳（買家商品結帳、方案訂閱、帳單付款、加購恢復）現在送 `TradeLExpireSec=600`（`src/lib/checkout-payment-window.ts`，庫存保留維持 30 分鐘；PayUni 不帶時預設可能就是 600）。合併後在 staging 確認：
    - UPP 頁是否顯示付款期限；期限內付款的 Notify／Return 內容是否與之前相同。
    - 超過 600 秒後在付款頁送出是否被 PayUni 拒絕，回什麼 `Status`／`TradeStatus`（是否送 `TradeStatus 4` 的 Notify，並照 §1 的 4 處理）。
    - **舊表單重送**：用超過 600 秒前產生的同一張表單（買家結帳以同一冪等鍵重送，回傳的是當初存下、`Timestamp` 是舊的表單）再送 UPP，看 PayUni 是否拒絕。若 PayUni 從打開付款頁才計時（舊表單仍可付款），買家結帳已在保留到期後不再回傳舊表單（A20-06，`loadPendingCheckoutHold`）；方案結帳的 `reuse`（`platform-plan-checkout.ts`）仍要評估。
    - **方案結帳**：方案結帳超過 10 分鐘後在 `/billing/plans` 再按一次（繼續付款，回傳舊表單）的結果。
    - 若 PayUni 實際允許超過 600，回頭調整常數與 60～600 的檢查。
    - 合併前無法驗證（Sandbox 付款流程只接受已在 master 上的 SHA）；staging 驗證失敗就 revert。

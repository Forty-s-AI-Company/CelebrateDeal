# PayUni 付款回呼（UPP 2.0）營運手冊

適用：`/api/webhooks/payments?provider=payuni`（Notify 與 Return）、`/api/jobs/webhook-retry`、財務後台 Webhook 對帳中心。
依據：F-037（B03-01）、R448-01～R448-07（`docs/review-2026Q4/31-pr448-lineA-review.md`）。

## 1. 判斷規則（程式：`src/lib/payment-providers/payuni.ts` 的 `payUniUppEventType`）

| 回呼內容（已驗簽） | 系統處理 | HTTP |
|---|---|---|
| 內外層 `Status=SUCCESS`、`TradeStatus=1`、`PaymentType=1`（信用卡） | paid，eventId `TradeNo:1` | 200 |
| `TradeStatus` 2／3（付款失敗、取消） | failed，eventId `TradeNo:<狀態>` | 200 |
| `TradeStatus` 0／8／9（取號、待確認、未付款） | 不改任何狀態（9 不是失敗：不標 failed、不寄失敗信、不提前釋放庫存（與 0／8 相同，仍依保留期限到期），之後的 paid Notify 仍可結案）；audit `payment_webhook_not_actionable`（reason `trade_pending`） | Notify 200；Return 導向 `payment=pending` |
| 已簽章內容是信用卡 paid，只有未簽章的外層 Status 不符或缺漏，來源是 Return | 不記錄、不告警，交給 Notify 決定（RR-01） | Return 導向 `payment=pending` |
| `TradeStatus=1` 但 `PaymentType≠1`；內層 Status 不是 SUCCESS；Notify 的外層 Status 不符／缺漏；或 `TradeStatus` 是格式正確（1～2 位數字）但不在官方 UPP 表、也不是 4 的代碼（例如 5、6、7、10～99，reason `trade_status_unknown`；之後的 paid Notify 仍會入帳並解除保留，但這筆對帳紀錄不會自動結案，需財務人工關閉，見 §4 RR-03） | **人工對帳**：建立 `WebhookEvent`（eventId `manual:<TradeNo>:<TradeStatus>:<PaymentType>`，獨立 namespace，不佔用真正付款的 `TradeNo:1`；status `needs_manual_reconciliation`、eventType `manual_reconciliation`）、該筆 pending 交易加上 `metadata.paymentManualReconciliation` 不會被庫存逾期釋放、Sentry error 告警、audit 記 MerTradeNo／TradeNo／TradeStatus／PaymentType | Notify 200；Return 導向 `payment=review`（平台方案付款導回 `/billing/plans`） |
| `TradeStatus` 4（官方查詢表「交易逾期」，沒收到錢；reason `trade_expired`） | **只記錄、不保留**：建立同樣的 `manual:<TradeNo>:4:<PaymentType>` 對帳事件（重送收斂到同一筆）、audit、Sentry **warning**；pending 交易**不加** `metadata.paymentManualReconciliation`，庫存依既有保留期限到期釋放、交易轉 expired；之後若收到 paid Notify，走既有「逾期後 paid」路徑重新取得庫存並入帳。對帳事件不會自動結案，需財務人工關閉（見 §4 RR-03） | Notify 200；Return 導向 `payment=review` |
| 格式錯誤的 TradeStatus（空白、非數字、3 位數以上）、帶 `EventType` 的 UPP payload | fail closed（400 invalid_payload） | 400 |

人工對帳紀錄寫入失敗時回 500，讓 PayUni 重送，不會無聲丟掉。
需要人工對帳的回呼若缺少建立紀錄所需的識別碼（例如沒有 MerTradeNo 或 TradeStatus），不回 200：回 400（code `reconciliation_unrecorded`）、Sentry error 告警並寫 audit，讓 PayUni 重送，Return 導向 `payment=unverified`。

- 之後同一個 TradeNo 收到合法 paid（`TradeNo:1`）時照常入帳；在同一個交易內，會把 `manual:<TradeNo 或 MerTradeNo>:1:*` 事件改成 `manual_reconciliation_resolved`，並移除交易的 hold 標記（RR-01）。
- 交易已經是 paid 之後，才來一個不可入帳的回呼：不建事件、不告警，Notify 回 `already_processed`，Return 導向 `payment=updated`（RR-02）。

## 2. 人工對帳（needs_manual_reconciliation）

1. 財務後台「Webhook 對帳中心」的「待人工對帳」卡片列出筆數；事件 payload 的 `reconciliation` 有 reason、MerTradeNo、TradeNo、TradeStatus、PaymentType 與比對到的交易 ID。
2. 以 PayUni 後台或交易查詢確認是否真的收款、付款方式與金額。`queryPayment` 對非信用卡的已收款交易回 `manual_reconciliation` 類別。
3. 處置二選一並寫 audit：在 PayUni 退款給買家（非信用卡依 PayUni 規則）；或經 owner 同意後人工補單。這兩種處置目前都沒有自動流程。
4. 處置完成後再移除交易的 `paymentManualReconciliation` 標記。標記還在時，庫存逾期 job 會回報 `held`，不會釋放。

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

## 4. 正式收款前必修

- **RR-03**：人工對帳目前沒有結案工具，結案只能直接改 DB。正式環境要改 DB 需要 owner 另外授權。**正式收款前必修**：在財務後台補一個「結案」action（requireFinanceAdmin、寫 audit、只移除 hold 並關閉事件，不改金額）。被 hold 的交易在結案前會一直保留庫存。
- **R448-03（B03-13）**：UPP paid 路徑仍從已簽章的 payload 讀 `VendorId`／`VendorSlug`／`ReferralCode`。未知訂單仍可能憑 payload 指定 vendor 或 referral，建立權威付款與佣金。封測（Sandbox）時風險低，可以接受；**正式收款前必修**：UPP 回呼不讀這三個欄位，`payment-webhooks.ts` 對正式 provider 只接受既有 checkout 交易。
- **R448-07（B03-04）**：只修了一半。NetAmount 缺漏時改回 undefined，已不會寫成 0；但 `gatewayFeeCents` 仍是 0，月結不扣金流手續費。手續費費率與負擔方仍是 owner 決策。

## 5. 待 Sandbox 樣本驗證

1. Notify 與 Return 是否都帶外層 `Status`（R448-05）。若 Notify 沒帶，所有付款都會進人工對帳，必須在第一筆 Sandbox 付款時確認。
2. TradeStatus 4／9 是否會出現在 UPP 回呼（R448-04）。卡片失敗（2）之後，能不能用同一個 MerTradeNo 在 UPP 頁重試成 1。如果能，failed 會先釋放升級折抵，必須先調整這條路徑。
3. TradeStatus 8 之後，PayUni 會不會再送一次最終 Notify。
4. `Credit=1` 是否真的只顯示信用卡；Apple／Google／Samsung Pay 回報的 PaymentType 是什麼。
5. NotifyURL 回非 2xx 時，PayUni 的重送次數與間隔。
6. 真實回呼有沒有 `NetAmount`／`GatewayFee`／`VendorId`／`ReferralCode`。
7. GitHub environment 與 Vercel staging 的 `CSRF_SECRET` 是否一致（R448-06，QA 財務帳號的 TOTP factor 用它加密）。
8. TradeNo 的格式（RR-05）：對帳識別碼會丟棄 12～19 位的連續數字（卡號防護）。如果 TradeNo 是這種純數字，audit 不會有 TradeNo，人工對帳 eventId 會改用 MerTradeNo。確認格式後，再決定要不要改成只對 Message 類欄位套用這條規則，或改存雜湊。
9. 手續費欄位（RR-06）：只接受整數或 `.0`／`.00`。如果 Sandbox 證實 UPP 會帶小數手續費，改成「格式錯誤就忽略該欄位」，不要拒絕整個回呼。
10. 付款期限（A7 PR ①）：所有 PayUni UPP 結帳（買家商品結帳、方案訂閱、帳單付款、加購恢復）現在送 `TradeLExpireSec=600`（`src/lib/checkout-payment-window.ts`，庫存保留維持 30 分鐘；PayUni 不帶時預設可能就是 600）。合併後在 staging 確認：
    - UPP 頁是否顯示付款期限；期限內付款的 Notify／Return 內容是否與之前相同。
    - 超過 600 秒後在付款頁送出是否被 PayUni 拒絕，回什麼 `Status`／`TradeStatus`（是否送 `TradeStatus 4` 的 Notify，並照 §1 的 4 處理）。
    - **舊表單重送**：用超過 600 秒前產生的同一張表單（買家結帳以同一冪等鍵重送，回傳的是當初存下、`Timestamp` 是舊的表單）再送 UPP，看 PayUni 是否拒絕。若 PayUni 從打開付款頁才計時（舊表單仍可付款），A7 PR ② 要在 `src/app/api/payments/checkout/route.ts` 的重送路徑（約 :834-855）加「表單太舊就不回傳」的檢查；方案結帳的 `reuse`（`platform-plan-checkout.ts`）同樣要評估。
    - **方案結帳**：方案結帳超過 10 分鐘後在 `/billing/plans` 再按一次（繼續付款，回傳舊表單）的結果。
    - 若 PayUni 實際允許超過 600，回頭調整常數與 60～600 的檢查。
    - 合併前無法驗證（Sandbox 付款流程只接受已在 master 上的 SHA）；staging 驗證失敗就 revert。

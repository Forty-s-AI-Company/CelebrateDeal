# 複查：直播推送與後台首頁的審查修正（0ecc3763、ec4ca8bb）

- 複查日期：2026-12-16
- 範圍：`git show 0ecc3763`（主持人推送修正，21 檔）、`git show ec4ca8bb`（後台首頁修正，21 檔），分支 `ai/redesign-batch1`（HEAD 559c0753）。對照前一輪報告 `redesign-live-push.md`、`redesign-dashboard.md`。
- 方式：只讀。除了 diff，也讀了 `commitLiveDraft`（`src/app/actions.ts:334-450`）、`requireVendorFinance`／`requireVendorManagerContext`（`src/lib/auth.ts`）、`instructorScope`（`src/lib/live-private-chat.ts`）、單場分析頁與 `loadLiveOverviewCounts`、所有退款路徑對 `PaymentTransaction.status` 的寫入、`live-quota-admission` 的 lock_timeout、schema 中參照 `Live` 的外鍵。
- 有跑的測試（非 DB，不連資料庫）：`npx vitest run src/lib/dashboard-overview-read-model.test.ts src/app/(app)/dashboard/dashboard-kpis.test.tsx src/app/(app)/dashboard/page.test.tsx src/app/(app)/dashboard/dashboard-details-view.dom.test.tsx src/app/api/live-product-push/host/route.test.ts src/components/live-product-push-panel.dom.test.tsx scripts/prisma-invariant-inventory.test.ts`，7 個檔案、81 個測試全部通過。
- **沒有跑**：任何 `*.db.test.ts`（包含 `live-product-push.db.test.ts`、`dashboard-overview-read-model.db.test.ts`、`prisma-unmanaged-indexes.db.test.ts`）、`npm run typecheck`、`npm run lint`，也沒有跑完整的 test suite。這些都不能當成已通過。

## 結論

- **BLOCKER：無。MAJOR：無。**
- 前一輪的 findings 大多確實修好了。唯一的例外是首頁 m-3：程式碼改了，但實際數字沒有變，畫面上的說明卻變成錯的（見 MINOR-1）。原因是前一輪報告的前提就錯了，責任在審查端。
- 權限：`requireVendorFinance` 的行為完全不變。直播控制台頁的權限沒有放寬。
- 租戶綁定：新 SQL 的每一張表在最後的 DB 呼叫都綁了 vendorId。
- migration：符合 repo 對 CONCURRENTLY 的慣例。
- 新問題有 4 個 MINOR 和 3 個 NIT，主要是 `FOR UPDATE` 鎖得太強，以及儲存活動時在交易內解析 audit actor。

## 前一輪 findings 的逐項判定

### 直播推送（redesign-live-push.md）

| 項目 | 判定 | 依據 |
|---|---|---|
| MAJOR-1 指定場次 | 已修 | `liveProductPushUnavailableReason` 排除 `fixed_sessions`；push 的 `updateMany` where 加上 `sessionMode: { not: "fixed_sessions" }`；觀眾讀取與 `hostState` 都經過同一個函式，`PUSH_STATE_SELECT` 也帶了 `sessionMode` |
| MAJOR-2 UI 被 `browser_live` 擋住 | 已修（選 a） | 完整面板移到 `/lives/[id]/chat`，沒有模組 gate；route 註解和 domain-workflows 都寫明刻意不 gate。頁面權限沒有放寬，見下方「權限」 |
| MAJOR-3 觀眾端未接 | 已處理 | 不在這次的 commit 內，但同一分支的 `0afde23c` 已經讓 `live-playback.tsx` 呼叫 `useLiveProductPush`（這次沒有複查那個 commit） |
| MINOR-1 儲存後推送消失 | 已修 | 見下方「`replaceLiveProductBindings`」；有一個新問題，見 MINOR-2、MINOR-3 |
| MINOR-2 收回沒有 CAS | 已修 | 指令必須帶 `expectedLiveProductId`；先比對鎖住後讀到的值，不同就回 409，並在交易內附上最新 `hostState`（交易回滾，沒有寫入）；`updateMany` where 也帶 expected |
| MINOR-3 推送復活 | 部分修正 | 已依建議的最低方案加上 `pushedUnavailable` 提示並允許收回。另外有一條原本就存在、前一輪沒有點出的路徑：結束後重新排程，見 MINOR-4 |
| MINOR-4 可推送結帳會拒絕的商品 | 已修 | push、`pushable` 和觀眾讀取都加上 `fulfillmentTypeConfirmed`、`priceCents > 0`；契約改成 `.positive()`；庫存 0 時標示「已售完」 |
| MINOR-5 測試覆蓋 | 已補（未執行） | 補了課程模組、指定場次、儲存後重新指向／清除（含跨商家呼叫不生效）、CAS、兩個 push 併發、push 與 retract 併發。DB 測試這次沒跑 |
| NIT-1／2 | 已修 | 先 `SELECT … FOR UPDATE`，再 `findFirst`。在 READ COMMITTED 下 `before` 是真正的前值；結束與推送同時發生時，現在回的是正確的 409。代價見 MINOR-2 |
| NIT-3 | 已修 | 請求序號；POST 也會遞增序號，所以 POST 前送出的 GET 回來時會被丟棄 |
| NIT-4 | 已修 | 依 code point 截斷，長度以 UTF-16 計，與 zod `.max()` 一致 |
| NIT-6 | 已修 | 只改了 migration 和 invariant 的註解，SQL 沒變 |
| NIT-7 | 已修 | 登入後改用 `live-product-push-host-user:${userId}`（120／分，`clientIp: null`），scope 已加入 `FALLBACK_RATE_LIMIT_SCOPES`，`rateLimitScope` 取冒號前的前綴，兩邊一致。登入前的 IP 限流放寬到 600，見 NIT-1 |
| NIT-8 | 已修 | 契約 §5 已補上 |
| NIT-5 | 未處理 | 這次沒有列入修正範圍；屬於 NIT，可以接受 |

### 後台首頁（redesign-dashboard.md）

| 項目 | 判定 | 依據 |
|---|---|---|
| m-1 全量掃描 | 已修 | 改成從 `recent r` 驅動，用 `pt."vendorId" = $v AND pt."status" = 'paid' AND pt."metadata"->>'sourceLiveId' = r."id"` 的參數化 nested loop 走新的部分運算式索引，再透過 `(vendorId, primaryPaymentTransactionId)` 回接 CO；pool 從 20 降到 8 |
| m-2 trustLevel 轉 text | 已修 | 兩處都改成 `= 'ADMITTED_LIVE_SESSION'::"AnalyticsTrustLevel"` |
| m-3 成交口徑 | **程式碼改了，但效果是空的**，見 MINOR-1 | — |
| m-4 佣金磚給非財務角色 | 已修 | `showCommission = member.status === "active" && isVendorFinanceRole(role)`，和 `requireVendorFinance` 的條件（active＋同一份清單）一樣；非財務角色在 SQL 層完全不讀佣金表（`Prisma.empty`），React `cache` 的參數也一起帶上 |
| m-5 轉換率超過 100% | 已修 | 超過 100% 的場次放在後面，只依新舊排序，顯示「超過 100%（口徑不同）」 |
| N-1、N-3、N-4、N-5、N-6 | 已修 | N-5 改成 `${["utm", key]}::text[]` 參數，不再用 `Prisma.raw` |

## 指定檢查項的結果

**`requireVendorFinance` 的行為完全不變。** `isFinanceRole(role)` 原本是 `Boolean(role && FINANCE_ROLES.includes(role))`，現在是 `typeof role === "string" && VENDOR_FINANCE_ROLES.includes(role)`。清單相同（`owner, admin, accountant`）；`null`、`undefined`、空字串和非清單內的字串，在兩個版本裡結果都一樣。`auth.ts` 裡沒有其他地方引用被刪掉的 `FINANCE_ROLES`。`requireVendorFinance` 本身（`auth.ts:519-537`）沒有改。

**直播控制台頁的權限沒有放寬。** `/lives/[id]/chat` 仍然先過 `requireVendorManagerContext`（owner／admin、active、MFA、封測協議、停權），再經 `listPrivateInstructorConversations` → `instructorScope`，在交易內重新驗證 session、MFA、membership、owner／admin 與所選專案，最後以 `{ id, vendorId }` 讀 Live。新增的推送面板是 client component，資料全部經過 host API（active owner／admin，寫入需要封測協議），和原本的講師頁相同。這一頁比 API 多了「所選專案」的限制，只會更嚴，不會更鬆（見 NIT-3）。

**租戶綁定（新 SQL）。** `readDashboardLivePerformance`（`src/lib/dashboard-overview-read-model.ts:229-276`）：
- `recent` 綁 `l."vendorId"`。
- `regs` 綁 `rf."vendorId"`，`liveId ∈ recent`。
- `views` 綁 `ae."vendorId"`。
- `orders` 的 `pt."vendorId"`、`co."vendorId"` 各自綁 `${vendorId}`。

別的商家的 PT 即使 `sourceLiveId` 指到本商家的直播，也會被 `pt."vendorId"` 擋掉。headline 的佣金 CTE 兩邊都綁 vendorId。推送部分：`replaceLiveProductBindings` 的 `FOR UPDATE`、`findFirst`、`deleteMany` 和兩個 `updateMany` 都綁 `{ liveId, vendorId }`；`commandLiveProductPush` 的鎖綁 `{ id, vendorId }`；`hostState` 補讀 `pushedUnavailable` 時綁 `{ id, vendorId, liveId, product.vendorId }`。

**`FOR UPDATE` 都在交易內，不會死鎖。**
- push：`db.$transaction` 的第一句就是鎖 Live，之後只會再取得 AuditLog INSERT 需要的 FK `KEY SHARE`（Vendor、User），不會在持有 Live 鎖的同時等待其他交易持有的列。
- save：`commitLiveDraft` 在呼叫 `replaceLiveProductBindings` 之前，已經用 `tx.live.updateMany`／`tx.live.update` 取得 Live 列鎖。兩條路徑都是先鎖 Live，順序一致，形成不了循環。
- 問題在於鎖的強度，見 MINOR-2。

**`replaceLiveProductBindings` 在交易內重新指向是正確的。**
1. 先鎖 Live，讀出舊的推送 id。
2. 用 `{ id, vendorId, liveId }` 查出舊列的 `productId`。
3. `deleteMany`，再依序 `create`。
4. 依 `{ vendorId, liveId, productId }`（unique）找到新列，`updateMany where pushedLiveProductId = 舊值` 改成新 id，`productPushedAt` 不變。
5. 如果找不到（商品被移出，或舊 id 早就失效），兩欄一起清空並寫 audit，滿足 pair CHECK。

`LiveProduct` 預設 `isVisible = true`，新列不會意外被隱藏。呼叫端只有 `commitLiveDraft` 一處，傳入的是互動交易的 `tx`，型別上的 `$queryRaw`、`live`、`auditLog` 都有。

**migration 符合 repo 對 CONCURRENTLY 的慣例。**
- 檔案只有一句 `CREATE INDEX CONCURRENTLY IF NOT EXISTS …`：去掉註解後只有一個分號，註解裡的 DROP 說明不會被當成語句；沒有 `SET LOCAL`、DO block 或 set_config，寫法和 `20261214100100`、`20261119110100` 相同，不會變成隱含交易。
- 排在 `20261216100000` 之後。
- 登記齊全：`PRISMA_INVARIANTS.md`（新段落，`prisma-invariant-inventory.test.ts` 只檢查名稱出現，已通過）、`production-database-runbook.md` §5.2 第 3 步的 CONCURRENTLY 清單、`prisma-drift-allowlist.json` 的 `partialIndexes`、`prisma-drift-check.test.mjs`、`prisma-unmanaged-indexes.db.test.ts` 的 `pg_get_indexdef`、`schema.prisma` 的註解。
- 非唯一索引，`staging-rollback-compat.mjs` 不會標記；staging 的自助 resolve 會因為 `CONCURRENTLY` 而拒絕，runbook 已經寫明要由 owner 處理。
- `PRISMA_INVARIANTS.md:312` 的「99 forward migrations」計數早就過時了（目前有 200 個目錄），不是這次造成的。

**查詢語意是否與單場分析頁一致。** 筆數一致：兩邊都是 `pt.status = 'paid'` 加上 `co.status IN (paid, partially_refunded)`。但「部分退款算成交」這個說法在兩邊都不成立，見 MINOR-1。剩下的差異都有文件說明：
- 首頁另外排除 `isTestOrder`。
- 營收：首頁是 CO `total - refunded`，只算 TWD；分析頁是 PT `grossAmountCents`，並依 `endedAt` 分成直播中與直播後。
- 首頁的筆數現在包含非 TWD 訂單，這和分析頁一致，原本只算 TWD。

## Findings

### BLOCKER

沒有發現。

### MAJOR

沒有發現。

### MINOR

**MINOR-1：m-3 的「部分退款算成交、營收扣掉已退金額」實際上永遠不會發生，但首頁的說明已經這樣告訴商家**
- 位置：`src/lib/dashboard-overview-read-model.ts:256-266`（`pt."status" = 'paid'` 加 `co."status" IN ('paid','partially_refunded')`、`GREATEST(total - refunded)`）、`:198-203`、`:217-220` 的註解；`src/lib/metric-definitions.ts:117`、`:122`；`src/app/(app)/dashboard/dashboard-details-view.tsx:95`；`src/app/(app)/dashboard/dashboard-live-ranking.tsx:21-25`；`src/lib/dashboard-overview-read-model.db.test.ts:106-113`、`:299-316`。
- 事實：每一條退款路徑都會同時改掉 PT 的狀態：
  - `payuni-refund-execution.ts:225-229`（`refunded`／`partially_refunded`）
  - `payuni-refund-reconciliation.ts:203-206`（provider snapshot status）
  - `payment-webhooks.ts:1362`（`nextStatus`）
  - `src/app/actions.ts` 的手動退款（`:1910` 一帶，`partially_refunded`）

  所以只要訂單是 `partially_refunded`，它的 primary PT 就不會是 `paid`，`pt.status = 'paid'` 會把它排除。單場分析頁（`lives/[id]/analytics/page.tsx:90-97`）和 `loadLiveOverviewCounts` 也一樣要求 PT 是 `paid`，所以兩頁的筆數「對得上」，但都是「不含部分退款」。前一輪 m-3 以為分析頁把部分退款算成已成交，這個前提是錯的；`metric-definitions.ts:142` 的 `livePaidOrders` 說明「部分退款的訂單仍算已付款」也是既有的錯誤說法，這次的修正把它抄進了首頁。
- 失敗情境：一場直播有一筆部分退款的訂單。首頁的長條圖、排行和單場分析頁都不算它，但圖表和 MetricHelp 寫的是「已付款與部分退款都算……上方數字磚不含部分退款，所以兩邊可能不同」。商家拿兩邊對帳，會以為系統算錯。`GREATEST(total - refunded)` 的 `refunded` 在符合條件的列上永遠是 0，等於死碼。
- 測試為什麼還是過：DB 測試的 `order()` helper 不論訂單狀態，PT 一律建成 `status: "paid"`；`partially_refunded`、`refunded` 訂單配上 `paid` 的 PT 在正式環境不會出現，所以「paidOrders: 2、revenue 100,000」驗證的是一個不存在的狀態。
- 建議修法（擇一，建議 a）：
  - (a) 保留目前的查詢結果，把說明改回事實：「全額與部分退款都不算，與單場分析頁相同」；拿掉 `refundedAmountCents` 的扣減（或保留但註明是防禦性寫法）；順便修正 `livePaidOrders` 的 caveat。fixture 的 PT 狀態要跟訂單一致（部分退款 → `partially_refunded`、`refundedAmountCents`），測試改成驗證「兩頁都不算部分退款」。
  - (b) 如果產品要把部分退款算成交，兩頁都要改成 `pt.status IN ('paid','partially_refunded')`。這時新索引的部分條件 `WHERE status = 'paid'` 就不夠了，需要再加一個 forward-only migration 換掉索引，並另外跑一次審查。

**MINOR-2：新增的兩個 `SELECT … FOR UPDATE` 會擋住所有參照這場 Live 的 INSERT；儲存活動時會一直擋到整個儲存交易結束**
- 位置：`src/lib/live-product-bindings.ts:22-24`、`src/lib/live-product-push.ts:293`。
- 機制：`FOR UPDATE` 和外鍵檢查用的 `FOR KEY SHARE` 互斥；一般的 `UPDATE`（不改鍵欄位）只取 `FOR NO KEY UPDATE`，不會擋 FK。`LiveViewerSession`、`LiveChatMessage`、`AnalyticsEvent`、`FormSubmission`、`LiveWatchProgress`、`LiveQuestion` 等表都有參照 `Live` 的外鍵，新增時要取得這一列的 `KEY SHARE`。
  - `commitLiveDraft` 原本只持有 `NO KEY UPDATE`，觀眾照樣可以寫入。現在 `replaceLiveProductBindings` 把鎖升級成 `FOR UPDATE`，之後還要跑通知規則與提醒對帳，鎖會一直持有到 commit。
- 失敗情境：直播中主持人回到編輯頁儲存（MINOR-1 修正正是為了這個情境）。儲存交易持鎖期間：
  - 新觀眾的入場 `takeSeat`，在 `lock_timeout = 2s`（`live-quota-admission.ts:39`、`:695`）下拿著 advisory lock 去 `liveViewerSession.create`，必須等待 Live 列。如果儲存超過 2 秒，`create` 會丟出 55P03。這個錯誤不在 `seatBusy` 的 catch 範圍內（catch 只包住 advisory lock 那一句），觀眾會拿到 500。等待期間 advisory lock 也不會釋放，同一場的其他觀眾會一起排隊。
  - 聊天、分析事件與報名的寫入也會一起等待。
  - push 的交易很短，影響小；儲存交易比較長，是主要風險。
- 建議修法：兩處都改成 `FOR NO KEY UPDATE`。它和 `FOR NO KEY UPDATE`、`UPDATE` 都互斥，push 與 push、push 與 save 之間仍然會排隊（CAS、audit `before` 的保證不變），但不會擋 FK 的 `KEY SHARE`。既有的 `live-danmaku.ts:14`、`interaction-card.ts:13`、`scripted-roles.ts:32` 也是 `FOR UPDATE`，但那些交易很短，可以之後另外統一。補一個 DB 測試：A 持有 save 的鎖時，B 新增一筆 `LiveChatMessage` 不會被擋住。

**MINOR-3：在儲存交易內呼叫 `liveManagerAuditActor()`，會用全域連線重新跑一次完整的 auth**
- 位置：`src/lib/live-product-bindings.ts:69`、`src/app/actions.ts:422`、`src/lib/evergreen-audit.ts:28-31`。
- 機制：`getCurrentAuth` 沒有 request 層級的快取（`auth.ts:319`）。`requireVendorManagerContext` 會用 `getDb()`（不是 `tx`）再查一次 session、membership 和封測協議。這發生在 `$transaction` 已經占住一條連線、而且持有 Live 鎖的時候，所以需要第二條 pool 連線。
- 失敗情境：
  - 如果部署環境的 `connection_limit` 很小（例如 serverless 的 1），內層查詢要等到 pool timeout 後拿到 P2024，整次儲存失敗。這只發生在「推送中的商品被移出本場」這條路徑，但正好是直播中修改商品的時候。
  - 如果 session 在交易進行中失效，`redirect()` 會在交易內丟出 NEXT_REDIRECT，讓整次儲存回滾。
  - 既有的 `evergreenAuditActor` 是在交易外先解析好、再把值傳進去（`actions.ts:1136`），新的寫法和這個慣例不同。
- 建議修法：在 action 進入交易之前解析 actor（action 開頭本來就呼叫了 `requireVendorManager`），把 `{ actorId, actorLabel }` 的值傳給 `commitLiveDraft`，再傳給 `replaceLiveProductBindings`；`options.auditActor` 改成接值，不接 callback。

**MINOR-4：活動「結束後重新排程」時不會清除推送，下一輪場次一開始就會出現上一輪的商品卡**
- 位置：`src/app/actions.ts:386-390`（`startsNewSession` 只重設 `startedAt`／`endedAt`）；`src/lib/live-product-push.ts` 的 `liveProductPushUnavailableReason` 只是在 `ended` 時把推送藏起來，沒有清除欄位。在 `src/` 裡，除了 push、retract 和 `replaceLiveProductBindings` 之外，沒有任何地方會清 `pushedLiveProductId`。
- 失敗情境：週播直播上週推送了「本場限定」的商品後結束。這週把狀態從 `ended` 改回 `scheduled`，觀眾一進場就會看到上週那張卡（`pushedAt` 還是上週的時間）。主持人面板會顯示「推送中」，所以主持人有機會發現並收回，但觀眾在那之前已經看到了。從 `fixed_sessions` 切回單一場次、常青關閉也有一樣的情況。這是原本的推送功能就有的行為，不是這次修正造成的；前一輪 MINOR-3 只點出了商品上下架那條路徑。
- 建議修法：在 `commitLiveDraft` 的同一個交易裡，`startsNewSession` 時（建議轉成 `ended` 時也一起）以 `{ id, vendorId }` 清空兩欄，並寫 `live_product_push_retracted`（`reason: "live_session_restarted"`）。actor 依 MINOR-3 在交易外先解析好。補一個 DB 測試。

### NIT

- **NIT-1** `src/app/api/live-product-push/host/route.ts:27`：登入前的 IP 限流從 120 放寬到 600／分。不帶 cookie 的請求不會查 DB，但帶假 cookie 的每一次都會查一次 `userSession`，未登入時能放大的查詢量變成 5 倍。可以考慮 240～300，或者和 `live-chat/moderation` 一樣，登入前完全不設 IP 限流的特例。
- **NIT-2** 首頁各場的「下單」筆數現在包含非 TWD 訂單，營收仍然只算 TWD，和分析頁一致。`DashboardLivePerformance.paidOrders` 的註解沒有提到幣別，可以補一句「筆數不分幣別」。
- **NIT-3** `src/app/(app)/lives/[id]/chat/page.tsx:20-23`：直播控制台頁依賴 `listPrivateInstructorConversations`。所選專案不是這場 Live 所屬的專案時，`instructorScope` 會讓整頁 404，推送面板也跟著看不到；host API 沒有專案限制，講師頁也沒有。這不是權限放寬，只是比 API 更嚴。可以在 404 頁或直播列表上提示「請先切換到這場直播所屬的專案」。

## 各層級摘要

| 層級 | 數量 |
|---|---|
| BLOCKER | 0 |
| MAJOR | 0 |
| MINOR | 4（MINOR-1 首頁口徑說明與 fixture 不實；MINOR-2 `FOR UPDATE` 擋 FK 寫入；MINOR-3 交易內解析 audit actor；MINOR-4 重新排程不清推送） |
| NIT | 3 |

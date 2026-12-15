# 獨立審查：後台首頁改版（commit 1bdf33d0，分支 ai/redesign-dashboard）

- 審查範圍：`git diff 1bdf33d0^1 1bdf33d0`（27 個檔案；`^1` = c2bfec8a 是乾淨的 base）。目前 `ai/redesign-batch1` 上這幾個檔案與 1bdf33d0 相同，下文行號以現在的檔案為準。
- 重點檔案：`src/lib/dashboard-overview-read-model.ts`、`src/app/(app)/dashboard/dashboard-kpis.tsx`、`dashboard-details.tsx`、`dashboard-details-view.tsx`、`dashboard-live-ranking.tsx`、`page.tsx`。
- 驗證：只跑了非 DB 的單元測試：`dashboard-overview-read-model.test.ts`、`dashboard-kpis.test.tsx`、`dashboard-details.test.ts`、`dashboard-details-view.dom.test.tsx`、`page.test.tsx`、`dashboard-onboarding.test.tsx`、`stat-tile.test.tsx`，7 個檔案、58 個測試全部通過。依指示**沒有**跑 `dashboard-overview-read-model.db.test.ts` 或其他 DB 測試，也沒連資料庫；typecheck 和 lint 也沒跑。

## 結論

- **BLOCKER：無。**
- **MAJOR：無。**
- 租戶邊界：四個 raw SQL 查詢的每張表，在最後的 DB 呼叫都綁定了 `${vendorId}`。join 兩邊也都有綁：報名經 `RegistrationForm.vendorId`；佣金的分錄和佣金兩邊各自 `= vendorId`，而且 join 用 `(vendorId, id)`；訂單 `co.vendorId`＋付款交易 `pt.vendorId`；`AffiliateClick` 的 LEFT JOIN 帶 `ac.vendorId`；`AnalyticsEvent.vendorId`＋`liveId IN recent`。即使另一個商家的 `FormSubmission.liveId`、`AnalyticsEvent.liveId` 或 `metadata.sourceLiveId` 指到本商家的直播，也進不了結果。
- SQL injection：值都走 `Prisma.sql` 參數。唯一的 `Prisma.raw` 是 `'{utm,${key}}'`，`key` 是程式內固定的 `"source" | "campaign"` union，不吃外部輸入，所以沒有注入風險（見 N-5）。
- 營收／下單口徑：與 `readDashboardOrderSummary` 相同（`status='paid'`、`currency='TWD'`、依 `createdAt` 分期間、加總 `totalAmountCents`）。另外多排除了 `isTestOrder`，連「訂單建立」也排除，`metric-definitions` 已同步。目前程式沒有任何地方會把 `isTestOrder` 寫成 true，所以實際數字不受影響。
- 佣金口徑：取 `AffiliateCommissionLedgerEntry` 淨額，含 accrual、refund、reversal、dispute。這與 `getAffiliatePortalStatement` 和 `calculateSettlement`「只看分錄」的原則一致，同一筆佣金不會被算兩次（每筆分錄只 join 到一筆佣金，`regs/orders/commission` 都是無 GROUP BY 的單列聚合，cross join 不會放大）。排除 `void` 也不會造成誤差：作廢的路徑（全額退款、`voidAffiliateCommissionAction`）都會先補負分錄，把淨額歸零。
- 「較前 7 天」：本期 `[now-7d, now]`，前期 `[now-14d, now-7d)`，邊界不重疊也不遺漏。觀看在兩期各自計算不重複訪客。前期是 0 時改顯示增加的數量，不顯示百分比。
- 空資料：完全沒有直播、14 天內也沒有任何數字時（`brandNew`），數字磚顯示「—」加說明，「其他指標」整塊不顯示。有直播但沒資料時顯示 0，這是真實的 0，不是假數字。
- 角色：support 在頁面會被 redirect，在 `/api/dashboard/details` 會收到 403，這兩處都沒改。owner、admin、accountant 原本就看得到首頁營收和 `/affiliates/commissions`（`requireVendorFinance`），所以對正式角色沒有新增洩漏。例外是非標準角色，見 m-4。

## MINOR

### m-1 各場圖表與排行每次開首頁都會掃商家全部的已付款訂單，事件也是全期掃描
- 位置：`src/lib/dashboard-overview-read-model.ts:237-251`（orders CTE）、`:229-236`（views CTE）
- 失敗情境：`orders` 只用 `co.vendorId / status='paid' / isTestOrder=false` 篩選，沒有時間上限，然後逐筆 join `PaymentTransaction`，再解析 `metadata->>'sourceLiveId'`。這個 JSON 路徑沒有索引，所以成本隨商家歷史已付款訂單線性成長，每次載入首頁都會跑一次（client fetch，沒有快取）。`views` 對 20 場直播走 `(liveId, createdAt)` 索引，把所有事件類型的全期資料讀出來再篩 `page_view`，大型場次會很重。staging 壓測 p95 原本就沒過，這會讓首頁明細變慢。單場報表也是同一種寫法，但一次只查一場；首頁一次查 20 場，而且是最常開的頁面。
- 建議：
  1. 新增 forward-only migration：`PaymentTransaction ("vendorId", ("metadata"->>'sourceLiveId')) WHERE status = 'paid'` 的部分運算式索引，改成從 PT 端驅動查詢（`pt.vendorId = $v AND pt.metadata->>'sourceLiveId' IN recent`），再用 `(vendorId, primaryPaymentTransactionId)` 唯一索引回 join CO。依 AGENTS.md 要同步登記到 `PRISMA_INVARIANTS.md`，並在 `prisma-unmanaged-indexes` 測試補上。
  2. 或者把候選場次從 20 降到圖表需要的 8 場，並對結果做短時間快取。
  3. 合併前用 staging 等級的資料跑 `EXPLAIN (ANALYZE, BUFFERS)` 確認。

### m-2 `"trustLevel"::text = '...'` 讓索引的第二欄失效，而新查詢把期間拉長到 14 天，又多了一條分場查詢
- 位置：`src/lib/dashboard-overview-read-model.ts:168`、`:234`
- 失敗情境：`AnalyticsEvent` 的索引是 `(vendorId, trustLevel, eventType, createdAt)`。先把 enum 欄位轉成 text 再比較，trustLevel 就不能當索引條件，`eventType` 和 `createdAt` 的範圍也用不上，只能掃這個商家全期的事件再過濾。這種寫法沿用自既有的 `readDashboardAnalyticsCounts`，不是這次才出現，但這次期間加倍，還多了一條分場查詢。
- 建議：改成 `"trustLevel" = 'ADMITTED_LIVE_SESSION'::"AnalyticsTrustLevel"`，也可以直接比字面值，讓 Postgres 推斷成 enum。

### m-3 首頁「下單」與單場報表「已付款訂單」口徑不同，佣金與營收也不是同一批訂單
- 位置：`src/lib/dashboard-overview-read-model.ts:98-101, 245, 248`；`dashboard-details-view.tsx:95`；對照 `src/lib/live-overview.ts:115`、`src/app/(app)/lives/[id]/analytics/page.tsx:46`（`fulfilled = paid + partially_refunded`）
- 失敗情境：
  1. 一場直播有一筆部分退款的訂單：首頁長條圖的「下單」是 0（只算 `paid`），點進單場分析頁卻顯示已付款訂單 1。read model 的註解寫「直播與訂單的對應沿用單場報表」，但對應方式相同、狀態條件不同，商家會覺得兩頁對不上。
  2. 訂單 NT$10,000、佣金 NT$1,000，部分退款 NT$1,000 之後：營收磚整筆剔除（0），佣金磚仍算淨額 NT$900。佣金看起來比營收高，或佣金對營收的比例失真。另外營收依訂單 `createdAt` 分期，佣金依 `attributedAt`（付款時間）分期，同一筆訂單可能落在不同期間。
- 建議：至少在圖表說明和 `MetricHelp(commission/paidAmount)` 寫清楚：「下單／營收不含部分退款訂單；佣金含部分退款訂單沖回後的剩餘佣金」，並註明單場報表把部分退款算成已成交。長期應統一一個「成交」口徑（例如 `paid + partially_refunded`，金額用 `total - refunded`），讓首頁、單場報表和佣金一致；這需要產品決定。

### m-4 非標準角色（例如 e2e 用的 `member`）在首頁看得到佣金總額，但佣金頁不讓他們看
- 位置：`src/app/(app)/dashboard/dashboard-kpis.tsx:162`；對照 `src/app/(app)/affiliates/commissions/page.tsx:32`（`requireVendorFinance`，只允許 owner、admin、accountant）
- 失敗情境：`tests/e2e/member-affiliate-commissions-direct-url.spec.ts` 用 `role: "member"` 驗證這類角色打不開佣金頁，會被導回首頁。改版後，同一個角色在首頁就能看到全商家近 7 天的佣金淨額和增減。`vendor-roles.ts` 也說正式環境的角色還沒盤點，未知角色都會進後台。營收原本就對所有非 support 角色顯示，不算新增；佣金是這次新增的。
- 建議：只有財務角色（`owner/admin/accountant`，與 `FINANCE_ROLES` 同一來源）才顯示佣金磚，其他角色顯示四格或改成「—」。可以把 memberRole 傳進 `DashboardKpis`，沒有權限時也不必在 SQL 算佣金。補一個角色測試。

### m-5 「報名轉換率」排行可能超過 100%，而且分子和分母不是同一群人
- 位置：`src/app/(app)/dashboard/dashboard-live-ranking.tsx:34-37`
- 失敗情境：分子是 `sourceLiveId` 歸屬的已付款訂單，來源可能是直播頁的 `saleQuote.liveId`，不一定有報名，同一人也可能買多筆；分母是報名數。3 人報名、5 筆訂單的場次會以「166.7%」排第一。舊版 KPI 對這種跨族群比例有「超過 100%（口徑不同）」的保護，新排行沒有。
- 建議：超過 100% 時沿用舊版的顯示保護；或者分子改成「有報名且已付款」的人數，例如用 `metadata.formSubmissionId` 去重。

## NIT

- **N-1**：`dashboard-overview-read-model.ts:115` 排除 `void` 本身沒錯（作廢的淨額本來就是 0），但 `calculateSettlement` 是把 void 的分錄一起算進去的。直接拿掉這個條件，口徑就與帳本完全一致，也不怕將來出現「void 但淨額不是 0」的情況。DB 測試裡「void 但有 +4,000 分錄、沒有沖回」的 fixture（`dashboard-overview-read-model.db.test.ts:216`）實際上不會發生，建議改成「accrual + reversal 再作廢」的真實情境。
- **N-2**：佣金 CTE（`:106-117`）沒有 `(vendorId, attributedAt)` 索引，會掃這個商家全部的分錄或佣金。量少時不成問題；之後可以加上 `c."monthKey" >= <前一期月份>` 的粗篩，用上既有的 `(vendorId, monthKey)` 索引。
- **N-3**：`dashboard-kpis.tsx:132`：`periodChange` 遇到前期是負數（例如佣金淨額因為 dispute 暫時為負）時，百分比的正負號會反過來。分母建議用 `Math.abs(previous)`。
- **N-4**：`readDashboardLivePerformance` 的 `recent` 包含 `status='scheduled'`、而且排定時間已過的場次（從來沒開播），但標題寫「已開播」。名稱或條件擇一調整。
- **N-5**：`:291-294` 的 `Prisma.raw` 目前安全，但可以改成參數形式：`fs."attribution" #> ${'{utm,source}'}::text[]`，免得之後有人把 `key` 改成外部輸入。
- **N-6**：`readDashboardOrderSummary`、`readDashboardKpiCounts`、`readDashboardRegistrationCounts`、`readDashboardAnalyticsCounts`、`readDashboardLiveSubmissionCounts` 現在只剩測試在用。新 read model 的註解寫「與 readDashboardOrderSummary 同一口徑」，但那支函式沒有排除測試訂單。建議刪掉這些舊函式或標成 deprecated，註解改成「另外排除 isTestOrder」。
- **N-7（a11y）**：`dashboard-onboarding.tsx:73` 在手機上用 `order-last` 把上線導引移到數字磚下方，但 DOM 順序沒變，鍵盤和讀屏的焦點順序與畫面順序不一致（WCAG 1.3.2／2.4.3）。影響不大，可以改成在手機和桌機各渲染一份，用 `md:hidden`／`hidden md:block` 切換。
- **N-8**：沒有推廣計畫的商家，佣金磚會一直顯示 NT$0 加「±0」。這是真實的 0，但可以考慮在沒有任何 `Affiliate` 時顯示「尚未設定推廣夥伴」。
- **N-9**：營收沿用 `totalAmountCents`（與舊口徑相同）。`paidAmountCents` 可能比 `total` 少（`deriveRefundOrderStatus` 的測試就有 paid 800 / total 1000 的情況），將來若要表示「實收」，需要再確認用哪個欄位。這不是這次造成的。

## 各層級摘要

| 層級 | 數量 |
|---|---|
| BLOCKER | 0 |
| MAJOR | 0 |
| MINOR | 5（m-1～m-5） |
| NIT | 9 |

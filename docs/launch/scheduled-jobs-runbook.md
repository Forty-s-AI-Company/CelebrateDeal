# 背景工作排程 Runbook（F-042／B09-01、B03-06）

最後更新：2026-10-19（工作線 B2）

## 1. 為什麼需要這份文件

`/api/jobs/*` 與 `/api/cron/*` 的背景工作（交易信、開播提醒、學員通知、LINE、付款 webhook 重試、庫存釋放、月結、電子發票、直播媒體清理）在 repo 內原本沒有任何排程會呼叫它們。本 runbook 定義兩條排程路徑、驗證方式、暫停方式與兩把密鑰的分工。

## 2. 端點盤點

| 端點 | 排程 | 頻率 | 呼叫方式 | 說明 |
|---|---|---|---|---|
| `/api/jobs/email-deliveries` | 是 | 每 5 分鐘 | POST＋`JOB_SECRET`／GET＋`CRON_SECRET` | 交易信、開播提醒、直播後追蹤、學員通知、LINE 物化與派送、報名重試草稿清理 |
| `/api/cron/line-notifications` | 是 | 每 5 分鐘 | POST＋`JOB_SECRET`（新增）／GET＋`CRON_SECRET` | 與上一列重疊，但能在 email 流程中途失敗時獨立推進 LINE outbox；有 claim lease，不會重送 |
| `/api/jobs/webhook-retry` | 是 | 每 5 分鐘 | POST＋`JOB_SECRET`／GET＋`CRON_SECRET`（新增） | 先釋放過期庫存保留，再重試失敗的付款 webhook（金流路徑），接著讓「下個月才換」的較便宜方案到期生效（A22-03），最後補跑 `after()` 沒跑完的 `payment_paid` 自動化（Q-10，每輪最多 20 筆；見 `docs/domain-workflows.md`「付款完成」） |
| `/api/jobs/payment-reconcile` | 是 | 每 5 分鐘 | POST＋`JOB_SECRET`／GET＋`CRON_SECRET` | A-2 05：PayUni 付款通知遺失時主動查詢並補單。掃建立 15 分鐘到 3 天、仍 `pending`／`expired` 的 PayUni 交易，每輪最多 20 筆、商家輪流、40 秒後不再開始新的查詢；查到已付款或失敗就走與回呼相同的入帳路徑；商家的方案與帳單付款查到逾期，或最後一次仍查無時，會關閉那筆付款讓商家能重新付款（A21-02，AuditLog `platform_payment_closed_unpaid`；買家訂單不變）。需要人工時看 Sentry `payment-reconcile-manual-review` 與平台後台 webhook 頁的 `needs_manual_reconciliation`（見 `docs/domain-workflows.md`「付款通知遺失時的主動查詢」）。**部署環境要設 `PAYMENT_RECONCILE_ENABLED=true` 才會執行**（Vercel staging 專案的 Preview 環境變數；排程端不用設）；沒設時回 200 `skipped: "disabled"`，什麼都不查。Production 預設關閉，設這個值需 owner 同意 |
| `/api/jobs/stream-ready-sync` | 是 | 每 5 分鐘 | POST＋`JOB_SECRET`／GET＋`CRON_SECRET` | A4-04：Cloudflare Stream 影片就緒的備援（webhook 為主；一個 Cloudflare 帳號只能設一個 webhook 網址）。掃上傳（`Video.updatedAt`）後 5 分鐘到 24 小時、`sourceType = cloudflare_stream`、仍 `processing` 且未就緒、有 `cloudflareStreamUid` 的影片，以唯讀 `GET /stream/{uid}` 查詢；依上次查詢時間由舊到新、商家輪流，每輪最多 10 次查詢、30 秒後不再開始新的查詢、單次 8 秒；每支影片依上傳時間退避（1 小時內每輪、6 小時內約 30 分鐘、之後約 2 小時，計數在 `AccountRateLimitBucket`）。只有 Cloudflare 回 `readyToStream: true` 才寫回，走與 webhook 相同的程式（`src/lib/cloudflare-stream-video-sync.ts`），並要求影片的現行資產仍是這個上傳；未就緒、錯誤、逾時都不寫。404（上傳未完成或已過期）記 `notFound`、6 小時內不再查、不送 Sentry；其他查詢錯誤每輪彙總送一次 Sentry warning（`stream_ready_sync_job`／`provider_query`，`status` 只有類別與次數）。沒設定 Cloudflare Stream 時回 200 `skipped: "provider_unavailable"`。部署前就卡住超過 24 小時的影片：用 `POST /api/admin/ops/cloudflare/stream-ready-sync`（`JOB_SECRET`，`{"maxAgeHours":720}`）手動補跑，步驟見 `docs/operations/stream-signed-urls-plan.md` §9.1 |
| `/api/cron/live-media` | 需開啟 | 每 5 分鐘 | POST＋`JOB_SECRET`（新增）／GET＋`CRON_SECRET` | 只在 `vars.SCHEDULED_JOBS_ENABLE_LIVE_MEDIA=true` 時排程。瀏覽器直播封測隱藏（D-09），未設定 `CELEBRATEDEAL_MEDIA_ORIGIN` 時固定回 503，預設排程會讓每次執行都標紅 |
| `/api/jobs/billing-cycle` | **需開啟** | 每日 01:22（台灣） | POST＋`JOB_SECRET`／GET＋`CRON_SECRET`（新增） | 只在 `vars.SCHEDULED_JOBS_ENABLE_BILLING_CYCLE=true` 時排程，`all` 也一樣；單選 `billing-cycle` 的手動 dispatch 才會直接執行。這個 job 會重算未鎖定月份的 draft 結算，並替每個有方案涵蓋上個月、已開放 `billing` 模組且有費用要收的商家開立一次 `issued` 月費帳單，開出去之後不再改金額（A21-01；重算不同的家數在 `openInvoiceDifferences`，帳單已作廢但該月又有應收、沒有人被收費的家數在 `voidInvoiceDifferences`，沒有權限或 0 元而不開帳單的家數在 `settledWithoutInvoice`，處理方式見 `docs/domain-workflows.md`〈帳單金額的規則〉）；沒有方案但上個月有收款、退款、結轉或草稿的商家只產生月結、不開帳單，家數在結果的 `settledWithoutPlan`；已付款帳單金額不同時帳單不動、月結照樣更新，家數在 `terminalInvoiceConflicts`（兩者都包含在 `processed` 內，A20-11）；帳單在帳單日開立，繳費期限（`dueAt`）是開立日加 7 天（`INVOICE_PAYMENT_TERM_DAYS`），排程只把超過繳費期限仍為 `issued` 且金額大於 0 的帳單標成 `overdue`（2026-12-23 修正「開立當下就逾期」；舊版留下、繳費期限還沒過的 `overdue` 帳單，重新產生時會回到 `issued`）。帳單延後開立時（排程停擺後補跑、月結被擋、管理員手動補產生），繳費期限改從帳單實際建立那天起算 7 天，不會一建立就逾期；`overdue` 目前只影響顯示。封測期間 billing 隱藏（D-02、D-16），所以預設關閉。不會扣款（`automaticCharges: 0`） |
| `/api/jobs/electronic-invoices` | 是 | 每日 01:22（台灣） | POST＋`JOB_SECRET`／GET＋`CRON_SECRET`（新增） | fiscal adapter 未接時回 202，視為成功 |
| `/api/jobs/video-deletion-retry` | 是 | 每日 01:22（台灣） | POST＋`JOB_SECRET`／GET＋`CRON_SECRET` | A9-06：重試卡在「刪除中」的影片永久刪除。資格：進入刪除超過 1 小時（或重試紀錄的 `nextAttemptAt` 已到）；每輪最多 20 支；失敗後退避 1h、2h、4h…（上限 24h）；第 6 次失敗標記「自動重試已用盡」（影片列表顯示、稽核 `video_delete_retry_exhausted`、營運告警），回應 `exhausted` 大於 0 時 runner 會標示需要人工查看。不會刪除沒被商家確認過的影片 |
| `/api/jobs/platform-referral-tiers` | 是 | 每日 01:22（台灣） | POST＋`JOB_SECRET`／GET＋`CRON_SECRET` | A21-10：替「有被推薦商家付過款」或「有生效中個別約定」、當月還沒有紀錄的平台推薦人，存下當月等級（`PlatformReferralMonthlyTier`）。月份以 UTC 計算，所以每月 1 日的第一次執行是台灣時間 2 日 01:22；同一個月只算一次，每天重跑沒有作用，漏跑隔天會補。每輪最多 200 位，回應 `created` 是這次存的人數、`remaining` 是還沒處理的人數。付款或結帳先發生時，會在當下用同一套規則算好並存起來，所以排程沒跑到不會少算或多算佣金 |
| `/api/cron/data-retention` | **需開啟** | 每日 01:22（台灣） | POST＋`JOB_SECRET`／GET＋`CRON_SECRET` | F-070 保存期限清理：WebhookEvent 原始 payload、AnalyticsEvent、AuditLog IP，以及（A8-06）建立與到期都超過 24 小時的 Email 一次性驗證碼列。只在 `vars.SCHEDULED_JOBS_ENABLE_DATA_RETENTION=true` 時排程，`all` 也一樣；部署環境另須設定 `DATA_RETENTION_ENABLED=true`，否則 endpoint 只回 `skipped`、不寫資料。保存天數由 `DATA_RETENTION_*_DAYS` 決定（預設 180／365／365，待 owner 依律師建議訂定），設定不合法時回 503 不清理。回應 `remaining=true` 代表當次達批次上限，隔天會接續 |
| `/api/jobs/tracking-deliveries` | 否 | — | POST＋`JOB_SECRET` | 需要 body 帶 `vendorId`，且預設 `tracking_executor_disabled`。要排程得先做「列出待派送商家」的批次入口（後續工作） |
| `/api/jobs/payuni-live-probe` | 否 | — | 專屬密鑰 | 一次性正式環境探針，刻意不排程 |
| `/api/cron/line-notifications/runtime-binding` | 否 | — | GET＋`CRON_SECRET` | staging 驗證探針，不是工作 |

每個可排程端點的 GET 與 POST 共用同一個 handler，只差驗證哪一把密鑰。GET 不接受 `JOB_SECRET`，POST 不接受 `CRON_SECRET`（`scripts/scheduled-jobs-runner.test.mjs` 與各 `route.test.ts` 有斷言）。

> 2026-11-13 依程式現況更新：常青場（evergreen）的場次**不經由**本文件的任何排程。場次在觀眾進入時由 `src/app/api/live-evergreen-session/route.ts` 依伺服器時間即時計算並寫入簽章 cookie（`src/lib/evergreen-viewer-session.ts`）。本節的背景工作與常青場的關係：生效中的常青場不會被排固定時間提醒，live 通知物化會略過它們（`src/lib/live-notification-delivery.ts`）；課後通知（`post_live_followup`）：商家設定共用開場時間時，看過直播（有 `LiveRegistrationAttendance` 入場紀錄）的已驗證報名者在共用場次結束後依規則時間收到（以目前的共用開場時間計算），沒看過的在 job 回應回報 `not_watched`；其他常青模式改為逐觀眾寄送：在同一個瀏覽器完成 Email 驗證並進入觀看頁的報名者，伺服器把他的場次記在 `EvergreenSessionAssignment`（`src/lib/evergreen-session-assignment.ts`），`email-deliveries` 排程在「該場次開始＋影片長度＋規則分鐘數」之後寄出，每輪依場次先後最多處理 `recipientLimit` 位尚未有這封信的報名者，逾期超過 72 小時的不補寄；驗證與觀看不在同一個瀏覽器、或同一瀏覽器後來又報名其他場（報名 cookie 只保留最後一筆）的報名者不會被記錄，常青期間不會收到；rejoin 會把尚未寄出的課後信延到新場次之後。常青場結束或改回草稿後，會依原開播時間補寄給還沒收過、且有入場紀錄的已驗證報名者（`src/lib/email-delivery.ts`）。因此 production 排程（D-06）尚未決定，不會讓常青場的觀看與場次分配失效，只影響報名信、LINE、提醒與課後通知。

## 3. 主要路徑：GitHub Actions 排程（staging）

- Workflow：`.github/workflows/scheduled-jobs.yml`
- 觸發：`schedule`（`*/5 * * * *` 與 `22 17 * * *`；每日分鐘刻意避開 5 的倍數）＋`workflow_dispatch`（可選單一 job 或 `all`）
- 只在受保護的 `master` 執行；GitHub 的 `schedule` 一律跑預設分支，**PR 合併到 master 之後才會開始排程**
- Environment：`Preview – celebrate-deal-staging`，只讀取 `secrets.JOB_SECRET`
- 目標固定為 `https://celebrate-deal-staging.carry-digital-nomad.in.net`，不接受任何主機輸入
- 每個 job 一個 step、`continue-on-error: true`；最後一步只要有任何 job 不是 2xx 就讓 run 失敗（標紅）
- `concurrency` 依觸發來源分組（`*/5`、每日、手動各一組）：同一組上一輪還沒跑完時下一輪排隊。分組是為了避免每日 run 在排隊時被下一輪 `*/5` 取代而被取消（被取消的 run 不會標紅）。不同組可能同時執行，各 job 都有 claim lease，不會重複處理同一筆

### 已知限制

- GitHub 排程是盡力而為：尖峰時段常延遲 5～15 分鐘，偶爾會整輪略過。交易信與 webhook 重試因此可能延遲十幾分鐘。
- 公開 repo 若 60 天沒有任何 commit，GitHub 會自動停用排程 workflow（Actions 頁面會出現提示，需要手動重新啟用）。
- 每次執行都會在 `Preview – celebrate-deal-staging` environment 留下一筆 deployment 紀錄（每天約 290 筆）。這個 environment 也是 Vercel 預覽部署使用的，還存著 DB URL、Vercel token 等 secret。最小權限的做法是 owner 在 GitHub 新增只存 `JOB_SECRET`、只允許 `master` 的專屬 environment（例如 `staging-scheduler`），再把 workflow 的 `environment` 改過去（PR #447 審查 n4，待 owner 設定）。
- 若該 environment 設了「required reviewers」，每次排程都會卡在等待核准。合併前請確認該 environment 沒有 reviewer 規則，只有分支限制。

### 3.0 Heartbeat：真正的 5 分鐘觸發（B-1）

GitHub 的 `*/5 * * * *` 實測約每 2～5 小時才跑一次（中位數 184 分鐘），所以每 5 分鐘的工作改由 `.github/workflows/scheduled-jobs-heartbeat.yml` 驅動。不花錢、不需要外部帳號：公開 repo 的標準 runner 分鐘數不限。

- 運作：一個 job 跑約 5 小時 40 分鐘（`HEARTBEAT_DURATION_SECONDS=20400`，job `timeout-minutes: 350`，低於 6 小時上限）的迴圈，每 300 秒呼叫一次 `email-deliveries`、`line-notifications`、`webhook-retry`、`payment-reconcile`、`stream-ready-sync`（`vars.SCHEDULED_JOBS_ENABLE_LIVE_MEDIA=true` 時加上 `live-media`；變數只在每輪開頭讀取，改動最多 5 小時 40 分鐘後生效）。每日工作（電子發票、billing-cycle、data-retention）仍只走 `scheduled-jobs.yml` 的每日排程。
- 共用同一個 runner：迴圈呼叫 `scripts/scheduled-jobs-runner.mjs`，與 `scheduled-jobs.yml` 相同的 `JOB_SECRET`、同一行輸出格式與結果判定，兩邊不會各改各的。
- 單次失敗不中斷迴圈：該行輸出 `::error::`，迴圈繼續，整輪結束時只要有失敗就讓 run 標紅。`JOB_SECRET` 或 token 沒設、或讀不到 heartbeat workflow，啟動時立刻失敗，且不會自己重新啟動。
- 接力：迴圈在最後一個 tick 前用 `gh workflow run scheduled-jobs-heartbeat.yml --ref master` 啟動下一輪（`GITHUB_TOKEN`，job 層級 `actions: write`）。`concurrency: scheduled-jobs-heartbeat`（`cancel-in-progress: false`）讓下一輪排隊等上一輪結束，最多只有一輪在跑、一輪在排隊，多出來的啟動會被丟棄，不會堆積。啟動前會先用 `gh run list` 確認沒有 queued／in progress 的 heartbeat，已有就不再啟動（`scripts/scheduled-jobs-ensure-heartbeat.sh`）。
- 自癒：`scheduled-jobs.yml` 每次 `*/5` 排程（雖然很稀疏）會由 `heartbeat-starter` job 呼叫同一支 ensure 腳本，若沒有 heartbeat 在跑就啟動一個。`scheduled-jobs.yml` 自己的直接呼叫保留作為備援；手動 `workflow_dispatch -f job=...` 不變。
- 預期效果：Actions → `Scheduled jobs heartbeat (staging)` 同時只有一個 in progress 的 run；Vercel staging Logs 看到的 POST 每 5 分鐘一輪（`scheduled-jobs.yml` 備援偶爾重疊，各 job 有 claim lease，不會重複處理）。
- 部署後第一次要手動啟動：master 合併後到 Actions → `Scheduled jobs heartbeat (staging)` → Run workflow（branch 選 `master`），或等下一次 `*/5` 排程由 `heartbeat-starter` 啟動。
- 檢查：`gh run list --workflow scheduled-jobs-heartbeat.yml --limit 5`，應該有一個 `in_progress`，上一個 `completed` 的結束時間與它的開始時間相接；開啟 in progress 的 run 看日誌，每 5 分鐘有 `heartbeat tick=N` 與三行 `scheduled-job name=... outcome=ok`。
- 預設關閉（opt-in）：repo variable `SCHEDULED_JOBS_HEARTBEAT_ENABLED` 不是 `true` 時，heartbeat 與 `heartbeat-starter` 都不會啟動，合併本身不會開始任何呼叫。owner 設為 `true` 後，手動 Run workflow 一次（或等 `heartbeat-starter`）即開始。此變數只在 job 開頭檢查，關掉它最多在當前這一輪結束時（至多 5 小時 40 分鐘）才生效；要立刻停，用下面的 Disable。
- 停止：在 Actions 頁面 Disable `Scheduled jobs heartbeat (staging)`。進行中的迴圈每個 tick 開頭都會讀 workflow 狀態（`gh api repos/<repo>/actions/workflows/scheduled-jobs-heartbeat.yml --jq .state`），不是 `active` 就結束且不啟動下一輪，所以約 5 分鐘內停止；`heartbeat-starter` 與 ensure 腳本也不會再啟動它。取消 run（`gh run cancel <run-id>`）是選用的，取消不會觸發重新啟動。**`SCHEDULED_JOBS_PAUSED=true` 不能單獨停掉進行中的迴圈**：`GITHUB_TOKEN` 讀不到 repo variable，所以它只擋新啟動的 run。恢復：Enable workflow 後手動 Run workflow 一次。
- 暫時性措施與風險（GitHub Actions 使用條款）：把 Actions 當 24 小時常駐的排程器屬灰色地帶，GitHub 若因濫用停用此 repo 的 Actions，**CI（`quality`）也會一起失效**，master 受保護而無法合併。因此這只是封測期間的過渡做法。長期方案：用外部 cron（cron-job.org 或 Cloudflare Worker cron）以 `JOB_SECRET` 呼叫同一批端點，heartbeat 保留作為備援（外部 cron 上線後把 `SCHEDULED_JOBS_HEARTBEAT_ENABLED` 關掉或維持備援皆可，各 job 有 claim lease，重疊呼叫不會重複處理）。決定時機與 O-16 一併處理。
- 同 ref 隔離：concurrency group 為 `scheduled-jobs-heartbeat-${{ github.ref }}`；heartbeat 只在受保護的 `master` 執行。
- 限制：這個 job 同時持有 `JOB_SECRET`（environment secret）與 `actions: write`（只能操作 Actions，不能改程式碼）；每輪（約 5 小時 40 分鐘）在 `Preview – celebrate-deal-staging` environment 留一筆 deployment，遠少於原本的每天約 290 筆。若 GitHub Actions 整體當機，迴圈會中斷，之後由 `heartbeat-starter` 或手動重啟。

### 怎麼確認「真的有被呼叫」

1. Actions → `Scheduled background jobs (staging)` → 任一 run。
2. 每個 job step 只印一行，例如 `scheduled-job name=webhook-retry http=200 outcome=ok`。不會印 response body、header 或密鑰。
3. Run 的 Summary 有一張表，列出每個 job 的 `success`／`failure`／`skipped`。
4. 交叉比對：Vercel → `celebrate-deal-staging` → Logs，篩選路徑（例如 `/api/jobs/webhook-retry`）與方法 POST，時間應該與 Actions run 對得上。
5. `outcome` 對照：`unauthorized`＝staging 的 `JOB_SECRET` 與 GitHub environment 的值不一致；`route_missing`＝staging 部署還沒有本次的 POST／GET 入口；`job_reported_failure`＝handler 回 503（看 Sentry 的 `captureOperationalError`）；`redirected`＝alias 被部署保護或網域設定攔截；`timeout`／`network_error`＝staging 沒有回應；`needs_attention`＝HTTP 200，但 webhook-retry 回報 `exhausted` 或 `inventoryUnavailable` 大於 0（見 §3.1），該行會附上這兩個數字，run 會標紅。

### 3.0.1 `email-deliveries` 的序列工作與 runner 逾時（F-3）

`scripts/scheduled-jobs-runner.mjs` 對每個呼叫最多等 120 秒（`REQUEST_TIMEOUT_MS`），超過就記為 `timeout`。`email-deliveries` 的 route `maxDuration` 是 300 秒（平台上限），但 Email 追銷序列的工作排在每輪最後並有自己的期限：這一輪開始超過 60 秒才輪到序列時整段跳過（Sentry 會有 `email_sequences_skipped` 事件），序列工作在第 100 秒後不再接新項目，已開始的寄送最多再 10 秒（寄信 provider 的逾時），所以整輪約在 110 秒內回應，早於 runner 的 120 秒。兩個數字在 `src/lib/delayed-step-runs.ts` 的 `EMAIL_SEQUENCE_START_CUTOFF_MS`、`EMAIL_SEQUENCE_DEADLINE_MS`；調整 runner 逾時或這兩個數字時要一起看。持續看到 `email_sequences_skipped` 表示前面的工作常常超過 60 秒，序列信會一直延後。

### 3.1 webhook-retry 的人工處理訊號（B03-07）

排程啟用後，保留超過 30 分鐘的庫存會被釋放、交易改成 `expired`。若 PayUni 之後才送來 `paid` 而商品已售完：A7（#767）起，晚到的 `paid` **先記帳**（交易記為 paid、訂單維持逾期、建立 `manual:oversold:<交易 id>` 待退款工作並發 Sentry `payment-oversold-after-expiry`），不再因 `InventoryUnavailableError` rollback（2026-12-23 簽核，`docs/review-2026-12/g0-payment-gates-signoff-20261223.md`）。以下是 webhook 重試本身的人工處理訊號：

- 每次重試遇到售完、或事件進入 `exhausted`，都會以 **error 等級**送出 Sentry 訊息 `webhook_retry_requires_attention`，tag `reason` 是 `inventory_unavailable` 或 `exhausted`，extra 只有內部 `eventId` 與 `orderNumber`（不含買家資料、payload 或 provider 訊息）。
- `/api/jobs/webhook-retry` 的回應多了 `exhausted`、`inventoryUnavailable` 兩個計數；任一大於 0，scheduler 的該 step 會以 `needs_attention` 標紅。**A7 之後 paid 路徑不再丟 `InventoryUnavailableError`，所以 `inventory_unavailable` 告警與 `inventoryUnavailable` 計數實際上不會再大於 0**；售完的訊號改看 Sentry `payment-oversold-after-expiry`（或 `payment-paid-order-cancelled`）與 Webhook 對帳中心的待人工對帳。
- owner 需在 staging 的 Sentry 專案建立告警規則（通知到值班信箱或 Slack）。**條件用 tag `source` 等於 `webhook_retry`，不要用「訊息完全等於 `webhook_retry_requires_attention`」**：庫存保留積壓的訊息後面還有文字（`: inventory held, waiting for …`），用完全等於會收不到。已經建好的規則請確認條件；要分開通知時再加 tag `reason` 或 `waiting_for`。
- 處理方式：用 `eventId`／`orderNumber` 在後台找到交易，向 PayUni 查實際付款狀態；已付款就人工補庫存或走退款，並在付款事件 SOP 記錄。
- **`exhausted` 的已付款事件（金流資金審查 F-5，暫時性故障用完重試）**：不必改資料庫。`PAYMENT_RECONCILE_ENABLED=true` 時，補單排程查到 PayUni 已付款且金額相符就會自動重新入帳（AuditLog `payment_webhook_exhausted_recovered`）。沒開補單、或想立即處理時：平台財務到 `/admin/billing/webhooks/<eventId>`，先在 PayUni 後台確認已付款且金額相符，勾選確認後按「重新入帳」（需 15 分鐘內的 MFA 驗證，會寫稽核紀錄）。兩者都走一般入帳流程；商品已售完或訂單已過期時照晚到付款規則建立售完退款工作，不會直接開通。金額或商家對不上時不會入帳，頁面會說明原因；交易已經入帳（已付款、部分退款、已退款）時頁面不顯示按鈕，只說明已入帳。看到 AuditLog `payment_webhook_exhausted_recovery_post_commit_failed`（或告警 `exhausted_recovery_post_commit`）表示款項已入帳、只有入帳後的步驟（例如電子發票）失敗：不要再重新入帳，請工程確認後續步驟。細節見 `docs/domain-workflows.md`〈付款通知遺失時的主動查詢（A-2 05）〉的「重試用盡的已付款事件」。

#### webhook-retry 回應裡的 `inventory`（釋放過期庫存保留，A18-07）

每次執行先釋放過期的庫存保留，回應的 `inventory` 物件：

| 欄位 | 意思 |
|---|---|
| `examined` | 這一輪決定的列數，包含被保留的列 |
| `released` | 釋放回庫存的列數 |
| `committed` | 交易其實已付款、改成已使用的列數 |
| `held` | 因人工對帳保留而不釋放的列數，等財務結案 |
| `heldForPaidWebhook` | 有已驗章、等待中的已付款通知（72 小時內有變動）而不釋放的列數 |
| `deferred` | 已讀到、但因 60 秒期限或每輪 100 列用完而留給下一輪的列數（還沒讀的頁不計） |
| `holdBacklog` | `held + heldForPaidWebhook` 達到 100 時為 `true` |

- **為什麼要保留**：買家準時付款、但已付款通知暫時處理失敗在等重試時，如果保留到期被釋放、庫存被別人買走，重試時準時付款的買家會被記成售完。所以這筆付款有「已驗章的已付款通知還沒有結果」（狀態 `received`／`retrying`／`failed`／`exhausted`，且 72 小時內有變動）時，這一輪不釋放。
- **72 小時內沒有任何變動**時照舊釋放；之後若再入帳，走晚到付款流程（重新取得庫存，或售完並建立退款工作）。
- 被保留的列不佔每輪 100 列的名額；一輪最多讀 500 列，保留的列超過 500 時，更後面的到期保留這一輪不會被釋放。
- **什麼算異常**：
  - `holdBacklog = true`：一律要處理。同時會收到 Sentry `webhook_retry_requires_attention: inventory held, waiting for …`（fingerprint 前兩段 `webhook-retry-requires-attention`、`inventory_hold_backlog`，tag `reason=inventory_hold_backlog` 與 `waiting_for`，extra 只有計數）。同一種狀況不會每 5 分鐘重送，所以**沒有新告警不代表已經解除**，要看 `holdBacklog` 是否變回 `false`；解除時 AuditLog 會有一筆 `inventory_hold_backlog_cleared`，之後再發生會立刻重新告警。
  - Sentry 沒設定、或當下沒送出去時，不會記成已告警，下一輪會再送。Sentry 伺服器端拒收（額度用完、限流）系統無法得知，仍會記成已告警，所以仍要定期看 job 回應的 `holdBacklog`。
  - `heldForPaidWebhook` 連續好幾輪大於 0、數字不降：已付款通知卡住了，到 Webhook 對帳中心找狀態為 `received`、`failed`、`exhausted` 的已付款事件，照上面 `exhausted` 的做法處理。
  - `held` 持續增加：人工對帳的案件堆積。
  - `deferred` 一直大於 0：清理跑不完。
- `heldForPaidWebhook` 短暫大於 0 是正常的（通知正在重試）。
- 收到 `inventory_hold_backlog` 告警時的處理順序：先看 `heldForPaidWebhook`（已付款通知卡住，買家已付款，優先讓通知入帳），再看 `held`（人工對帳案件，逐筆處置後結案）。tag `waiting_for` 說明是哪一種：`scan_limit`（兩種合計達到 500，**所有商家排在後面的到期庫存都停止釋放，最優先處理**）、`paid_notification`（等待付款通知）、`manual_reconciliation`（等待人工對帳）、`mixed`（兩種加起來才達到 100）。**`waiting_for=manual_reconciliation` 或 `scan_limit` 時仍要看 extra 的 `heldForPaidWebhook`**：可能同時有付款通知卡住，只是不到 100 筆，不會另外告警。狀況沒變時，`scan_limit`、`paid_notification` 與 `mixed` 每 6 小時、`manual_reconciliation` 每 24 小時才再送一次；每多 100 列會立刻再送。

### 3.2 webhook-retry 回應裡的 `paymentPaidCatchup`（Q-10）

job 最後一段補跑 `payment_paid` 自動化，結果放在回應的 `paymentPaidCatchup`，不影響 HTTP 狀態碼：

- 一般是計數：`candidates`（這輪撈到幾筆訂單）、`examined`（實際處理幾筆，比 `candidates` 少代表時間到了，剩下下一輪）、`completed`／`skipped`／`failed`／`duplicate`（規則結果；`duplicate` 代表即時路徑或另一個 job 已經在跑，屬正常）、`notApplicable`（撈到後訂單已退款或規則已停用）、`errors`（單筆丟錯，Sentry 有 `operation: "catchup_dispatch"`）。
- `{ "skipped": true }`：route 前兩段已用掉 60 秒，這輪不補，下一輪再補；連續出現代表 webhook 重試或庫存釋放太慢，先看那兩段。
- `{ "failed": true }`：整段補跑丟錯（例如資料庫查詢失敗），HTTP 仍是 200，Sentry 有 `source: "webhook_retry_job"`、`operation: "payment_paid_catchup"`。單次可忽略（下一輪重掃，48 小時內的訂單都會再試）；連續數輪出現就要查資料庫或部署。
- `failed` 計數大於 0 時，Sentry 有 `catchup_rule_failed`；哪條規則、為什麼記在商家後台的執行日誌。

**B03-07 已完成**（#766／#767／#810，2026-12-23 簽核，見上述報告）：付款事實一律先記帳、不因庫存 rollback；庫存不足時建立退款工作；UPP 的 `TradeLExpireSec`（600 秒）≤ 保留 TTL（30 分鐘）。**Production 要啟用 webhook-retry 排程**：不排的話，沒付款的結帳會一直佔住庫存、失敗的付款通知不會自動重試。

### 暫停與恢復

| 方式 | 效果 | 用途 |
|---|---|---|
| repo variable `SCHEDULED_JOBS_PAUSED=true` | job 被 `if` 跳過，run 顯示 skipped | 最快、可留痕；事故處理首選 |
| Actions 頁面 Disable workflow | 不再觸發 | 長時間停用。**停 heartbeat 要用這個**：進行中的迴圈約 5 分鐘內結束、不啟動下一輪（取消 run 為選用）。`SCHEDULED_JOBS_PAUSED=true` 單獨不會停掉進行中的 heartbeat 迴圈 |
| repo variable `SCHEDULED_JOBS_HEARTBEAT_ENABLED=true` | 允許 heartbeat 與 `heartbeat-starter` 啟動（預設未設＝關閉） | owner 同意採用 GitHub Actions 過渡方案後再開；見 §3.0 |
| repo variable `SCHEDULED_JOBS_ENABLE_LIVE_MEDIA=true` | 開始排程 live-media 清理 | browser_live 部署好再開 |
| repo variable `SCHEDULED_JOBS_ENABLE_DATA_RETENTION=true` | 開始每日執行 data-retention 清理 | owner 依律師建議訂定保存期限、在部署環境設定 `DATA_RETENTION_*_DAYS` 與 `DATA_RETENTION_ENABLED=true` 後再開 |
| repo variable `SCHEDULED_JOBS_ENABLE_BILLING_CYCLE=true` | 開始每日執行 billing-cycle（開立帳單、標記逾期） | billing 對商家開放、owner 同意後再開（「開立當下就逾期」已於 2026-12-23 修正：開立後 7 天才逾期） |

恢復：刪除 `SCHEDULED_JOBS_PAUSED` 或改成 `false`，再用 `workflow_dispatch` 手動跑一次 `all` 確認全部 `ok`。`all` 不會執行 billing-cycle（除非已設 `SCHEDULED_JOBS_ENABLE_BILLING_CYCLE=true`），也不會執行 live-media（除非已設 `SCHEDULED_JOBS_ENABLE_LIVE_MEDIA=true`）。要單獨驗證 billing-cycle，先確認 owner 同意在 staging 開立帳單，再單選 `billing-cycle` dispatch。

### 3.3 webhook-retry 回應裡的 `planChanges`（A22-03）

每月 1 日 00:00 UTC 之後，把商家預約的較便宜方案換上；每輪最多 500 家、20 秒，其餘下一輪再做，晚做的結果和準時相同。

- `applied`：換好的家數。`left`：這一輪時間不夠、下一輪再做。
- `notApplied`：沒有換。方案已下架時會同時收到 `scheduled_plan_change`／`plan_unavailable` 警示，稽核紀錄是「預約的方案已下架，未更換」，商家維持原方案，要由平台聯絡商家。
- `failed`：個別商家失敗，下一輪會重試；連續多輪大於 0 時看 Sentry `source=scheduled_plan_change`、`operation=apply`。
- `{ "failed": true }`：整步失敗，不影響付款重試；下一輪再做。

## 4. 次要路徑：Vercel Cron（Production 用，目前未啟用）

**重要事實**：Vercel 只會對 **Production deployment** 觸發 Cron。staging alias 指向的是 Preview deployment（`VERCEL_ENV=preview`、`CRON_SECRET` 設在 preview target），所以把 crons 寫進 `vercel.staging.json` 永遠不會執行；而 staging 專案是 Hobby，Hobby 會在部署驗證時拒絕比每日一次更頻繁的 cron，寫了反而可能讓 staging 部署失敗。因此：

- `vercel.json` 維持沒有 `crons`（Preview 專案會讀它，`scheduler-config.test.ts` 有斷言）。
- `vercel.staging.json` 維持 `"crons": []`（同一個測試有斷言）。
- 程式端已準備好：所有可排程端點都有驗 `CRON_SECRET` 的 GET 入口。

Production 專案確認是 Pro 方案、由 owner 決定 D-06 之後，把下面這段放進 **Production 專案使用的設定檔**（repo 內只有一份 `vercel.json`，Preview 專案也讀它；若 Production 專案同樣讀這份檔案，需先讓 Production 使用獨立設定或確認 Preview 專案也升級，否則 Hobby 的 Preview 會部署失敗），並同步修改 `scheduler-config.test.ts`：

```json
"crons": [
  { "path": "/api/jobs/email-deliveries", "schedule": "0 * * * *" },
  { "path": "/api/cron/line-notifications", "schedule": "0 * * * *" },
  { "path": "/api/jobs/webhook-retry", "schedule": "0 * * * *" },
  { "path": "/api/jobs/billing-cycle", "schedule": "22 17 * * *" },
  { "path": "/api/jobs/electronic-invoices", "schedule": "22 17 * * *" }
]
```

- 先以每小時一次上線；**Pro 方案可把前三列縮到 `*/5 * * * *`（或更短）**。
- `live-media` 等 browser_live 有部署（F-095）再加。
- Vercel Cron 以 UTC 解讀排程；`22 17 * * *` 是台灣時間 01:22。billing-cycle 一列只在 billing 開放、owner 同意後才加入。
- 確認方式：Vercel → Production 專案 → Settings → Cron Jobs 會列出每個 cron 與最近一次執行；Logs 篩選 `user-agent: vercel-cron/1.0`。
- 暫停：Settings → Cron Jobs → Disable Cron Jobs（不需重新部署）。

## 5. 密鑰分工

| 密鑰 | 誰持有 | 用在哪 | 輪替影響 |
|---|---|---|---|
| `JOB_SECRET` | GitHub environment `Preview – celebrate-deal-staging`、Vercel staging 專案 | 受控 runner（本 workflow、手動維運）呼叫 POST 入口 | 兩邊同時更新即可。2026-11-03 起它不再是應用層加密的後備金鑰（`docs/staging-production-env-vars.md` §8.5）；但若某環境過去曾在沒有 `CSRF_SECRET` 時寫入加密資料，輪替前仍要先確認 |
| `CRON_SECRET` | Vercel 專案環境變數（Vercel Cron 會自動帶 `Authorization: Bearer <CRON_SECRET>`） | Vercel Cron 呼叫 GET 入口；也保護 `runtime-binding` 探針 | 更新 Vercel 環境變數並重新部署 |

兩把密鑰必須不同值。GitHub Actions 不持有 `CRON_SECRET`，Vercel Cron 不持有 `JOB_SECRET`，任何一把外洩只開放一半入口。

## 6. 尚未完成

- 以 staging 的實際 Actions run 與 Vercel log 證明每個 job 被呼叫（需要合併到 master 之後才會開始排程；由主對話或 owner 執行並記錄收據）。
- job heartbeat／連續失敗告警（B09-02、B09-03）。目前靠 Actions run 標紅與 GitHub 通知。
- `tracking-deliveries` 的可排程批次入口。
- Production 排程平台決策（D-06）：本 workflow 只打 staging。

# CelebrateDeal 背景工作觸發器（Cloudflare Worker）

用 Cloudflare Worker 的 cron 每 5 分鐘呼叫 staging 的背景工作，取代 GitHub Actions 不穩定的排程。密鑰只存在你的 Cloudflare 帳號，repo 裡沒有任何 secret。GitHub 的 heartbeat 與 `scheduled-jobs.yml` 保留作備援（各 job 有 claim lease，重疊呼叫不會重複處理）。

背景與完整說明：`docs/launch/scheduled-jobs-external-trigger.md`。

## 排程內容

| cron（UTC） | 台灣時間 | 呼叫（POST，依序） |
|---|---|---|
| `*/5 * * * *` | 每 5 分鐘 | `/api/jobs/email-deliveries`、`/api/cron/line-notifications`、`/api/jobs/webhook-retry`、`/api/jobs/payment-reconcile`、`/api/jobs/stream-ready-sync` |
| `22 17 * * *` | 每日 01:22 | `/api/jobs/electronic-invoices`、`/api/jobs/video-deletion-retry`、`/api/jobs/platform-referral-tiers` |

`/api/jobs/payment-reconcile` 只有在 staging 的 Vercel 環境變數 `PAYMENT_RECONCILE_ENABLED=true` 時才會真的向 PayUni 查詢；沒設時一樣回 200（`skipped: "disabled"`），所以 Worker 照常呼叫即可，開關在 Vercel，不在這裡。

`/api/jobs/stream-ready-sync`（A4-04）是 Cloudflare Stream 影片就緒的備援：webhook 沒送到時，主動向 Cloudflare 查詢上傳後 5 分鐘到 24 小時仍未就緒的影片（每輪最多 10 次查詢、30 秒後不再開始新的查詢，每支影片依上傳時間退避；Cloudflare 回 404 的上傳 6 小時內不再查）。部署前就卡住超過 24 小時的影片不經 Worker，改用 `POST /api/admin/ops/cloudflare/stream-ready-sync` 手動補跑（見 `docs/operations/stream-signed-urls-plan.md` §9.1）。該部署沒有設定 `CLOUDFLARE_ACCOUNT_ID`／`CLOUDFLARE_STREAM_TOKEN` 時回 200 `skipped: "provider_unavailable"`。**這個 job 是 2026-11-24 加入的；已部署的 Worker 要重新 `wrangler deploy` 才會呼叫它**（GitHub heartbeat 與 `scheduled-jobs.yml` 合併後即會呼叫）。

`/api/jobs/platform-referral-tiers`（A21-10）替每位平台推薦人存下當月的等級，同一個月只算一次，重跑沒有作用。**這個 job 是 2026-12-25 加入的；已部署的 Worker 要重新 `wrangler deploy` 才會呼叫它。** 沒有重新部署也不影響金額：結帳或付款需要當月等級而還沒有紀錄時，會當下用同一套規則算好並存起來。

目標網址在 `wrangler.toml` 的 `TARGET_ORIGIN`（staging 固定網址）。`live-media`、`billing-cycle`、`data-retention` 封測期間不啟用，所以不在清單內。每個請求逾時 120 秒、不跟隨轉址；日誌只有 job 名稱、HTTP 狀態與耗時。

## 部署（你要做的三步）

在這個資料夾（`ops/cloudflare/scheduled-jobs-worker/`）執行：

1. `npx wrangler login`（瀏覽器授權你的 Cloudflare 帳號）
2. `npx wrangler secret put JOB_SECRET`（提示後貼上 staging 的 `JOB_SECRET`；不會顯示也不會寫入檔案）
3. `npx wrangler deploy`

請不要把 `JOB_SECRET` 貼到聊天、截圖、issue 或 repo。

注意事項（2026-11-23 首次部署時遇到）：

- Cloudflare 要求帳號先有 workers.dev 子網域才能設定 cron（錯誤碼 10063）。第一次部署前，先到 Dashboard → 運算 → Workers 和 Pages 打開一次，就會自動建立。本 Worker 設定了 `workers_dev = false`，不會因此多出公開網址。
- 不在這個資料夾執行時，`secret put` 要加 `--name celebratedeal-scheduler-staging`；`tail` 則把名稱直接放在後面：`npx wrangler tail celebratedeal-scheduler-staging`。
- 換 `JOB_SECRET` 時，下面四個地方必須是同一個值：
  - Vercel `celebrate-deal-staging` 的 Preview 環境變數；改完要重新部署 staging 並切換 alias，新值才會生效。
  - GitHub repo secret。
  - GitHub 環境 `Preview – celebrate-deal-staging` 的環境 secret；staging workflow 會優先讀這一份。
  - 這個 Worker。
- 在 PowerShell 用 `gh secret set` 時，改用 `--body (Get-Clipboard -Raw).Trim()`，不要用管線，避免值的結尾多一個換行。

## 確認有在運作

- Cloudflare Dashboard → Workers → `celebratedeal-scheduler-staging` → Triggers，應有兩條 cron；Settings → Variables 的 `JOB_SECRET` 應顯示為加密的 secret。
- `npx wrangler tail`，等下一個 5 分鐘整點，應看到四行 `scheduled-job name=… http=200 outcome=ok ms=…`。
- Vercel staging Logs 裡 `POST /api/jobs/email-deliveries` 應約每 5 分鐘一筆。
- 失敗的 `outcome` 對照：`unauthorized`（密鑰不符）、`redirected`（網域或部署保護攔截）、`route_missing`（alias 未切）、`job_reported_failure`（503，看 Sentry）、`timeout`、`network_error`。`webhook-retry` 回 200 但有「重試用盡或售完」時，Worker 不解析回應內容，請看 Sentry 的 `webhook_retry_requires_attention`；`payment-reconcile`（PayUni 付款通知遺失時主動查詢）需要人工時看 Sentry 的 `payment-reconcile-manual-review`，並到平台後台 webhook 頁的 `needs_manual_reconciliation`。

## 暫停與移除

- 暫停（保留 Worker）：把 `wrangler.toml` 的 `SCHEDULED_JOBS_PAUSED` 改成 `"true"`，再 `npx wrangler deploy`。日誌會出現 `outcome=paused`。注意：repo variable `SCHEDULED_JOBS_PAUSED` 擋不住 Worker，要在這裡設定。
- 立刻停止：Dashboard → Workers → 該 Worker → Triggers 刪除 cron，或 `npx wrangler delete`。
- Production 的暫停與移除用同樣方式，指令都加 `--env production`（例如 `npx wrangler delete --env production`）。見下一節。

## Production 排程與停擺告警（A10-09，審查 R-02）

同一份程式與 `wrangler.toml` 可部署成兩個互不相干的 Worker：

| | staging（不加 `--env`） | production（加 `--env production`） |
|---|---|---|
| Worker 名稱 | `celebratedeal-scheduler-staging` | `celebratedeal-scheduler-production` |
| 目標網址（`TARGET_ORIGIN`） | staging 固定網址 | `https://celebratedeal.carry-digital-nomad.in.net` |
| 密鑰 | 該 Worker 自己的 `JOB_SECRET` | production 自己的 `JOB_SECRET`（與 staging 不同值） |

兩邊的工作清單與 cron 完全相同，等於 App 的全部預設排程工作（與 `scripts/scheduled-jobs-runner.mjs` 一致，測試會逐一比對，且檢查 `src/app/api/jobs`、`src/app/api/cron` 底下沒有漏掉的路由）：每 5 分鐘 5 個、每日 3 個（`electronic-invoices`、`video-deletion-retry`、`platform-referral-tiers`）。`live-media`、`billing-cycle`、`data-retention` 仍是需要 owner 開啟的選用工作，不在清單內。

**上線前要先確認兩件事（需 owner 同意）**

- `webhook-retry`：B03-07 已完成（見 `docs/launch/scheduled-jobs-runbook.md` §3.1、`production-cutover-runbook.md` G-0.2），`wrangler.toml` 的 `[env.production.vars]` 裡 `SCHEDULED_JOBS_EXCLUDE` 維持 `""`。只有事故處理時才暫時排除；排除期間，沒付款的結帳不會釋放庫存、失敗的付款通知不會自動重試。
- `payment-reconcile` 只有在 production 的 Vercel 環境變數 `PAYMENT_RECONCILE_ENABLED=true` 時才會真的向 PayUni 查詢並入帳；沒設時照常回 200（`skipped: "disabled"`）。那個開關在 Vercel，要不要開由 owner 決定，不在這裡。

### 停擺告警（Worker 主動回報）

Worker 每次 cron 跑完，會對外部「停擺監控」服務（建議 Healthchecks.io，免費額度夠用；任何支援「成功 ping／`/fail` ping／超過寬限時間沒收到就通知」的服務都行）打一次 ping：

- 該輪所有工作都回 2xx：GET 成功網址（也證明 Worker 還活著）。
- 任一工作失敗（401、3xx、404、503、逾時、連線錯誤），或缺少設定：GET 網址加上 `/fail`，監控立即通知。
- Worker 被刪、cron 沒觸發、Cloudflare 故障：沒有 ping，超過寬限時間後監控通知。這是「連續沒成功」的偵測，也是它比 App 內記錄可靠的原因（App 掛了也看得到）。
- ping 網址本身視為密鑰（用 `wrangler secret put` 設定，不寫日誌）；ping 失敗不影響工作。沒設網址就不 ping（staging 可不設）。暫停時（`SCHEDULED_JOBS_PAUSED`）也不 ping，所以暫停前先到監控服務把檢查暫停，否則會誤報。

在監控服務建立兩個檢查（名稱自訂）：

| 檢查 | 預期週期 | 寬限時間 | 對應 secret |
|---|---|---|---|
| production 每 5 分鐘 | 5 分鐘 | 15～20 分鐘 | `HEARTBEAT_URL_FREQUENT` |
| production 每日 | 1 天（cron 為台灣 01:22） | 2 小時 | `HEARTBEAT_URL_DAILY` |

通知管道請設到你會即時看到的地方（Email 或 LINE）。

### 部署步驟（負責人照做；順序重要）

在這個資料夾執行，每個指令都要帶 `--env production`。**不要沿用 staging 的 `JOB_SECRET`。**

1. **先決定 production 的 `JOB_SECRET`**，並確認 App 那邊（Vercel `celebrate-deal` 專案的 Production 環境變數）的 `JOB_SECRET` 是同一個值。若 production 還沒設，先設定好；值不要貼到聊天、截圖或 repo。
2. 在監控服務建好上面兩個檢查，取得兩個 ping 網址。
3. 設定三個 secret（各自提示後貼上值，不會顯示也不會寫入檔案）：
   - `npx wrangler secret put JOB_SECRET --env production`
   - `npx wrangler secret put HEARTBEAT_URL_FREQUENT --env production`
   - `npx wrangler secret put HEARTBEAT_URL_DAILY --env production`
4. 第一次先檢查設定：`npx wrangler deploy --dry-run --env production`，Worker 名稱應是 `celebratedeal-scheduler-production`、`TARGET_ORIGIN` 是正式網址。
5. **先部署 Worker**：`npx wrangler deploy --env production`。這時正式站可能還是舊版或尚未啟用 App 路由，Worker 會收到 404／401 並對監控打 `/fail`，這是預期的（它證明告警有通）；此時監控應該通知你一次，作為「停擺告警實測」。
6. **再部署 App**（依 `docs/launch/production-cutover-runbook.md`：備份、migration、部署），讓 `/api/jobs/*` 與 `/api/cron/*` 路由與 `JOB_SECRET` 都就緒。
7. 部署 App 後等下一個 5 分鐘整點，照下面「確認有在運作」逐項檢查；監控兩個檢查都應轉為綠色。

### 確認 production 有在運作

- `npx wrangler tail celebratedeal-scheduler-production`，下一個 5 分鐘整點應看到 5 行 `scheduled-job name=… http=200 outcome=ok ms=…`，接著一行 `scheduled-heartbeat healthy=true outcome=sent`。
- Cloudflare Dashboard → Workers → `celebratedeal-scheduler-production` → Triggers 有兩條 cron；Settings → Variables 裡 `JOB_SECRET`、`HEARTBEAT_URL_FREQUENT`、`HEARTBEAT_URL_DAILY` 都顯示為加密的 secret。
- Vercel `celebrate-deal` Logs 裡 `POST /api/jobs/email-deliveries` 約每 5 分鐘一筆。
- 監控服務的兩個檢查顯示最近一次 ping 時間。
- **實測一次停擺告警**：用 `npx wrangler secret put JOB_SECRET --env production` 暫時貼一個錯誤值，Worker 會收到 401 並立刻對監控打 `/fail`，確認收到通知後，再把正確的 `JOB_SECRET` 貼回去並檢查 `outcome=ok`。要測「完全沒有 ping」的情況，就到 Dashboard 暫時刪除 cron，確認超過寬限時間（約 20 分鐘）後收到通知，再重新 `npx wrangler deploy --env production` 還原。
- 每日工作：隔天台灣時間 01:22 之後看 `video-deletion-retry`、`electronic-invoices`、`platform-referral-tiers` 的日誌與監控的每日檢查。

換 production 的 `JOB_SECRET` 時，Vercel `celebrate-deal` 的 Production 環境變數與這個 Worker 的 secret 必須同值（先設 Worker 再重新部署 App 的順序會有短暫 401，建議在低流量時一起做）。

## 測試

`npm run test:contracts`（內含 `scripts/scheduled-jobs-worker.test.mjs`）檢查 cron 與 job 對應與 runner 一致、請求格式、以及日誌不含密鑰。這個資料夾不屬於 Next.js build；它是純 JavaScript，不被 tsconfig 型別檢查。

# Production 正式切換 Runbook

- 日期：2026-11-03
- 性質：操作計畫。本文件沒有執行任何 Production 操作；每一步要由指定的人在指定的地方執行，並留下驗收證據。
- 依據來源：`AGENTS.md`；`docs/goal-beta-prep-2026Q4/GO-NO-GO.md`（§0、§2）與 `OWNER-ACTIONS.md`（O-4、O-15、O-19、O-20、O-26）；`docs/staging-production-env-vars.md`（§2、§6、§7）；`docs/operations/prisma-migration-guards-runbook.md`（§1、§4、§6）；`docs/production-database-runbook.md`（§5.1、§5.2、§7）；`docs/production-backup-restore-runbook.md`（§A～§E）；`docs/launch/scheduled-jobs-runbook.md`；`docs/launch/payuni-payment-callback-runbook.md`；`.github/workflows/production-migrate.yml`、`staging-migrate.yml`、`staging-backup-recovery.yml`；`scripts/production-migrate.mjs`；`next.config.ts`；`vercel.json`。
- 配套文件：[production-env-checklist.md](production-env-checklist.md)、[subdomain-inventory.md](subdomain-inventory.md)、[scheduled-jobs-external-trigger.md](scheduled-jobs-external-trigger.md)、[payuni-tradestatus-mapping.md](payuni-tradestatus-mapping.md)。

## 0. 現況與原則

| 項目 | 現況（依 GO-NO-GO §0 與 O-18，2026-10-25 紀錄） |
|---|---|
| Vercel 專案 | `celebrate-deal`（Production）仍是 2026-07-24 的舊 build，**刻意沒有更新** |
| 公開網址 | `celebratedeal.carry-digital-nomad.in.net`、`celebrate-deal.vercel.app` 的 alias 已移除（回 404）；舊部署網址都在 Vercel Authentication 之後 |
| 資料庫 | Supabase 正式專案「CelebrateDeal」在孟買（`ap-south-1`）；函式區域 `hnd1`（東京），跨區未決（O-15） |
| 封測 | 只跑 staging；Production 不服務任何商家 |
| 程式 | master 已含 PR #485（`b5ccee8c`，CSRF 金鑰分離）、#484、#486、#487 |

**不可違反的不變量**

1. **舊 build 不得重新公開。** 任何公開網址或 alias 在指向 Production 部署之前，該部署必須已含 #485。需要回滾時，只能回滾到含 #485 的 build，絕不把 2026-07-24 的部署（`dpl_no9wQ7yn22bPjia7PKThhPoEWM3h`）重新掛上網域（`staging-production-env-vars.md` §7）。
2. **先套 migration，再部署程式。** 新程式每個已登入的請求都會讀 `User.emailVerifiedAt`，程式先上線會讓所有登入頁出錯；反過來舊程式跑在新 schema 上是安全的。
3. **最後一步才公開 alias。** 在 S11 之前，Production 不能有任何可公開連線的入口。
4. **禁止輪替有資料環境的 `CSRF_SECRET`。** 它是資料加密根金鑰（`staging-production-env-vars.md` §7 第 1、2 點）。見 S8 對「首次設定」與「輪替」的區分。
5. **不讀、不貼任何 `.env*`、金鑰、連線字串。** 回報只寫「設了／通過」與環境名稱。
6. **Production 部署、正式資料庫操作、正式付款與寄信，每一項都需要 owner 在對話中另外明確授權**（AGENTS.md）。本 runbook 的「owner」欄代表需要 owner 親自動手或明確授權。

**角色**

- owner：a25814740（GitHub 倉庫擁有者，也是 `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 觸發者名單上的帳號；Vercel、Supabase、Spaceship（網域與 DNS）、Cloudflare（Stream、R2、Turnstile、排程 Worker）、PayUni、Resend、Sentry 帳號持有者）。
- 主對話：Claude 主對話。不輸入、不產生、不經手任何 secret；可唯讀查證、寫文件、驗收 smoke。啟動正式 workflow 只能在 owner 當次明確授權後進行，沒有授權不得觸發。
- 工程：由主對話派給 `engineer-hard`（Opus）並經 `reviewer` 審查的 PR（Fable 不寫程式）。

**正式 workflow 的把關方式：目前沒有核准關卡**

GitHub Team 方案＋私人倉庫無法替 `production` environment 設 required reviewer（2026-12-12 查證）。2026-12-16 owner 決定（選 (c)）改用兩道把關：repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 的觸發者名單，加上手動輸入的確認字串。名單與確認字串的規則、擋下時的代碼，以 `docs/runbooks/production-deploy-rollback.md` 第 2 節與 2.1 為準，本文件不另寫一份。

- 因此 workflow 不會停在「Waiting for review」，本 runbook 也沒有【核准】步驟。每一個動到正式環境的 workflow（Production backup、Production migrate、Production deploy、Production rollback），都由 owner 親自按 Run workflow；或由 owner 在對話中**當次**明確授權後，由主對話按。AI 代理沒有當次授權不得觸發或重跑。
- `Production migrate` 的 `mode=deploy`、`Production deploy`、`Production rollback` 要輸入確認字串（見 2.1）；`Production migrate` 的 `mode=status` 與 `Production backup` 沒有確認欄位，但仍要求觸發者在名單上。
- 這個做法擋不住用 owner 帳號登入的人，限制見 2.1。若 owner 日後改用能設 required reviewer 的方案，job 會停下來等 owner 核准，兩道關卡同時生效，屆時再把核准步驟加回本文件。
- GitHub 的 environment 名稱不分大小寫，workflow 的 `environment: production` 對得上 owner 在 Settings 看到的 `Production`（2026-12-23 複查確認）。

## 1. 步驟總覽

| 步驟 | 內容 | 誰做 | 要按的正式 workflow |
|---|---|---|---|
| S0 | 切換前的工程 gate 與決策 | 主對話、owner | 無 |
| S1 | O-19：Production RLS 前置查詢 | owner | 無 |
| S2 | O-20(b)：Production 備份 workflow | 工程（PR）、owner | `Production backup` ×1 |
| S3 | 還原演練與 RTO 記錄 | owner、主對話 | 無 |
| S4 | O-15：跨區決定（A 或 B） | owner | 無 |
| S5 | 填齊 Production 環境變數 | owner | 無 |
| S6 | 套用 migration | owner（或 owner 當次授權後的主對話） | `Production backup` ×1＋`Production migrate` ×3（status、deploy、再 status） |
| S7 | 部署含 #485 的 master（不掛公開 alias） | owner 授權、主對話或 owner 執行 | `Production deploy`（`alias_mode=skip`）×1 |
| S8 | 設定 Production 專屬根金鑰與衍生金鑰 | owner、主對話 | `Production deploy`（`alias_mode=skip`）×1（換金鑰後重新部署） |
| S9 | 平台管理員重新登記 MFA | owner、operator | 無 |
| S10 | Smoke | 主對話、owner | 無 |
| S11 | 公開網域 | owner | 無（在 Spaceship 與 Vercel 手動做） |

順序理由：備份與還原演練必須在動資料庫之前；跨區決定會影響連線字串與區域設定，必須在填環境變數之前；migration 在程式之前；根金鑰在公開之前；MFA 在根金鑰換過之後；smoke 通過才公開。

**O-15 選 A（遷到東京）時的連動**：`scripts/production-migrate.mjs` 把 Production 專案 ref 寫死在程式裡（`FIXED_PRODUCTION_REF`），備份 workflow 也只備份那個專案。遷到新專案代表換 ref，S1～S3 對舊專案做的查詢、備份與演練都要對新專案重做，並需要一個小 PR 更新固定 ref。**建議 owner 在開始 S1 之前先決定 A 或 B**，正式紀錄仍放在 S4。

---

## S0　切換前的工程 gate 與決策

**誰做**：主對話查證；owner 決定。**在哪裡**：本 repo、`docs/launch/`。

| gate | 說明 | 狀態 |
|---|---|---|
| G-0.1 | 要部署的 master 含 #485（`git merge-base --is-ancestor b5ccee8c <部署 SHA>`） | 已成立（撰寫時 master `6f3de05e` 為後代） |
| G-0.2 | B03-07：付款事實先記帳、庫存不足標記超賣並建立退款工作；`TradeLExpireSec` ≤ 保留 TTL | **已滿足**（2026-12-23 唯讀簽核，`docs/review-2026-12/g0-payment-gates-signoff-20261223.md`）：#767／#810 付款先記帳、售完標記並建立退款工作；#766 所有 UPP 結帳送 `TradeLExpireSec=600` ≤ 30 分鐘保留。**Production 必須排 `webhook-retry`**（它負責釋放過期保留、重試失敗通知）。PayUni 對舊表單的計時方式仍待 Sandbox 驗證（不影響金額正確性，最壞走售完退款） |
| G-0.3 | RR-03（人工對帳結案工具）與 R448-03（UPP 回呼不得讀 `VendorId`／`VendorSlug`／`ReferralCode`） | **已滿足**（同上簽核報告）：RR-03 由 #765 完成（平台管理員＋15 分鐘 MFA、audit、只關閉事件與 hold；售完工作以「已在金流後台全額退款」結案時依 A9-01 記本地退款）；R448-03 由 #454 完成（PayUni 回呼不讀 VendorId／VendorSlug／ReferralCode，未知訂單丟 `UnknownCheckoutTransactionError`） |
| G-0.4 | `PRODUCTION_DATABASE_URL` 與備份 workflow 指向的專案 ref 與 O-15 的決定一致 | 待 S4 |
| G-0.5 | Production 資料庫現況：是否有需要保留的加密欄位、雜湊索引或 MFA；有哪些 `platform_admin`；`BillingPlan`（`starter`、`growth`、`team-pro`）是否存在。主對話無法讀取 Production | **待 owner 以唯讀連線查詢並回報筆數**（只回數字，不回個資） |

驗收證據：在 `docs/launch/` 新增 `production-cutover-receipt-<日期>.md`，逐項寫「通過／未通過」與日期（不寫值）。
回滾：不適用（尚未動任何環境）。

---

## S1　O-19：Production RLS 前置查詢

- **誰做**：owner。
- **在哪裡**：Supabase Dashboard → Production 專案 → SQL editor（唯讀）。
- **做什麼**：以 **migration 角色**（`DIRECT_URL` 的使用者）執行 `prisma-migration-guards-runbook.md` §1.1 的兩段查詢，預期都回 0 列：
  1. 待處理表 owner 檢查（`pg_has_role(current_user, tableowner, 'USAGE')`）。
  2. 應用程式角色 owner／`BYPASSRLS` 檢查。
- **同時做的前置查詢**（同一份回報；全部只回數量）：
  - §4 重複訂單號（`duplicate_groups` 必須 0；Production 欄位在該文件表格仍是「待執行」）。
  - §6 撥款帳號明文列（`plaintext_rows`；不為 0 要先 backfill，需 owner 授權）。
  - `payuni-payment-callback-runbook.md` §3 舊格式 PayUni paid 事件查詢（應 0 列）。
  - `pg_trgm` 所在 schema（`production-backup-restore-runbook.md` §D：Production 尚未查證）。
  - `_prisma_migrations` 中 `finished_at is null and rolled_back_at is null` 的列數：確認沒有卡住的 failed migration。
  - `SHOW server_version_num;` 必須 ≥ `150000`：`20261119150000_live_studio_draft_live_vendor_fk` 在 PostgreSQL 15 以下會中止，之後所有 migration 被 P3009 擋住（`prisma-migration-guards-runbook.md` §8；測試站演練見 `docs/runbooks/release-rehearsal.md`）。
- **驗收證據**：owner 回覆「通過」或貼出 owner 清單（不含資料）；主對話把日期與結果補進 guards runbook §4 與 §6 的表格（Production 列）與 `production-cutover-receipt`。
- **回滾**：唯讀查詢，無需回滾。查詢不通過時依 runbook 指示處理，**不要部署**。

## S2　O-20(b)：Production 備份 workflow

- **現況**：workflow 已建立（`.github/workflows/production-backup.yml` ＋ `scripts/production-backup.mjs`，PR `ai/production-backup-workflow`），步驟、失敗代碼與還原演練見 `docs/operations/production-backup-restore-runbook.md`。`scripts/production-migrate.mjs` 不讀 `PRODUCTION_BACKUP_WORKFLOW_PATH`，備份 workflow 路徑寫死為 `.github/workflows/production-backup.yml`；`verifyBackupRun` 檢查該 run 的 `path`、同一個 repository、`master` 上的 `workflow_dispatch` 或 `schedule`、`head_sha` 在 master 歷史上、`backup` job 成功、`completed`／`success`、24 小時內，以及 artifact `production-database-backup-<run id>` 存在且未過期。沒有這樣的 run 時，`deploy` 一律在連資料庫之前停止（fail closed）。
- **誰做**：
  1. 工程：已完成（`engineer-hard` 實作、`reviewer` 審查）。workflow 分成沒有 environment 的 `contract` job（`npm ci` 與契約測試）與掛 `production` environment 的 `backup` job（不裝 npm 套件）；artifact 只含 age 密文、`SHA256SUMS` 與不含資料的 receipt。本機 PowerShell 備份（`ops/backup`）不會產生 GitHub artifact，不能滿足 gate。若 owner 改用 Supabase 的受管備份（Pro 的每日備份或 PITR），仍需由這個 workflow 產生 artifact。
  2. owner：在 GitHub `production` environment 確認或設定，**只由 owner 輸入**：
     - secret `PRODUCTION_DATABASE_URL`（Supavisor pooler 連線字串，與 `production-migrate.yml` 共用）；
     - variable `PRODUCTION_BACKUP_RECIPIENT_SHA256`：`ops/backup/keys/production-backup.agepub` 的 SHA-256，在 Git Bash／Linux／macOS 以 `git show origin/master:ops/backup/keys/production-backup.agepub | sha256sum` 自行計算（取前 64 個字元）。未設定或與檔案不符時備份一律拒絕，防止有人用 PR 偷換公鑰；
     - 確認手上有這把公鑰對應的 age 私鑰（`age-keygen -y <私鑰檔>` 的輸出要等於檔案中的 `age1…` 行），私鑰離線保管。沒有私鑰就無法還原，需開 PR 換公鑰並同步更新 variable。
     Production 的 Supabase 方案若仍是 Free（無受管備份），本步驟是唯一的備份來源；Pro 的設定見 `production-backup-restore-runbook.md` §A（O-4 的 Production 版本，費用由 owner 決定）。
  3. owner：Actions → `Production backup` → Run workflow（`master`）。觸發者要在 `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 名單上（2.1），沒有確認欄位。
- **在哪裡**：GitHub → Settings → Environments → `production`；GitHub → Actions → `Production backup`；Supabase Dashboard（若升級）。
- **驗收證據**：手動 Run workflow 一次成功，run ID 記入 receipt；用 `gh run view <id>` 確認 artifact 名稱為 `production-database-backup-<id>`，log 的 `PRODUCTION_BACKUP_ARCHIVE_SHA256` 與 artifact 內 `SHA256SUMS` 第一行相同；receipt 的 `dump.trigramOperatorSchema` 記錄 Production 的 `pg_trgm` 位置（F-074）；`contract` job 的契約測試通過。
- **回滾**：刪除 workflow 檔或 environment 的 secret／variable；備份 artifact 30 天後自動過期（只含密文）。不影響任何現有環境。

## S3　還原演練

- **誰做**：owner 授權並簽核；主對話整理收據。
- **在哪裡**：隔離環境，**絕不覆寫 Production**。依 `production-backup-restore-runbook.md` §B：
  1. 備份當下產生 §C 的帳務彙總快照並加密保存（S2 的 workflow 已在同一個 snapshot 自動產生 `production-aggregates-<run id>.txt.age`）。
  2. 還原到 loopback PostgreSQL 17 或獨立的 `restore-drill` Supabase 專案。
  3. 驗證結構與筆數、§C 彙總逐列一致、**加密欄位可讀**（需用對應版本的 `CSRF_SECRET`，只在 owner 授權的環境、以合成資料或 staging 備份做；Production 備份的解密驗證另行授權）。
  4. 記錄 RTO（初始目標 60 分鐘）到 §B 的 RTO 表格。
- **前置**：測試站的備份還原演練已併入 `staging-release-rehearsal.yml`（每次演練自己做備份、加解密、隔離還原與逐表比對，見 `docs/runbooks/release-rehearsal.md`；舊的 `staging-backup-recovery.yml` 已移除，`recoverability=PROVEN_ISOLATED` 不等於 migration 授權）。Production 用 S2 的 `Production backup` artifact，依 `docs/operations/production-backup-restore-runbook.md` §4 演練：下載並核對 `SHA256SUMS` → 解密 → 還原到隔離目標（可用 `ops/backup/Invoke-CelebrateDealRestoreDrill.ps1`，`-DryRun` 先、再 `-Execute -Confirmation RESTORE-TO-ISOLATED-TARGET`；或手動 `pg_restore`）→ 只拿 receipt 與解密後的彙總比對，不連 Production。`pg_trgm` 位置以 receipt 的 `dump.trigramOperatorSchema` 與 S1 查到的為準（`-TrigramExtensionSchema auto` 會依 archive DDL 處理）。
- **驗收證據**：RTO 表格有一列完整資料（結構一致、帳務彙總一致、加密欄位可讀三欄都是 PASS）、簽核者；把 `CSRF_SECRET` 版本代號對應到該份備份（只記代號）。GO-NO-GO §1 的 F-058、F-074 才能勾選。
- **回滾**：刪除隔離資料庫與暫存檔（§B 第 7 步）。

## S4　O-15：跨區決定

- **誰做**：owner。**在哪裡**：回覆「A」或「B」。
- **A（建議）**：把 Supabase 正式專案遷到東京（`ap-northeast-1`）。遷移本身等於一次完整的備份＋還原，所以排在 S3 通過之後；會換專案 ref、`DATABASE_URL`、`DIRECT_URL`、`PRODUCTION_DATABASE_URL`，並需要工程 PR 更新 `FIXED_PRODUCTION_REF` 與備份 workflow（見上方連動說明）。完成後 `DATABASE_REGION` 可留空（由 pooler 主機名稱推得 `ap-northeast-1`），與 `vercel.json` 的 `hnd1` 同區。
- **B**：Production 函式改設孟買 `bom1`。**只改 Vercel Dashboard 無效**，因為 `vercel.json` 的 `regions: ["hnd1"]` 會覆蓋；必須讓 Production 讀另一份設定檔。目前 `VERCEL_CONFIG_FILE` 只接受 `vercel.json`、`vercel.staging.json`（`src/lib/deployment-topology.ts`），所以 B 需要工程 PR（新增 Production 專用設定檔並加入白名單，或調整 `vercel.json` 並讓 staging 維持自己的檔），含測試。
- **驗收證據**：Vercel build log 的 preflight 出現 `[PASS] FUNCTION_REGION`、`[PASS] DATABASE_REGION`（`staging-production-env-vars.md` §6：Production 上線前 `DATABASE_REGION` 必須是 PASS）。
- **回滾**：A 的舊專案保留到新專案驗收後再處置（不得刪除）；B 還原設定檔 PR 即可。

## S5　填齊 Production 環境變數

- **誰做**：owner（所有值）；主對話只對照清單驗收。
- **在哪裡**：Vercel → `celebrate-deal` → Settings → Environment Variables → **Production** 環境；GitHub `production` environment 的 secret。逐項清單見 [production-env-checklist.md](production-env-checklist.md)。
- **重點**：逐項名稱與通過條件以 [production-env-checklist.md](production-env-checklist.md) 的「部署前檢查會失敗的項目（以 `src/lib/env.ts` 為準）」一節為準；該節列出的項目任何一項 `[FAIL]` 都會讓 Production build 中止。容易漏的有：`AFFILIATE_PAYOUTS_DISABLED`（必須明確設 `true` 或 `false`；上線初期設 `true`）、`LIVE_CHAT_INGRESS_SECRET`（Vercel 上只需設值）、`RATE_LIMIT_PROVIDER=upstash_redis` 加 `UPSTASH_REDIS_REST_URL`／`UPSTASH_REDIS_REST_TOKEN`、`NEXT_PUBLIC_POSTHOG_KEY`／`NEXT_PUBLIC_POSTHOG_HOST`、`PAYUNI_ENV=production` 與正式商店三件組、Resend 正式寄件網域、Sentry production、Turnstile 正式金鑰（O-26）、Cloudflare Stream 正式 token。`JOB_SECRET`、`CRON_SECRET`、`CSRF_SECRET` 三者互不相同，且都與 staging 不同（O-6(b)：Production 與 Preview 的 `JOB_SECRET` 必須不同）。**`REGISTRATION_MODE` 不要設定**（未設定＝邀請制）。
- **驗收證據**：S7 的 Production build log 中 `scripts/preflight.ts` 沒有任何 `[FAIL]`（build 在 preflight 失敗時直接中止）；清單每一項勾選。
- **回滾**：環境變數變更只對**之後的部署**生效，不影響現有舊部署；改錯就改回並重新部署。

## S6　套用 migration

- **誰做**：owner 親自按 Run workflow；或 owner 當次明確授權後由主對話按。觸發者要在名單上（`docs/runbooks/production-deploy-rollback.md` 2.1）。
- **在哪裡**：GitHub → Actions → `Production migrate` → Run workflow（branch 必須是 `master`，且 `github.ref_protected`）。
- **步驟**：
  1. 在 24 小時內再跑一次 S2 的備份 workflow。記下 `backup_run_id`（超過 24 小時為 `BACKUP_RUN_TOO_OLD`）。
  2. 先確認 staging 已套用同一批 migration（`staging-migrate.yml` 的 `status` 回「up to date」）。
  3. `mode=status`、`backup_run_id=<id>`（只讀，不用填確認字串）。輸出應只列出預期的 pending migration（Production 是 07-24 起的舊狀態，pending 會很多，含 `20261020090000_enable_rls_all_tables`、`20261021110100_payment_order_number_unique`、`20261021140200`／`140300`、`20261025120000_user_email_verified_at`，以及之後所有 migration）。
  4. 先做完下面「方案改價的部署前後檢查」的部署前部分。`mode=deploy`，同一個 `backup_run_id`，`confirm` 輸入確認字串（見 `docs/runbooks/production-deploy-rollback.md` 2.1）。腳本依序驗證 URL 與專案 ref → 驗證備份 run → `migrate status` → 歷史乾淨才 `migrate deploy`；連線固定 `lock_timeout=5s`、`statement_timeout=60s`、`sslmode=require`。
  5. `mode=status`。輸出應為 `Database schema is up to date!`。
- **方案改價的部署前後檢查（A22-01，`20261229100000_billing_plan_prices_and_emails`）**：這支 migration 會改價格與額度，並把商家的舊額度上限同步成新額度。四段都是唯讀 SQL，用唯讀連線執行，只記筆數與代碼。

  部署前（步驟 4 之前）：

  ```sql
  -- (1) 使用中的方案與影片儲存量
  SELECT p."code", s."vendorId", COALESCE(sum(v."estimatedMinutes"), 0) AS storage_minutes
  FROM "VendorSubscription" s
  JOIN "BillingPlan" p ON p."id" = s."planId"
  LEFT JOIN "Video" v ON v."vendorId" = s."vendorId"
  WHERE s."status" = 'active' AND p."code" IN ('starter', 'growth', 'team-pro', 'beta-growth')
  GROUP BY p."code", s."vendorId" ORDER BY p."code", s."vendorId";

  -- (2) 本月觀看已超過新上限的商家
  SELECT u."vendorId", p."code", c."watchSeconds" / 60 AS used_minutes, u."streamMinutesLimit"
  FROM "VendorUsageLimit" u
  JOIN "BillingPlan" p ON p."id" = u."billingPlanId"
  JOIN "StreamUsageMonthlyCounter" c ON c."vendorId" = u."vendorId"
   AND c."monthKey" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
  WHERE (p."code" IN ('growth', 'beta-growth') AND c."watchSeconds" > 60000 * 60)
     OR (p."code" = 'team-pro' AND c."watchSeconds" > 140000 * 60);

  -- (3) 還沒付款的月費帳單
  SELECT i."vendorId", i."monthKey", i."status", i."totalCents", s."lockedAt"
  FROM "Invoice" i
  LEFT JOIN "Settlement" s ON s."vendorId" = i."vendorId" AND s."monthKey" = i."monthKey"
  WHERE i."invoiceType" = 'monthly' AND i."status" IN ('issued', 'overdue');
  ```

  - (1) 是 0 列：沒有使用中的方案，(2) 不用查。有付費商家：**停下**，先由 owner 決定生效時間。還沒產生的月結整個月都用新價格與新額度；`team-pro` 儲存超過 6,000 分鐘的，當月會多出超量費。
  - (2) 有列：這些商家的直播會在 migration 套用後立刻停播，而且不會出現額度警示。先通知，或先人工調高上限（人工值不會被改掉），並避開直播時段。Production 第一次切換時還沒有 `StreamUsageMonthlyCounter` 表，出現 `relation ... does not exist` 是正常的，略過這段。
  - (3) 有列且 `lockedAt` 是空的：帳單金額不會變，但月結管理頁會列為「和最新計算不同」。要維持舊價就直接鎖定月結；按「產生月結」會把帳單改成新價。

  步驟 4 之後、S7 部署完成之前，**不要在 `/admin/vendor-features` 套用封測方案**：舊程式會建立舊額度（90,000 分鐘、寄信不限）的方案列，新程式之後會一直沿用。

  步驟 5 之後查一次，S7 部署完成後再查一次：

  ```sql
  -- (4) 方案的價格、額度與三項已取消的費用
  SELECT "code", "monthlyPriceCents", "includedStreamMinutes", "includedStorageMinutes", "includedEmails",
         "paymentServiceFeeCents", "transactionFeeRateBps", "affiliateManagementFeeCents"
  FROM "BillingPlan" WHERE "code" IN ('starter', 'growth', 'team-pro', 'beta-growth') ORDER BY "code";
  ```

  | code | 月費（分） | 觀看 | 儲存 | 寄信 | 三項費用 |
  |---|---|---|---|---|---|
  | `beta-growth` | 0 | 60000 | 3000 | 30000 | 0 |
  | `growth` | 798000 | 60000 | 3000 | 30000 | 0 |
  | `starter` | 298000 | 18000 | 1200 | 10000 | 0 |
  | `team-pro` | 1780000 | 140000 | 6000 | 60000 | 0 |

  `starter`、`growth`、`team-pro` 少任何一列，或數字不同：**停下，不要進 S7／S11**。這支 migration 只更新、不建立方案，缺的列要用上表的值另寫經審查的 forward migration（`production-database-runbook.md` §6.2）。沒有 `beta-growth` 是正常的，第一次套用封測方案時才會建立。
- **時段**：低流量；部署前用 `pg_stat_activity` 確認沒有長交易（guards runbook §1.2）。Production 目前不服務流量，風險低，但仍照做。
- **驗收證據**：第三次 `status` 的 run ID；Supabase SQL editor 唯讀查詢 `select count(*) from pg_tables where schemaname='public' and not rowsecurity` = 0；`BillingPlan` 三個方案存在（見 S0 G-0.5；Production 沒有 seed 路徑，缺的話要走經 PR 審查的 forward migration 或 owner 授權的受控 SQL，見 `production-database-runbook.md` §6.2）。
- **回滾**：
  - 失敗（P3009、`PRODUCTION_HISTORY_DIVERGED`、`55P03`、`57014`）：**停止，不要重跑 deploy**，依 `production-database-runbook.md` §5.2 的 SOP（確認物件不存在 → 處理原因 → `prisma migrate resolve --rolled-back <name>` → 重新備份 → 重新 `status`／`deploy`）。`resolve` 由 owner 在受控環境執行。
  - migration 已成功但後續出問題：**不做反向 migration**；優先 forward fix。破壞財務資料才從 migration 前的備份還原到新 Supabase 專案（`production-database-runbook.md` §8）。

## S7　部署含 #485 的 master（尚不公開）

- **誰做**：owner 親自觸發，或 owner 當次明確授權後由主對話觸發 workflow；`confirm` 欄位輸入確認字串（見 `docs/runbooks/production-deploy-rollback.md` 2.1）。目前沒有核准關卡。
- **在哪裡**：GitHub Actions → `Production deploy`（A12-01，`.github/workflows/production-deploy.yml`；操作細節與失敗代碼見 `docs/runbooks/production-deploy-rollback.md`）。`vercel.json` 的 `git.deploymentEnabled` 已關掉 `master` 的自動部署，Production 部署只由這個 workflow 建立。
- **前置（一次性，owner）**：repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS`（觸發者名單，只放 owner 帳號）已設定；`production` environment 設好 secret `VERCEL_PRODUCTION_DEPLOY_TOKEN` 與 variable `VERCEL_PRODUCTION_PROJECT_ID`；建議在 Vercel 關閉「自動把正式網域指向新的 Production 部署」（runbook 第 2 節 #4）。
- **做什麼**：
  1. 取 master 目前的 HEAD（須已含 `b5ccee8c`，且所有 migration 已在 S6 套用完畢）。
  2. Run workflow：branch `master`、`sha` 填完整 40 碼、**`alias_mode=skip`**。workflow 會：確認 commit 在受保護 master 且含 #485 → 唯讀確認這個 commit 的 migration 都已套用到正式庫（不是 `Database schema is up to date!` 就停，回 S6）→ 建 `production-deploy/<8 碼>` 分支 → 以「不自動指派網域」的方式（`autoAssignCustomDomains: false`，等同 CLI `--skip-domain`）建立 Production 部署、等到 READY，並確認新部署除了 Vercel 自己產生、受登入保護的網址以外沒有任何網域（有就以 `PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED` 停止）。`skip` 模式不碰正式網址。
  3. 部署完立刻從外部確認 `celebratedeal.carry-digital-nomad.in.net`、`celebrate-deal.vercel.app` 仍回 404、新部署網址仍在 Vercel Authentication 之後（403／302）。
  4. 部署前先確認 `20261208122000_vendor_password_hash_retired` 已在 S6 套用（`npm run db:migrate:status` 或 `_prisma_migrations` 唯讀查詢）。新程式建立商家時依賴這條 migration 加的欄位預設值；沒有它，只有「註冊／建立商家」會失敗（NOT NULL），其他頁面看起來都正常，一般 smoke 測不到（A7-07）。
  5. **避開進行中的直播**（A10-03）：Production 從 2026-07 版直接跳到不讀舊共用入場 cookie（`celebratedeal_live_viewer`／`celebratedeal_live_pass`）的版本，跳過了 #799 的回退期。照本 runbook 在 S11 之前沒有公開入口，不會有觀眾；但如果部署時已經有任何可連線的入口而且有直播在進行，頁面開著的觀眾會在下一次入場續期（最多 30 秒）被當成新觀眾重新入場：互動面板會顯示「連線已中斷」要他們重新整理，舊 session 多佔名額最多 90 秒（接近人數上限的場次可能暫時被拒），匿名觀眾的抽獎身分換新一次。所以這次部署要選在沒有直播進行的時段。
- **驗收證據**：run 的 Summary「正式站部署」結果 `DEPLOYED_ALIAS_SKIPPED`、部署 ID 與 commit（artifact `production-deploy-<run id>`）；`migration-check` 的 `PRODUCTION_DEPLOY_MIGRATIONS_UP_TO_DATE`；build log 的 preflight 全 PASS（含 `DATABASE_REGION`），沒有 `[FAIL]`；上述網址的外部探測結果；`20261208122000_vendor_password_hash_retired` 已套用的查詢結果（`migration-check` 通過即代表已套用）。
- **回滾**：這個部署還沒有任何 alias，刪除或不理會即可；不需要動 DNS。**絕不**把舊的 07-24 部署重新掛網域（`Production rollback` 也一律拒絕它）。

## S8　設定 Production 專屬根金鑰與衍生金鑰

**這一步最容易和「禁止輪替 `CSRF_SECRET`」混淆，請先讀這一段。**

- `staging-production-env-vars.md` §7 第 7 點「production 必做」：Production 的舊 build 曾有公開的 CSRF fingerprint oracle，且 Production 與 staging 是否共用根金鑰值不明，所以 Production 的所有衍生金鑰要視為可能外洩；**依用途改名對 Production 不夠**，服務任何人之前要由 owner 設一個新的、與 staging 不同的 `CSRF_SECRET`（至少 32 bytes 隨機值）。
- 同一節第 1、2 點禁止在**已有資料**的環境輪替或補設根金鑰。兩者不衝突的條件是：**Production 資料庫沒有任何需要保留的加密欄位、雜湊索引或 MFA**（§7 production 必做第 3 步）。這一步其實是「Production 服務第一個人之前的首次設定」，不是對運作中資料的輪替。
- **因此本步驟有一個前置 gate（S0 G-0.5）：owner 唯讀確認 Production 沒有需要保留的加密資料。若有，停止，改由 owner 與主對話另行決定；不得為了趕進度而換根金鑰。**
- 一旦 Production 開始服務（有資料）之後，`CSRF_SECRET` 永遠不再變動（程式已不再退回 `JOB_SECRET`）；後續需要換金鑰時，token 走 `DERIVED_KEY_ROTATIONS` 的「依用途輪替」，加密欄位走 `DATA_ENCRYPTION_KEYRING`（`docs/staging-production-env-vars.md` §8）。

**步驟**（依 §7 的順序）

1. 確認 S7 的部署沒有任何公開入口、所有舊部署仍無法公開連線。
2. owner 在 Vercel Production 環境設定新的 `CSRF_SECRET`（Claude 不輸入、不產生、不經手）；`JOB_SECRET` 若曾是退回用的根金鑰，一併由 owner 更換；`CRON_SECRET` 與前兩者都不同。
3. 重新部署 Production（再跑一次 `Production deploy`，`alias_mode=skip`，同一個或更新的 master commit），讓新值生效。記下新的部署 ID 與 Summary「新部署」那一行的**建立時間**，S11 要用。
3a. 這個部署驗收（S10）通過後，owner 在 GitHub `production` environment 設定 variable `PRODUCTION_ROLLBACK_NOT_BEFORE`＝上一步的建立時間（照抄 `…Z`）。從此 S7 的部署與所有更早的部署（帶的是舊根金鑰）都不能再被回滾或自動切回；沒設定時回滾與 `switch` 部署一律停止（`docs/runbooks/production-deploy-rollback.md` 第 1、2 節）。也可以在 Vercel 刪除 S7 的部署，作為雙重保險。
4. 在密碼管理器記錄「此日之後的備份對應新根金鑰」，舊備份對應舊根金鑰；金鑰與備份分開保管。
5. 既有衍生用途（`DERIVED_KEY_ROTATIONS` 內各個 `…:r2:…` 名稱，含 `csrf-hmac:r2:…`、`merchant-registration-invite:r2:…`、`merchant-email-verification:r2:…`）都由 Production 自己的新根金鑰衍生，因此自動與 staging 獨立；不需要改程式。舊用途的「舊鑰後備驗證」只服務過去簽發的 token，Production 從未服務過新 build，沒有這類 token。
- **驗收證據**：新部署的 `/api/admin/preflight`（Bearer，不貼值）回 `ok`，`CSRF_SECRET` 項為 pass；owner 回報「Production 的 `CSRF_SECRET` 與 staging 不同且已記錄備份對應」。
- **回滾**：新根金鑰一旦有資料寫入就不能退回舊值。若在公開前發現設定錯誤，在**尚未有資料寫入**時可重設；已有資料寫入後只能 forward fix。因此 S8 與 S9 之間不要建立任何真實帳號資料。

## S9　平台管理員重新登記 MFA

- **誰做**：owner 授權；operator 執行資料庫刪除；每位平台管理員本人重新登記。
- **在哪裡**：Production 資料庫（一次性受控 SQL）；部署網址的 `/mfa/setup`（用 Vercel 授權過的網址）。
- **為什麼**：換根金鑰後，舊 MFA secret 無法解密，管理員無法通過 `/mfa/verify`。目前沒有「管理員重設他人 MFA」的功能（`startMfaEnrollment` 遇到既有 factor 回 `mfa_exists`），所以要由 operator 在 owner 授權下刪除該使用者的 `UserMfaFactor` 與 `UserRecoveryCode` 列，再由本人到 `/mfa/setup` 重新註冊並保存新的復原碼（`admin-mfa-recovery-sop.md`、§7 第 6 點）。**必做**：刪除時在同一個交易內為每個帳號寫一筆 `action = 'mfa_admin_reset'`、`targetType = 'User'`、`targetId = <userId>` 的 `AuditLog`（範本見 `admin-mfa-recovery-sop.md` §5 第 5 步）；「客服變更登入 Email」工具靠它對剛移除 MFA 的帳號套用 7 天冷卻。
- **前置**：S0 G-0.5 的 `platform_admin` 清單；Production 是否已有可登入的平台管理員帳號（`prisma/seed.ts` 在遠端被守門擋住，首位管理員需 bootstrap 流程）——**待 owner 說明 Production 現有管理員帳號與初始密碼處理方式**。O-3 的「換掉 bootstrap 密碼」在 Production 也要做。
- **驗收證據**：每位管理員通過 `/mfa/verify` 並能進入 `/admin/finance`；`AuditLog` 有 MFA 登記紀錄；復原碼已由本人保存（不貼到任何地方）。
- **回滾**：被刪除的 MFA 資料無法還原（也不需要還原）；若本人無法登記，走 recovery SOP，由 operator 再次在 owner 授權下清除該使用者的 factor。

## S10　Smoke（仍不公開）

- **誰做**：主對話執行並記錄；owner 處理需要帳號的項目。
- **在哪裡**：S7／S8 的 Production 部署網址（在 Vercel Authentication 之後；主對話可透過 Vercel 連接器取得存取）。
- **項目與驗收**：

| 項目 | 通過標準 |
|---|---|
| `/api/health` | 200，回應 JSON 的 `ok` 為 `true`、`database` 為 `ok` |
| `/api/admin/preflight`（Bearer `JOB_SECRET`，不貼值） | `ok: true`、`all_passed: true`；`rateLimit` 不是 `memory`；Cloudflare 診斷 ready |
| 回應標頭 | `Strict-Transport-Security: max-age=63072000; includeSubDomains`、`X-Frame-Options: DENY`、CSP report-only 存在 |
| `/login`、`/register` | `/register` 顯示邀請制說明（`REGISTRATION_MODE` 未設定） |
| `/policies*` | 無占位字樣、營運者資料正確（O-9） |
| 平台管理員登入＋MFA | 能進後台；`/admin/merchant-invitations` 可用 |
| Resend | 寄一封測試信到受控信箱，SPF／DKIM／DMARC 通過（`SMOKE_TEST_EMAIL`） |
| Sentry | production 專案出現一筆測試事件，tag `environment=production` |
| PayUni | 路由存在（`HEAD /api/webhooks/payments` 回 405 並帶 `Allow: POST`）。**不做真實付款**，除非 owner 另行明確授權並採 `payuni-live-one-time-probe.md` 的受控流程 |
| 排程 | Production 目前沒有任何排程（`scheduled-jobs.yml` 只打 staging）。公開前要決定 Production 的排程來源，見 [scheduled-jobs-external-trigger.md](scheduled-jobs-external-trigger.md)；**`webhook-retry` 必須排進 Production 的排程**（G-0.2 已滿足；它釋放過期的庫存保留、重試失敗的付款通知）。Production 用 Cloudflare Worker 的 `--env production`（含停擺告警 ping），部署順序與驗收見 `ops/cloudflare/scheduled-jobs-worker/README.md` 的「Production 排程與停擺告警」 |
| `OPS_SMOKE_SECRET` | 獨立的維運 smoke 密鑰（已合併，`src/lib/ops-smoke-config.ts`），只開放 provider smoke 端點（寄測試信、分析與監控測試、Cloudflare Stream smoke），未設定時這些端點一律回 401。**Production 預設不設**，只在這一步需要跑這些端點時暫設，完成後移除；與 `JOB_SECRET`、`CRON_SECRET`、`CSRF_SECRET` 不同值，至少 32 字元。用法見 [production-env-checklist.md](production-env-checklist.md) H 節與 `docs/staging-production-env-vars.md` |

- **驗收證據**：`production-cutover-receipt` 的 smoke 表格（只寫通過／未通過與時間）。
- **回滾**：smoke 不改資料（除測試信與測試事件）。失敗就停在 S11 之前，修正後重做；不需要動 alias。

### S10 附加：帳務資料檢查（A20-11、A21，唯讀）

2026-12 的付款與月結改版（#917～#934）部署到有舊資料的正式庫後，在產生任何新月結之前依序做完。每一項都要 owner 當次授權；只輸出識別碼、月份與金額，不輸出買家資料。

| 順序 | 做什麼 | 有結果時 |
|---|---|---|
| 1 | S6 到 S7 完成之間**不要產生或鎖定月結**；部署後先重新產生草稿，再鎖定 | 舊草稿不會自動改成新算法 |
| 2 | 唯讀腳本 `scripts/settlement-missed-payments.ts`（A20-11）：找出月結鎖定後才入帳、沒撥給商家的付款 | 標示 `explained` 的用人工調整補到還沒鎖定的月份；其餘先由財務查清楚 |
| 3 | 同一商家同一個月有沒有兩張未作廢的月費帳單（下方 SQL；後台月結管理頁也會列出） | 財務決定作廢哪一張；開啟月結帳單功能之前要處理完 |
| 4 | [付款回呼手冊](payuni-payment-callback-runbook.md)〈A21-14 部署後檢查舊事件〉 | 照手冊逐筆核對 |
| 5 | 重新部署 Cloudflare 排程 Worker（`--env production`），每日工作才會包含 `/api/jobs/platform-referral-tiers`（A21-10） | 沒部署不影響金額，付款當下會補算；但等級頁面不會在月初自動更新 |

```sql
SELECT "vendorId", "monthKey", count(*) FROM "Invoice"
WHERE "invoiceType" = 'monthly' AND "status" <> 'void'
GROUP BY 1, 2 HAVING count(*) > 1;
```

- 開始收費前確認 `PAYMENT_RECONCILE_ENABLED=true` 真的生效：付款通知遺失、或通知缺少交易編號時，都要靠補單排程查明入帳。
- 退回舊版時：推薦折扣、換方案佣金與個別約定停用，新佣金一律 20%；不要使用舊版產生的匯款檔。

## S11　公開 alias

- **誰做**：owner。**在哪裡**：網域註冊商 Spaceship 的 DNS（把正式網域指向 Vercel；目前不經 Cloudflare 代理，O-7＝否，2026-11-23 確認）、Vercel → `celebrate-deal` → Domains。
- **前置（缺一不可）**：
  1. [subdomain-inventory.md](subdomain-inventory.md)（F-157）所有主機名的 HTTPS 與狀態由 owner 核對完畢；HSTS 是兩年且含 `includeSubDomains`，且瀏覽器會記住。
  2. S1～S10 全部有證據。
  3. O-26 Turnstile 正式金鑰已設定並實測；`REGISTRATION_MODE` 仍未設定。
  4. 邀請制：第一個邀請發出前確認跑的是含 #485 的版本（OWNER-ACTIONS O-25）。
  5. GO-NO-GO 的簽收表由 owner 簽 Go。
  6. **政策版本與生效日＝公開當天**（owner 2026-12-29）：上線當天開 PR，把 `src/lib/policy-publication.ts` 的 `version`、`effectiveDate`、`effectiveDateLabel` 改成當天（同步改寫死日期的測試；封測協議不動），合併後以 `Production deploy`（`alias_mode=skip`）重新部署，並重做 S10 的 smoke。之後各步驟提到的「S8 的部署」改以這個最新部署為準。公開前開 `/policies/privacy` 確認顯示當天日期。若公開日順延，日期要再改一次。
- **做什麼**：把正式網域（目前記錄的 `celebratedeal.carry-digital-nomad.in.net`；若改用其他正式網域，同步更新 `NEXT_PUBLIC_APP_URL`，它決定信件連結與 PayUni 的 `ReturnURL`／`NotifyURL`，以及 `scripts/production-deploy.mjs` 的 `PRODUCTION_ALIAS_HOST`）指向 **S8 的 Production 部署**。這一步（第一次公開）由 owner 在 Vercel 手動做，workflow 不做：`Production deploy` 的 `switch` 與 `Production rollback` 都要求正式網址已經存在。
- **注意**：S7、S8 都是「不自動指派網域」建立的部署，在 Promote 之前不會成為專案的「目前 Production 部署」（Current）；Current 很可能**仍是 07-24 的舊部署**。如果從專案的 Domains 頁面新增網域、讓 Vercel 自動指派，網域會掛到 Current，也就是 07-24 的舊 build，直接違反第 0 節不變條件 1。所以照下面的順序：
  1. 在 Vercel → `celebrate-deal` → Deployments 找到 **S8 的部署**（ID 對照 S8 的 Summary），按 **Promote to Production**；或在**該部署**的 Domains 頁面直接指派正式網域。不要從專案 Domains 頁面新增後讓 Vercel 自動指派。
  2. **DNS 生效（Spaceship 的 DNS 記錄指向 Vercel）之前**，先確認正式網址指向的部署 ID 等於 S8 的部署 ID，而不是 `dpl_no9wQ7yn22bPjia7PKThhPoEWM3h`：在 Vercel 該網域的頁面看它指向哪個部署，或由主對話以唯讀方式查 `/v4/aliases/<正式網址>` 的 `deploymentId`。不相符就停止，先把網域移除。
  3. Promote 也會把專案其他正式網域（例如 `celebrate-deal.vercel.app`）指向 S8；之後 workflow 只移動正式網址，那些網域不會跟著移動。建議同時把 `celebrate-deal.vercel.app` 從專案網域移除或改成轉址到正式網址（runbook 第 8 節）。
  4. 目前正式網域直接指向 Vercel、不經 Cloudflare，第一次例行 `switch` 之前不需要為 Cloudflare 挑戰檢查請求做任何設定（`docs/runbooks/production-deploy-rollback.md` 第 8 節「Cloudflare 擋檢查請求」只在日後改用 Cloudflare 代理時才適用）。
- **公開之後**：建立外部可用性監控（[uptime-monitoring.md](uptime-monitoring.md)）；例行部署用 `Production deploy`（`alias_mode=switch`，會先記下切換前的部署、檢查失敗自動切回）；程式回滾用 `Production rollback`（見 `docs/runbooks/production-deploy-rollback.md`）。
- **驗收證據**：正式網址指向的部署 ID＝S8 的部署 ID（上面第 2 步的截圖或查詢結果，**不是** `dpl_no9wQ7yn22bPjia7PKThhPoEWM3h`）；`PRODUCTION_ROLLBACK_NOT_BEFORE` 已設定（S8 第 3a 步）；外部以 HTTPS 開啟首頁、`/login`、`/register`；憑證有效；`x-vercel-id` 區域符合 S4 的決定；Turnstile 元件出現；GO-NO-GO §0 的 Production 列由主對話更新。
- **回滾**：移除該網域在 Vercel 的指派（網域回到 404），不涉及資料。**回滾只能退到「沒有公開入口」，不能退到舊 build。** 公開後若有兩個以上含 #485 的部署，也可以用 `Production rollback` 切到較早的那一個。
- 公開後第一週：每日看排程與 Sentry、`needs_manual_reconciliation` 筆數（`payuni-payment-callback-runbook.md` §3）。
- **開放真實結帳後的殘餘風險**（`g0-payment-gates-signoff-20261223.md` 第 3 節）：PayUni 已扣款、但本系統沒收到任何通知時，`webhook-retry` 會把交易轉成 `expired`，畫面看起來像已結束且沒有告警。建議正式開放結帳時同時開 `PAYMENT_RECONCILE_ENABLED`（D-9，owner 決定）；沒開的話，財務每天拿 PayUni 後台的已付款清單，比對本系統逾期（`expired`）與待付款（`pending`）的交易。
- 每輪看 `/api/jobs/webhook-retry` 的回應：`inventory.deferred` 連續大於 0（積壓）、`inventory.held` 持續增加（待人工對帳沒人處理）、`exhausted` 大於 0、`paymentPaidCatchup.skipped` 連續出現、HTTP 503。第一次啟用時 `payment_paid` 補跑可能一次處理一批 10 分鐘到 48 小時內的付款訂單（有冪等鍵，不會重複）。

---

## 2. 整體回滾速查

| 發生在 | 狀況 | 做法 |
|---|---|---|
| S2／S3 | 備份或演練失敗 | 停止；修備份；不得進 S6 |
| S6 | migration 失敗 | `production-database-runbook.md` §5.2；不做反向 migration |
| S6 後 | 資料被破壞 | 從 migration 前備份還原到**新** Supabase 專案，再換連線字串（需 owner 授權） |
| S7 | 部署有誤（`Production deploy`，`alias_mode=skip`） | 刪除或不理會該部署；沒有 alias，無需 DNS 變更 |
| S8 | 根金鑰設錯 | 尚無資料寫入時重設；有資料後只能 forward fix。重設後重新部署，並把 `PRODUCTION_ROLLBACK_NOT_BEFORE` 改成新部署的建立時間 |
| S10 | smoke 失敗 | 不進 S11 |
| S11 | 公開後出事 | 移除網域指派，回到無公開入口；事故走 `payment-refund-support-incident-sop.md` |
| S11 後 | 例行部署後新版有問題 | `Production rollback`，`target` 填部署 Summary 記下的切換前部署 ID（或 `previous`）；只換程式，資料庫不動（`docs/runbooks/production-deploy-rollback.md` 第 4、5 節） |

## 3. 需要 owner 補的資料（彙整）

1. A 或 B（O-15）。
2. Production 資料庫的唯讀查詢結果（S1、S0 G-0.5）：RLS 前置、重複訂單號、明文撥款帳號、`pg_trgm` schema、是否有需保留的加密資料、`platform_admin` 清單、`BillingPlan` 是否存在。
3. Production 的 Supabase 方案（Free 或 Pro）與備份方案（Pro 受管備份、PITR，或自管加密備份）。
4. GitHub environment 名稱（`production` 或 `Production`）：GitHub 不分大小寫，已確認是同一個（2026-12-23 複查），不需 owner 補。
5. 正式網域（沿用 `celebratedeal.carry-digital-nomad.in.net` 或新網域）與 Spaceship 的 DNS 清單（見子網域盤點）。
6. Production 現有平台管理員帳號的處置方式（S9）。
7. 是否授權 Production 開放真實付款（G-0.2、G-0.3 已於 2026-12-23 簽核，見 S0）。

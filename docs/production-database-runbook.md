# CelebrateDeal Production Database Runbook

最後更新：2026-10-21

## 1. 本次資料庫正式化狀態

CelebrateDeal 已從本機 SQLite migration 流程切換成正式 PostgreSQL / Supabase-first 流程。

已完成調整：

- `prisma/schema.prisma` datasource 改為 `postgresql`。
- `prisma/schema.prisma` 新增 `directUrl = env("DIRECT_URL")`。
- `prisma.config.ts` 的 migration datasource 優先使用 `DIRECT_URL`，再 fallback 到 `DATABASE_URL`。
- 舊 SQLite migrations 已歸檔到 `prisma/migrations_sqlite_archive/`。
- 新 PostgreSQL baseline migration 已建立在 `prisma/migrations/20260709090000_postgresql_baseline/`。
- `prisma/seed.ts` 已加入 production seed 保護。
- CI 已改為啟動 PostgreSQL service 後執行 migration 與測試。

SQLite 已完全移除：repo 不再追蹤任何 `dev.db`，歷史 SQLite migrations 只存在於 `prisma/migrations_sqlite_archive/` 供查閱，不得作為 production migrate 的來源。本機開發一律使用 PostgreSQL（見 §4）。

## 2. SQLite 相依點盤點（已完成，僅供查閱）

| 類型 | 位置 | 狀態 |
|---|---|---|
| Prisma provider | `prisma/schema.prisma` | 已為 `postgresql` |
| Prisma CLI fallback | `prisma.config.ts` | 已移除 `file:dev.db`；migration 連線只認 shell 注入的 `DIRECT_URL`／`DATABASE_URL`（F-065） |
| Migration lock | `prisma/migrations_sqlite_archive/migration_lock.toml` | 已歸檔 |
| SQLite migrations | `prisma/migrations_sqlite_archive/**` | 只供查閱 |

PostgreSQL 版本以 `.github/workflows/ci.yml` 與本機 Docker 的 `postgres:16-alpine` 為準；Supabase production／staging 專案的實際主版本請在 Supabase dashboard 的 Database settings 確認並記錄，升版前先在 staging 演練。

## 3. Supabase 連線變數

正式環境需要至少兩條資料庫連線字串。

```env
DATABASE_URL="postgresql://..."
DIRECT_URL="postgresql://..."
```

建議分工：

- `DATABASE_URL`：Next.js runtime 使用。部署到 Vercel 時建議使用 Supabase pooler 連線，避免 serverless 連線數暴衝。
- `DIRECT_URL`：Prisma migration 使用。建議使用 Supabase direct connection，或 Supabase 文件建議的 migration 專用連線。

注意事項：

- 不要把 `DATABASE_URL` 或 `DIRECT_URL` 設成 `NEXT_PUBLIC_*`。
- 不要把 Supabase service role key 當成資料庫連線字串。
- migration、月結、出款、webhook 對帳都會碰財務資料，production DB credential 必須放在 Vercel / GitHub Actions secrets，不可提交到 repo。
- 若未來改用 Supabase Data API 或 `supabase-js` 直接讀寫 public tables，需另外補 RLS 與 explicit grants。Supabase 2026-05-30 起新專案 public schema 新表不再預設暴露給 Data API。

## 4. 本機 PostgreSQL 開發流程

建議用 Docker 開一個本機 PostgreSQL。

```powershell
docker run --name celebratedeal-postgres `
  -e POSTGRES_USER=postgres `
  -e POSTGRES_PASSWORD=postgres `
  -e POSTGRES_DB=celebratedeal_dev `
  -p 54329:5432 `
  -d postgres:16-alpine
```

Migration 指令不讀 `.env*`，目標資料庫必須在 shell 內注入（F-065）。`prisma.config.ts` 會自動載入
`.env.local`，而 `vercel env pull` 預設就寫到那裡；wrapper 會把驗證過的 `DATABASE_URL` 與 `DIRECT_URL`
固定傳給 Prisma，避免 dotenv 事後補上遠端目標：

```powershell
$env:DATABASE_URL="postgresql://postgres:postgres@localhost:54329/celebratedeal_dev?schema=public"
$env:DIRECT_URL=$env:DATABASE_URL
```

第一次建立：

```powershell
npm run db:generate
npm run db:migrate:deploy
npm run db:seed
```

Migration 指令的目標防護（`scripts/db-migrate-guard.ts`）：

| 指令 | 實際執行 | 允許的目標 |
| --- | --- | --- |
| `npm run db:migrate` | `scripts/db-migrate-dev.ts` → `prisma migrate dev` | 只限 loopback（`localhost`／`127.0.0.1`／`::1`）上的 `celebratedeal_dev`／`_test`／`_e2e`／`_ci`／`_wp17_ci`／`_wp18_ci`；`DATABASE_URL` 與 `DIRECT_URL` 都必須通過 `assertLocalTestDatabase`。`migrate dev` 可能提示重設資料庫，因此沒有任何遠端例外。 |
| `npm run db:migrate:deploy` | `scripts/db-migrate-deploy.ts` → `prisma migrate deploy` | loopback disposable 資料庫；或同時設定 `ALLOW_REMOTE_MIGRATE_DEPLOY=1` 與已登記的 workflow 專用變數 `MIGRATE_DEPLOY_WORKFLOW`，且在該 workflow 的平台上執行。目前唯一登記的是 `vercel-staging-build`（須 `VERCEL=1`，由 `vercel.staging.json` 設定）。通用的 `GITHUB_ACTIONS`／`VERCEL` 標記本身不足以放行。 |

額外的 CLI 參數只接受白名單：`migrate dev` 只收 `--name`／`-n`、`--create-only`、`--skip-seed`、`--skip-generate`；
`migrate deploy` 不收任何參數，避免 `--schema`、`--config` 改寫已驗證的目標。

被拒絕時只輸出 `category=`（`missing`、`non-loopback`、`unsafe-database`、`remote-not-allowed`、
`remote-outside-workflow`、`argument-not-allowed`），不會印出 URL、主機、帳號或資料庫名稱。

**這是防誤用，不是權限控制。** 任何持有資料庫憑證的人都能直接執行 Prisma 繞過 wrapper；
真正的邊界是憑證只存在受保護的環境（GitHub Environment、Vercel 專案）裡。

若只想建立 production-safe 預設方案，不建立 demo vendor：

```powershell
$env:SEED_MODE="production-bootstrap"
npm run db:seed
```

## 5. Production Migration 策略

本專案目前不建議做「SQLite dev.db 直接搬到 production」。

正式 MVP 建議採用乾淨 PostgreSQL baseline：

1. 建立 Supabase production project。
2. 建立或確認 Prisma migration 專用 DB user。
3. 設定 production `DATABASE_URL` 與 `DIRECT_URL`。
4. 先在 staging Supabase project 跑完整 migration。
5. staging 通過 smoke test 後，再對 production 執行 migration。

Production migration 只能經 `.github/workflows/production-migrate.yml`（§5.1）執行。`npm run db:migrate:deploy`
的 wrapper 仍會拒絕任何 production 目標，不要在 shell 自行設定 `MIGRATE_DEPLOY_WORKFLOW` 繞過；
production workflow 使用自己的守門腳本 `scripts/production-migrate.mjs`，不經過該 wrapper。

Staging 由 `vercel.staging.json` 的 buildCommand 執行
`DIRECT_URL="${STAGING_DATABASE_URL:?...}" ALLOW_REMOTE_MIGRATE_DEPLOY=1 MIGRATE_DEPLOY_WORKFLOW=vercel-staging-build npm run db:migrate:deploy`：
`STAGING_DATABASE_URL` 未設定或為空時 build 直接失敗，不會退回 `DATABASE_URL`。
`.github/workflows/staging-migrate.yml` 仍走 `scripts/staging-migrate.mjs` 自己的 staging 守門。
實際上 `staging-auto-deploy.yml` 建立的部署沒有在 build 時套用 migration（2026-12-05～12-08 staging 落後 10 支），
所以自動部署在 `deploy` 之前另有 `migrate` job：用與 `staging-migrate.yml` 相同的 environment、secret、
守門測試與 `scripts/staging-migrate.mjs deploy`（同一個 concurrency group `fixed-staging-migration-apply`），
套用成功才部署；divergence、P3009 或套用失敗時整個 run 失敗、不部署。手動 `staging-migrate.yml` 只在失敗時才需要。
staging 套用失敗（P3018）後的恢復與下方 §5.2 相同，但第 5 步「標記為已回滾」在 staging 由主對話以
`staging-migrate.yml -f mode=resolve-rolled-back -f migration=<name> -f confirm=resolve-<name>` 執行，不需要本機連線字串
（細節見 `docs/launch/staging-auto-deploy.md`「migration 套用失敗後」）。含 `CONCURRENTLY` 的 migration 例外：
第 3 步的 INVALID 索引一律由 owner 以 SQL 刪除並由 owner 標記，主對話不得自行 resolve（腳本會以
`STAGING_RESOLVE_CONCURRENTLY_REQUIRES_OWNER` 拒絕）。

### 5.1 Production migrate workflow（F-064，D-41）

owner 決策 D-41：Production migration 由 owner 核准、經 workflow 執行，並且先備份。

**一次性設定（owner）**

1. GitHub → Settings → Environments 建立 `production`，並勾選只允許 protected branch（`master`）。required reviewers 在 Team 方案＋私人倉庫無法設定（2026-12-12 查證），改用 repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 觸發者名單＋確認字串（見 `docs/runbooks/production-deploy-rollback.md` 第 2 節 #0 與 2.1）。
2. 在 `production` environment 設定 secret `PRODUCTION_DATABASE_URL`：Supabase pooler 的 session 連線（`postgres.awigitueyqdqaqwbjdgu@aws-N-<region>.pooler.supabase.com`；6543 會自動改用 5432）。腳本只接受固定的 Production project ref，遇到 staging ref 會拒絕。
3. 建立 Production 備份 workflow：路徑固定為 `.github/workflows/production-backup.yml`（寫在 `scripts/production-migrate.mjs` 的 `PRODUCTION_BACKUP_WORKFLOW`，改動需經 PR 審查），只能備份固定的 Production 專案（不得有 target 之類的 input），成功時上傳名為 `production-database-backup-<run id>` 的 artifact。這個 workflow 已建立（`scripts/production-backup.mjs`）：同樣掛在 `production` environment，secret 只用 `PRODUCTION_DATABASE_URL`，另需 owner 設定 variable `PRODUCTION_BACKUP_RECIPIENT_SHA256`（公鑰檔的 SHA-256，未設定或不符就拒絕執行），artifact 只含 age 密文與不含資料的 receipt。觸發、核准、失敗代碼與還原演練見 `docs/operations/production-backup-restore-runbook.md`。沒有成功的備份 run 時，`deploy` 仍一律回 `BACKUP_RUN_*`、`BACKUP_JOB_NOT_SUCCESSFUL` 或 `BACKUP_ARTIFACT_MISSING`，不會連線資料庫。若 owner 改用 Supabase dashboard／PITR 備份，仍需由該 workflow 產生上述 artifact。

**每次部署**

1. 先在 staging 跑同一批 migration（`Staging migrate`），並依 `docs/operations/prisma-migration-guards-runbook.md` 完成各 migration 的唯讀前置查詢（例如 §4 重複訂單號、§6 撥款帳號明文列）。
2. 執行 Production 備份 workflow，記下成功的 run ID。備份必須在 24 小時內完成，否則 `BACKUP_RUN_TOO_OLD`。
3. owner（AI 代理只在 owner 當次明確授權後）：Actions → `Production migrate` → Run workflow（branch `master`）→ `mode=status`，`backup_run_id` 填上一步的 run ID，`confirm` 留空。目前沒有 environment reviewer 核准關卡；第一個 job `authorize` 會檢查發起與按下執行的帳號都在 repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 名單上（2026-12-16 owner 決定 N-1 (c)，規則與限制見 `docs/runbooks/production-deploy-rollback.md` 2.1），不符就在碰資料庫前停止。確認輸出只列出預期的 pending migration。
4. 同樣方式執行 `mode=deploy`，`confirm` 必須完整輸入 `套用正式站資料庫變更`（不符以 `PRODUCTION_DISPATCH_CONFIRM_MISMATCH` 停止，什麼都不會變）。腳本會依序：驗證 URL 與 project ref → 以 GitHub API 確認備份 run（固定的 Production 備份 workflow、同一 repository、`master` 上的 dispatch 或排程、`completed`／`conclusion=success`、24 小時內、`head_sha` 在 master 歷史上、`backup` job 成功、有未過期的 `production-database-backup-<run id>` artifact）→ `prisma migrate status` → 歷史一致才 `prisma migrate deploy`。連線固定 `lock_timeout=5s`、`statement_timeout=60s`、`sslmode=require`。
5. 部署後再跑一次 `mode=status`，應為 `Database schema is up to date!`。

輸出只有固定代碼與 Prisma 摘要行（migration 名稱、`PRISMA_ERROR Pxxxx`、SQLSTATE），不含主機、帳號或資料值。

**常見代碼**

| 代碼 | 意義 | 處理 |
|---|---|---|
| `BACKUP_RUN_ID_INVALID`／`BACKUP_RUN_NOT_FOUND`／`BACKUP_RUN_WRONG_WORKFLOW`／`BACKUP_RUN_WRONG_REPOSITORY`／`BACKUP_RUN_NOT_MASTER`／`BACKUP_RUN_NOT_SUCCESSFUL`／`BACKUP_RUN_TOO_OLD` | 備份 run 不是 24 小時內成功的 Production 備份 | 重新備份後用新的 run ID |
| `BACKUP_ARTIFACT_MISSING` | 該 run 沒有 `production-database-backup-<run id>` artifact，或已過期 | 確認備份 workflow 有上傳 artifact（見一次性設定第 3 點） |
| `PRODUCTION_PROJECT_MISMATCH`／`PRODUCTION_DATABASE_IS_STAGING` | secret 指向錯誤的專案 | 修正 environment secret |
| `PRODUCTION_HISTORY_DIVERGED` | 有失敗的 migration（P3009）或資料庫有本地不存在的 migration | 依下方 P3009 SOP |
| `PRODUCTION_STATUS_FAILED`／`PRODUCTION_DEPLOY_FAILED` | 連線或 migration 執行失敗 | 看 `PRISMA_ERROR`／SQLSTATE；`55P03` 是 `lock_timeout`、`57014` 是 `statement_timeout` |

### 5.2 Migration 失敗（P3009）與 `prisma migrate resolve` SOP

Prisma 把整份 `migration.sql` 以單一多語句查詢送出，PostgreSQL 會把它當成一個隱含交易：失敗時該 migration 的 DDL 會整個回滾，但 `_prisma_migrations` 會留下一筆 `finished_at IS NULL` 的失敗紀錄，之後每次 `deploy` 都回 **P3009**，直到人工標記。

1. **停止**：不要重跑 deploy、不要改 migration 檔（checksum 會不符，且 `migration-order-check` 禁止修改已合併的 migration）。
2. **判斷失敗原因**（唯讀）：從 workflow 輸出取得 `MIGRATION_FAILED <name>` 與 SQLSTATE／Prisma code；必要時由 owner 以唯讀連線查：

   ```sql
   SELECT migration_name, started_at, finished_at, rolled_back_at, applied_steps_count
     FROM "_prisma_migrations"
    WHERE finished_at IS NULL AND rolled_back_at IS NULL;
   ```

   常見原因：migration 內的 preflight `RAISE EXCEPTION`（資料不符合前提，例如重複訂單號、明文撥款帳號）、`lock_timeout`（55P03，熱表有長交易）、`statement_timeout`（57014，大表掃描）。
3. **確認資料庫狀態**：由於整個 migration 在交易內，失敗時物件應不存在。用唯讀查詢確認該 migration 建立的欄位／索引／constraint 確實不存在（例如 `SELECT conname FROM pg_constraint WHERE conname = '<名稱>'`）。若 migration 內有 `CREATE INDEX CONCURRENTLY` 等不能在交易內執行的語句（目前有 `20261119090000_form_submission_live_email_index`、`20261119110100_payment_transaction_payuni_reconcile_idx`、A6 的 `20261205120000`～`20261205120300` 四條、WO-D4 的 `20261206120000_email_delivery_provider_message_id_idx`、A7-02 的 `20261208120100_email_delivery_platform_recipient_hash_idx`，以及 A8-05 的 `20261209101000_email_delivery_vendor_status_sent_at_idx`、`20261209101100_audit_log_vendor_created_at_id_idx`、`20261209101200_live_chat_message_hidden_updated_at_idx` 三條，以及 A14-06 的 `20261214100000_commerce_order_vendor_created_at_id_idx`、`20261214100100_form_submission_form_created_at_id_idx` 兩條，後台首頁改版審查 m-1 的 `20261216110000_payment_transaction_source_live_paid_idx`，以及 A20-11 的 `20261224190100_payment_settlement_month_key_idx`），失敗時不會回滾，要逐一確認並清除殘留的 INVALID 索引：`SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;`，再以 `DROP INDEX CONCURRENTLY IF EXISTS "<索引名稱>";` 清掉（`IF NOT EXISTS` 的重跑會跳過同名的 INVALID 索引，不清就不會重建）。A13-03 的 `20261212130100_audit_log_vendor_created_at_idx_drop` 是反方向的 `DROP INDEX CONCURRENTLY IF EXISTS "AuditLog_vendorId_createdAt_idx"`：失敗時舊索引可能被標成 INVALID 或仍完整存在，兩種情況都不必手動清理索引，但要由 **owner 手動** `npx prisma migrate resolve --rolled-back 20261212130100_audit_log_vendor_created_at_idx_drop` 後重新部署（`IF EXISTS` 會把它刪掉；已刪掉時重跑是 no-op）。staging 的 `staging-migrate.yml` 自助 `resolve-rolled-back` 會拒絕任何含 `CONCURRENTLY` 的 migration（`STAGING_RESOLVE_CONCURRENTLY_REQUIRES_OWNER`，`DROP INDEX CONCURRENTLY` 也算），Production 的 `production-migrate.yml` 沒有 resolve 模式；owner resolve 前，該環境之後的部署都會被擋住。它前面的 preflight `20261212130000_audit_log_vendor_created_at_id_idx_preflight` 在新索引 `AuditLog_vendorId_createdAt_id_idx` 不存在、不是 `indisvalid`／`indisready` 或欄位不對時讓部署失敗，舊索引不會被刪；這時先修好新索引（`DROP INDEX CONCURRENTLY IF EXISTS "AuditLog_vendorId_createdAt_id_idx";` 後重建），再 resolve 該 preflight（不含 `CONCURRENTLY`，staging 可自助）後重新部署。部署前先唯讀確認 `SELECT indexrelid::regclass, indisvalid, indisready FROM pg_index WHERE indexrelid = '"AuditLog_vendorId_createdAt_id_idx"'::regclass;` 為 `true/true`。

   **`CREATE INDEX CONCURRENTLY` 的部署前與部署後檢查**（A8-05 審查 MINOR-2；部署連線固定 `lock_timeout=5s`、`statement_timeout=60s`）：
   - 部署前（唯讀）：查要建索引的表大小與列數，例如 `SELECT relname, pg_size_pretty(pg_relation_size(oid)), reltuples::bigint FROM pg_class WHERE relname IN ('EmailDelivery','AuditLog','LiveChatMessage');`。整個建立過程要掃表兩次，表越大越可能超過 60 秒（57014）。
   - 部署前（唯讀）：查是否有超過 5 秒的交易，`SELECT pid, now() - xact_start AS age, state FROM pg_stat_activity WHERE xact_start < now() - interval '5 seconds' ORDER BY xact_start;`。CIC 要取得 `SHARE UPDATE EXCLUSIVE`（會和 autovacuum／analyze 衝突），建立過程中還會等待整個資料庫裡比它舊的交易結束，任何一筆超過 5 秒都會讓它 55P03。有長交易就等它結束或換時段。
   - 選低流量時段部署；同一批有多條 CIC 時一條失敗就會停在那一條，其餘不會執行。
   - 部署後（唯讀）：`SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` 必須是空的。有列就依本步驟 `DROP INDEX CONCURRENTLY IF EXISTS` 後，第 5 步 `resolve --rolled-back` 再重跑；**不要跳過 DROP**：`IF NOT EXISTS` 會讓重跑「成功」但留下永遠不會被使用的 INVALID 索引。
4. **修正原因**：處理資料（依該 migration 的 runbook 段落，需 owner 授權）、或在低流量時段重試以避開鎖。
5. **標記為已回滾**（owner 在受控環境執行，指向 Production 的 `DIRECT_URL`）：

   ```bash
   npx prisma migrate resolve --rolled-back <migration_name>
   ```

   只在第 3 步確認物件**不存在**時使用。若確認 migration 的變更其實已完整套用（例如人工補做過），改用 `npx prisma migrate resolve --applied <migration_name>`，並在 PR 留下證據。不要直接 `UPDATE`／`DELETE` `_prisma_migrations`。
6. **重新部署**：重新備份 → `mode=status`（應只剩 pending，沒有 failed）→ `mode=deploy`。
7. 若是 migration SQL 本身有錯（不是資料或鎖的問題），由 owner 與 reviewer 一起決定，不得修改已合併的 migration 檔：做法是由 owner 以受控方式手動套用等效且正確的變更，再 `migrate resolve --applied <migration_name>`，差異以新的 forward migration 補齊。每批 migration 先在 staging 跑過，就是為了避免走到這一步。

### 5.3 大表變更規則

- 新增 CHECK／FK 一律先 `NOT VALID`，`VALIDATE CONSTRAINT` 放在**時間戳較晚的另一個 migration**。Prisma 把每個 migration 檔當成一個隱含交易，`ADD CONSTRAINT`、`DROP CONSTRAINT`、`ADD COLUMN` 取得的 ACCESS EXCLUSIVE 會持有到該檔 commit；同一個檔案裡的 VALIDATE 仍會在 ACCESS EXCLUSIVE 下掃整張表。獨立 migration 的 VALIDATE 只取 SHARE UPDATE EXCLUSIVE，不擋讀寫。
- 依資料內容可能失敗的 migration（例如 preflight `RAISE`）不要排在新程式必須用到的欄位之前；能在 migration 內安全修正資料的，改為修正並留下稽核紀錄，不要卡住整批部署。
- 先 `migrate deploy` 成功，才 promote 依賴新欄位的 app。
- 熱表（`CommerceOrder`、`FormSubmission`、`PaymentTransaction` 等）的索引改用 `CREATE INDEX CONCURRENTLY`，並放在**只含這一句**的獨立 migration（多語句的 migration 是隱含交易，`CONCURRENTLY` 不能在交易內執行；需先在 staging 演練）。這種檔案不能放下一條的交易層級 `lock_timeout`（`DO` 區塊或 `set_config` 會變成第二句），由部署 session 決定；`CONCURRENTLY` 只持 SHARE UPDATE EXCLUSIVE，等待期間不擋讀寫。Prisma `migrate deploy` 可套用單句 `CONCURRENTLY`（2026-11-19 loopback PG16 實測，第一個例子是 `20261119090000_form_submission_live_email_index`）。
- migration 內設定交易層級 `lock_timeout`（`SELECT pg_catalog.set_config('lock_timeout', '5s', true)`），並附唯讀 preflight 查詢與失敗時的 `migrate resolve` 指引。

Production 禁止：

- 禁止使用 `prisma db push`。
- 禁止對遠端資料庫執行 `npm run db:migrate`（`prisma migrate dev`）；wrapper 會拒絕，也不得改用 `npx prisma migrate dev` 繞過。
- 禁止直接修改 production DB schema。
- 禁止在 production 執行 demo seed。
- 禁止直接刪除欄位或資料表，除非先完成備份、相容部署與 rollback 計畫。

## 6. Production Seed Policy

`prisma/seed.ts` 只允許在 loopback 上的可拋棄資料庫執行：檔案開頭呼叫 `assertLocalTestDatabase("DATABASE_URL", ...)`，目標不是 loopback 的 `celebratedeal_*` 資料庫時一律拒絕，**包含 `SEED_MODE=production-bootstrap`**。

### 6.1 Demo seed

預設 `SEED_MODE=demo`，只用於本機與測試環境建立合成展示資料。這個模式會清空並重建 vendor、user、billing plan、payout batch、webhook event、audit log 等表，因此永遠不可對 staging 或 production 執行（守門也會擋下）。

### 6.2 Production 平台預設值（目前沒有可用的 seed 路徑）

`SEED_MODE=production-bootstrap` 只 upsert 預設 billing plans（`starter`、`growth`、`team-pro` 與不販售的 `beta-growth`），但因上述 loopback 守門，**無法直接對 production 執行**。若 production 需要這些方案，請使用經 PR 審查的 forward migration 或由 owner 授權的一次性受控 SQL 寫入，並留下非敏感的驗收紀錄；不要為了跑 seed 而放寬 `assertLocalTestDatabase`。`beta-growth`（封測方案）例外：平台管理員第一次在 `/admin/vendor-features` 套用時會自動建立，不需要先寫入。

第一個 platform admin 帳號需等正式 Auth／admin role matrix 定案後，再用獨立 bootstrap script 或後台安全流程建立。

## 7. Backup Policy

正式 MVP 上線前至少要做到：

- 依 Supabase organization plan 確認可用的 backup 形式，並留下非敏感驗收紀錄。Pro、Team、Enterprise 才有 dashboard daily backup；Free plan 必須用加密的站外 logical dump。
- **應用層加密金鑰必須隨備份一起管理**（F-031①）：資料庫內的 MFA secret、LINE 憑證、買家個資、私訊、交付網址等欄位以 `CSRF_SECRET`（無則 `JOB_SECRET`）衍生的金鑰加密，銀行帳號另用 `BANK_ACCOUNT_KEYRING_JSON`。備份檔不含這些金鑰，還原時缺金鑰會讓加密欄位全部不可讀。金鑰存放在與備份分開的密碼管理器，記錄各段備份對應的版本；`CSRF_SECRET` 禁止輪替。細節見 `docs/staging-production-env-vars.md` §7 與 `docs/production-backup-restore-runbook.md`。
- 每次 production migration 前建立可驗證的 backup。可用 dashboard backup 時記錄 restore point；否則建立 roles、schema、data 的 logical dump。CelebrateDeal 的 Prisma migration history 位於 `public._prisma_migrations`，已包含於 public data dump。
- 每次月結 lock settlement 前與每次建立 payout batch 前建立可驗證的 backup。
- 每週至少一次 restore drill 到隔離 staging / restore project，不得覆寫正在使用的 Staging。
- 依 [Staging 備份與還原演練 Runbook](./staging-backup-restore-drill-runbook.md) 執行，並保存 SHA-256 manifest、RTO 與驗收結果；不得保存 secret 或 customer data。

建議 RPO / RTO：

- RPO：24 小時內；月結與出款前需接近 0。
- RTO：MVP 初期 4 小時內；正式收費後目標 1 小時內。

必備抽查資料：

- `Vendor`
- `User`
- `VendorMember`
- `PaymentTransaction`
- `RefundRecord`
- `Settlement`
- `PayoutBatch`
- `PayoutItem`
- `WebhookEvent`
- `AuditLog`

## 8. Rollback Policy

資料庫 rollback 不能只依賴「反向 migration」。

建議策略：

1. 程式回滾只用 `Production rollback` workflow（見 `docs/runbooks/production-deploy-rollback.md` 第 4、5 節）；不要用 Vercel 介面的 Instant Rollback 或 Promote，它們會繞過 `PRODUCTION_ROLLBACK_NOT_BEFORE` 保護與觸發者名單。
2. DB migration 若已成功但 app 出錯，優先 forward fix 或 app rollback。
3. DB migration 若破壞財務資料，使用 migration 前 snapshot restore 到新 Supabase project。
4. restore 後更新 Vercel `DATABASE_URL` / `DIRECT_URL` 指向復原 DB。
5. Webhook 暫停或切 maintenance mode，避免 restore 期間重複入帳。
6. restore 後跑 reconciliation checks，確認 payment、refund、commission、settlement 一致。

禁止做法：

- 沒有備份就跑破壞性 migration。
- 直接在 production SQL editor 手動修 schema。
- 用 `db push` 覆蓋 production schema。
- 在 webhook 還持續進來時還原 DB，卻沒有暫停或重放策略。

## 9. Deployment 前 DB Checklist

- [ ] Supabase production project 已建立
- [ ] `DATABASE_URL` 已設定在 Vercel production
- [ ] `DIRECT_URL` 已設定在 Vercel production / GitHub Actions secrets
- [ ] `npm run db:migrate:status` 通過
- [ ] Staging 已執行 `npm run db:migrate:deploy`
- [ ] Production migration 前 snapshot 已完成
- [ ] Production 已執行 `npm run db:migrate:deploy`
- [ ] Production 不執行 demo seed（seed 守門也只允許 loopback 資料庫）
- [ ] Production billing plans 已由 forward migration 或 owner 授權的受控寫入建立（見 §6.2）
- [ ] 加密金鑰（`CSRF_SECRET`／`JOB_SECRET`、`BANK_ACCOUNT_KEYRING_JSON`）已與備份分開保存並記錄版本
- [ ] Smoke test 通過
- [ ] Backup restore drill 完成
- [ ] 備份形式與 organization plan 相符，且 backup / restore evidence 不含 secret 或 customer data
- [ ] Webhook retry / reconciliation 沒有異常

### 9.1 非 TWD 商品與交易盤點（唯讀，F-041）

平台的結帳、PayUni 交易、退款與月結只支援新台幣（TWD）。程式現在會拒絕非 TWD：
商品表單只送出 `TWD`、checkout 回 `422 UNSUPPORTED_CURRENCY`、PayUni 金額轉換拒絕非 TWD、
月結遇到非 TWD 交易會停止並回報 `unsupported_currency`。既有資料不用 migration 改寫，
上線前先在 staging／production 以唯讀連線執行下列查詢（需 owner 授權連線），結果為空才算通過：

```sql
-- 只讀：非 TWD 商品（含停用），供人工決定改價或下架
SELECT "vendorId", "id", "currency", "priceCents", "compareAtCents", "isActive"
FROM "Product"
WHERE "currency" <> 'TWD'
ORDER BY "vendorId", "id";

-- 只讀：非 TWD 付款交易（會讓該商家月結停止）
SELECT "vendorId", "currency", "status", COUNT(*) AS transactions, SUM("grossAmountCents") AS gross_cents
FROM "PaymentTransaction"
WHERE "currency" <> 'TWD'
GROUP BY "vendorId", "currency", "status"
ORDER BY "vendorId", "currency", "status";
```

也可以用唯讀腳本一次盤點所有含幣別的資料表（商品、付款交易、訂單、電子發票、購後折抵、課程分潤、自動化優惠券、聯盟結帳快照、平台推薦佣金，以及屬於非 TWD 交易的退款）。腳本在 `SET TRANSACTION READ ONLY` 快照內執行，只輸出 id、商家 id、幣別與筆數，不輸出買家資料或金額；不讀 `.env*`，`DATABASE_URL` 必須由已核准的工作階段注入（正式環境需 owner 授權連線）：

```bash
node --import tsx scripts/non-twd-currency-preflight.ts
# exit 0 = CLEAN；1 = NON_TWD_RECORDS_FOUND（上線前處理）；2 = 設定或連線失敗
```

結帳與 PayUni 拒絕非 TWD 時會寫 audit `checkout_unsupported_currency_refused`（`surface` 為 `checkout_product` 或 `payuni_checkout_session`）。

若有結果：非 TWD 商品由商家在後台重新以新台幣填價並勾選確認後儲存（表單會要求確認，不會自動換匯）；
非 TWD 交易需人工對帳後再產生月結，不可直接以 SQL 改幣別。月結也會在當月出現屬於非 TWD 交易的退款時停止。

### 9.1a 無法標記已付款的待出款聯盟月結（唯讀，F-052）

F-052 之後，聯盟出款要標記已付款，必須同時有已啟用的商家出款政策與已匯出的扣繳快照（且平台開關
`AFFILIATE_PAYOUTS_DISABLED` 不是 `true`）；舊的「未登記政策直接手動標記已付款」路徑已移除。部署前後以唯讀連線
統計仍是 `pending` 但不符合條件的 `AffiliatePayout`，供商家改走提領流程或作廢；結果只含商家 id、原因、筆數與金額合計：

```sql
BEGIN TRANSACTION READ ONLY;
WITH latest AS (
  SELECT DISTINCT ON ("payoutId") "payoutId", "status"
  FROM "AffiliateRemunerationSnapshot"
  ORDER BY "payoutId", "revision" DESC
)
SELECT p."vendorId",
       CASE WHEN COALESCE(pol."enabled", false) = false THEN 'no_enabled_policy'
            WHEN l."status" IS NULL THEN 'no_snapshot'
            ELSE 'snapshot_not_exported' END AS reason,
       COUNT(*) AS payouts,
       SUM(p."finalAmountCents") AS final_amount_cents
FROM "AffiliatePayout" p
LEFT JOIN "MerchantAffiliatePayoutPolicy" pol ON pol."vendorId" = p."vendorId"
LEFT JOIN latest l ON l."payoutId" = p."id"
WHERE p."status" = 'pending'
  AND (COALESCE(pol."enabled", false) = false OR l."status" IS DISTINCT FROM 'exported')
GROUP BY p."vendorId", reason
ORDER BY p."vendorId", reason;
ROLLBACK;
```

`no_enabled_policy`：商家需先開啟「團隊分銷與推廣夥伴」與「勞報單與稅務出款」模組並啟用提領政策；`no_snapshot`／
`snapshot_not_exported`：夥伴需取得報價並簽署、商家匯出後才能記錄付款。若商家其實已在系統外付款，不可用作廢處理
（作廢會沖回佣金並讓這期歸零），應補走提領流程後再標記已付款。不可直接以 SQL 改 `status`。

### 9.2 PayUni 退款事件 ID 變更前檢查（唯讀，PR #454 A-1）

舊式（非 UPP）退款通知現在以 provider 退款序號（`CloseNo`，其次 `RefundNo`）作為事件 ID；沒有序號的
退款通知不會自動入帳，而是建立 `needs_manual_reconciliation` 事件並告警。部署前確認沒有以舊 ID 卡住、
之後可能被 retry 重放的 PayUni 退款事件，結果為空才部署：

```sql
-- 只讀：仍可能被 webhook retry 重放的 PayUni 退款類事件
SELECT "id", "eventId", "eventType", "status", "retryCount", "createdAt"
FROM "WebhookEvent"
WHERE "provider" = 'payuni'
  AND "eventType" IN ('refunded', 'partially_refunded')
  AND "status" IN ('received', 'retrying', 'failed')
ORDER BY "createdAt";
```

若有結果，先人工對帳（比對 PayUni 後台退款紀錄與 `RefundRecord.providerEventId`）再決定是否處理，
不要直接 retry。部署後若退款通知與只帶 TradeNo 的既有退款無法區分，webhook 會以 `order_ambiguous` 失敗，
同樣交由財務人工對帳。

### 9.3 訂單學員識別鍵回填（F-175，部署後執行）

`CommerceOrder.automationCustomerKeyHash`（migration `20260908113000`）在修正前從未寫入：只透過結帳下單的買家無法
申請學員登入連結、學員中心看不到訂單、課程無法存取、付款通知與 CRM 找不到訂單。修正部署後新訂單會在建單時寫入，
既有訂單用 `scripts/backfill-order-customer-key-hash.ts` 回填。腳本不是 migration，不改 schema。

- 預設是唯讀 dry run：在記憶體解密買家 Email，只輸出各商家缺鍵筆數與分類（可回填、已去識別化、無法解密、Email 無效），
  不輸出 Email、姓名或 hash。
- 寫入需要 `--apply` 且 `BACKFILL_CONFIRM=BACKFILL_ORDER_CUSTOMER_KEY_HASH`。每筆以 `automationCustomerKeyHash IS NULL`、
  讀取時的買家加密信封與該訂單 `vendorId` 做 compare-and-swap：已有鍵不覆蓋；讀取後信封被換掉（例如同時有去識別化
  執行）的訂單不寫入、計為 `changed`；重跑不變、中斷後直接重跑即可續行。
- 需要目標環境的根密鑰（`CSRF_SECRET`，沒有時為 `JOB_SECRET`），由操作者注入；不讀 `.env*`。
- 分類的意義：
  - `unreadable`：信封解不開，通常代表注入的根密鑰不對（用錯密鑰時幾乎所有列都會落在這裡）。只要有一筆，`--apply`
    就拒絕；確認密鑰正確、只剩個別損毀列時才加 `--allow-unreadable`，這些列仍不會寫入。
  - `invalid`：信封解得開，但內容不是有效的買家聯絡資料（例如 Email 格式不合法）。這與密鑰無關，不擋 `--apply`、
    不寫入；數量非零時另行人工檢查那幾筆訂單。
  - `anonymized`：已由 `scripts/anonymize-customer.ts` 去識別化的訂單（以該腳本 export 的 `ANONYMIZED_EMAIL_PATTERN`
    判斷），略過，不會重新產生查詢鍵。
- `--write-ids <path>`（只能搭配 `--apply`）把本次實際寫入的訂單 id 逐行附加到檔案（只有 id，沒有 Email 或 hash），
  路徑不可寫時在任何寫入前就拒絕。撤回時只處理這份清單。

**已知限制：** 回填與新結帳只寫訂單上的查詢鍵。修正前，舊 `payment_paid` 自動化以 `checkoutIdentityHash` 當主體產生的
優惠券（`AutomationVoucherGrant`）與客戶標籤仍掛在那個 `checkoutIdentityHash` 上，不會自動搬到 `automationCustomerKeyHash`，
所以學員中心與 CRM 仍看不到這些舊優惠券與標籤；修正後的新付款事件才會以新鍵產生。若要搬移需另開工作評估。

步驟（先 staging、後 production）：

```bash
# 1. staging dry run，確認 unreadable = 0、computable 數字合理
DATABASE_URL=<staging> node --import tsx scripts/backfill-order-customer-key-hash.ts --target=staging
# 2. staging 寫入；結果 remainingComputable 應為 0，重跑 updated 應為 0
BACKFILL_CONFIRM=BACKFILL_ORDER_CUSTOMER_KEY_HASH DATABASE_URL=<staging> \
  node --import tsx scripts/backfill-order-customer-key-hash.ts --target=staging --apply --write-ids staging-order-key-ids.txt
# 3. 在 staging 以一筆回填訂單的買家 Email 申請學員登入連結，確認收到信並看到訂單與課程
# 4. production：dry run 也會解密買家資料，需 owner 明確授權後才設定核准值
BACKFILL_PRODUCTION_APPROVAL=OWNER_APPROVED_PRODUCTION_ORDER_KEY_BACKFILL DATABASE_URL=<production> \
  node --import tsx scripts/backfill-order-customer-key-hash.ts --target=production
BACKFILL_PRODUCTION_APPROVAL=OWNER_APPROVED_PRODUCTION_ORDER_KEY_BACKFILL \
BACKFILL_CONFIRM=BACKFILL_ORDER_CUSTOMER_KEY_HASH DATABASE_URL=<production> \
  node --import tsx scripts/backfill-order-customer-key-hash.ts --target=production --apply --write-ids production-order-key-ids.txt
```

可用 `--vendor-id <id>` 先只回填一個商家，`--batch-size <1-500>` 調整每頁筆數（預設 100）。
回填只新增查詢鍵，不改金額、狀態或 PII；若需撤回，只把 `--write-ids` 清單中的訂單 id 的該欄設回 `NULL`
（不要整表清空，修正後新結帳寫入的鍵不在清單內），即回到修正前的行為。

### 9.4 部署前已排入提醒的內容重算（A3-03，A2-13 部署後執行）

A2-13（#670）起，信件裡的收件人姓名一律經 `safeRecipientName`，像網址的姓名改用預設稱呼「你」。但信件在排入佇列時
就把主旨與內文加密存起來，寄送時不重新產生，所以 #670 部署前已排入、尚未寄出的開播提醒（`live_reminder`）與直播通知
（`before_live`／`during_live`）仍是舊內容，可能帶報名者自填的連結。`scripts/rerender-queued-reminder-content.ts`
把這些列的主旨與內文**原地**改成目前的寫法。腳本不是 migration，不改 schema。

- **範圍**：上述三種 trigger，狀態為：
  - `queued` 或 `failed`（還在等寄或等重試）；
  - `exhausted` 但商家還能在後台手動重送的列（`canManuallyRequeueEmailDelivery` 允許的錯誤代碼，也就是不是
    `provider_rejected`、`recipient_suppressed`、`config_superseded`、`verification_superseded`），以免之後手動重送時寄出舊內容。

  已寄出、寄送中、`superseded`、`suppressed` 與不能手動重送的 `exhausted` 不處理。不論哪種狀態，都只改內容、不改狀態。
  依商家逐一處理（vendorId 排序，每頁 `--batch-size` 筆）。
- **怎麼判斷要不要改**：重新讀這一列的原始資料（同商家的直播與商家名稱、這列自己的範本 `sourceTemplateId`、已驗證報名的
  姓名與指定場次、直播通知的規則），先確認這些資料算出的固定 id 仍等於這列的 id（範本、直播標題與網址代稱、時間、提前分鐘
  都沒變），否則計為 `stale`（來源屬於別的商家也一樣）。再用同一份資料、沿用這列原本的收件地址、寄件品牌與個人觀看連結
  （也試「沒有觀看連結」，對應 Q-17 前排入的列），算出兩種內容：#670 前的寫法（姓名原樣）與目前的寫法：
  - 等於目前的寫法 → `alreadySafe`，不寫（一般姓名兩種寫法相同，也落在這裡）。
  - 只等於 #670 前的寫法 → 要改，但下面三種情況仍不寫，各自計數：
    - `ambiguousAttempt`：之前的寄送可能已經送達 Resend（見下一段）。
    - `keyMismatch`：這列加密內容的 key id 與本次執行 `DATA_ENCRYPTION_KEYRING` 的啟用 key id 不同。代表執行環境的
      keyring 和伺服器不一致（或伺服器已輪替金鑰），寫入的內容伺服器可能解不開。
    - `unrenderable`：新內容超過主旨 200 字或內文 25,000 字的上限（例如姓名經 NFKC 展開後變長）。

    其餘計為 `needsRewrite`，`--apply` 時改成目前的寫法。
  - 兩種都不等於 → `unrecognized`，**不寫**。例如排入後商家改了名稱，或執行環境的 `NEXT_PUBLIC_APP_URL`、根密鑰、Node 的
    ICU 與排入時的伺服器不同。所以腳本只會替換它能完整重現的內容，而且新舊只差姓名那一段。
- **只改寫確定沒送達 Resend 的列**：重試沿用同一個 Idempotency-Key，Resend 對「同一個 key、不同內容」回 409，最後會變成
  `exhausted`。所以只有下列情況才改寫：沒有手動重送過（`manualRetryCount = 0`），而且還沒嘗試過寄送（`attemptCount = 0`），
  或只嘗試過一次、錯誤代碼是 `configuration`（Resend 設定缺漏，在送出 HTTP 請求前就失敗）。其他情況一律計為
  `ambiguousAttempt`。選這條規則的原因（依 `src/lib/email.ts` 與 `email-delivery.ts` 的錯誤代碼）：
  - `network`、`invalid_response`、`internal`、`stale_delivery_lease`：請求可能已經送達，甚至 Resend 已收下。
  - `provider_rejected`：資料列不保存 HTTP 狀態碼，5xx（可能已收下）與 429 無法分辨。
  - 資料列只保存最後一次的錯誤代碼，所以嘗試兩次以上時，無法證明較早的嘗試沒送達。
  - 手動重送會清掉錯誤代碼，也可能把次數歸零。

  實務上，可手動重送的 `exhausted` 列幾乎都嘗試過 5 次，所以會落在 `ambiguousAttempt`，只計數、不改寫。數量非零時，
  商家手動重送前要知道這些信仍是舊內容。
- **寫入方式（compare-and-set）**：每筆一個 `UPDATE`。條件是下列欄位都和讀到的值相同：id、`vendorId`、trigger、狀態、
  `attemptCount`、`manualRetryCount`、`lastErrorCode`、加密內容（`payloadEncryptedEnvelope`）與 `updatedAt`。只改
  `payloadEncryptedEnvelope`，並把 `updatedAt` 往後移（寄送端以 `updatedAt` 搶單，所以寫入前就讀到舊內容的寄送會搶單失敗，
  回 `claimed_elsewhere`，下一輪讀到新內容）。不改狀態、排程、嘗試次數、收件 hash 或 id。讀取後被寄出、被搶走、被取代或
  內容已變的列不寫，計為 `raced`（只有加密內容被換掉、`updatedAt` 沒變的也一樣）。
- **可以重跑**：改過的列下一次會是 `alreadySafe`，重跑不寫任何東西；中斷後直接重跑即可。單筆發生非預期錯誤時計為
  `rowError`，其他列照常處理，但整次執行的輸出 `status` 會是 `incomplete`、結束碼為 1，不會被當成成功。`rowError`
  非零時先查原因（例如連線中斷），修正後重跑。
- `NEXT_PUBLIC_APP_URL` 在讀任何資料前先用 `getCanonicalAppUrl` 驗證一次（不是絕對網址、不是 http/https、含帳密、
  Production 未用 https 都算），不通過就拒絕執行（`app-url-invalid`），不會變成每一列都是 `rowError`。
- 預設是唯讀 dry run（在記憶體解密分類）；寫入需要 `--apply` 且 `RERENDER_CONFIRM=RERENDER_QUEUED_REMINDER_CONTENT`。
- **密鑰與網址必須和目標環境的伺服器完全相同**，由操作者注入；不讀 `.env*`：
  - `NEXT_PUBLIC_APP_URL`：沒有時拒絕執行。
  - `CSRF_SECRET`：根密鑰，**沒有 `JOB_SECRET` 退路**（F-031）。
  - `DATA_ENCRYPTION_KEYRING`：與伺服器完全相同的 keyring（伺服器沒設就不要設）。格式錯誤時拒絕執行。
- **滾動部署期間不要跑**：舊版實例可能還在用 #670 前的寫法排入新的列。等舊版實例全部退場後再跑；如果已經跑過，退場後
  再跑一次即可（已改過的列不會重寫）。
- 輸出只有商家 id 與計數（`scanned`、`needsRewrite`、`rewritten`、`raced`、`alreadySafe`、`unrecognized`、`stale`、
  `unreadable`、`ambiguousAttempt`、`keyMismatch`、`unrenderable`、`rowError`），不輸出姓名、Email 或信件內容。
- **Production（含 dry run）需要 owner 明確授權**：dry run 也會解密收件 Email 與姓名。授權後才設定
  `RERENDER_PRODUCTION_APPROVAL=OWNER_APPROVED_PRODUCTION_REMINDER_RERENDER`。

步驟（先 staging、後 production）：

```bash
# 0. 先確認目標環境的部署已全部切到 #670 之後的版本（滾動部署的舊實例已退場）
# 1. staging dry run：status 應為 ok，rowError、unreadable、keyMismatch 應為 0；needsRewrite 是要改的筆數。unrecognized 若接近 scanned，
#    先查 NEXT_PUBLIC_APP_URL、CSRF_SECRET、DATA_ENCRYPTION_KEYRING 或 Node 版本是否與 staging 伺服器一致，不要寫入
DATABASE_URL=<staging> NEXT_PUBLIC_APP_URL=<staging 網址> \
CSRF_SECRET=<staging 的 CSRF_SECRET> DATA_ENCRYPTION_KEYRING=<staging 的 DATA_ENCRYPTION_KEYRING，未設定就省略> \
  node --import tsx scripts/rerender-queued-reminder-content.ts --target=staging
# 2. staging 寫入；needsRewrite = rewritten + raced（+ 寫入時發生的 rowError）
RERENDER_CONFIRM=RERENDER_QUEUED_REMINDER_CONTENT DATABASE_URL=<staging> NEXT_PUBLIC_APP_URL=<staging 網址> \
CSRF_SECRET=<staging 的 CSRF_SECRET> DATA_ENCRYPTION_KEYRING=<staging 的 DATA_ENCRYPTION_KEYRING，未設定就省略> \
  node --import tsx scripts/rerender-queued-reminder-content.ts --target=staging --apply
# 3. 再跑一次 dry run：needsRewrite 應為 0（raced 的列若仍在排程中，這次會再出現，重跑 --apply 即可）
# 4. production：dry run 也需要 owner 明確授權後才設定核准值
RERENDER_PRODUCTION_APPROVAL=OWNER_APPROVED_PRODUCTION_REMINDER_RERENDER DATABASE_URL=<production> NEXT_PUBLIC_APP_URL=<正式網址> \
CSRF_SECRET=<production 的 CSRF_SECRET> DATA_ENCRYPTION_KEYRING=<production 的 DATA_ENCRYPTION_KEYRING，未設定就省略> \
  node --import tsx scripts/rerender-queued-reminder-content.ts --target=production
RERENDER_PRODUCTION_APPROVAL=OWNER_APPROVED_PRODUCTION_REMINDER_RERENDER \
RERENDER_CONFIRM=RERENDER_QUEUED_REMINDER_CONTENT DATABASE_URL=<production> NEXT_PUBLIC_APP_URL=<正式網址> \
CSRF_SECRET=<production 的 CSRF_SECRET> DATA_ENCRYPTION_KEYRING=<production 的 DATA_ENCRYPTION_KEYRING，未設定就省略> \
  node --import tsx scripts/rerender-queued-reminder-content.ts --target=production --apply
```

可用 `--vendor-id <id>` 先只處理一個商家，`--batch-size <1-500>` 調整每頁筆數（預設 100）。

**已知限制：**

- `unrecognized`、`ambiguousAttempt`、`keyMismatch`、`unrenderable` 的列不會被改，仍帶舊內容寄出（例如排入後商家改了名稱）。
  數量非零時人工判斷是否在後台改設定，讓它們重新排入。**注意：**改設定重新排入時，會產生新的 id 與新的 Idempotency-Key
  （舊列標成 `superseded`），Resend 不會把它當成同一封信；如果舊列先前那次其實已經送達（例如 `ambiguousAttempt` 的列），
  收件人會收到第二封。
- 寫入後無法還原成舊內容（舊內容就是要移除的）。
- 腳本不改狀態與排程，所以不會讓任何提醒消失或多寄。
- 課後信與序列信不在範圍內。


### 9.5 部署月結規則變更期間的月結操作（A20-11）

適用於 staging 與 production 第一次部署 `20261224190000_payment_settlement_month_key` 與對應程式，以及之後把程式回滾到 A20-11 之前的情況。

1. 部署開始前通知平台財務：**部署期間不要產生或鎖定月結**，並避開每月 5 日起自動產生月結的排程（每日 01:22 台灣時間；只在 `SCHEDULED_JOBS_ENABLE_BILLING_CYCLE=true` 時執行，商家的帳單日預設是 5 日）。舊程式不認得 `PaymentTransaction.settlementMonthKey`，只會少算遲到的付款，不會重複算。
2. 確認 migration 完成、所有舊版本的實例都已退場。
3. **部署後，每一份還沒鎖定的草稿都先重新產生，再鎖定。** 部署前產生的草稿若金額已經不同，鎖定會回 `stale_settlement`，這是預期行為，重新產生即可；不要用其他方式繞過。
   - 有負餘額結轉的商家要從最早的未鎖定月份開始依序鎖定；順序不對會回 `carry_source_unlocked`，頁面會寫出要先鎖哪個月。
4. **每次部署完成後都要跑一次** `scripts/settlement-missed-payments.ts`（唯讀；正式站要 owner 授權）。新舊程式並行期間少算的付款只有它找得到，其中有些只會列出差額（`explained: false`），要逐筆查。結束碼不是 0 時，依 `docs/domain-workflows.md`「月結鎖定後才入帳的付款」處理四種清單，再恢復月結操作與排程。
5. 打開平台月結頁，看「有款項但還沒有月結」（收款，以及要扣回的退款與結轉）。第一次部署後，以前因為商家換方案或方案退款而沒有月結的月份會出現在這裡，請從最早的月份開始逐一產生即可；沒有方案的商家只會產生月結，不會多出帳單。
6. **第一次部署後，檢查有沒有「後面的月份已鎖定，前面有負餘額的月份還沒鎖定」的舊資料。** 新程式不會再產生這種組合（`carry_source_unlocked`），但部署前的鎖定沒有這個檢查。以下查詢唯讀，只列商家代號、月份、金額與狀態；正式站要 owner 授權：

   ```sql
   BEGIN TRANSACTION READ ONLY;
   SELECT c."vendorId", c."sourceMonthKey", c."targetMonthKey", c."amountCents",
          source."id" AS "sourceSettlementId", source."status" AS "sourceStatus"
   FROM "SettlementAdjustmentLedgerEntry" c
   JOIN "Settlement" target ON target."vendorId" = c."vendorId"
     AND target."monthKey" = c."targetMonthKey" AND target."lockedAt" IS NOT NULL
   LEFT JOIN "Settlement" source ON source."vendorId" = c."vendorId" AND source."monthKey" = c."sourceMonthKey"
   WHERE c."amountCents" <> 0 AND source."lockedAt" IS NULL
   ORDER BY c."vendorId", c."sourceMonthKey";
   ROLLBACK;
   ```

   0 列代表不用處理。每一列是一個月份（`sourceMonthKey`）的負餘額已經在 `targetMonthKey` 扣掉，但它自己還沒鎖定。從最早的月份開始：
   - 先重新產生 `sourceMonthKey` 的月結，成功就立刻鎖定，這一列就結束了。
   - 回 `carry_forward_target_locked` 代表那個月在被扣抵之後又有新的付款或退款。**不要**改已鎖定的月結，也不要改結轉金額（已經扣過一次，改了會重複扣或重複撥）。取得 owner 授權後，由工程人員把扣抵之後才入帳的那幾筆改記到 `targetMonthKey` 之後第一個未鎖定的月份（不是 `sourceMonthKey` 自己，改記到它等於沒改）：付款改 `PaymentTransaction.settlementMonthKey`，退款改 `RefundRecord.monthKey`。只改查清楚的那幾筆，並留下前後值。然後重新產生並鎖定 `sourceMonthKey`，再重新產生被改記的月份，那些錢會在那個月撥款或扣回。
   - 改記之後仍回 `carry_forward_target_locked`，代表差額另有原因（例如手續費更正），停下來由財務與工程一起查，不要繼續改資料。
7. 舊的漏付**不會**自動修好：舊的遲到佣金在下次鎖定時會自動移到未鎖定月份（A20-04），舊的遲到付款與卡住的講師出款要人工處理（同一份文件的「A20-11 之前漏掉的課程付款」）。

## 10. 參考資料

- Supabase Prisma guide: https://supabase.com/docs/guides/database/prisma
- Supabase changelog：public schema 新表不再預設暴露 Data API: https://supabase.com/changelog

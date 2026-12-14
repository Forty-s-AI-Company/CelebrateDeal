# 上線流程演練（測試站）Runbook

- 建立：2026-12-11（A11-01，對應審查報告 R-03／ENG-03／OPS-12）
- Workflow：`.github/workflows/staging-release-rehearsal.yml`（Actions 名稱「Staging release rehearsal」）
- 腳本：`scripts/staging-release-rehearsal.mjs`（備份還原、程式回滾演練）、`scripts/staging-rollback-compat.mjs`（回滾到較舊 commit 前的檢查，A13-01），其餘沿用 `scripts/staging-migrate.mjs`、`scripts/staging-auto-deploy.mjs`
- 舊程式相容登記：`prisma/rollback-compatibility.json`（哪些 migration 之後不能回滾到更舊的程式，見 4.1a）

## 這份文件在做什麼

正式站目前停在 2026-07 的版本。正式上線要走的「備份 → 更新資料庫 → 部署 → 驗證 → 回滾」從來沒有完整跑過，第一次跑就在正式站上風險最高。

這份 runbook 讓我們先在**測試站**用同一套步驟、同一批程式完整跑一次，記下每一步花多久、哪裡會卡，再排正式站切換。

演練**不會**：

- 碰正式站（沒有 `production` environment、沒有任何 `PRODUCTION_*` secret；部署與切換腳本只接受測試站專案）。
- 覆寫測試站資料庫：備份只「讀」測試站資料庫，還原是還原到一個用完就丟、連不上網路的臨時資料庫。
- 印出任何密碼、連線字串或資料內容：畫面上只有固定代碼、筆數、秒數、雜湊值與部署 ID。

## 1. 正式站上線步驟對照（現在用什麼、測試站怎麼演、缺什麼）

| # | 正式站步驟 | 正式站現在用什麼 | 測試站演練用什麼 | 兩邊一樣的部分 | 兩邊不一樣／目前的缺口 |
|---|---|---|---|---|---|
| 0 | 前置查詢 | owner 在 Supabase SQL editor 手動查（`docs/launch/production-cutover-runbook.md` S1） | `backup-restore` job 第一段自動查（唯讀） | 都查 `server_version_num`（要 ≥ 150000）、卡住的 migration 筆數、`pg_trgm`／`pgcrypto` 擴充所在位置 | 正式站另外要查的資料項目（重複訂單號、撥款帳號明文、帳務 CHECK 違規等，見 S1）仍是手動 |
| 1 | 備份 | `production-backup.yml` → `scripts/production-backup.mjs` | `backup-restore` job | **同一份**快照腳本（`SNAPSHOT_SCRIPT`）、同一個釘選的 PostgreSQL 17.10 映像、同一個 age 版本、同樣的 `pg_dump` 參數與帳務彙總查詢 | 加密金鑰不同：正式站加密給 owner 離線保管的金鑰；演練在 CI 裡臨時產生一把、用完即刪（CI 拿不到 owner 的私鑰）。演練不上傳密文，只上傳不含資料的收據 |
| 2 | 還原演練 | owner 在自己電腦用 `ops/backup/Invoke-CelebrateDealRestoreDrill.ps1` 還原到隔離資料庫 | `backup-restore` job 後半段：解密 → 還原到無網路的一次性容器 → 比對 | 都比對 migration 清單、各表筆數、帳務彙總 | 正式站要 owner 用私鑰解密（只有 owner 能做）；「加密欄位可讀」兩邊都還沒驗 |
| 3 | migration 狀態 | `production-migrate.yml` `mode=status` | `migrate` job「Migrate status before deploy」 | 同一套連線設定（`lock_timeout=5s`、`statement_timeout=60s`、強制 TLS）、同一套輸出過濾與 P3009 判斷 | 正式站會先用 GitHub API 檢查 `backup_run_id`（24 小時內、成功的 `Production backup`）；演練用「`migrate` 必須等 `backup-restore` 成功」代替，那道 GitHub API 檢查只有契約測試，第一次真的跑會是正式站 |
| 4 | 套用 migration | `production-migrate.yml` `mode=deploy` | `migrate` job「Migrate deploy」 | 同上 | 測試站平常已由自動部署套用到最新，所以演練多半是「沒有要套用的」；「172 個 migration 一次套到 07 月舊資料庫」只有正式站會遇到 |
| 5 | 再看一次狀態 | `production-migrate.yml` `mode=status` | `migrate` job「Migrate status after deploy must be up to date」 | 都必須看到 `Database schema is up to date!` | — |
| 6 | 部署 | `Production deploy` workflow（A12-01，`scripts/production-deploy.mjs deploy`）：先唯讀確認正式庫 migration 已是最新，再建 Production 部署（不自動掛網域）；`alias_mode=switch` 時切換固定網址並檢查，失敗自動切回 | `deploy` job（`scripts/staging-auto-deploy.mjs deploy`） | 都是「migration 先、程式後」；部署後都要確認新部署回應 `/api/health`；都先記下切換前的部署 | 測試站是 Preview＋固定網址、正式站是 Production 部署＋正式網址；正式站 `/api/health` 不回報部署身分，改以 Vercel 回讀的網址紀錄為準；正式站每次要 owner【核准】兩次（migration 狀態檢查、部署） |
| 7 | smoke | S10 清單手動 | `alias-drill` job：`/api/health`（資料庫 ok、commit 與部署正確）＋ `/login` 回 200 | `/api/health`、`/login` | 正式站 S10 還有管理員登入、寄信、Sentry、PayUni 路由等；測試站要更完整的話另跑 `staging-browser-smoke.yml`（見第 4 節） |
| 8 | 程式回滾 | `Production rollback` workflow（A12-01）：`target` 填部署 ID 或 `previous`，切換正式網址並檢查；公開前（S11 之前）仍是移除網域（切換手冊 §2） | `alias-drill` job：固定網址切回回滾目標 → smoke → 切回新部署 → smoke。回滾目標預設是上一個部署；觸發時填 `rollback_target_sha`（A13-01）就改成另外建置的那個較舊 master commit | 都是「資料庫不倒退、只把程式換回上一版」。要驗證「舊程式能在新 schema 上跑」，回滾目標必須是較舊的 commit、而且兩者之間有 migration：用 `rollback_target_sha` 指定（見第 3 節）。不填時，平常自動部署已把 master 部署好，上一個部署多半是同一個 commit，這時只驗證了切換機制與耗時（收據 `previousSameCommit` 會標示，見 4.5） | 正式站回滾只接受由 `Production deploy` 建立、含 #485 的部署，永遠不回 07-24 的舊部署；檢查失敗不自動切回（由人決定），測試站演練會切回新部署 |
| 9 | 資料庫回到備份 | 還原到**新的** Supabase 專案、換 `DATABASE_URL`／`DIRECT_URL`、暫停 webhook、對帳（`production-database-runbook.md` §8） | 只還原到一次性容器並比對，**不覆蓋**測試站資料庫 | 備份能不能完整還原、筆數與帳務是否一致 | 「換連線字串後服務恢復」與「暫停 webhook」兩邊都沒演練 |

## 2. 演練前準備

### 2.1 前置查詢：PostgreSQL 版本（必查）

`prisma/migrations/20261119150000_live_studio_draft_live_vendor_fk/migration.sql` 用到 PostgreSQL 15 才有的語法 `ON DELETE SET NULL ("liveId")`。資料庫低於 15 版時，這支 migration 會以 `A3-02 needs PostgreSQL 15+ …` 中止（P3018），之後所有 migration 都被 P3009 擋住。細節見 `docs/operations/prisma-migration-guards-runbook.md` §8。

```sql
SHOW server_version_num;
-- 或 SELECT current_setting('server_version_num');
```

- 結果 **≥ 150000** 才能繼續（例：`170006` 代表 17.6）。
- 測試站：演練的 `backup-restore` job 會自動查並印出 `REHEARSAL_SERVER_VERSION_NUM <數字>`，低於 150000 會以 `REHEARSAL_POSTGRES_TOO_OLD` 停止，不會備份也不會更新。
- 正式站：由 owner 在 Supabase SQL editor 用唯讀方式查，把數字記到第 6 節與 guards runbook §8 的表格。低於 150000 不要部署，先升級資料庫。

同一段自動前置查詢也會檢查：

- `_prisma_migrations` 裡 `finished_at IS NULL AND rolled_back_at IS NULL` 的筆數必須是 0（有的話 deploy 一定 P3009；以 `REHEARSAL_UNFINISHED_MIGRATION_PRESENT` 停止）。
- `pgcrypto`、`pg_trgm` 兩個擴充都在，且在 `public` 或 `extensions` schema（還原時要照原位置建立）。

### 2.2 一次性設定（都已存在，演練前確認即可）

| 項目 | 在哪裡 | 用途 |
|---|---|---|
| secret `STAGING_DATABASE_URL` | GitHub → Settings → Environments → `Preview – celebrate-deal-staging` | 備份（唯讀）與 migration |
| secret `VERCEL_STAGING_DEPLOY_TOKEN` | GitHub → Environments → `staging-auto-deploy` | 部署與固定網址切換 |
| master 分支保護仍有效 | GitHub → Settings → Branches | 所有 job 都要求 `github.ref_protected`；條件不成立時 job 會被「略過」而不是失敗，畫面看起來像沒事 |

### 2.3 什麼時候跑

- 倉庫是私人時，Actions 要計費。在主對話開「公開窗口」時再觸發（見 `.claude/skills/celebratedeal-ci-batch-window`）。
- 不要和合併 PR 同時進行：演練和「Staging auto deploy」用同一個排隊群組，而這個群組同一時間只保留一個「排隊中」的 run。
  - 演練跑的時候合併 PR：自動部署會排隊等演練跑完，沒問題。
  - 演練還在排隊時又有合併：排隊中的演練會被新的自動部署取代（被取消），之後重新觸發即可。
  - **觸發演練時已有自動部署在排隊**：那個自動部署會被演練取代（被取消）。演練成功的話，那次合併會由演練部署；但演練如果在部署之前就失敗（例如備份還原比對失敗），那次合併就**不會**部署到測試站。
- 觸發前檢查：「Staging auto deploy」所有還沒結束的 run 必須是 **0** 個才觸發。

```bash
gh run list --workflow staging-auto-deploy.yml --limit 20 --json status --jq '[.[] | select(.status != "completed")] | length'
```

  不要只查 `queued`／`in_progress`：被排隊群組擋住的 run 狀態是 `pending`（也可能是 `waiting`、`requested`），只查前兩種會漏掉，觸發後那個 run 一樣會被取消。這個指令把所有不是 `completed` 的狀態都算進去。

- 演練失敗而且 `deploy` job 沒有成功時：比對固定網址目前的 commit（`https://celebrate-deal-staging.carry-digital-nomad.in.net/api/health` 的 `deployment.commitSha`）和 master 最新 commit；不一致就到 Actions → Staging auto deploy → Run workflow（master）手動補部署。
- 避開測試站上正在進行的直播或封測示範：回滾演練期間，固定網址會有 1～3 分鐘指向上一個版本。這段時間打到固定網址的排程工作、其他 staging smoke（例如 `staging-browser-smoke.yml`）也會看到舊版本或 `/api/health` 的 commit 不符，不要同時跑。

## 3. 觸發

```bash
gh workflow run staging-release-rehearsal.yml --ref master
gh run list --workflow staging-release-rehearsal.yml --limit 1   # 取得 run id
gh run watch <run id>
```

部署目標永遠是固定的測試站。必須從 `master` 觸發，其他分支會整個略過。

預計總時間約 15～25 分鐘（大部分是 Vercel 建置）。

### 3.1 回滾到較舊的 commit（驗證「舊程式配新 schema」，A13-01）

只有一個選填的輸入 `rollback_target_sha`：

- **留空**（上面的指令）：和以前一樣，回滾目標是演練開始前固定網址指向的部署。
- **填一個較舊的 master commit**：演練會在備份與 migration 之前，先另外建置這個 commit 的測試站 Preview（不切固定網址，見 4.1b），部署完新版本後，回滾時把固定網址切到它，讓舊程式在已經套用新 migration 的資料庫上跑一次 smoke，再切回新版本。

```bash
gh workflow run staging-release-rehearsal.yml --ref master -f rollback_target_sha=<40 碼 commit>
```

怎麼選 commit（建議做法：**明確填寫**；演練不會自己猜）：

- 想驗證「最新一條 migration 之後，舊程式還能跑」：用最新一個帶 migration 的 master commit 的**上一個** commit。

  ```bash
  git fetch origin master
  git rev-parse "$(git log -1 --first-parent --format=%H origin/master -- prisma/migrations)^"
  ```

- 想模擬「正式站上一次部署的版本」：填那次部署的 commit（例如 `Staging auto deploy` 上一次成功 run 的 Summary 裡的 commit）。

限制（任何一項不符，`rollback-check` job 在備份、migration、部署**之前**就失敗，測試站沒有任何變更）：

- 必須是完整 40 碼、小寫的 commit SHA；分支名稱、tag、`refs/pull/...`、短 SHA 一律拒絕。**前後不要帶空白或換行**（從網頁複製時常多帶一個），否則會被當成格式錯誤（`not-40-hex`）。
- 必須是這次要部署的 master commit 的**祖先**，也是 `origin/master` 的祖先；不能是同一個 commit、比它新、或不在 master 上。
- 必須在 master 的 first-parent 歷史上，也就是 master 曾經指向過的 commit（`git log --first-parent origin/master` 列得出來）。早期用一般 merge 併進來的分支，中間的 commit 雖然也算祖先，但 master 從沒部署過它，會被拒絕（`not-first-parent`）。
- 2026-12-12 時，`#822`（`a71c7908`）之前的 commit 都會被擋下：`20261211100000` 登記為不相容（見 4.1a）。
- 兩者之間最多 40 條 migration（太舊的程式可能連 `/api/health` 的格式都不同）。
- 兩者之間的 migration 都要通過相容檢查（4.1a）。

回滾期間測試站固定網址會跑舊程式 1～3 分鐘：舊程式的排程與背景工作也會處理那段時間打到測試站的請求，可能改到測試站的合成資料（例如 `docs/codex-goal/PRISMA_INVARIANTS.md` 提到的「回滾到舊程式時，舊 worker 會把某些延遲步驟標成 cancelled」）。測試站只有合成資料，但不要在示範或直播時跑。

## 4. 每一步：預期看到什麼、失敗怎麼辦

`preflight`、`rollback-check`、`rollback-build`、`backup-restore`、`deploy`、`alias-drill` 會在 run 頁面的 Summary 寫繁中摘要；`migrate`、`rollback-ref`、`create-ref` 沒有摘要，看 job 的輸出即可。回滾目標檢查、備份與回滾三段另外上傳不含資料的收據（artifact `staging-release-rehearsal-rollback-check-<run id>`、`staging-release-rehearsal-backup-<run id>`、`staging-release-rehearsal-alias-<run id>`，保留 30 天）。失敗、逾時或被取消時也會上傳已產生的收據。

### 4.1 `preflight`（約 30 秒）

- 做什麼：確認部署 token 存在，取 master 目前最新的 commit，並確認它在受保護的 master 上。
- 預期：`STAGING_DEPLOY_PREFLIGHT_OK sha=<40 碼> ref=staging-deploy/<8 碼>`。
- 失敗：`BLOCKED_DEPLOY_TOKEN_MISSING` → 由 owner 補 token（`docs/launch/staging-auto-deploy.md`「owner 要做的事」）。其他代碼見同一份文件的失敗表。

### 4.1a `rollback-check`（約 30 秒；沒填 `rollback_target_sha` 時只記錄「未指定」）

- 做什麼：只讀 git 歷史，沒有任何 secret。確認回滾目標符合 3.1 的限制，列出它和這次要部署的 commit 之間新增的每一條 migration，逐條判斷舊程式能不能在套用後的 schema 上跑：

| 判斷 | 意思 | 結果 |
|---|---|---|
| `NOT_FLAGGED` | 沒有登記，自動偵測也沒有命中。偵測只是盡力而為，**不等於相容**：以登記檔為準 | 通過 |
| `REVIEWED_COMPATIBLE` | `prisma/rollback-compatibility.json` 登記為相容，或登記為「需要回滾目標已有某條 migration」而目標確實有 | 通過 |
| `BLOCKED_INCOMPATIBLE` | 登記為舊程式不相容 | **失敗** |
| `BLOCKED_REQUIRES` | 登記為需要某條較早的 migration，但回滾目標比它還舊（例如 `20261212100000` 需要目標已含 A9-02 的 `20261210101000`） | **失敗**：換一個較新的回滾目標 |
| `BLOCKED_UNREVIEWED` | 沒有登記，但自動偵測命中下列任一項 | **失敗**：交給工程審查後登記（見下） |

自動偵測的項目（行尾括號是 Summary 與輸出裡的代碼）：
- 刪除或改名：`DROP TABLE`／`DROP COLUMN`／`DROP TYPE`／`DROP SCHEMA`／`DROP CONSTRAINT`（`DROP_*`）、`TRUNCATE`、`RENAME`。
- 欄位規則改變：改欄位型別（`COLUMN_TYPE_CHANGE`）、`SET NOT NULL`、`DROP NOT NULL`（新程式寫進 NULL，舊程式讀到會出錯）、`DROP DEFAULT`（舊程式不帶這個欄位，寫入會失敗）、沒有 `DEFAULT` 的 NOT NULL 新欄位，含不寫 `COLUMN` 的 `ADD "x" … NOT NULL`（`ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT`）。
- 既有表多了限制：`ALTER TABLE` 既有表 `ADD CONSTRAINT`／`CHECK`／`UNIQUE`／`FOREIGN KEY`（`ADD_CONSTRAINT_EXISTING_TABLE`，寫在 `EXECUTE format('…')` 字串裡的也算），以及在既有表上 `CREATE UNIQUE INDEX`（`ADD_UNIQUE_INDEX_EXISTING_TABLE`）。同一支 migration 新建的表不算。
- `ALTER TYPE … ADD VALUE`（`ENUM_ADD_VALUE`：新程式寫入新的 enum 值，舊 Prisma Client 讀到會出錯）。
- 建立、取代、修改或刪除 trigger 或 function（`TRIGGER`、`FUNCTION`）。只做檢查的 `DO … RAISE EXCEPTION` 區塊不算。
- 刪除 unique 索引（`DROP_UNIQUE_INDEX`：舊程式的 `upsert`、`ON CONFLICT` 或靠 P2002 防重複的寫法會出錯或寫出重複資料）。名稱是歷史裡 `CREATE UNIQUE INDEX` 建的，或以 `_key` 結尾，就當成 unique。
- 權限與資料列安全（A14-04）：`REVOKE`（`REVOKE`：舊程式可能靠這個權限讀寫，包括經由 `PUBLIC` 取得的）、`FORCE ROW LEVEL SECURITY`（`FORCE_ROW_LEVEL_SECURITY`：程式用表擁有者連線，原本不受 policy 限制，FORCE 之後會被擋）、`CREATE`／`ALTER`／`DROP POLICY`（`POLICY`）。這三類只作用在同一支 migration 新建的表時不算（舊程式不會碰它不知道的表）。
- 會擋住刪除的外鍵（`FOREIGN_KEY_RESTRICT_EXISTING_TABLE`，A14-04）：`ON DELETE` 不是 `CASCADE` 的外鍵（`RESTRICT`、`NO ACTION`、沒寫，以及 `SET NULL`／`SET DEFAULT`：欄位是 NOT NULL，例如複合租戶鍵的 `vendorId`，或預設值不存在時一樣會失敗，偵測不逐欄判斷），指向**既有表**，或指向「會隨既有表的列被 `CASCADE` 刪掉的新表」（連鎖：例如新表 A 跟著 `Live` 刪，新表 B 以 RESTRICT 指向 A）。新程式把資料連上之後，舊程式刪既有表那一列會失敗。新表或既有表加的、`CREATE TABLE` 裡寫的、`ADD COLUMN … REFERENCES` 都算。
- 會擋住更新的外鍵（`FOREIGN_KEY_NO_UPDATE_CASCADE`，A15-05）：外鍵指向**既有表**、且參照欄位清單裡有 `id`、`vendorId` 以外的欄位（例如 `slug`、`customerKeyHash`、`primaryPaymentTransactionId`），而 `ON UPDATE` 不是 `CASCADE`（沒寫＝`NO ACTION`、`RESTRICT`、`SET NULL`、`SET DEFAULT`）。舊程式修改被參照的欄位時會得到 23503。只參照主鍵（沒寫欄位清單，或只有 `id`／`vendorId`）、指向同一支 migration 新建的表、或 `ON UPDATE CASCADE`（Prisma 預設）都不算。這是偏嚴的判斷：不確定欄位會不會被改就一律算命中；被擋下後確認該欄位實際不會被改，登記 `compatible` 並寫明。
- 既有表的 `SET DEFAULT`（`SET_DEFAULT`，A14-04）：不會報錯，但 Prisma Client 不送有 `@default` 的欄位，預設值改了，舊程式新建的資料就會寫入不同的值（例如是否公開、是否需審核）。新表自己的不算。
- 其他會讓舊程式找不到、用不了或少了保護的變更（A14-04）：`OWNER TO`、`REASSIGN`／`DROP OWNED`、建立／修改／刪除角色、`SET ROLE`、`SET SESSION AUTHORIZATION`（`OWNER_OR_ROLE_CHANGE`）；`ALTER … SET SCHEMA`（`SET_SCHEMA`）；rule，含 `ENABLE`／`DISABLE RULE`（`RULE`）；`ENABLE`／`DISABLE TRIGGER`（併入 `TRIGGER`：停用守門 trigger，例如退款金額上限、帳本只能新增，效果等同刪除）；刪除 sequence、view、domain、extension、collation 等（`DROP_OTHER_OBJECT`）；`ALTER SEQUENCE`／`VIEW`／`DOMAIN`／`EXTENSION`、`CREATE OR REPLACE VIEW`、`setval()`（`ALTER_OTHER_OBJECT`）；`ALTER CONSTRAINT`（`ALTER_CONSTRAINT`）；欄位 identity／generated 的新增、修改、移除，以及 `RESTART`、`SET INCREMENT`（`COLUMN_IDENTITY_OR_GENERATED`）。
- 看不出名稱的動態 SQL（A14-04）：用字串串接（`||`）、`quote_ident()` 或 `%s` 組出 DDL 的（`DYNAMIC_SQL_UNRESOLVED`）一律算。`format('… %I …')`、`%1$I` 這類佔位符當成既有表；解析不出名稱的 `ALTER TABLE`、`REFERENCES`、`CREATE UNIQUE INDEX`、`DROP INDEX` 也一律當成既有表或可能是 unique。
- 判斷「新建的表」時，`CREATE TABLE IF NOT EXISTS`（那張表可能早就存在）與 `TEMP` 表不算；有 schema 前綴的名稱（例如 `public."X"`）只對應用同一個前綴建立的表。

**刻意不偵測**：刪除非 unique 的索引（`DROP INDEX` 一般索引）。Prisma Client 從不指名索引，舊程式只會換一個查詢計畫，不會出錯（例如 A13-03 的 `20261212130100`，仍登記為 `compatible` 說明原因）。另外，新增表、可為 NULL 的新欄位、一般索引、資料修正也不偵測。以下也刻意不偵測（A14-04）：既有表 `ENABLE ROW LEVEL SECURITY`（程式以表擁有者連線、沒有 FORCE，`20261020090000` 已對全部表開啟）、`GRANT`、`VALIDATE CONSTRAINT`（`NOT VALID` 的限制本來就已經擋新的寫入）、新表自己的 `SET DEFAULT`。偵測看不出的不相容（例如舊程式寫入的值剛好違反新的 CHECK）要靠作者登記。

**已知限制**：偵測只看單一 migration 的 SQL 文字。連鎖刪除只追蹤同一支 migration 裡建的表；跨 migration 的連鎖（例如上一支建的表在這一支才被以 RESTRICT 指向）由「指向既有表」那一條涵蓋。`SET NULL` 不逐欄判斷是否 NOT NULL，所以可為 NULL 的單欄 `SET NULL` 也會被標出，審查後登記即可。

A14-04 加入上述偵測時，對全部 migration 重掃並與 master 版逐條比對：沒有任何一條少了代碼。2026-11-01 之後新命中的只有 `20261113150000_email_sequences` 與 `20261124100000_discount_codes`（新表的外鍵 `RESTRICT` 指向既有表），審查後登記為 `compatible`（舊程式沒有刪除那些既有表資料的路徑，原因寫在登記檔）；已登記但多了代碼的 6 條也逐一複核。最近 40 條 migration 的回滾窗口沒有因此多出 `BLOCKED_*`。

- 預期：`REHEARSAL_ROLLBACK_TARGET <40 碼>`、`REHEARSAL_ROLLBACK_MIGRATIONS_BETWEEN <數字>`、每條一行 `REHEARSAL_ROLLBACK_MIGRATION <名稱> <判斷> [語句]`，最後 `REHEARSAL_ROLLBACK_CHECK_PASS`。Summary 會列出每一條與登記說明。**兩者之間沒有 migration 時也會通過，但這次只驗到舊程式本身，沒有驗到新 schema**（Summary 會寫出來）。
- 失敗（後面所有 job 都不跑，測試站沒有任何變更）：

| 代碼 | 意思 | 怎麼辦 |
|---|---|---|
| `REHEARSAL_ROLLBACK_TARGET_INVALID not-40-hex`／`same-commit` | 不是完整 40 碼小寫 SHA，或就是這次要部署的 commit | 改填正確的 commit；要回滾到上一個部署就留空 |
| `REHEARSAL_ROLLBACK_TARGET_NOT_ON_MASTER unknown-commit`／`not-ancestor`／`not-first-parent` | commit 不存在，或不是 master 上比這次更舊的 commit（其他分支、fork、比 master 新），或是被一般 merge 併進來的分支中間 commit | 從 `git log --first-parent origin/master` 選 |
| `REHEARSAL_ROLLBACK_TARGET_TOO_FAR migrations=<數字>` | 中間超過 40 條 migration | 選較新的 commit |
| `REHEARSAL_ROLLBACK_SCHEMA_INCOMPATIBLE` | 上表有 `BLOCKED_*` | 看 Summary 是哪一條、為什麼；`BLOCKED_REQUIRES` 換較新的目標；`BLOCKED_UNREVIEWED` 交給工程 |
| `REHEARSAL_ROLLBACK_MIGRATION_HISTORY_CHANGED …` | 兩個 commit 之間有既有 migration 被改、刪或改名，或 `migration_lock.toml` 變了（違反只能往前） | 停止，交給工程 |
| `REHEARSAL_ROLLBACK_REGISTRY_MISSING`／`REHEARSAL_ROLLBACK_REGISTRY_INVALID <原因>` | 登記檔不存在或格式錯 | 交給工程修 `prisma/rollback-compatibility.json` |

- **登記方式（工程）**：新增 migration 時，若舊程式在它套用後會出錯（讀寫被刪或改名的欄位、寫入時沒帶新的必填欄位、被新 CHECK 擋），在 `prisma/rollback-compatibility.json` 加一筆 `incompatible`，或 `requires-target-migration`＋`requiresTargetMigration`（填「從哪一條 migration 的程式開始就能應付」）。自動偵測有命中、但舊程式其實不受影響的，審查後登記 `compatible` 並寫原因。登記檔從**這次要部署的 commit** 讀，所以登記要和 migration 同一個 PR 合併（不能改已合併的 migration SQL）。CI 會強制：`scripts/staging-rollback-compat.test.mjs` 要求 2026-11-01 之後每一條被偵測命中的 migration 都已登記，沒登記的 PR 過不了 `quality`。細節見 `docs/codex-goal/PRISMA_INVARIANTS.md`「2026-12-12 舊程式相容登記」。

### 4.1b `rollback-ref`、`rollback-build`（沒填 `rollback_target_sha` 時每一步都略過，job 照樣成功；有填時約 5～15 分鐘，最多 50 分鐘）

- 做什麼：在備份與 migration **之前**，先建立 `staging-deploy/<回滾目標前 8 碼>` 分支（已存在且指向同一個 commit 就沿用），再用和自動部署同一套防護建置回滾目標的 Preview：只能是測試站專案、確認 GitHub 部署紀錄與 master 來源，**不切固定網址**。
- 預期：`REHEARSAL_ROLLBACK_TARGET_BUILT dpl_… <host> <40 碼>`；這個部署就是 4.5 要回滾到的目標。
- 失敗：`REHEARSAL_ROLLBACK_BUILD_FAILED <代碼>`（代碼見 `docs/launch/staging-auto-deploy.md` 的失敗表，例如 `VERCEL_DEPLOY_NOT_READY`：舊 commit 用目前的測試站環境變數建置不起來，選較新的 commit）。後面的備份、migration、部署都不會跑，**測試站的程式、schema 和固定網址都沒有變**。

### 4.2 `backup-restore`（約 2～5 分鐘）

- 做什麼：前置查詢 → 用正式站同一份快照腳本備份測試站 → 臨時金鑰加密再解密 → 還原到一次性資料庫 → 比對。
- 預期（依序）：
  - `REHEARSAL_SERVER_VERSION_NUM 170006`（數字 ≥ 150000）
  - `REHEARSAL_UNFINISHED_MIGRATIONS 0`
  - `REHEARSAL_BACKUP_ARCHIVE_SHA256 <64 碼>`、`REHEARSAL_BACKUP_TOC_ENTRIES <數字>`、`REHEARSAL_BACKUP_MIGRATIONS_APPLIED <數字>`
  - `REHEARSAL_RESTORE_MIGRATIONS_MATCH true`、`REHEARSAL_RESTORE_TABLE_COUNTS_MATCH true`、`REHEARSAL_RESTORE_AGGREGATES_MATCH true`
  - `REHEARSAL_DURATION_SECONDS preflight=… backup=… encryptionRoundTrip=… restore=… verify=… total=…`
  - 最後一行 `REHEARSAL_BACKUP_RESTORE_PASS`
- 失敗時（這一步失敗，後面的 migration、部署、回滾都不會跑；測試站沒有任何變更）：

| 代碼 | 意思 | 怎麼辦 |
|---|---|---|
| `STAGING_PROJECT_MISMATCH` 等 `STAGING_*` | secret 不是固定的測試站專案或格式不允許 | 修 secret；腳本沒有連線 |
| `REHEARSAL_POSTGRES_TOO_OLD` | 資料庫低於 PostgreSQL 15 | 見 2.1；不要繼續 |
| `REHEARSAL_UNFINISHED_MIGRATION_PRESENT` | 有卡住的失敗 migration | 依 `docs/launch/staging-auto-deploy.md`「migration 套用失敗後」處理，再重跑演練 |
| `REHEARSAL_SOURCE_EXTENSIONS_UNSUPPORTED` | 擴充不在預期位置 | 交給工程確認（正式站備份收據的 `trigramOperatorSchema` 也要一起看） |
| `REHEARSAL_PREFLIGHT_FAILED <類別>`、`REHEARSAL_BACKUP_DUMP_FAILED <類別>` | 連線或 `pg_dump` 失敗；類別是 `AUTHENTICATION`、`NETWORK`、`TLS`、`LOCK_TIMEOUT`、`SNAPSHOT`、`PERMISSION` 等 | `SNAPSHOT` 代表 Supabase 連線池不支援匯出快照：**正式站備份也會一樣失敗**，要記下來交給工程；其他依類別檢查 secret 或稍後重跑 |
| `REHEARSAL_SOURCE_SNAPSHOT_INCOMPLETE` | 快照內的帳務彙總或比對查詢沒跑完 | 多半是正式站備份用的帳務彙總查詢與目前 schema 不符：**正式站備份會少一份彙總**，交給工程 |
| `REHEARSAL_RESTORE_FAILED <類別>` | 還原到一次性資料庫失敗（例如缺擴充、缺角色、缺函式） | 這正是正式站還原時會遇到的問題；記下類別交給工程，不要改測試站 |
| `REHEARSAL_RESTORE_MISMATCH`（前面有 `REHEARSAL_RESTORE_TABLE_MISMATCH <表名>`） | 還原後的筆數、migration 或帳務彙總和備份當下不同 | 備份不可信；停止演練，交給工程 |
| `REHEARSAL_AGE_UNAVAILABLE`、`REHEARSAL_IMAGE_UNVERIFIED`、`REHEARSAL_TMPFS_UNAVAILABLE` | runner 工具或映像不符 | 重跑一次；仍失敗交給工程（正式站備份用同一套工具，也會受影響） |

### 4.3 `migrate`（約 3～5 分鐘，含安裝）

- 做什麼：`status` → `deploy` → `status`，和正式站 `production-migrate.yml` 的順序一樣。
- 預期：第一次 status 列出 pending（或 `Database schema is up to date!`）；deploy 後列出套用的 migration 或 `No pending migrations to apply.`；最後一次 status **必須**是 `Database schema is up to date!`，否則這個 job 失敗。
- 失敗：代碼與處理方式和自動部署的 `migrate` job 完全相同，見 `docs/launch/staging-auto-deploy.md`「失敗或略過時」與「migration 套用失敗後」。失敗後不會部署；已成功套用的 migration 不會倒退（只能往前）。

### 4.4 `create-ref`、`deploy`（約 5～15 分鐘）

- 做什麼：和每次合併後的自動部署一樣，部署測試站 Preview，確認來源後把固定網址往前切到新部署。
- 預期：`STAGING_DEPLOY_DONE deployment=dpl_… url=https://celebrate-deal-staging-….vercel.app alias=https://celebrate-deal-staging.carry-digital-nomad.in.net previous=dpl_…`。沒填 `rollback_target_sha` 時，`previous` 就是下一步要回滾的目標；有填時回滾目標是 4.1b 建置的部署。
- 失敗或略過：見 `docs/launch/staging-auto-deploy.md` 的失敗表。若是「略過切換」（master 已前進或固定網址已較新），下一步會以 `REHEARSAL_DEPLOY_NOT_ALIASED` 失敗；等沒有新合併時重跑演練。

### 4.5 `alias-drill`（約 1～3 分鐘）

- 做什麼：
  1. 確認固定網址正指向剛部署的版本，對它做 smoke（`/api/health` 回報資料庫 ok、commit 與部署正確；`/login` 回 200）。
  2. **回滾**：把固定網址切回回滾目標（沒填 `rollback_target_sha` 時是上一個部署；有填時是 `deploy` 建置的較舊 commit），等 `/api/health` 回報那一版的 commit 與部署，再 smoke（`/api/health` 回報資料庫 ok、`/login` 回 200）。這一段的秒數就是「程式回滾要多久」；回滾到較舊 commit 時，這一步通過就代表「舊程式在新 schema 上能啟動、連得上資料庫、登入頁正常」。
  3. **切回**：把固定網址切回新部署，再 smoke。
  4. **結束前確認**（step「Make sure the fixed alias ends on this run's deployment」）：不論前面成功、失敗、逾時或被取消都會跑，可以重複執行。
     - 演練在「切回上一個部署」之前，會先在 runner 上留一個標記檔，固定網址回到新部署後才刪掉。
     - 有標記、而且固定網址停在回滾目標（上一個部署，或指定的較舊 commit 的建置）：切回新部署並確認。這對兩種回滾方式都一樣有效。
     - 有標記、但固定網址讀到的是新部署：等 15 秒再讀一次（演練可能在切換請求送出後才被中斷，請求晚一點才生效），還是新部署就結束。
     - 沒有標記：固定網址不管指向哪裡都不改，只記錄。所以演練期間如果有人在 Vercel 手動把固定網址切回上一個部署，這一步不會把它蓋掉。
     - 已經在新部署或在其他部署：不改。
- 演練 step 自己最多跑 15 分鐘，結束前確認 step 最多 14 分鐘，整個 job 40 分鐘，所以演練逾時後仍有時間把固定網址切回。
- 預期：
  - `REHEARSAL_ROLLBACK_MODE PREVIOUS_DEPLOYMENT`（沒填 `rollback_target_sha`）或 `OLDER_COMMIT`（有填；另有 `REHEARSAL_ROLLBACK_MIGRATIONS_BETWEEN <數字>`）。
  - `REHEARSAL_ROLLBACK_SAME_COMMIT true` 或 `false`。`true` 代表上一個部署和新部署是同一個 commit：這次只驗證了切換機制與耗時，**沒有**驗證「舊程式配新 schema」（Summary 也會用白話寫出來）。想真的驗到，用 3.1 的 `rollback_target_sha` 指定一個較舊、而且和現在之間有 migration 的 commit；Summary 會列出中間的 migration。（舊做法「取消自動部署、讓演練部署新 commit」不再需要。）
  - `REHEARSAL_SMOKE_NEW_PASS`、`REHEARSAL_ROLLBACK_PASS`、`REHEARSAL_ROLL_FORWARD_PASS`、`REHEARSAL_DURATION_SECONDS smokeNew=… rollback=… rollForward=… total=…`、最後 `REHEARSAL_ALIAS_DRILL_PASS`。
  - 結束前確認：`REHEARSAL_ALIAS_ALREADY_ON_NEW dpl_…`（正常情況）。
- 失敗：

| 代碼 | 意思 | 怎麼辦 |
|---|---|---|
| `REHEARSAL_DEPLOY_NOT_ALIASED` | 上一步沒有切換固定網址（被略過） | 等沒有新合併時重跑 |
| `REHEARSAL_NO_PREVIOUS_DEPLOYMENT` | 沒有可回滾的上一個部署 | 先讓自動部署至少跑過一次再演練 |
| `REHEARSAL_DEPLOYMENT_NOT_STAGING …`、`REHEARSAL_DEPLOYMENT_NOT_READY`、`REHEARSAL_PREVIOUS_NOT_ON_PROTECTED_MASTER` | 上一個部署不是測試站專案、不是由 `staging-deploy/*` 建立、沒建置成功或不在 master 上 | 固定網址沒有被動過；在 Vercel 檢查上一個部署 |
| `REHEARSAL_ROLLBACK_TARGET_NOT_BUILT`、`REHEARSAL_ROLLBACK_TARGET_INVALID`、`REHEARSAL_ROLLBACK_MIGRATIONS_INVALID` | 有填 `rollback_target_sha`，但前面 job 交過來的建置結果或清單不完整 | 固定網址沒有被動過；重跑演練，仍失敗交給工程 |
| `REHEARSAL_ROLLBACK_TARGET_NOT_ON_PROTECTED_MASTER …` | 回滾目標的 commit 經 GitHub 確認不在受保護的 master 上 | 固定網址沒有被動過；換一個 master 上的 commit |
| `REHEARSAL_ALIAS_NOT_ON_NEW_DEPLOYMENT` | 開始前固定網址已經不是新部署（有人手動切過） | 固定網址沒有被動過；確認狀況後重跑 |
| `REHEARSAL_ALIAS_ATTESTATION_FAILED …`、`REHEARSAL_SMOKE_PAGE_FAILED …` | 某個版本 smoke 失敗 | 腳本會自動切回新部署（看到 `REHEARSAL_ALIAS_RESTORED_TO_NEW`）。如果失敗的是回滾目標：`REHEARSAL_ROLLBACK_SAME_COMMIT false` 時，可能是「舊程式不能在新 schema 上跑」，**正式站的程式回滾也可能失敗**，要交給工程（找出是哪一條 migration 造成的，登記到 `prisma/rollback-compatibility.json`，見 4.1a）；`true` 時兩邊是同一份程式，比較可能是暫時性問題（Vercel、資料庫連線），先看 `/api/health` 再重跑 |
| `REHEARSAL_ALIAS_MOVE_FAILED …` | Vercel 拒絕切換或切換後讀回不符 | 不會印 `REHEARSAL_ROLLBACK_PASS`；腳本與結束前確認 step 會把固定網址切回新部署 |
| `REHEARSAL_ALIAS_RESTORE_FAILED`（演練 step 或結束前確認 step） | 自動切回也失敗，固定網址可能停在舊版（收據 `finalAlias: UNKNOWN`） | 立刻用 Actions → Staging auto deploy → Run workflow（master）重新部署，或在 Vercel 把 alias 手動指回 summary 列出的新部署 |
| run 被取消，或演練 step 逾時（畫面顯示 cancelled／timed out，可能沒有演練收據） | 演練在回滾途中被中斷 | 看「Make sure the fixed alias ends on this run's deployment」step：`REHEARSAL_ALIAS_RESTORED_TO_NEW` 或 `REHEARSAL_ALIAS_ALREADY_ON_NEW` 代表固定網址已在新部署，不用處理；這個 step 失敗或沒跑到時，照上一列手動處理 |
| `REHEARSAL_ALIAS_ON_OTHER_DEPLOYMENT dpl_…` | 結束前確認時，固定網址指向的既不是新部署也不是上一個部署 | 不是演練造成的；腳本不會動它。確認是誰切的，必要時手動補部署 |
| `REHEARSAL_ALIAS_ON_PREVIOUS_NOT_BY_DRILL dpl_…` | 固定網址在上一個部署，但 runner 上沒有演練的標記，代表不是演練切的（多半是有人手動回滾） | 腳本不會動它。先問清楚是誰、為什麼回滾；確定要恢復時再手動補部署 |
| `REHEARSAL_ALIAS_RECHECKED` | 有標記但固定網址讀到新部署，等了 15 秒又讀一次 | 正常的保護動作；看同一個 step 後面的結果代碼即可 |

### 4.6 想要更完整的畫面驗證（可選）

演練結束、固定網址回到新部署後，可以接著跑既有的瀏覽器 smoke（`<sha>`、`<host>` 取自 `deploy` job 的摘要）：

```bash
gh workflow run staging-browser-smoke.yml --ref master -f source_sha=<sha> -f deployment_host=<host> -f surface=fixed_alias
```

## 5. 這次演練「沒有」證明的事

| 項目 | 為什麼 | 什麼時候補 |
|---|---|---|
| owner 的離線私鑰能解開正式站備份 | CI 不能拿 owner 私鑰；演練用的是臨時金鑰 | 正式站 S3：owner 用 `Invoke-CelebrateDealRestoreDrill.ps1` 解密還原 |
| `production-migrate.yml` 的備份 run 檢查（`backup_run_id`） | 只寫死接受 `production-backup.yml` 的 run | 正式站 S6 第一次執行；失敗代碼見 `production-database-runbook.md` §5.1 |
| 「不掛網域」的 Production 部署與 Vercel Instant Rollback | 測試站專案只有 Preview 部署 | 正式站 S7（owner 授權） |
| 演練被中斷時，送出中的切換請求超過 15 秒才生效 | 結束前確認只會等 15 秒再讀一次；更晚才生效的切換不會被抓到。連按兩次取消（強制取消）時，結束前確認 step 也不會跑 | 已知限制：演練結束後看一次 `/api/health` 的 commit，不是新部署就照 4.5 手動處理 |
| 舊程式配新 schema（回滾時） | 只有回滾目標是較舊的 commit、且中間有 migration 時才驗得到；收據 `previousSameCommit: true` 時沒有驗到 | 觸發時填 `rollback_target_sha`（3.1）。即使通過，smoke 也只驗到「能啟動、連得上資料庫、登入頁正常」，舊程式寫入新 schema 的每條路徑（例如被新 CHECK 擋）不在 smoke 內，要靠 `prisma/rollback-compatibility.json` 的登記與審查 |
| 還原到新 Supabase 專案並換連線字串、暫停 webhook | 演練刻意不覆蓋測試站資料庫 | 另排；需要 owner 建立 restore-drill 專案 |
| 加密欄位（MFA、銀行帳號等）還原後可讀 | 需要對應的 `CSRF_SECRET`／金鑰，不能進 CI 輸出 | 正式站 S3 第三欄（owner 授權） |
| 172 個 migration 一次套到 07 月的舊資料庫 | 測試站一直是逐步套用 | 正式站 S6；若要事先演練，需要 owner 授權用正式站備份還原到隔離專案 |

## 6. 演練紀錄

每跑一次填一列（從 run 頁面的 Summary 抄，不貼任何連線字串或資料）。

| 日期 | run id | master commit | PG 版本（server_version_num） | 備份＋還原比對（秒） | migration（秒） | 部署（秒） | 程式回滾（秒） | 回滾目標同一個 commit？ | 切回（秒） | 總耗時 | 結果 | 執行者 | 備註 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-12 | 48857010377 | d80428b7 | 170006（PG 17） | 61（179 表、3,502 列、194 支 migration 全部一致） | 49（無待套用，`Database schema is up to date!`） | 88 | 4.9 | 是（同一個 commit，只驗證切換機制） | 1.1 | 約 4.5 分鐘 | PASS | Claude（主對話） | 第一次演練；alias-restore 判定已在新部署、未動作 |

欄位來源：備份＋還原比對、程式回滾、切回、回滾目標同一個 commit 取自 Summary 或收據（有填 `rollback_target_sha` 時，在「回滾目標同一個 commit？」寫「否，較舊 commit `<8 碼>`，中間 N 條 migration」）；migration、部署兩欄 Summary 沒有，抄 run 頁面上 `migrate`、`deploy` 兩個 job 的執行時間；總耗時是整個 run 的時間。

正式站前置查詢紀錄（owner 填）：

| 日期 | `server_version_num` | 卡住的 migration 筆數 | `pg_trgm` 位置 | 查詢者 |
|---|---|---|---|---|
| 2026-12-12 | 170012（PG 17） | 0 | 目前只有 `pgcrypto`（schema `extensions`）；`pg_trgm` 尚未建立，會由 migration `20260810051000` 建立 | owner |

## 7. 正式站切換：同樣步驟換成 production 時

順序完全照第 1 節；詳細操作在 `docs/launch/production-cutover-runbook.md`。標「owner」的每一項都要 owner 另外明確授權，主對話與工程代理不得代按。

| 步驟 | 正式站怎麼做 | 需要 owner 的地方 |
|---|---|---|
| 0 前置查詢 | Supabase SQL editor 唯讀查詢：本文 2.1 的 `server_version_num`（≥ 150000）＋切換手冊 S1 全部項目 | **owner**：只有 owner 能連正式資料庫；把數字回報給主對話 |
| 1 備份 | Actions → `Production backup` → Run workflow（master） | **owner**：`production` environment 的必要審核者按【核准】；確認 `PRODUCTION_DATABASE_URL`、`PRODUCTION_BACKUP_RECIPIENT_SHA256` 已設 |
| 2 還原演練 | 下載 artifact → 驗 `SHA256SUMS` → 用私鑰解密 → 還原到隔離資料庫 → 比對 → 記 RTO | **owner**：私鑰只在 owner 手上；簽核 RTO 表 |
| 3～5 migration | `Production migrate`：`mode=status` → `mode=deploy`（同一個 24 小時內的 `backup_run_id`）→ `mode=status` | **owner**：每次都要【核准】（共 3 次）；失敗時的 `prisma migrate resolve` 由 owner 在受控環境執行（目前沒有 workflow） |
| 6 部署 | Actions → `Production deploy`（`sha`＝master commit；第一次切換用 `alias_mode=skip`，公開後的例行部署用 `switch`）。詳見 `docs/runbooks/production-deploy-rollback.md` | **owner**：每次【核准】兩次（`migration-check`、`deploy`）；一次性設定 `VERCEL_PRODUCTION_DEPLOY_TOKEN`、`VERCEL_PRODUCTION_PROJECT_ID`，並建議關閉 Vercel 自動指派正式網域 |
| 7 smoke | 切換手冊 S10 清單 | owner 在場：管理員登入＋MFA、寄信、Sentry |
| 8 程式回滾（需要時） | Actions → `Production rollback`（`target`＝部署 Summary 記下的切換前部署 ID，或 `previous`）；公開前則直接移除網域 | **owner**：【核准】；S8 後設定 `PRODUCTION_ROLLBACK_NOT_BEFORE`（沒設時回滾一律停止）。workflow 拒絕 07-24 的舊部署、不含 #485 的部署，以及 S8 換金鑰前建的部署 |
| 9 資料庫回到備份（需要時） | 從 migration 前的備份還原到**新的** Supabase 專案 → 換 `DATABASE_URL`／`DIRECT_URL` → 暫停 webhook → 對帳 | **owner**：建立新專案、換正式環境變數、授權暫停 webhook |

和測試站演練相比，正式站的狀況（2026-12-12，A12-01 之後）：

1. ~~正式站部署與回滾沒有 workflow~~：已新增 `Production deploy`、`Production rollback`（A12-01），每次都有 owner 核准、Summary 與收據。**尚未在正式站實際跑過**，第一次執行（切換手冊 S7）時主對話與 owner 一起看每一步。
2. migration 失敗後的 `resolve --rolled-back` 仍沒有正式站 workflow，要 owner 在自己電腦用正式連線字串操作（仍是後續項目）。
3. ~~備份只有手動觸發~~：`Production backup` 加了每日 03:17（台灣時間）排程，預設關閉；owner 設定 repository variable `PRODUCTION_BACKUP_SCHEDULE_ENABLED=true` 才會跑，每次仍要【核准】。倉庫私人時每次執行都會用 Actions 分鐘（見 `docs/runbooks/production-deploy-rollback.md` 第 6 節）。

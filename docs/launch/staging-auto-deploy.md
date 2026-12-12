# 測試站自動部署（`staging-auto-deploy.yml`）

每次有 PR 合併進 `master`，GitHub Actions 會把 master 最新的 commit 部署到測試站 Vercel 專案 `celebrate-deal-staging`，
等部署 READY、確認來源可追溯後，把固定網址 `celebrate-deal-staging.carry-digital-nomad.in.net` 往前移到新部署。
正式專案 `celebrate-deal` 不會被部署；固定網址也不會被移回較舊的 commit。

## 為什麼需要這個 workflow

- repo 改為私人、方案是 GitHub Team。私人 repo 的 merge queue 需要 Enterprise，所以 ruleset 26150509 雖然還在，
  實際上不再產生 `gh-readonly-queue/*` 分支，PR 直接合併進 `master`。
- 以前測試站是 Vercel Git 整合部署 `gh-readonly-queue/*` 分支產生的；現在沒有這種分支，合併後測試站不會更新。
- `vercel.json` 關掉了 `master`、`ai/**`、`codex/**`、`claude/**`、`worktree-*` 的 Git 自動部署。`master` 是兩個
  Vercel 專案的 production branch，不能用它直接部署。

## 流程

workflow 有五個 job，同一時間只跑一個（`concurrency: staging-auto-deploy`，不中斷進行中的部署；排隊時 GitHub
只保留最新一筆，所以中間的 commit 會被略過，固定網址最後一定停在最新的 master）。

| job | 權限 | 做什麼 |
|---|---|---|
| `preflight` | `contents: read`；environment `staging-auto-deploy` | 先跑 `scripts/staging-auto-deploy.test.mjs`（此時還沒有任何 secret）；檢查 `VERCEL_STAGING_DEPLOY_TOKEN` 是否存在（只取「有／沒有」，不取值）；沒有就 **BLOCKED** 並在 run summary 寫出 owner 要做的事。有的話讀取**當下** master 最新的 commit、確認它在受保護 master 上，輸出給後面的 job；觸發這次的 commit 已經不是最新時，就改部署最新的那個 |
| `create-ref` | `contents: write`；沒有 Vercel token | 建立 `staging-deploy/<sha 前 8 碼>` 分支，指向 preflight 選的 commit。已存在且指向同一個 commit 時沿用，指向別的 commit 就失敗 |
| `migrate` | `contents: read`；environment `Preview – celebrate-deal-staging`；只有最後一步引用 `STAGING_DATABASE_URL`（同一個 job 較早執行的套件程式碼仍在信任範圍內，信任根是 lockfile 與 dependency review）；job 自己也檢查受保護 master | checkout preflight 選的 commit，照 `staging-migrate.yml` 的步驟（`npm ci --ignore-scripts`、預載 Prisma engine、`scripts/staging-migrate.test.mjs`）後跑 `node scripts/staging-migrate.mjs deploy`，把測試站資料庫的 pending migration 套用完（見下方「Migration」） |
| `deploy` | `contents: read`、`deployments: read`；environment `staging-auto-deploy` | 呼叫 Vercel `POST /v13/deployments`，等 READY，驗證來源，確認 alias 只會往前移，切 alias，再驗證 alias（見下） |
| `prune` | `contents: write`；沒有 Vercel token | 只保留最新 10 個 `staging-deploy/*` 分支（依 master 歷史排序，本次的一定保留；每次最多刪 25 個）。只刪名稱是 8 碼 hex 且等於所指 commit 前 8 碼的分支，其他形式的分支不碰，也不算進保留數 |

`deploy` 的步驟（`scripts/staging-auto-deploy.mjs`）：

1. 重新讀 master 最新 commit；已經不是要部署的這個（例如對舊 run 按了「Re-run failed jobs」，只重跑 deploy），
   就以 notice 略過，不建部署、不動 alias，由較新的那次執行負責。
2. 確認 `staging-deploy/<sha8>` 分支存在且指向這個 commit。
3. 送出固定的部署請求：

   ```json
   {"name":"celebrate-deal-staging","project":"prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn",
    "gitSource":{"type":"github","repoId":1293210288,"ref":"staging-deploy/<sha8>","sha":"<sha>"}}
   ```

   送出前 `assertStagingOnlyDeploymentRequest` 再檢查一次：網址固定為
   `https://api.vercel.com/v13/deployments?slug=a25814740s-projects`；body 只能有這三個欄位；`name` 必須是
   `celebrate-deal-staging`、`project` 必須是測試站的 project ID（`celebrate-deal` 直接拒絕）；有 `target` 欄位
   （含 `production`）就拒絕；ref 必須是 `staging-deploy/<sha 前 8 碼>`（`master` 等一律拒絕）。
   ref 不能用 `master`：那會變成測試站專案的 production 部署。指令列只接受一個已知的子命令，出現
   `--prod`、`--production`、`--target` 或任何多餘參數都拒絕。
4. 每 15 秒查一次部署，最多 40 分鐘；查詢遇到 429、5xx 或連線錯誤時在期限內退避重試。每次回應都檢查：
   `target` 必須是 `null`（`production` 立即停止）、project id 必須是 `prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn`、
   網址必須是 `celebrate-deal-staging-*.vercel.app`、`meta.githubCommitSha`／`gitSource.sha` 至少一個存在且等於
   這個 commit。這些檢查不過時，立即呼叫 Vercel 取消剛建立的部署（取消失敗只在錯誤訊息後附固定代碼）。
   `ERROR`／`CANCELED` 直接失敗，不動 alias。
5. 來源驗證（沿用 `scripts/secure-staging-runner.mjs`，不放寬）：`verifyDeployment` 要找到 `vercel[bot]` 在
   `Preview – celebrate-deal-staging` 建立、ref 為完整 sha、最新 success 指向新部署網址的 GitHub 部署紀錄
   （最多等 5 分鐘）；`verifyShaOnProtectedMaster` 確認 commit 在受保護 master 上。任何一項失敗都不切 alias。
6. alias 只往前移：
   - 再讀一次 master 最新 commit；build 期間 master 已前進，就不切 alias（部署留著，較新的執行會切到更新的）。
   - 讀 alias 目前指向的部署及其 commit（讀不到就失敗，不切）；用 GitHub compare API 確認這次的 commit 與它相同或
     在它之後（`ahead`）。alias 已經是較新的 commit（`behind`）就以 notice 略過；兩者分岔（`diverged`，例如有人
     手動把 alias 指到別的分支）就失敗，不切，交給人處理。
7. `POST /v2/deployments/<id>/aliases` 把固定網址指到新部署，再用 `GET /v4/aliases/<alias>` 確認 alias 的
   deploymentId 與 projectId 都正確（回讀同樣會退避重試）。
8. `verifyAliasAttestation`：對固定網址 `GET /api/health`，回應的 `commitSha` 與 `vercelUrl` 必須是這次的 commit
   與部署網址（最多等 3 分鐘）。

完成後 run summary 會列出部署 id、部署網址、固定網址、切換前 alias 指向的部署（回滾用），以及可以直接貼上的
browser smoke 指令：

```
gh workflow run staging-browser-smoke.yml --ref master -f source_sha=<sha> -f deployment_host=<host> -f surface=fixed_alias
```

log 只輸出固定代碼、部署 id 與網址；token 與 Vercel 的原始回應內容都不會出現在 log。

### Migration

原本以為測試站的 build 指令（`vercel.staging.json`）會在 build 前套用 migration，但這個 workflow 建立的部署實際上
沒有套用（2026-12-05～12-08 staging 落後 10 支，新程式讀到不存在的欄位）。所以 `deploy` 之前多了 `migrate` job：

- 重用手動 `staging-migrate.yml` 的同一套東西：environment `Preview – celebrate-deal-staging`、secret
  `STAGING_DATABASE_URL`、`scripts/staging-migrate.mjs`（固定 staging 專案 ref、session port 5432、`lock_timeout=5000`、
  `statement_timeout=60000`、log 只印固定代碼與允許的 Prisma 摘要行）。合約測試
  `scripts/staging-auto-deploy-workflow.test.mjs` 比對兩個 workflow 的步驟、environment 與 concurrency 必須一致。
- 先 migrate 再部署：本 repo 的慣例是 migration 先於程式、必須讓舊程式繼續可用（`docs/codex-goal/PRISMA_INVARIANTS.md`
  每支 migration 的「部署順序」），所以舊部署在新 schema 上照常運作，直到 alias 切到新部署。這只是慣例，workflow
  沒有強制；違反時舊程式會在新部署成功前出錯。`migrate` 成功但 `deploy` 失敗（429、build 失敗、lineage 逾時）時，
  staging 會停在「新 schema、舊程式」，直到下一次部署成功。
- checkout 的是 preflight 選的 commit（與要部署的相同），所以套用的 migration 清單就是要上線的那一版。
- 沒有 pending 時 Prisma 回「No pending migrations to apply.」，接著照常部署，行為與以前相同。
- 有 divergence（資料庫有本地沒有的 migration）、P3009（之前失敗的 migration 未處理）、status 查詢失敗或套用失敗
  時，`migrate` 失敗，`deploy` 不會執行，alias 留在舊部署。
- job 逾時 40 分鐘，大於腳本兩次 Prisma 呼叫（status、deploy）各 15 分鐘的上限，讓腳本自己的逾時先觸發。
- 與 `staging-migrate.yml`、`staging-migration-apply.yml`、`staging-ledger-remediation.yml` 共用 concurrency group
  `fixed-staging-migration-apply`，同一時間只有一個 job 改 staging schema。但要注意兩件事：
  - GitHub 每個 group 只保留一筆排隊中的 job，新排進來的會**取消**較舊的那筆，雙向都會發生：自動部署的 `migrate`
    排隊時，會無聲取消正在排隊的手動 `staging-migrate`／`staging-migration-apply`／`staging-ledger-remediation`；
    反過來自動部署的 `migrate` 被取消時，`deploy` 不會執行，之後用 Run workflow 重跑。手動作業被取消時，run 會顯示
    cancelled，要重新觸發。
  - group 只保證不會同時執行，不保證多步驟作業不被插入。例如 ledger remediation 的 `inspect` → `resolve-rolled-back`
    → `apply-fix` → `deploy`，或下面的「resolve 後重跑」：中間如果有 PR 合併，自動部署的 `migrate` 會立刻重套剛被標成
    rolled back 的 migration，資料還沒修好就會再失敗一次。**多步驟 remediation 進行中不要合併 PR**（CI 批次窗口也一樣）。

`vercel.staging.json` 的 buildCommand 保留不動。它很可能根本沒被這條路徑使用（Vercel 用 API 建立的部署預設只讀
`vercel.json`），尚未從 Vercel 專案設定確認。若 build 時真的有跑，它看到的是已套用完成的資料庫，不會再做事；但它
不在上述 concurrency group 裡。

### migration 套用失敗後（P3018，含 lock_timeout 55P03、statement_timeout 57014）

Prisma 會把失敗的 migration 記在 `_prisma_migrations`（`finished_at` 為空）。之後每一次 status 都會列出它，
`migrate` job 回 `STAGING_RESOLVE_REQUIRED`、`STAGING_HISTORY_DIVERGED`，**直接重跑一定失敗，之後每一次合併的
staging 部署也都會被擋住**，直到把它標成已回滾。步驟與 `docs/production-database-runbook.md` §5.2、
`docs/operations/prisma-migration-guards-runbook.md`、`docs/codex-goal/PRISMA_INVARIANTS.md` 各 migration 的回滾策略相同：

1. 先確認失敗的那筆 run 已經結束（Actions 顯示 failed／cancelled，不是 in progress），而且沒有其他地方在跑
   migrate：Prisma 分不出「正在執行」與「失敗」，兩者在 status 都列為 failed。
   再由主對話（staging 已授權）跑 `gh workflow run staging-migrate.yml --ref master -f mode=status`，從 log 取得失敗的
   migration 名稱（`MIGRATION_FAILED <name>` 或 `Following migration have failed:` 下一行）與 SQLSTATE。
2. 確認物件真的已回滾：一般 migration 在交易內，失敗時整個檔案回滾。資料不符前提的失敗（例如 23514）要先依該
   migration 的 runbook 段落修資料。
   **含 `CONCURRENTLY` 的 migration（例如 `CREATE INDEX CONCURRENTLY`）失敗一律交給 owner**：它不在交易內，會留下
   INVALID 索引，之後 `IF NOT EXISTS` 會跳過它、Prisma 卻記為成功。必須先請 owner 用 SQL 以
   `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;` 確認，並
   `DROP INDEX CONCURRENTLY IF EXISTS "<索引名稱>";` 刪掉（production runbook §5.2 步驟 3），再由 owner 標記為已回滾。
   **主對話不得自行 resolve**；腳本讀到 `migration.sql` 含 `CONCURRENTLY` 時會在連線前拒絕
   （`STAGING_RESOLVE_CONCURRENTLY_REQUIRES_OWNER`）。
3. 鎖逾時：等造成長交易的工作結束（不要強制終止別人的連線），選低流量時段。
4. 由主對話執行（staging 已授權，不需要本機連線字串）：

   ```
   gh workflow run staging-migrate.yml --ref master -f mode=resolve-rolled-back -f migration=<name> -f confirm=resolve-<name>
   ```

   腳本只在名稱格式正確、存在於 master 的 `prisma/migrations`、`migration.sql` 不含 `CONCURRENTLY`、`confirm` 相符，
   而且 status 確實把**這一支**列為失敗、沒有其他 divergence 時，才執行 `prisma migrate resolve --rolled-back <name>`；
   成功後再跑一次 status（同樣只印允許的摘要行，應看到這支回到「not yet applied」），最後印
   `STAGING_MIGRATION_ROLLED_BACK <name>`。status 本身連線失敗時回 `STAGING_STATUS_FAILED`，不會 resolve。

   `confirm` 只是防止選錯模式或打錯名稱，**不是授權**：它可以從名稱推出，任何有 repo write 權限的人都能觸發這個
   workflow（`Preview – celebrate-deal-staging` 沒有 required reviewer），和 ledger remediation 相同
   （`docs/operations/prisma-migration-guards-runbook.md` §7）。授權來自 repo 權限與受保護 master。
5. 用 **Actions → Staging auto deploy → Run workflow** 重跑；`migrate` 會重新套用這支 migration 再部署。

第 1～5 步之間不要合併 PR（見上方 concurrency 說明）。`staging-ledger-remediation.yml` 的 `resolve-rolled-back` 只處理
固定的 `20261103090200`，其他 migration 都用上面的 `staging-migrate.yml`。

### 為什麼 lineage 不需要放寬

2026-12-03 手動驗證：用 `staging-deploy/884bddeb` 建的部署，GitHub 部署紀錄 8259480568 由 `vercel[bot]`
建立、環境 `Preview – celebrate-deal-staging`、`ref` 是完整 sha（不是分支名稱），與以前 merge queue 的紀錄同形。
`verifyDeployment` 依 sha 與 `ref=sha` 查詢，`verifyShaOnProtectedMaster` 不比對分支名稱，所以不需要新增任何
來源；`scripts/secure-staging-runner.test.mjs` 有一個測試記錄這個紀錄形狀與查詢參數。

## owner 要做的事（一次）

主對話會先建立 GitHub environment `staging-auto-deploy`，並把分支政策設成只允許 `master`（這個 environment
只放這一個 secret，和其他測試站 runner 用的 `Preview – celebrate-deal-staging` 分開）。owner 接著：

1. Vercel → 右上角頭像 → **Account Settings → Tokens → Create**。
   - Token name：例如 `github-actions-staging-deploy`。
   - **Scope：`a25814740s-projects`**。
   - Expiration：選一個到期日（建議 1 年），到期前要換新。
2. GitHub → repo **Settings → Environments → `staging-auto-deploy` → Environment secrets → Add environment secret**。
   - Name：`VERCEL_STAGING_DEPLOY_TOKEN`
   - Value：上一步的 token。
   - 不要把 token 設成 repository secret，也不要放進 `Preview – celebrate-deal-staging`。
3. GitHub → **Actions → Staging auto deploy → Run workflow**（branch 選 `master`），部署目前的 master。
   跑完看 run summary 有沒有「測試站自動部署：完成」。

沒有這個 secret 時，每次合併 workflow 都會在 `preflight` 停下，標成 **BLOCKED: VERCEL_STAGING_DEPLOY_TOKEN missing**，
不會建分支、不會部署。

Vercel token 的範圍是整個 team（含正式專案），無法只限單一專案。防止誤部署正式環境靠的是上面的
程式檢查與合約測試（`scripts/staging-auto-deploy.test.mjs`、`scripts/staging-auto-deploy-workflow.test.mjs`），
以及 token 只放在只允許 master 的專用 environment。

## 失敗或略過時

要重新部署時，一律用 **Actions → Staging auto deploy → Run workflow（branch 選 master）** 開一次新的執行，它會部署
當下最新的 master。對舊的 run 按「Re-run」不會把固定網址倒回舊版（master 已前進時會略過），但也不會部署新版。

| 代碼 | 意思 | 處理 |
|---|---|---|
| `BLOCKED_DEPLOY_TOKEN_MISSING` | `staging-auto-deploy` environment 沒有 `VERCEL_STAGING_DEPLOY_TOKEN` | 依上面 owner 步驟建立 |
| `MASTER_ADVANCED_BEFORE_DEPLOY`／`MASTER_ADVANCED_BEFORE_ALIAS`（notice） | master 已前進 | 不用處理，較新的執行會部署 |
| `ALIAS_ALREADY_NEWER`（notice） | 固定網址已經是較新的 commit | 不用處理 |
| `VERCEL_DEPLOY_CREATE_REJECTED (status=401/403)` | token 無效、過期或 scope 不對 | 重建 token |
| `VERCEL_DEPLOY_CREATE_REJECTED (status=429)` | Vercel Hobby build 速率上限（O-24） | 一小時後用 Run workflow 開新的執行；alias 仍是舊版。**此時 staging DB 已是新 schema，alias 仍是舊程式** |
| `VERCEL_DEPLOY_NOT_READY (readyState=ERROR)` | build 失敗 | 看 Vercel 部署 log；alias 仍是舊版。**此時 staging DB 已是新 schema，alias 仍是舊程式** |
| `migrate` job：`STAGING_RESOLVE_REQUIRED` ＋ `STAGING_HISTORY_DIVERGED` | 有一支 migration 之前套用失敗（P3009），還沒標成已回滾 | 不部署；依上方「migration 套用失敗後」處理（`staging-migrate.yml -f mode=resolve-rolled-back`），再用 Run workflow 重跑 |
| `migrate` job：只有 `STAGING_HISTORY_DIVERGED` | staging 有本地沒有的 migration，或歷史不同 | 不部署；依 `docs/operations/prisma-migration-guards-runbook.md` 處理後用 Run workflow 重跑。若是對舊 run 按了「Re-run failed jobs」而 master 已前進（舊 commit 沒有 DB 已套用的較新 migration），不是事故，改用 Run workflow 開新的執行 |
| `migrate` job：`STAGING_STATUS_FAILED`、`PRISMA_ERROR P1xxx` | 連不上或驗證失敗 | 檢查 `Preview – celebrate-deal-staging` 的 `STAGING_DATABASE_URL`；修好後用 Run workflow 重跑 |
| `migrate` job：`PRISMA_ERROR P3018`（`Database error code: 55P03` 為 lock_timeout，`57014` 為 statement_timeout） | 套用 migration 失敗，Prisma 已把它記為失敗 | 不部署；**不能直接重跑**（會變成 `STAGING_RESOLVE_REQUIRED`）。依上方「migration 套用失敗後」先 status、確認物件已回滾、`resolve-rolled-back`，再用 Run workflow 重跑 |
| `migrate` job：`STAGING_*` 網址代碼（如 `STAGING_PROJECT_MISMATCH`） | secret 不是固定的 staging 專案或格式不允許 | 修正 secret；腳本未連線 |
| `migrate` job 被取消 | 同一 concurrency group 有較新的 staging migration 排隊 | 等那筆跑完後用 Run workflow 重跑 |
| 手動 `staging-migrate`／`staging-migration-apply`／`staging-ledger-remediation` 被取消 | 排隊時被自動部署的 `migrate` 取代 | 等自動部署跑完後重新觸發；多步驟作業期間不要合併 PR |
| `VERCEL_DEPLOY_READ_FAILED` | 查詢部署狀態一直失敗（重試到期限） | 看 Vercel 狀態頁；稍後用 Run workflow 開新的執行 |
| `STAGING_DEPLOY_LINEAGE_UNVERIFIED` | 5 分鐘內找不到 `vercel[bot]` 的 GitHub 部署紀錄 | 確認 Vercel GitHub app 仍連著 repo；alias 未切換 |
| `STAGING_ALIAS_CURRENT_UNKNOWN` | 讀不到 alias 目前指向的部署或它的 commit | alias 未切換；在 Vercel 確認 alias 存在、指向測試站專案中由 Git 建立的部署 |
| `STAGING_ALIAS_NOT_ANCESTOR` | alias 目前的 commit 不在這次 commit 的歷史上（分岔） | alias 未切換；確認是否有人手動指到別的分支，需要時手動把 alias 指回 master 的部署後再用 Run workflow |
| `VERCEL_ALIAS_ASSIGN_REJECTED`／`VERCEL_ALIAS_BINDING_MISMATCH` | alias 切換失敗 | 用 Run workflow 開新的執行；仍失敗時手動檢查 Vercel 網域設定 |
| `STAGING_ALIAS_ATTESTATION_FAILED` | alias 已切換，但 `/api/health` 沒回報新部署（或資料庫不通） | 看 detail 代碼；必要時把 alias 手動切回 summary 列出的上一個部署 |
| `STAGING_DEPLOY_GUARD_*`（detail 有 `cancel=…`） | 防呆擋下（不應發生），已嘗試取消該部署 | 不要重跑，交給工程檢查；`cancel=FAILED` 時到 Vercel 手動取消 |

手動回滾：Vercel 測試站專案 → Deployments → 選上一個 READY 的部署 → 指定 alias；或請主對話用同一支 token 處理。
回滾到較舊的 master commit 後，下一次合併仍會正常往前切換。

`deploy` 成功切換後會把新部署 ID、host 與切換前的部署 ID 寫進 step output（`deployment_id`、`deployment_host`、`previous_deployment_id`）。這個 workflow 不使用它們；`staging-release-rehearsal.yml` 用它們做「切回上一個部署再切回」的回滾演練，見 `docs/runbooks/release-rehearsal.md`。演練指定較舊的回滾 commit（`rollback_target_sha`）時，另外用同一段建置與來源檢查（`buildStagingPreview`，不切固定網址）建置那個 commit，並建立它的 `staging-deploy/<sha8>` 分支；之後的 `prune` 會照常依 master 歷史保留或刪除這個分支。

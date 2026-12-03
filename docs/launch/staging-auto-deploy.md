# 測試站自動部署（`staging-auto-deploy.yml`）

每次有 PR 合併進 `master`，GitHub Actions 會把這個 commit 部署到測試站 Vercel 專案 `celebrate-deal-staging`，
等部署 READY、確認來源可追溯後，把固定網址 `celebrate-deal-staging.carry-digital-nomad.in.net` 指到新部署。
正式專案 `celebrate-deal` 不會被部署。

## 為什麼需要這個 workflow

- repo 改為私人、方案是 GitHub Team。私人 repo 的 merge queue 需要 Enterprise，所以 ruleset 26150509 雖然還在，
  實際上不再產生 `gh-readonly-queue/*` 分支，PR 直接合併進 `master`。
- 以前測試站是 Vercel Git 整合部署 `gh-readonly-queue/*` 分支產生的；現在沒有這種分支，合併後測試站不會更新。
- `vercel.json` 關掉了 `master`、`ai/**`、`codex/**`、`claude/**`、`worktree-*` 的 Git 自動部署。`master` 是兩個
  Vercel 專案的 production branch，不能用它直接部署。

## 流程

workflow 有四個 job，同一時間只跑一個（`concurrency: staging-auto-deploy`，不中斷進行中的部署；排隊時 GitHub
只保留最新一筆，所以中間的 commit 會被略過，固定網址最後一定停在最新的 master）。

| job | 權限 | 做什麼 |
|---|---|---|
| `preflight` | `contents: read`；environment `Preview – celebrate-deal-staging` | 先跑 `scripts/staging-auto-deploy.test.mjs`（此時還沒有任何 secret）；檢查 `VERCEL_STAGING_DEPLOY_TOKEN` 是否存在（只取「有／沒有」，不取值）；沒有就 **BLOCKED** 並在 run summary 寫出 owner 要做的事。commit 已不是 master 最新時略過（重跑舊 run 不會把網址倒回舊版） |
| `create-ref` | `contents: write`；沒有 Vercel token | 建立 `staging-deploy/<sha 前 8 碼>` 分支，指向這個 master commit。已存在且指向同一個 commit 時沿用，指向別的 commit 就失敗 |
| `deploy` | `contents: read`、`deployments: read`；environment 同上 | 呼叫 Vercel `POST /v13/deployments`，等 READY，驗證來源，切 alias，再驗證 alias（見下） |
| `prune` | `contents: write`；沒有 Vercel token | 只保留最新 10 個 `staging-deploy/*` 分支（依 master 歷史排序，本次的一定保留；每次最多刪 25 個）。只刪名稱是 8 碼 hex 且等於所指 commit 前 8 碼的分支，其他形式的分支不碰 |

`deploy` 的步驟（`scripts/staging-auto-deploy.mjs`）：

1. 確認 `staging-deploy/<sha8>` 分支存在且指向這個 commit。
2. 送出固定的部署請求：

   ```json
   {"name":"celebrate-deal-staging","project":"celebrate-deal-staging",
    "gitSource":{"type":"github","repoId":1293210288,"ref":"staging-deploy/<sha8>","sha":"<sha>"}}
   ```

   送出前 `assertStagingOnlyDeploymentRequest` 再檢查一次：網址固定為
   `https://api.vercel.com/v13/deployments?slug=a25814740s-projects`；body 只能有這三個欄位；專案名稱必須是
   `celebrate-deal-staging`（`celebrate-deal` 直接拒絕）；有 `target` 欄位（含 `production`）就拒絕；
   ref 必須是 `staging-deploy/<sha 前 8 碼>`（`master` 等一律拒絕）；參數出現 `--prod`、`--production`、`--target` 也拒絕。
   ref 不能用 `master`：那會變成測試站專案的 production 部署。
3. 每 15 秒查一次部署，最多 40 分鐘。每次回應都檢查：`target` 必須是 `null`（`production` 立即停止）、
   project id 必須是 `prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn`、網址必須是 `celebrate-deal-staging-*.vercel.app`、
   `meta.githubCommitSha` 等於這個 commit。`ERROR`／`CANCELED` 直接失敗，不動 alias。
4. 來源驗證（沿用 `scripts/secure-staging-runner.mjs`，不放寬）：`verifyDeployment` 要找到 `vercel[bot]` 在
   `Preview – celebrate-deal-staging` 建立、ref 為完整 sha、最新 success 指向新部署網址的 GitHub 部署紀錄
   （最多等 5 分鐘）；`verifyShaOnProtectedMaster` 確認 commit 在受保護 master 上。任何一項失敗都不切 alias。
5. `POST /v2/deployments/<id>/aliases` 把固定網址指到新部署，再用 `GET /v4/aliases/<alias>` 確認 alias 的
   deploymentId 與 projectId 都正確。
6. `verifyAliasAttestation`：對固定網址 `GET /api/health`，回應的 `commitSha` 與 `vercelUrl` 必須是這次的 commit
   與部署網址（最多等 3 分鐘）。

完成後 run summary 會列出部署 id、部署網址、固定網址，以及可以直接貼上的 browser smoke 指令：

```
gh workflow run staging-browser-smoke.yml --ref master -f source_sha=<sha> -f deployment_host=<host> -f surface=fixed_alias
```

log 只輸出固定代碼、部署 id 與網址；token 與 Vercel 的原始回應內容都不會出現在 log。

### Migration

測試站的 build 指令（`vercel.staging.json`）會先對測試站資料庫跑 `db:migrate:deploy` 再 build，所以部署 READY
時 migration 已套用完成，alias 才會被切換。migration 失敗會讓 build 失敗，alias 留在舊部署。

### 為什麼 lineage 不需要放寬

2026-12-03 手動驗證：用 `staging-deploy/884bddeb` 建的部署，GitHub 部署紀錄 8259480568 由 `vercel[bot]`
建立、環境 `Preview – celebrate-deal-staging`、`ref` 是完整 sha（不是分支名稱），與以前 merge queue 的紀錄同形。
`verifyDeployment` 依 sha 與 `ref=sha` 查詢，`verifyShaOnProtectedMaster` 不比對分支名稱，所以不需要新增任何
來源；`scripts/secure-staging-runner.test.mjs` 有一個測試固定這一點，並確認以分支名稱當 ref 的紀錄不會被接受。

## owner 要做的事（一次）

1. Vercel → 右上角頭像 → **Account Settings → Tokens → Create**。
   - Token name：例如 `github-actions-staging-deploy`。
   - **Scope：`a25814740s-projects`**。
   - Expiration：選一個到期日（建議 1 年），到期前要換新。
2. GitHub → repo **Settings → Environments → `Preview – celebrate-deal-staging` → Environment secrets → Add environment secret**。
   - Name：`VERCEL_STAGING_DEPLOY_TOKEN`
   - Value：上一步的 token。
   - 這個 environment 只允許受保護分支（master）使用；不要把 token 設成 repository secret。
3. GitHub → **Actions → Staging auto deploy → Run workflow**（branch 選 `master`），部署目前的 master。
   跑完看 run summary 有沒有「測試站自動部署：完成」。

沒有這個 secret 時，每次合併 workflow 都會在 `preflight` 停下，標成 **BLOCKED: VERCEL_STAGING_DEPLOY_TOKEN missing**，
不會建分支、不會部署。

Vercel token 的範圍是整個 team（含正式專案），無法只限單一專案。防止誤部署正式環境靠的是上面的
程式檢查與合約測試（`scripts/staging-auto-deploy.test.mjs`、`scripts/staging-auto-deploy-workflow.test.mjs`），
以及 token 只放在只允許 master 的 environment。

## 失敗時

| 代碼 | 意思 | 處理 |
|---|---|---|
| `BLOCKED_DEPLOY_TOKEN_MISSING` | 沒有 `VERCEL_STAGING_DEPLOY_TOKEN` | 依上面 owner 步驟建立 |
| `VERCEL_DEPLOY_CREATE_REJECTED (status=401/403)` | token 無效、過期或 scope 不對 | 重建 token |
| `VERCEL_DEPLOY_CREATE_REJECTED (status=429)` | Vercel Hobby build 速率上限（O-24） | 一小時後到 Actions 重跑；alias 仍是舊版 |
| `VERCEL_DEPLOY_NOT_READY (readyState=ERROR)` | build 失敗（含 migration 失敗） | 看 Vercel 部署 log；alias 仍是舊版 |
| `STAGING_DEPLOY_LINEAGE_UNVERIFIED` | 5 分鐘內找不到 `vercel[bot]` 的 GitHub 部署紀錄 | 確認 Vercel GitHub app 仍連著 repo；alias 未切換 |
| `VERCEL_ALIAS_ASSIGN_REJECTED`／`VERCEL_ALIAS_BINDING_MISMATCH` | alias 切換失敗 | 重跑；仍失敗時手動檢查 Vercel 網域設定 |
| `STAGING_ALIAS_ATTESTATION_FAILED` | alias 已切換，但 `/api/health` 沒回報新部署（或資料庫不通） | 看 detail 代碼；必要時把 alias 手動切回上一個部署 |
| `STAGING_DEPLOY_GUARD_*` | 防呆擋下（不應發生） | 不要重跑，交給工程檢查 |

手動回滾：Vercel 測試站專案 → Deployments → 選上一個 READY 的部署 → 指定 alias；或請主對話用同一支 token 處理。

# 正式站部署與程式回滾 Runbook

- 建立：2026-12-12（A12-01）
- Workflow：
  - `.github/workflows/production-deploy.yml`（Actions 名稱「Production deploy」）
  - `.github/workflows/production-rollback.yml`（Actions 名稱「Production rollback」）
  - `.github/workflows/production-backup.yml`（加上每日排程，預設關閉，見第 6 節）
  - `.github/workflows/production-migrate.yml`（觸發者名單與確認字串同 2.1；步驟見 `docs/production-database-runbook.md` §5.1）
- 腳本：`scripts/production-deploy.mjs`（測試：`scripts/production-deploy.test.mjs`、`scripts/production-deploy-workflow.test.mjs`）
- 觸發者檢查：`scripts/production-dispatch-guard.mjs`（測試：`scripts/production-dispatch-guard.test.mjs`；2026-12-16 owner 決定 N-1 選 (c)，見 2.1）
- 相關文件：`docs/launch/production-cutover-runbook.md`（第一次切換的 S0～S11）、`docs/runbooks/release-rehearsal.md`（測試站演練）、`docs/operations/production-backup-restore-runbook.md`（備份）、`docs/production-database-runbook.md` §5、§8（migration 與資料庫回滾）

## 這份文件在做什麼

以前正式站要部署或回滾，都要有人登入 Vercel 手動操作，沒有核准紀錄，也沒有固定的檢查。現在改成兩個 GitHub Actions workflow：

- **部署**：把指定的 master commit 建成正式站部署；選 `switch` 時再把正式網址切過去並檢查。
- **回滾**：把正式網址切回之前的某個部署並檢查。**只回滾程式，不回滾資料庫。**

兩個 workflow 都只能由人手動觸發、只能從受保護的 `master` 跑，而且只有名單上的帳號、輸入正確的確認字串才會往下跑（見 2.1）。

GitHub Team 方案＋私人倉庫無法替 `production` environment 設 required reviewer，所以目前**沒有【核准】關卡**：觸發者名單和確認字串是動到正式環境前唯一的人為關卡。下面步驟表裡的【核准】只在 owner 之後真的設了 required reviewer 時才會出現（workflow 檔案無法略過它）；沒設時 job 不會停下來等。

畫面與紀錄只會出現固定代碼、commit SHA、Vercel 部署 ID 與部署網址；不會出現 token、連線字串或資料。

## 1. 名詞

| 名詞 | 意思 |
|---|---|
| 正式網址（固定網址） | `celebratedeal.carry-digital-nomad.in.net`。寫死在 `scripts/production-deploy.mjs` 的 `PRODUCTION_ALIAS_HOST`；要換網域必須開 PR |
| 部署 | Vercel 正式專案 `celebrate-deal` 裡的一次建置，ID 長得像 `dpl_…`。建好不代表有人看得到；正式網址指向它才算上線 |
| 切換 | 把正式網址指到某個部署。部署和回滾 workflow 都是用「切換」完成的 |
| 【核准】 | GitHub `production` environment 的 required reviewer（owner）在 run 頁面按 **Review deployments → Approve**。**目前沒有設定**（第 2 節 #3），這一步不會出現 |
| 可回滾的部署 | Vercel 正式專案中、建置成功（READY）、由「Production deploy」建立（分支 `production-deploy/<8 碼>`）、commit 在受保護 master 上且包含 #485，**而且建立時間不早於「最早可回滾時間」**的部署。2026-07-24 的舊部署（`dpl_no9wQ7yn22bPjia7PKThhPoEWM3h`）永遠不行 |
| 最早可回滾時間 | `production` environment variable `PRODUCTION_ROLLBACK_NOT_BEFORE`（UTC，例如 `2027-01-05T03:12:45.000Z`）。Vercel 的部署在建置時就把當時的正式環境變數（金鑰）固定下來了；切換手冊 S8 換根金鑰之前建的部署（S7 那個）帶的是「視為已外洩」的舊金鑰，不能再公開。這個時間之前建立的部署，回滾、`previous`、部署失敗時的自動切回都一律拒絕。**沒設定時，回滾與 `switch` 部署一律停止**（`skip` 不受影響） |

## 2. owner 一次性設定

主對話與工程代理**不能**代為設定；值只由 owner 輸入。

| # | 項目 | 在哪裡 | 說明 |
|---|---|---|---|
| 0 | repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS` | GitHub → Settings → Secrets and variables → Actions → **Variables** 分頁 → Repository variables → New repository variable（是 repository variable，不是 environment variable，也不是 secret；**不要**在 `production` environment 或組織層級再設同名的 variable） | 值填 **owner 的 GitHub 帳號名稱**（倉庫擁有者帳號的 login，就是 GitHub 右上角頭像選單顯示的名稱，不是 Email）。要允許多個帳號時用逗號分隔，例如 `帳號一,帳號二`。**沒設、空白或格式不對時，部署、回滾、migration、手動備份一律拒絕**（見 2.1） |
| 1 | environment secret `VERCEL_PRODUCTION_DEPLOY_TOKEN` | GitHub → Settings → Environments → `production` → Environment secrets | Vercel → Account Settings → Tokens → Create，Scope 選 `a25814740s-projects`，設到期日（建議 1 年）。**請另外建一把，不要沿用測試站的 `VERCEL_STAGING_DEPLOY_TOKEN`**，方便之後單獨撤銷。不要設成 repository secret |
| 2 | environment variable `VERCEL_PRODUCTION_PROJECT_ID` | 同上 → Environment variables | Vercel → `celebrate-deal` → Settings → General → Project ID（`prj_…`）。腳本會再向 Vercel 查一次專案名稱 `celebrate-deal` 的 ID，兩者不同就停止，所以填錯不會部署到別的專案 |
| 3 | `production` environment 的保護設定 | 同上 → Deployment protection rules／Deployment branches and tags | **目前沒有核准關卡**：Team 方案＋私人倉庫無法設 required reviewer（2026-12-12 查證，A13-06），workflow 不會停下來等核准；替代做法是 2.1 的觸發者名單＋確認字串（2026-12-16 owner 決定 N-1 選 (c)）。**Deployment branches 必須維持只允許 protected branches（目前只有 `master`）**，這是 2.1 的前提：其他分支的 run 拿不到正式 secret。**不要替 `master` 以外的分支加保護規則**（否則那些分支也會被放行）；更穩的做法是改成「Selected branches：只有 `master`」 |
| 4 | （建議）關閉 Vercel 自動指派正式網域 | Vercel → `celebrate-deal` → Settings → Environments → Production（以畫面實際名稱為準，例如「Auto-assign Custom Production Domains」） | 部署請求已帶 `autoAssignCustomDomains: false`（等同 CLI 的 `--skip-domain`），這是雙重保險：萬一 Vercel 忽略這個欄位，也不會在建置完成時自動公開。workflow 在建置完成後會檢查新部署除了 Vercel 自己產生、受登入保護的網址以外沒有任何網域，有就以 `PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED` 停止 |
| 5 | 確認正式網域 | — | 若正式網域不是 `celebratedeal.carry-digital-nomad.in.net`，告訴主對話開 PR 更新 `PRODUCTION_ALIAS_HOST`（切換手冊第 3 節第 5 項） |
| 6a | environment variable `PRODUCTION_ROLLBACK_NOT_BEFORE` | GitHub → Settings → Environments → `production` → Environment variables | **切換手冊 S8 完成後**（S8 重新部署 READY、驗收通過）設定：值填 S8 那次「Production deploy」Summary「新部署」那一行的**建立時間**（`…Z`，照抄）。之後每次換正式金鑰（`CSRF_SECRET`、`JOB_SECRET` 等根金鑰）或資料庫還原到新專案，都要在新部署 READY 後把它改成新部署的建立時間（見 5.1）。格式不對或是未來時間會以 `PRODUCTION_ROLLBACK_FLOOR_INVALID` 停止 |
| 6 | （選用）repository variable `PRODUCTION_BACKUP_SCHEDULE_ENABLED` | GitHub → Settings → Secrets and variables → Actions → Variables（repository，不是 environment） | 設成 `true` 才會開始每日自動備份，見第 6 節 |

### 2.1 誰可以觸發（觸發者名單與確認字串）

2026-12-16 owner 決定（C-27／work-queue C 段 N-1 選 (c)）：既然沒有【核准】關卡，就改成「限定觸發者＋手動輸入確認字串」。

| 項目 | 規則 |
|---|---|
| 適用的 workflow | Production deploy、Production rollback、Production migrate、Production backup |
| 觸發者名單 | repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS`（第 2 節 #0）。手動 Run workflow 的 run（以及它的每一次重跑）要**兩個帳號都在名單上**：第一次按下 Run workflow 的人（`github.actor`，重跑時不會變），和這一次按下 Run 或 Re-run 的人（`github.triggering_actor`）。所以名單外的人不能重跑 owner 的 run，名單上的帳號重跑名單外的人發起的 run 也會被擋。比對整個帳號名稱（不分大小寫，因為 GitHub 帳號名稱本身不分大小寫），不是「包含」：名單有 `abc-admin` 不代表 `abc` 可以跑。名單裡有任何一項不是合法的 GitHub 帳號名稱（例如 `*`、空格、`@`），整份名單視為無效，一律拒絕 |
| 確認字串 | Production deploy 的 `confirm` 必須完全等於 `部署正式站`；Production rollback 必須完全等於 `回滾正式站`；Production migrate 在 `mode=deploy` 時必須完全等於 `套用正式站資料庫變更`（`mode=status` 只讀，不用填）。前後不能有空白或其他字，也沒有預設值。Production backup 沒有確認欄位（不改變正式環境，只產生加密備份） |
| 在哪裡擋 | deploy、rollback、migrate 的第一個 job `authorize` 不在 `production` environment、不讀任何 secret，只做這個檢查；後面每個 job 都 `needs` 它。另外，拿正式 secret 或會寫入的 job（`migration-check`、`create-ref`、`deploy`、`rollback`、`migrate`、備份的 `contract` 與 `backup`）開頭會再檢查一次（在 `npm ci` 與讀 secret 之前），因為 GitHub 的「Re-run failed jobs」不會重跑已經成功的 `authorize`。擋下時什麼都沒有變動 |
| 排程備份 | 排程觸發的備份，第一次執行**不檢查名單**：GitHub 把排程 run 的觸發者記成「最後改過 cron 那一行（或改過預設分支、重新啟用 workflow）的人」，不是真的有人按下執行，檢查它只會讓排程莫名被擋。排程本來就受 `PRODUCTION_BACKUP_SCHEDULE_ENABLED` 與受保護 master 控制。**排程 run 被重跑時（第 2 次以後）要檢查重跑的人**（`github.triggering_actor`）；排程 run 的 `github.actor` 仍是改過 cron 的人，所以這時不看它 |

擋下時的代碼（在 `authorize` job 或各 job 開頭的「Only allowed accounts…」步驟）：

| 代碼 | 意思 | 怎麼辦 |
|---|---|---|
| `PRODUCTION_DISPATCH_ACTORS_NOT_SET` | 還沒設定 `PRODUCTION_DEPLOY_ALLOWED_ACTORS`（或是空的） | owner 照第 2 節 #0 設定後重新 Run workflow |
| `PRODUCTION_DISPATCH_ACTORS_INVALID` | 名單格式不對 | owner 改成只有帳號名稱、用逗號分隔 |
| `PRODUCTION_DISPATCH_ACTOR_NOT_ALLOWED` | 按下執行或重跑的帳號，或第一次發起這個 run 的帳號，不在名單裡（訊息會說是哪一個） | 由名單上的帳號（owner）重新 Run workflow；不要重跑別人發起的 run，也不要為了讓別人能跑而臨時加名單 |
| `PRODUCTION_DISPATCH_CONFIRM_MISMATCH` | 確認字串不對 | 重新 Run workflow，`confirm` 完整輸入上面的字串（重跑會沿用原本輸入的值，所以要重新 Run，不是 Re-run） |
| `PRODUCTION_DISPATCH_MODE_INVALID` | migrate 的 `mode` 不是 `status` 或 `deploy` | 交給工程 |
| `PRODUCTION_DISPATCH_EVENT_REFUSED`、`PRODUCTION_DISPATCH_ATTEMPT_INVALID`、`PRODUCTION_DISPATCH_KIND_INVALID` | 不是預期的觸發方式，或 workflow 設定錯誤 | 交給工程 |

**這個做法的限制（請 owner 知道）：**

- 它只防「誤按」和「名單外的其他協作者」。**擋不住用 owner 帳號登入的人**：任何拿到 owner 帳號 session、token，或用 owner 的 `gh` 登入的程式（包含 AI 代理），都能通過名單檢查，確認字串也寫在這份文件裡，不是密碼。
- 因此規則不變：**AI 代理（主對話、工程代理）沒有 owner 當次明確授權，不得觸發或重跑 Production deploy、Production rollback、Production backup、Production migrate。** 名單檢查只是多一道防誤觸，不是授權。
- 名單本身是 repository variable：有倉庫 admin 權限的人可以改它，所以 admin 權限只給 owner。改 workflow 檔案本身則要經 PR 合併到受保護的 master。
- **前提**：`production` environment 的 Deployment branches 要維持「只允許 protected branches（`master`）」（第 2 節 #3）。名單檢查寫在 workflow 檔案裡，只有受保護 master 上的版本才可信；其他分支的 run 必須拿不到正式 secret。因此不要替 `master` 以外的分支加保護規則。
- **不要**在 `production` environment 或組織（organization）層級設同名的 `PRODUCTION_DEPLOY_ALLOWED_ACTORS`：在 `production` environment 裡執行的 job 會優先讀 environment 的值，兩邊不一致會讓檢查結果混亂。名單只放 repository variable。
- **不要重跑別人發起的 run**（即使你在名單上，workflow 也會擋；要跑就自己重新 Run workflow）。
- 若 owner 之後改用能設 required reviewer 的方案（例如倉庫公開或升級方案），可以在 `production` environment 加上 reviewer，兩道關卡會同時生效。

`PRODUCTION_DATABASE_URL`（`production` environment secret）沿用備份與 migration 的設定，部署 workflow 只用它做唯讀的 migration 狀態檢查。

沒有設定 #1 或 #2 時，部署與回滾會以 `BLOCKED_PRODUCTION_DEPLOY_TOKEN_MISSING`／`BLOCKED_PRODUCTION_PROJECT_ID_MISSING` 停止；沒有設定 #6a 時，回滾與 `switch` 部署會以 `BLOCKED_PRODUCTION_ROLLBACK_FLOOR_MISSING` 停止。都是在動任何東西之前就停，什麼都不會變。

## 3. 部署（Production deploy）

### 3.1 什麼時候用哪個模式

| 模式 | 用在哪裡 | 結果 |
|---|---|---|
| `skip`（預設） | 第一次切換（切換手冊 S7、S8 重新部署）；或想先建好、晚點再切 | 建立正式站部署並確認建置成功、沒有被自動掛上網域。**正式網址不變，沒有對外檢查**（部署自己的網址在 Vercel 登入保護之後）。正式網址存在時，建置前一樣會把「目前指向的部署 ID」寫進 Summary 與收據（只記錄、不檢查它能不能回滾），萬一 Vercel 自己把網域掛到新部署，才有切回的依據。之後要切過去用「Production rollback」，`target` 填這次的部署 ID |
| `switch` | 正式網址公開之後（S11 之後）的例行部署 | 記下正式網址目前指向的部署 → 建置 → 切換正式網址 → 檢查；檢查失敗就自動切回原本的部署 |

`switch` 不會做「第一次公開」：正式網址還不存在（S11 之前）時，會在建置前以 `PRODUCTION_ALIAS_NOT_PUBLISHED` 停止。第一次公開照切換手冊 S11 由 owner 處理。

### 3.2 步驟

| # | 誰 | 做什麼 | 預期看到 |
|---|---|---|---|
| 1 | 主對話 | 確認要部署的 commit：必須在 master 上、包含 #485。若這個 commit 帶有新的 migration，先照 `docs/production-database-runbook.md` §5.1 跑「Production backup」→「Production migrate」（status → deploy → status） | — |
| 2 | owner（主對話只在 owner 當次明確授權後） | Actions → Production deploy → Run workflow，branch 選 `master`，`sha` 填完整 40 碼，`alias_mode` 選 `skip` 或 `switch`，`confirm` 輸入 `部署正式站` | run 開始；`authorize` job 印 `PRODUCTION_DISPATCH_ALLOWED workflow=deploy`（不在名單或字串不對就在這裡停，見 2.1）；`preflight` job 約 30 秒，印 `PRODUCTION_PREFLIGHT_OK sha=… ref=production-deploy/…` |
| 3 | —（目前沒有核准關卡；只有 owner 日後設了 required reviewer 時，這裡才會停在「Waiting for review」等 owner【核准 1】） | `migration-check` job 自動執行 | 約 2～4 分鐘（含安裝）。最後一行 `PRODUCTION_DEPLOY_MIGRATIONS_UP_TO_DATE`。這一步只讀資料庫，不會套用任何 migration；拿著資料庫 secret 執行的檢查程式一律是受保護 master 的版本，只有 `prisma/migrations` 與 `schema.prisma` 取自要部署的 commit |
| 4 | — | `create-ref` 自動執行 | `PRODUCTION_DEPLOY_REF_READY ref=production-deploy/<8 碼> created=true`（重跑時 `created=false`） |
| 5 | —（同上；設了 required reviewer 時才有 owner【核准 2】） | `deploy` job 自動執行 | 見下方 |
| 6 | 主對話 | 看 run 頁面的 Summary「正式站部署」，把結果記到第 7 節的紀錄表 | — |

`deploy` job 依序：

1. 確認 Vercel 專案 ID、`production-deploy/<8 碼>` 分支指向這個 commit、commit 在受保護 master 上且包含 #485。
2. （`switch`）讀正式網址目前指向的部署，確認它是「失敗時可以切回去」的部署：不是 07-24 的舊部署、commit 在 master 上且含 #485、建立時間不早於最早可回滾時間；不是的話以 `PRODUCTION_ALIAS_SERVES_FORBIDDEN_BUILD` 在建置前停止（這是事故，見 3.3）。再確認這次的 commit 不比它舊（要退回舊版請用回滾 workflow）。**這時就把「切換前指向的部署 ID」寫進 log（`PRODUCTION_PREVIOUS_DEPLOYMENT dpl_… <commit>`）、Summary 與收據**，之後才開始建置。（`skip`：正式網址存在時只記錄這個 ID，不檢查。）
3. 建立正式站部署（不自動掛網域），每 15 秒查一次，最多 40 分鐘，直到 READY。每次 Vercel 的回答都要是正式專案、`target=production`、這個 commit、這個分支，不是就立刻取消那個部署並停止。
4. 確認新部署沒有被 Vercel 自動掛上任何公開網域。Vercel 自己產生的部署網址與分支網址（`celebrate-deal-…-a25814740s-projects.vercel.app`，在登入保護之後）不算；`celebrate-deal.vercel.app`、正式網址或其他網域都算，有就停止。
5. `skip`：到此結束，結果 `DEPLOYED_ALIAS_SKIPPED`。
6. `switch`：再讀一次正式網址（建置期間不能有人動過）→ 切換 → 向 Vercel 回讀確認正式網址指向新部署 → 對正式網址檢查 `/api/health`（200、資料庫 ok；最多等 3 分鐘）與 `/login`（200）。結果 `DEPLOYED_ALIAS_SWITCHED`。
7. 檢查失敗：自動把正式網址切回第 2 步記下的部署，再檢查一次 `/api/health`，失敗代碼後面附 `revert=REVERTED`（已切回且正常）、`revert=REVERTED_SMOKE_FAILED`（已切回但舊版也不正常）、`revert=ALIAS_NOT_MOVED`（根本沒切過去）、`revert=REVERT_REFUSED`（切回目標是 07-24 或早於最早可回滾時間，拒絕切回；正常情況第 2 步已擋下，不會走到）或 `revert=REVERT_FAILED`（切回失敗，見 5.2）。後兩種情況 Summary 的「結束時固定網址指向」是實際回讀的結果。

注意：正式站的 `/api/health` 目前不回報 commit 與部署 ID（`src/app/api/health/route.ts` 只對 Preview 回報），所以「正式網址真的在服務新部署」是以 Vercel 回讀的部署 ID 為準，Summary 會寫「正式站 `/api/health` 不回報部署身分」。如果之後改成回報，腳本會自動嚴格比對。

收據：artifact `production-deploy-<run id>`（`production-deploy-receipt.json`，保留 90 天），內容只有 commit、部署 ID、部署網址、部署建立時間、結果代碼與秒數。失敗、逾時或被取消也會上傳。Summary「新部署」那一行的建立時間，就是 S8 之後要填進 `PRODUCTION_ROLLBACK_NOT_BEFORE` 的值。

### 3.3 部署失敗時

只要失敗在「切換」之前，正式網址都沒有被動過。

| 代碼 | 意思 | 怎麼辦 |
|---|---|---|
| `BLOCKED_PRODUCTION_DEPLOY_TOKEN_MISSING`、`BLOCKED_PRODUCTION_PROJECT_ID_MISSING` | 第 2 節 #1、#2 沒設 | owner 設定後重跑 |
| `BLOCKED_PRODUCTION_ROLLBACK_FLOOR_MISSING`、`PRODUCTION_ROLLBACK_FLOOR_INVALID` | `switch` 但第 2 節 #6a 沒設，或格式不對、是未來時間 | S8 之前本來就只能用 `skip`；S8 之後由 owner 設定或修正後重跑 |
| `PRODUCTION_ALIAS_SERVES_FORBIDDEN_BUILD (reason=…)` | **事故**：正式網址現在指向 07-24 的舊部署（`FORBIDDEN_ID`）、早於最早可回滾時間的部署（`BEFORE_FLOOR`），或不含 #485／不在 master 的部署 | 沒有建置、沒有切換。**這代表正式網址正在服務不該公開的 build**：立刻通知 owner；先用 Production rollback 把網址指到一個可回滾的部署（Summary「固定網址目前指向（只供查詢，不是回滾建議）」那一行記下了出事的部署 ID 與建立時間），或由 owner 在 Vercel 移除網域。處理完再部署 |
| `PRODUCTION_PROJECT_ID_MISMATCH`、`PRODUCTION_PROJECT_ID_INVALID`、`PRODUCTION_RELEASE_GUARD_STAGING_PROJECT` | 填的 project ID 不是 `celebrate-deal` 的 | owner 修正 variable |
| `PRODUCTION_SOURCE_NOT_ON_PROTECTED_MASTER`、`PRODUCTION_SOURCE_MISSING_REQUIRED_FIX`、`PRODUCTION_SOURCE_SHA_INVALID` | commit 不在 master、不含 #485，或格式不對 | 改用正確的 master commit |
| migration-check：`PRODUCTION_DEPLOY_MIGRATIONS_NOT_UP_TO_DATE`（前面有 `PRODUCTION_MIGRATIONS_PENDING`） | 這個 commit 的 migration 還沒套到正式庫 | 先跑 Production backup → Production migrate，再重跑部署 |
| migration-check：只有 `PRODUCTION_DEPLOY_MIGRATIONS_NOT_UP_TO_DATE`，或 `PRISMA_ERROR P3009` | 正式庫有這個 commit 沒有的 migration（commit 比資料庫舊），或有卡住的失敗 migration | 前者：改部署較新的 commit；後者照 `docs/production-database-runbook.md` §5.2，由 owner 處理 |
| migration-check：`PRODUCTION_DATABASE_*`、`PRODUCTION_PROJECT_MISMATCH`、`PRISMA_ERROR P1xxx` | 連線字串或連線問題 | owner 檢查 `PRODUCTION_DATABASE_URL` |
| `PRODUCTION_DEPLOY_REF_CONFLICT`、`PRODUCTION_DEPLOY_REF_MISSING` | `production-deploy/<8 碼>` 分支指向別的 commit 或不見了 | 交給工程確認；不要手動改分支 |
| `PRODUCTION_ALIAS_NOT_PUBLISHED` | `switch` 但正式網址還沒公開 | S11 之前改用 `skip` |
| `PRODUCTION_DEPLOY_OLDER_THAN_ALIAS`、`PRODUCTION_ALIAS_NOT_ANCESTOR` | 這次的 commit 比正式網址目前的舊，或不在同一條歷史上 | 要退回舊版改用回滾 workflow；後者交給工程 |
| `PRODUCTION_ALIAS_CURRENT_UNKNOWN`、`PRODUCTION_ALIAS_STATE_INVALID`、`PRODUCTION_DEPLOYMENT_NOT_FOUND` | 讀不到正式網址目前的部署或它的 commit；或正式網址不屬於正式專案、是轉址；或它指向的部署已不存在。`skip` 模式（S7、S8）也會讀正式網址，遇到這些情況一樣會在建置前停止 | 在 Vercel 確認網域設定，交給工程。S11 之前正式網址應該不存在（404），有殘留的 alias 紀錄就由 owner 移除 |
| `VERCEL_DEPLOY_CREATE_REJECTED (status=401/403)` | token 無效、過期或權限不足 | owner 重建 token |
| `VERCEL_DEPLOY_CREATE_REJECTED (status=429)` | Vercel 建置次數上限 | 稍後重跑 |
| `VERCEL_DEPLOY_NOT_READY (readyState=CANCELED)` | Vercel 接受了請求但取消了部署（例如有人在 Vercel 取消，或 `vercel.json` 的 `git.deploymentEnabled` 也擋到 API 建立的部署，見第 8 節） | 先看 Vercel 上這個部署的取消原因；若是 `deploymentEnabled`，照第 8 節處理 |
| `VERCEL_DEPLOY_NOT_READY (readyState=ERROR)` | 建置失敗 | 看 Vercel 的建置 log（例如 `scripts/preflight.ts` 的 `[FAIL]`，通常是正式環境變數沒填齊） |
| `VERCEL_DEPLOY_READY_TIMEOUT`、`VERCEL_DEPLOY_READ_FAILED` | 等太久或一直讀不到 | 看 Vercel 狀態頁，稍後重跑 |
| `PRODUCTION_DEPLOY_GUARD_*`（detail 有 `cancel=…`） | Vercel 回答的不是預期的正式部署，已嘗試取消 | **不要重跑**，交給工程；`cancel=FAILED` 時到 Vercel 手動取消那個部署 |
| `PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED (aliases=N)` | Vercel 建置完成時自己幫新部署掛了 N 個公開網域 | **立刻處理**：Summary 會寫「Vercel 自己把 N 個公開網域掛到新部署」，「結束時固定網址指向」是回讀的實際結果（`新部署`＝正式網址已被 Vercel 切過去）。到 Vercel → `celebrate-deal` → 該部署的 Domains，確認哪些網址指向了新部署；S11 之前要把它們移除（回到 404），S11 之後用回滾 workflow 切回 Summary「切換前固定網址指向」記下的部署（`skip` 模式也會記；那個 ID 若被回滾 workflow 拒絕，由 owner 在 Vercel 指派）。然後做第 2 節 #4 |
| `PRODUCTION_ALIAS_CHANGED_DURING_DEPLOY` | 建置期間有人動了正式網址 | 沒有切換；先問清楚是誰動的，再決定要不要重跑 |
| `PRODUCTION_ALIAS_MOVE_FAILED …` | Vercel 拒絕切換或回讀不符 | 看 `revert=`；`ALIAS_NOT_MOVED` 代表沒變。token 權限或網域設定問題交給 owner |
| `PRODUCTION_SMOKE_EDGE_CHALLENGED (status=…)` ＋ `revert=REVERTED_SMOKE_FAILED`（或 `REVERTED`） | Cloudflare 自己回了挑戰或封鎖頁（帶 `cf-mitigated`，或 `server: cloudflare` 加 HTML 且沒有任何 `x-vercel-*` 標頭），請求沒有到達 Vercel，**不是程式的問題**；已自動切回原本的部署。**目前正式網域不經 Cloudflare，正常不會出現這個代碼**；出現就代表網域設定有變，先確認 DNS 是否被改成經過 Cloudflare 代理 | 先確認 Spaceship 的 DNS 是否仍直接指向 Vercel；若 owner 日後有意改用 Cloudflare 代理，照第 8 節「Cloudflare 擋檢查請求」處理。不要因此回滾或修程式 |
| `PRODUCTION_SMOKE_*`（`HEALTH_FAILED`、`HEALTH_DATABASE`、`PAGE_FAILED`、`IDENTITY_MISMATCH`、`UNREACHABLE` 等）＋ `revert=REVERTED` | 新部署檢查失敗，已自動切回原本的部署 | 正式網址回到舊版，服務正常；看 Vercel 的 runtime log 找原因，修好後重新部署 |
| 同上 ＋ `revert=REVERTED_SMOKE_FAILED` | 切回舊版了，但舊版也檢查失敗 | 多半是資料庫或共用服務（Supabase、網域）的問題，不是程式；看 `/api/health`、Supabase 狀態，必要時 owner 決定是否進入事故流程 |
| 同上 ＋ `revert=REVERT_REFUSED` | 切回目標不可公開，沒有切回；新部署仍在正式網址上 | 看「結束時固定網址指向」；通知 owner，用回滾 workflow 指到一個可回滾的部署 |
| 同上 ＋ `revert=REVERT_FAILED`，或 run 被取消／逾時 | 正式網址狀態不明 | 見 5.2 |

## 4. 程式回滾（Production rollback）

### 4.1 什麼時候用

- 例行部署之後發現新版有問題（自動檢查沒抓到的）。
- `skip` 模式建好的部署要正式上線時（`target` 填那個部署 ID；名字叫回滾，其實就是「把正式網址指到指定的部署」）。
- 撤銷一次回滾（`target` 填回滾前的部署 ID）。

### 4.2 步驟

| # | 誰 | 做什麼 | 預期看到 |
|---|---|---|---|
| 1 | 主對話 | 決定目標：優先用部署 Summary 的「切換前固定網址指向」那個 ID；也可以填 `previous` | — |
| 2 | owner（主對話只在 owner 當次明確授權後） | Actions → Production rollback → Run workflow，branch 選 `master`，`target` 填 `dpl_…` 或 `previous`，`confirm` 輸入 `回滾正式站` | `authorize` job 印 `PRODUCTION_DISPATCH_ALLOWED workflow=rollback`（不在名單或字串不對就在這裡停，見 2.1） |
| 3 | —（目前沒有核准關卡；設了 required reviewer 時才有 owner【核准】） | `rollback` job 自動執行 | 約 1～4 分鐘 |
| 4 | 主對話 | 看 Summary「正式站程式回滾」，記到第 7 節 | 結果 `ROLLED_BACK`（已切換並檢查通過）或 `ALREADY_ON_TARGET`（本來就指向它，只做檢查） |

`job` 會先把「回滾前正式網址指向的部署」寫進 log（`PRODUCTION_ALIAS_BEFORE dpl_…`）、Summary 與收據，再切換。

`previous` 的規則：在正式網址目前指向的部署**之前**、而且不早於最早可回滾時間建立的部署裡，挑最新的一個「可回滾的部署」（第 1 節）。（Vercel 部署列表與單一部署的建立時間可能差幾毫秒，所以列表篩選放寬 5 秒，最後以單一部署的建立時間判斷。）不符合條件的（例如有人在 Vercel 手動建的部署）會跳過，Summary 記跳過幾個。**每成功跑一次 `previous` 就會再往前一版**，所以要重跑同一次回滾時，請改填 Summary 印出的部署 ID。填部署 ID 重跑是安全的：已經指向它時只做檢查。

回滾檢查失敗時，**不會自動切回**原本的部署（原本的部署就是有問題才要回滾），只會在 Summary 寫清楚正式網址最後指向哪裡（`結束時固定網址指向`），由主對話與 owner 決定下一步。

收據：artifact `production-rollback-<run id>`（`production-rollback-receipt.json`，保留 90 天）。

### 4.3 回滾失敗時

| 代碼 | 意思 | 怎麼辦 |
|---|---|---|
| `PRODUCTION_ROLLBACK_TARGET_INVALID` | `target` 不是 `dpl_…` 也不是 `previous` | 修正輸入 |
| `PRODUCTION_DEPLOY_GUARD_FORBIDDEN_BUILD` | 目標是 2026-07-24 的舊部署 | 不允許（舊金鑰）。改選其他部署 |
| `PRODUCTION_TARGET_NOT_ELIGIBLE (…)` | 目標不是正式專案的正式部署、不是 Production deploy 建的，或 commit 對不上 | 選第 1 節定義的「可回滾的部署」 |
| `PRODUCTION_TARGET_NOT_READY` | 目標沒有建置成功 | 選其他部署 |
| `PRODUCTION_TARGET_BEFORE_FLOOR` | 目標早於最早可回滾時間（S8 換金鑰前、或資料庫還原前建的） | 不允許。選較新的部署；沒有的話只能 forward fix |
| `BLOCKED_PRODUCTION_ROLLBACK_FLOOR_MISSING`、`PRODUCTION_ROLLBACK_FLOOR_INVALID` | 第 2 節 #6a 沒設或格式不對 | owner 設定或修正後重跑 |
| `PRODUCTION_SOURCE_MISSING_REQUIRED_FIX`、`PRODUCTION_SOURCE_NOT_ON_PROTECTED_MASTER` | 目標的 commit 不含 #485 或不在 master 上 | 不允許，選其他部署 |
| `PRODUCTION_DEPLOYMENT_NOT_FOUND` | 沒有這個部署 ID | 檢查 ID |
| `PRODUCTION_ROLLBACK_NO_PREVIOUS (skipped=N beforeFloor=M)` | `previous` 找不到可回滾的部署（`beforeFloor` 是因為早於最早可回滾時間而不考慮的部署數） | 改填明確的部署 ID；沒有的話只能 forward fix |
| `PRODUCTION_ALIAS_NOT_PUBLISHED` | 正式網址還沒公開 | S11 之前沒有可回滾的對象；照切換手冊「移除網域」或不處理 |
| `PRODUCTION_ALIAS_MOVE_FAILED …` | Vercel 拒絕切換 | 看 Summary 的「結束時固定網址指向」；多半是 token 權限或網域設定，交給 owner |
| `PRODUCTION_SMOKE_*`，Summary「結束時固定網址指向：回滾目標」 | 已切到目標，但目標也檢查失敗 | 多半是資料庫或共用服務問題；看 `/api/health` 與 Supabase。要回到原本的部署，用 `target=<回滾前的 ID>` 再跑一次 |
| 結束時「無法確認」，或 run 被取消／逾時 | 正式網址狀態不明 | 見 5.2 |

## 5. 資料庫與其他狀況

### 5.1 資料庫不會跟著回滾

兩個 workflow 都**只換程式**。資料庫的 migration 只能往前，舊版程式在新 schema 上可以運作（repo 慣例：migration 相容舊程式，見 `docs/codex-goal/PRISMA_INVARIANTS.md`）。

真的需要讓資料庫回到之前的狀態（例如 migration 弄壞了帳務資料）時，**由 owner 處理**，照 `docs/production-database-runbook.md` §8：從 migration 前的備份還原到**新的** Supabase 專案 → 暫停 webhook → 換 Vercel 的 `DATABASE_URL`／`DIRECT_URL` → 重新部署 → 對帳。這需要 owner 的私鑰與另外的明確授權，workflow 不會做。

**換過正式環境變數之後，換之前建的部署都不可再公開。** Vercel 部署在建置時就固定了當時的環境變數：換根金鑰（S8，或之後任何一次）或資料庫還原到新專案、換了連線字串之後，舊部署仍帶著舊金鑰或舊資料庫的連線。所以：

1. 換完之後只能用 `Production deploy` 重新部署（先 `skip`，驗收後再用回滾 workflow 指過去，或直接 `switch`），不能回滾到換之前建的部署。
2. 新部署 READY 並驗收後，owner 把 `PRODUCTION_ROLLBACK_NOT_BEFORE` 改成新部署的建立時間（Summary「新部署」那一行）。之後 workflow 會自動拒絕更早的部署，包括 `previous` 和部署失敗時的自動切回。

- **回滾到 A21-04（2026-12-25，migration `20261225100000_payout_cancelled_status`）之前的版本時**：告訴平台財務，在新版重新部署前不要從「平台批次出款」下載匯款檔。舊版的檔案會列出批次內所有項目，包括已付款與已取消的，送交銀行會重複匯款。
- **A22 之後的回滾界線**：A22（2026-12-29 的八項變更）以一個 commit 合進 master，回滾界線移到這個 commit。它帶的 `20261229110000_course_promoter_settlement` 登記為 `incompatible`，所以 A22 之前的 commit 不再是可回滾的目標（測試站 `staging-rollback-compat.mjs` 一律判 `BLOCKED_INCOMPATIBLE`）；A22 裡任何一項出問題都用 forward fix。萬一仍要回到 A22 之前，先做下面兩項檢查，都由 owner 決定：
  1. **有課程銷售就不可回滾**（A22-06）。先查：
     ```sql
     SELECT count(*) FROM "CourseCommissionAllocation";
     ```
     不是 0 就不要退：舊程式會讓學生那份退款留在平台，新程式記錄課程出款也會一直回 `conflict`。真的要退，照 `docs/codex-goal/PRISMA_INVARIANTS.md`〈A22-06 退版〉：退版期間停用課程商品的退款，重新部署新程式後、產生或鎖定任何月結之前，三個唯讀查詢都要是 0 列。
  2. **有預約中的較便宜方案時，回滾前二選一**（A22-03）。舊程式不會讓 `scheduled` 的方案生效，商家也看不到預約。先唯讀查出受影響的列：
     ```sql
     -- 預約中的方案（新流程沒有付款）
     SELECT s."id", s."vendorId", s."planId", s."startedAt" FROM "VendorSubscription" s WHERE s."status" = 'scheduled' ORDER BY s."startedAt";
     -- 其中已收款的（規則上線前的結帳單）
     SELECT s."id", s."vendorId", p."id" AS "paymentTransactionId", p."grossAmountCents", p."status"
     FROM "VendorSubscription" s JOIN "PaymentTransaction" p ON p."vendorId" = s."vendorId" AND p."metadata"->>'platformSubscriptionId' = s."id"
     WHERE s."status" = 'scheduled' AND p."paymentMode" = 'platform' AND p."status" IN ('paid', 'partially_refunded');
     ```
     有列時，回滾前二選一並記錄：(1) 每月 1 日由平台人員手動生效：結束舊方案、啟用預約、更新 `VendorUsageLimit` 額度，時間一律用預定的 1 日 00:00 UTC；或 (2) 改成 `schedule_cancelled` 並逐一通知商家「這次更換沒有生效」。已收款的列不論選哪一種，未生效的那筆款項由財務退款。

### 5.2 正式網址狀態不明時

出現 `revert=REVERT_FAILED`、Summary 寫「無法確認」，或部署／回滾 run 被取消、逾時：

1. 從這次 run 的 log 或 Summary 找到「切換前指向」的部署 ID（`PRODUCTION_PREVIOUS_DEPLOYMENT`／`PRODUCTION_ALIAS_BEFORE` 那一行；它在切換前就寫好了，被取消也會在）。
2. 跑 Production rollback，`target` 填那個 ID（填 ID，不要用 `previous`）。結果是 `ALREADY_ON_TARGET` 就代表本來就沒被切走。
3. 回滾 workflow 也失敗時，owner 到 Vercel → `celebrate-deal` → Domains，把正式網址手動指回那個部署。

### 5.3 同時只能跑一個

部署與回滾共用排隊群組 `production-release`，同一時間只跑一個；GitHub 只保留一筆「排隊中」，新排進來的會取消舊的那筆。

- 部署 run 進行中時，它已經佔住群組，回滾會排在後面等。目前沒有核准關卡，部署不會停下來等人，通常跑完回滾就會開始；不要為了插隊去取消正在切換正式網址的部署（取消後狀態不明，見 5.2）。若 owner 日後設了 required reviewer，部署停在等【核准】時可以在那個 run 按 **Cancel workflow**（或在核准畫面 Reject）讓回滾先開始。
- **回滾排隊中時不要再觸發部署**：群組只保留一筆排隊中的 run，新觸發的部署會把排隊中的回滾取消掉。
- 和「Production migrate」不是同一個群組：不要在部署 run 進行中跑 migration。

## 6. 正式站備份排程（production-backup.yml）

- 排程：每天台灣時間 03:17（UTC 19:17）。避開整點，GitHub 在整點常延遲。
- 觸發者名單（2.1）：手動 Run workflow 時，發起的人與這次按下的人都要在 `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 名單上；重跑排程 run 時，重跑的人要在名單上；排程的第一次執行不檢查名單。沒設名單時，手動備份與重跑一律拒絕，但排程備份照常（仍要 `PRODUCTION_BACKUP_SCHEDULE_ENABLED=true`）。
- **預設不會真的跑**：只有 repository variable `PRODUCTION_BACKUP_SCHEDULE_ENABLED` 等於 `true` 時，排程觸發的 run 才會執行；否則兩個 job 都被略過（run 列表會出現一筆 skipped，不佔 runner 時間）。手動 Run workflow 不受影響。
- 開啟：owner 到 GitHub → Settings → Secrets and variables → Actions → Variables → New repository variable，名稱 `PRODUCTION_BACKUP_SCHEDULE_ENABLED`，值 `true`。關閉：刪除它或改成其他值。
- **目前沒有核准關卡**：`backup` job 在 `production` environment，但這個 environment 沒有 required reviewer（見第 2 節 #3），所以排程開啟後每天會自動跑完，不用人按；名單＋確認字串的做法見 2.1。若 owner 日後設了 required reviewer，排程的 run 也會停下來等【核准】（workflow 無法略過），沒人核准就不會有備份，等待中的 run 也會佔住 `production-backup` 群組，手動備份會排在它後面。
- 排程沒開時，每天 03:17 仍會出現一筆被略過（skipped）的 run，它也會短暫進入 `production-backup` 排隊群組。萬一那時剛好有一筆手動備份在跑、另一筆在排隊，排隊的那筆可能被取消；看到被取消就重新觸發一次即可。
- 費用：倉庫是私人時，每次真的執行的 run 都會用 Actions 分鐘（`contract` 約 2～3 分鐘＋`backup` 約 3～5 分鐘，一天約 5～8 分鐘，一個月約 150～250 分鐘）。公開倉庫不計費。
- GitHub 會在倉庫 60 天沒有活動時自動停用排程，屆時要到 Actions 頁面重新啟用。
- 排程產生的備份 run 一樣可以當 `Production migrate` 的 `backup_run_id`（`verifyBackupRun` 接受 `schedule`），但仍限 24 小時內。

## 7. 紀錄

每跑一次填一列（從 Summary 抄，不貼連線字串或資料）。

| 日期 | workflow | run id | commit | 模式／目標 | 切換前部署 | 新部署／回滾目標 | 結果 | 觸發者（owner 授權紀錄） | 備註 |
|---|---|---|---|---|---|---|---|---|---|
| （尚未執行） | | | | | | | | | |

## 8. 已知限制與第一次執行要看的地方

| 項目 | 說明 |
|---|---|
| `autoAssignCustomDomains: false` | 這是 Vercel CLI `--skip-domain` 送出的欄位，Vercel 公開 API 文件沒有明列。第一次以 `skip` 執行時，owner 要在 Vercel 確認新部署沒有掛上任何網域；workflow 也會檢查（`PRODUCTION_DEPLOY_DOMAIN_AUTO_ASSIGNED`）。第 2 節 #4 是雙重保險 |
| 正式站 `/api/health` 不回報部署身分 | 「正式網址在服務新部署」靠 Vercel 回讀的 alias 紀錄確認，HTTP 檢查只證明服務與資料庫正常。若要更嚴格，另開 PR 讓 production 也回報 `commitSha`（需評估公開部署網址的影響） |
| 沒有比對 GitHub 上 Vercel 的部署紀錄 | 測試站會比對 `vercel[bot]` 在 GitHub 的部署紀錄；正式站的部署是這個 workflow 用自己的 token 向 Vercel 建立的，Vercel API 的回答（專案、target、commit、分支）就是依據，所以沒有再加這道 |
| `production-deploy/*` 分支 | 和測試站的 `staging-deploy/*` 一樣，每次部署建立一個分支；目前不會自動清理（正式站部署次數少）。`vercel.json` 的 `git.deploymentEnabled` 已加上 `"production-deploy/**": false`，推這種分支不會讓 Vercel 用 Preview 環境變數自動建置（測試站的 `staging-deploy/*` 不受影響）。Vercel 文件說這個設定只管 Git push 觸發的自動部署，外部流程用 API 建的部署不受影響；若第一次 S7 反而在建立部署時就被拒絕（`VERCEL_DEPLOY_CREATE_REJECTED`），或請求被接受、部署卻被標成取消（`VERCEL_DEPLOY_NOT_READY (readyState=CANCELED)`），正式網址都不受影響，開 PR 把這一行拿掉即可。注意 `vercel.json` 是依「被部署的 commit」生效：部署這個設定合併前的 commit 時，Git Preview 仍可能被觸發 |
| migration 檢查用哪一版的程式 | `migration-check` 拿著正式資料庫 secret，所以執行的檢查程式、Prisma CLI 與防護一律是受保護 master 最新版；只有 `prisma/migrations` 與 `prisma/schema.prisma` 取自要部署的 commit |
| 「切換」不是 Vercel 的 Promote | workflow 只移動正式網址這一個 alias，Vercel 介面上的「目前 Production 部署」（Current）停在最後一次 Promote 的部署（S11 那個）。因此：(1) 之後在 Vercel 新增任何網域（例如 `www`），都要在**指定部署**的 Domains 頁面指派，不要從專案 Domains 新增後讓 Vercel 自動指向 Current；(2) 不要用 Vercel 介面的 Instant Rollback 或 Promote（它們以 Current 為準，也不會經過觸發者名單與檢查），一律用這兩個 workflow；(3) S11 Promote 時，專案其他正式網域（例如 `celebrate-deal.vercel.app`）也會指向 S8 部署，之後不會跟著 workflow 移動，建議 owner 在 S11 時把 `celebrate-deal.vercel.app` 從專案網域移除或改成轉址到正式網址 |
| Cloudflare 擋檢查請求（目前不適用） | 目前不經 Cloudflare：正式網域的 DNS 在 Spaceship，直接指向 Vercel（O-7＝否，2026-11-23 確認），所以下面這段判斷目前不會觸發，只保留給日後改用 Cloudflare 代理時參考。若日後改成經過 Cloudflare 橘雲代理：GitHub runner 的 IP 打 `/api/health`、`/login` 可能被 Bot Fight Mode 或 WAF 挑戰（403／503 HTML），這會讓 `switch` 每次都檢查失敗並自動切回。workflow 把這種回應判成 `PRODUCTION_SMOKE_EDGE_CHALLENGED`（回應帶 `cf-mitigated`，或 `server: cloudflare` 加上 HTML 且沒有 `x-vercel-id`／`x-vercel-error`），和程式本身的錯誤分開。經過橘雲代理後所有回應都帶 `server: cloudflare`，所以 Vercel 或程式自己回的錯誤頁（帶 `x-vercel-*`）仍歸為一般的 smoke 失敗。檢查請求的 User-Agent 固定為 `celebratedeal-production-smoke/1`。屆時第一次 `switch` 之前，owner 要在 Cloudflare → Security → Events 確認這兩個路徑不會挑戰 GitHub runner；需要時加一條只針對這兩個路徑的略過規則（例如 URI Path 等於 `/api/health` 或 `/login`，且 User-Agent 等於上面的值）。User-Agent 可以被偽造，所以這條規則只放寬這兩個唯讀路徑，不要放寬整個網站 |
| 第一次正式執行 | 以上都只有單元測試與結構測試；第一次在正式站執行（切換手冊 S7）時，主對話要和 owner 一起看每一步 |

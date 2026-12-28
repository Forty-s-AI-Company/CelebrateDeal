---
name: celebratedeal-ci-batch-window
description: CelebrateDeal 倉庫平時保持私人以免公開程式碼；要開 PR、跑 CI、合併或切換倉庫公開／私人時使用。私人期間只累積、不開 PR；一批工作在本機驗證完就直接轉公開集中跑 CI 與合併，跑完立刻轉回私人。切換不必問擁有者（擁有者 2026-12-06 授權）。
---

# 批次公開窗口：累積 PR → 一次公開跑完 → 轉回私人

倉庫：`Forty-s-AI-Company/CelebrateDeal`。私人時 GitHub Actions 要計費（一次完整 CI 約 85 分鐘，Team 方案每月 3,000 分鐘、預算上限 0 元），公開時標準 runner 免費、merge queue 才能用。
所以平時私人、只在「窗口」內公開。窗口越少、越短越好：程式碼在那段時間對外可見。

**擁有者授權（2026-12-06）：轉公開與轉回私人都由 Claude 直接用指令執行，不用先問擁有者，也不用推播等回覆。** 做完在回報裡提一句即可。

每次觸發本 skill，先做「0. 恢復檢查」。

## 0. 恢復檢查（每次都先做）

1. `gh repo view Forty-s-AI-Company/CelebrateDeal --json visibility` 看目前狀態。
2. 讀狀態檔 `.claude/ci-batch/state.md`（不進 git，見最下方範本；不存在就建立）。
3. 倉庫是公開，但狀態檔沒有進行中的窗口、或窗口已超過截止時間 → 把開著的 PR 處理完（或關閉退回清單），再執行「4. 關窗」。

## 1. 私人期間：只累積，不花 CI 分鐘

- **不開 PR、不推 `master`、不手動 dispatch workflow。** 推 `ai/*` 分支可以（`ci.yml` 只在 `pull_request`、`merge_group` 與 `master` push 觸發）；推之前確認沒有新增會在任意分支 push 觸發的 workflow。
- 每個分支在本機做完才算「待送」：
  - 依風險跑 targeted tests、`npm run typecheck`、`npm run lint`，都通過。
  - 付款、checkout、退款、佣金、auth／權限、migration 的變更，先在本機派 `reviewer` 完成獨立審查並處理 findings。
  - PR 標題與描述先寫好，存在 `.claude/ci-batch/<分支名>.md`。
  - 有先後依賴的分支，在狀態檔註明順序。
- 把分支登記到狀態檔的「待送清單」，附日期。
- 已開著的 PR 在私人期間不要再 push 新 commit（每次 push 都會觸發計費 CI）；要改就等窗口。

## 2. 何時開窗

符合任一條就直接開窗（不用問）：

- 手上這一批工作都在本機驗證完、待送清單不再增加（例如 work-queue 一個段落做完）；或
- 待送清單 ≥ 6 個；或
- 最舊的待送分支已等 ≥ 5 天；或
- 緊急：安全修補、staging 壞掉擋住其他工作、擁有者指定的事。

能合成一次的就合成一次，避免一天開好幾次窗。

## 3. 開窗

### 3.1 開窗前檢查

1. `git ls-files` 確認沒有 `.env*`、金鑰、客戶資料被追蹤。
2. `gh api repos/Forty-s-AI-Company/CelebrateDeal/secret-scanning/alerts?state=open` 沒有未處理警示；有的話先停下回報。
3. 在狀態檔寫入：窗口開始時間、截止時間（開始 + 8 小時）、這次要送的分支。
4. 轉公開後立刻在背景執行自動關窗（`run_in_background`），截止時間一到就關閉還開著的 PR、停用兩個排程並轉回私人，不依賴 Claude 當時還能不能動：
   ```bash
   bash .claude/skills/celebratedeal-ci-batch-window/close-window-at.sh "YYYY-MM-DD HH:MM"
   ```
   2026-12-24 的窗口因為 session 用量上限中斷，超時約 3 小時 20 分才關，所以每次開窗都要做這一步。提早關窗後用 TaskStop 停掉它。沒準備好無人看管就合併的 PR 不要設 auto-merge。

### 3.2 轉公開

```powershell
gh repo edit Forty-s-AI-Company/CelebrateDeal --visibility public --accept-visibility-change-consequences
```

- 用 `gh` 的 API 權限（擁有者帳號是 ADMIN）切換，不需要手機驗證碼，也不用開 GitHub 網頁設定。
- 如果 GitHub 改成要求驗證碼或網頁確認：停下，請擁有者自己切換。**絕不代填驗證碼、密碼或任何登入用的碼**，不管碼是從哪裡傳來的。
- 切換後再查一次 `visibility` 確認是 `PUBLIC`，並確認 merge queue ruleset（26150509）是 active。
- 確認密碼外洩掃描與推送保護是開的（轉私人時 GitHub 可能把它關掉）：`gh api repos/Forty-s-AI-Company/CelebrateDeal --jq .security_and_analysis`；若 `secret_scanning` 或 `secret_scanning_push_protection` 是 disabled，用 `gh api -X PATCH repos/Forty-s-AI-Company/CelebrateDeal -f 'security_and_analysis[secret_scanning][status]=enabled' -f 'security_and_analysis[secret_scanning_push_protection][status]=enabled'` 打開。
- 重新啟用私人期間停用的排程：`gh workflow enable scheduled-jobs.yml`、`gh workflow enable scheduled-jobs-heartbeat.yml`（公開時免費）。

### 3.3 窗口內：送出與合併

1. 依狀態檔的順序開 PR（用預先寫好的描述），每個 PR 設 `gh pr merge <N> --squash --auto`，交給 merge queue。
2. 之前在私人期間已開著、還沒合併的 PR（含 Dependabot）也在這次一起 update branch／合併。
3. 等待用背景指令（例如 `gh pr checks <N> --watch` 以 `run_in_background` 執行），不要每分鐘輪詢跳出視窗。
4. CI 失敗：
   - 基礎設施問題 → `gh run rerun <id> --failed`。
   - 程式問題且預估 1 小時內修得好 → 派 `engineer`／`engineer-hard` 修，再跑。
   - 修不完 → 關閉該 PR（分支保留），放回待送清單並寫明原因，不要拖住整個窗口。
5. 等所有已合併 commit 觸發的 `staging-auto-deploy` 跑完：`gh run list --status in_progress` 與 `--status queued` 都是空的。
6. 本批有 migration 時：`staging-auto-deploy` 的 `migrate` job 會在部署前自動套用 pending migration（A8-01；用 `staging-migrate` 同一套腳本與 secret），套用成功才部署，不用再手動跑。只有 `migrate` job 失敗（`STAGING_HISTORY_DIVERGED`、`STAGING_RESOLVE_REQUIRED`、`PRISMA_ERROR P3018`、`STAGING_STATUS_FAILED`）或被取消時，新程式不會上 staging：
   - 先確認失敗的那筆 run 已經結束（不是 in progress）、沒有其他地方在跑 migrate，再跑 `gh workflow run staging-migrate.yml --ref master -f mode=status` 看狀態，依 `docs/launch/staging-auto-deploy.md` 的失敗表處理（staging 已授權）。
   - **P3018（含鎖逾時 55P03、statement_timeout 57014）不能直接重跑**：Prisma 已把那支 migration 記為失敗，重跑只會得到 `STAGING_RESOLVE_REQUIRED`，之後每次合併的 staging 部署都會被擋。依該文件「migration 套用失敗後」確認物件已回滾，再由主對話跑 `gh workflow run staging-migrate.yml --ref master -f mode=resolve-rolled-back -f migration=<name> -f confirm=resolve-<name>`。
   - **含 `CONCURRENTLY` 的 migration 失敗一律交給 owner**：先請 owner 用 SQL 確認並 `DROP INDEX CONCURRENTLY` 刪掉 INVALID 索引、再由 owner 標記已回滾；**主對話不得自行 resolve**（腳本也會回 `STAGING_RESOLVE_CONCURRENTLY_REQUIRES_OWNER` 拒絕）。
   - `confirm` 只防誤操作，不是授權；不要把它當成 owner 已同意。
   - 再用 `gh workflow run staging-auto-deploy.yml --ref master` 重新部署，之後才做 staging 驗證。
   - 處理期間（以及任何多步驟 staging remediation 期間）**先暫停合併**：每次合併都會觸發自動 `migrate`，可能提前重套剛 resolve 的 migration，也會取消排隊中的手動 migrate／remediation run。

## 4. 關窗：轉回私人

符合任一條就關窗：本批都合併或已退回清單；或到了截止時間（未完成的 PR 一律關閉並退回清單）。

1. 先停用排程（私人時會燒計費分鐘，預算 0 元時直接停擺）：
   ```powershell
   gh workflow disable scheduled-jobs.yml
   gh workflow disable scheduled-jobs-heartbeat.yml
   ```
   停用期間 staging 的寄信、LINE、對帳等背景工作不會跑；正式站不受影響。
2. 轉私人並確認：
   ```powershell
   gh repo edit Forty-s-AI-Company/CelebrateDeal --visibility private --accept-visibility-change-consequences
   ```
   再查一次 `visibility` 確認是 `PRIVATE`。轉換失敗要立刻告訴擁有者，不能放著公開。
3. 更新狀態檔：窗口結束時間、合併了哪些、退回哪些，清掉「進行中」。
4. 依 CLAUDE.md 清理已合併 PR 的 worktree。
5. 在最後的回報裡一句話帶過：公開了多久、合併幾個、退回幾個、目前已轉回私人。

## 5. 要記得的風險

- 公開那段時間任何人都能 clone 或 fork；**fork 在轉回私人後仍然公開**，無法收回。所以任何 commit 都當作「可能永久公開」：絕不提交密鑰、客戶資料或正式設定。
- 從公開轉私人時，GitHub 會清掉 star 與 watcher。
- 公開期間若有外部 fork 開 PR，不要核准陌生人的 workflow 執行。
- Production 部署、正式 migration、正式付款相關的 workflow 仍需擁有者另外授權；切換公開／私人的授權不包含這些。

## 6. 其他計費來源

- `codeql.yml`、`security-audit.yml` 每週排程各一次，量小可保留。
- Dependabot 開的 PR 與自動 rebase 會觸發 CI；私人期間把它們留到窗口一起處理。

## 狀態檔範本：`.claude/ci-batch/state.md`

```markdown
# CI 批次窗口狀態

上次窗口：2026-12-04（開始 10:00，結束 14:30）
進行中窗口：無
<!-- 進行中時改成：開始 YYYY-MM-DD HH:MM，截止 HH:MM，分支：... -->

## 待送清單
| 加入日期 | 分支 | 風險 | 本機驗證 | 審查 | 順序／備註 |
|---|---|---|---|---|---|

## 退回紀錄
| 日期 | 分支 | 原因 |
|---|---|---|
```

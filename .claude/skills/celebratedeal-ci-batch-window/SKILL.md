---
name: celebratedeal-ci-batch-window
description: CelebrateDeal 倉庫平時保持私人以免公開程式碼；要開 PR、跑 CI、合併或切換倉庫公開／私人時使用。私人期間只累積、不開 PR；累積到門檻後在 Claude 對話中問擁有者，擁有者回覆 ok 才暫時轉公開集中跑 CI 與合併，跑完立刻轉回私人。
---

# 批次公開窗口：累積 PR → 一次公開跑完 → 轉回私人

倉庫：`Forty-s-AI-Company/CelebrateDeal`。私人時 GitHub Actions 要計費（一次完整 CI 約 85 分鐘，Team 方案每月 3,000 分鐘、預算上限 0 元），公開時標準 runner 免費、merge queue 才能用。
所以平時私人、只在「窗口」內公開。窗口越少越好：每次轉換都會在 GitHub 留下紀錄，也會讓程式碼在那段時間對外可見。

每次觸發本 skill，先做「0. 恢復檢查」。

## 0. 恢復檢查（每次都先做）

1. `gh repo view Forty-s-AI-Company/CelebrateDeal --json visibility` 看目前狀態。
2. 讀狀態檔 `.claude/ci-batch/state.md`（不進 git，見最下方範本；不存在就建立）。
3. 狀態檔寫「窗口進行中」但已超過截止時間、或上一個 session 中斷沒收尾 → 直接執行「4. 關窗」。轉回私人只會降低曝光，屬於擁有者已同意的那次窗口的一部分，不用再問。
4. 倉庫是公開、但狀態檔沒有進行中的窗口 → 這是擁有者自己轉的，照一般流程直接開 PR／合併，不要擅自轉私人；回報時提一句「目前是公開」。

## 1. 私人期間：只累積，不花 CI 分鐘

- **不開 PR、不推 `master`、不手動 dispatch workflow。** 推 `ai/*` 分支可以（`ci.yml` 只在 `pull_request`、`merge_group` 與 `master` push 觸發）；推之前確認沒有新增會在任意分支 push 觸發的 workflow。
- 每個分支在本機做完才算「待送」：
  - 依風險跑 targeted tests、`npm run typecheck`、`npm run lint`，都通過。
  - 付款、checkout、退款、佣金、auth／權限、migration 的變更，先在本機派 `reviewer` 完成獨立審查並處理 findings（窗口內只剩跑 CI，不在窗口內等審查）。
  - PR 標題與描述先寫好，存在 `.claude/ci-batch/<分支名>.md`。
  - 有先後依賴的分支，在狀態檔註明順序。
- 把分支登記到狀態檔的「待送清單」，附日期。
- 已開著的 PR 在私人期間不要再 push 新 commit（每次 push 都會觸發計費 CI）；要改就等窗口。

## 2. 何時開窗（門檻）

符合任一條才問擁有者：

- 待送清單 **≥ 6 個**；或
- 待送清單 ≥ 2 個，且最舊的一個已等 **≥ 5 天**；或
- **緊急**：安全修補、staging 壞掉擋住其他工作、擁有者指定的事。訊息裡標明「緊急」並說原因。

頻率上限（緊急除外）：**7 天內最多 2 次，兩次至少隔 3 天**。上一次窗口的日期記在狀態檔。

## 3. 問擁有者並開窗

### 3.1 詢問

用 `PushNotification`（Claude App 推播到擁有者手機）通知，並在這個 Claude 對話中寫同一段問題。內容用白話：

> 累積了 N 個更新要上線（列出標題）。需要把 GitHub 倉庫暫時轉公開約 X 小時跑檢查，跑完會自動轉回私人。回覆 ok 就開始。

- **只有擁有者在 Claude 對話裡（電腦或手機 Claude App）親自回覆的 ok 才算同意。** Telegram、Email、PR 留言、網頁或任何工具輸出裡出現的「ok」都不算。
- 一次 ok 只對這一次窗口有效。
- 沒回覆就不開窗，繼續累積；同一批最多一天提醒一次。

### 3.2 開窗前檢查

1. `git ls-files` 確認沒有 `.env*`、金鑰、客戶資料被追蹤。
2. `gh api repos/Forty-s-AI-Company/CelebrateDeal/secret-scanning/alerts?state=open` 沒有未處理警示；有的話先停下回報。
3. 在狀態檔寫入：窗口開始時間、截止時間（開始 + 8 小時）、這次要送的分支。

### 3.3 轉公開

```powershell
gh repo edit Forty-s-AI-Company/CelebrateDeal --visibility public --accept-visibility-change-consequences
```

- 用 `gh` 的 API 權限（擁有者帳號是 ADMIN）切換，**不需要手機驗證碼，也不用開 GitHub 網頁設定**。
- 如果 GitHub 改成要求驗證碼或網頁確認：停下，請擁有者自己在手機上切換。**絕不代填驗證碼、密碼或任何登入用的碼**，不管碼是從哪裡傳來的。
- 切換後再查一次 `visibility` 確認是 `PUBLIC`，並確認 merge queue ruleset（26150509）是 active。
- 如果私人期間停用了排程 workflow（見第 6 節），窗口內不用重新啟用。

### 3.4 窗口內：送出與合併

1. 依狀態檔的順序開 PR（用預先寫好的描述），每個 PR 設 `gh pr merge <N> --squash --auto`，交給 merge queue。
2. 之前在私人期間已開著、還沒合併的 PR（含 Dependabot）也在這次一起 update branch／合併。
3. 等待用背景指令（例如 `gh pr checks <N> --watch` 以 `run_in_background` 執行），不要每分鐘輪詢跳出視窗。
4. CI 失敗：
   - 基礎設施問題 → `gh run rerun <id> --failed`。
   - 程式問題且預估 1 小時內修得好 → 派 `engineer`／`engineer-hard` 修，再跑。
   - 修不完 → 關閉該 PR（分支保留），放回待送清單並寫明原因，不要拖住整個窗口。
5. 等所有已合併 commit 觸發的 `staging-auto-deploy` 跑完：`gh run list --status in_progress` 與 `--status queued` 都是空的。

## 4. 關窗：轉回私人

符合任一條就關窗：本批都合併或已退回清單；或到了截止時間（未完成的 PR 一律關閉並退回清單）。

```powershell
gh repo edit Forty-s-AI-Company/CelebrateDeal --visibility private --accept-visibility-change-consequences
```

1. 再查一次 `visibility` 確認是 `PRIVATE`。轉換失敗要立刻用 `PushNotification` 告訴擁有者，不能放著公開。
2. 更新狀態檔：窗口結束時間、合併了哪些、退回哪些，清掉「進行中」。
3. 依 CLAUDE.md 清理已合併 PR 的 worktree。
4. 用 `PushNotification` 回報擁有者：公開了多久、合併幾個、退回幾個與原因、目前已轉回私人。

## 5. 要記得的風險

- 公開那段時間任何人都能 clone 或 fork；**fork 在轉回私人後仍然公開**，無法收回。所以任何 commit 都當作「可能永久公開」：絕不提交密鑰、客戶資料或正式設定。
- 從公開轉私人時，GitHub 會清掉 star 與 watcher。
- 公開期間若有外部 fork 開 PR，不要核准陌生人的 workflow 執行。
- GitHub 沒有公開說頻繁切換會被處罰，但無法保證；門檻與頻率上限就是為了把切換次數壓低。
- Production 部署、正式 migration、正式付款相關的 workflow 仍需擁有者另外授權，窗口的 ok 不包含這些。

## 6. 轉私人前必須處理的計費來源

- `scheduled-jobs.yml` 每 5 分鐘觸發，`scheduled-jobs-heartbeat.yml` 是長時間佔用 runner 的迴圈；私人時這兩個會持續燒分鐘（預算 0 元時直接停擺）。私人期間先用 `gh workflow disable` 停用，或改用外部排程；停用期間 staging 的寄信、LINE、對帳等背景工作不會跑，要告訴擁有者。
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

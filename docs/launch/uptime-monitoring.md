# 外部可用性監控設定（給 owner）

- 日期：2026-12-23
- 目的：正式站公開後，網站或資料庫掛掉時，在使用者回報之前就收到 Email。程式內的排程 heartbeat（`ops/cloudflare/scheduled-jobs-worker`）只監控排程，不會告訴你網站打不開。
- 時機：**公開網域（[切換手冊](production-cutover-runbook.md) S11）之後才建立**。公開之前正式網址不存在，監控只會一直報警。
- 費用：用任何一個有免費方案的外部監控服務即可（例如 UptimeRobot、Better Stack、Healthchecks；不指定廠牌）。

## 設定

| 項目 | 值 |
|---|---|
| 監控類型 | HTTP(s)／Keyword 都可；以能檢查回應內容的類型為佳 |
| 網址 | `https://<正式網域>/api/health`（例如目前記錄的正式網域，見 `docs/runbooks/production-deploy-rollback.md` 第 1 節） |
| 方法 | GET |
| 間隔 | 每 5 分鐘 |
| 預期結果 | HTTP 狀態碼 200，且回應 JSON 的 `ok` 為 `true`（看得到 `"ok":true` 即可；若服務支援關鍵字檢查，關鍵字填 `"ok":true`） |
| 失敗判定 | 連續 2 次失敗才通知（避免單次網路抖動誤報） |
| 通知 | Email 寄給 owner 自己的信箱 |

## 回應長什麼樣

`/api/health`（`src/app/api/health/route.ts`）會查一次資料庫：

- 正常：HTTP 200，`{"ok":true,"database":"ok",...}`。
- 資料庫連不上：HTTP 503，`{"ok":false,"database":"failed",...}`。

所以「200 且 `ok` 為 `true`」同時代表網站活著、資料庫連得上。

## 注意

- 只監控 `/api/health`。**不要監控需要登入的頁面**（會被導去登入頁，或要你把帳號密碼交給第三方服務）。
- 監控網址**不要帶任何密鑰或 token**；`/api/health` 不需要驗證，也不會回傳任何機密。
- 不要把監控頻率調得比 5 分鐘更密，也不要同時對多個路徑監控；這個端點每次都會查一次資料庫。
- 收到警報時：先自己開 `/api/health` 看是 503（資料庫）還是連不上（網站或網域）；回滾與部署問題照 [production-deploy-rollback.md](../runbooks/production-deploy-rollback.md)，資料庫問題看 Supabase 狀態。
- 之後若改了正式網域，記得同步改監控網址。

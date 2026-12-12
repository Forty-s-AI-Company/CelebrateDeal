# Staging 影片永久刪除 smoke Runbook（A13-02，驗證 A8-09）

適用：`.github/workflows/staging-stream-delete-smoke.yml`、`scripts/staging-stream-delete-smoke.mjs`、`POST /api/admin/ops/cloudflare/video-delete-smoke`。

目的：A8-09（#812）的永久刪除假設 Cloudflare Stream 對「已刪除的 uid」回 **404＋錯誤碼 10003**，而帳號 ID 錯誤之類的 404 是別的錯誤碼；另外假設成功刪除的回應能被 `deleteStreamVideo` 判斷為「已刪除」。這三點只有在真的 Cloudflare 上才能確認。這支 smoke 只在 staging 跑，用合成影片驗證，不碰 Production。

## 1. 它做什麼

1. 透過固定 staging 網址的 smoke 上傳端點（`OPS_SMOKE_SECRET`、部署設定的 `SMOKE_VENDOR_ID`）建立**一支新的**合成影片，名稱是 `Staging Synthetic Delete Smoke <隨機 uuid>`，上傳 repo 內 1 秒的固定測試檔（`scripts/fixtures/staging-stream-one-second.mp4`，SHA-256 固定）。runner 記下這次建立的影片 ID 與 Stream uid（只放在記憶體）。
2. 最多等 90 秒讓影片就緒（沒就緒也繼續；收據的 `ready` 會記錄）。
3. 呼叫 `POST /api/admin/ops/cloudflare/video-delete-smoke`，由應用程式走商家按鈕同一套程式：封存（`archiveLoadedVideo`）→ 永久刪除（`permanentlyDeleteVideo`：名稱確認、引用檢查、租約、刪除失敗記錄自動重試），並寫稽核（`actorLabel=ops:stream_delete_smoke`）。
4. 資料庫標為 `deleted` 後，端點對**同一個 uid** 再做三個探測：
   - 用正式的 `deleteStreamVideo` 再刪一次（預期 404＋10003，程式判斷 `not_found`）；
   - `GET` 讀一次（只記錄）；
   - 以不存在的帳號 ID（32 個 0）`DELETE` 一次（預期程式判斷為失敗，不能當成已刪除）。
   剛刪完時 Cloudflare 可能還回 200，runner 會間隔 10 秒最多再問兩次。
5. 任何一步失敗都會用同一個端點刪掉**這次建立的**影片（收據 `cleanup`）。

## 2. 安全邊界

- 端點只在 staging 專案的部署開放：`VERCEL_ENV=preview`、Vercel 專案 ID 是 staging（`WP4_STAGING_BINDING`）、`NEXT_PUBLIC_APP_URL` 是固定 staging 網址，而且資料庫身分檢查是 staging（`getStagingDatabaseIdentityReport`）。Production、正式專案或其他專案的 Preview、本機一律回 404，而且在認證、讀 body、連資料庫之前就擋下（所以沒帶 secret 也看不出端點存在）。只認 `OPS_SMOKE_SECRET`，`JOB_SECRET` 不通。
- 伺服器端保證的範圍是：`SMOKE_VENDOR_ID` 名下、名稱是上面的合成前綴＋uuid、`cloudflare_stream`、建立未滿 2 小時，而且呼叫端提供的 uid 等於資料庫裡的 uid。「只會刪本次 run 建立的影片」是靠 uid 只存在 runner 記憶體與 staging 資料庫來保證的，伺服器本身分辨不出是哪一次 run。任一條件不符（或找不到影片）回 409，什麼都不做；封存前會鎖住該列再檢查一次，檢查失敗不封存、不進入「刪除中」、不寫重試紀錄。真正送出 Cloudflare 刪除前還有第二道 uid 檢查；若被擋下，會在同一個交易裡鎖列、把列從「刪除中」退回「已封存」，只在確實退回時刪掉本次租約新建的重試紀錄（呼叫前就存在的重試紀錄一律保留），並寫一筆 `video_delete_conflict` 稽核（`reason: "smoke_uid_guard"`）。端點不接受 caller 指定的 uid 清單，也沒有列舉功能。
- 寫入 Cloudflare 的只有：建立 1 支上傳、刪除這支影片（App 路徑一次＋再刪探測，最多 3 次，都是同一個 uid）、以不存在帳號 ID 對同一 uid 的 DELETE（不可能刪到任何東西）。
- 與商家刪除相同的共用 uid 保護：如果任何其他未刪除的影片列（任何商家）還在用這個 uid，App 不呼叫 Cloudflare，smoke 也**不做任何探測**，收據記 `probesSkipped: "shared_uid"`。
- GitHub runner 沒有 Cloudflare 憑證；Cloudflare 呼叫都在 staging 應用程式內，用 staging 的 Vercel 環境變數。
- 收據與日誌只有 HTTP 狀態、本文種類、`success`、錯誤碼數字、PASS/FAIL 與計數；沒有 token、uid、影片 ID、名稱或網址（`resourceReceiptDigest` 是 `sha256(videoId:uid:title)`，只用來對照）。
- 沿用既有 staging workflow 的防護：只能從受保護的 `master` 手動觸發、最小權限（`contents: read`、`deployments: read`）、先驗 Preview lineage 與固定 alias 才注入 secret、`environment.deployment: false`。

## 3. 怎麼執行

前提：要驗證的程式已部署到 staging（固定 alias 指向該 commit），staging 已設定 `OPS_SMOKE_SECRET`、`SMOKE_VENDOR_ID`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_STREAM_TOKEN`（既有 `staging-stream-resource-smoke.yml` 用的同一組）。

1. 從 staging 部署紀錄取得 `source_sha`（40 碼）與不可變 Preview host。
2. GitHub Actions → **Staging Stream delete smoke** → Run workflow（branch `master`），填 `source_sha` 與 `deployment_host`。
3. 跑完下載 artifact `celebratedeal-staging-stream-delete-smoke`（`celebratedeal-staging-stream-delete.json`），或看步驟輸出的同一行 JSON。

指令列（等同）：

```bash
gh workflow run staging-stream-delete-smoke.yml --ref master \
  -f source_sha=<40 碼 commit> -f deployment_host=<preview host>
```

## 4. 怎麼看結果

| 欄位 | 意義 |
| --- | --- |
| `result` | `PASS`／`FAIL`／`BLOCKED`（綁定沒過，什麼都沒做） |
| `reason` | `ALL_CHECKS_PASSED` 或第一個沒過的檢查（見下） |
| `firstDelete` | App 路徑那次 DELETE 的實際回應：`httpStatus`、`bodyKind`（`json`／`empty`／`non_json`）、`success`、`errorCodes`、`resultKind`、`interpretedAs` |
| `repeatDelete` | 再刪同一 uid 的回應；預期 `404`、`errorCodes` 含 `10003`、`interpretedAs: "not_found"` |
| `read` | `GET` 同一 uid 的回應（只記錄） |
| `wrongAccountDelete` | 不存在帳號 ID 的回應；預期 `interpretedAs: "error"` |
| `dbState` | `status: "deleted"`、`readyCleared`、`retryRowsCleared`、`uidRetained` 都應為 true |
| `probesSkipped` | 通常是 `null`；`shared_uid` 代表 uid 還被其他影片列使用，所以沒有探測 |
| `deleteSmokeHttpStatus`／`deleteSmokeRejection` | 主流程刪除呼叫的 HTTP 狀態與被拒原因（成功時原因是 `null`，見下方 `DELETE_SMOKE_*`） |
| `cleanupHttpStatus`／`cleanupRejection` | 清理呼叫的 HTTP 狀態與被拒原因；沒有清理呼叫時是 `null` |
| `evidenceSource` | `{ appDeletion, probes }`：這兩組欄位來自 `delete_call`、`cleanup_call` 或 `null` |
| `cleanup` | `DONE`（已刪）、`NOT_NEEDED`、`PENDING_RETRY_JOB`（停在刪除中，排程重試會接手）、`FAILED`、`NOT_IDENTIFIABLE`（建立結果不明，無法指認） |

`reason` 的意思與處理：

- `NOT_FOUND_CODE_MISMATCH`：已刪除的 uid **不是** 404＋10003。這代表 A8-09 的假設不成立：商家重按刪除或排程重試時，已刪掉的影片會一直被當成失敗。**不要猜著改程式**；把 `repeatDelete` 的狀態碼與錯誤碼記到 `docs/work-queue.md` C 段，依實際值修 `interpretStreamDeleteResponse` 並補測試。
- `WRONG_ACCOUNT_TREATED_AS_DELETED`：帳號錯誤的回應被判斷成已刪除，這是會誤標資料的嚴重問題，Production 上線前必須先修。
- `SUCCESS_RESPONSE_MISMATCH`：成功刪除的回應格式與程式判斷不一致（看 `firstDelete`）。
- `APP_DELETE_NOT_CONFIRMED`：App 路徑沒刪成（看 `appDeletion`，例如 `provider_failed` 與 `providerStatus`）。
- `DB_STATE_MISMATCH`：資料庫狀態不對（看 `dbState`）。
- `PROBES_SKIPPED_SHARED_UID`：uid 還被其他影片列使用，App 只標記本列、沒有刪 Cloudflare 檔案，也沒有探測。新建的 uid 不應該共用，出現時先查是哪一列在用同一個 uid。
- `CREATE_*`／`UPLOAD_*`／`DELETE_SMOKE_*`：前置步驟失敗，與 Cloudflare 刪除語意無關，先看 staging 設定與 log。端點被拒時看 `deleteSmokeRejection`（清理呼叫的是 `cleanupRejection`）：
  - `RUNTIME_NOT_STAGING`（HTTP 404）：部署不符合 staging 綁定（專案 ID、網址或資料庫身分）。端點只有這種情況回 404。
  - `VIDEO_NOT_FOUND`（HTTP 409）：smoke vendor 名下找不到這支影片。
  - `NOT_THIS_RUNS_VIDEO`（HTTP 409）：影片不符合合成前綴／uid／2 小時等條件，或刪除時第二道 uid 檢查擋下。
  - `STREAM_NOT_CONFIGURED`（HTTP 503）：staging 沒設定 Cloudflare 憑證。
  - `UNAUTHORIZED`（HTTP 401）：`OPS_SMOKE_SECRET` 不對；`OTHER`：其他狀態（例如逾時、`delete_smoke_failed`），看 `deleteSmokeHttpStatus`。
- 第一次呼叫失敗但清理呼叫成功時，清理拿到的值仍會寫進收據，結果維持 FAIL，需要重跑才算驗證。`evidenceSource` 標示這些值的來源：`appDeletion` 指 `archive`／`appDeletion`／`firstDelete`，`probes` 指 `repeatDelete`／`read`／`wrongAccountDelete`；值是 `delete_call`（主流程的刪除呼叫）、`cleanup_call`（清理呼叫）或 `null`（沒有取得）。`cleanup_call` 時的 `appDeletion` 可能是 `alreadyDeleted: true`、`firstDelete: null`（第一次呼叫其實已在伺服器端刪完），不能當作第一次刪除的證據。

## 5. 清理失敗時

`cleanup` 是 `FAILED` 或 `NOT_IDENTIFIABLE` 時，staging 的 smoke vendor 可能留下一支名稱為 `Staging Synthetic Delete Smoke <uuid>` 的合成影片：

- runner 不輸出影片 ID 與 uid，所以重跑 workflow **不會**清掉上一次留下的影片（新 run 只處理自己的影片）。
- 由 staging 後台以 smoke vendor 的身分把該影片封存後永久刪除（商家按鈕，同一套程式），或留給 staging 合成資料清理（R-08）。停在「刪除中」的影片由每日自動重試（A9-06）接手。
- 建立後沒有上傳檔案的 direct upload，Cloudflare 會在上傳期限過後讓它失效；資料庫那一列仍需照上面方式處理。

## 6. 已知限制

- 只驗 staging 的 Cloudflare 帳號；Production 帳號的回應格式預期相同，但未直接驗證。
- 端點是 staging 專案限定的營運工具，不是商家功能；它不經過商家 session／CSRF，但封存與刪除的資料庫邏輯與商家按鈕共用同一段程式。
- 錯誤碼 10003 的意義來自 Cloudflare API 慣例，以 smoke 實測結果為準。

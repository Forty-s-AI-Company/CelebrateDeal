# 測試站壓力測試（A12-02，R-14）

最後更新：2026-12-12

## 這是什麼

這份流程用模擬觀眾與買家同時打測試站，回答兩個問題：

1. 封測規模下撐不撐得住：例如一場直播 100～300 位觀眾同時在線、看直播、提問，加上 10～30 人同時結帳。
2. 限流服務（Upstash）故障時，A8-02（#811）做的備援是否照設計運作：觀眾與結帳照常，只有重設密碼等少數操作暫停。

工具：

- Workflow：`.github/workflows/staging-load-test.yml`（只能手動觸發）
- 壓測程式：`scripts/staging-load-test.mjs`（規劃、執行、彙整三個指令）
- 合成商家：`scripts/staging-load-test-fixture.ts`（建立與清除）
- 測試：`scripts/staging-load-test.test.mjs`、`scripts/staging-load-test-workflow.test.mjs`、`scripts/staging-load-test-fixture.db.test.ts`

## 安全設計

- **只會打測試站**：遠端目標只有寫死在程式裡的 `celebrate-deal-staging.carry-digital-nomad.in.net`，不是輸入值。開始前每台測試機先查 `/api/health`，必須看到測試站 Preview 部署的身分（40 碼 commit、`celebrate-deal-staging-*.vercel.app`、`vercel-edge`）。正式站不回這些資訊，所以就算網址被改也會在送出第一個壓測請求前停下。
- **每個請求都檢查網址**：不在測試站網域上的網址會直接被拒絕；不跟隨轉址。
- **不付款**：結帳只做到伺服器回傳 PayUni Sandbox 付款表單為止，表單不會被送出。訂單停在「待付款」，清理時一起刪除。
- **合成資料**：每次執行建立一個新的合成商家（`synthetic-loadtest-<12 碼>`，Email 網域 `loadtest.example.test`），沒有登入帳號、沒有收款設定。直播用的影片是 `video.example.test` 的網址，不會呼叫 Cloudflare。結帳與報名用的 Email 是 Resend 官方測試信箱（`delivered+…@resend.dev`），不會寄到真人。
- **一定清理**：不論成功、失敗或中途取消，最後的 cleanup 都會**先**刪除這次的合成商家，連帶刪掉觀眾紀錄、觀看分鐘、提問、報名、待寄信件、訂單與待付款紀錄；之後才順便清兩小時前留下的舊壓測商家（每次最多 50 個）。只有「slug 與 Email 兩個記號都相符」的商家會被動到。刪不掉時改成凍結商家：公開頁、結帳與寄信都會略過它，**而且這次的 cleanup 會失敗（變紅）**，處理方式見下面「cleanup 失敗（變紅）」。
- **上限**：觀眾最多 300、結帳最多 30、報名最多 10、持續最多 600 秒、進場最多 300 秒；每台測試機最多 40 位觀眾、4 筆結帳、5 筆報名，並且有請求數上限。**觀眾超過 50 位時，必須把 `upstash_isolated_confirmed` 設成 true**（見「觸發前檢查」第 3 點），否則規劃步驟直接失敗、不會送出任何請求。
- **自動提早停止**：最近 30 秒內，伺服器錯誤（5xx、逾時、連線失敗）超過 10%，或被限流（429）達到一半；入場連續 30 次被 429；或測試站在壓測期間換了部署（每分鐘查一次 `/api/health`），那台測試機就停下。停下時還在路上的請求會立刻取消，不會再等它們逾時。
- **權限最小**：只有建立與清理合成商家的兩個步驟拿得到 `STAGING_DATABASE_URL`；送壓測請求的測試機沒有任何密鑰。只能從受保護的 master 觸發，同時只會跑一次（`concurrency: staging-load-test`）。

## 觸發前檢查

1. 測試站已經部署到要測的版本（`staging-auto-deploy.yml` 成功）。
2. `/api/admin/preflight` 的 `rateLimit.provider` 是 `upstash_redis`（`docs/progress-overview.md` 的 owner 待辦第 10 項）。如果還是 `cloudflare_waf`，測試站的 App 不會計數，跑出來的 429 比例沒有意義，請先請 owner 修正。
3. **確認 staging 與 production 不共用同一個 Upstash 資料庫（由 owner 在 Upstash／Vercel 後台確認），未確認前只能跑觀眾 ≤50 的小規模。** 做法：在 Vercel 分別打開 `celebrate-deal-staging`（Preview）與正式站專案（Production）的環境變數，比對 `UPSTASH_REDIS_REST_URL` 指向的資料庫名稱或主機是否不同（只比對、不要把值貼到任何地方），再到 Upstash 後台確認兩個資料庫是分開的。原因：限流與租約的 key 雖然已經分環境（`celebratedeal:<環境>:rl:`、`celebratedeal:<環境>:lease:`，計數不會互相影響），但**每月指令額度是整個資料庫共用的**；如果共用，大規模壓測會吃掉正式站的每月額度，額度用完後**正式站**的限流會退回較弱的記憶體備援，而且壓測報告看不出來。所以 key 分環境不能當成這一項的確認：兩站共用一個資料庫時（免費方案），`upstash_isolated_confirmed` 必須維持 false。確認之前 workflow 的 `upstash_isolated_confirmed` 保持預設 false，程式會拒絕超過 50 位觀眾的設定。
4. **Upstash 額度**：每位觀眾每分鐘約 33 次請求、約 60 次 Upstash 指令。估算（`plan` 指令會印出來）：

   | 規模 | 測試機 | 總請求 | Upstash 指令 |
   |---|---:|---:|---:|
   | 觀眾 50、結帳 10、3 分鐘 | 3 | 約 6,000 | 約 11,000 |
   | 觀眾 200、結帳 20、5 分鐘 | 5 | 約 37,000 | 約 71,000 |
   | 觀眾 300、結帳 30、10 分鐘 | 8 | 約 110,000 | 約 210,000 |

   先到 Upstash 後台確認測試站資料庫的方案還有這麼多額度。額度用完時 Upstash 會拒絕指令，App 會改用記憶體備援（這本身也是 A8-02 的情境），但測試站在額度重置前都會一直在備援狀態，而且壓測後半段量到的是備援、不是 Upstash（見「怎麼判讀」）。
5. 測試期間不要同時做其他測試站驗收（browser smoke、付款 drill），避免互相影響結果。
6. **壓測期間不要合併任何 PR**：合併到 master 會觸發 `staging-auto-deploy` 重新部署測試站（可能還會跑 migration），結果會混到兩個版本，migration 也會在壓力下執行。壓測程式偵測到部署換了會自動停下並判定 INCONCLUSIVE，但最好一開始就避開。
7. 第一次（觀眾 50）跑完後，先到 Supabase 看壓測期間的連線數高峰，離上限還有餘裕才放大到 200 人以上。

## 怎麼觸發

在 repo 公開的時段（見 `celebratedeal-ci-batch-window`）從受保護的 master 觸發。第一次先跑小規模（不需要 Upstash 確認）：

```
gh workflow run staging-load-test.yml --ref master -f viewers=50 -f checkouts=10 -f registrations=0 -f duration_seconds=180 -f ramp_seconds=60 -f upstash_isolated_confirmed=false
```

第一次通過（或判定原因清楚），**而且 owner 已完成「觸發前檢查」第 3 點**之後，再跑封測目標規模：

```
gh workflow run staging-load-test.yml --ref master -f viewers=200 -f checkouts=20 -f registrations=0 -f duration_seconds=300 -f ramp_seconds=60 -f upstash_isolated_confirmed=true
```

需要時才跑上限：

```
gh workflow run staging-load-test.yml --ref master -f viewers=300 -f checkouts=30 -f registrations=0 -f duration_seconds=600 -f ramp_seconds=120 -f upstash_isolated_confirmed=true
```

報名（`registrations`）預設 0：每一筆報名都會讓測試站寄一封驗證信到 Resend 測試信箱，會用掉 Resend 的每日額度。要測報名時建議 5 以內。

進場時間（`ramp_seconds`）建議 30 秒以上：設成 0 時，每台測試機的 40 位觀眾會在同一秒入場，第一分鐘的入場加續期大約 120 次，剛好碰到每 IP 每分鐘 120 次的上限，可能出現少量 429。

## 每一位模擬觀眾做什麼

跟瀏覽器的觀看頁相同的節奏（`src/components/live-playback.tsx`、`src/lib/live-updates-client.ts`）：

- 進場：`POST /api/live-admission`，之後每 30 秒續期一次。
- 入場或續期被拒（429、503 等）時，跟瀏覽器一樣暫停輪詢與回報，只重試入場，間隔依序 5、10、20、30 秒；輪詢收到 401（通行證失效）時立刻重新入場一次，連續失效才開始拉長間隔。
- 每次成功進場（包含被拒後重新進場）取得播放來源一次：`GET /api/live-playback-source`。
- 聊天與互動更新：`GET /api/live-updates`，依伺服器回的間隔（2～3 秒）輪詢。
- 觀看分鐘回報：每 60 秒 `POST /api/stream-usage` 一次。
- 每 5 位觀眾有 1 位每 2 分鐘提問一次（`POST /api/live-interactions` 的 `ask_question`）。
- 結束時離場：`DELETE /api/live-admission`。

結帳：所有測試機在同一個時間點（觀眾全部進場後約 30 秒）同時送出，每筆是「結帳前取號」加「建立結帳」兩個請求。

**沒有涵蓋聊天發言**：聊天發言需要完成 Email 驗證的報名與伺服器簽章的聊天憑證，壓測程式拿不到（也不該拿到）。聊天的讀取已經包含在 `live-updates` 裡，那是聊天最大的負載。

## 為什麼要分很多台測試機

限流有「每個來源 IP」的上限（例如入場每分鐘 120 次、結帳每分鐘 20 次），設計成一間教室或一個電信 NAT 後面的一整班觀眾不會互相卡住。如果 300 位模擬觀眾全部從同一台機器（同一個 IP）出去，會被這些上限擋下，量到的是限流而不是容量。所以每台測試機最多 40 位觀眾，接近一個 NAT 後面一整班的情況。GitHub 通常會給不同的 job 不同的 IP，但不保證；如果兩台剛好同一個 IP，報告裡的 429 會變多，請參考下面「429 怎麼看」。

## 怎麼判讀

結果在 workflow run 的 Summary（每台測試機的明細與彙整都會上傳成 artifact：`celebratedeal-staging-load-test-shard-*` 保留 7 天、`celebratedeal-staging-load-test-summary` 保留 14 天）。

結論有三種：

- **PASS（通過）**：伺服器錯誤率（5xx、逾時、連線失敗）整體與每一項都在 1% 以內，限流服務沒有回 503，各項 p95 延遲都在門檻內。
- **FAIL（不通過）**：至少一項超標。看「不通過原因」：
  - `SERVER_ERROR_RATE`：整體伺服器錯誤率超過 1%。回應帶 `retryable: true` 的 503（例如入場交易忙碌）會歸為「暫時無法服務」（`temporarily_unavailable`），不算伺服器錯誤（不進 `SERVER_ERROR_RATE`、`SERVER_ERRORS_<項目>`，也不會讓測試機提早停止）；500 或沒有 `retryable` 的 503 仍算錯誤。
  - `TEMPORARILY_UNAVAILABLE_RATE`／`TEMPORARILY_UNAVAILABLE_<項目>`：暫時無法服務的比例整體或某一項超過 2%（某一項至少 2 次），代表忙碌太頻繁，要查入場交易衝突。
  - 出現 5xx、逾時或連線失敗時，報告會附「失敗請求樣本」：UTC 時間、路徑（不含查詢字串）、狀態、分類與回應的 `x-vercel-id`（請求編號），每台測試機最多 20 筆，可直接拿去查 Vercel 紀錄；不會輸出 token 或 cookie。
  - `SERVER_ERRORS_<項目>`：某一項的伺服器錯誤率超過 1%（至少 2 次）。例如 `SERVER_ERRORS_live-admission` 代表觀眾入場或續期失敗；**續期失敗時觀眾的播放器會顯示無法播放，直到下一次續期（最多 30 秒）**，所以這一項要特別注意。
  - `P95_<項目>`：該項的 p95 延遲超過門檻。
  - `RATE_LIMIT_PROVIDER_UNAVAILABLE`：有請求收到「限流服務無法使用」的 503，代表 A8-02 的備援沒有生效（或 Upstash 變數沒設定）。
  - `SHARD_<n>_STOPPED_ON_ERRORS`：那台測試機因為錯誤太多提早停止。
- **INCONCLUSIVE（無法判定）**：數字不能代表容量。看「無法判定原因」：
  - `SHARD_MISSING`：測試機沒跑完或沒有交回結果。
  - `SHARD_<n>_PREFLIGHT_*`：健康檢查不是測試站。
  - `SHARD_<n>_RATE_LIMITED`、`SHARD_<n>_ADMISSION_RATE_LIMITED`、`SHARD_<n>_REQUEST_BUDGET`：因為 429 太多、入場一直被 429，或請求數到上限提早停止。
  - `SHARD_<n>_LATE_START`：那台測試機比約定的開始時間晚超過 30 秒（GitHub runner 排隊），它的進場與結帳時間跟其他台對不上。
  - `PEAKS_NOT_OVERLAPPING`：各台測試機「全部觀眾都在線」的時段重疊不到設定持續時間的 80%，設定的總人數從來沒有同時在線過。
  - `SHARD_<n>_DEPLOYMENT_CHANGED`：壓測期間或結束時，測試站回應的部署（commit、部署 ID、部署網址）跟開始時不同；`SHARD_<n>_DEPLOYMENT_UNVERIFIED`：結束時健康檢查連續 3 次都沒有回應，無法確認；`SHARDS_RAN_DIFFERENT_COMMITS`：各台測試機開始時看到的版本不同。這三種都請在測試站穩定後重跑。
  - `NO_VIEWER_ADMITTED`：沒有任何觀眾成功入場。
  - `EDGE_BLOCKED`：被 Vercel 防火牆擋下（回應有 `x-vercel-mitigated` 標頭）。
- **Upstash 要人工確認**：壓測結束後到 Upstash 後台看測試站資料庫在壓測期間有沒有出現拒絕指令或超過額度。有的話，不論報告寫什麼，這次都當作 INCONCLUSIVE：後半段量到的是記憶體備援，不是 Upstash。

p95 門檻（毫秒）：

| 項目 | p95 門檻 |
|---|---:|
| 聊天與互動更新（`live-updates`） | 1,500 |
| 觀眾入場與續期、取得播放來源、觀看分鐘回報、提問、結帳前取號 | 2,000 |
| 報名送出 | 3,000 |
| 建立結帳（到付款頁為止） | 5,000 |

門檻是依觀眾感受訂的建議值：聊天更新每 2～3 秒一次，p95 超過 1.5 秒觀眾就會感覺卡；結帳按下後 5 秒內要看到付款頁。

### 429 怎麼看

- 少量 429 是正常的：代表限流在運作（這也順便完成「staging 實測 429」）。
- 429 集中在 `live-admission`、`checkout-admission`、`checkout`：多半是兩台測試機拿到同一個 IP。重跑一次；仍然集中就把觀眾或結帳數調低、讓測試機變多。
- 429 集中在 `form-submission`：staging 有設定 Turnstile 時，壓測的報名沒有真人驗證，走嚴格額度（每個來源、每張表單 10 分鐘 5 筆，A20-01），剛好等於每台測試機的報名數。兩台測試機拿到同一個 IP，或 10 分鐘內從同一個 IP 重跑，就會出現 429；隔 10 分鐘再跑一次。
- 429 比例達到一半，或入場連續 30 次被 429，會自動停止，結論是 INCONCLUSIVE。

### 其他要一起看的地方

壓測期間與結束後 10 分鐘內，到各服務後台看（壓測程式看不到這些數字）：

- Supabase：資料庫連線數是否接近上限、CPU、慢查詢。
- Vercel：函式錯誤、逾時、同時執行數。
- Sentry：`rate-limit-provider-unavailable` 告警（正常壓測不應出現）、其他新錯誤。
- Upstash：指令數與錯誤、有沒有被拒絕或超額（見上面「Upstash 要人工確認」）。
- 測試站的排程 job（`scheduled-jobs`、付款補單、寄信）：壓測期間因為資料庫忙而失敗屬於預期，壓測結束後確認下一輪有恢復成功。

## 何時停止

- 程式自動停止：見上面的「自動提早停止」與請求數上限；持續時間到了也會停。
- 手動停止：在 GitHub Actions 按 Cancel。cleanup 仍會執行；如果 cleanup 也被取消，下一次執行的 cleanup 會把兩小時前留下的壓測商家一起清掉。想馬上清，就在兩小時後跑一次最小規模（1 位觀眾、30 秒），它結束時會一起清掉：

  ```
  gh workflow run staging-load-test.yml --ref master -f viewers=1 -f checkouts=0 -f registrations=0 -f duration_seconds=30 -f ramp_seconds=0
  ```

- 看到下列任一情況請立刻 Cancel：Supabase 連線數接近上限、測試站其他頁面明顯變慢、Sentry 出現大量新錯誤。壓測程式只看得到 HTTP 錯誤，看不到資料庫連線與排程 job，這些要靠人看後台。

### cleanup 失敗（變紅）

cleanup 刪不掉合成商家時（通常是有一筆 `onDelete: Restrict` 的關聯資料擋住，例如推廣者、佣金或 PayUni 驗證紀錄），會改成凍結它（`suspendedReason = staging_load_test_cleanup`），並讓這次的 cleanup job 失敗，log 會有一行 `::error::`。之後每次執行都會再試著刪除它；還是刪不掉時只會出現 `::warning::`（`alreadySuspended`），不會讓之後的執行變紅。

處理方式（測試站，需要能連測試站資料庫的人）：

1. 用 cleanup log 裡的數字確認有幾個商家被凍結；在測試站資料庫找 `slug` 以 `synthetic-loadtest-` 開頭、`email` 以 `@loadtest.example.test` 結尾、`suspendedReason = 'staging_load_test_cleanup'` 的商家。
2. 找出擋住刪除的關聯資料（`onDelete: Restrict` 指到 Vendor 的表），確認它也是合成資料後刪掉。不確定是不是合成資料時先停下來問 owner。
3. 不用手動刪商家：兩小時後的任何一次壓測（或上面的最小規模執行），cleanup 會把它當成舊資料刪掉。

## 限流故障演練（Upstash）

### 為什麼不在測試站自動演練

要讓測試站的 Upstash「故障」，唯一的方法是改測試站的環境變數（例如把 `UPSTASH_REDIS_REST_URL` 改成連不上的位址）再重新部署。這是改測試站設定與密鑰，而且會影響同時間其他驗收，所以不放進自動流程。程式內也刻意沒有「讓限流故障」的開關，避免正式站被誤開。

### 已有的證明

1. **單元測試**（`src/lib/rate-limit.test.ts`，A8-02）：Upstash 拋錯、逾時、拒絕執行時改用記憶體計數；fail-closed 的 scope（重設密碼等）回 503；冷卻 15 秒與單一探測；告警頻率上限。
2. **本機整合演練**（A12-02，2026-12-12）：本機 dev server 設 `RATE_LIMIT_PROVIDER=upstash_redis`，`UPSTASH_REDIS_REST_URL` 指向本機一個「接受連線但永遠不回應」的假服務（模擬 Upstash 卡住，最難處理的故障），再用這支壓測程式跑：
   - 觀眾 8、結帳 2、報名 1、90 秒：309 個請求，**沒有任何「限流服務無法使用」的 503**，觀眾全部入場、結帳都拿到付款頁、報名成功。從暖機到跑完只有 13 個請求真的打到假 Upstash（第一次逾時後進入冷卻，之後每 15 秒只探測一次），log 出現 `memory_fallback` 告警。
   - 觀眾 40、結帳 4、110 秒：1,616 個請求，同樣沒有限流 503；這段期間假 Upstash 只再收到 7 個請求。
   - 兩次都各有 2 次入場回 503「Playback temporarily unavailable」（資料庫 Serializable 衝突重試 3 次仍失敗，`admission_busy`），跟限流無關；同規模、不模擬故障的對照組（觀眾 40）沒有出現。樣本太小，不能下結論，請以測試站的結果為準（見上面 `SERVER_ERRORS_live-admission`）。

### 如果 owner 要在測試站實測（需要 owner 同意）

1. 選一個沒有其他驗收的時段。
2. 在 Vercel → `celebrate-deal-staging` → Settings → Environment Variables（Preview），記下 `UPSTASH_REDIS_REST_URL` 原值，改成 `https://upstash-outage-drill.invalid`，重新部署測試站。
3. 跑一次小規模壓測（觀眾 50、結帳 10，`upstash_isolated_confirmed=false` 即可）。
4. 預期：結論 PASS 或只有延遲類 FAIL，**不應出現 `RATE_LIMIT_PROVIDER_UNAVAILABLE`**；Sentry 收到 `rate-limit-provider-unavailable`（status `memory_fallback`）告警，每個執行個體每 5 分鐘最多一則。
5. 把 `UPSTASH_REDIS_REST_URL` 改回原值並重新部署；用 `/api/admin/preflight` 確認 `rateLimit` 正常。

## 本機試跑（開發者）

只用本機 loopback 與自己的一次性資料庫（`celebratedeal_*`，見 `scripts/local-database-safety.ts`）：

```
# 1. 建立合成商家（DATABASE_URL 必須是本機測試資料庫）
node --import tsx scripts/staging-load-test-fixture.ts create --target local --run-id 0123456789ab --out fixture.json
# 2. 另開 dev server，NEXT_PUBLIC_APP_URL=http://127.0.0.1:31477
# 3. 跑一台測試機
node scripts/staging-load-test.mjs run --target local --port 31477 --fixture-file fixture.json --shard-index 0 \
  --start-at <現在的毫秒時間> --viewers 6 --checkouts 2 --registrations 1 --duration-seconds 60 --ramp-seconds 10 --out receipts/shard-0.json
# 4. 彙整
node scripts/staging-load-test.mjs report --dir receipts --out-json summary.json --out-md summary.md
# 5. 清除
node --import tsx scripts/staging-load-test-fixture.ts cleanup --target local --run-id 0123456789ab
```

本機 dev server 的延遲不代表測試站（沒有編譯快取、單一程序、資料庫在本機），只用來確認流程可用。

## 已知限制

- 測的是測試站（Vercel Preview＋測試站 Supabase），不是正式站；兩者的方案與連線上限可能不同，正式站上線前要用正式站的方案數字再評估一次。
- 每台測試機的請求從同一個 IP 出去；真實觀眾分散在很多 IP，所以每 IP 的限流在真實情況比壓測寬鬆。
- 沒有測聊天發言、抽獎參加與付款完成後的流程（付款回呼、寄信、佣金）。
- 延遲是從 GitHub runner（通常在美國）量到東京（`hnd1`）的時間，包含跨洋網路；台灣觀眾實際會更快。比較不同次結果時，看趨勢與錯誤率比看絕對值重要。

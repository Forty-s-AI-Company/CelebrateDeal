# Production Rate Limit Runbook

最後更新：2026-07-18

## 目的

將 CelebrateDeal production 的防刷從本機 `memory` provider 收斂到 durable provider，確保多節點 / serverless 部署下 login、checkout、form submission、analytics、affiliate clicks 都有一致控流。

官方參考：

- Upstash Redis REST API：https://upstash.com/docs/redis/features/restapi
- Upstash Rate Limit overview：https://upstash.com/docs/redis/sdks/ratelimit-ts/overview

## 1. 目前 provider

`src/lib/rate-limit.ts` 支援：

- `memory`：本機與 smoke 用，不適合 production 多節點。
- `upstash_redis`：app-level durable limiter。
- `cloudflare_waf`：edge-level limiter，請在 Cloudflare dashboard 設 rule。

受保護路由：

- `/login`（每來源總量 20 次／15 分鐘；每來源＋正規化 Email 5 次／15 分鐘）
- `/api/payments/checkout`
- `/api/form-submissions`
- `/api/analytics`
- `/api/affiliate-clicks`
- `/api/security/csp-report`
- `/api/auth/password-reset/request`
- `/api/auth/password-reset/confirm`
- `/mfa/verify`（管理員 MFA 驗證入口）

## 2. Upstash Redis 啟用

1. 建立 Upstash Redis database。External required
2. 複製 REST URL 與 REST token。External required
3. 在 Vercel staging 設定：

```txt
RATE_LIMIT_PROVIDER=upstash_redis
UPSTASH_REDIS_REST_URL=<upstash-rest-url>
UPSTASH_REDIS_REST_TOKEN=<upstash-rest-token>
```

4. 重新部署 staging。

**測試站與正式站共用一個資料庫時（免費方案只有一個，2026-12-24）**：每個 key 都帶環境區段，計數與租約不會互相影響：

- 限流：`celebratedeal:<環境>:rl:<scope>…`
- 租約：`celebratedeal:<環境>:lease:<scope>…`

`<環境>` 由 `rateLimitKeyEnvironment()`（`src/lib/rate-limit.ts`）從 Vercel 自動提供的 `VERCEL_ENV` 決定：`production` → `production`、`preview`（測試站與所有 Preview 部署）→ `preview`、其他或沒有設定 → `development`。不需要設定新的環境變數。環境區段只存在 Upstash 的 key 名稱裡；scope 判斷、告警與記憶體備援都用沒有前綴的 key。

**仍然共用的是資料庫的指令額度、流量限制與 token**：測試站把額度用完時，正式站一樣會退回記憶體備援，§7 第 7 點的高風險 scope 會回 503。所以共用期間不可在測試站跑大規模壓測（見 `docs/runbooks/staging-load-test.md`「觸發前檢查」第 3 點）。

第一次部署這個 key 格式時，計數與租約會從 0 重新開始一次；切換期間新舊執行個體各數各的。舊格式的 key（`celebratedeal:rl:…`、`celebratedeal:lease:…`）都有 TTL（限流最長 1 小時、租約 330 秒），會自己消失，不必手動清。
5. 執行：

```bash
npm run preflight
```

預期：

- `RATE_LIMIT_PROVIDER` 不再是 memory warning。
- `UPSTASH_REDIS_REST_URL` pass。
- `UPSTASH_REDIS_REST_TOKEN` pass。

## 3. Smoke 驗收

Staging：

```bash
TARGET_APP_URL=https://<staging-domain> npm run external:smoke
```

手動壓測單一路由：

```bash
for i in {1..20}; do
  curl -i https://<staging-domain>/api/analytics \
    -H "Content-Type: application/json" \
    -H "X-CelebrateDeal-Client: web" \
    -d '{"eventName":"rate_limit_smoke","liveId":"invalid"}'
done
```

預期：

- 前幾次可能回 400 / 404 類資料驗證錯誤。
- 超過該 route limit 後應回 `429 Too Many Requests`；Upstash 故障時大多數路由改用備援計數（仍會回 429），只有 §7 列出的高風險 scope 與「Upstash 變數未設定」回 `503`。
- response 應帶 `Retry-After`。

## 4. Cloudflare WAF 路線

若使用 `RATE_LIMIT_PROVIDER=cloudflare_waf`：

1. 在 Cloudflare zone 建立 WAF / rate limiting rules。External required
2. rule 至少覆蓋：
   - `/api/payments/checkout`
   - `/api/form-submissions`
   - `/api/analytics`
   - `/api/affiliate-clicks`
   - `/api/auth/password-reset/*`
   - `/mfa/verify`
   - `/login`
3. 設定 production env：

```txt
RATE_LIMIT_PROVIDER=cloudflare_waf
```

4. `/api/admin/preflight` 應顯示 provider 為 `cloudflare_waf`。

注意：此模式由 Cloudflare edge 擋流，app 內 `checkRateLimit()` 會直接放行，因此必須在 dashboard 完成 rule 驗收。

### 來源 IP 信任（A4-03，2026-11-24 更新）

正式網域不經 Cloudflare（O-7＝否），本節的 `cloudflare_waf` 模式實際上沒有 edge rule 在擋。應用層所有限流與 IP 紀錄只採用 `getTrustedClientIp`：Vercel 部署讀 Vercel edge 設定的 `x-real-ip`／`x-forwarded-for`，`cf-connecting-ip`、`true-client-ip` 一律忽略。完整規則與依據見 `docs/domain-workflows.md`「客戶端 IP 信任規則」。下面兩段是 Cloudflare 代理存在時的舊合約，現況只適用於非 Vercel 的 runtime。

### Live chat 的來源信任（非 Vercel runtime）

live chat 另需要 production／Preview env `LIVE_CHAT_INGRESS_SECRET`，至少 32 字元。Cloudflare／Vercel edge 必須覆寫 `x-celebratedeal-live-chat-ingress`，app 以 `timingSafeEqual` 驗證 proof 後才讀取 `cf-connecting-ip` 或 `x-real-ip`。`cf-ray` 與 `RATE_LIMIT_PROVIDER` 都不能單獨作為信任根。Edge 必須封鎖直接 origin 存取，並覆寫使用者提供的同名 header。

`/login` 的來源限流以 `getTrustedClientIp` 的結果作為來源識別（若日後真的加上 Cloudflare 代理，WAF rule 才以 `cf-connecting-ip` 為準），並同時涵蓋來源總量與來源＋正規化 Email；不可只依 Email 計數。登入限流回應為 429 時顯示「登入失敗次數過多」提示；Upstash 故障時登入改用每個執行個體的記憶體備援計數（見 §7），帳號層 `login_account` 仍在 PostgreSQL 計數；只有收到 503（例如 Upstash 變數未設定）時才顯示登入保護服務暫時無法使用的提示。

## 5. Staging / Production Env Checklist

Staging：

- [ ] `RATE_LIMIT_PROVIDER=upstash_redis` 或 `cloudflare_waf`
- [ ] 若使用 Upstash，`UPSTASH_REDIS_REST_URL` 已設定。External required
- [ ] 若使用 Upstash，`UPSTASH_REDIS_REST_TOKEN` 已設定。External required
- [ ] `/api/admin/preflight` rateLimit 顯示 durable provider
- [ ] `/login` 已確認來源總量與來源＋正規化 Email 兩層均會回 429
- [ ] checkout / form / analytics / affiliate-clicks smoke 已確認 429

Production：

- [ ] 與 staging 使用同 provider
- [ ] 若與 staging 共用同一個 Upstash 資料庫（§2）：兩邊都已部署帶環境區段的 key 格式，Upstash 上看得到 `celebratedeal:production:` 與 `celebratedeal:preview:` 兩種前綴。External required
- [ ] 共用時，Upstash 每月指令額度足夠兩個環境一起用，並已設用量告警。External required
- [ ] Cloudflare WAF rule 或 Upstash dashboard alert 已啟用。External required
- [ ] Sentry 已對 fingerprint `rate-limit-provider-unavailable` 設定通知（§7）。External required
- [ ] 觀察 24 小時誤擋狀況

## 6. 風險

- `memory` 在 Vercel / serverless 多 instance 下無法一致控流。
- `cloudflare_waf` 模式需要 dashboard rule 真實存在，否則 app 內不會再阻擋。
- Upstash token 是 secret，不可寫入 repo 或 client bundle。
- Rate limit 是防濫用層，不取代 CSRF、auth、payment amount server-side validation。
- Upstash 故障時的記憶體備援是每個執行個體各自計數：實際上限約為「上限 × 同時運作的執行個體數」，冷啟動的新執行個體從 0 開始。只用來撐過故障，不可當成正常模式。

## 7. Upstash 故障時的行為（A8-02，R-14／SEC-04）

`checkRateLimit`（`src/lib/rate-limit.ts`）在 `RATE_LIMIT_PROVIDER=upstash_redis` 時：

1. **逾時**：每次呼叫 Upstash 最多等 800 毫秒（`UPSTASH_REQUEST_TIMEOUT_MS`）。
2. **什麼算故障**：連線失敗、逾時、HTTP 錯誤、回應格式不對，以及 Upstash 回 200 但拒絕執行（例如**額度用完、儲存空間滿**、指令太大）。這些都會讓那個請求改用備援。
3. **備援**：同一個 key、同樣的上限，在這個執行個體的記憶體計數，超過上限一樣回 429。
4. **冷卻**：逾時一次，或連續 3 次其他失敗（`UPSTASH_FAILURES_BEFORE_COOLDOWN`），這個執行個體就 15 秒內（`UPSTASH_FAILURE_COOLDOWN_MS`）不再呼叫 Upstash，直接用備援，避免每個請求都等逾時。單次的其他失敗只讓那一個請求走備援；Upstash 回 200 但拒絕執行不算進連續失敗。注意：**一次逾時就會讓這個執行個體冷卻 15 秒**，期間下面第 7 點的重設密碼、收款帳戶變更、復原碼都回 503（刻意的取捨，避免每個請求都多等 800 毫秒）。
5. **恢復**：冷卻結束時只讓**一個**請求去試 Upstash，其他請求繼續用備援；這個請求成功才回到 Upstash，失敗就再冷卻 15 秒。冷卻開始前就送出、之後才成功的請求不會結束冷卻。
6. **容量上限（依 scope 分開）**：每個 scope 在每個執行個體最多 5,000 個計數桶（`MEMORY_BUCKETS_PER_SCOPE`）。滿了先清掉過期的（每秒最多清一次）；還是滿的話，這個 scope 的**新 key 直接回 429**，不會丟掉還在計時的桶，所以灌大量不同的 key 也清不掉自己或別人的計數。最多 200 個 scope，其餘併入 `unknown`。超過 200 字的 key 以 SHA-256 存放；送到 Upstash 的 key 也一樣。
7. **故障時仍拒絕（503）的高風險 scope**（`FAIL_CLOSED_RATE_LIMIT_SCOPES`，key 第一個 `:` 前面的部分）：
   - `password-reset-request`、`password-reset-confirm`、`password-reset-smoke`：重設密碼信與設定新密碼。少量、可稍後再試；備援是每個執行個體各自計數，會把寄信次數的上限放大。`password-reset-confirm` 的 API 與畫面實際使用的 Server Action（`confirmPasswordResetAction`）用同一個 scope、同樣每分鐘 10 次，兩個入口一致。
   - `payout-account-step-up`：商家收款帳戶變更的再次驗證（財務）。
   - `mfa-recovery-regeneration`：重新產生 MFA 復原碼。
8. **其他 scope 都要明確列在 `FALLBACK_RATE_LIMIT_SCOPES`**：`src/lib/rate-limit.test.ts` 會掃出所有呼叫點的 scope，沒有歸類就測試失敗；執行時兩邊都沒列的 scope 一律當成故障時拒絕。格式不是小寫英數與 `-` 的 key 前綴，告警與記憶體一律記為 `unknown`。平台財務操作目前沒有呼叫 `checkRateLimit`，不受影響。
9. **備援時只剩 IP 層、沒有第二層的 scope**：登入、MFA 驗證、magic link、重設密碼信、Email 驗證信、成員邀請在 PostgreSQL 還有以帳號計數的第二層，故障時不受影響。下面這些沒有第二層，故障期間上限會變成「上限 × 執行個體數」，我們接受這個取捨，因為擋下它們等於整個報名與結帳停擺：
   - `form-submissions`、`form-submissions-session`、`form-submission-verification`：公開報名。報名會寄確認信或驗證信給填寫的 Email，故障期間可能被用來多寄信；每個信箱的驗證信仍有 PostgreSQL 的每日上限（A7-02），寄信額度也有服務商上限。
   - `form-submissions-unverified`、`form-submissions-verified`（A20-01）：有設定 Turnstile 時，沒有通過真人驗證的報名改走的嚴格額度（每個來源、每張表單 10 分鐘 5 筆不同的報名），以及通過者的重送紀錄。用 `claimIdempotentSlot`：同一筆報名重送不重複扣額度；key 只有表單 id 與來源位址，成員是雜湊值。Upstash 故障時同樣在執行個體記憶體計數，不會擋下全部報名。
   - `consultation-booking-source`、`consultation-booking`：公開預約。先以來源計數（每 15 分鐘 20 次），通過才以場次計數，所以單一來源無法靠不同的場次 id 灌出大量 key。
   - `checkout`、`checkout-admission`、`checkout-discount-code`、`checkout-recovery`：結帳。金額一律以伺服器紀錄為準，濫用的影響是多建待付款訂單，不會改變金額；折扣碼猜測仍有 PostgreSQL 的猜測上限。
   - `registration-retry-draft`：報名重試草稿。
10. **Upstash 變數未設定**（`UPSTASH_REDIS_REST_URL`／`UPSTASH_REDIS_REST_TOKEN`）是設定錯誤而不是故障：所有 scope 都回 503。Production 的 preflight 本來就會讓這種設定 FAIL，這項要求不變；`memory` 也仍然不能用在 Production。
11. **告警**：走 `captureOperationalError`（有 DSN 時送 Sentry，否則一行 `operational_error` log），fingerprint `rate-limit-provider-unavailable`，level `error`。內容只有 `source=rate_limit`、`provider=upstash_redis`、`status`（`memory_fallback`／`fail_closed`／`misconfigured`／`memory_scope_full`／`lease_release_failed`）、`operation`（scope）、固定的錯誤分類（例如 `network-timeout`、`provider-rejected`）與 `suppressedEvents`（這段期間被壓下的次數）；不含 IP、Email、帳號 id、Upstash 錯誤原文。每個 status 在每個執行個體每 5 分鐘最多一則。
12. **一次查多個限流（`checkRateLimits`，A14-02）**：同一個請求要依序通過好幾個限流時（目前只有觀眾入場續期的三個），用一次 Upstash 呼叫（一個 EVAL）查完，計數與回應和「依序逐一呼叫 `checkRateLimit`、第一個被擋就停」相同：每個 key、上限、視窗與 Upstash 上的 key 名稱都不變；腳本在第一個超過上限的 key 停下，之後的 key **不計數**；回應用那個 key 的 `Retry-After`。故障時整批改走備援，備援同樣依序計數、遇到第一個拒絕（429 或故障時拒絕的 scope 回 503）就停，每個計數到的 key 各算一次告警（照樣受每 5 分鐘一則的限制）。**冷卻的「連續 3 次失敗」以 Upstash 呼叫計**：一整批失敗算一次（以前續期一個請求會呼叫三次）。冷卻結束時一整批算一個試探請求。整批一定由同一個來源計數（全部 Upstash 或全部備援）。Upstash 的回應每組必須是「計數為 ≥1 的整數、TTL 為整數」，否則視為回應格式不對、改走備援並告警（審查 M-2）。**腳本已由審查者在 redis:7 實測與逐一呼叫等價，CI 未實際執行 Lua**（沒有 Lua 執行環境，也不加 Redis service）；`src/lib/rate-limit.test.ts` 逐行鎖住腳本內容與停止條件。合併後要在 staging 確認多個 key 的 EVAL 被 Upstash 接受：跑一次續期後 15 分鐘內沒有 `rate-limit-provider-unavailable` 告警，`/api/admin/preflight` 的記憶體備援為關閉（審查 M-1）。
13. **登入的 Email**：超過 320 字元（`LOGIN_EMAIL_MAX_LENGTH`，與註冊、Email 變更和資料庫 CHECK 相同）直接當成登入失敗，不進入「來源＋Email」限流、帳號計數與密碼比對；失敗稽核紀錄裡的 Email 最多存 320 字元並標記 `emailTruncated`。`login-source-email` 的 key 是 Email 的 HMAC（用 `CSRF_SECRET` 衍生、用途 `login-source-email-rate-limit`），Upstash 不會存 Email 原文，key 長度固定。

14. **同時進行數的租約（`acquireConcurrencyLease`，A15-03）**：限流計的是「一段時間內開始幾次」，租約計的是「現在還在跑幾個」。目前只有個資 CSV 匯出使用：scope `personal-data-export-stream`，key 是 `personal-data-export-stream:<商家 id>`（只有商家 id，沒有個資），每個商家同時最多 2 個匯出串流。Upstash 上是一個 sorted set（`celebratedeal:<環境>:lease:<key>`，環境區段見 §2），每個進行中的匯出是一個成員、分數是到期時間（330 秒，比 270 秒串流期限與平台 300 秒上限都長），每次取用先刪掉過期的成員再數；整個 key 的 TTL 也是 330 秒。串流結束、失敗或瀏覽器中斷時送 `ZREM` 歸還；歸還失敗（不受冷卻限制，一定會試一次）只告警 `lease_release_failed`，那個名額最多 330 秒後自己過期。到期時間用執行個體的時鐘，不用 Redis TIME。逾時、冷卻、回應格式檢查（只接受整數 1／0 與整數等待毫秒）和限流相同，失敗也計入同一個冷卻。取名額逾時或回應格式不對時，Redis 可能已經加入這個成員，所以會用同一個 id 送一次 `ZREM`（不等結果、不受冷卻限制），避免孤兒成員佔住名額 330 秒（A15-03 審查 MINOR-3）。但兩個請求的先後沒有保證：逾時的 `EVAL` 如果在網路上延遲，可能比補送的 `ZREM` 更晚到 Redis，`ZREM` 什麼也沒刪，`EVAL` 之後才加入成員，這個孤兒成員只能等 330 秒 TTL 到期（A16-02，複查 NIT-E；`src/lib/rate-limit-lease.test.ts` 有測試）。上限必須是正整數（上限 0 時腳本會出錯）。**故障時**：這個 scope 列在 `FALLBACK_RATE_LIMIT_SCOPES`，改由各執行個體在記憶體各自計數（故障期間上限變成「2 × 執行個體數」），理由是故障不該讓商家拿不到自己的資料，而且匯出仍受 MFA 與 PostgreSQL 帳號層的每分鐘 5 次限制；Upstash 變數未設定時和其他 scope 一樣回 503。`memory` 與 `cloudflare_waf` 都用執行個體記憶體。`src/lib/rate-limit.test.ts` 的 scope 掃描也涵蓋 `acquireConcurrencyLease` 的 key；測試在 `src/lib/rate-limit-lease.test.ts`（以假 Upstash 模擬 sorted set）。Lua 腳本由審查者在一次性 redis:7 用 `EVAL` 實測過（依序取名額、`ZREM` 後再取、到期邊界、真實 epoch 毫秒），CI 不跑 Lua，`src/lib/rate-limit-lease.test.ts` 逐行鎖住腳本內容；**還沒在 Upstash 上跑過**。合併後在 staging：同時開三個匯出，確認第三個回 429、其中一個下載完後可以再開；再開一個匯出後在回應出來前關掉分頁，確認馬上可以再開兩個（不必等 330 秒）；而且 15 分鐘內沒有 `rate-limit-provider-unavailable` 告警。

收到這個告警時：

- `provider-rejected`：也可能是 Token 被撤銷（HTTP 401／403）或 Upstash 回 5xx。先看 Upstash dashboard 的**每月指令額度與儲存空間**是否用完（額度用完同樣會觸發備援）；需要時升級方案或調高預算上限。
- `network-timeout`／`connection-refused`：看 Upstash status 頁。
- `misconfigured`：確認 Vercel 上兩個 Upstash 變數沒被改動。
- `memory_scope_full`：某個 scope 在某個執行個體的新 key 正被拒絕，通常代表有人在灌不同的 key；看同時段的存取紀錄。必要時重新部署或擴充執行個體，可以清空記憶體裡的桶。
- 故障期間告知商家「重設密碼與收款帳戶變更暫時無法使用，請稍後再試」。

演練與壓測（A12-02）：本機以「接受連線但不回應」的假 Upstash 跑壓測，確認觀眾、結帳、報名沒有收到限流 503；測試站的壓測流程、判讀方式與（需 owner 同意的）測試站故障演練步驟見 `docs/runbooks/staging-load-test.md`。

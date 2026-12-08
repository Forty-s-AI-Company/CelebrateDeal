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
- [ ] 不使用 staging Redis token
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
2. **備援**：Upstash 拋錯、逾時、回 HTTP 錯誤或格式不對時，改用同一個 key 與同樣的上限在這個執行個體的記憶體計數，超過上限一樣回 429。
3. **冷卻與恢復**：失敗後這個執行個體 15 秒內（`UPSTASH_FAILURE_COOLDOWN_MS`）不再呼叫 Upstash，直接用備援，避免每個請求都等逾時；15 秒後的下一個請求再試 Upstash，成功就回到 Upstash。
4. **容量上限**：記憶體最多 10,000 個計數桶（`MEMORY_BUCKET_CAPACITY`）；滿了先清過期的，仍滿就丟最舊的 1,000 個。超過 200 字的 key 以 SHA-256 存放。
5. **故障時仍拒絕（503）的高風險 scope**（`FAIL_CLOSED_RATE_LIMIT_SCOPES`，key 第一個 `:` 前面的部分）：
   - `password-reset-request`、`password-reset-confirm`、`password-reset-smoke`：重設密碼信與重設 token，少量、可稍後再試；備援是每個執行個體各自計數，等於把寄信與猜 token 的上限放大。
   - `payout-account-step-up`：商家收款帳戶變更的再次驗證（財務）。
   - `mfa-recovery-regeneration`：重新產生 MFA 復原碼。
   登入、MFA 驗證、結帳、報名、聊天、直播觀看都不在清單上，故障時照常運作。平台財務操作目前沒有呼叫 `checkRateLimit`，不受影響。
6. **Upstash 變數未設定**（`UPSTASH_REDIS_REST_URL`／`UPSTASH_REDIS_REST_TOKEN`）是設定錯誤而不是故障：所有 scope 都回 503。Production 的 preflight 本來就會讓這種設定 FAIL，這項要求不變；`memory` 也仍然不能用在 Production。
7. **告警**：走 `captureOperationalError`（有 DSN 時送 Sentry，否則一行 `operational_error` log），fingerprint `rate-limit-provider-unavailable`，level `error`。內容只有 `source=rate_limit`、`provider=upstash_redis`、`status`（`memory_fallback`／`fail_closed`／`misconfigured`）、`operation`（scope）、固定的錯誤分類與 `suppressedEvents`（這段期間被壓下的次數）；不含 IP、Email、帳號 id、Upstash 錯誤原文。每個執行個體每 5 分鐘最多一則。

收到這個告警時：先看 Upstash status 與 dashboard；確認 Vercel 上兩個 Upstash 變數沒被改動；故障期間告知商家「重設密碼與收款帳戶變更暫時無法使用，請稍後再試」。

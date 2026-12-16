# 獨立審查：`ai/redesign-live-push`（b2c2deeb）對 `origin/master`

- 審查日期：2026-12-16
- 範圍：`git diff origin/master...b2c2deeb`（26 檔，+1589／-3）
- 方式：只讀。逐檔閱讀 diff，並對照 checkout、viewer page、`live-presenter`、`live-interactions`、`live-updates`、`live-product-bindings`、`actions.ts`、feature gate。
- 執行的測試（不連資料庫）：`npx vitest run src/app/api/live-product-push src/components/use-live-product-push.dom.test.tsx src/components/live-product-push-panel.dom.test.tsx src/lib/live-purchase-broadcasts.test.ts scripts/prisma-invariant-inventory.test.ts`，6 個檔案、45 個測試全部通過。
- **沒有跑**：任何 `*.db.test.ts`（含 `live-product-push.db.test.ts`、`live-purchase-broadcasts.db.test.ts`、`beta-agreement-api-routes.db.test.ts`）、`npm run typecheck`、`npm run lint`、完整 test suite。這些不能算通過。

## 結論

沒有 BLOCKER。金額、租戶邊界、權限角色、migration 都沒問題。有 3 個 MAJOR，都跟功能語意或上線順序有關，不是安全漏洞；另有幾個 MINOR／NIT。

## 依檢查順序的確認結果

1. **金額**：作者的結論正確。`src/app/api/payments/checkout/route.ts:1019` 的計算是 `checkoutAmountCents = product.priceCents + 加購 - 折扣`，折扣只來自已簽署的快閃價報價、折扣碼、優惠券或加購折抵。`LiveProduct.offerPriceCents` 在 `src/` 的正式程式碼中完全沒有被讀取（只出現在測試）。推送卡的 `priceCents` 就是 `Product.priceCents`，`compareAtCents` 只在比售價高時才回傳。這個功能不會寫入任何金額，也不會產生 0 元或負數的收費。
2. **租戶邊界**：
   - 主持人 push 的最後一個 `live.updateMany` 用 `{id, vendorId, 非常青, 未結束}` 綁定 Live，並用 `products.some {id, vendorId, isVisible, product {vendorId, isActive, 可販售}}` 綁定商品。跨場、跨商家、隱藏、下架或課程模組關閉的商品都只會得到 404，也不會寫入。
   - retract 和 settings 也都以 `{id, vendorId}` 綁定 Live。
   - 觀眾讀取時，每次都把 `pushedLiveProductId` 重新綁定到 `{vendorId, liveId, isVisible, product.vendorId, isActive}`，再加上 `isProductPurchasable`。
   - 別家商家的 Live 與不存在的 Live 都回同樣的 404「找不到活動。」；別場或隱藏的商品都回同樣的 404 訊息，不會洩漏是否存在。
3. **權限**：只允許 active 的 owner／admin，和 `live-presenter`、`requireVendorManagerContext`（`VENDOR_MANAGER_ROLES = ["owner","admin"]`）相同，沒有放寬。寫入時另外需要封測合作協議。同源檢查、client header 與限流都在 auth 之前。`route.ts` 只 export `GET`／`POST`。這條路由不碰 MFA 與 admin 的路徑。和 presenter 有一個差異，見 MAJOR-2。
4. **資料**：migration 只往前、只新增。可為 NULL 的欄位與有常數預設值的 NOT NULL 欄位在 PG11+ 只改 metadata。兩個 CHECK 和程式的假設一致：push 一定同時寫入或清除兩欄，卡片大小由 zod enum 限制。`PRISMA_INVARIANTS.md` 和 `rollback-compatibility.json` 都已登記，`prisma-invariant-inventory.test.ts` 也通過。
5. **隱私**：觀眾端 DTO 是 zod strict，只有卡片欄位（name、image、description、price、compareAt、currency、offerLabel、productId、liveProductId、pushedAt）。除了 `liveProductId`，其他欄位原本就在 viewer page 的 props 裡。沒有訂單、會員或商家內部欄位。快取設定是 `private, no-store`、`CDN-Cache-Control: no-store`、`Vary: Cookie`。
6. **Admission 與限流**：做法和 `/api/live-updates` 一樣：先查每個 IP 的限流，再用 viewer pass 或 IP 查每位觀眾的限流，最後是 `resolveViewerAdmissionContext`（以 vendorId、liveId、token 綁定）。比例也一樣（每 IP 的上限是每位觀眾的 30 倍）。

## Findings

### BLOCKER

沒有發現。

### MAJOR

**MAJOR-1：指定場次（fixed sessions）的所有場次共用同一份推送狀態，違反既有規則「共用互動不在指定場次直播執行」**
- 位置：`src/lib/live-product-push.ts:86-88`（`canPushLiveProduct` 只排除 `isEvergreen` 與 `ended`），影響 push（`:234-239`）與觀眾讀取（`:151`）。
- 失敗情境：`sessionMode = fixed_sessions` 的 Live 有多個開播時間（同一支 VOD），Live 本身的狀態在各場之間不會變成 `ended`。主持人在 19:00 場推送「直播限定」商品卡後，21:00 場和隔天場次的觀眾一進場就會看到這張卡，`offerLabel` 說的「本場限定」也跟著一起出現。如果有重疊的場次，每位觀眾的播放進度不同，卻都看到同一張卡。既有程式已明確排除這種情況：`src/app/api/live-interactions/route.ts:261` 對 `sessionMode === "fixed_sessions"` 直接 return null，`docs/domain-workflows.md` 的「指定場次」段也寫明「共用的腳本互動（投票、抽獎）不在指定場次直播執行」。
- 作者提出的疑點「多場共用推送狀態」，判斷屬實，應該在合併前處理。
- 建議修法：`canPushLiveProduct` 也排除 `sessionMode === "fixed_sessions"`（`PUSH_STATE_SELECT` 加上 `sessionMode`），push 的 `updateMany` where 也加上 `sessionMode: { not: "fixed_sessions" }`；主持人面板沿用常青的提示文案。補 DB 測試：fixed_sessions 的 Live 推送回 409，觀眾讀到的是 `pushed: null`。

**MAJOR-2：推送 UI 只在需要 `browser_live` 封測模組的講師頁，而 API 本身沒有 gate，兩邊不一致**
- 位置：`src/app/(app)/lives/[id]/presenter/page.tsx:12`（`requireFeatureOrNotFound(vendor, "browser_live")`）、`src/lib/vendor-feature-toggles.ts:24`（`browser_live` 屬於 `BETA_GATED_FEATURES`，預設關閉）、`src/app/api/live-product-push/host/route.ts:20-24`（沒有 `featureGateResponse`）、`src/app/(app)/lives/[id]/edit/page.tsx:480`（只掛 `mode="settings"`）。
- 失敗情境：大多數封測商家沒有開通 `browser_live`，打開講師頁會得到 404，所以在 UI 上**完全推送不了商品**，只看得到設定。反過來，沒有開通模組的商家直接呼叫 API 仍然可以推送。`live-presenter` API 有 gate `browser_live`，這條路由卻說自己「與講師頁相同規則」，實際上少了這道 gate。
- 這不是資安問題（只改得到自己商家的資料），但這次改版的主要功能對多數商家無法使用。
- 建議修法（產品決定，二選一）：(a) 推送屬於一般直播功能：把 `mode="full"` 的面板放到不需要 gate 的頁面（例如活動編輯頁或直播控制頁），並在文件說明 API 刻意不 gate；(b) 推送屬於瀏覽器直播：API 加上 `featureGateResponse(auth.vendor, "browser_live")`，編輯頁的設定面板也跟著 gate。

**MAJOR-3：觀眾端還沒接上，主持人面板卻告訴主持人「觀眾約 10 秒內會看到」**
- 位置：`src/components/live-product-push-panel.tsx`（成功訊息與說明文字）；`useLiveProductPush` 在 `src/` 的正式程式碼中沒有任何呼叫者（契約文件也寫「觀眾端 UI 待接」）。
- 失敗情境：這個分支單獨合併並部署（staging 或 production）後，主持人按下推送，畫面顯示「已推送，觀眾約 10 秒內會看到」，但觀眾頁完全沒有變化。「手機版也顯示」開關目前也沒有任何作用。只有「關閉下單通知」真的生效，因為那是伺服器端擋下的。
- 建議修法：觀眾端整合必須和這個分支在同一個 release 上線；或在觀眾端上線前隱藏 `mode="full"` 的推送區與手機版開關（例如加 feature flag）。如果 `ai/redesign-dashboard` 整合分支會在同一個 PR 內補上觀眾端，這一項可以降為追蹤事項。

### MINOR

**MINOR-1：只要儲存一次活動，推送就會靜靜消失，而且沒有 audit**
- 位置：`src/lib/live-product-bindings.ts:9-13`（每次儲存都 `deleteMany` 再 `create`，產生新的 cuid）、`src/app/actions.ts:422`，搭配 `Live.pushedLiveProductId` 存的是 `LiveProduct.id`。
- 失敗情境：直播中，主持人推送商品後回到編輯頁修改任何欄位並儲存，`LiveProduct` 的 id 全部換掉，推送就讀成「沒有推送」。觀眾的卡片消失，主持人面板 15 秒後也變成沒有推送，AuditLog 只有 `live_product_pushed`，沒有對應的收回紀錄。
- 建議修法：`pushedLiveProductId` 改存 `productId`，讀取時以 `@@unique([vendorId, liveId, productId])` 重新綁定，這樣儲存後仍然有效，也比較直觀。或者在 `replaceLiveProductBindings` 的同一個交易裡依 productId 重新指向，或明確清除並寫 audit。

**MINOR-2：收回沒有 compare-and-set，可能收掉別人剛推送的商品**
- 位置：`src/lib/live-product-push.ts:252-259`。
- 失敗情境：兩位管理員（或兩個分頁）同時操作。A 的畫面還顯示商品 X 正在推送（最多 15 秒的延遲），B 剛推送了 Y，A 按下「收回商品卡」，結果清掉的是 Y。
- 建議修法：retract 指令帶上 `expectedLiveProductId`（面板目前顯示的值），where 加 `pushedLiveProductId: expected`；如果 count 是 0，回 409 並附上最新狀態。

**MINOR-3：商品下架後又重新上架（或課程模組關閉後又開啟），舊的推送會在沒人操作的情況下重新出現**
- 位置：`src/lib/live-product-push.ts:151`、`:188`（讀取時重新綁定，但不會清除欄位）。
- 判斷作者的疑點：在現有 UI 中，`LiveProduct.isVisible` 沒有任何寫入路徑（只有 DB 預設值），所以「隱藏後再顯示」實際上走不到。會發生的是 `Product.isActive` 切換、`courses` 模組切換，或 `isEvergreen` 切換後又切回。這時舊的推送會帶著舊的 `pushedAt` 重新出現，新進場的觀眾會看到主持人早就不打算推的卡。屬於少見情況，文件也已經說明，所以列為 MINOR。
- 建議修法：push 加上有效期限（例如 `productPushedAt` 超過 N 小時就視為沒有推送）；或在讀取時發現 id 失效，就以條件式 UPDATE 清除欄位（觀眾讀取路徑不應該寫入，比較適合放在主持人 GET 或商品下架的時候）。至少在主持人面板顯示「推送中的商品目前不可販售」。

**MINOR-4：可以推送結帳一定會拒絕的商品**
- 位置：`src/lib/live-product-push.ts:239`（push 的 where）與 `hostState` 的 `pushable`。
- 失敗情境：checkout（`route.ts:917-922`、`:972`）還要求 `fulfillmentTypeConfirmed: true`、`priceCents > 0`、`inventory > 0`、幣別要受支援，push 不檢查這些。售罄的商品或 0 元商品仍然可以推送，觀眾按下購買後才收到 404 或 409。不會收錯錢，只是體驗差；viewer page 原本的商品清單也有同樣的問題。
- 建議修法：push 的 where 和 `pushable` 都加上 `fulfillmentTypeConfirmed: true, priceCents: { gt: 0 }`（`inventory` 可以只在面板標示「已售完」）；契約的 `priceCents` 也改成 `.positive()`。

**MINOR-5：測試沒有涵蓋課程模組 gate 和併發**
- `live-product-push.db.test.ts` 沒有測試 `courses` 關閉時推送 course 商品會被拒、已推送的課程商品讀成 null；也沒有測試兩個 push 同時進行、push 與 retract 同時進行。MAJOR-1 修正後也需要補 fixed_sessions 的測試。

### NIT

- **NIT-1** `src/lib/live-product-push.ts:229-231`、`:249-251`：audit 的 `before` 是交易一開始讀到的值，`updateMany` 之後才拿到 row lock。兩個 push 同時進行時，後提交的那筆 `before` 可能是過時的。可以改成先 `SELECT … FOR UPDATE`，或用 `UPDATE … RETURNING` 取得真正的前值。
- **NIT-2** `src/lib/live-product-push.ts:239-247`：與「結束直播」同時發生時，push 拿到 count 0，回的是 404「這個商品不在本場可見商品中」，比較準確的是 409「活動已結束」。可以在 count 0 時重讀 Live 狀態，再決定訊息。
- **NIT-3** `src/components/live-product-push-panel.tsx:40-46`：送出指令前已經發出的 GET 如果在 POST 完成後才回來（`busyRef` 已經是 false），會用舊狀態覆蓋新狀態，最多 15 秒。可以加上遞增序號，丟掉過時的回應。
- **NIT-4** `src/lib/live-product-push.ts:90-93`：`slice(0, max)` 可能把 emoji（surrogate pair）切成一半，觀眾會看到替代字元。可以改用 `Array.from(text).slice(0, max).join("")`。
- **NIT-5** `src/components/use-live-product-push.ts`：收到 401／403 之後仍然每 10 秒輪詢一次，每次都呼叫 `onAdmissionInvalid`。可以在收到 401 後停止輪詢，等 admission 恢復（`enabled` 重新變成 true）再開始。
- **NIT-6** `prisma/migrations/20261216100000_live_product_push/migration.sql:38-45`：`NOT VALID` 和 `VALIDATE` 在同一個交易裡，而且前面的 `ADD COLUMN` 已經持有 ACCESS EXCLUSIVE，所以分兩步沒有降低鎖的效果。`Live` 表很小，沒有實際影響，只是 migration 註解的說法稍微誇大。
- **NIT-7** `src/app/api/live-product-push/host/route.ts:20-21`：主持人路由的限流用 IP 計算（同一個辦公室的多位管理員共用 120 次／分）。`live-chat/moderation` 用的是每位使用者的 key，可以考慮統一。
- **NIT-8**：觀眾端顯示時，如果同一個商品正在快閃特價，推送卡仍然顯示原價（觀眾領取快閃價後，結帳才會套用特價）。不會多收錢，但建議契約文件 §5 補一條：同商品有快閃價時，卡片要讓位或標示特價。

## 作者提出的疑點：判斷

| 疑點 | 判斷 |
|---|---|
| checkout 用 `Product.priceCents`，不用 `offerPriceCents` | 正確（`checkout/route.ts:1019`；`offerPriceCents` 在正式程式碼中沒有任何讀取） |
| 多場共用推送狀態 | 屬實，見 MAJOR-1（fixed_sessions）；常青 Live 已經排除 |
| 商品隱藏後再顯示，推送會重新出現 | 屬實，但 `isVisible` 在現有 UI 中無法切換；實際會觸發的是商品或模組的上下架，見 MINOR-3。另外更常見的反方向問題是儲存活動後推送靜靜消失，見 MINOR-1 |

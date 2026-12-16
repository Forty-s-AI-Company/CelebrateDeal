# 直播間改版：主持人推送商品卡與下單通知的資料介面

給接手觀眾端畫面（`src/components/live-playback.tsx`、`src/app/(viewer)/live/[slug]/page.tsx`）的工程師。後端、主持人面板與 client hook 已完成；觀眾端只要接上 hook 並依本文規則顯示。

## 1. 主持人能做什麼

「推送商品與下單通知」面板在兩個地方：**直播控制台**（`/lives/[id]/chat`，直播列表的「直播控制台」按鈕；推送面板在上、講師私訊在下，不需任何封測模組），以及講師排版頁（`/lives/[id]/presenter`，需 `browser_live`）。活動編輯頁另有「直播間商品卡與下單通知」（只有設定，沒有推送）：

- **推送**：把本場一個顯示中的商品推給所有觀眾。一次只有一張，推新的就取代舊的；同一個商品再推一次會更新推送時間（觀眾端可以藉此重新展開卡片）。
- **收回**：清掉目前推送的商品。收回是 compare-and-set：指令帶 `expectedLiveProductId`（面板正在顯示的推送）；目前推送的已經是別的商品時回 409，回應附最新狀態（`state`），面板直接換成最新畫面並提示，不會收掉別人剛推的商品。
- **推送中但不可販售**：推送的商品之後被下架、移出本場、課程模組關閉等，觀眾看不到卡片；主持人 API 回 `pushedUnavailable`，面板顯示「推送中的商品目前不可販售」，並可直接收回。
- **已售完**：庫存為 0 的商品仍可推送（結帳會回「已售完」），面板標示「已售完」。0 元、未確認出貨方式、下架或模組關閉的商品不能推送（與結帳的商品條件相同）。
- **儲存活動**：每次儲存都會重建本場商品列（新的 `LiveProduct.id`）。同一個交易內，推送會改指向同一商品的新列（觀眾卡片與 `pushedAt` 不變）；該商品已不在本場時清除推送並寫一筆 `live_product_push_retracted` audit（`after.reason = "product_removed_from_live"`）。
- **商品卡大小**：`small`（預設，不擋畫面）或 `large`（提醒效果強），每場一個設定。
- **下單通知**：「顯示下單通知」（預設開，維持原本行為）與「手機版也顯示」（預設開）。

誰能操作：本商家 active 的 owner／admin（與講師頁、講師卡片、彈幕開關相同）；寫入另需已同意封測合作協議。常青場次、指定場次（`sessionMode = "fixed_sessions"`，同一場有多個開播時間）與已結束的活動不能推送（觀眾各自的進度不同／活動已結束），與共用腳本互動相同；主持人 API 以 `pushUnavailableReason` 回報原因。

**刻意不 gate `browser_live`**：推送商品卡屬於一般直播功能，主持人 API（`/api/live-product-push/host`）與直播控制台都不需要「瀏覽器直播」封測模組；只有講師排版頁與瀏覽器推流（`live-presenter`、`live-media`）需要。主持人 API 的限流：登入前每個 IP 每分鐘 600 次，登入後每位使用者每分鐘 120 次（同一辦公室的多位管理員不共用額度）。

## 2. 觀眾端 API：`GET /api/live-product-push?vendorId=…&liveId=…`

與 `/api/live-purchase-broadcasts` 相同的防護：同源、`X-CelebrateDeal-Client: web`、本場觀眾入場（signed viewer pass 優先，否則入場 session）、限流（每位觀眾每分鐘 30 次、每個 IP 每分鐘 900 次）、`private, no-store`。

回應（`src/lib/live-product-push-contract.ts` 的 `LiveProductPushPayload`，zod strict）：

```ts
{
  pushed: null | {
    liveProductId: string;   // 本場商品列 id
    productId: string;       // 與頁面 props 的 products[].id、結帳用的商品 id 相同
    name: string;            // ≤ 200 字
    imageUrl: string | null;
    description?: string;    // ≤ 500 字，已截斷
    priceCents: number;      // 觀眾結帳實際會被收的金額（見第 4 節）
    compareAtCents?: number; // 原價；只有比 priceCents 高時才有
    currency: string;        // 例如 "TWD"，顯示一律用 formatCurrency()
    offerLabel?: string;     // 本場促銷標籤（LiveProduct.offerLabel），≤ 80 字
    pushedAt: string;        // ISO 時間
  };
  cardSize: "small" | "large";
  purchaseBroadcast: { enabled: boolean; showOnMobile: boolean };
}
```

- `pushed` 為 `null` 的情況：沒有推送、已收回、推送的商品之後被隱藏／移出本場／下架／不再可販售（0 元、未確認出貨方式）／課程模組關閉、常青場次、指定場次、活動已結束。
- `priceCents` 一定大於 0（`.positive()`）；文字欄位依 code point 截斷，不會把 emoji 切成一半。
- 401：入場失效（與購買通知相同，呼叫 `onAdmissionInvalid`）。400：參數錯誤。429／503：暫時性，下次輪詢再試。

## 3. Client hook：`useLiveProductPush`

`src/components/use-live-product-push.ts`

```tsx
const push = useLiveProductPush({
  vendorId: live.vendorId,
  liveId: live.id,
  enabled: canUseLiveAdvancedInteractions(true, admissionStatus, live.admissionRequired), // 入場後才開始
  onAdmissionInvalid,          // 與 LivePurchaseBroadcastPanel 相同的 callback
});
// push.status: "idle" | "loading" | "ready" | "stale" | "unavailable"
// push.pushed, push.cardSize, push.purchaseBroadcast
```

行為：

- 每 10 秒輪詢一次（`LIVE_PRODUCT_PUSH_POLL_MS`），主持人推送後觀眾約 10 秒內看到；同時只有一個請求；單次 8 秒沒回應就中止。
- 頁面隱藏時暫停，回到前景立即更新；unmount 或換場次時中止請求，不顯示上一場的資料。
- 401／403：清掉卡片、`status` 變 `unavailable`、呼叫 `onAdmissionInvalid`。
- 其他錯誤或回應格式不符：最多連續 2 次保留上一次的卡片（`status: "stale"`），第 3 次清掉（避免長時間顯示已收回的商品）。
- `enabled: false` 時不發請求，回傳 `status: "idle"` 與預設值（`cardSize: "small"`、下單通知開、手機版開）。
- 不寫入任何 storage。

## 4. 價格規則（重要）

- 直播結帳（`/api/payments/checkout`）收的錢是 `Product.priceCents`，再減去該觀眾自己的折扣碼或已簽署的快閃價報價（每位觀眾不同，不屬於推送卡）。
- `LiveProduct.offerPriceCents` **結帳沒有使用**，所以 API 不回傳它，觀眾端也**不可以**把它當特價顯示。若之後要讓直播特價真的生效，必須先改結帳金額來源，再改這個 API（`src/lib/live-product-push.db.test.ts` 有一個守門測試，結帳開始讀 `offerPriceCents` 時會失敗提醒）。
- 顯示方式：`priceCents` 用醒目的價格色；有 `compareAtCents` 才顯示刪除線原價；有 `offerLabel` 才顯示促銷標籤。金額一律走 `formatCurrency(cents, currency)`（F-120）。

## 5. 觀眾端顯示規則（建議）

目前商品只能由互動腳本的 `product_spotlight` 事件揭露（`resolveProductSpotlight` 取最新已觸發的事件）。加入主持人推送後：

1. **主持人推送優先**：`push.pushed` 不為 `null`，而且 `push.pushed.productId` 在頁面 props 的 `live.products` 裡時，商品卡顯示這個商品，取代腳本 spotlight；商品清單也把它排第一。
2. **收回後回到腳本**：`push.pushed` 變回 `null` 時，回到 `resolveProductSpotlight` 的結果（若腳本也沒有觸發，就沒有商品卡，與現在相同）。
3. **商品必須同時在頁面 props 裡**：`productId` 不在 `live.products`（例如頁面載入後才加入本場的商品）時，不顯示推送卡，維持腳本 spotlight；結帳按鈕與追蹤沿用 `live.products` 那一筆的資料與現有 checkout 流程。推送卡上的名稱、圖片、價格以推送 API 為準（比頁面載入時的資料新）。
4. **重新推送可重新展開**：`pushedAt` 改變時，把卡片狀態（`expanded`／`minimized`／`dismissed`）重設為展開，讓觀眾再看到一次；`pushedAt` 不變時保留觀眾自己收合或關閉的狀態。
5. **卡片大小**：`cardSize === "large"` 用大卡（醒目、可遮住部分畫面，但要有關閉鈕且不擋播放控制）；`"small"` 用小卡（不擋畫面）。腳本 spotlight 也套用同一個設定。
6. **下單通知**：`purchaseBroadcast.enabled === false` 時不要掛 `LivePurchaseBroadcastPanel`（伺服器此時本來就回空清單）；`showOnMobile === false` 時在窄螢幕（建議 `< 768px`，用 CSS `hidden md:block` 之類）隱藏面板。`status` 是 `loading`／`idle`／`unavailable` 時沿用預設值（開），維持現行行為。
7. **常青與指定場次**：伺服器一律回 `pushed: null`，觀眾端不需特別處理，照舊用各自進度的腳本 spotlight。
8. **快閃價**：同一個商品正在快閃特價時，推送卡的 `priceCents` 仍是原本的結帳價（快閃價是每位觀眾領取後才簽署的報價，不屬於推送卡）。觀眾端此時要讓快閃卡優先（推送卡讓位或收合），或在推送卡上明確標示「快閃特價進行中，以快閃卡價格為準」，不可讓兩張卡顯示不同價格而沒有說明。
9. **入場失效後停止輪詢**（`useLiveProductPush` 待修，審查 NIT-5）：收到 401／403 後應停止輪詢，等 `enabled` 重新變成 true（入場恢復）再開始，不要每 10 秒重複呼叫 `onAdmissionInvalid`。

## 6. 相關檔案

| 檔案 | 內容 |
| --- | --- |
| `src/lib/live-product-push-contract.ts` | client 可用的 zod contract 與型別 |
| `src/lib/live-product-push.ts` | 伺服器讀寫、ownership 綁定、audit |
| `src/app/api/live-product-push/route.ts` | 觀眾讀取 API |
| `src/app/api/live-product-push/host/route.ts` | 主持人讀取／推送／收回／設定 API |
| `src/components/use-live-product-push.ts` | 觀眾端輪詢 hook |
| `src/components/live-product-push-panel.tsx` | 主持人面板（直播控制台、講師頁、活動編輯頁） |
| `src/lib/live-product-bindings.ts` | 儲存活動時把推送改指向新商品列，或清除並寫 audit |
| `src/lib/live-purchase-broadcasts.ts` | 關閉下單通知時回空清單 |
| `prisma/migrations/20261216100000_live_product_push` | `Live` 新增五個欄位 |

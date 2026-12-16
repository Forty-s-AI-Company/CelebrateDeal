# 第一批視覺改版：前後對比（2026-12-16）

截圖都用同一支腳本、同一份合成資料拍：`scripts/design-redesign-screenshots-qa.mjs`（本機 dev server＋可拋棄資料庫，影片與外部圖片被攔截，所以播放器是黑的、商品圖是灰色佔位）。問題清單見 `before-review.md`。

| 畫面 | 改版前 | 改版後 |
|---|---|---|
| 後台首頁 1440（首屏） | ![](screenshots/before/dashboard-1440.png) | ![](screenshots/after/dashboard-1440.png) |
| 後台首頁 1440（整頁） | ![](screenshots/before/dashboard-1440-full.png) | ![](screenshots/after/dashboard-1440-full.png) |
| 後台首頁 390 | ![](screenshots/before/dashboard-390.png) | ![](screenshots/after/dashboard-390.png) |
| 觀眾直播間 1440 | ![](screenshots/before/live-viewer-1440.png) | ![](screenshots/after/live-viewer-1440.png) |
| 觀眾直播間 390 | ![](screenshots/before/live-viewer-390.png) | ![](screenshots/after/live-viewer-390.png) |
| 主持人推送大卡＋下單通知 1440 | （改版前沒有這個功能） | ![](screenshots/after/live-viewer-pushed-1440.png) |
| 主持人推送大卡＋下單通知 390 | （改版前沒有這個功能） | ![](screenshots/after/live-viewer-pushed-390.png) |
| 直播控制台（原「講師私訊」）1440 | ![](screenshots/before/chat-1440.png) | ![](screenshots/after/chat-1440-full.png) |
| 設計系統零件展示 | — | ![](screenshots/design-system-1440.png) |

## 改了什麼（白話）

**共用零件**：引入 shadcn/ui 與圖表套件，新增數字磚、有標題的卡片、膠囊切換、長條圖與甜甜圈圖卡、LIVE 標籤、新的空狀態與提示樣式；既有卡片、標籤、提示一起換成新樣式。顏色規則寫進 `design-system.md` 與 `celebratedeal-design-system` skill。

**後台首頁**：最上方一排 5 格重點數字（報名、觀看、下單、營收、佣金，含較前 7 天變化）；「各場報名／觀看／下單」長條圖與「報名來源佔比」甜甜圈圖；成效排行 TOP 5（可切換下單數／營收／報名轉換率）；其他 8 個數字移到下方「其他指標」。佣金只給財務角色看。數字全部來自伺服器、綁定目前商家。

**觀眾直播間**：電腦版改成「左邊影片、右邊聊天／商品／報名分頁」，不再是 430px 窄欄；影片左上角 LIVE 標籤；商品卡顯示原價刪除線與實際結帳價；「某某剛買了」通知浮在影片左上角，一次最多 3 張、可關閉，只用真實付款訂單、姓名遮蔽。

**浮動按鈕**：手機直播間的「最新消息／提問」跟著頁面捲動，不蓋住控制列與商品卡；電腦版直播間離右側面板留 32px；後台電腦版的「最新消息」移到側欄最下方，不再浮在卡片上。

**主持人**：新的「直播控制台」可以即時推送商品卡（一次一張、可收回）、選大卡或小卡、開關下單通知與手機版顯示；指定場次與常青直播不能推送。

## 刻意沒照抄的地方
版型與互動參考同類產品的通用模式；配色組合、圖示、文案與頁面順序都是自己的（白色數字磚＋小色塊圖示、自有圖表五色、特價用橘紅、直播頂列深色中性色）。

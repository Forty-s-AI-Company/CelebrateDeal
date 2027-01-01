# CelebrateDeal 領域工作流程

這份文件是 `.claude/skills/celebratedeal-*` 六個專案技能的領域參考，補充產品驗收需求。技能只提供薄入口，不啟動團隊或排程。

依任務讀取對應段落，核對目前程式與資料契約。歷史規格或成功收據不能證明本次版本已交付。

## 產品與角色

每個流程明確記錄 actor、tenant、入口、權威資料、狀態轉換、失敗／續行／退款／逾期／取消、audit 及外部相依。跨模組時對照現行 [API 契約](codex-goal/API_CONTRACT_REGISTRY.md)、[Prisma 不變量](codex-goal/PRISMA_INVARIANTS.md) 與 [工作矩陣](remaining-capabilities-work-matrix-20261005.md)，再決定是否增加抽象。

| 角色 | 可用範圍 | 必須驗證的界線 |
| --- | --- | --- |
| Platform admin | 平台帳務與明確授權的全域維運 | MFA、audit；不得冒用商家活動 |
| Organization owner | 自己的商家、成員、商品、直播與帳務 | 另一租戶不可讀寫 |
| Instructor／upline | 明確授權的課程、直播、商品與推薦政策 | 不可修改平台結算規則 |
| Promoter／downline | 自己的推薦連結與允許的 storefront override | 轉換後不得改佣金快照 |
| Staff | 明確授予的功能 | 不推定 owner／finance 權限 |
| Visitor／buyer | 公開互動及已購買的權益 | 不可存取後台、私人分析或他人的訂單 |

區分 live、scheduled prerecorded、VOD、preview 與 published；區分 visitor、lead、click、checkout、paid、refund、commission、payout。官方／AI／system 互動角色與腳本化虛擬使用者只存在於觀眾端聊天室（2026-10-18 owner 決策，允許不標示的虛擬觀眾帳號）；它們的發言、觀看與互動不得計入商家後台的報名、訂單、付款、成效統計或任何 conversion。外部 storefront 流程依序使用有效 promoter URL、vendor default URL、click event；只有 API、webhook、核准匯入或 reconciliation 的訂單證據可計入 conversion。

### 觀眾暱稱與頭像（2026-11-26）

有聊天室（綁定有效報名表）的直播，觀眾入場（admission 成功）後、影片載入前要先設定暱稱與頭像；設定綁在長效 profile cookie 上，同一場再進來不再問，可在聊天區「更改」。回放不強制，要留言時才請他設定。已驗證的報名者預填報名姓名。讀取 profile 失敗或 6 秒逾時都不擋觀看（fail-open），留言退回報名姓名。在關卡送出暱稱時，只有名稱不合法（400）或已被使用（409）會留在視窗改名；其他失敗（建立上限、限流、伺服器或網路錯誤、逾時）一律放行，之後可在聊天區「設定暱稱」。

**暱稱關卡不是安全控制**：它只是顯示用的名字，不證明身分、不給權限；擋入場只在前端，伺服器的播放來源不檢查暱稱。留言門檻仍是已驗證 Email 的報名。

- 暱稱 1–20 字，不可只有空白、不可含網址、控制字元或 3 個以上連續組合符號（emoji 的 ZWJ／ZWNJ 可用）；同一場直播（liveId，各場次共用一個聊天室）內不可與其他觀眾暱稱、這場綁定腳本中啟用角色的名稱、商家名稱、「觀眾」，或近 7 天在這場仍以報名姓名顯示的留言作者重複（NFKC、大小寫、全半形與空白都不分）。重複時回「這個名稱已經有人使用，請換一個」。觀眾 7 天沒活動後，別人可以取走他的名字。
- 商家黑名單：被 email／phone／IP／visitor id 封鎖的觀眾照常看直播，但不出現暱稱關卡、聊天唯讀（伺服器只回「無法設定」，不說哪一種封鎖）。暱稱命中關鍵字回「這個名稱無法使用，請換一個」。
- 顯示：從沒設暱稱的留言顯示報名姓名；暱稱被釋放或被保留期刪除的舊留言顯示「觀眾」，不退回報名姓名；只有懲罰情境（暱稱命中關鍵字，或作者 email／phone 被封鎖）退回報名姓名（報名姓名也命中關鍵字時顯示「觀眾」）。IP／visitor id 封鎖不會回溯降級舊留言的暱稱；舊留言的降級只在下一次輪詢或重新載入時生效。
- 濫用限制：每個入場 session 在一場直播最多建立 3 個暱稱 profile，另外每個 IP 每場直播每小時最多 300 個（超過回 429；在關卡遇到時直接放行觀看）。
- **profile cookie 全站一顆、資料每場各一列（A10-03 檢查）**：`celebratedeal_live_profile` 是隨機 256 位元的不透明值（Path `/api`、180 天），同一個瀏覽器在所有直播、所有商家共用同一顆。資料庫只存 `SHA-256("live-viewer-profile:v1:" + liveId + ":" + cookie)`，每一場直播是不同的鍵；所有讀寫都用入場 session 那一列的 vendorId／liveId 找這一場自己的列，所以別場、別商家的暱稱、頭像與「釋放後的舊暱稱」都不會出現，也無法從資料庫把兩場的列連起來（`live-viewer-profile.db.test.ts` 的跨商家案例）。不改成每場一顆 cookie：180 天的 cookie 會隨看過的場數累積在每個 `/api` 請求上（請求標頭過大會整個被 431 拒絕，見下方指定場次的「尺寸與上限」），而換來的隱私沒有增加。已知 UX 限制：瀏覽器還沒有 profile cookie 時，在兩場直播的暱稱關卡幾乎同時送出，兩個回應各發一顆新 cookie、後到的覆蓋先到的，先到那場下次要重設暱稱（舊名字照「7 天沒活動」規則釋放）。
- 保留期：直播結束且回放關閉 30 天（結束時間依 runtime 規則補寫）、或 profile 本身 180 天沒活動（常青場）後，由資料保留排程刪除，留言保留並顯示「觀眾」。
- 頭像只能從 20 個預設頭像（與虛擬角色相同的 DiceBear 預設）選，不開放上傳。
- `LiveChatMessage.authorName` 仍是報名姓名；商家聊天匯出多一欄 `nickname`，統計不變，暱稱不進任何成效統計。虛擬角色訊息也畫頭像，標示規則不變。
- 契約見 [API 契約](codex-goal/API_CONTRACT_REGISTRY.md) 的 `/api/live-viewer-profile` 與 [Prisma 不變量](codex-goal/PRISMA_INVARIANTS.md) 的 `20261126100000_live_viewer_profiles`。

### 開播前等候室的海報與等候影片（2026-11-27）

開播前（觀眾自己的 runtime 為 waiting）等候室以直播封面當滿版背景；直播設定精靈「內容」步驟可選填「開播前等候影片」（只列商家自己已就緒、5 分鐘以內、不是主影片的點播影片：`url`、`cloudflare_stream`），有設定時，開播前 60 分鐘內背景改為該影片靜音、循環、自動播放（封面當預覽圖；更早進來只看到海報，時間到自動換成影片），只有「開啟聲音」按鈕，沒有暫停、進度條或控制列；開播後元件卸載、釋放影片，由主影片接手。

- 綁定以 `(vendorId, waitingVideoId)` 複合外鍵限定同租戶；公開頁只帶布林 `hasWaitingVideo`，播放來源由 `/api/live-waiting-source` 依 vendorId＋liveId 解析這場綁定的影片（不收影片 id），只在等候且開播前 60 分鐘內回應，播放時再檢查長度與「不是主影片」，Cloudflare 影片用 F-093 短效簽章並續期。
- 商家自填網址（`url`）的影片長度是商家自己填的，所以當等候影片時只接受路徑以 `.mp4`、`.webm`、`.mov` 結尾的直接影片檔（不接受 `.m3u8` 等 manifest，#736 審查 m-1），而且不能指向 Cloudflare Stream（`videodelivery.net`、`*.cloudflarestream.com` 的任何網址）：填 60 秒卻指向 2 小時的 Stream 影片就能繞過 5 分鐘上限（#734 審查 m-A）。**殘留風險**：副檔名檢查只看網址路徑，擋不住 `.mp4` 網址在對方主機 302 轉址到 Stream 的 manifest 或 downloads；在 Production 啟用 Stream 簽章鎖定（`requireSignedURLs`）之前這個風險存在，鎖定後未簽章的 Stream 網址一律被拒，風險消失（鎖定待 owner 同意，見 [owner 待辦](goal-beta-prep-2026Q4/OWNER-ACTIONS.md) 的「Stream 簽章金鑰」）。商家自己主機上的長檔仍可自報長度（見 Prisma 不變量）。精靈不列、儲存回 `invalid_reference`、公開頁不帶旗標、端點拒絕；上傳到 Cloudflare 的 `cloudflare_stream` 影片長度由 Cloudflare 提供，不受影響。這種影片仍可當主影片（主影片要入場、計量）。
- 窗口上限（#734 審查 m-B）：端點與簽章 `notAfter` 都以「觀眾自己的開播時間＋寬限」為上限。手動開播的即時直播（`streamMode = live`：OBS、瀏覽器推流）在主播按下開播前一直是等候，寬限 30 分鐘，主播晚開 30 分鐘內觀眾仍看得到等候影片，超過只剩海報；VOD、預錄排程、常青場與指定場次寬限 60 秒（到開播時間就由主影片接手）。
- 前端第一次取得等候影片得到 403、壞資料或網路錯誤時，5 秒後、再 30 秒後各重試一次（共最多 3 次），之後只顯示海報；元件卸載時清掉計時器（審查 m-C）。開播時間過後頁面每 2 秒重新整理，也不會重新取來源、重新播放或把重試次數歸零（#736 審查 M-1）；還沒拿到影片時開播時間改了（場次延後），會依新的開播時間重新取（#736 複審 m-1）。
- 等候影片不入場、不占同時觀看人數、不寫 Stream 用量帳本（與報名頁宣傳影片相同）；商家授權撤銷或本月分鐘數用完時不提供，只顯示海報。細節見 [Prisma 不變量](codex-goal/PRISMA_INVARIANTS.md) 的 `20261127100000_live_waiting_video`。
- 觀眾端不出現技術字句（D-47）：等候室標籤為「即將開播」；入場失敗顯示「直播暫時無法播放／請稍後再回來，或重新整理頁面。」，Stream 分鐘數用完顯示「直播已暫停播放」，不提「容量」「額度」「播放來源」。
- 精靈：商家把主影片改成目前選的等候影片時，等候影片改為「不使用」，欄位下方提示「等候影片不能和主影片相同，已改為不使用」。

### 主持人推送商品卡與下單通知（直播間改版，2026-12）

- Actor：本商家 active owner／admin（與講師頁、講師卡片、彈幕開關相同），在直播控制台（`/lives/[id]/chat`，不需封測模組）或講師頁推送／收回商品、切換大卡／小卡與兩個下單通知開關；活動編輯頁只有設定。主持人 API 刻意不 gate `browser_live`（推送屬於一般直播功能）。收回帶 `expectedLiveProductId` 做 compare-and-set，不符回 409 附最新狀態。寫入等封測合作協議、限流、同源＋client header，每次實際變更同交易寫 AuditLog。
- 權威資料：`Live.pushedLiveProductId`／`productPushedAt`／`productCardSize`／`purchaseBroadcastEnabled`／`purchaseBroadcastShowOnMobile`（不寫進可共用的互動腳本）。推送的 `LiveProduct` 必須屬於本商家、本場、顯示中，商品上架且結帳可販售（已確認出貨方式、售價大於 0、課程模組開啟；庫存 0 仍可推送但面板標示已售完）；每次讀取都重新綁定，失效就讀成沒有推送，主持人面板另外提示「推送中的商品目前不可販售」。儲存活動重建商品列時，推送在同一交易改指向同一商品的新列，商品已移出本場則清除並寫 audit；儲存後不能推送（已結束、常青、指定場次）或開始新的一場（已結束改回已排程）時也清除並寫 audit，上一場的卡不會在下一場出現（開啟常青的設定頁同樣清除）。一次一張，推新取代舊；常青場次、指定場次與已結束活動不能推送、觀眾端一律沒有推送（與共用腳本互動相同）。
- 價格：推送卡顯示 `Product.priceCents`（結帳實際收的金額來源），原價只在較高時顯示；`LiveProduct.offerPriceCents` 結帳沒用，不顯示。
- 下單通知關閉時 `/api/live-purchase-broadcasts` 伺服器端回空清單；手機版開關只是顯示偏好。
- 觀眾端資料介面、hook 與顯示規則：[live-room-contract.md](design-2026-12/live-room-contract.md)；不變量見 PRISMA_INVARIANTS 2026-12-16 段。

### 團隊模板：直播間的商品按鈕走下線自己的連結（A21-09，2026-12）

由下線帶來的觀眾進直播間時（下線的推廣頁 `sourcePage`、直播分享連結 `share`，或報名後從個人觀看連結回來，見下方「誰是這位觀眾的下線」），腳本彈出的商品卡、主持人推送的商品卡、商品清單，都走那位下線在夥伴頁對**同一個商品**的設定。沒有設定或設定不能用時，走上線原本的連結。

- **按下去才問**：瀏覽器按商品按鈕時 POST `/api/live-product-destination`，只帶直播、商品與進場線索（`sourcePage`、`share`、`ref`），不能帶目的地；回應 `private, no-store`。頁面本身與任何共用快取都不含下線的連結。沒有下線歸因的觀眾不發這個請求，行為與速度不變。查詢失敗會重試一次；兩次合計最多等 5 秒，仍失敗就走上線原本的連結。
- **伺服器怎麼判斷**（`src/lib/live-partner-destination.ts`）：先確認直播屬於該商家、可公開觀看、商品在這場直播內；再由 `src/lib/live-partner-entry.ts` 決定這位觀眾算哪位下線，並用佣金歸因同一支 `resolveTeamFunnelAttribution` 驗證推廣頁仍公開或分享碼仍有效、下線仍在隊；最後只讀**歸因到的那位下線**自己的夥伴頁。推廣頁網址帶了別的成員的 `ref` 時（只看這次請求的網址；舊的歸因 cookie 或請求內容裡的推廣碼不算，A22-04），業績算那位成員，所以走那位成員自己頁面的設定（沒有就走上線原本的），不用頁主的連結；而且那位成員在這場直播必須有**有效的分享連結**或自己**公開中的推廣頁**（沒有有效分享時只看公開中的頁面），否則走上線的連結，也不回傳名稱。公開頁網址加推廣碼任何人都組得出來，不能讓已停用的分享或已關閉的頁面復活；業績歸屬規則不變。分享連結不要求下線自己的頁面已公開。
- **誰是這位觀眾的下線（優先順序）**：與結帳把**團隊業績**算給誰相同，按鈕與團隊業績一定是同一位。商家推廣佣金也是同一位；唯一例外是報名之後又點了別人的連結，見第 1 項。
  1. **這個瀏覽器已驗證的報名**（簽章報名 cookie）：用報名當時存下的 `TeamLeadAttribution`；之後又在這個瀏覽器經另一位下線報名時，改用那次報名（A22-04）。付款通知也先看它，之後點別位下線的連結也不變（見「歸因與佣金」的「最後從誰的頁面報名就算誰的業績」）。**已知且不改的例外**：已驗證報名的 bea 觀眾之後點 cal 的連結再購買，團隊歸因與按鈕是 bea，商家推廣佣金是 cal。報名屬於同商家的別場直播時，業績仍算那筆報名的下線，所以這場的線索若是別位下線就走上線的連結。這場直播的報名沒有下線歸因時只看第 2、3 項，不看第 4 項：提示可能是同一台瀏覽器的上一位報名者留下的。
  2. **網址上的新線索**（`sourcePage`、`share`、`ref`）：進場時同時記成最新一次點擊。線索已失效就走上線的連結，不退回較舊的線索。
  3. **保留的點擊**（簽章歸因 cookie `celebratedeal_attribution` 指到的 `TeamClickAttribution`，限這場直播、同一位訪客、30 天內）：重新整理頁面後靠它。
  4. **個人觀看連結的報名**（下線提示 cookie）：用連結指到的那筆報名存下的 `TeamLeadAttribution`。
- **記錄只證明「誰帶來的」**：能不能走那位下線的連結，每次按下去都當成現在才進場重新驗證。下線離隊或停用、推廣頁關閉分享、分享碼停用或過期、直播換了團隊，都走上線的連結。分享碼只是重新產生（舊碼換新碼）時，先前已用舊碼進場的觀眾仍算同一位下線。記錄的頁面屬於別的成員時，來源可能是分享連結，也可能是頁面網址上的 `ref`，記錄本身分不出來：那位下線在這場直播有過分享連結就必須現在仍有效，停用或過期一律不算，不讓停用的分享復活。分享有效而記錄的頁面不是它的來源頁，或從來沒有過分享，就當成 `ref` 進場，用推廣頁加當時的推廣碼重新驗證。
- **從個人觀看連結回來（報名 → 提醒信／LINE → 直播間）**：報名由下線帶來時，`GET /api/live-watch-link` 多設一個下線提示 cookie（見「個人觀看連結」），GET 仍不寫資料。放行播放後，瀏覽器對 `/api/affiliate-clicks` 送 `registration: true`（不帶身分），伺服器從 cookie 找到報名的下線，記一筆點擊並換上歸因 cookie，結帳因此把業績算給同一位。推廣佣金給那位下線**目前綁定且啟用**的推廣者（affiliate）：在推廣頁報名不會存推廣碼，但結果要和從 `/p/<下線>` 直接進場購買一致；沒有綁定、已停用，或直播關閉推廣碼歸因時就沒有推廣佣金，團隊業績照算。這台裝置沒有報名身分，訂單不帶 `formSubmissionId`。報名後不回直播間、直接購買也一樣，結帳時由伺服器用同一條時間規則決定（A22-04，見「歸因與佣金」的「最後從誰的頁面報名就算誰的業績」）。在驗證過 Email 的瀏覽器直接回到直播間時也一樣：原本團隊轉換算給下線、但推廣佣金因「直接進入」重設而沒有人，現在兩者都是報名時的那位。**直接回來不算新進場**：最新一次有線索的進場優先，所以這場直播目前的點擊若仍有效（外部推廣者的推廣碼、別位下線的連結），推廣佣金維持那次點擊，不改給報名的下線；但報名本身就是一次進場，點擊必須**晚於報名歸因的時間**（`AffiliateClick.createdAt` 晚於 `TeamLeadAttribution.attributedAt`，都是伺服器紀錄；同一時間以報名優先）才保留，更早的點擊改記報名的下線；推廣者停用或那位下線的連結失效才改記。開啟個人觀看連結本身是新的進場：歸因 cookie 指到別人的點擊時，`GET /api/live-watch-link` 會清掉它（只讀資料庫）；圖片、內嵌框架與預先載入的請求不算開啟，不清除。下線、頁面與推廣者都和目前的點擊相同時不重複記點擊。
- **重新整理**：網址的分享碼等同通行憑證，頁面一打開就刻意移除（`stripLiveShareFromUrl`，避免隨 Referer 或複製網址外流），不放回網址、記錄或瀏覽器儲存空間。瀏覽器回報這一頁是重新整理或上一頁／下一頁，而且歸因 cookie 是這場直播的團隊點擊時，不再送「直接進入」重設，下線維持不變。從網址直接進來仍重新開始：重設在**打開頁面時**就送，不等開播，否則在等候室重新整理後，幾天前的舊點擊會被當成這次進場。分享連結的點擊在打開頁面時就記錄，不等開播，所以在等候室重新整理也不會遺失；`sourcePage` 與 `ref` 本來就留在網址上，仍等放行播放才記錄。
- **分享碼進場不再同時送重設**：以前分享連結進場會同時送「直接進入」重設與點擊，誰後到誰生效，下線可能因此沒有業績。現在只送點擊；分享碼無效、被截斷或格式錯誤時由 `/api/affiliate-clicks` 清掉舊歸因。
- **新的進場失敗時不留舊歸因**：按鈕已照新線索走，舊歸因 cookie 若還在，佣金會給上一位下線。所以點擊沒有成功（網路中斷、5xx、每 IP 每分鐘 300 次的限流）時 1 秒後重試一次，仍失敗就送「直接進入」重設；被拒絕（其他 4xx）直接送重設。`sourcePage` 指到已關閉的推廣頁、又沒有有效推廣碼時，伺服器同樣清掉舊歸因。**較晚送出的請求不影響較新的進場**：重試與失敗後的重設帶上「距離這次進場多久」（`x-celebratedeal-entry-age`，毫秒），歸因 cookie 的簽發時間比這次進場新時，伺服器不清除也不取代它。連重設都送不到（例如整段斷線）時舊 cookie 仍在。
- **同一頁裡重開直播間**（結帳後回來）：線索只記在這一頁的記憶體，點擊帶 `resumed: true`；目前歸因已是同一位下線、同一頁、同一位推廣者時不重複記點擊。新的進場照常每次都記。
- **在直播間裡報名**：分享碼已從網址移除，所以直播間送出的報名（同網站 Referer 是這場直播的 `/live/<slug>`）一律只看直播間自己的線索：先看網址上仍有的 `sourcePage`、`ref`，沒有才用簽章歸因 cookie 指到的這場直播點擊，由伺服器重新驗證後存成 `TeamLeadAttribution`；不看下線提示 cookie。Referer 只有 `/p/<slug>` 會被當成推廣頁網址；直播、報名表與一頁式網站的網址即使和某位下線的推廣頁同名也不算。別的頁面上的同一張表單不適用，因為那裡沒有「直接進入」重設。分享已停用時照常報名，只是沒有下線歸因。在直播間裡報名也算一次進場：網址同時帶下線頁與外部推廣碼，報名後不帶任何線索回到直播間時，較早的那次點擊不再保留，推廣佣金算該下線；停在同一頁直接購買也一樣（A22-04）。同一個 Email 在同一張表單、同一場直播重複報名，沿用第一次記下的下線與報名時間。
- **頁面怎麼知道要不要問**：觀看頁在伺服器讀觀眾自己的簽章 cookie，只把「有報名歸因」「有點擊歸因」兩個是／否放進頁面（`partnerRecords`），不含下線或報名者的任何資料；沒有這些 cookie 或直播不屬於團隊時不查資料庫、也沒有這個欄位。上線自己帶來的觀眾（推廣者就是內容擁有者）不算。
- **對應規則**：直播商品 → 該下線頁面的模板版本中 `productId` 相同的商品槽 → 下線的覆寫，一律經過 `resolveTeamFunnelProductSlot`。同一商品放在多個槽時，用 `displayOrder` 最小的有效覆寫。下線有多個頁面用同一場直播時，先看與分享來源同模板版本的，再看最近更新的。
- **不能用的設定**：商品停用、售完、未確認交付、不能結帳（例如課程功能關閉），或連結不是安全的 http(s)。
- **結帳**：下線的平台商品走平台結帳頁，金額與歸因照舊由伺服器決定；外部連結走原本的離站確認視窗，但不顯示上線的商品名稱，改寫明由哪位夥伴提供、把目的地網域獨立成一行，並提醒內容與價格以該網站為準。名稱是下線自己的帳號名稱，所以以 `<bdi>` 隔離、去除控制字元、最多顯示 20 字，看起來像網址或網域時不顯示；從分享連結進場時，沒有公開推廣頁的下線也會顯示名稱。上線自己的外部連結文字不變。商品點擊統計仍記直播間裡顯示的那個商品。
- **優惠不外溢**：快閃搶購按鈕固定走原本的商品與快閃價，不換成下線的連結；換過去的商品不帶 `flashSale`。查詢還沒回來時改按快閃搶購，原本那次查詢的結果就不採用。限定商品的直播優惠券與加購也只認原本的商品；沒有限定商品的通用券照舊適用該商家的商品。
- **留空就是清除**：夥伴頁某個商品槽的商品與連結都留空時，刪除該槽的覆寫（資料表不接受空的覆寫），回到上線原本的連結；其他欄位照常儲存。
- **商品槽不能鎖定**：下線一律可以改自己的商品連結。舊模板版本存下的 `PRODUCT_SLOTS` 鎖定保留在資料庫但不生效（`effectiveTeamFunnelLocks`），新版本不再寫入；其他欄位的鎖定不變。夥伴頁編輯器在每個商品槽顯示上線原本的商品名稱與連結（唯讀，可開啟）。

### 指定場次（fixed sessions）

一場預錄直播（VOD、非常青、影片長度已知）可設多個開播時間（`Live.sessionMode = fixed_sessions`，`LiveSession` 列）。權威資料與規則：

- **報名與名額**：報名者在報名頁選一個場次（`liveSessionId`）。送出當下以條件式 UPDATE 佔位（`open`、未過開始時間＋截止分鐘、未額滿）；同一 IP 對同一場次另有限流。未在 48 小時驗證期限內完成 Email 驗證的報名，名額由 email job 或過期連結的驗證請求釋放一次（`liveSessionSeatReleasedAt`）；之後以同一 Email 重新報名會重新佔位並寄出新的驗證信。
- **換場次**：以同一 Email 重新報名、選另一個場次時，只在原場次尚未開始（或已取消）時才換；已驗證的報名還必須是原瀏覽器（持有該筆報名的簽章 cookie），或原場次已取消。只知道 Email 不能移動已確認的報名。換不了場時，原瀏覽器收到 409 並被告知目前的場次（「你已報名 {日期時間} 場次」）；其他人得到與全新報名完全相同的回應（目標場次可報名時是一般的成功與「請查看確認信」，額滿或關閉時是同樣的錯誤），真正的報名者則收到一封通知「你已報名 X 場；如需換場請在原裝置操作」，信中附一個「更換場次」連結（見下方）。因為任何知道 Email 的人都能觸發這封信，它不是免退訂的服務通知：信中附退訂連結，名單退訂（`recipient_request`）、退信／投訴與黑名單都會擋（建立時與寄送前各查一次）；同一筆報名對同一個要求的場次每 24 小時區間最多一封，整筆報名在任一滾動 24 小時內最多三封（以每筆報名的 advisory lock 計數，併發也不會超過）。不設終身上限：信中的換場連結 24 小時就過期，終身上限會讓知道 Email 的人把配額用完，真正的報名者在新裝置就再也拿不到可用的連結。**已接受的剩餘風險**：直接呼叫 API 的人仍能從 Set-Cookie 分辨全新報名與被隱藏的重複報名——全新報名會設定感謝頁結果 cookie 與既有的 LINE 綁定 capability cookie，重複報名兩者都不設；HttpOnly 只擋得住頁面腳本，擋不住 raw API 呼叫者。這個差異以既有的每 IP 限流（每分鐘 10 次、每場次 10 分鐘 5 次）減緩，不宣稱能完全防止以 Email 探測報名狀態。並行變更造成換場失敗時回 503 請對方重試，不顯示假的成功。感謝頁的場次只來自伺服器簽章、HttpOnly 的結果 cookie（`/lp` 頁面在伺服器端驗章並比對 liveId），沒有它時只顯示中性的「請查看確認信」；JSON 回應只對原瀏覽器附上場次。無 JavaScript 的表單重試以加密 draft 的 reason 區分「已報名其他場次」與「場次額滿或關閉」。場次取消後完成驗證的報名者，驗證頁的重選連結由伺服器依簽章 cookie 解析，不接受網址參數。換場後提醒改依新場次排程，舊場次未寄出的 Email／LINE 提醒取消。
- **取消場次**：Studio 移除有報名的場次時改為取消，不刪報名。未寄出的提醒（Email live_reminder、before_live、during_live、LINE live_reminder）在同一交易取消；每位已驗證報名者收到一封「你報名的場次已取消，請重新選擇場次」，連結依序為公開可用（含專案已發布）的一頁式網站、報名表、直播觀看頁。在取消後才完成 Email 驗證的報名者，收到的是這封取消通知而不是確認信，驗證頁也提示重新選擇。這封信屬交易型服務通知：平台固定文案、無行銷內容、無退訂連結；商家名單退訂（`recipient_request`）不擋，黑名單與退信／投訴類停寄仍擋。重新加入相同時間即恢復該場次。
- **時間**：確認信、提醒、課後通知（場次開始＋影片長度＋規則分鐘數；只寄給實際播完的場次：直播被改回草稿後不再寄，商家結束直播時只寄 `endedAt` 前已播完的場次）、觀看頁倒數與播放位置、admission 與回放期限都依報名者的場次。漏斗的共用開始／結束時間不擋指定場次直播的播放入口（與常青相同，交給觀看頁）。指定場次直播不能手動「開始直播」，也不發 LINE「直播開始」通知；共用的腳本互動（投票、抽獎）不在指定場次直播執行。
- **換裝置換場（更換場次連結）**：已報名通知信附 `/live-session-switch?token=…`。token 以 derived key `live-session-switch` 簽章，綁 vendor、報名與寫信當下持有的場次，24 小時、只能用一次。開啟連結只顯示確認頁（只驗章、不讀寫 DB），信件掃描器的 GET 不會用掉它；按下確認才 POST `/api/live-session-switch`（必須帶完全同源的 `Origin`，`null` 一律拒絕，避免外站把別人的報名 cookie 種進來；確認頁因此用 `Referrer-Policy: same-origin`，頁面不載入外站資源，token 不外流）：報名須已驗證、仍持有連結上的場次、場次未開始（已取消例外），通過後寫入 `LiveSessionSwitchRedemption`（主鍵＝nonce 的 SHA-256，第二次或併發兌換失敗），給這台裝置該筆報名的簽章 cookie（等同重新驗證 Email），再導回伺服器解析的公開報名頁；報名者用同一 Email 選新場次即依上面的換場規則移動。報名目前持有的場次與連結上的不同時，連結即失效（換場成功後舊連結都不能用；若之後又換回原場次，尚未使用且未過期的舊連結會再生效，仍受 24 小時與單次使用限制）。偽造、過期、已用與已換場的連結共用同一個「連結無效或已過期」回應。**已接受的取捨**：兌換給的是 30 天、完整的報名 cookie（與驗證 Email 相同的能力，含聊天身分、LINE 綁定與結帳關聯），而非只能換場的短效 cookie；同一瀏覽器原有的其他報名 cookie 會被覆蓋。被轉寄的信或會按表單的信件沙箱可能用掉連結，此時報名者 24 小時後再選同一場次可收到新連結。
- **換裝置觀看**：觀看頁以報名驗證後設定的簽章 cookie（30 天）辨識報名者。在沒有這個 cookie 的裝置（例如在電腦報名、用手機開信）上，觀看者跟隨公開時程：正在播的場次，否則下一場，最後一場之後則是最近一場的回放。這是 Phase 1 的已知限制。例外：從提醒信或 LINE 通知的個人觀看連結進場的裝置，會跟隨那筆報名自己的場次（A2-10；自己的場次已取消，或還沒開始而其他場次正在播時，仍跟隨公開時程；見下方「個人觀看連結」的「指定場次的場次提示」），但仍不給報名 cookie。
- **公開回放**：每場回放期限是「場次結束＋`sessionReplayWindowHours`」與直播 `replayAvailableUntil` 中較早者。沒有 cookie 的觀看者在最後一場之後看到的是最後一場的回放，所以任何人在回放開啟期間都能看到回放，不限於報名者；與單一開播時間的直播相同，回放不是報名者限定內容。

### 個人觀看連結（Q-17）

報名者在手機（Gmail、LINE 內建瀏覽器）點驗證信、之後改用電腦看時，電腦沒有報名 cookie，觀看不會記成出席，會被「報名後未出席」誤判。提醒信與開播通知因此附上每位報名者自己的觀看連結；打開它只會讓那台裝置的觀看記成該報名出席，不給任何其他身分。程式在 `src/lib/live-watch-link-token.ts`、`src/lib/live-attendance-cookie.ts`、`src/lib/live-watch-link.ts`、`src/app/api/live-watch-link/route.ts`、`src/lib/live-registration-attendance.ts`。

- **寄送點**：Email `live_reminder`（`ensureLiveReminderDelivery`：驗證後排程、指定場次換場與提醒 reconciliation 都經過它）、Email `before_live`／`during_live`（`live-notification-delivery.ts`）、LINE `live_reminder`／`live_started`（`line-notification-materializer.ts`）與 Studio 開播時的 LINE `live_started`（`line-live-started.ts`）。Email 在商家內文之後、退訂連結之前固定加一行「你的個人觀看連結（從這裡進場會記錄你已出席；轉寄給別人時，對方的觀看也會記在你名下）：…」；`{{live_url}}` 仍是公開觀看頁（商家範本可能請收件人分享它）。LINE 的「立即進場」按鈕改成個人連結。確認信、課後信、自動化 Email（含 `form_no_show` 的回放信）、序列信與指定場次取消通知不變。
- **連結 token**：`lwl1.<claims>.<HMAC>`，derived key 用途 `live-watch-link`（tier 2，沒有 legacy key）。claims 只有 vendorId、liveId、報名 id 與期限，沒有 Email 或其他個資。
- **期限**：報名者場次開始後 30 天（寄送時場次已開始則從寄送時起算），另有 400 天總上限。依伺服器紀錄的場次開始時間（指定場次是報名者自己的場次、其他是排定或實際開播時間）計算，不是依寫信的時間，所以同一封提醒每次重算都是同一個連結。過期後打開只會到一般觀看頁。不採「直播結束＋回放期限」：回放期限可由商家修改、指定場次各有回放窗，信寫出去之後無法跟著變；30 天涵蓋直播與一般回放，過期的代價也只是回到一般觀看頁。
- **開啟**：`GET /api/live-watch-link?token=…`，只讀不寫。驗章後，最後一次查詢再綁 claims 的報名、直播與商家：報名屬於這場直播、`VERIFIED`、表單屬於該商家，直播屬於該商家且商家未凍結（F-036）。通過時**只設定這場直播的出席 cookie**（指定場次另有場次提示、下線帶來的報名另有下線提示，見下方），303 到 `/live/{slug}`，網址列不留 token（回應 `Referrer-Policy: no-referrer`、`private, no-store`）。報名 cookie 不讀也不改。任何失敗都不設 cookie、不說明原因：簽章正確（含過期）的連結導到它指的直播觀看頁，其他導到首頁。每 IP 每分鐘 60 次（`RATE_LIMIT_PROVIDER=cloudflare_waf` 時與其他 route 相同，改由 WAF 依來源 IP 限流）。
- **出席 cookie**：`lat1.<claims>.<HMAC>`，derived key 用途 `live-attendance`（tier 2，沒有 legacy key），claims 是 vendorId、liveId、報名 id 與期限（與連結相同）。每場直播一個 cookie（名稱 `celebratedeal_la_` 加 liveId 的雜湊，不同直播的連結互不覆蓋），HttpOnly、`SameSite=Lax`、https 時 `Secure`、`Path=/api/live-admission`（只隨這一個 route 送出），Max-Age 到連結期限為止。**只有** `/api/live-admission` 的觀看紀錄寫入會讀它（見下方「報名後未出席直播」的「觀看紀錄」）：驗章、claims 的 liveId／vendorId 必須等於這次入場，寫入時再綁一次這場直播、`VERIFIED`、表單屬於該商家。聊天、私訊、互動、LINE 綁定、結帳、常青場次紀錄等都只讀報名 cookie（指定場次的場次判斷另讀下面的場次提示 cookie，不讀出席 cookie），名稱、金鑰與格式都不同，出席 cookie 的值放到報名 cookie 名下也驗不過；測試 `src/lib/live-attendance-cookie.test.ts` 另掃描原始碼，確認只有連結與觀看紀錄寫入引用它。
- **兩個 cookie 都有時**：報名 cookie 指向這場直播的合格報名時，只記那一筆（以完整報名 cookie 為準，5 分鐘內的重複入場也不會改記出席 cookie 那筆）；報名 cookie 屬於別場直播或不合格時，才記出席 cookie 那筆。兩者在同一個 SQL 敘述內依優先順序選一筆。
- **下線提示 cookie（A21-09）**：這筆報名由下線帶來（`TeamLeadAttribution` 的推廣者不是內容擁有者）時才設；不是時若瀏覽器還留著上一位報名者的提示，就在同一個回應清掉。`lph1.<報名 id>.<到期秒數>.<HMAC>`，格式與 derived key 同場次提示 cookie，版本字串在簽章內，所以兩者互不通用；名稱 `celebratedeal_lph_` 加 liveId 的雜湊，HttpOnly、`SameSite=Lax`、https 時 `Secure`、`Path=/`，到連結期限為止。只有 `src/lib/live-partner-entry.ts` 讀它，用途只有決定「這台裝置算哪位下線帶來的」（商品按鈕與點擊歸因），不是報名者身分；下線每次從資料庫讀。轉寄連結的效果等同轉寄那位下線的分享連結：打開者的購買算給同一位下線，回應與頁面都不含報名者或下線的資料。
- **掃描器與預覽**：這個 GET 不寫任何資料列；觀看紀錄只在 `/api/live-admission` 放行播放時寫入。只抓連結、不執行 JavaScript 的信件掃描器或連結預覽，最多拿到一個出席 cookie，不會產生觀看紀錄。**殘餘風險**：會執行 JavaScript、而且在直播或回放期間打開觀看頁的信件沙箱，會像真的觀眾一樣取得入場而被記成出席（`during_live` 與開播通知最可能）；誤判方向是少寄一封未出席信。
- **可重複使用與轉寄（已接受的取捨）**：同一個人的多台裝置都要能用，所以連結不是單次使用。連結被轉寄、公開分享，或被人放在站外誘導別人打開（GET 連結做得到，Email 驗證與更換場次的同源 POST 做不到）時，後果只有一個：打開者的觀看會記成該報名者出席，`form_no_show` 因此不會寄給該報名者。打開者不會取得聊天身分、私訊、LINE 綁定或結帳關聯，在聊天室與結帳時就是一般訪客（2026-11-17 決定）。信中的提示據此寫成「轉寄給別人時，對方的觀看也會記在你名下」，而不是「只限本人使用」。
- **換裝置後的代價**：從個人連結進場的裝置不是報名者身分：聊天室不能以報名者發言、看不到自己的私訊、結帳不帶報名關聯（下線的業績例外：見「下線提示 cookie」）。指定場次直播跟隨報名自己的場次（A2-10，見下一點）。需要完整報名身分的人仍要在那台裝置完成 Email 驗證或使用更換場次連結。
- **指定場次的場次提示（A2-10，#634 方案 b）**：指定場次直播的個人連結，在設出席 cookie 的同時再設一個**場次提示 cookie**。非指定場次的直播只設出席 cookie，行為不變。
  - **格式**（#669 審查 MINOR-3）：`lsh1.<報名 id>.<到期秒數>.<HMAC>`，與出席 cookie 同一把 derived key `live-attendance`。vendorId 與 liveId 不放進 token（縮小尺寸），但 HMAC 涵蓋版本、vendorId、liveId、報名 id 與到期時間，所以只有在讀取端指定的那場直播與商家才驗得過，最後一次查詢也再綁一次商家。出席 cookie 的格式與簽章內容不同，兩者互不通用。名稱 `celebratedeal_lsh_` 加 liveId 的雜湊；HttpOnly、`SameSite=Lax`、https 時 `Secure`、`Path=/`。
  - **期限**（MINOR-3）：取「開連結當下報名所屬場次的觀看窗結束」與連結期限較早者，token 裡的到期時間與 Max-Age 相同。觀看窗結束是：回放關閉時為場次結束（場次開始＋影片長度）；回放開啟時為場次回放截止（`sessionReplayWindowHours` 與直播 `replayAvailableUntil` 較早者，不早於場次結束）；回放沒有任何截止時為連結期限。開連結時觀看窗已經結束就不設提示。之後換到更晚場次的報名者，提示在舊場次觀看窗結束時失效，改用新場次提醒信裡的連結即可。
  - **唯一用途**：`resolveViewerFixedSession`（`src/lib/live-fixed-sessions-store.ts`）決定這台裝置跟隨哪個場次。觀看頁、`/api/live-playback-source`、`/api/live-admission` 三處用同一組 cookie 呼叫它，所以頁面倒數、影片起點與入場放行一定是同一個場次。`Path=/` 是因為觀看頁（`/live/{slug}`）與兩個 API 都要看得到它，三者才會一致；聊天、私訊、互動、LINE 綁定、結帳、觀看紀錄寫入與常青場次都不讀它（`src/lib/live-attendance-cookie.test.ts` 掃描原始碼確認只有 resolver 讀它，resolver 的包裝只被這三處呼叫）。
  - **優先順序**：本直播、`VERIFIED`、表單屬於該商家、場次屬於該商家與直播的報名 cookie 優先；報名 cookie 沒有、屬於別場直播或不合格時，才用場次提示；兩者都沒有合格報名時跟隨公開時程。`resolveViewerFixedSession` 回傳的 `source` 分別是 `"registration"`、`"session_hint"`、`"public"`，只有報名 cookie 會得到 `"registration"`（MINOR-2），提示不被當成報名者身分。
  - **綁定**：驗章時以這次的 vendorId／liveId 重算 HMAC；最後一次查詢再綁報名屬於這場直播、`VERIFIED`、表單屬於該商家、場次屬於該商家與直播（與報名 cookie 完全相同的條件）。cookie 只帶報名 id，**場次每次都從資料庫讀**：報名換到別的場次就跟著新場次（新場次的時間窗照下一點處理），開連結當時的舊場次不會再被當成提示場次（舊場次若正在播，裝置是以公開時程身分看它，觀看進度不累計）；報名不再是 `VERIFIED` 或被刪除時退回公開時程。
  - **時間窗**（MINOR-1：連結是 GET，提示可能被站外頁面植入或被轉寄，所以提示只能讓裝置「多看到自己的場次」，不能把它鎖在別人看得到的場次之外）：
    - 提示指向的場次**已取消**：當作沒有提示，跟隨公開時程。
    - 提示指向的場次**還沒開始**，而公開時程上有場次**正在播**：跟隨正在播的那場。這時入場回報的 `fixedSessionId` 不是報名的場次，觀看進度不累計。
    - 提示指向的場次還沒開始、而且沒有場次正在播：跟隨自己的場次（等待中，不會提早放行；公開時程此時也沒有可放行的場次）。
    - 提示指向的場次已開始而且**還能看**（播放中或回放中）：跟隨自己的場次，是否放行由與報名 cookie 相同的 `resolveFixedSessionRuntime` 決定。
    - 提示指向的場次**已結束而且沒有回放**（A3-04，#669 複審 MINOR-A：開連結後商家關了回放、`sessionReplayWindowHours` 或直播 `replayAvailableUntil` 已過，或報名被改到一個已結束的場次）：當作沒有提示，跟隨公開時程（正在播的場次，否則下一場，否則最近一場）。回放規則用三個呼叫點這次請求讀到的同一筆直播資料判斷（`replayEnabled` 與 `fixedSessionReplayAvailableUntil`，截止時刻當下即算結束，與 `resolveFixedSessionRuntime` 相同），所以每次請求都依當下設定重新判斷；播放中或還沒開始的提示場次不受回放設定影響。
    - **報名 cookie 維持原規則**：自己的場次已取消時停在已取消的場次（不播放，不改跟公開時程），還沒開始時即使其他場次正在播也不放行。
    - 三個呼叫點用同一個 resolver，所以觀看頁、播放來源與入場一定一致。
  - **觀看紀錄與進度**：出席 cookie 與觀看紀錄寫入不變。**提示會決定入場放行的場次，因此間接影響出席與觀看進度的累計時機**（#669 NIT-2）：入場放行的是報名自己的場次時，`/api/live-admission` 回傳的 `fixedSessionId` 等於報名的 `liveSessionId`，`LiveWatchProgress` 照 #647 MINOR-1 的條件累計；自己場次的回放入場也會記為出席（解除原本的審查 m-1 限制）；依上面的退路改跟公開場次時，出席照 Q-17 記錄，觀看進度不累計。
  - **舊連結**：A2-10 上線前打開連結的裝置只有出席 cookie、沒有場次提示，仍跟隨公開時程（原本的審查 m-1 限制），重新點一次提醒信或通知裡的連結即可。後台 `FORM_NO_SHOW_DETECTION_NOTE` 的「指定場次直播在其他場次結束前，從個人連結觀看自己場次的回放不會記為出席」暫時保留，舊 cookie 自然過期（場次開始後 30 天）後可以移除。
  - **尺寸與上限**（MINOR-3，以 25 字元的 cuid 實測）：場次提示 cookie 一場 128 bytes（含名稱），`Path=/` 隨同網域每個請求送出；出席 cookie 一場 241 bytes，只隨 `/api/live-admission` 送出。入場請求同時帶兩者，每場指定場次直播約 373 bytes（含 `; ` 分隔），原本的設計約 490 bytes。Node 預設整個請求標頭上限 16 KiB（`/api/live-admission` 的出席 cookie 讀取器也只讀 16 KiB 以內的 Cookie 標頭），假設其他標頭與 cookie 佔約 3 KiB，入場請求約可容納 35 場「兩個 cookie 都還有效」的直播，或約 54 場只剩出席 cookie 的直播（混合時以 241 × 出席 cookie 數＋132 × 提示數 ≤ 約 13 KiB 估算）；超過時整個請求被 431 拒絕，不只是少一個 cookie。提示只活到該場觀看窗結束，出席 cookie 活到連結期限（場次開始後 30 天），所以實際同時存在的提示通常遠少於出席 cookie。其他頁面請求只帶提示，一場約 130 bytes。
  - **殘餘風險**：上面的 431 上限是瀏覽器在 30 天內打開大量不同直播個人連結的極端情況。轉寄或被站外植入的連結讓對方跟隨報名者的場次，但依上面的時間窗退路，不會被擋在正在播的公開場次之外；不給任何身分，與 Q-17 已接受的轉寄取捨相同。
- **未採用的做法**：給完整報名 cookie（第一版）：轉寄或站外誘導就能讓別人讀寫報名者與講師的私訊、以報名者名義發言，風險過高。「第一次使用時綁定裝置」：需要新資料表與 migration，第一個 GET 常是信件掃描器，會把連結綁給掃描器，也正好擋掉同一人的第二台裝置。「確認頁＋同源 POST」：多一次點擊，被誘導的人一樣會按，對轉寄與分享沒有實質幫助。

### 常青場課後信（F-2）

常青場（`isActiveEvergreenLive`）的觀眾場次只存在簽章 httpOnly cookie。課後信（`post_live_followup`）依常青模式分兩種：

- **商家設定共用開場時間（`evergreenSessionStartAt`）**：這場等同單一固定時間的場次。排程對**看過的已驗證報名者**以**目前的**共用開場時間計算（開場＋影片長度＋規則分鐘數），走一般單一時間的路徑，不讀也不寫 `EvergreenSessionAssignment`。「看過」＝這位報名者有 `LiveRegistrationAttendance`，且 `lastAdmittedAt` 不早於目前的共用開場時間（入場播放或回放；與 `form_no_show` 的出席判斷同一份紀錄，個人觀看連結也算）；沒看過的人這一輪回報 `not_watched` 略過、不建立任何寄送列，之後有入場紀錄就會在下一輪補上。商家把開場時間往後移後，只看過舊時間的人要看過新時間才會收到。商家改動開場時間時，舊時間尚未寄出的那封在寄送前被 supersede，新時間到期才寄；已寄過就不再寄。共用場次結束後才完成驗證、但之後入場看過的報名者，下一輪排程就會收到所有已到期的課後信（每條規則各一封）。
- **逐觀眾場次（即時入場、每日固定場次、隨選播放）**：權威資料是 `EvergreenSessionAssignment`（每筆報名一列），只有「在同一個瀏覽器完成 Email 驗證並進入觀看頁」的報名者會有列，常青期間只寄給他們。

逐觀眾場次的規則：

- **記錄時機**（皆需同一瀏覽器上有效的報名簽章 cookie `FORM_SUBMISSION_CHAT_SESSION_COOKIE`，且報名屬於這場、已驗證）：
  - `POST /api/live-evergreen-session`（claim／rejoin）回應已指派場次時記錄。
  - Email 驗證成功時，若請求帶的常青 cookie 解析出已指派場次（先進觀看頁、後驗證）也記錄。
  - 瀏覽器已有常青 cookie（觀看頁 client 不會再 claim）時，觀看頁（Server Component，只讀）若發現這位報名者目前的場次尚未記錄（沒有相同 fingerprint、開始時間不早於目前場次的列），就給 client 一個 `recordRegistration` 旗標，client 送一次 claim（沿用既有場次）由 Route Handler 寫入。沒有報名 cookie 或沒有逐觀眾場次的訪客不會多任何查詢。
  - GET 不寫入；寫入失敗只回報監控，不影響回應。
- **綁定**：寫入是單一條件式 `INSERT ... SELECT ... ON CONFLICT`，只從「這場直播、`VERIFIED`、表單屬於這個商家」的報名取 id；`(vendorId, liveId)` 與 `(liveId, formSubmissionId)` 複合 FK 再綁一次。`sessionStartAt` 只來自伺服器解析的場次。
- **更新規則**：排程 fingerprint 不同就取代；相同時只往較晚的場次移（兩個瀏覽器各有場次時以較晚者為準）。
- **寄送**：排程取 `sessionStartAt` 在「現在 − 影片長度 − 規則分鐘數」之前、72 小時內的列（逾期超過 72 小時不補寄），排除這位報名者在這條規則底下已有非 `superseded` 課後信的列，依場次開始時間由舊到新、每輪最多 `recipientLimit` 位；Email 無法使用的報名者跳過且不佔名額。以場次開始時間當 `liveScheduledAt` 建立快照；`{{live_start_at}}` 是觀眾自己的場次（與指定場次相同，以 Asia/Taipei 顯示）。不看 fingerprint：排程改掉之前已指派的場次照記錄的時間寄。寄送前檢查重新讀這位報名者的 assignment，場次不同或沒有 assignment 就不寄。
- **一位報名者、一條規則最多一封**：rejoin 把場次往後移時，舊場次尚未寄出的那封在寄送前被 supersede，新場次到期後的下一輪才建立新的那封；模板改版也一樣（舊版在寄送前被 supersede，下一輪建立新版）。已寄過就不再寄。
- **owner 2026-11-23 決定（Q-17，A4-02 已實作）**：課後信只寄給看過直播的報名者，三種模式一致。「看過」的依據在逐觀眾模式是 `EvergreenSessionAssignment`（驗證過的瀏覽器開啟觀看頁就記錄），共用開場時間與常青結束後補寄沒有這種列，改用 `LiveRegistrationAttendance`（`/api/live-admission` 入場紀錄）。兩者不同：場次列只代表開過觀看頁，入場紀錄代表實際被放行播放；後者不受「驗證與觀看要同一個瀏覽器」限制，個人觀看連結也會記錄。沒看過的人不建立寄送列，只在 job 回應回報 `not_watched`。寄送前檢查也會再確認一次：已排入但沒有入場紀錄的列在寄送前被 supersede。
- **常青關閉、結束或改回草稿**：沿用 #582，依原開播時間補寄，但只補寄給有入場紀錄（任何時間）的報名者；常青期間已收到同一規則課後信的人不會再收到。範圍是 `isEvergreen` 仍為開啟、但目前不生效（已結束、草稿等）的直播；商家把 `isEvergreen` 關掉後，系統無法分辨它曾是常青場，就當作一般固定時間直播，仍寄給所有已驗證報名者。指定場次直播與從未設定常青的直播不受影響。
- **設定重存**：常青生效時儲存常青設定，會在 commit 後把這場直播所有排隊中的課後信標為 `superseded`（`supersedeFixedTimeNotificationsForActiveEvergreen`）；這些報名者會重新出現在排程查詢，若場次仍在 72 小時內，下一輪依同一個 id 重新啟用；超過 72 小時的就不再寄。
- **涵蓋不到的情況**（不是錯誤，是目前設計的限制）：
  - 在 A 裝置看、在 B 裝置驗證：A 沒有報名 cookie，不會記錄；B 只有在自己進入觀看頁後才記錄 B 的場次。
  - 報名 cookie 是全域單一 cookie，以最後一筆報名為準：同一瀏覽器報名多場常青直播時，只有最後那場會記錄。
  - 回訪或換裝置 rejoin 會把場次往後移，尚未寄出的課後信跟著延後。
  - 從未在已驗證的瀏覽器進入觀看頁的報名者，常青期間不寄。
  - 商家把共用開場時間移除、改回逐觀眾模式後，只在共用期間看過、之後沒再進觀看頁的報名者不會被記錄，逐觀眾期間收不到課後信（共用期間已寄出的仍算數，同一規則不會再寄）。

### Email 追銷序列（F-3，封測）

設計見 `docs/product/delayed-steps-design.md`。商家要有平台在 `/admin/vendor-features` 開通的 `email_sequences`，owner／admin 才能在 `/messages/sequences` 管理；開關關閉時頁面 404、Server Action 拒絕、不加入新的人、job 不執行該商家的進度（進度保留），已排隊還沒寄出的序列信在寄送前被略過。

- **對象與起點**：一條序列綁一場直播。報名者完成 Email 驗證時加入該直播「寄送中」的序列，起點是驗證時間；只加入 `verifiedAt >= activatedAt` 的人（啟用或暫停後重新啟用都不回頭寄）。加入當下已退訂、在黑名單或 Email 無法使用的人記成「已停止」、不會收信，之後重新訂閱或解除封鎖也不會自動加回。同一個 Email 從不同表單報名同一場，同一條序列只收一份。驗證路由加入失敗只回報，job 每輪補過去 48 小時漏掉的人。
- **步驟**：每一步是「驗證後幾分鐘」寄一封 `sequence_email` 模板（1 小時到 90 天，後台以小時／天輸入），同一條序列的時間不重複。job 每輪每人最多推進一步；某一步的時間已過 24 小時就跳過不寄。商家中途修改時：比目前進度早的新步驟不補寄、停用的步驟直接跳過、改延遲的步驟照新時間；同一封對同一個人最多寄一次，改了時間也不重寄，被移到某人目前進度之前的那一封他不會補收。精度等於 job 頻率。
- **寄信**：每一步是一筆行銷信，一定附退訂連結，走既有寄送流程；寄送前再確認商家仍有授權、序列仍寄送中、步驟與模板未改、收件人不在黑名單、序列開啟「買了就停」時收件人報名後沒有購買、這封建立未超過 6 小時（排隊超過 6 小時被略過的信，那一步對那個人不會再寄）。沒有設定寄信服務時，job 不建任何序列信，進度原封不動。只改模板內容時，已排隊還沒寄出的那一封會被略過、不改寄新版本。寄送中的序列在用的模板不能停用或改觸發條件；仍遇到不可用的模板時，那一步約每 5 分鐘重試，逾期 24 小時才跳過。
- **吞吐量**：序列工作排在每輪 job 的最後（補漏 → 推進 → 寄序列信）；這一輪已跑超過 60 秒就整段留給下一輪（記一筆監控事件），100 秒後不再接新項目，整輪在排程 runner 的 120 秒逾時前結束。有時效的信與序列信各用每輪 20 封的寄送額度；worker 每輪只建「20 封減去仍在佇列的序列信」，從隨機的商家開始、每家份額依剩下的額度與商家數重算，用不完的再分給仍有到期 run 的商家；同一人前一封還在佇列時下一步會等。全平台約「每輪 20 封 × job 頻率」（每 5 分鐘一輪＝每小時 240 封；每小時一輪＝每小時 20 封），大場次排在後面的人可能晚數小時，晚超過 24 小時的那一步會被跳過。開放給一般商家前由 owner 決定 job 頻率與額度（`docs/product/delayed-steps-design.md` 第 9 節）。
- **停止**：退訂（同一交易停止該收件人在這個商家所有進行中的序列）、黑名單、序列暫停（進行中的人停止，重新啟用不復活）、序列刪除、報名刪除、「買了就停」（見下）。進度因重試用完而停止（`failed`）時，已排隊還沒寄出的序列信在寄送前仍會被略過（寄送前檢查只放行進行中或已完成的進度），這點與自動化延遲步驟不同（後者 `failed` 已排隊的信照寄，見下方「延遲步驟」）。
- **買了就停（F-3 PR 2）**：每條序列一個開關（`EmailSequence.stopOnPurchase`），新序列預設開啟，在序列編輯頁勾選，列表顯示目前設定。
  - **購買的定義**：同一個商家、同一個客戶鍵（`automationCustomerKeyHash`：報名 Email 與訂單買家 Email 以 trim＋小寫正規化後的商家專屬雜湊，和學員專區、CRM、自動化同一套）的 canonical 訂單（`CommerceOrder`），在**這筆報名建立之後**付款（`paidAt >= FormSubmission.createdAt`），且不是測試訂單。任何商品都算，不限這條序列綁的直播或專案。訂單狀態是已付款、部分退款或全額退款都算（付款確實發生過）；未付款、付款失敗、逾期、取消不算。報名前就付款的舊訂單不算（老客戶報名新的直播仍會收到這條序列）。其他商家的訂單一律不算。只判斷「有沒有」，不讀金額、商品或買家資料。
  - **判斷點**：(1) job 推進每一個人的下一步時、建信之前查；命中就把這個人的進度標成已停止（`cancelled / purchased`），之後的步驟都不寄。商家剛好同時存檔改了設定時，這一輪放棄、下一輪依新設定判斷。(2) 已排隊還沒寄出的序列信，寄送前再查一次（含最後一封、進度已完成的情況）：命中就不寄，寄送紀錄顯示「收件者報名後已在你這裡買了商品……」（`sequence_recipient_purchased`；商家手動重排的路徑顯示一般的 `sequence_superseded`）。
  - **付款流程不變**：付款 webhook、交易與回應沒有新增任何讀寫，也不在付款當下主動停止進度；所以付款後到下一步到點前，後台仍把這個人算在「進行中」，到點時才改成「已停止（其中因購買停止）」。已排隊的那一封在寄送前就會被擋，不會寄出。
  - **不恢復**：一旦因購買停止就不會恢復；退款（部分或全額）不會讓序列重新開始。退款發生在下一步到點之前也一樣停止，因為付款確實發生過。商家之後關掉開關，也不會讓已停止的人恢復。
  - **併發**：job 沒看到付款（付款尚未 commit）而建了那一步的信時，寄送前的檢查一定看得到已 commit 的付款而擋下。唯一的剩餘視窗是付款剛好在「寄送前檢查已通過、呼叫寄信服務之前」commit，那一封會寄出，之後的步驟仍會停止。
  - **後台**：`/messages/sequences` 每條序列的「已停止」人數下方另列「其中因購買停止 N 人」。
  - **已知限制**：判斷不看金額，0 元訂單（例如免費商品或全額折抵）只要轉成已付款，目前也算購買、會停止序列。
- **上限**：每商家 5 條寄送中的序列、每條 10 封；目前沒有 Email 用量計量。

### 信件中的收件人姓名（A2-13）

報名者、預約者、買家的姓名是他們在公開表單或結帳頁自己填的。公開表單任何人都能填別人的 Email，所以姓名可能是陌生人寫的文字，被當成以商家名義寄出的釣魚連結（例如姓名填 `[點我](https://…)` 或 `evil.test`，再填受害者的 Email）。信件內文經 `rich-text.ts` 渲染（markdown 連結、`http(s)://`、`**粗體**`、行首 `#`／`-`／`1.`），收件端的郵件軟體也會把裸網域變成連結，所以姓名在進信件之前一律經過共用的 `src/lib/safe-recipient-name.ts`（`safeRecipientName`，A2-04 自動化範本原本的清理抽出來共用，行為不變）：

- **像網址就整個換成預設稱呼**：判斷前先做 NFKC，並移除 Unicode 所有 Default_Ignorable_Code_Point 與格式字元（`\p{Cf}`：零寬、bidi、CGJ U+034F、variation selector、tag 字元、蒙古文 FVS、高棉文 U+17B4、U+FFF9、U+1BCA0、U+1D173 等，整個類別都移除，不是列舉清單；#670 審查 MAJOR-1）。只要含 `://`、`www.`，或任何語言的字母、組合字元或數字以 `.` 或 `。` 相接（點後面接組合字元也算，例如 `evil.́test`；含全形，例如 `ｅｖｉｌ．ｔｅｓｔ`、`evil。test`、`釣魚網站。測試`），清理前後各判斷一次，命中就整個姓名不用，不是只清掉網址片段。同一個判斷也用在自動化「自訂訊息」檢查商家文字是否含網址（`genericEmailTextLooksLikeLink`）。商家文字另外也擋主機名稱含其他語言字母的網址（例如 `例子.com`、`eviĺ.com`），但這種主機只認**小寫**的頂級網域，因為中文常緊接英文詞（`本週主題.App 開發入門`、`王老師.Tech 講座`、`直播.TV 版本` 照常放行，已存的規則也不會在執行時被停寄；#670 複審 MINOR-1）；純 ASCII 主機的判斷不變，大小寫都算（`EVIL.COM`）。顯示用的清理也移除同一整類字元，所以 emoji 的變體選擇字元與零寬連接字元會被拿掉（`❤️` 顯示成 `❤`）。
- **其餘反覆清理到結果不再變化**：換行與控制字元變空白；移除 `[]()*<>{}` 與反引號、`http(s)://`、行首的 `#`、`1.`、`1)`、`-`、`+`、`*`、`>`（含連續堆疊，例如 `# # x` 變成 `x`）；最多 80 個字（以 code point 計）。`hthttps://tps://evil.test` 這種拿掉一段又拼出一段的寫法，在第一步就被整個擋下。
- **代價**：
  - 含點的真名（例如 `Mr.Lin`、`J.K.`）會換成預設稱呼；用全形 `．` 隔開的姓名（例如 `麥可．喬丹`）也一樣，因為 NFKC 會把 `．` 變成 `.`。用間隔號 `・`、`·` 的（`麥可・喬丹`）不受影響。
  - 顯示的是 NFKC 正規化後的姓名，可能和報名者輸入的不同：全形英數字變半形（`ＭＡＲＹ` 變 `MARY`）、半形片假名變全形（`ｶﾀｶﾅ` 變 `カタカナ`）、拆開的重音合併（`Jose` 加 U+0301 變 `José`）。
  - 一般姓名照原樣：`王小明`、`Mary Jane`、`O'Brien`、`José Müller`、`राहुल`。
  - **接受的殘留風險**：用其他看起來像點的符號或空白隔開的寫法，例如 `evil⋅test`（U+22C5）、`evil·test`（U+00B7）、`evil . test`，不會被當成網址而照原樣顯示。人讀得懂，但郵件軟體與 `rich-text.ts` 都不會把它們解析成網域、也不會變成可點的連結，收件人必須自己手動改寫再輸入，釣魚效果與信裡任何一段普通文字相同；把這些符號一併擋下會誤傷用間隔號的真名（例如 `麥可·喬丹`）。

各路徑的處理：

| 信件 | 收件地址 | 處理 | 預設稱呼 |
| --- | --- | --- | --- |
| 報名 Email 驗證信（`ensureFormSubmissionVerificationDelivery`） | 未驗證 | 一律「您好：」開頭，**不帶姓名**（#670 審查 MINOR-1：寄到未驗證的地址，也不需要姓名）；原本是只合併空白的 `safeDisplayText` | 「您好」 |
| 指定場次「你已報名」通知（`ensureFixedSessionAlreadyRegisteredDelivery`） | 可能未驗證（任何人輸入同一 Email 都會觸發） | 報名 `VERIFIED` 才帶姓名（呼叫端傳 `recipientVerified`，沒傳視為未驗證），並經 `safeRecipientName`；帶的是那筆報名自己存的姓名，不是這次請求填的姓名 | 「您好」 |
| 指定場次取消通知（`ensureFixedSessionCancelledDelivery`） | 已驗證 | `safeRecipientName` | 「您好」 |
| 付款成功收據（`ensureCommerceOrderPaidDelivery`） | 未驗證（結帳時填的 Email） | `safeRecipientName`；不能用時整句改成「您好：」 | 不帶姓名 |
| 商家訊息範本的 `{{name}}`（報名確認、開播前提醒、`before_live`／`during_live` 通知、課後信、Email 追銷序列、範本預覽） | 已驗證（這些路徑都只寄給 `VERIFIED` 報名，序列信寄送前也重讀 `VERIFIED`） | `renderMessageTemplate` 內一律經 `safeRecipientName`，主旨與內文都是；其他變數（直播名稱、商家名稱、連結）是商家自己的資料，不變 | 「你」（`MESSAGE_TEMPLATE_NAME_FALLBACK`） |
| 自動化「自訂訊息」範本的 `{{name}}`（A2-04） | 立即動作不限；延遲步驟只寄已確認的地址 | 不變：報名 `VERIFIED` 才帶姓名、諮詢預約改取同 Email 已驗證報名的姓名，並經同一個清理 | 「你」 |

報名的姓名建立後不會被改寫（同一 Email 重新報名只沿用原本那筆，不更新姓名），所以已驗證報名的姓名就是驗證當時的值。不寄信的地方（LINE 推播、學員通知、自動化固定範本）不帶報名者姓名，不在此範圍；後台與公開頁面顯示姓名走 React 轉義，也不在此範圍。

**部署前已排入的信保留原本的內容**（#670 審查 MINOR-2）：信件在排入佇列時就把主旨與內文加密存起來（`EmailDelivery.payloadEncryptedEnvelope`），寄送時不重新產生。所以部署前已排入、尚未寄出的開播提醒（`live_reminder`）、直播通知（`before_live`／`during_live`）、課後信與序列信，仍是當時的內容，可能含未清理的姓名；部署之後才排入的信才會清理。驗證信、已報名通知、場次取消通知、收據在事件發生時排入、隨即（或下一輪 Email job）寄出，實際上不受影響。之後因設定變更而重新排入時，`live_reminder` 與直播通知會以同一個 id 回來，並改寫成當下產生的內容（`ensureLiveReminderDelivery` 重新啟用時也改寫內容，A2-13 起；直播通知原本就會）。#670 第一版提案的腳本（先標成 `superseded` 再靠提醒 reconcile 重建）經複審實測會讓提醒永久消失（reconcile 每批 100 筆並沿用之前的進度，重跑時已救回的提醒會再被標掉），已移除。A3-03 改用 `scripts/rerender-queued-reminder-content.ts`：只處理仍在排程中（`queued`／`failed`）或還能手動重送的 `exhausted` 的 `live_reminder`、`before_live`、`during_live`，依原始資料原地重算主旨與內文，以 compare-and-set 只改加密內容、不改狀態；只有確認儲存的內容正是 #670 前的寫法、而且之前的寄送確定沒送達 Resend 時才改寫（重試沿用同一個 Idempotency-Key，內容不同會被 Resend 以 409 拒絕），無法完整重現或可能已送達的列不寫。執行說明、判斷規則與 Production 授權要求見 `docs/production-database-runbook.md` 9.4。執行前，以及腳本不寫的列（`unrecognized`、`ambiguousAttempt`、`keyMismatch`、`unrenderable`），仍是接受的殘留風險；課後信與序列信不在範圍內。

回歸測試：`src/lib/safe-recipient-name.test.ts`、`src/lib/email-delivery-recipient-name.test.ts`、`src/lib/commerce-order-email.test.ts`、`src/lib/automation-generic-email.test.ts`，以及 DB 測試 `src/lib/sequence-email-dispatch.db.test.ts`（經真正的寄送流程檢查 HTML 與純文字）、`src/lib/live-notification-delivery.db.test.ts`、`src/lib/live-session-switch.db.test.ts`（經報名 API：已驗證報名的「你已報名」通知帶它自己存的姓名，不帶這次請求填的姓名）；共用案例在 `src/test/recipient-name-cases.ts`。

### 寄送吞吐、每日上限與失敗原因（WO-B10，2026-12）

設定都在 `src/lib/email-delivery-limits.ts`，部署前由 `getEnvCheckReport` 檢查；值不合法時 preflight 失敗，執行時退回預設值。

- **每輪吞吐**：`EMAIL_DELIVERY_BATCH_LIMIT`（1–500，未設定＝20，與先前相同）是 `/api/jobs/email-deliveries` 每輪處理的有時效信件數（序列信與自動化延遲信另有自己的額度）。這一段從整輪開始算 25 秒後不再開始新的寄送，前面的段落跑太久時至少保留 10 秒（`emailDeliveryDispatchDeadline`）。25 秒＋最後一封的供應商呼叫上限 10 秒＋後面 LINE、學員通知（自己 20 秒截止）、未來提醒修復、草稿清除的保留 25 秒＝序列工作的 60 秒起跑門檻（`email-delivery-limits.test.ts` 檢查這個加總，route 測試模擬整段用滿時序列工作仍會執行）。所以批次數字調多大都不會把序列與延遲步驟擠出這一輪；前面段落本身超過 15 秒時，最短保留的 10 秒可能讓序列工作延到下一輪（有時效的信優先，序列本來就是最可延後的一段，會回報 `email_sequences_skipped`）。每封仍走 `dispatchEmailDelivery` 的 compare-and-set 租約，兩輪同時跑也不會重複寄。
- **單封失敗不中斷整輪**：`dispatchDueBatch` 逐封 try/catch，一封的 transaction 逾時、deadlock 或查詢錯誤只回報監控（`source: "email_delivery"`、`operation: "dispatch"`）並在結果記 `dispatch_error`，同一輪繼續寄其他封；錯誤發生在租約 transaction 內時已回滾，維持 `queued`／`failed`，下一輪再試；發生在搶到租約之後時，那封維持 `sending`，等租約逾時回收成 `failed` 後再試。整段失敗時 route 回報 `time_bound_dispatch`，LINE、學員通知與序列工作照常執行。
- **每商家每日上限**：`EMAIL_DAILY_LIMIT_PER_VENDOR`（未設定＝1,000，owner 尚未定 D-3）、`EMAIL_DAILY_LIMIT_ENFORCED`（只有 `true` 才強制；未設定＝只統計）。用量＝這家商家台灣時間當天已寄出（`sentAt`）＋正在寄送中（`sending`）的封數，用 `EmailDelivery` 依 `vendorId` 計數，不加資料表。
- **強制時依信件種類處理**（`dailyLimitClass`）：
  - **交易與驗證類**（報名成功、付款收據 `order_paid`、手動票券、指定場次取消與已報名通知、立即執行的自動化信（含諮詢預約確認）、學員登入連結、Email 驗證信；未列出的 trigger 也算這類）：一律照常寄出，只計入用量。
  - **會過期的提醒**（`live_reminder`、`before_live`、`during_live`）：用量達上限時這封和這家商家其他已到期的提醒（每次最多 500 封）直接結束為 `suppressed`、`lastErrorCode = daily_limit_skipped`，寄送紀錄顯示「因每日上限未寄出」，不偽裝成被新排程取代；不用 `superseded` 是因為被取代的提醒會被重新排程救回。
  - **行銷類**（追銷序列、自動化延遲信、課後通知）：用量達上限的 80%（`EMAIL_DAILY_LIMIT_MARKETING_SHARE`）就先延後，把剩下的額度留給提醒。這封和這家商家其他已到期的行銷信（每次最多 500 封）一起把 `nextAttemptAt` 延到隔天台灣時間 0 點，不搶租約、不用掉重試次數、狀態不變（`queued` 或 `failed`），不算失敗。
  - 用量檢查與搶租約在同一個 transaction 內、以商家層 advisory lock 排隊，多個 job 或寄送掛勾同時跑也不會超過門檻；一次處理整批也讓這家商家不佔用其他商家這一輪的名額。延後與略過都寫稽核紀錄（`email_delivery_deferred_daily_limit`／`email_delivery_skipped_daily_limit`，含延後前的失敗代碼）。
- **延後標記**：`lastErrorCode` 為 `daily_limit_deferred`，原本已有失敗原因時寫成 `daily_limit_deferred:<原代碼>`，不覆蓋原本的失敗原因；寄送紀錄同時顯示延後說明與「延後前的狀況」。搶到租約時才清掉。
- **延後中的信不開放「重新排程」**（複審 R-m2）：`canManuallyRequeueEmailDelivery` 對帶延後標記的信一律回 false，畫面不顯示按鈕，`requeueEmailDelivery` 也回 `ineligible`、不改資料；它會在預計處理時間自動寄出，手動重排會繞過每日上限。
- **隔天恢復**：每頁先取一般到期的信，再取被延後的積壓，所以隔天 0 點放出的積壓不會排在新的提醒與確認信前面；積壓照當天的門檻繼續寄。序列信與延遲自動化信的寄送前檢查會取代建立超過 6 小時的信，被延後的信以放出時間（`nextAttemptAt`）代替建立時間計算，不會因延後被丟掉。
- **放出時間跟著信走**（複審 R-m1）：序列信與延遲自動化信搶到租約時，延後標記換成 `daily_limit_released:<放出時間毫秒>`；之後失敗寫成 `daily_limit_released:<毫秒>:<失敗代碼>`，租約逾時回收、手動重新排程也都保留這段時間，所以重試時的 6 小時判斷一直用放出時間，不會改回建立時間把信丟掉。寄出成功時清掉。寄送紀錄只顯示標記後面的失敗原因（沒有失敗時不顯示），可否重排也看那個失敗原因。其他種類的信沒有 6 小時判斷，不寫這個標記。
- **回滾**：把 `EMAIL_DAILY_LIMIT_ENFORCED` 移除或設 `false` 後，每輪寄信工作開始時 `releaseDailyLimitDeferrals` 把還在等隔天的信放出到現在（保留標記，讓上一點的時間計算照樣成立），不用等到隔天。
- 延遲步驟 worker 計算待寄序列信（`countPendingSequenceEmails`）時不算被延到之後的信，一家商家的積壓不會佔掉所有商家建立新步驟信的額度。
- **寄送紀錄頁**（`/messages/deliveries`）：未強制時只顯示「今日已寄 X 封」並說明尚未設定每日上限（不顯示預設的 1,000）；強制時顯示「今日已寄 X／上限 Y」、因上限延後與今日因上限未寄出的提醒封數，並逐類說明上面的規則，達 80% 與達上限各有提示。失敗原因由 `describeEmailDeliveryReason`（`src/lib/email-delivery-error-reasons.ts`）把 `lastErrorCode` 轉成白話與色調：寄送問題紅色、延後藍色、因上限未寄出橘色，退訂、黑名單、被新設定取代、場次取消或改報（`session_cancelled`／`session_changed`）、收件人已購買而停止序列或自動化延遲步驟（`sequence_recipient_purchased`／`automation_recipient_purchased`，後者由 B5 寫入）等正常結果灰色；未知代碼顯示「寄送服務回報錯誤，請聯絡客服。」，畫面不顯示原始代碼或寄信供應商名稱。一個原始碼掃描測試確認寫進 `EmailDelivery.lastErrorCode` 的代碼都有白話說明，另一個掃描 `src/lib` 所有匯出的 `*_SUPERSEDED_CODE` 常數。
- **開啟強制前**：
  - ~~用量計數需要 `(vendorId, status, sentAt)` 索引~~：A8-05 已加（`20261209101000_email_delivery_vendor_status_sent_at_idx`，`CONCURRENTLY`）；用量計數只讀當天各狀態的索引範圍加上 `sending`（複審 R-m4 已處理）。
  - 同一序列的後一步可能在前一步被延後時先建立、先寄出，造成順序顛倒；商家長期超過行銷門檻時，延遲步驟 worker 仍會為它建立新步驟信，積壓越堆越多。開啟前要讓 worker 跳過超過行銷門檻的商家（複審 R-m3）。
- 退信與投訴見下一節（WO-D4）。

回歸測試：`src/lib/email-delivery.db.test.ts`（交易類不延後、行銷類 80% 延後並保留原失敗原因、提醒達上限略過、跨商家隔離、隔天新信先於積壓並以放出時間計算、放出後失敗重試／租約回收／手動重排仍用放出時間、延後中的信不能重排、關閉強制後下一輪放出、單封 transaction 失敗不中斷且可重試、同一刻多封寄送不超過門檻、兩輪並發不重複搶、未強制不延後）、`src/lib/email-delivery-limits.test.ts`（分類、門檻、標記、時間預算加總）、`src/lib/email-delivery-error-reasons.test.ts`（含代碼覆蓋掃描與色調）、`src/components/email-delivery-operations-workbench.test.tsx`、`src/app/api/jobs/email-deliveries/route.test.ts`（時間預算、單段失敗不中斷）、`src/lib/env.test.ts`。

### 寄信服務的退信與投訴回寫（WO-D4，2026-12）

寄信服務（Resend）在信件寄出後回報的結果，由 `POST /api/webhooks/resend`（`src/app/api/webhooks/resend/route.ts`）收下，事件處理在 `src/lib/email-provider-events.ts`，簽章驗證在 `src/lib/resend-webhook-signature.ts`，名單原因的強弱在 `src/lib/email-suppression-reasons.ts`。不新增資料表；只加一個 migration（`20261206120000_email_delivery_provider_message_id_idx`，`EmailDelivery.providerMessageId` 一般索引，`CONCURRENTLY` 建立）。

- **簽章**：Resend 用 Svix 格式（`svix-id`、`svix-timestamp`、`svix-signature`），以 `RESEND_WEBHOOK_SECRET`（Resend 後台提供、`whsec_` 開頭）對「id.時間戳.原始內容」做 HMAC-SHA256，常數時間比對；時間戳與伺服器時間相差超過 5 分鐘就拒絕。密鑰沒設定或格式不對時一律回 503、不讀內容；簽章不對一律 401、不處理。驗簽通過、但內容不是 JSON 或欄位讀不懂（例如寄信服務日後改了 id 格式）時回 200 `{ handled: false }`，只記一行 `unreadable_event` log（只帶已知的事件名稱，不含內容、Email 或 id），避免寄信服務一直重送、最後停用整個 endpoint。
- **對回哪一封**：事件裡沒有商家資訊，以 `data.email_id` 對 `EmailDelivery.providerMessageId`，商家一律取自找到的那一列；事件裡的收件地址與其他欄位不讀。找不到（例如登入驗證碼這類不經 `EmailDelivery` 的信、或別的環境寄的信）時回 200、只記一行不含 Email 與 id 的 log，不寫入。同一個 id 對到兩列以上時不寫入。只更新寄信服務已接受的列（`sent` 與其後的狀態），排程中、失敗、已停止或已取代的列不動。
- **狀態**：`email.delivered`→`delivered`（已送達）、`email.delivery_delayed`→`delivery_delayed`（延遲，`lastErrorCode = provider_delivery_delayed`）、`email.bounced`→`bounced`（已退信；`bounce.type` 為 `Permanent` 是硬退信 `provider_bounced_permanent`，其他都算軟退信 `provider_bounced_temporary`）、`email.complained`→`complained`（已投訴，`provider_complained`）。A9-05 起另處理 `email.failed`→`provider_failed`（未能寄出，`lastErrorCode = provider_failed`）與 `email.suppressed`→`provider_suppressed`（寄信服務自己的名單略過，`provider_suppressed`）；寄送紀錄顯示白話原因，不顯示寄信服務原文（事件裡的失敗原因文字不存）。兩者都算「已交給寄信服務」，不會重試、不能手動重排，順序在遲到的 `delivered`／`delivery_delayed` 之後、退信與投訴之前（`suppressed` 25、`failed` 26）。其他事件類型回 200 不處理。
- **只往前走（冪等）**：順序是 已寄送 < 延遲 < 已送達 < 軟退信 < 硬退信 < 已投訴，以 compare-and-set 前進；同一事件重送、或晚到的「已送達」都不會改掉退信或投訴。不存事件 id。寄送紀錄或名單的 compare-and-set 失敗（另一個寫入者先改了同一列）時，整個 transaction 重新讀取再判斷，最多 4 次。
- **停止寄送名單**：只有硬退信與投訴寫入 `EmailSuppression`（reason `bounce`／`complaint`，source `provider_webhook`），沿用該寄送紀錄的 `recipientHash` 與遮罩，不存 Email 明文；只影響這家商家，其他商家寄同一地址不受影響。已存在的名單只會換成更強的原因（退訂 `recipient_request` < 退信 < 投訴），升級時保留原本的 `suppressedAt`（最早停止寄送的時間）；已重新訂閱的列，只有事件時間（`created_at`）確定晚於重新訂閱才恢復，沒有事件時間就不恢復。軟退信只改狀態，不加入名單。**`email.failed` 與 `email.suppressed` 同樣不寫入名單**（A9-05 決策）：寄信服務的 suppression 名單是整個帳號共用的，可能來自別家商家的退信或投訴，抄進這家商家的名單會跨租戶擋信、也無法自動恢復；寄信服務對該地址本來就會自己拒寄。只有這家商家自己收到的硬退信與投訴才會擋它之後的信。**退訂連結（`/api/email/unsubscribe`）用同一套強弱**：名單已是退信或投訴時，按退訂不會把原因改回 `recipient_request`，只有新建、已重新訂閱或原本就是退訂時才寫入；條件寫在同一個 UPDATE 裡，和 webhook 同時寫入也不會降級。有變更時寫 `email_delivery_provider_event` 稽核。
- **寄送前檢查不變**：`dispatchEmailDelivery` 與建立寄送紀錄時，任何未重新訂閱的 `EmailSuppression` 列都會擋下（`isSuppressionExempt` 只放行登入連結與 Email 驗證信，以及指定場次取消通知遇到 `recipient_request` 時），所以 `bounce`／`complaint` 會擋下之後寄到這個地址的信；延遲步驟與序列在執行時同樣查這張表。
- **「已寄出」的意思不變**：`src/lib/email-delivery-status.ts` 的 `EMAIL_DELIVERY_SENT_STATUSES`（`sent` 加上四個回報狀態）用在重複寄送檢查（課後信、直播通知與開播提醒的「已寄出」判斷）、每日用量、首頁與單場報表的「Email 成功」、工作健康檢查與首次成功流程；這些狀態都不會被重試、手動重新排程或再被寄信工作撿起。
- **寄送管理頁**：狀態篩選與標籤加上「已送達」「延遲」「已退信」「已投訴」；硬退信與投訴的說明是「之後不會再寄到這個地址」，軟退信說明之後的信仍會照常寄出。「有效退訂與停止寄送」計數包含退信與投訴加入的名單。「已寄送」卡片是所有寄信服務已接受的信（含已送達、退信等）；狀態篩選的 `sent` 只列還沒收到回報的信，所以選項叫「已寄出（尚未回報）」。被名單擋下的信說明為「收件者在停止寄送名單中（退訂、退信或被回報為垃圾信），此信不會寄送。」，不再一律寫「已退訂」。
- **營運設定（owner）**：
  1. 在 Resend 後台 Webhooks 新增 endpoint：Staging 為 `https://<staging 網域>/api/webhooks/resend`，Production 為 `https://<正式網域>/api/webhooks/resend`（各環境各一個 endpoint，各自有自己的密鑰）。
  2. 訂閱事件：`email.delivered`、`email.delivery_delayed`、`email.bounced`、`email.complained`、`email.failed`、`email.suppressed`（其他事件可不勾，送來也只會回 200 不處理）。
  3. 把 Resend 顯示的 Signing Secret（`whsec_` 開頭）設為 Vercel 對應環境的 `RESEND_WEBHOOK_SECRET`，重新部署。工程不讀取、不輸出這個值。**未設定時所有環境（包含 Production）preflight 都只給 WARNING，不會擋住 build 或部署**；這段期間 webhook 回 503，寄信照常，只是退信與投訴不會回寫。設定了但不是 `whsec_` 格式時一律 FAIL（設錯比沒設更難發現）。
  4. 驗證：在 Staging 用 Resend 的測試地址（例如 `bounced@resend.dev`）寄一封經過 `EmailDelivery` 的信，確認寄送管理頁顯示「已退信」且之後同地址的信被略過。
- **早到的事件（A9-05）**：寄出後、`providerMessageId` 寫回前就到達的事件，若找不到對應的寄送紀錄、而且目前有「領取不到 10 分鐘（`EMAIL_DELIVERY_LEASE_MS`）、尚未寫回編號的 `sending` 列」，route 回 **503**，讓寄信服務稍後（Resend 對非 2xx 會重送：數秒、數分鐘……）重送同一事件；重送時編號已寫回，就照一般流程套用。沒有這種進行中的寄送（例如登入碼、MFA 碼、其他環境的信，本來就沒有寄送紀錄）仍回 200 `unknown_delivery`，不重送。不另存未對應事件、不新增資料表：選 503 重送而不是暫存補對應，是因為暫存要替每封「沒有寄送紀錄的信」（登入碼等）也存事件、需要清理與保留期，而寄信服務本來就會重送，且進行中的窗口只有一次寄信呼叫的時間；領取超過 10 分鐘的列由排程回收後以同一個 Idempotency-Key 重寄，回到同一個編號。簽章驗證在這之前，簽章錯誤仍是 401。登入連結與 Email 驗證信不受退信或投訴名單影響（既有規則）。

回歸測試：`src/app/api/webhooks/resend/route.test.ts`（缺密鑰、簽章錯誤、竄改、時間窗、多組簽章、各事件、重送、晚到的已送達、未知 id、多列同 id、未接受的列、處理失敗、A9-05：失敗與略過事件、亂序、重送冪等、早到事件 503 與重送後套用、簽章錯誤）、`src/lib/resend-webhook-signature.test.ts`、`src/lib/email-provider-events.test.ts`、`src/lib/email-delivery.db.test.ts`（PostgreSQL：簽章過的硬退信→已退信＋名單→之後的信被略過、他商家不受影響、投訴、軟退信不加入名單、晚到的已送達與重送、未知 id、每日用量與篩選與不可重排）、`src/lib/email-delivery-error-reasons.test.ts`、`src/lib/env.test.ts`。

### 自動化規則（F-4：既有缺口、延遲步驟、付款完成）

設計見 `docs/product/delayed-steps-design.md` 第 8 節。規則在 `/settings/automations`（全商家）與漏斗編輯器（只限該漏斗頁的 `form_registered`＋貼標籤）管理；事件發生時，規則的「立即執行」動作在同一個 request 內同步執行（`src/lib/automation-workflow.ts`；`payment_paid` 例外，在付款 webhook 回應之後執行，見下方「付款完成」；`form_no_show` 由 Email job 在場次結束後執行，見下方「報名後未出席直播」），延遲步驟由 job 之後執行（見下方「延遲步驟」）。

- **權限**：兩處都是 owner 與 admin（`requireVendorManagerMember`／`requireVendorManagerContext`），accountant、support、其他舊角色與 partner 都被拒；頁面與每個 Server Action（建立、套用劇本、模擬、啟用／停用、刪除）各自檢查，每個規則 id 在最後的查詢綁目前商家。導覽與設定 hub 原本就只對 owner／admin 顯示。沒有管理規則的 API route（`/api/automation/vouchers/redeem` 是買家兌換折價券，不在此範圍），也沒有匯入或複製規則的流程。例外是自訂 LINE 推播動作與派券的 LINE 通知只限 owner，見下方「LINE 推播」。
- **可用的觸發條件**：只有 `AVAILABLE_AUTOMATION_TRIGGERS` 裡的 `form_registered`（`/api/form-submissions`）、`form_no_show`（Email job，Q-11，封測：只對有 `automation_form_no_show` 授權的商家，見下方「報名後未出席直播」）、`viewer_watch_progress`（Email job，Q-11，封測：只對有 `automation_watch_progress` 授權的商家，見下方「觀看直播達到指定進度」）、`webinar_attended_duration_gte`（同一段 Email job，Q-11，封測：只對有 `automation_watch_duration` 授權的商家，見下方「觀看直播累計達指定時間」）、`consultation_booked`（公開預約）、`consultation_no_show`（商家標記未出席）、`payment_paid`（付款 webhook，F-4 PR 3）。七個 trigger 都有正式呼叫端；之後若有 trigger 沒有呼叫端，就從清單拿掉，後台不提供，伺服器端也拒絕用它建立規則、套用劇本或重新啟用（`trigger_unavailable`），既有規則照常列出並標示「此觸發條件目前不會執行」，可以停用與刪除。劇本只顯示觸發條件與條件都能執行的（「諮詢預約提醒與防爽約」、「高客單 VIP 自動尊榮升級」、「開播缺席喚醒再行銷」）；「高意向追單漏斗」的條件是舊的「觀看秒數且尚未購買」，watch pass 不判斷「尚未購買」，所以即使有授權也不顯示、伺服器端拒絕套用（`trigger_unavailable`）。
- **商家存檔時進來的事件（A2-08）**：商家儲存延遲步驟、啟用／停用、刪除規則或在漏斗編輯器修改時，會在交易內以 `FOR UPDATE` 鎖住規則列（交易上限 15 秒）；事件寫執行紀錄時的外鍵檢查要等這個鎖。由請求觸發的四個 trigger（`DEFERRABLE_AUTOMATION_TRIGGERS`：`form_registered`、`consultation_booked`、`consultation_no_show`、`payment_paid`，含付款 webhook 的 `after()` 與補跑）寫執行紀錄時在自己的短交易內以一句 `set_config` 設 `lock_timeout = 2s`、`statement_timeout = 3s`，等不到鎖（或這個短交易開不起來、拿不到連線：P2028／P2024，#671 MINOR-1）就放棄：這條規則對這個事件不寫執行紀錄、不做任何動作，改在 `AutomationDeferredDispatch` 記下規則、trigger 與對象 id（報名、預約或訂單，不存 Email；這筆寫入也有 2 秒 `lock_timeout`），事件的其他規則與請求本身照常完成（新寫入一列時回報 warning `automation_dispatch / claim_deferred`，job 重試時仍被鎖不再重複回報）。Email job 每輪在 watch pass 之後、寄信之前執行 `runDeferredAutomationDispatches`（`src/lib/automation-deferred-dispatch.ts`）：以商家綁定重讀對象重建事件（報名經表單綁商家並帶入它的漏斗頁；預約以 vendorId 綁定，`consultation_no_show` 只在仍是 `no_show`、`consultation_booked` 只在未取消時；訂單經 `dispatchPaymentPaidAutomationForOrder`，仍須已付款、未退款、非測試單、商家未停權），以 `onlyRuleIds` 只跑這條規則，規則仍須屬於該商家、啟用中且 trigger 相同，並以 `rulesUnchangedSince` = 該列建立時間 + 75 秒（存檔交易上限 15 秒加 60 秒時鐘偏差）只接受造成延後的那次存檔：之後才修改、或停用再啟用的規則不補跑、直接結案（#671 MINOR-3）；事件 id 與執行紀錄冪等鍵與即時路徑相同，所以 job、webhook 重送、付款補跑或兩輪 job 同時跑也只執行一次。仍被鎖時保留、不計次，連續 3 筆被鎖就停止本輪；派送前先以事件 id 查這條規則的執行紀錄、不看規則版本（#671 R-1）：已有結果就結案；別處已 claim 但仍是 `running` 時保留、不計次，超過 5 分鐘（`AUTOMATION_EXECUTION_RECLAIM_AFTER_MS`）後只有在它屬於規則目前版本時才由同一個派送接手完成，屬於舊版本就結案並回報，不以新版本重複執行（#671 MINOR-2）；其他結果（已執行、別處已執行完畢、規則已停用、刪除或之後被修改、對象已不存在）刪除該列；等鎖以外的錯誤計次並依時間退避（`nextAttemptAt`：1、2、5、10 分鐘，之後每 30 分鐘，#671 MINOR-5），不以次數放棄；超過 48 小時的列刪除並回報 `dispatch_expired`；停權商家的列不處理。每輪最多 50 筆、商家間輪流，本段最多 10 秒且在本輪 55 秒後不開始。補跑時執行紀錄的時間是 job 執行的時間，所以延遲步驟從那時起算（通常晚幾分鐘）。job 觸發的 trigger（`form_no_show`、兩個觀看 trigger）沒有請求在等，維持等到存檔結束。
- **報名後未出席直播（`form_no_show`，Q-11，封測）**：程式在 `src/lib/form-no-show-automation.ts`。
  - **封測旗標**（獨立審查 M-1）：只能辨識在完成報名驗證的同一個瀏覽器觀看的人，換裝置觀看的比例可能很高，所以放在 `automation_form_no_show` 封測授權後面（預設關閉，平台在 `/admin/vendor-features` 逐商家開通；migration `20261117110200_automation_form_no_show_grant` 只加允許值）。沒有授權的商家：後台的觸發條件下拉與劇本都看不到它；建立、套用劇本、重新啟用、模擬、新增或修改延遲步驟都回 `trigger_unavailable`；job 不掃這個商家；延遲步驟 worker 遇到這種規則的進度就停止（`definition_paused`）。既有的這種規則照常列出並說明「目前是封測功能，尚未對你的商家開放」，可以停用與刪除。共用判斷是 `isAutomationTriggerAvailableForVendor`。
  - **誤判說明**：劇本卡、建立規則的說明與每一條 `form_no_show` 規則都顯示「只能辨識在報名驗證的瀏覽器，或從提醒信、開播通知的個人連結進場的裝置；在其他裝置或瀏覽器直接打開直播頁觀看（例如用手機的 App 內建瀏覽器驗證、之後在電腦直接開直播頁）的人，會被算成未出席。指定場次直播在其他場次結束前，從個人連結觀看自己場次的回放不會記為出席。」（Q-17 起；後一句是審查 m-1）；這個 trigger 寄出的每一封信最後都加一行「如果你已經看過這場直播，請忽略這封信。」
  - **觀看紀錄**：原本沒有任何「哪位報名者看過」的資料（`LiveViewerSession` 是匿名的入場 token、`StreamUsageLedgerEntry` 不記報名者），所以新增 `LiveRegistrationAttendance`（每筆報名一列，`firstAdmittedAt`／`lastAdmittedAt`）。觀看頁開啟後與每 30 秒向 `/api/live-admission` 要求播放入場；伺服器只在這位觀眾的場次正在播放或在回放時才放行。放行的請求若帶著已驗章的報名 cookie（`FORM_SUBMISSION_CHAT_SESSION_COOKIE`，Email 驗證後設定）或這場直播的出席 cookie（個人觀看連結設定，Q-17，各自以自己的金鑰驗章），而且那筆報名屬於這場直播、已驗證、表單屬於這個商家，就以單一條件式 `INSERT ... SELECT ... ON CONFLICT` 寫入或把 `lastAdmittedAt` 往後移；兩個 cookie 都指向這場直播的合格報名時只記報名 cookie 那筆（報名 cookie 屬於別場直播時才用出席 cookie）；5 分鐘內的請求只讀不寫（審查 m-1）。寫入失敗只回報監控（`source: "live_registration_attendance"`），入場回應不變；兩個 cookie 都沒有的請求不寫入、不查詢。
  - **判定**：一筆報名對一個場次算未出席，要同時成立：已驗證（`VERIFIED`）、屬於這場直播與這個商家、在場次結束前就已建立；場次結束已滿 30 分鐘（`FORM_NO_SHOW_GRACE_MS`，給最後幾次入場續期寫入的時間），且不超過再往前 24 小時（`FORM_NO_SHOW_LOOKBACK_MS`，job 停擺太久就不補發）；沒有 `lastAdmittedAt` 在場次開始時間之後（含）的觀看紀錄，也就是場次中或 job 執行前的回放都沒有在完成驗證的瀏覽器看過。
  - **場次**（依直播模式）：單一開播時間的預錄（VOD）是 `scheduledAt` 起算影片長度（商家提前結束時到 `endedAt` 為止，開播前就結束的不算）；真人直播是開始時間（`startedAt` 與 `scheduledAt` 較早者）到 `endedAt`，結束後才判斷；指定場次是報名者自己的 `LiveSession`（取消的不算，商家結束直播時只算 `endedAt` 前已播完的）；常青場有商家共用開場時間時用**目前的**共用開場時間；逐觀眾常青場用 `EvergreenSessionAssignment` 記錄的個人場次，沒進過觀看頁、沒有紀錄的報名者沒有場次，不算未出席（與 F-2 課後信相同）。直播是草稿、未知影片長度時不判斷。
  - **哪些報名屬於這一場**（審查 m-4）：指定場次與逐觀眾常青場本來就記著報名者自己的場次。單一開播時間（與常青共用開場時間）的直播只存**目前的**時間，商家把同一場直播改到新時間再辦一次時，上一場的時間沒有任何紀錄（`Live` 只有一個 `scheduledAt`，沒有歷史），無法可靠判斷「上一場何時結束」。所以採兩個有資料根據的條件：(1) 只算 `verifiedAt`（沒有時用 `createdAt`）不早於本場開始前 14 天的報名（`FORM_NO_SHOW_SHARED_SESSION_REGISTRATION_WINDOW_MS`；研討會通常在開播前一到兩週開放報名），所以相隔超過 14 天的重辦不會寄給上一場的報名者；(2) 有任何觀看紀錄的報名者都排除（看過上一場就屬於上一場，不寄「錯過這一場」）。相隔 14 天內的重辦，上一場沒來看的人會再被算一次；這寫在後台說明（「單一開播時間的直播只算開播前 14 天內完成驗證的報名者」）與這裡。
  - **觸發點**：`/api/jobs/email-deliveries` 每輪在課後信之後、這一輪寄送之前呼叫 `runFormNoShowAutomation`（兩者都是「報名者的場次結束」驅動，立即動作排的 Email 由同一輪送出）。沿用該 job 的 `JOB_SECRET`／`CRON_SECRET`，不新增端點。每輪最多 50 個事件、最多掃 50 個商家（起點每分鐘輪換），各商家依場次結束時間由早到晚、商家之間輪流。截止時間（審查 m-2、複審 MINOR-1）是 `min(30 秒, 35 秒 − route 已用時間)`，不到 5 秒就整段跳過，所以這一段最晚在這一輪開始後 35 秒結束，後面的這一輪寄送、LINE、學員通知與序列信（啟動截止 60 秒）保有其餘時間；這只限制這一段本身，不保證後面的步驟一定在序列信啟動截止前做完。掃描最多用截止時間的三分之二（逐商家、逐場次檢查），其餘留給派送。整段丟錯只送 `captureOperationalError`（`source: "email_delivery_job"`、`operation: "form_no_show"`），job 照常回 200，回應的 `formNoShow` 只有計數。
  - **快掉出窗口的提醒**（審查 m-3）：這一輪找到但因上限或截止沒派送、而場次結束時間距離 24 小時窗口邊界不到 2 小時的事件，每輪送一次 `captureOperationalError`（`source: "form_no_show_automation"`、`operation: "backlog_near_lookback"`、fingerprint `form-no-show-backlog-near-lookback`，不含任何 id）。
  - **規則**：啟用中、全商家（`funnelPageId` 為空；漏斗編輯器只管 `form_registered`，所以沒有漏斗範圍的未出席規則）、可解析、商家未凍結且有授權，且 `updatedAt` 不晚於場次結束時間：場次結束後才建立或重新啟用的規則不回頭補發那一場。
  - **冪等**：事件 id 是 `form-no-show:{報名 id}:{場次鍵}`，場次鍵依模式是 `live-{scheduledAt 毫秒}`、`shared-{共用開場毫秒}`、`session-{場次 id}-{開始毫秒}`、`evergreen-{個人場次開始毫秒}`；執行紀錄的冪等鍵由事件 id 與規則版本決定，所以同一筆報名、同一個場次、同一條規則只會有一筆執行紀錄（DB 測試：兩個 job 用各自的連線同時掃描、派送同一批事件，每個事件只執行一次）。掃描時已有紀錄的不再挑；只補兩種：超過 5 分鐘的 `running`（process 中途死掉）與第一次執行就 `failed / action_failed`、結束超過 10 分鐘且從未重領的（重試一次，與 `payment_paid` 補跑相同的條件式重領）。dispatch 只跑掃描挑中的規則（`onlyRuleIds`），並以 `rulesUnchangedSince` 再過濾一次。
  - **改期**：場次鍵綁開始時間，所以改期就是另一個場次。場次結束前改期：舊時間從未結束，不會觸發，只看新時間；已觸發過後商家又把同一場直播排到新時間：受上面 m-4 的兩個條件限制（14 天內驗證、沒有任何觀看紀錄），新場次結束時沒來看的人會再觸發一次（每個場次一次）。逐觀眾常青場 rejoin 把場次往後移也一樣。
  - **動作**：與其他立即動作完全相同（`runRuleActions`）：貼標籤、派券（LINE 通知 owner 限定旗標）、LINE 推播（owner 限定）、Email（行銷信、退訂連結、建立時與寄送前查退訂與黑名單）。Email 用這個 trigger 自己的文案（審查 m-5）：「直播回放」範本的主旨是「錯過直播了嗎？回放在這裡」，內文只有回放連結，不提諮詢；每封信最後加「如果你已經看過這場直播，請忽略這封信。」`{{webinar_url}}` 只在回放開放時（`replayEnabled` 且未過 `replayAvailableUntil`，指定場次另看該場的 `sessionReplayWindowHours`，而且直播自己的影片屬於同一商家、依播放來源同一套規則 `isExistingLiveVideoReady` 可以播放；複審 NIT-1）才是觀看頁；回放關閉或過期時，需要回放連結的 Email 動作記為略過（`replay_unavailable`，日誌說明「這場直播目前沒有開放回放」），其他動作照做。
  - **沒有內容的信**（審查 m-6，所有 trigger）：自動化 Email 範本裡缺連結的那一行整行省略（`renderAutomationEmailBody`）；整封信都沒有內容時不寄，記為略過（`no_content`，日誌說明「這封信沒有可寄送的內容（缺少需要的連結）」），不算失敗、不重試。（複審 MINOR-2「每個範本缺必要連結就不寄」暫緩：「表單報名成功」的事件沒有任何連結，照做會讓這類規則的 Email 全部停寄，待決定。）
  - **Email 範本與觸發條件（Q-18）**：每個範本只在事件真的帶有它需要的連結時可選。`consultation_confirmation`：諮詢預約成功、諮詢未出席（`consultationUrl`）；`webinar_replay`：報名後未出席直播（`webinarUrl`，回放開放時才有）；`class_reminder`（課前提醒）任何觸發條件都不開放（文案「課程即將開始」對已結束的場次語意錯誤；既有規則照舊、只顯示提示）；`repurchase_followup`：任何觸發條件，但同一份動作（同一條規則的立即動作，或同一個延遲步驟）裡要有「派發回購券」；表單報名成功、訂單付款完成與觀看直播達到指定進度（Q-11）的事件不帶連結。新建規則、套用劇本、新增或編輯延遲步驟時，伺服器端驗證（`automationActionsEmailTemplatesUsable`），不合的範本回 `email_template_unavailable`；後台的範本清單只列可用的（`AutomationEmailTemplateSelect` 跟著觸發事件與「發送回購券」勾選變化）。編輯既有步驟時，步驟本來就有的範本可以保留（只改延遲時間不必換範本）。**既有規則與步驟不受影響**：不修改、不停用、寄送行為不變；不合規的組合在規則上顯示提示與建議範本（`automationEmailTemplateAdvice`），不強制。規則本身沒有編輯功能，啟用／停用不受此限。**自訂訊息（A2-04，`generic_message`）**：不含連結，所有觸發條件都可選（含延遲步驟）；商家自填主旨與內文，存在動作 JSON（`subject`、`body`），不新增欄位、沒有 migration。主旨單行（禁 CR/LF、控制字元與 U+200E／200F／061C、零寬字元）最多 100 字，內文最多 2000 字，長度以 code point 計；內文支援基本格式（粗體、標題、清單，由既有信件管線轉義後渲染），**但不含連結**：主旨與內文含 `://`、markdown 連結、`www.`、`mailto:`／`javascript:`／`data:` 後面緊接內容（「JavaScript: 從零開始」這類後面是空白的不算）、以常見頂級網域結尾的主機（com、net、org、tw、io、co、me、app、dev、info、biz、xyz、shop、cn、hk、jp 等，含保留的 test／example），或主機後面接 `/` 或埠號，伺服器端一律拒絕；`Node.js`、`Next.js`、`ASP.NET`、`Mr.Lin`、`report.pdf` 這類不算網址（`invalid_email_content`；步驟格式不對則為 `invalid_step`）。只能用該觸發條件真的有的變數（`name`、`vendor_name`、`live_title`：報名／觀看／未出席四個觸發有三個、諮詢預約兩個觸發有前兩個、訂單付款只有 `vendor_name`）。變數值只取自伺服器端同商家的紀錄（報名、預約、直播、商家），並反覆清理到結果不再變化（清掉換行、`[]()*<>{}`、網址前綴、行首的 `#`、`1.`、`-` 等符號，含連續堆疊者）。**收件人姓名是外人輸入的，所以：**報名要已驗證（`VERIFIED`）才帶入，未驗證用「你」（公開表單任何人都能填別人的 Email，未驗證的姓名等於陌生人的文字）；諮詢預約本身沒有驗證狀態，姓名改取同商家、同 Email 且已驗證的報名（`lower(btrim(email))` 精確比對，參數綁定，不用 ILIKE，`_`、`%` 不是萬用字元），沒有就用「你」；姓名只要含 `://`、`www.` 或像網域（任何語言的字母或數字，接 `.` 或 `。` 再接字母或數字，全形與不可見字元先折疊）就整個改用「你」，不是只清掉網址片段（清理與判斷在共用的 `src/lib/safe-recipient-name.ts`，見上方「信件中的收件人姓名」）。表單沒有綁定直播時 `{{live_title}}` 為「本活動」。信件走既有管線：內文轉義、換行轉 `<br>`；每封自動化信（不只自訂訊息）都帶商家的寄件人名稱、reply-to 與聯絡頁尾（`brand`，讀自事件本身的 vendor），信末附簽章退訂連結；已退訂與黑名單收件人照常略過。儲存的文字日後被判定不合規時不寄，執行紀錄記為 `invalid_content`（不是 `no_content`）。**回滾風險**：舊版程式的動作 schema 是固定的 `z.enum`，讀不懂 `generic_message`，含它的規則整條無法解析（不執行），含它的延遲步驟快照依 Q-12 保留一次重試後停止為 `snapshot_invalid`。因此回滾到本功能之前的版本前，先停用或刪除使用自訂訊息的規則與步驟；部署順序同上方「動作 schema 的擴充需要兩段式部署」。
  - **延遲步驟**：`form_no_show` 列入 `DELAYED_STEP_AUTOMATION_TRIGGERS`，對象與 `form_registered` 相同（報名）；封測授權（延遲步驟的 `automation_delayed_steps` 與這裡的 `automation_form_no_show` 都要有；只有前者時新增與修改步驟回 `trigger_unavailable`，刪除步驟照常可以）、起點、停止條件與寄送規則都沿用下方「延遲步驟」。到點時重讀報名，回放開放時才帶 `{{webinar_url}}`。報名者在進度開始之後被放行觀看過（`lastAdmittedAt` 晚於起點）就不再是未出席，進度停止；「看過就停」沿用既有的停止原因 `subject_gone`（審查 m-7、複審 NIT-3），不另加原因代碼，後台的停止人數一起計算。
  - **撤銷與重新開通授權**（複審 NIT-2）：平台收回 `automation_form_no_show` 後，job 不再掃描這個商家；進行中的 `form_no_show` 延遲步驟進度在下一步到點時被停止（`definition_paused`），重新開通也不會恢復。重新開通後，job 會對結束時間仍在 24 小時窗口內、且規則在場次結束前就已啟用的場次補發立即動作（撤銷期間沒有派送、也沒有執行紀錄），所以撤銷不到一天又開通時，那段期間結束的場次會在開通後的下一輪收到未出席動作；更早結束的不補。
  - **部署時停用既有規則**：與 `payment_paid` 相同，migration `20261117110100_pause_form_no_show_rules` 把所有仍啟用的 `form_no_show` 規則改成停用（#599 隱藏時沒有停用），商家要用時自行重新啟用；重新啟用會更新 `updatedAt`，所以不會回頭對啟用前結束的場次發送。
  - **涵蓋不到的情況**（設計限制）：在沒有報名 cookie 的裝置（換裝置、清除 cookie、在 A 裝置驗證卻在 B 裝置看、App 內建瀏覽器開驗證信）觀看的人會被算成未出席（M-1 的 (b) 改善另開工作）；同一瀏覽器報名多場時 cookie 以最後一筆為準，其他場的觀看不會記錄；直播被刪除、報名被刪除時紀錄一起刪除；常青關閉、結束或改回草稿後，常青期間的個人場次不再判斷（之後依單一開播時間判斷）；每個商家每輪最多讀 200 場可能有場次落在窗口內的直播（依 `scheduledAt` 由早到晚），超過時較晚的直播要等之後的輪次，極端情況可能超過 24 小時窗口而遺漏（會觸發上面的快掉出窗口提醒只限已找到的事件）。
- **觀看直播達到指定進度（`viewer_watch_progress`，Q-11，封測）**：程式在 `src/lib/live-watch-progress.ts`（累計）與 `src/lib/watch-progress-automation.ts`（判斷與派送）。
  - **封測旗標**：`automation_watch_progress`（預設關閉，平台在 `/admin/vendor-features` 逐商家開通；migration `20261118090200_automation_watch_progress_grant` 只加允許值）。與 `form_no_show` 共用 `isAutomationTriggerAvailableForVendor`（每個 trigger 自己的授權，彼此不通用）：沒有授權時後台下拉看不到，建立、重新啟用、模擬、新增或修改延遲步驟都回 `trigger_unavailable`，job 不掃，worker 遇到這種規則的進度就停止（`definition_paused`），Q-13 補建也不處理；既有規則列出並說明「目前是封測功能，尚未對你的商家開放」，可以停用與刪除。
  - **資料來源（觀看進度怎麼算）**：瀏覽器不送任何數字。觀看頁每 30 秒向 `/api/live-admission` 續約一次播放許可；伺服器只在觀眾**自己的場次播放中**（`admitLiveViewer` 回傳 `runtimeState === "playing"`；預錄、指定場次、常青逐觀眾與共用開場都依各自的場次判斷，回放不算；指定場次另要求報名自己選的 `liveSessionId` 就是這次放行的場次，只帶出席 cookie、跟著公開時間表進場的裝置在別的場次播放時不累計，審查 MINOR-1；A2-10 起個人連結同時設場次提示 cookie，這台裝置被放行的就是報名自己的場次，所以照常累計；自己的場次已取消、或還沒開始而其他場次正在播時改跟公開場次，不累計；見「個人觀看連結」的「指定場次的場次提示」）放行時，用與 `LiveRegistrationAttendance` 相同、已驗章的報名 cookie 或本直播出席 cookie 找出 `VERIFIED` 報名，在 `LiveWatchProgress` 累計：距上次累計滿 25 秒（略短於 30 秒的續約間隔，續約稍早到達也不會被略過，所以穩定觀看的每次續約都會計入，最多只少最後一次續約之後到離開的時間（不到一次續約間隔，約 30 秒），審查 MINOR-4、複審 MINOR-B）才寫一次，間隔不超過 120 秒就加上這段時間，超過就不加（離開、休眠、斷線的時間不算）。時間一律用資料庫的 `statement_timestamp()`（審查 MINOR-5），不受各台應用伺服器時鐘誤差影響。每筆報名只有一個時鐘，所以多裝置或多分頁同時觀看、重新整理、伺服器重送都不會多算。`/api/live-admission` 原本就有同源檢查、限流（首次入場每 IP 每分鐘 120 次；A12-05 起續期改以觀眾 session 計數，見「觀眾入場續期與暫時性失敗」）與 strict body（不接受秒數或報名 id），沒有新增端點。續期失敗後的重試不會多算：仍受「距上次累計滿 25 秒」限制。
  - **分母（場次長度）**：VOD 類（單一開播時間、指定場次、常青）是這場直播的影片長度（影片必須屬於同一商家）；真人直播沒有預定長度，結束後以實際播放長度（`endedAt − startedAt`，沒有 `startedAt` 時用 `scheduledAt`；晚開播不從預定時間起算，審查 MAJOR-1）計算，所以真人直播只在結束後約 5 分鐘內一次判斷所有門檻，商家要在直播結束時按「結束」（後台有提醒）。進度＝累計秒數 ÷ 長度，取整數百分比（最多 100）。同一筆報名在不同場次的觀看時間會累加（改期或多個場次的時間會加在一起，後台有說明），每個門檻仍只觸發一次。
  - **防偽造**：能累計的只有持有該報名已驗章 cookie 的瀏覽器，每秒最多加一秒，而且只在自己的場次播放中；要讓 N 個人觸發，需要 N 筆完成 Email 驗證的報名並實際掛著播放頁夠久。掛著不看與開著分頁沒看無法區分（與一般 webinar 平台的「停留時間」相同）。個人觀看連結被轉寄時，對方的觀看時間也會記在報名者名下（Q-17 已接受的取捨）。
  - **觸發點**：`/api/jobs/email-deliveries` 每輪在未出席之後、這一輪寄送之前呼叫 `runWatchProgressAutomation`，達到門檻後約 5 分鐘內執行。每輪最多 50 個事件、最多掃 50 個商家（起點每分鐘輪換）、商家之間輪流，各商家依最近累計時間由舊到新；截止 `min(15 秒, 45 秒 − route 已用時間)`，不到 3 秒整段跳過；整段丟錯只送 `captureOperationalError`（`operation: "watch_progress"`），回應的 `watchProgress` 只有計數。
  - **判斷**（每個條件都綁規則的商家）：`LiveWatchProgress` 屬於本商家、最近 24 小時內到期（最近一次累計；真人直播取最近一次累計與 `endedAt` 較晚者，所以直播隔天才按結束也照樣判斷，審查 MINOR-3）；報名 `VERIFIED`、屬於同一場直播、表單屬於本商家；直播屬於本商家且長度已知；`watchedSeconds × 100 ≥ 門檻 × 長度`；規則啟用中、全商家、條件是 `watch_percent_gte`、`updatedAt` 不晚於報名者最近一次累計（規則建立、修改或重新啟用之後還在看的人才算，不回頭補給之前看完的人）；執行紀錄沒有、或是卡住的 running、或是第一次 `action_failed` 已過 10 分鐘（重試一次）。
  - **冪等**：事件 id `watch-progress:{報名 id}:{門檻}`，執行紀錄的冪等鍵由它與規則版本組成，所以每位報名者、每條規則、每個門檻只執行一次；兩個 job 同時跑也只執行一次。同一個 Email 用不同表單報名同一場直播也只執行一次（#651 審查 MINOR-3，見下方「觀看直播累計達指定時間」的「同一個人只執行一次」）。執行紀錄不寫 `liveId`，不擋直播刪除。
  - **門檻與後台**：條件 `{ type: "watch_percent_gte", percent }`，伺服器只接受 1 到 100 的整數（欄位 `watchPercent`，不讀付款金額欄位）；後台提供 25／50／75／90%。每條規則一個門檻，要多個門檻就建多條規則。模擬以「模擬觀看進度（%）」判斷。#599 隱藏期間存下的舊規則（條件是 `watch_seconds_gte`）不會執行：migration `20261118090100_pause_viewer_watch_progress_rules` 停用它們，之後也不能重新啟用（`condition_unsupported`）或模擬，只能停用或刪除，後台說明請改用百分比重建。
  - **動作與 Email 範本**：事件不帶任何連結（觀眾正在或剛在觀看頁），依 Q-18 對照表：沒有派券時只有「自訂訊息」可選；同一份動作有派券時可再選「追購通知」。對象是報名（`buyer_registration`），貼標籤、派券、LINE（owner 限定）照常。
  - **延遲步驟**：列入 `DELAYED_STEP_AUTOMATION_TRIGGERS`，對象與 `form_registered` 相同（報名，到點時重讀、`VERIFIED` 才寄 Email）；需要 `automation_delayed_steps` 與 `automation_watch_progress` 兩個授權。門檻只在達到時判斷一次，延遲步驟不再重新判斷進度。
  - **涵蓋不到的情況**（設計限制）：在沒有報名 cookie、也沒有從個人連結進場的裝置觀看的時間不計入；回放不計入；真人直播在播出中不會觸發；每次進場最後一次續約之後到離開的時間（不到一次續約間隔，約 30 秒）不計入（`creditLiveWatchProgress` 只在續約時加上距上次累計的時間）。
- **觀看直播累計達指定時間（`webinar_attended_duration_gte`，Q-11，封測）**：程式在 `src/lib/watch-progress-automation.ts`（與「觀看直播達到指定進度」同一段掃描）。
  - **封測旗標**：自己的 `automation_watch_duration`（預設關閉，平台在 `/admin/vendor-features` 逐商家開通；migration `20261118100100_automation_watch_duration_grant` 只加允許值）。不與 `automation_watch_progress` 共用：資料來源相同，但這是另一個產品規則（分鐘數，真人直播播出中就觸發），獨立授權讓平台可以分開開通與收回，已開通百分比的商家也不會在沒被告知的情況下多一個 trigger。沒有授權時的行為與其他封測 trigger 相同（後台下拉看不到；建立、重新啟用、模擬、新增或修改延遲步驟回 `trigger_unavailable`；job 不掃；worker 遇到這種規則的進度就停止 `definition_paused`；Q-13 補建不處理；既有規則列出並說明「目前是封測功能，尚未對你的商家開放」，可以停用與刪除）。
  - **資料來源**：與「觀看直播達到指定進度」完全相同的 `LiveWatchProgress`（同一個入場續約累計、資料庫時鐘、每筆報名一個時鐘、只在自己的場次播放中、指定場次只累計選了這次放行場次的報名，#647 審查 MINOR-1、MINOR-5），不另建資料來源，`/api/live-admission` 不變。
  - **判斷**：`watchedSeconds ≥ 分鐘數 × 60`，不需要場次長度當分母。所以 #647 的 MAJOR-1（真人直播的分母用實際播放長度）與 MINOR-3（真人直播以 `endedAt` 回溯）不適用：一列在最近一次累計時就可以判斷，回溯條件只有 `lastCreditedAt > 回溯起點`，也就是 MINOR-A 的第一個分支（`(vendorId, lastCreditedAt)` 索引範圍），沒有結束直播的第二個分支。以 5 萬列合成資料 `ANALYZE` 後 `EXPLAIN ANALYZE` 確認走 `LiveWatchProgress_vendorId_lastCreditedAt_idx` 的 Bitmap Index Scan，只讀窗口內的列（SQL 不 join `Live`：join 會讓 planner 從商家的每場直播讀遍舊列；直播屬於本商家由複合 FK `(vendorId, liveId) → Live(vendorId, id)` 保證）。其他條件與百分比相同、每個都綁規則的商家：`LiveWatchProgress` 屬於本商家、報名 `VERIFIED`、屬於同一場直播、表單屬於本商家；規則啟用中、全商家、條件是 `watch_minutes_gte`、`updatedAt` 不晚於最近一次累計；執行紀錄沒有、或是卡住的 running、或是第一次 `action_failed` 已過 10 分鐘（重試一次）。
  - **真人直播在播出中就觸發**（產品取捨）：觀看時間只在觀眾自己的場次播放中累計，是實際看到的時間，不是距離預定開始的時間，所以晚開播也只從實際播放開始計；門檻是絕對分鐘數，不會因為直播後來變長或變短而改變結果，在播出中判斷不會誤判。好處是可以在直播進行中就追單（例如看滿 30 分鐘就送折價券），不用等商家按「結束」。百分比 trigger 仍在結束後才判斷。
  - **跨場次累加**：同一筆報名的觀看時間跨場次累加（改期、指定場次換場重看），與百分比相同（#647 MINOR-2），後台說明「同一筆報名在不同場次的觀看時間會累加」，每條規則對每位報名者仍只執行一次。
  - **同一個人只執行一次**（#651 審查 MINOR-3，兩個 watch trigger 都適用）：同一個商家、同一個 Email（`subjectKeyHash` 的定義：商家＋去頭尾空白、轉小寫的 Email，與裝置無關）用不同表單報名同一場直播時，每條規則、每個門檻只執行一次（例如只派一張券）。`subjectKeyHash` 是加了密鑰的 HMAC，資料庫算不出來，所以每個事件派送前一刻（每輪最多 50 個）以同一場直播、去頭尾空白轉小寫的 Email 找出這個人在本商家表單的其他報名（索引 `FormSubmission_live_email_normalized_idx`），再以事件 id 查它們在這些規則、這個門檻的執行紀錄；那筆紀錄的狀態都算（failed 或卡住的 running 由它自己的報名重試），**唯一的例外是 `duplicate_person`**：被這個檢查擋下的報名沒有執行過規則，算進去會讓兩筆報名互相擋住、這個人永遠拿不到券（#663 審查 MAJOR-1）。已執行過的規則記成 `skipped`、錯誤代碼 `duplicate_person`（後台執行日誌可見），不執行動作、不建延遲步驟，之後的掃描因為已有紀錄不會再選到它，所以只佔一輪的一個名額（A2-01，#651 複審 MINOR-A：原本是掃描內的 `NOT EXISTS`，全平台報名變多後會讀遍 `FormSubmission`；52 萬筆合成資料上大商家的掃描由 34 秒／113 秒降到 0.3 秒／0.4 秒，見 `docs/codex-goal/PRISMA_INVARIANTS.md`）。同一輪掃到同一個人的兩筆報名時只派送最早跨過門檻的那筆。不同直播仍各自執行（規則是全商家的，換一場研討會就是新的事件，與原本「每位報名者」的設計一致）。
  - **冪等**：事件 id `watch-duration:{報名 id}:{分鐘數}`，執行紀錄的冪等鍵由它與規則版本組成（`watch-duration:{事件 id}:version:{版本}`），所以每位報名者、每條規則只執行一次；兩個 job 同時跑也只執行一次。原本這個 trigger（沒有呼叫端時）的冪等鍵綁「觀眾」（`viewer:{liveId}:{subjectKeyHash}`），已改成和百分比一樣綁 job 組出的事件 id：從未有正式呼叫端，所以沒有任何執行紀錄用過舊鍵，改掉不會讓已執行的規則重跑，也不會留下「同一個 Email 多筆報名只算一次」這種和百分比不一致的行為。執行紀錄不寫 `liveId`，不擋直播刪除。
  - **觸發點與額度**：與百分比同一段 `runWatchProgressAutomation`，共用每輪 50 個事件、50 個商家、商家輪流、截止時間與快掉出窗口的提醒（同一個 `source: "watch_progress_automation"`）。百分比與分鐘是同一個商家的兩段獨立掃描（#651 審查 MINOR-1）：一段丟錯只回報監控（`operation: "vendor_scan"`、`errors` 加一），另一段的事件照常派送。
  - **排序**（#651 審查 MINOR-2）：同一個商家的事件依「大約何時跨過門檻」由早到晚：分鐘事件是 `lastCreditedAt − (watchedSeconds − 分鐘數 × 60)`（不早於第一次累計；跨場次累加時是近似值），百分比事件是可判斷的時間（最近一次累計或真人直播結束）。所以直播中跨過門檻、還繼續看的人不會因為每次續約都更新累計時間而一直往後排。每輪名額有限，同時達到門檻的人多時可能延後幾輪才執行（後台說明有寫）；24 小時回溯與快掉出窗口的提醒仍以最近一次累計為準。
  - **門檻與後台**：條件 `{ type: "watch_minutes_gte", minutes }`，伺服器只接受 1 到 1440 的整數（欄位 `watchMinutes`，不讀付款金額或百分比欄位）；後台提供 5／15／30／60 分鐘，只有開通授權的商家才看到這個選項。模擬以「模擬累計觀看（分鐘）」判斷。#599 隱藏期間存下的舊規則（條件是 `watch_seconds_gte`，或劇本的 `watch_seconds_gte_and_not_purchased`）不會執行：migration `20261118100000_pause_webinar_attended_duration_rules` 停用它們，之後也不能重新啟用（`condition_unsupported`）或模擬，只能停用或刪除，後台說明請改用分鐘數重建。
  - **動作與 Email 範本**：事件不帶任何連結，依 Q-18 對照表：沒有派券時只有「自訂訊息」可選；同一份動作有派券時可再選「追購通知」。對象是報名（`buyer_registration`）。
  - **延遲步驟**：列入 `DELAYED_STEP_AUTOMATION_TRIGGERS`，對象是報名；需要 `automation_delayed_steps` 與 `automation_watch_duration` 兩個授權。門檻只在達到時判斷一次。新增與修改步驟時先判斷授權（`trigger_unavailable`），再判斷條件（#651 審查 MINOR-5、複審 NIT，`viewer_watch_progress` 一樣）：條件是舊秒數的規則回 `condition_unsupported`（與重新啟用相同），刪除步驟照常可以。
  - **涵蓋不到的情況**：與百分比相同（其他裝置、回放不計入；每次進場最後一次續約之後到離開的時間（不到一次續約間隔，約 30 秒）不計入（`creditLiveWatchProgress` 只在續約時加上距上次累計的時間））；真人直播播出中可以觸發。兩個 job 剛好同時派送同一個人經由兩筆報名的同一個門檻時，仍可能各執行一次（同一輪內與之後的輪次都會排除，見上方「同一個人只執行一次」；要完全擋住需要把冪等鍵改成依人，未做）。
- **付款完成（`payment_paid`，F-4 PR 3）**：
  - **觸發點**：canonical 訂單（`CommerceOrder`）第一次轉成已付款的那一次。所有讓訂單變成已付款的正式路徑都經過 `processPaymentWebhook` 的 `reconcileCommerceOrderPaymentTransition`：PayUni notify 與 return（同一個交易狀態收斂成同一個 `WebhookEvent`）、`/api/jobs/webhook-retry` 重跑失敗事件、平台管理員的 WP4／Q1 回呼重跑。只有交易內回 `changed: true, status: "paid"` 時觸發，所以重送、return 與 notify 都到、之後換了 event id 的已付款通知、退款、部分退款、付款失敗都不觸發；付款失敗後又付款成功的訂單在成功那一次觸發。訂單金額一律為正（沒有零元訂單），也沒有後台手動標記已付款的流程。不觸發的：庫存到期對帳 job（`inventory-expiry-reconcile`，只在交易已付款而訂單未轉時補轉，正常流程不會發生）、平台訂閱扣款（商家付給平台，沒有 `CommerceOrder`，不是商家的買家；目前也沒有買家端的訂閱續扣）、測試訂單（`isTestOrder`）、凍結中的商家（付款照常入帳但不開通，自動化也不跑；解除凍結後不補跑）。
  - **失敗隔離**：付款的 Serializable 交易 commit 之後（電子發票與 audit 之後；它們丟錯也照樣觸發，因為付款已 commit、重送只會看到 `changed: false`）才呼叫 `runPaymentPaidAutomationAfterCommit`。在 request 內只註冊 `after()`，webhook 先回應，規則在回應後、route 的 `maxDuration`（60 秒，webhook-retry job 300 秒）內執行；request 外（腳本）就地執行，最多等 15 秒。這個呼叫永不丟錯：讀不到訂單、規則失敗（例如缺 `NEXT_PUBLIC_APP_URL` 的 `unsubscribe_url_unavailable`、動作丟錯）、資料庫錯誤、逾時都只送 `captureOperationalError`，context 只有監控白名單內的 `source: "payment_paid_automation"` 與 `operation`（`dispatch`：整段丟錯；`rule_failed`：至少一條規則記為失敗；`buyer_email`：買家 Email 無法解密；`inline_timeout`：request 外等超過 15 秒；`inline`：就地執行本身丟錯），不送商家、訂單、規則或買家資料（是哪一條規則、為什麼失敗記在執行紀錄）。付款結果、webhook 回應碼與回應內容不變。失敗的規則照既有規則記為 `failed`：同一筆訂單之後的付款通知都不再觸發，商家在執行日誌看得到失敗。`after()` 根本沒跑到或中途被中止（回應後平台結束 function、資料庫短暫故障）而**沒有留下執行紀錄**、留下死掉的 `running`，或第一次執行時動作丟錯（`action_failed`）的訂單，由下面的「補跑」處理（`action_failed` 最多補一次）。

  - **補跑**（Q-10，`src/lib/payment-paid-automation-catchup.ts`）：`/api/jobs/webhook-retry` 每輪（排程每 5 分鐘）在釋放庫存與重試 webhook 之後呼叫 `runPaymentPaidAutomationCatchup`；不新增端點，沿用該 job 的 `JOB_SECRET`／`CRON_SECRET`。
    - **撈哪些訂單**：付款時間（`paidAt`）與入帳時間（`payment.paid` 訂單事件的 `createdAt`）都在 10 分鐘前到 48 小時前之間（兩端都含；`PAYMENT_PAID_CATCHUP_MIN_AGE_MS`、`PAYMENT_PAID_CATCHUP_MAX_AGE_MS`）。10 分鐘＝登記 `after()` 的最長 route（webhook-retry 的 `maxDuration` 300 秒）加上執行紀錄被視為死掉的 5 分鐘，所以 `after()` 不是已經跑完就是已經停止，留下的 `running` 紀錄也已經可以重領；48 小時之後的「感謝購買」訊息、標籤或折價券晚到太久，job 也已經試過幾百輪。訂單條件與即時觸發點相同：仍是 `paid`、`refundedAmountCents = 0`（狀態仍是 `paid` 但已部分退款也不補）、不是測試訂單、商家現在沒有凍結；`payment.paid` 事件來自付款 webhook（不是庫存到期對帳 job 的補轉，也不是付款時商家凍結中的那種，解除凍結後一樣不補）。查詢只掃「有啟用中全商家 `payment_paid` 規則」的商家（SQL 內判斷，沒有規則數上限，不會有商家因排序被截掉）。
    - **哪些規則**：啟用中、全商家（漏斗範圍的規則不補，即時事件本來就不帶漏斗頁）、能解析，而且付款入帳之後沒有被建立、修改或重新啟用過（`updatedAt` 不晚於入帳時間）。所以停用中的規則不補；付款之後才建立的規則、付款時是停用而之後才重新啟用的規則，都不會回頭跑這筆訂單。每條規則各自判斷，只補這三種：這條規則對這筆訂單**沒有執行紀錄**；只有超過 5 分鐘的 `running`（process 中途死掉）；或第一次執行就記成 `failed / action_failed`（動作丟錯，例如資料庫或 outbox 暫時故障）、結束已超過 10 分鐘（`PAYMENT_PAID_CATCHUP_FAILED_RETRY_AFTER_MS`）、而且從沒被重領過（`startedAt` 仍等於 `createdAt`）。重領會更新 `startedAt`，所以 `action_failed` 最多補一次，第二次失敗就停在 `failed`（不加 migration 的有限重試）。其他失敗（例如缺部署設定的 `unsubscribe_url_unavailable`）不是暫時性的，不補；`completed`、`skipped` 也不補。不能解析的規則從不寫紀錄，掃描時排除後重掃（最多 3 次），不會每輪佔名額。
    - **只跑挑中的規則**：補跑只 dispatch 這輪查詢為這筆訂單挑出的規則（`onlyRuleIds`），同一筆訂單的其他規則（例如已經 `failed` 而不符合重試條件的）不會被順便重領。
    - **冪等**：補跑呼叫與即時路徑同一個 `dispatchPaymentPaidAutomationForOrder`，`eventId`（`payment-paid:{訂單 id}`）與執行紀錄的冪等鍵完全相同，所以即時路徑、補跑、兩個 job 同時跑，同一條規則同一筆訂單仍只會有一個 claim 執行動作（另一方得到 `duplicate`）。補跑重領 `failed` 時，重試條件（errorCode 是 `action_failed`、`startedAt` 仍等於 `createdAt`）寫在重領那一句條件式更新裡（比對再寫入），所以兩個補跑同時跑、或一個補跑掃描後另一個先重試過（或已改記成非暫時性錯誤），後到的一方得到 `duplicate`，重試仍最多一次；即時路徑重領 `failed` 的條件不變。重領的那次重跑所有動作，標籤（upsert）、折價券（決定性 id）、LINE（冪等鍵）、Email（決定性 id）都不會重複。
    - **上限、公平與時間**：每輪最多 20 筆訂單（`PAYMENT_PAID_CATCHUP_ORDER_LIMIT`），在商家之間輪流（每家最舊的一筆先，接著每家的第二筆……），單一商家大量漏掉時不會吃掉其他商家的額度。補跑排在最後，只用 route 剩下的時間：排程端（`scripts/scheduled-jobs-runner.mjs`）等 120 秒，所以 route 開始後已過 60 秒就跳過這輪補跑（回應 `paymentPaidCatchup: { skipped: true }`），否則到 `min(60 秒, 100 秒 − 已用時間)` 就不再開始新的訂單；剩下的等下一輪。
    - **監控**：某筆訂單補跑丟錯只送 `captureOperationalError`（`source: "payment_paid_automation"`、`operation: "catchup_dispatch"`，fingerprint 是商家＋訂單的雜湊與錯誤種類，同一筆訂單同一種錯誤合併成一則，不送任何 id），接著處理下一筆；補跑時有規則記為失敗送 `catchup_rule_failed`。整段補跑丟錯（例如查詢失敗）只送 `captureOperationalError`（`source: "webhook_retry_job"`、`operation: "payment_paid_catchup"`），job 仍回 200（若 webhook 重試或庫存釋放失敗，照舊回 503，`failures` 只列它們），回應帶 `paymentPaidCatchup: { failed: true }`。回應的 `paymentPaidCatchup` 只有計數或這兩個旗標，沒有商家、訂單或買家資料。
    - **已知限制**：入帳時間比付款時間晚超過 48 小時的訂單（webhook 隔了兩天才成功重試）不補。規則被改過（例如只改名稱）之後，改之前付款而漏掉的訂單也不補（保守：寧可不補，也不讓付款後才啟用的規則回頭執行）。一個每次都跑超過 5 分鐘而被中止的動作，48 小時內每輪都會被重領一次。單筆訂單的 dispatch 開始後不會被截止時間打斷，所以極端情況下 route 仍可能略超過 100 秒。無法解析的規則在掃描時排除後重掃，最多重掃 3 次；若 3 次後仍有這種規則，它們佔掉的名額該輪就空著，下一輪又會挑到同樣的規則。理論上若有大量商家只有無法解析的規則、訂單又比較舊，排在後面的正常商家可能在 48 小時內一直輪不到；規則在寫入時已經驗證過，實務上幾乎不會發生。
  - **冪等**：沿用執行紀錄的 unique 鍵（規則＋`order:{訂單 id}`＋規則版本），同一筆訂單同一條規則最多一筆執行紀錄；即使併發呼叫，標籤（upsert）、折價券（決定性 id）、LINE（冪等鍵）、Email（決定性 id）都只產生一次。
  - **資料只來自伺服器紀錄**：回應後重新讀訂單，綁 webhook 由伺服器建立的結帳交易解析出的商家（`id + vendorId`），且必須仍是 `paid`、`refundedAmountCents = 0`（回應後到執行前退款就不跑；退款與規則動作之間沒有鎖，退款若剛好發生在讀訂單之後、動作進行中，那次的動作照樣完成）。商家沒有啟用中的 `payment_paid` 規則時，連訂單都不讀。條件「訂單滿 N 元」比的是訂單的 `paidAmountCents`；客戶標籤與折價券綁訂單的 `automationCustomerKeyHash`（與報名同一套正規化，所以同一個 Email 的標籤合在一起）；Email 寄給訂單加密資料裡的買家 Email（讀不到就略過 Email 動作並回報）；LINE 找綁定這筆訂單（`buyer_order`）的 LINE 身分（買家若在付款完成之後才綁定 LINE，規則執行時還找不到，LINE 動作記為 `skipped / line_recipient_not_linked`（A2-09 之前記為 `not_linked`）、不補送）。webhook payload 與 request 參數都不進自動化。只有本商家的規則會執行。
  - **Email**：立即動作的規則不變（行銷信、附退訂連結、建立時與寄送前查退訂與黑名單）；與其他立即動作一樣不要求地址已驗證。
  - **後台**：建立規則時填「付款金額門檻（元）」（必填、正整數，存成分）；模擬以輸入的金額判斷。`payment_paid` 規則可以加延遲步驟（Q-09，見下一點），規則下方的延遲步驟區塊另外說明「全額退款或取消後不再執行（部分退款仍會繼續）」與 Email 限制。
  - **延遲步驟（Q-09，封測）**：與其他 trigger 相同要有 `automation_delayed_steps` 授權，起點、執行、額度、逾期跳過、冪等、停用與修改都照下方「延遲步驟」。這裡只列訂單特有的部分；設計見 `docs/product/delayed-steps-design.md` 第 8 節「Q-09」。
    - **建立 run**：與立即動作同一個入口。即時路徑（`runPaymentPaidAutomationAfterCommit` 的 `after()`）與補跑（`runPaymentPaidAutomationCatchup`）都經過 `dispatchPaymentPaidAutomationForOrder` → `dispatchAutomationEvent`，規則的立即動作結束後（完成或失敗都算）由同一個 `startDelayedSteps` 建 run，對象是訂單（`DelayedStepRun.commerceOrderId`，複合外鍵綁商家），起點是這筆訂單在這條規則的第一筆執行紀錄的 `createdAt`（即時路徑約等於付款時間；補跑時是補跑執行的時間）。條件不符（例如金額未達門檻）的規則不建 run。付款之後才新增或修改的步驟不回頭套用：建 run 時以付款入帳時間（第一個 `payment.paid` 事件）為截止點，規則只要有任何一個啟用中的步驟在那之後才建立或修改，這筆付款的整條 run 都不建（立即動作照常；即時路徑、補跑與 Email job 補建都一樣）。冪等靠既有 unique `(vendorId, automationRuleId, sourceExecutionLogId)` 與執行紀錄的冪等鍵：即時路徑與補跑（或兩個補跑）同時跑，同一筆訂單同一條規則只有一筆執行紀錄、一列 run。建 run 時規則列被商家存檔鎖住超過 2 秒時，執行紀錄留下補建標記（`delayedStepsPendingSubjectId` = 訂單 id），Email job 的 `startPendingAutomationRuns` 照 Q-13 的規則補建；補建時訂單已全額退款、取消或變成測試單，就清掉標記、不建 run。測試訂單與凍結中商家的付款本來就不觸發，所以不會有 run。
    - **到點重讀訂單**：每一步到點時以 `id + vendorId` 重讀訂單。訂單已全額退款（狀態 `refunded`，或退款總額已達付款金額）、已取消、或被標成測試單時，進度停止（`cancelled / subject_gone`），之後的步驟都不做。**部分退款仍繼續**（保守：購買仍成立，追蹤與回購仍適用）。商家停權時不撈、進度保留（與其他進度相同）；停權剛好落在 worker 領到這筆之後，也只交還租約、不執行、不扣重試次數。規則停用照舊 `definition_paused`。已排隊、還沒寄出的這種延遲步驟信，寄送前再查一次訂單，已全額退款或取消就不寄（`superseded`）。
    - **收件者 Email**：每一步重新解密訂單的買家 Email（run 不存地址）。付款只代表買家完成結帳，Email 沒有經過任何驗證流程（結帳時填什麼就是什麼），所以採保守規則：只有本商家有同一個 Email（忽略大小寫與前後空白後完全相同）的**已驗證報名**（與諮詢預約相同的比對），或本商家寄到這個 Email 的**學員專區登入連結送達並被抓取過**（`magic_link` 已兌換：連結在打開時就兌換，所以信件掃描器預先抓取也算；結帳成功頁的 `checkout_redirect` 不算；學員登出後那一列被刪除，就不再算）時才寄。否則這一步的 Email 記為略過（`recipient_unverified`，日誌說明「收件人的 Email 尚未在本商家完成驗證」），貼標籤、派券、LINE 照常執行。其他商家的報名或學員登入不算。這一筆訂單的密文解不開時 Email 記為 `recipient_not_linked` 並回報監控（`source: "automation_delayed_steps"`、`operation: "buyer_email"`，不含任何 id），其他動作照做；部署本身無法加解密（金鑰沒設定）時是平台問題，交還租約、不扣重試次數、這一步不執行；密文的金鑰 ID 不在目前的 keyring 裡時，這一步不執行、照一般失敗重試（每 10 分鐘、最多 5 次），不記成 `recipient_not_linked`。退訂、黑名單、6 小時逾時與寄送額度照延遲步驟的一般規則。
    - **LINE、派券與條件**：LINE 找綁定這筆訂單（`buyer_order`）的 LINE 身分；LINE 推播 owner 限定、派券的 LINE 通知旗標照既有規則。派券的金額與商品照規則或步驟的設定。後台新增的步驟條件一律是「事件發生時」；直接寫入的金額條件以訂單的 `paidAmountCents`（伺服器紀錄）判斷，金額不參與其他任何邏輯。
  - **部署時停用既有規則**（審查 MAJOR-1）：#599 隱藏這個 trigger 時沒有停用既有規則，畫面只標「此觸發條件目前不會執行」。為了不讓它們在部署後突然開始寄信、派券，migration `20261114120000_pause_payment_paid_rules` 把所有仍啟用的 `payment_paid` 規則改成停用（只改 `isActive` 與 `updatedAt`，不寫 AuditLog）。商家要用時到 `/settings/automations` 自行重新啟用，與一般停用中的規則相同；這些規則在部署前從未執行過。
- **刪除**：只有已停用、且從未執行過的規則可以刪除（刪除時它的延遲步驟一起刪掉）。有延遲步驟進度（run）的規則一定已有執行紀錄，所以也不能刪；交易內另外數一次 run，有就同樣回 `delete_has_history`。執行紀錄會連帶刪除它發出的客戶標籤與折價券（schema 的 Cascade），所以有執行紀錄的規則只能停用。刪除在一個交易內進行：先以 `SELECT ... FOR UPDATE` 鎖住這條規則（綁目前商家），取得鎖之後才用新的查詢確認「已停用」且「沒有任何執行紀錄」，都成立才刪，交易最多等 5 秒取得連線、15 秒完成。正在寫入的執行紀錄會先鎖住規則（外鍵），刪除會等它 commit，之後看到這筆紀錄而回 `delete_has_history`；刪除先拿到鎖時，之後才開始的執行會等刪除 commit，寫執行紀錄時發現規則已不存在（外鍵錯誤 P2003，並再查一次確認規則真的不在），該規則對這個事件記為 `rule_deleted` 並略過，同一事件的其他規則照常執行。執行中途才失去執行紀錄（P2025）時同樣只結束該規則。寫 AuditLog `delete_automation_rule`。
- **Email 動作**：`trigger: "automation"` 的 `EmailDelivery`，視為行銷信。
  - 建立時先查名單：收件人在本商家有未恢復的 `EmailSuppression`（退訂、退信、投訴都算）或有效的 Email 黑名單，就不建立寄送；這不算失敗，規則記為完成（不會被重領），執行紀錄的 `actionResults` 記 `{ status: "skipped", reason: "recipient_suppressed" | "recipient_blacklisted" }`，後台執行日誌的「說明」欄顯示原因，同一規則的其他動作照常執行。
  - 名單通過後才產生退訂連結：與序列信相同的 `createEmailUnsubscribeUrl`（簽章綁這封信的 id）與 `ensureEmailUnsubscribeFooter`，連結進 `/unsubscribe`，退訂記在寄信商家的 `EmailSuppression`。目前整個平台都沒有 `List-Unsubscribe` header，序列信也沒有。
  - 連結產生失敗（例如缺 `NEXT_PUBLIC_APP_URL` 或簽章金鑰）時絕不寄出沒有退訂連結的信：這個動作回 `{ status: "failed", reason: "unsubscribe_url_unavailable" }` 並送一次 `captureOperationalError`，同一規則的其他動作照常執行，但整筆執行記為 `failed`（`errorCode: unsubscribe_url_unavailable`），與「某個動作丟出錯誤」相同可被同一事件重領。差別是丟出錯誤時後面的動作不會執行，這種情況其他動作會先執行完。重領時所有動作再跑一次也不會重複：貼標籤是 upsert，派券、LINE 與 Email 都有決定性的 id 或冪等鍵。只有同一個事件再次送進來才會重領（例如同一筆報名的重送），不會自動排程重試。
  - 送出前：`dispatchEmailDelivery` 照既有規則查退訂（`automation` 不在任何豁免名單），另外查本商家 Email 黑名單，命中改 `suppressed`、`recipient_blacklisted`（與學員登入信相同）。
  - 都只看寄信商家自己的名單，其他商家的退訂與黑名單不影響。
  - 諮詢相關的觸發條件可能被商家拿來寄預約確認這類近似交易通知的信，但範本與觸發條件可以任意搭配、文案是行銷用途，所以全部比照行銷信處理，沒有豁免。
- **LINE 推播（owner 限定，owner 2026-11-14 決定）**：自訂 LINE 推播（`line_push`：商家自己寫的文字與按鈕網址，透過商家已連結的 LINE 官方帳號推送）只有 owner 可以設定；admin 仍可管理不含 LINE 推播的規則。取代原本「admin 可透過規則自訂 LINE 推播」的做法。LINE 官方帳號的連結設定（`/settings/line`）與 rich menu 本來就只限 owner。按鈕網址的檢查（只收 HTTPS 且不含帳密，或核准的佔位符）不變。
  - **判斷**：角色沿用 `member.role === "owner"`（與其他 owner 限定設定相同，在已通過 owner／admin 守門之後判斷）；平台沒有代操作（impersonation）機制，平台管理員沒有商家 membership，本來就進不了這兩處。是否含 LINE 推播一律看伺服器端解析後的動作與資料庫裡的規則，不看表單旗標：「規則含 LINE 推播」指立即動作或任何一個延遲步驟（啟用或停用的都算）含 `line_push`。共用判斷在 `src/lib/automation-line-push-policy.ts`，每個寫入入口都呼叫它。
  - **admin 被拒的操作**（錯誤碼 `line_push_owner_only`，什麼都不寫、不寫 AuditLog）：建立含 LINE 推播的規則；套用含 LINE 推播的劇本（「諮詢預約提醒與防爽約」）；新增或修改含 LINE 推播的延遲步驟；把含 LINE 推播的規則重新啟用（啟用等於讓推播開始發送）；在含 LINE 推播的規則上新增或修改任何步驟（即使新步驟不含 LINE 推播，也包括把含 LINE 推播的那一步改成不含；整條規則對 admin 唯讀）；漏斗編輯器裡修改或啟用含 LINE 推播的規則（漏斗規則的立即動作只有貼標籤，LINE 推播只可能來自 `/settings/automations` 加的延遲步驟）。規則與步驟的檢查在鎖住規則列（`FOR UPDATE`，綁目前商家）之後才讀，與 owner 同時加 LINE 推播步驟的操作互相排隊。
  - **admin 仍可的操作**（停止發送或移除，屬安全方向）：停用含 LINE 推播的規則、刪除規則（照原規則：已停用且沒有執行紀錄）、刪除步驟（包括含 LINE 推播的那一步；刪掉之後規則不再含 LINE 推播，admin 就能照常管理）、模擬。
  - **介面**：admin 在 `/settings/automations` 的動作區看不到 LINE 推播欄位，改顯示「LINE 推播僅限擁有者設定。」；含 LINE 推播的劇本不顯示套用按鈕；含 LINE 推播的規則標示「僅限擁有者修改」，只顯示停用、刪除規則、刪除步驟與模擬，沒有啟用、編輯步驟與新增步驟。漏斗編輯器對 admin 把這類規則顯示為唯讀，只留停用。owner 的介面不變。
  - **既有資料**：不做 migration、不改資料。這次變更前由 admin 建立的含 LINE 推播規則維持原狀、照常執行；之後只有 owner 能修改或在停用後重新啟用，admin 可以停用或刪除。
  - **派券的 LINE 通知（owner 限定，owner 2026-11-15 決定）**：規則或延遲步驟派券、而同一組動作沒有自訂 LINE 推播時，系統用平台固定文案（「感謝支持，您的專屬回購折價券已經準備好了。」＋「立即使用」按鈕，冪等鍵 `automation-voucher/{執行紀錄 id}`）透過商家的 LINE 官方帳號通知買家（觀看者 `viewer_session` 不送）。這則通知改成派券動作上的明確設定 `lineNotification`（布林，存在動作 JSON 裡，不做 migration），只有 owner 能開：
    - **既有資料**：變更前存的派券動作沒有這個欄位，一律視為開（照常送 LINE），與上面「既有資料」一致；新寫入的派券動作一律明確存 `true` 或 `false`。只有明確的 `false` 才不送。延遲步驟續跑時照第一次執行記下的動作快照（含這個欄位；舊快照沒有欄位同樣視為開）判斷，不看商家之後的修改。同一組動作有兩張券時，只有欄位為開的券會送，按鈕連到那一張。
    - **寫入**：admin 的派券動作在伺服器端一律存成 `false`（不看表單；admin 送出勾選也存 `false`，不拒絕），所以 admin 仍可建立派券規則、套用「高客單 VIP 自動尊榮升級」劇本、新增或修改派券的延遲步驟，只是不送 LINE。owner 由勾選「同時用 LINE 通知買家領券」決定，預設勾選；表單另帶 `voucherLineNotificationShown`，沒有這個欄位（變更前開著的舊頁面）時視為勾選。owner 套用劇本時派券存 `true`。延遲步驟的函式庫（`createAutomationRuleStep`／`updateAutomationRuleStep`）也依 `linePushAllowed` 再設定一次。
    - **「規則含 LINE 發送」**：上面的唯讀判斷改看「立即動作或任何一個延遲步驟有 `line_push`，或有欄位為開（`true` 或缺漏）的派券動作」。admin 對這種規則與含 LINE 推播的規則相同：不能重新啟用、不能新增或修改步驟，可以停用、刪除規則、刪除步驟；漏斗編輯器同樣唯讀、只留停用。因此 **admin 以前建立的派券規則（欄位缺漏＝開）變成 admin 唯讀**，這是預期行為：要讓 admin 繼續管理，由 owner 重新建立不送 LINE 的規則，或 admin 停用後另建一條（新規則會存 `false`）。錯誤碼沿用 `line_push_owner_only`。
    - **買家沒有 LINE 通知時怎麼拿到券**：券照樣發出（`AutomationVoucherGrant`）。(1) 學員專區「專屬優惠券」列出這位客戶（客戶雜湊）未使用、未過期的券（限可在本平台結帳、有庫存且已設定交付的商品）；(2) 同一組動作勾選 Email 通知並選「追購通知」範本時，信中附領券連結（立即動作照一般行銷信規則寄出；延遲步驟只寄給已驗證的地址）。後台對 admin 在派券欄位旁說明這兩個管道。
    - **介面**：owner 在派券欄位下方看到「同時用 LINE 通知買家領券」勾選與說明（同一條規則或同一步已勾 LINE 推播時不另外發）；admin 看不到勾選，改顯示「派券的 LINE 通知僅限擁有者設定。你設定的派券不會用 LINE 通知買家……」與上述管道，套用派券劇本時也顯示同一段。欄位為 `false` 的派券在規則摘要顯示「派發回購券（不發 LINE 通知）」。只因派券通知而唯讀的規則，說明寫「這條規則（的延遲步驟）派券時會用 LINE 通知買家」。漏斗編輯器沒有派券動作，只把唯讀說明改成「這條規則會發 LINE 訊息（LINE 推播或派券通知）」。
- **LINE 發不出去時（A2-09）**：自動化的 LINE 動作（自訂 LINE 推播與派券的 LINE 通知，立即動作與延遲步驟同一段程式 `queueAutomationLine`）只把訊息寫進 LINE 外送佇列（`LineDelivery`），真正呼叫 LINE API 的是 `processDueLineDeliveries`。分兩類處理：
  - **確定性的設定問題**：同一次執行重試幾次結果都一樣，所以這個動作記為 `skipped` 加固定原因碼，同一組的其他動作（Email、派券、貼標籤）照做，規則或這一步記為 `completed`，不重試、不送監控（只有 production 的 `line_button_url_not_https` 例外，見下）：`line_button_url_not_https`（按鈕連結不是 HTTPS，例如 http 的本機與 e2e 產生的折價券、回放或預約連結，或商家填了 http 的預約會議連結；LINE 只接受 HTTPS。production 遇到時送一次 warning 監控，`source: "automation_line"`、`operation` 與 fingerprint 都只有原因碼，不含任何 id；本機、測試與明確的本機 e2e 不送）、`line_message_empty`（訊息只有一個這個事件沒有的連結，填入後是空的）、`line_account_unavailable`（商家沒有啟用中的 LINE 官方帳號）、`line_recipient_not_linked`（對象在本商家沒有綁定 LINE，或綁定已撤銷）。執行紀錄只存 `{ type: "line_push", status: "skipped", reason }`（派券通知另有 `source: "voucher_delivery"`），不存連結、地址或 LINE id；後台執行日誌的「說明」欄顯示對應的中文（例如「LINE 未發送：按鈕連結不是 HTTPS 網址（例如預約的會議連結）」）。A2-09 之前：http 環境（本機、e2e）下按鈕連結會讓整條規則記為 `failed / action_failed`，排在 LINE 推播後面的 Email 與標籤沒有執行；延遲步驟每 10 分鐘重試、5 次後整條進度 `cancelled / failed`，之後的步驟都不會執行（`automation-line-failure-isolation.db.test.ts` 重現後修正）。沒綁定原本就不算失敗，只是記為 `not_linked`。
  - **暫時性錯誤**：寫入佇列時的資料庫錯誤（或加密失敗）照舊丟錯：規則記為 `failed / action_failed`，延遲步驟保留租約、10 分鐘後重領、最多 5 次；立即動作只有同一事件再送進來（或付款完成、未出席、觀看觸發各自的補跑）才重領。LINE API 的 5xx、408、429 與網路錯誤不會回到規則：佇列那一列自己退避重試（同一列、同一個 `X-Line-Retry-Key`，409 視為已送出），規則與延遲步驟早已完成，不會因此重跑。
  - **重試不會重做已完成的動作**：每個動作的產出都由執行紀錄 id 與動作序號決定（延遲步驟的紀錄 id 由 run 與步驟決定，重試沿用同一筆紀錄與第一次的動作快照），所以重領時派券是 `already_issued`（同一張券、同一個 bearer）、Email 是 `duplicate`（同一封信，不會再建一封）、標籤是 upsert、LINE 是 `duplicate`（冪等鍵）。DB 測試涵蓋：http 下兩種 LINE 動作被略過而 Email、派券、標籤照常完成、進度往下一步走；佇列寫入失敗後重試只多一列 LINE、券與信都不重複；LINE API 5xx 與網路錯誤只在佇列重試；跨租戶（只用本商家的官方帳號與綁定，另一商家綁在同一個報名 id 的身分不算；一家的暫時性錯誤不影響另一家的步驟）。
  - **不在範圍**：直播提醒、開播通知等非自動化的 LINE（`line-notification-materializer.ts`、`line-live-started.ts`）在 http 環境下的行為沒有改。
- **貼標籤、派券**：與立即動作相同。
- **延遲步驟（F-4 PR 2，封測）**：商家要有平台在 `/admin/vendor-features` 開通的 `automation_delayed_steps`（預設關閉）。沒有授權時：規則頁不顯示延遲步驟區塊、三個步驟 Server Action 回「此功能目前尚未開放」、事件不建立進度、job 不執行該商家的進度；授權收回後既有進度保留但不執行，已排隊還沒寄出的延遲步驟信在寄送前被略過。每條規則可加最多 10 個延遲步驟（`AutomationRuleStep`），每一步是「事件發生後 N 小時／天」（1 小時到 90 天，後台只提供小時與天）執行一組動作，動作與條件沿用規則的 schema 與上限（能加延遲步驟的四個 trigger 條件只有「事件發生時」）；同一條規則的延遲時間不重複。只有 `DELAYED_STEP_AUTOMATION_TRIGGERS`（`form_registered`、`form_no_show`、`viewer_watch_progress`、兩個諮詢 trigger，以及 Q-09 起的 `payment_paid`）能加延遲步驟；目前後台提供的觸發條件都在這份清單裡。不在清單裡的 trigger，新增與修改步驟的 Server Action 回 `steps_unsupported`，事件不建立進度，worker 遇到這種規則的進度（只可能來自直接改資料庫）就停止（`definition_paused`）。
  - **起點**：立即動作結束後（完成或失敗都算），規則有啟用中的步驟、trigger 是能加延遲步驟的六個之一、對象是本商家的報名（`form_registered`、`form_no_show`、`viewer_watch_progress`）、諮詢預約（`consultation_booked`、`consultation_no_show`）或仍算購買的訂單（`payment_paid`，見上方「付款完成」的「延遲步驟」）時，建一列 `DelayedStepRun`（起點＝這個事件第一次執行的時間）。第一步的到期時間在交易內先鎖住規則、依當下啟用中的步驟計算，所以事件進行中商家改了步驟也用改後的時間；規則已停用就不建。同一規則、同一事件只有一列；建立失敗只回報監控，不影響報名或預約的結果，同一事件重送時會補建。建立時最多等 2 秒取得規則列的鎖；商家剛好在存檔、鎖住規則超過 2 秒時，事件照常完成，執行紀錄記下「還欠一個 run」（`delayedStepsPendingSubjectId`），Email job 在完成 2 分鐘後、48 小時內以同一個起點（事件時間）與當下的步驟補建，每輪最多 50 筆、商家間輪流；補建因等鎖以外的錯誤失敗 5 次就放棄並回報監控（`start_run_abandoned`）。事件當下商家沒有延遲步驟授權或已停權時不記（Q-13，設計見 `docs/product/delayed-steps-design.md` 第 8 節第 17 點）。規則之後才加步驟、商家之後才開通授權，都不會讓之前的事件加入。只存參照（規則、執行紀錄、報名、預約或訂單、客戶雜湊），不存 Email。
  - **執行**：與 Email 追銷序列共用 worker（同一個租約、一輪一人最多一步、逾期 24 小時跳過、重試 5 次、商家停權不撈）。到點時重新讀取規則與對象：規則 trigger 被隱藏或規則已停用就停止（`definition_paused`）；報名被刪除時進度一起刪除；諮詢預約不存在，或 `consultation_booked` 的預約已被取消或標成未出席，就停止（`subject_gone`），已完成的諮詢繼續（諮詢後追蹤）；`consultation_no_show` 的進度從未出席的預約開始，之後沒有動作會再改這個狀態，只有預約被刪除才停止。條件依現在的資料重新判斷。每一步寫一筆執行紀錄（日誌「事件」欄標示「（延遲步驟）」），同一人同一步最多執行一次：中途失敗或租約過期重領時沿用同一筆紀錄，並照第一次執行時記下的動作清單重跑（商家中途改了動作也一樣），折價券、標籤、LINE 與 Email 都不會重複。記下的動作清單損壞（無法解析）時不改用目前的動作：第一次遇到保留租約、租約過期後再試一次，仍無法解析就把進度停止（`cancelled / failed`，執行紀錄 `snapshot_invalid`）並送一次監控，不再重試（Q-12）。保留一次重試是為了部署交接或回滾：舊程式可能讀不懂新程式寫的快照，所以**動作 schema 的擴充需要兩段式部署**（先部署能接受新欄位的程式，再部署開始寫入的程式；兩者之間不回滾到更舊的版本）。進度因重試用完或快照損壞而停止（`failed`）時，前面步驟與失敗那一步已排隊的信照寄，只是不再往下執行；其他停止原因（規則停用、對象消失等）才會略過已排隊的信（Q-12）。進度變成 `failed` 或 `completed` 之後，對象的變化（例如預約被取消、報名者已看過直播）不會再被偵測，已排隊的信照寄；退訂、黑名單、規則停用與 6 小時逾時在寄送前仍會擋下。
  - **停用規則**：`/settings/automations` 與漏斗編輯器的停用都在同一個交易內先鎖住規則（`lock_timeout` 5 秒，逾時回「規則正在被其他人修改或執行」；PostgreSQL 以每次取鎖分別計時，排在另一個等待者後面時要先等列的 tuple 鎖、再等持有者的交易，所以最多約 10 秒，仍在交易的 15 秒上限內），再把這條規則所有進行中的進度標成停止（`definition_paused`），所以停用後在下一步到期前又啟用，也不會繼續執行。worker 執行每一步前會再確認規則仍啟用，停用剛好發生在執行途中時，已建立的信在寄送前被略過。
  - **Email**：沿用立即動作的規則（行銷信、附退訂連結、建立時查退訂與黑名單、寄送前再查）。延遲步驟只寄給已確認的地址：報名要已完成 Email 驗證；諮詢預約的地址是公開表單填的，要本商家有同一個 Email（忽略大小寫與前後空白後完全相同）的已驗證報名才寄（比對走 partial index `FormSubmission_verified_email_normalized_idx`，Q-12）；訂單的買家 Email 要有同樣的已驗證報名，或登入過本商家學員專區（Q-09，見上方「付款完成」）。沒有確認時這一步的 Email 記為略過（`recipient_unverified`，日誌說明欄顯示「收件人的 Email 尚未在本商家完成驗證」），其他動作照做；立即動作不受影響。這些信是 `automation_step`，與序列信共用每輪 20 封的寄送額度、佇列上限與商家間的公平分配（一步的 Email 放不進這一輪剩下的額度就整步等下一輪），所以不會繞過序列信的全平台上限；建立超過 6 小時仍未寄出，或寄送前規則已停用、那個人的進度已停止，就略過。續跑中的步驟依第一次執行時記下的動作判斷要不要佔寄送額度。沒有 Email 的步驟（只貼標籤、LINE、派券）不受寄送額度影響，佇列滿或沒有設定寄信服務時照常執行；這一段每輪最多 200 個進度（也受這一輪剩下的 run 預算限制），在商家之間輪流（每家最早到期的一筆先，再輪第二筆），單一商家大量到期時不會佔滿整輪（Q-12）。已知限制：輪流的查詢要先取出全部到期、下一步不含 Email 的進度才能排名次，積壓量大時成本線性成長（合成資料 10 萬筆約 0.5 秒），正式開放給一般商家前需觀察。退訂只會讓之後的 Email 被略過，不會停止整條進度。寄送紀錄頁的類型篩選可選「自動化延遲信」。
  - **修改**：owner 與 admin 在規則下方新增、修改、刪除步驟（每個 Server Action 都綁目前商家，修改時先鎖住規則；含 LINE 推播或會發派券 LINE 通知的規則 admin 只能刪除步驟，見上方「LINE 推播」）。修改的步驟保留原本的 id；有人跑到一半時，比他目前進度早的新步驟不補做、停用或刪除的步驟直接跳過、改延遲的步驟照新時間，已執行過的那一步改了時間也不會再執行一次。觸發條件被隱藏的規則只能刪除步驟。
  - **不做**：視覺化流程編輯器；後台可自選的「到現在還沒買」條件（唯一例外是追單三件套「看過沒買」的 `stopOnPurchase`，只能由一鍵套用建立，見下方「追單三件套」）；修改規則的立即動作（照舊只能在建立時設定）。（`payment_paid` 的延遲步驟已在 Q-09 完成，見上方「付款完成」。）

### 追單三件套（WO-B5，2026-12）

直播精靈「通知」步驟的「追單三件套」一鍵建立三條自動化規則。程式在 `src/lib/automation-followup-trio.ts`（定義、冪等建立、狀態）、`src/lib/automation-followup-trio-content.ts`（預設文案與畫面文字）、`src/app/actions/automation-followup-trio-actions.ts`（Server Action）、`src/components/live-followup-trio.tsx`（精靈區塊）。

- **三條規則**（預設值是程式常數，沒有 migration）：
  - **未到場**：`form_no_show`，條件 `always`，立即寄平台內建回放信 `webinar_replay`（場次結束約 30 分鐘後，由「報名後未出席直播」的 job 判斷；直播沒開回放時不寄）。內容不能改。需要 `automation_form_no_show`。
  - **看過沒買**：`viewer_watch_progress`，條件 `{ type: "watch_percent_gte", percent: 50, stopOnPurchase: true }`；立即動作只有貼標籤「看過直播」，一個延遲步驟 1440 分鐘（1 天）後寄 `generic_message` 追蹤信。需要 `automation_watch_progress` 與 `automation_delayed_steps`。
  - **已購買**：`payment_paid`，條件 `order_amount_gte` 100 分（NT$1），立即寄 `generic_message` 感謝與入門信。不需要封測授權。這條對商家**所有訂單**觸發（不只直播的商品），精靈畫面寫明。
- **一律建立為停用**：三條都是 `isActive: false`，商家到 `/settings/automations` 逐條啟用；啟用時照既有規則再查一次授權（`trigger_unavailable`）。有 `stopOnPurchase` 的規則另外要有 `automation_delayed_steps`（`automationRuleBlockedWithoutDelayedSteps`）：沒有時設定頁不顯示「啟用」並說明原因，直接送出也會被擋（`delayed_steps_unavailable`），因為追蹤信放在延遲步驟裡，沒有授權只會貼標籤、不會寄信。已啟用的規則在授權收回後照舊只貼標籤。`payment_paid` 規則停用期間付款的訂單不會補寄（owner 2026-11-14 決定）。
- **封測授權**：精靈不會開通任何授權。商家缺授權的規則顯示「需由平台開通：…」，套用時不建立（`needs_platform`），其他規則照建；平台開通後再按一次就補上。全部規則都不能建立時不顯示按鈕。
- **全有全無與冪等**：三條規則在**同一個交易**裡建立（`applyFollowupTrio`），稽核紀錄也在交易內寫；任何一步失敗整次都不建立。規則 id 由商家與種類決定（`followupTrioRuleId`：`aft_` + sha256 前 32 字元），以 `createMany … skipDuplicates`（`ON CONFLICT DO NOTHING`）寫入，寫入成功才建延遲步驟。所以連按兩次、兩個分頁同時按，都只有一條規則、一個步驟；商家刪掉的規則下次套用會重建。每條規則回報一個結果：`created`、`step_restored`、`exists`、`needs_platform`、`skipped`，畫面照實際結果顯示。
- **補回延遲步驟**：「看過沒買」規則還在、但延遲步驟被商家刪光時，精靈顯示「只會貼標籤、不會寄信」。規則**停用中**時，再按一次一鍵套用會在鎖住該規則（`FOR UPDATE`）後補回 1 天後的追蹤信步驟、重排進行中的進度，並寫 `restore_automation_followup_trio_step` AuditLog。規則**啟用中**時不補回（結果 `step_missing_active`）：補回會立刻開始寄信，商家沒有另外確認；精靈說明要先到自動化設定停用再按（複審 R-1）。鎖住規則後才讀啟用狀態，所以和同時切換開關不會錯開。已有步驟時不動。
- **等鎖上限**：套用交易一開始設 `SET LOCAL lock_timeout = '5s'`（與步驟編輯、開關相同）。規則被 worker、步驟編輯或開關鎖住超過 5 秒時整次不寫入，回「規則正在被其他人修改或執行，這次沒有建立或補回任何規則」（複審 N-1）。
- **已有付款完成規則**：商家已有其他 `payment_paid` 規則時，精靈提示兩條都啟用可能寄兩封感謝信，預設不建立「已購買」（結果 `skipped`），商家勾選「也建立「已購買」規則」才建立。精靈只有在商家勾選時才送 `purchased_choice=create`，其他情況不送，由伺服器在交易內依當下的規則判斷，所以頁面載入後另一個分頁新增的付款規則也會算進去（複審 R-2）。伺服器仍接受 `skip`。
- **租戶邊界**：請求只帶兩封信的主旨與內容，不帶任何 id；商家是 session 的，所有讀寫都綁 `vendorId`。owner 與 admin 可用（`requireVendorManagerMember`，與 `/settings/automations` 相同），驗 CSRF，每條新建規則在同一個交易內寫一筆 `create_automation_followup_trio` AuditLog。
- **信件內容**：套用前可在精靈修改「看過沒買」與「已購買」的主旨與內容，伺服器照 `generic_message` 規則驗證（不能有連結或網址、主旨一行、只能用該觸發條件提供的變數：看過沒買是 `{{name}}`、`{{live_title}}`、`{{vendor_name}}`，已購買只有 `{{vendor_name}}`）；不符時整次不建立並標出哪一封。這些欄位沒有 `name`、change 事件在區塊內停止，不進直播草稿也不隨直播送出。
- **買了就停（`stopOnPurchase`）**：只有 `watch_percent_gte` 與 `watch_minutes_gte` 接受 `stopOnPurchase: true`（`automationConditionStopsOnPurchase`）。「購買」與 Email 序列的「買了就停」相同（`hasSubjectPurchasedSince`）：本商家、同一個客戶鍵（`automationCustomerKeyHash`）、非測試單、狀態 `paid`／`partially_refunded`／`refunded`、付款時間不早於報名時間；任何商品都算，退款不恢復（owner 2026-11-17 決定）。**起算點是同一場直播、同一 Email（去空白、不分大小寫）最早的那筆報名**（`hasRegistrantPurchasedSinceRegistering`）：用兩個表單報名同一場時，第一次報名後的購買就會停止。報名這場直播之前的購買不算：以前買過的老客戶，這次看過但沒買，照樣收到追蹤信（owner 2026-12 決定，信追的是「這一場直播的報名之後有沒有買」），精靈與預設說明寫明。找不到報名時視為已購買（fail closed）。三個檢查點共用這個判斷：
  1. **觸發時**（`runWatchProgressAutomation`）：候選事件的規則有 `stopOnPurchase` 時才查購買，事件帶 `hasPurchased`；條件要求 `hasPurchased === false`，查不到（`undefined`）時不成立（fail closed）。只因購買而不成立的事件記一筆 `skipped` 執行紀錄，所以不會被重新撈起，也不貼標籤、不建延遲步驟進度。
  2. **步驟到點時**（`processClaimedAutomationRun`）：`automationRunStoppedByPurchase` 為真就停止進度（`cancelled / purchased`），不寄信。進度缺報名或客戶鍵、報名已不屬於本商家時同樣停止。
  3. **寄送前**（`dispatchEmailDelivery`）：已排隊的延遲步驟信再查一次，收件者已購買就改 `superseded`、`lastErrorCode: automation_recipient_purchased`（寄送營運台顯示說明）。
- **規則套用到全部直播**：自動化規則是全商家的，精靈畫面寫明「規則套用到你所有的直播」。
- **未到場誤判**：精靈在「未到場」下方顯示只能辨識報名驗證裝置的說明（見上方「報名後未出席直播」的「涵蓋不到的情況」）。
- **選配通知規則收合**：同一步驟的「選配通知規則」（直播本身的開播前／直播中／課後通知）改成預設收合的 `<details data-notification-rules>`，摘要顯示「已設定 N 條」或「尚未設定」；焦點移進去（例如建立模板後）會自動展開。

### 單場報表的出席區塊（WO-D3，2026-12）

`/lives/[id]/analytics` 的「出席」區塊把 `LiveRegistrationAttendance` 與 `LiveWatchProgress` 彙總給商家看，程式在 `src/lib/live-attendance-analytics.ts`。

- **只顯示彙總**：出席人數、出席率、平均與中位觀看時間、觀看時間分布（0–5、5–15、15–30、30 分鐘以上；分界值算在較長的那組）。聚合在伺服器完成；查詢只選報名 id 與秒數，回傳值不含任何報名 id、姓名或 Email，這個區塊的 HTML 不會出現個人資料。**個人層級（誰出席、看多久）不做**，要先確認隱私通知（報告 11.4，列入給律師的清單）才進第二階段。
- **口徑**：分母是這場直播、這個商家完成 Email 驗證的報名（與「Email 已驗證」卡片同一個條件）；出席是其中有出席紀錄的報名（含回放進場）。觀看時間以出席者為母體，取 `watchedSeconds`（只計自己場次播放中的時間，回放不累計）；有出席但沒有進度列的人以 0 秒計，**只看回放的出席者也算出席、觀看時間以 0 分計**，會拉低平均與中位數並落在 0–5 分鐘那組（D3 審查 minor-1，說明已寫進 `watchTime` 與 `watchTimeDistribution`）。平均與中位數在 `summarizeLiveAttendance` 回傳前就四捨五入到整分鐘，畫面只顯示到分鐘（「約 19 分」「不到 1 分」），頁面拿不到秒數（D3 審查 MAJOR-1）。
- **租戶邊界**：頁面先以 `live.findFirst({ id, vendorId })` 確認直播屬於目前商家（不屬於時 404）；三個查詢仍各自帶 `vendorId`、`liveId`，attendance 與 progress 還要求關聯的報名屬於同一場直播、已驗證，且報名表屬於同一商家（掛在本場、但報名表屬於別家商家的報名不算）。
- **小人數保護（負責人 2026-12-06 決定）**：門檻是常數 `ATTENDANCE_PRIVACY_MIN_COUNT`（5）。
  - 出席者 1 到 4 人時，只顯示出席人數與出席率；平均、中位數與分布不顯示，改成「出席人數少於 5 人，為保護觀眾隱私不顯示觀看時間。」這些值在 `summarizeLiveAttendance` 就不回傳（null／空陣列），頁面拿不到。
  - 分布中人數 1 到 4 的組別，由短到長併入下一組，直到該組是 0 人或至少 5 人；最後剩下的小組再往前併，必要時併成「所有出席者」一組。合併後標籤寫成涵蓋的範圍（例如「5–30 分鐘」「5 分鐘以上」），並註明「人數少於 5 人的組別已和相鄰組別合併，以保護觀眾隱私。」
  - 選擇合併而不是只標「少於 5」：總出席人數一定會顯示，只要有一組被隱藏，用總數減掉其他組就能算回確切人數；合併後每組都顯示確切人數，而且都是 0 或至少 5，沒有可以反推的隱藏格子。顯示 0 人的組別不涉及任何個人，照常顯示。
  - 出席率在 1 到 4 人時仍顯示（負責人決定）。出席者剛好 5 人時，中位數等於其中一人的觀看時間，這屬於門檻內可接受的範圍。
  - **殘餘風險（D3 審查 MAJOR-1，已列入給律師的隱私清單，報告 11.4）**：門檻只防「單次查看」就反推，以下兩種仍可能推算出個人的觀看時間：
    - **前後相減**：出席者陸續進場時（常青、指定場次最明顯），比較前後兩次的出席人數與平均，就能推算新進場者的觀看時間；分布某一組從 5 變 6 也會透露他落在哪一組。平均取整到分鐘後，誤差約為「人數 × 30 秒」，仍可能推出大概。商家在報名名單看得到誰在那段時間報名，常能對上是誰。
    - **灌假出席者**：商家用自己的 Email 報名並完成驗證（例如只看回放、以 0 分計）湊滿 5 人，就能用平均推算真實觀眾的觀看時間，搭配出席率也能看出是哪一位。
    - 這個區塊不是唯一的管道：封測中的「觀看直播累計達指定時間」自動化加上執行紀錄，本來就能讓商家知道某位報名者是否超過某個分鐘數。第二階段做個人層級前，要先確認隱私通知字句。
- **指定場次與常青直播**：先只顯示整場合計，不分場次；畫面註明「這場直播有多個場次，這裡是所有場次的合計，不分場次。」
- **沒有資料**：沒有任何出席者時整個區塊顯示「還沒有資料」，不顯示 0%（功能上線前的直播沒有出席紀錄，0% 會誤導）。
- **固定附註**：「出席與觀看時間以報名時使用的瀏覽器為準；在其他裝置觀看的人不會被計入，實際數字可能較高。」定義與注意事項在 `src/lib/metric-definitions.ts` 的 `attendance`、`attendanceRate`、`watchTime`、`watchTimeDistribution`。

### 單場報表的來源成效（WO-D2，2026-12）

`/lives/[id]/analytics` 的「來源成效」區塊，程式在 `src/lib/live-source-performance.ts`（單一 `$queryRaw`，在資料庫內以 `vendorId`、`liveId` 聚合）。

- **每筆報名只歸一個來源**，所以各列報名數加總等於整場報名數：先看推廣碼（`FormSubmission.affiliateClickId` → 同商家的 `AffiliateClick`，系統紀錄），再看 `attribution.utm` 的 source／campaign（客戶端自報），都沒有就是「直接或未標記」。同時有兩種時以推廣碼為準。
- **欄位**：報名、已驗證（與「Email 已驗證」同條件）、出席（已驗證且有 `LiveRegistrationAttendance`，與 D3 同一份資料）、已付款訂單與金額（交易 `paid` 且訂單 `paid`／`partially_refunded`，`metadata.sourceLiveId` 為這場、`metadata.formSubmissionId` 指向這場報名；金額取 `grossAmountCents`）。沒有對應到本場報名的訂單（例如直接開結帳頁）另列「無法對應報名的訂單」，合計與上方卡片一致。
- **盤點結果**：報名 API 的 payload 雖然驗證 `utm`（source／medium／campaign／content／term），但**目前沒有寫進 `attribution`，前端也沒有送**；寫入點只有 `landingPageId`＋`evidence: "client_reported"`。所以現有資料沒有 UTM 列，只有推廣碼與直接；寫入端補上（要動公開報名路徑，另開工單）後，這裡不用改就會出現 UTM 列。`customer-crm.ts` 也是讀同一個 `attribution.utm` 形狀。
- **安全**：UTM 在 SQL 先轉小寫、截到 40 字（超過加「…」），只取字串型別的值；回傳前再移除控制、方向與不可見填充字元、限制連續組合字元，清理後標籤相同的列併成一列；頁面以一般文字輸出（React 跳脫），不用 `dangerouslySetInnerHTML`。列數上限 `MAX_SOURCE_ROWS`（10，推廣碼與 UTM 合計），其餘合併為「其他」；「直接或未標記」永遠獨立一列。
- **出席隱私規則：全有或全無（D2 審查 MAJOR-1 與複查 MAJOR-1R，負責人決定）**：門檻與 D3 同一個 `ATTENDANCE_PRIVACY_MIN_COUNT`（5），規則在 `attendanceColumnWithheld`。
  - 所有來源列（含「其他」與「直接或未標記」）都滿足「出席 ≥ 5」且「已驗證但未出席 ≥ 5」時才顯示整欄出席；只要有一列不滿足（0 人、全員出席也算不滿足），整欄都不顯示，每列寫「人數太少，不顯示」，欄位下方說明原因。「無法對應報名的訂單」沒有報名與出席欄，不參與判斷。
  - 為什麼不逐列隱藏：隱藏規則是公開的，攻擊者能自己重跑規則，從「哪幾列被隱藏」反推（複查實例：已驗證 12／11／20／1、出席 6／5／4／1，舊的連帶隱藏規則仍能推出最後一列那位確定出席）。整欄一起隱藏時，隱藏樣式只透露「至少有一列人數太少」。
  - 驗證：`live-source-performance.test.ts` 的 `exhaustLeaks` 對小範圍的所有已驗證人數與所有真實出席組合窮舉（2 列已驗證 0 到 22、3 列 0 到 12，門檻 5；4 列 0 到 6，門檻縮成 2），攻擊者知道規則並看得到所有可見欄位與 D3 總數，證明被隱藏的列推不出確切值、也排除不了「有人出席」或「全員出席」；同一支測試證明舊規則會被抓到洩漏。DB 測試涵蓋三種反推情境、複查反例，以及「其他」與「直接或未標記」不達標時整欄隱藏。範圍外（更多列、更大人數）的保證來自規則本身的結構（隱藏樣式只依「是否每列達標」），不是窮舉。
  - 報名、已驗證與已付款欄位不做門檻（與既有「聯盟來源」表一致）。**殘餘風險**：只有 1 筆報名的來源，其報名與付款欄位仍可能對上個人；前後兩次查看的相減（出席者陸續進場）與灌假出席者，與 D3 相同，已列在給律師的隱私清單。
- **口徑與「聯盟來源」表一致**：推廣碼只認 `liveId` 為本場的點擊，依 `COALESCE(affiliateId, referralCode)` 分組，名稱取推廣夥伴名稱（沒有才用推廣碼）。
- **合計與卡片**：沒有對應到本場報名的已付款訂單另列「無法對應報名的訂單」（沒有報名與出席欄），所以合計等於上方「直播來源已付款訂單」。
- **後續項目（不在本工單）**：報名寫入端補存 UTM（另開工單）；`order_totals` 依商家掃描付款交易，量大時可加 `("vendorId", ("metadata"->>'sourceLiveId'))` 運算式索引（需 migration 並登記 `PRISMA_INVARIANTS.md`）。
- **範圍**：只做單場；商家層的跨場彙總另開工單。

## 商家上線任務（onboarding）

權威實作是 `src/lib/merchant-onboarding.ts`；側欄、`/onboarding`、儀表板卡片與公開指南都渲染同一份 `buildOnboardingChecklist`，狀態只來自已保存的商家資料，沒有手動勾選。

- **互動角色與「發布互動腳本」不計入完成度**：這兩項放在 `journey` 步驟的 `suggestions`（`interactionSuggestions`），只作建議顯示；`summarizeSteps` 計算完成度只看各步驟的必要 `requirements`，所以沒有腳本也能拿到 100%。`journey` 步驟的必要條件只有「啟用報名表單」與「啟用報名確認 Email」。
- `launch` 步驟也不含互動腳本：`getLivePublishReadiness`（`src/lib/live-publish-readiness.ts`）把 `interaction_script` 放在 `recommendations`（只有銷售直播才出現），不在 `requirements`，不擋發布、也不進 `launchRequirements`。
- 平台服務付款步驟標為 `deferred`（依賴外部服務）：仍計入完成度，但「下一步」會先指向其他未完成的步驟；平台未要求綁定時該步驟為「不適用」且不計入。諮詢專案的 `launch` 步驟同樣為不適用。

## 歸因與佣金

先固定 provider、event ID、order number、pending transaction、vendor、affiliate、product／live、visitor／session 與 attribution record。URL／cookie／session 僅是候選來源，接受的歸因與價格由 checkout 伺服器綁定並凍結。

| 事件 | 前提 | 持久化結果與冪等界線 |
| --- | --- | --- |
| Referral visit | 有效 vendor／affiliate／link、政策窗口內 | candidate／click；visitor＋campaign＋有界時間桶 |
| Checkout | server product／live 與有效 attribution | pending transaction；vendor＋order number，金額及 affiliate 快照 |
| Provider paid | 簽章有效、已知 pending order、幣別及金額相符 | paid 與 eligible commission；provider＋event ID、conversion unique key |
| Partial／full refund | 已知交易、有效退款事件及剩餘可退金額 | RefundRecord 與冪等 void／append-only 負向 adjustment；provider＋refund event ID |
| Chargeback／拒付 | 已驗證 provider 拒付事件、已知原交易與金額 | 冪等 commission void／append-only 負向 adjustment；provider＋chargeback event ID，已鎖結算另追加 adjustment |
| Settlement lock | reconciliation 乾淨、核准期間；月份已結束（UTC，A20-11）；本月要扣抵的負餘額，其來源月份都已鎖定（A20-11）；付款、費用（A20-11）、退款與結轉（F-039）與計算時相同；該商家沒有影響這個月份的開啟中售完退款工作（A9-01） | 不可變 settlement snapshot；vendor＋period |
| Payout | 已鎖定且 eligible 的 settlement、核准帳戶 | batch／item state；batch＋settlement |

**直播報名與銷售專案（F1，money-audit 2026-12-16）**：結帳時伺服器以簽章報名 Cookie（30 天）解析同商家、已驗證的報名。漏斗結帳只在報名直播的專案等於漏斗專案時帶報名歸因，訂單專案是漏斗專案，商品綁定檢查不變。非漏斗結帳（一般商品頁、post-purchase 加購、團隊漏斗商品位等）的報名專案只用來記帳，不是商品篩選：主商品（與 order bump）全部連到該專案時，訂單 `projectId` 才是該專案，否則不帶專案、照常結帳；判斷在建立訂單的同一個 Serializable 交易內以 `SalesProjectProduct`（綁目前 vendor）查（`src/lib/checkout-registration-project.ts`）。報名歸因（`formSubmissionId`／`sourceLiveId`）在非漏斗結帳一律保留，不看商品是否在專案內：直播商品（`LiveProduct`）不受專案限制，主持人推送的商品可能不在專案內；團隊名單歸因（佣金）也讀同一個 `formSubmissionId`；沒有專案的直播本來就這樣歸因。因此 P 以外的成交會算進直播成效（單場分析、總覽），但訂單沒有 `projectId`，不會出現在專案的顧客活動（`customer-crm.ts` 依訂單專案篩選）；兩邊口徑不同是刻意的，與沒有專案的直播一致。

- **課程講師不同時不帶團隊名單（F1 審查 M1）**：付款通知會用 `formSubmissionId` 找這筆報名的 `TeamLeadAttribution` 建立團隊轉換，課程分潤（`upsertCourseCommissionAllocations`）發現團隊歸因的內容擁有者（F）與課程 policy 的 F 不同時會刻意丟錯，整筆付款事件回滾（錢收了卻記不進帳）。所以結帳時（漏斗與非漏斗都一樣），主商品的課程 policy 快照（`coursePolicySnapshot`，付款通知分潤只看它，order bump 不分潤）的 F 與這筆報名的團隊名單 F 不同時，metadata 不帶 `formSubmissionId`，`sourceLiveId` 照留（直播成效照算）。判斷綁目前 vendor，團隊名單與報名在同一次查詢讀出；`TeamLeadAttribution` 只在建立報名時寫入一次、之後不再改動，所以這份快照就是付款通知之後讀到的那一份（`registrationTeamLeadMatchesCourse`，`src/lib/checkout-registration-project.ts`）。代價：這筆購買不算該報名者的團隊名單轉換，「購買者限定」抽獎也不會因這筆購買取得資格；課程分潤改為沒有團隊歸因時的規則（課程講師全拿，除非有一致的團隊點擊歸因）。
- **團隊點擊歸因也有同樣的不一致（既有問題，未在此修）**：買家點過團隊頁（`TeamClickAttribution` 的 F＝F1）後購買 F2 的課程，付款通知一樣會丟錯。這與報名無關，修正前後都會發生；點擊 id（`affiliateClickId`）同時用於推廣點擊轉換紀錄，不能像報名一樣在結帳端拿掉，要修需改付款通知的分潤規則或另存團隊點擊 id，需 owner 決定，列為後續工作。

**最後從誰的頁面報名就算誰的業績（A22-04，owner 2026-12-29）**：觀眾先點過下線甲的連結，之後在下線乙的推廣頁（或用乙的直播分享連結）報名，點擊、新報名的名單、成交、課程分潤與一般商品的推廣佣金都算乙。畫面上不提醒任何人。

- **只有網址上的 `?ref=` 可以指到別人**：`resolveTeamFunnelAttribution` 以頁面自己的推廣者為準，只有 `ReferralResolution.source = "query"`（這次請求的網址或 Referer 帶的 `ref`）能改算另一位成員；歸因 cookie（`cookie`）與請求內容的推廣碼（`legacy`）指到別人時不理會，點擊紀錄也不記那位推廣者。
- **報名就是最新的進場**：每次送出成功的報名有下線歸因時（新的或重複的 Email 都一樣，回應也一樣），`POST /api/form-submissions` 都讓**送出者自己的瀏覽器**改算該下線：目前的點擊不是同一位下線與其推廣者時記一筆該下線的點擊、換上歸因 cookie，並另設簽章的報名進場 cookie（`celebratedeal_registration_entry`，記下這次報名對應的點擊與伺服器時間，30 天）。這一步失敗只告警，報名照常成功。
- **結帳時決定成交算誰**：買家的瀏覽器有已驗證的報名時（不論訂單有沒有帶這筆報名的團隊名單），先看報名進場 cookie 是不是**晚於** `TeamLeadAttribution.attributedAt`、而且是另一位下線。是的話，最後報名的是那位下線：交易 metadata 凍結 `teamConversionClickId`，付款通知的團隊轉換與課程分潤照這筆點擊、不看名單（課程的講師不同時不採用，維持名單）。不是就用名單。付款通知不重新判斷。銷售漏斗的結帳只採用同一個銷售專案的直播報名，和已驗證報名的專案規則相同。報名進場 cookie 的 30 天從那次報名起算，不從它沿用的點擊起算。
- **推廣佣金**：目前的點擊晚於最後一次報名才算那次點擊；否則給最後報名的那位下線**目前綁定且啟用**、成員身分有效的推廣者（直播關閉推廣碼歸因時沒有），沒有就沒有人拿，不退回較早的點擊。點擊本來就是同一位推廣者時保留在訂單上，付款後照常標記已轉換。涵蓋在另一台裝置驗證 Email 的情況。
- **報名之後又點了別人的連結**：團隊轉換（與直播間的商品按鈕）仍算最後報名的下線，推廣佣金算後來點的那位，兩者可能不同人。沒有報名、直接購買的人算最後點的那位。
- **同一個 Email 先在甲、後來在乙報名**：成交、課程分潤與佣金都算乙，但這筆報名的名單（`TeamLeadAttribution`）仍是第一次記下的甲，不改寫：任何人都能用別人的 Email 送出表單，名單也是不可改的快照。別人用同一個 Email 送出，只影響他自己的瀏覽器。這筆報名的來源（`affiliateClickId`）只有持有同一筆報名簽章 cookie 的瀏覽器才會改。
- **共用電腦（已知的取捨）**：報名進場 cookie 不記報名者是誰，所以同一台瀏覽器上前一個人經乙報名後，下一個人用自己較早的已驗證報名在這台購買，成交與課程分潤也會算乙（一般點擊只會改佣金）。在另一個商家報名會蓋掉這個 cookie，那時就照名單算。
- **來源成效**：報名的 `affiliateClickId` 只存有推廣者的點擊；下線沒有綁推廣者帳號時留空，報表照舊看 UTM。
- 回歸：`src/lib/live-partner-entry.db.test.ts`。

**報名的 UTM 連結參數**（來源成效報表的資料來源）：報名時瀏覽器把進站網址的 `utm_source`／`utm_medium`／`utm_campaign`／`utm_term`／`utm_content` 帶給 `/api/form-submissions`，伺服器寫入 `FormSubmission.attribution.utm = { source, medium?, campaign?, term?, content? }`，與 `customer-crm.ts` 讀取的格式相同；同一筆 `attribution` 仍保留 `landingPageId`（有效的已發布頁面才寫）與 `evidence: "client_reported"`。

- **可信度**：只是訪客端自行回報的行銷標記，任何人都能改網址，所以只能用於來源成效統計，不得拿來授權權限、佣金、自動化對象或金額。佣金與團隊歸因仍只看簽章 cookie 與伺服器解析的結果。
- **清理規則**（`src/lib/registration-utm.ts`）：只收 `source`、`medium`、`campaign`、`term`、`content` 五個鍵，值必須是字串；移除控制字元、雙向與零寬格式字元，去頭尾空白、截到 100 個字元（以 code point 計），空值省略；沒有任何有效值就不寫 `utm`。其他客戶端送來的 attribution 鍵一律丟掉；格式不符的 `utm` 只是被忽略，不會讓報名失敗。HTML 不轉義、原樣存成純文字，顯示端一律以文字輸出。
- **前端**：進站時 `RegistrationUtmCapture`（`/lp/*` layout）與各報名表單把網址上的 UTM 連同頁面範圍（`/lp/{slug}` 或 `/form/{slug}`）存進 `sessionStorage`（`celebratedeal_utm`）；同一個頁面範圍內換步驟再報名也帶得到，換到另一個頁面（可能是另一個商家）就不沿用，避免 A 商家的活動標記出現在 B 商家的報名；網址沒有 UTM 且範圍相同時用先前記下的，都沒有就不送。一頁式網站連到 `/form/...` 的連結本來就帶著網址上的 `utm_*`。JS 送出走 JSON 的 `utm`；原生 POST（一頁式網站的網路研討會表單等）走隱藏欄位 `__utm_*`，這些欄位名稱列為保留欄位，不會進報名答案。隱藏欄位要等瀏覽器 hydrate 後才由 JS 填值，所以沒有 JS 或尚未載入完成就送出時不會帶 UTM。
- **範圍**：只在建立報名時寫入；重複報名命中既有紀錄不會改寫原本的來源。
- **給報表的注意**：`attribution` 不為空不代表有頁面提示。受信任漏斗（一頁式網站、網路研討會）的報名可能只有 `utm` 與 `evidence`、沒有 `landingPageId`，頁面歸屬要看 `FunnelSubmission.pageId`。報表要用 `attribution->'utm'` 取 UTM、用 `FunnelSubmission` 或 `attribution->>'landingPageId'` 判斷頁面，不能把「有 attribution」當成「有 landingPageId」。輸出成試算表時，`=`、`+`、`-`、`@` 開頭的值要另外防公式注入（清理函式只處理純文字顯示）。

**系統通知對帳的佣金檢查（A20-04）**：`/admin/billing/webhooks/<id>` 的「Referral code -> affiliate commission」只在「依規則應有佣金卻沒有」時才算未通過（`src/lib/affiliate-commission-expectation.ts`，只讀、不寫）。佣金為 0 元（一般商品看凍結方案的計算紀錄，舊結帳看推廣者比例）、課程訂單、推廣者付款時已停用或就是買家本人（看付款交易 metadata 的 `affiliateCommissionExclusion`，A22-04）、售完或訂單已取消的付款、付款通知處理前已有退款，都算通過並附原因。「付款時」一律以這筆付款最早一個處理成功的付款通知為準，後到的重複通知不會把漏發判成通過。舊結帳的推廣者在付款後被改過、已找不到，或查不到處理成功的付款通知，而付款上又沒有記下原因時，付款當時的狀態無從確認，顯示「需留意」請人工核對。改佣金入帳規則時要同步這個函式。

對帳必須一致：`refundedAmount = sum(valid RefundRecord)`；`net commission = positive commission + void/negative adjustments`；`settlement payable = collected - refunds - fees + adjustments`（D-31 A：聯盟佣金由商家自付，月結**不扣**佣金；`calculateSettlement` 的 `affiliateCommissionCents` 只回報、不扣除，規則與改成平台代扣代付前要補的項目見 `docs/operations/affiliate-commission-settlement-runbook.md`）。以目前資料模型的單位與唯一鍵實作，不用文字公式取代 ledger 驗證。

**哪些訂單不產生推廣佣金（A22-04，owner 2026-12-29）**：付款通知在建立推廣佣金之前，一律先經過 `excludeAffiliateCommission`（`src/lib/affiliate-commission-eligibility.ts`，同一個 Serializable 交易），凍結方案（`accrueMerchantAffiliatePlan`）與沒有凍結方案的舊結帳（`upsertAffiliateCommission`）兩條路徑共用。訂單、付款與結帳回應都照常，畫面不提醒。

- **課程訂單**：訂單任一品項是課程（主商品或 order bump），或交易有 `coursePolicySnapshot`，就沒有推廣佣金；講師 + 學生 = 售價。含課程 order bump 的一般商品訂單也整筆沒有。結帳不再凍結課程的推廣比例；之前已凍結、還沒付款的交易同樣不產生。
- **推廣者在付款前已停用**：以「這筆佣金付給誰的身分」為準。推廣佣金付給推廣者帳號，看 `Affiliate.isActive`；只離開團隊、推廣者帳號仍啟用時照付。課程的學生分潤付給團隊成員，看 `TeamMembership`（`ACTIVE`、`leftAt` 為 null）**和**他綁定的推廣者帳號：推廣者帳號被停用時學生分潤也不給，整筆算講師的；沒有綁定推廣者帳號的成員只看團隊身分。
- **推廣者自己買**：訂單凍結的買家 Email（以 `CommerceOrder.automationCustomerKeyHash` 比對，去頭尾空白、不分大小寫，綁商家，不解密）等於推廣者的 `contactEmail`、入口授權成員或團隊成員的帳號 Email。沒有正規化的電話欄位可比；不做模糊比對。課程則是學生本人購買時整筆算講師的。
- **判斷時點**：第一個處理成功的付款通知處理的當下（遲到的通知也一樣），結果寫進付款交易 `metadata.affiliateCommissionExclusion`（`promoter_inactive`／`self_purchase`；課程訂單由品項判斷，不寫）。之後重送、重新啟用推廣者或改 Email 都不會補發，也不會收回已成立的佣金。
- **比例**：仍用結帳當下凍結的方案與比例（PAY-10）。
- **成交件數**：不產生佣金的訂單不建 `MerchantAffiliateCalculation`、不增加 `MerchantAffiliateSalesCounter`（資料庫規定兩者必須一起寫），所以不影響之後的分級。點擊仍標記已轉換。
- **沒有佣金或分潤的訂單收到拒付通知**：交易已付款（`paid`／`partially_refunded`／`refunded`）時，付款狀態不變、事件正常結案，提交後送一筆告警（`dispute_without_commission`，帶交易 id）請財務核對。交易還沒付款時照舊丟錯重試，等付款通知建立佣金後再沖到佣金上。
- **已存在的佣金**（包含這項規則之前的課程推廣佣金）不動，退款與拒付照舊回沖；沒有佣金的訂單退款沒有東西可沖。
- 回歸：`src/app/api/payments/checkout/route.affiliate-commission-rules.db.test.ts`、`src/lib/reconciliation.affiliate-commission.db.test.ts`。

**0 元佣金不建列（C4-1）**：佣金 ledger 的 `accrual` 必須大於 0，付款回呼裡算出 0 元的受益人一律不建佣金列、不寫 ledger，付款照常完成（否則整個回呼交易回滾，錢已收、訂單停在待付款，每次重送都失敗）。舊版固定佣金（`upsertAffiliateCommission`）在推廣者比例 0%（只追蹤不給佣金）或四捨五入後為 0 時回傳 null，點擊仍標記已轉換；商家聯盟方案與平台推薦本來就跳過 0 元。課程 F/G 分潤一邊四捨五入為 0 分（例如 NT$1 課程、推廣分成 < 0.5% 或 ≥ 99.5%，半分進位給推廣者）時，只建另一邊一列、`shareBps = 10000`、金額為全額，退款依這一列全額回沖。已有佣金列的重送照舊讀回原列；沒有佣金列的訂單退款照常完成、不寫佣金 ledger。

**平台財務作廢推廣佣金會重算待出款（A7 PAY-07）**：`/admin/billing/dashboard` 的作廢（`voidAffiliateCommissionAction`）在同一個 Serializable 交易內先追加 `reversal`（`admin:void:<佣金 id>`，重送讀回同一筆），作廢 `locked` 佣金時接著以 `reconcileAffiliatePendingPayout` 重算同一商家、推廣者、月份的待出款（與退款、拒付同一個函式），再把佣金狀態改成 `void`。只有 `locked` 佣金會在待出款裡（月結鎖定時由 `locked` 佣金產生）；`pending`／`approved` 還沒進出款，不動出款；`paid` 佣金只追加 reversal、維持 `paid`，已付款的出款不改寫（與 `paid`／已匯出到平台出款項目的出款一樣，重算函式會跳過）。商家若在作廢前已簽署或匯出扣繳試算，試算的 ledger 指紋會不符，要重新試算才能標記已出款。先寫出款列、後寫佣金列，與商家標記出款（`recordAffiliatePayoutOutcomeAction`）的鎖定順序相同，兩邊同時送出時其中一邊收到 `?error=conflict`，不會死結或重複沖回。**稽核與作廢同一個交易（A19-03）**：`void_affiliate_commission` 稽核在作廢交易內寫入，寫不進去就整筆作廢一起回滾，不會有「已作廢但沒有稽核」。**先作廢、後收到拒付或退款（A19-03）**：佣金作廢後 ledger 餘額已是 0，之後的退款不再寫沖回，拒付只記 0 元的爭議紀錄，不會重複扣；`payoutCommissionAmount` 對 `void` 佣金只要求餘額為 0，不再因為它有未結爭議而擋下整筆出款（原本會讓商家一直收到 `?error=conflict` 到爭議結案）。仍在出款裡的 `locked` 佣金有未結爭議時，標記已出款照樣擋下。拒付紀錄是新的 ledger 列，會改變試算指紋，已匯出的試算仍要重新試算、簽署、匯出才能標記已出款。**沒有應付款項時自動結案（A19-03）**：作廢、退款或拒付敗訴把整個月份沖到 0 時，`reconcileAffiliatePendingPayout` 在同一個交易內把待出款改成既有狀態 `void`（`outcomeReason` 為固定白話，`paidAt` 與出款編號留空），並寫一筆 `close_affiliate_payout_nothing_payable` 稽核（操作者為系統）；0 元永遠不能標記已出款。未結爭議的佣金仍有餘額（列為暫扣），不算沒有應付款項。能不能結案由 `zeroAffiliatePayoutState` 判斷，自動結案、商家手動結案（`recordAffiliatePayoutOutcomeAction` 的交易內，`closeZeroAffiliatePayoutByMerchant`）與佣金結算頁共用同一個結果：`amount_unknown`（同月有完全沒有 ledger 的 `locked` 佣金，或已作廢佣金仍有餘額，金額不明；ledger 建立前就作廢的舊佣金例外，見下方 A20-04）與 `unsettled_commission`（同商家、推廣者、月份還有 `pending`／`approved` 佣金有餘額或沒有 ledger，且該月未鎖定，見下方 A20-04）時，出款維持 `pending`，不自動結案、手動結案回 `?error=conflict`，頁面不顯示按鈕、改顯示原因；餘額已是 0 的 `pending`／`approved` 佣金（拒付敗訴不改佣金狀態）不擋。這些佣金之後被作廢、全額退款或拒付敗訴時，同一個交易會呼叫 `closeAffiliatePayoutWithNothingPayable` 再檢查一次並結案，出款不會永遠停在待處理；它只處理已經是 0 元的待出款，有金額的出款不動。`exported_quote`（這筆出款有任一版 `exported` 的扣繳試算）代表商家可能已照匯出金額轉帳，系統不自動結案；`exported` 是終態、0 元也不能標記已出款，所以由商家在佣金結算頁選「沒有轉帳」或「已經轉帳」並填說明後以 `void` 結案，回答與說明寫進 `outcomeReason` 和 `mark_affiliate_payout_void` 稽核（`exportedTransfer`、`exportedSnapshotIds`），沒有回答（`?error=transfer_answer_required`）或說明連同回答超過 500 字（`?error=reason_too_long`）就不結案，頁面顯示對應原因。已經轉帳的款項系統不會記為已付款，要由商家自行與推廣者協調。`quoted`／`signed` 的試算還不能轉帳，不影響結案。這項規則之前留下的 0 元待出款，商家可在佣金結算頁按「結案（無應付款項）」（以 `void` 結案，不寫 ledger）。**有尚未結案拒付爭議的佣金不能作廢（A17 MINOR-2，產品決定）**：判斷與商家標記出款相同（`commissionLedgerPayableState` 的 `hasOpenDispute`），在同一個 Serializable 交易內、寫入任何資料之前檢查；拒付回呼與作廢同時到達時，PostgreSQL 會中止其中一個：作廢被中止就回 `?error=conflict`（再按一次會得到 `dispute_open`），拒付回呼被中止就自動重試並記在已作廢的佣金上（連續 3 次都衝突時，這次回呼不寫任何資料，由已儲存事件的重試再處理）（`affiliate-commission-void-payout.db.test.ts` 有併發測試）；有爭議就不寫任何資料，導回 `?error=dispute_open`，財務總覽顯示「這筆聯盟佣金有尚未結案的拒付爭議，作廢沒有執行；請等爭議結案後再處理」。財務總覽對作廢與系統通知重送的錯誤碼（`commission`、`conflict`、`dispute_open`、`webhook`、`max_retries`）以固定白話顯示，未知的值不顯示。作廢與平台 PayUni 退款記帳的鎖定順序相反（作廢先出款、退款先佣金），同時進行可能死結；平台退款的保留與記帳交易對 P2034、40001、40P01 都會整段重試（不會再次呼叫 PayUni），重試用盡的處理與 P2034 相同。

**月結鎖定後才入帳的推廣佣金（A20-04）**：`AffiliateCommission.monthKey` 決定佣金進哪一張出款；月份只會鎖定一次，所以佣金入帳時改用「付款月份，或付款月份之後第一個未鎖定的月份」（`commissionSettlementMonthKey`，`src/lib/affiliate-commission-period.ts`；與退款 F-039 同一個 `firstOpenSettlementMonthKey`）。一般商品方案與固定比例兩條入帳路徑都適用，回呼、重送、補單、重試與管理員重新入帳全部共用。原始付款月份保留在不可改的 `accrual` ledger（`occurredAt`）與付款交易，出款明細頁會標示。已鎖定月份的出款（待付款、已付款、作廢）、扣繳試算與 ledger 都不變；之後的退款與拒付依佣金的 `monthKey` 記在實際付這筆佣金的月份。

- **併發**：入帳與月結鎖定都是 Serializable，一邊讀月份、寫佣金，另一邊寫月份、讀佣金，PostgreSQL 只讓其中一個的判斷成立；入帳會自動重試並改進下個月，鎖定則回 `?error=conflict` 由財務再按一次。
- **舊資料**：這項規則之前留在已鎖定月份的 `pending`／`approved` 佣金，由同一商家下一次月結鎖定（`lockSettlementAction`，鎖定本月之前）以 `moveLateAffiliateCommissions` 移到第一個未鎖定月份，每個來源月份寫一筆 `move_late_affiliate_commissions` 稽核；不改金額、不寫 ledger。移動前它們不擋舊月份：該月已鎖定時，標記已出款、作廢、0 元結案與扣繳試算指紋都不計入這些仍未結算的佣金；月份沒有鎖定紀錄時維持原本的拒絕（`unsettled_commission`／`conflict`）。移動前，舊月份的出款明細頁仍會列出它們，但帳目餘額只計入這張出款的佣金，其餘另行說明（`ledgerAmountOutsidePayoutCents`）。
- **還沒進出款的舊佣金（A21-11）**：出款只在月結鎖定時建立，排程只重新產生上個月。月結管理頁的「推廣佣金還沒有進入出款」列出月份比上個月更早、仍是 `pending`／`approved` 且 ledger 餘額大於 0 的佣金（`readOverdueAffiliateCommissions`，依商家與月份加總，唯讀），並說明是還沒產生月結、還沒鎖定，還是等下一次鎖定併入。
- **推廣者看到的月份**：推廣者入口的佣金紀錄在付款月份與出款月份不同時，會寫出付款月份（取自 `accrual` 的 `occurredAt`）。
- **已匯出的扣繳試算何時要重做**：試算綁定匯出當時的 ledger 指紋、收款資料與手續費規則，任何一項改變後標記已出款會回 `?error=conflict`，要重新試算、簽署、匯出（金額可能相同）。與這項規則有關的情況：(1) 出款內的佣金有退款、拒付或作廢；(2) 舊版留在同一已鎖定月份的 `pending`／`approved` 佣金在移走前被作廢或全額退款，狀態變成 `void` 後它的 ledger 會算進指紋（只是部分退款不影響）；(3) A20-04 部署前匯出、而當月有這種舊佣金的試算，部署後指紋不同，需重做一次。若商家已照舊試算轉帳，重做後先核對金額相同再標記，不要再轉一次。
- 回歸：`src/app/actions/affiliate-late-commission.db.test.ts`。

**推廣者停用後，已成立的佣金照常付款（A21-04、A22-04）**：停用只影響之後付款的訂單。

- **還沒匯出的也能付**：推廣者停用但還有 `pending`／`approved`／`locked` 佣金時（`PAYABLE_AFFILIATE_WHERE`），推廣者仍可進夥伴入口提交收款資料、取得試算與簽署，商家仍可授權入口、核准收款資料與匯出；全部結清後就不能再進入。入口授權（`AffiliatePortalAccess.active`）、成員與帳號仍要有效，商家可以分開收回。停用後入口不再顯示推廣碼與推廣連結。
- **已匯出的**：代表商家已照試算匯款，所以 `affiliateRemunerationPaymentProof` 只核對試算完整且已匯出、帳目／收款資料／手續費規則與試算一致、商家出款政策啟用、金額相符，加上 `assertAffiliatePayoutFinanceActor` 的操作者財務權限與同一商家；不要求推廣者、入口存取或簽署人帳號現在有效。
- **停用時的彈窗**：`upsertAffiliateAction` 把 `isActive` 由 true 存成 false 時導向 `/affiliates?deactivated=<id>`，頁面依目前商家重新讀名稱與未付金額（`affiliateOutstandingCommissionCents`，ledger 淨額）顯示一次；網址不帶金額或名稱，顯示後立刻從網址移除。已停用的夥伴在編輯頁與詳情頁都看得到未付佣金。

**商家標記出款遇到交易衝突（A20-04）**：`recordAffiliatePayoutOutcomeAction` 用 `runSerializable` 對 P2034、40001、40P01，以及同時送出時撞到 ledger 去重鍵的 P2002（連同 P2025，`isAffiliatePayoutMutationConflict`）重跑整個交易，最多 3 次；交易內只有資料庫讀寫，稽核與出款同一個交易，衝突的那次全部回滾，所以不會重複沖回或重複稽核。重跑時若完全相同的內容已被另一個請求寫入就回成功。業務上的拒絕（狀態、金額、爭議不符）不重試；重試用盡才回 `?error=conflict`，其中 P2002 重跑後仍發生代表程式或資料有誤，另送一筆不含內容的 `captureOperationalError`（fingerprint `affiliate-payout-outcome-unique-conflict`）。**同一筆出款已有結果時**，只有內容完全相同（結果、出款編號、說明、扣繳試算；0 元結案含「是否已轉帳」的回答）才視為重送並回成功（`isRepeatedAffiliatePayoutOutcome`）；任何一項不同都回 `?error=conflict` 請對方重新整理，因為可能是兩個人各轉了一次帳。例外：系統已自動結案的 0 元出款沒有別人的紀錄，商家再按作廢仍回成功、不寫資料；若帶有是否已轉帳的回答則回衝突。

**ledger 建立前就作廢的佣金（A20-04）**：建立佣金 ledger 的 migration（`20260728210000`）替當時所有佣金寫了 `opening_balance`，連已作廢的也寫了全額，所以這些佣金的 ledger 餘額不是 0，但本來就不應付。0 元待出款能不能結案、有金額的出款標記已付款或作廢、以及出款明細頁的帳目餘額，都略過它們（`VOIDED_BEFORE_LEDGER`：狀態 `void`、有 `opening_balance`、沒有任何 `reversal`），不補寫 ledger。之後的作廢都會寫 `reversal`，所以有 `reversal` 卻仍有餘額、或只有 `accrual` 的作廢佣金仍是 `amount_unknown`；`pending`／`approved`／`locked` 佣金不受影響。

**平台財務查詢與作廢聯盟佣金（A20-07）**：`/admin/billing/affiliate-commissions`（只限 `requireFinanceAdmin`；由財務總覽「查看全部佣金」進入）列出全平台的商家聯盟佣金，不含平台推薦與課程佣金，也不讀買家資料。

- **查詢**（`src/lib/admin-affiliate-commissions.ts`）：每頁 50 筆，可依商家、推廣者／推廣碼或完整訂單編號搜尋（一次一種欄位），並篩選入帳月份與狀態。訂單編號先用 `PaymentTransaction` 的索引找到商家，再只讀那家商家的佣金。剩餘餘額是同一個查詢依 ledger 加總；沒有任何帳目時顯示「尚無帳目」，不當成 0。
- **作廢**：與財務總覽共用 `voidAffiliateCommissionAction`（CSRF、15 分鐘內 MFA、稽核），結束後回到同一搜尋與頁碼。作廢待核准、已核准或已鎖帳的佣金等於不付推廣者應得的錢，不可為了讓出款結案而作廢正常佣金。原因必填（去頭尾空白後 2 到 500 字，伺服器端檢查，否則回 `void_reason`），稽核另記 `reversedAmountCents`。沒有餘額可沖回時結果是 `voided_without_entry`，不宣稱已寫入沖回。有未結拒付的佣金不顯示作廢按鈕，伺服器仍會再擋一次。
- **已付款的佣金**：正常付清不寫 ledger，所以餘額等於原金額，畫面標為「帳上已付金額」而不是未付，也不需要作廢。只有付錯、重複付或不該成立才沖回：只追加 `reversal`，狀態維持 `paid`，不能復原，商家明細會顯示金額不一致，推廣者帳本淨額會減少。餘額已經是 0 時不再寫 ledger 或稽核，回 `already_reversed`。
- **通知商家（A22-05）**：作廢的是商家已記錄付款的佣金時，商家的 `/affiliates/commissions` 上方出現一則「平台已作廢一筆你付過的佣金：…」，首頁多一行連過去；只有財務角色（`VENDOR_FINANCE_ROLES`）看得到。金額是作廢實際沖回的金額。作廢原因只在平台稽核，不給商家看。通知不另外存資料（`src/lib/affiliate-commission-void-notices.ts`）：`paid` 佣金有平台的作廢沖回分錄（`admin:void:<佣金 id>`，每筆佣金只會有一筆）就有通知，所以同一筆只通知一次；按「知道了」（`dismissAffiliateCommissionVoidNoticeAction`，查詢與寫入都綁 session 的商家）寫一筆稽核 `dismiss_affiliate_commission_void_notice`，之後不再出現。這種稽核列是通知的狀態，不可清除。還沒付的佣金被作廢不通知；不寄信、不推 LINE、不追回款項。回歸：`src/app/actions/affiliate-commission-notice-actions.db.test.ts`。
- **商家回報已轉帳的結案**：同頁下方列出稽核 `mark_affiliate_payout_void` 中 `exportedTransfer = transferred` 的出款（最新 50 筆），只供查看。

**平台 PayUni 退款先檢查再送金流（A8-03，#769 審查 MINOR-3）**：`executePayUniRefund`（平台退款動作與 WP4 Sandbox 退款共用）呼叫 PayUni 之前，在建立 `pending` 退款保留的 Serializable 交易內以 `assertPayUniRefundBookable`（`src/lib/payuni-refund-eligibility.ts`）檢查記帳會用到的全部規則：交易以 `id + vendorId` 讀取（呼叫端以伺服器紀錄的交易商家傳入，別的商家的交易直接拒絕）、是 PayUni 且有 TradeNo、狀態 `paid`／`partially_refunded`、沒有其他 `pending` 保留、金額不超過「付款金額減已保留／已處理退款」也不超過「付款金額減交易已退金額」、金流費與平台費不超過剩餘、訂單能收這筆退款（與 `reconcileCommerceOrderRefundForPayment` 共用 `nextCommerceOrderRefundState` 與售完例外判斷）、平台訂閱全額退款時訂閱投影能成立（與 `applyPlatformSubscriptionRefundProjection` 共用）、商家聯盟方案的計算紀錄屬於這筆交易（與退款佣金沖回共用）、課程分潤 ledger 餘額能依原比例吸收這筆退款（與 `applyRefundToCourseAllocations` 共用 `courseRefundDistribution`；例如拒付已沖銷分潤 `dispute_lost` 後就拒絕）。任何一項不過就回 `validation_failed` 並帶固定原因碼（`reason`），不建保留、不呼叫 PayUni；保留交易與 PayUni 回應後的記帳交易遇到交易衝突（Serializable 的 P2034／40001，或死結 40P01；A17 起死結也算，因為平台作廢佣金與退款記帳的寫入順序相反）會整段重試，最多 3 次；重試只重跑資料庫交易，PayUni 只會被呼叫一次。判斷用 `isRetryableTransactionConflict`（`src/lib/serializable-retry.ts`）；訂單、訂閱、商家聯盟與課程分潤這四個前置檢查讀取時遇到的衝突也一樣，包含 Prisma 沒有帶 `code` 的錯誤（A19-03；原本會被當成業務拒絕理由而不重試）。保留交易仍衝突回 `transaction_conflict`。平台退款動作依 `payUniRefundErrorCode`（`src/lib/payuni-refund-outcome.ts`）把結果換成固定錯誤碼，退款頁與 A8 詳細頁顯示對應白話：處理中的退款 `refund_in_progress`、稍後重試 `refund_retry_later`、交易狀態不能退 `refund_not_refundable`、訂單不能收 `refund_order_not_refundable`、訂閱／佣金／課程分潤無法承接 `refund_accounting_mismatch`，金額與費用超過仍是 `refund`。PayUni 回應後的記帳交易再以同一個函式檢查一次（排除自己的保留），處理期間被其他路徑改掉的狀態（例如訂單狀態改變、課程分潤因拒付沖銷，或財務先在退款對帳頁記了帳）仍會擋下。退款通知不會在這段期間記帳：同一筆交易有 `pending` 保留時，PayUni 退款通知會被擋下等候對帳。月結已鎖定不是拒絕理由：退款照 F-039 記到下一個未鎖定的月份。併發：同一筆交易同時送出多個退款時，保留交易是 Serializable 且會檢查其他 `pending` 保留，最多一個請求會呼叫 PayUni，其他回 `validation_failed`（`refund_in_progress` 或 `transaction_conflict`，`payuni-refund-precheck.db.test.ts`）。**PayUni 已退款但記帳失敗**時（事後檢查不過、PayUni 回了已記過的退款序號、交易衝突重試用盡）：保留維持 `pending`（擋住同一交易之後的退款、列在 A6「處理中的退款」、可在退款對帳頁向 PayUni 查詢後記帳），並以 `recordPayUniRefundCompletionFailure` 新增一筆 A8 待人工對帳事件（`eventId = manual:refund-completion:<RefundRecord id>`，`payload.reconciliation.reason = refund_completed_at_provider_not_booked`、`failure` 為失敗原因、`matchedTransaction` 為交易 id、`vendorId` 為交易商家）與一則營運告警（`source = payuni_refund`，帶 `refundRecordId`，寫入事件成功時再帶 `webhookEventId`，只帶允許的欄位）；保留已被其他路徑記帳或釋放時不新增也不告警。平台退款動作回到頁面時帶專用錯誤碼 `refund_completion_pending`（「PayUni 已退款、尚未記帳，請勿再退」），不會顯示「退款沒有建立」。A8 詳細頁只在事件 id 完全符合 `manual:refund-completion:<RefundRecord id>` **且** `reason` 相符時當成這種事件，顯示固定分類的失敗原因（不顯示原始錯誤）、退款對帳連結，並提醒「結案不會解除退款保留，這筆交易在退款對帳記帳或解除保留前仍不能再退款」；結案只接受「其他（必填備註）」。退款對帳記帳後不會自動結案這筆事件，需財務手動結案。寫入事件失敗時只剩告警（帶 `refundRecordId`）與 A6「處理中的退款」裡的保留；不會自動補建事件。程式在等 PayUni 回應時中斷（平台逾時、當機）留下的 `request:` 保留沒有事件也沒有上述告警：payment-reconcile 排程（每 5 分鐘）以 `alertStalePayUniRefundReservations` 對建立 30～45 分鐘之間、仍 `pending` 的 `request:` 保留送**中性** warning（`operation = refund_reservation_stale`、`status = result_unknown`、帶 `refundRecordId`，fingerprint `payuni-refund-reservation-stale`），每筆只在這 15 分鐘窗口內被報幾次、不寫任何資料、不建 A8 事件；已有「已退未記帳」事件的保留跳過。結果未知，財務到退款對帳頁向 PayUni 查詢。WP4 Sandbox 退款：`validation_failed` 回 `REFUND_NOT_ELIGIBLE`、`providerWriteAttempted: false`（沒有送 PayUni），只有 `provider_result_ambiguous`／`completion_pending_reconciliation` 回 `RECONCILIATION_REQUIRED`。

**平台發起的退款要一起更正的帳（A21-03）**：平台退款（`executePayUniRefund`）與退款對帳（`reconcilePayUniRefund`）在記下退款的同一個 Serializable 交易內呼叫 `applyPlatformBillingRefund`（`src/lib/platform-billing-refund.ts`），結果一起寫進稽核紀錄：
- **平台推薦佣金**：與退款通知用同一個 `applyPlatformReferralRefund`，第一次付款、續費、部分與全額都算；識別碼是這筆退款的識別碼，重送或再對帳一次不會多沖。
- **商家帳單**：以交易 metadata 的 `invoiceId` 加交易的 `vendorId` 找帳單，條件式更新成 `partially_refunded`／`refunded`，只往前走。帳單不存在、屬於別的商家、總額不符或從沒付過時，在呼叫 PayUni **之前**就拒絕（原因碼 `invoice_mismatch`，畫面顯示 `refund_accounting_mismatch`）。同一張帳單付了兩次時，狀態跟著「還留著最多錢的那筆付款」：退掉重複付款，帳單仍是已付款。退款通知用同一個 `moveRefundedInvoice`（A21-02 起），所以 PayUni 重送同一筆退款通知也不會把仍有有效付款的帳單改成已退款；通知路徑不因帳單狀態或總額拒絕。**沒有用在帳單上的付款**（交易有 `platformPaymentWorkItem` 標記：金額不符、帳單不可付、帳單已由另一筆付清）可以照常從平台退款或退款對帳：不檢查也不更新帳單，判斷帳單狀態時也不算進「還留著錢的付款」。
- **舊退款：畫面目前不能補修**：A21-03 之前由平台退款、佣金沒沖回的交易，退款對帳頁不會處理（沒有 `pending` 保留就不顯示對帳按鈕，直接送出也只會回 `nothing_pending`）。`reconcilePayUniRefund` 對已完成的退款會呼叫 `repairPlatformBillingRefund`（全額退款補沖佣金並更新帳單；部分退款只更新帳單，因為分不出佣金是否已沖過），但目前只有 WP4 Sandbox 腳本走得到。這種交易的佣金還留在帳目裡，差額清單不會列出，標記已出款也不會擋。正式站尚未開站收費，沒有這種舊資料；**第一次推薦獎金出款前仍要人工核對**：列出已退款但推薦佣金餘額大於 0 的交易，逐筆確認。
- **同一筆退款不會記兩次**：已處理的退款只有本地識別碼（`reconcile:payuni:`、`request:`、`ambiguous:`）時，之後 PayUni 送來任何有退款序號的退款通知都不記帳，轉 A8 待人工對帳（`order_ambiguous`）。就算那是另一筆真的退款也一樣，由財務確認後處理。
- **退款總額只算已完成的**：團隊漏斗成效報表與通知明細頁的退款總額只加總 `RefundRecord.status = processed`，處理中的保留與被拒絕的不算。
- **非 PayUni 的手動退款（A21-11）**：只記帳、不呼叫金流的手動退款（`refundPaymentTransactionAction` 的 demo 等路徑）用同樣的 `applyPlatformSubscriptionRefundProjection` 與 `applyPlatformBillingRefund`，方案、推薦佣金與帳單的結果和 PayUni 退款相同；帳單對不上時整筆不記。正式站一律在這之前以 `refund_provider_unsupported` 拒絕，沒有任何寫入。
- 回歸：`src/lib/platform-refund-side-effects.db.test.ts`、`src/lib/refund-totals-processed-only.db.test.ts`、`src/lib/payment-webhook-invariants.test.ts`。

未知訂單或未驗證 webhook 不可產生權威付款與佣金；client price／vendor／affiliate／rate 不可覆寫 server records。結算鎖定後只追加 adjustment，不改舊 ledger 掩蓋修正。Chargeback／拒付也須核對原交易、佣金與結算調整，不能未經 provider 證據就當成普通退款或重複扣除。回歸涵蓋重複、部分退款、亂序、重複／亂序拒付、過期連結、無效 affiliate、推廣者自己購買、provider retry、併發與跨租戶；click-through 不能宣稱收入。

### 課程付款的團隊歸因（審查 R1／R2，owner 2026-12-19）

交易 metadata 有有效課程設定快照（`coursePolicySnapshot`）的付款成功時，付款通知在同一個 Serializable 交易內先選團隊歸因（`reconcileTeamConversionAttribution`），再建課程分潤（`upsertCourseCommissionAllocations`）。

- **怎麼選**：依優先順序（報名的 lead attribution → 點擊的 click attribution；結帳凍結了 `teamConversionClickId` 時，那筆報名的點擊取代 lead）逐一看候選，都以 `vendorId` 查詢。只採用同時符合兩點的第一個候選：講師（`contentOwnerMembershipId`）等於結帳時凍結在交易 metadata 的 `coursePolicySnapshot` 講師（不讀商品目前的設定）；推廣者就是講師本人，或仍是該團隊 `ACTIVE`、`leftAt` 為 null、綁定的推廣者帳號沒有停用（沒有綁定也可以）的成員。名單的推廣者已離隊或停用時會看下一個候選（報名後的點擊），都不符合才全歸講師。選到的推廣者就是買家本人時不建團隊轉換，也不改給下一個候選（A22-04）。
- **都不符合（或推廣者自己買）**：不建團隊轉換（`TeamConversionAttribution`），課程收入全歸講師，付款、訂單與課程開通照常完成。以前這兩種情況會丟錯、整筆付款回滾，錢已收但交易停在待付款。
- **代價**：買家點過講師 A 團隊的連結、之後買講師 B 的課，這筆不算任何推廣者的業績；推廣者在買家報名或點擊之後、付款之前離隊或被停用，就拿不到這筆分潤，也不會出現在團隊成效報表的轉換數。
- **重送**：同一筆交易已有團隊轉換（先前已 commit）時，回傳原紀錄、不改寫，只核對它仍對得上 lead／click 原始紀錄（不看推廣者現在是否在隊），所以推廣者事後離隊不會讓重送失敗；對不上任何原始紀錄才視為資料錯誤丟錯（錯誤訊息列出與 lead、click 各自第一個不符的欄位）。已建立的分潤 snapshot 也照舊直接回傳。付款當下沒建團隊轉換、已建分潤的交易，之後再收到付款通知（即使通知編號不同、推廣者已重新加入團隊）也不會補建團隊轉換，分潤 snapshot 是最終結果。
- **仍會丟錯的資料錯誤**：snapshot 的講師不在同一商家、已存在的分潤 snapshot 付款或商品身分不符、已存在的團隊轉換講師與 snapshot 不符。正常流程不會走到這些情況。已存在的團隊轉換推廣者已離隊、卻還沒有分潤時不丟錯，整筆算講師的（A22-04）。
- **交易 metadata 沒有有效課程設定快照的付款**（非課程商品、沒設講師或比例的課程、快照之前的舊交易、快照格式不符）：維持原行為（有 lead 就用 lead，否則用 click，不檢查講師與推廣者是否在隊），也不建課程分潤。
- 回歸測試：`src/lib/payment-webhooks.course-team-fallback.db.test.ts`、`src/lib/payment-webhook-team-conversion.test.ts`。

### 課程分潤怎麼付（A22-06，owner 2026-12-29）

例：學生推廣講師的課程，賣 1,000 元、比例 10%。學生拿足 100 元；講師拿 900 元減金流手續費。兩份相加就是售價，沒有第三份。

- **講師的份**：在商家月結撥款裡，平台不再另外付。`CoursePayout` 的講師列（`payer = settlement`）只供對帳，不能記成已付款。
- **學生的份**：平台代收的月份從商家月結扣掉（「學生分潤（平台代付）」，`Settlement.coursePromoterShareCents`；負數時列名是「退回的學生分潤」），由平台匯給學生（`payer = platform`）。商家自收（byo）的月份不扣，由商家自己付（`payer = merchant`），平台不能替它記錄結果。付款方看**分潤成立的那個月**由誰收款，鎖定時固定；之後的退款與作廢都跟著原本的付款方，所以商家改成自收後，平台先前扣住的錢仍會還。
- **撥款公式**：`payoutableAmount = 營收 − 退款 − 手續費 − 學生分潤 + 上期結轉`。平台代收月份：商家撥款＋學生分潤＋金流手續費＋平台交易費＝營收 − 退款。
- **屬於哪個月**：分潤成立跟付款同一個結算月份；退款跟 `RefundRecord.monthKey`（和營收扣回同一個月）；拒付敗訴與作廢是登記當下的月份。任何一筆都不會加入已鎖定的月份，會往後找第一個未鎖定的月份。規則只寫在 `src/lib/course-share-month.ts` 與 `appendCourseCommissionLedgerEntry`。
- **鎖定**：在同一個 Serializable 交易內重算學生分潤與付款方，和草稿不同就拒絕（`stale_settlement`），再依同一份結果建立 `CoursePayout`。金額建立後不變。
- **退款**：該月從商家扣的學生分潤減少，可以是負數（還給商家）；學生該月的列也可以是負數，從之後的匯款扣，不向學生追討。
- **匯款**：平台財務頁以學生（團隊成員資格）為單位，把所有已鎖定、未付的月份合計，一次匯款、同一個編號、全部標記已付。合計滿 NT$500（`COURSE_PROMOTER_MIN_PAYOUT_CENTS`）才能記錄；已知、但還沒鎖定的退款先扣掉再比一次門檻。分潤成立月份由平台付的銷售有未結案拒付時不能付；商家自付的銷售有拒付不影響平台匯款。送出時的列必須和目前未付的列完全相同，而且逐月和帳目重算一致；相同內容重送視為成功，不同編號回報衝突。
- **作廢**：不付給學生的錢，扣掉已知退款後，記進第一個未鎖定的月份還給商家，並加回同一筆銷售的講師份額（所以之後仍可退款）。該月鎖定時，學生列的 `adjustmentAmountCents` 補回同額，作廢只算一次。退款已經大於未付金額時不能作廢。銷售全部歸學生（講師份額四捨五入為 0）時也不能作廢（`sole_share`），否則之後的退款找不到可沖的錢。
- **學生明細**：`readCourseEarnings`（`src/lib/course-earnings.ts`）以商家與成員查詢，回傳待確認、可匯款、累積中、拒付暫停、由商家付款、已匯款、總累積與分頁明細，不讀買家與訂單資料。
- **「有款項但還沒有月結」與排程候選**：只把平台付的學生分潤沖回算成要還給商家的錢（`PLATFORM_PAID_PROMOTER_SQL`，與月結同一條規則）；商家自付的不算。
- **退版**：有課程銷售時不能退到 A22-06 之前，檢查與修正見 `docs/codex-goal/PRISMA_INVARIANTS.md`「A22-06 退版」。
- **不留錢在平台**：各月扣下的合計＝已匯給學生＋還欠學生的，每個情境的測試都會核對。
- 還沒做：學生的收款帳戶、代收代付與扣繳（等律師與會計師確認）。
- 回歸：`src/lib/course-settlement.db.test.ts`、`src/lib/course-earnings.db.test.ts`、`src/lib/settlement-late-payment.db.test.ts`。

### 學生看自己的課程分潤（A22-07）

- **看得到的人只看自己的**：商家與成員一律取自登入 session，不收任何成員或團隊身分的 id；資料只經 `readCourseEarnings`（`src/lib/course-earnings.ts`），不含買家或訂單資料。
- **首頁卡片**（`/dashboard`；夥伴角色沒有後台，放在 `/affiliate-portal`）：課程功能開啟，且成員在某個團隊中目前有效（商家 owner 不算，建團隊時會自動加入），或曾經分到推廣分潤，才顯示；沒有團隊身分的人不顯示。已離隊但有分潤的人照樣看得到。
- **明細頁**：後台 `/course-earnings`（任何後台角色都能開，沒有資料就顯示「還沒有課程分潤」）；夥伴 `/affiliate-portal/course-earnings/<商家代稱>`（代稱只能選到自己的夥伴身分）。課程功能關閉時兩頁都是 404。

### 平台推薦：自助推薦碼與自我推薦（2026-12-19，第一步）

平台推薦是平台自己的聯盟行銷，和商家的推廣夥伴（`Affiliate`）分開：會使用平台的人都能當推薦人，負責支援自己推薦來的用戶，抽這些用戶的方案費用佣金，只有一層。目前佣金只記帳、不撥款（D-35，等會計師意見）。

- **入口**：後台帳號選單與手機版「所有功能」的「推薦朋友」→ `/referrals`（任何後台角色，不限 owner，不需要功能模組）；沒有後台商家的登入者（只有夥伴身分，或沒有任何成員資格）用 `/affiliate-portal/referrals`，夥伴入口首頁有連結。兩頁內容相同；有後台商家的人開後者會被導回 `/referrals`。所屬商家被凍結時導到凍結頁；需要先設定 MFA 的成員經 `/referrals` 的後台守門導去設定。
- **取得推薦碼**：按「取得我的推薦連結」（Server Action `claimPlatformReferralCodeAction`，只帶 CSRF token）。推薦碼屬於使用者，不屬於商家：一人一組，第一次建立，之後永遠拿同一組；同時兩個請求也只會有一組（DB 唯一索引 `PlatformReferralCode.selfServeOwnerUserId`）。代碼是 10 個隨機小寫英數字，不含姓名、Email。連結是 `/r/<code>`，點擊後 30 天內選方案會記錄推薦人。被停用的自助碼不能自己換新的，頁面只顯示已停用（不再顯示「已準備好」）。
- **比例**：只來自 `src/lib/platform-referral-program.ts`。自助碼建立時寫進的 20% 只是記錄，A21-10 起實際佣金比例看推薦人當月的等級或個別約定（見「推薦人等級、新客折扣與個別約定」）。使用者不能改，伺服器不接受前端送來的 owner、代碼、比例或折扣，也不在別處寫死比例。管理員建立的既有推薦碼（`selfServeOwnerUserId` 為 NULL）保持原本的代碼、比例與狀態。
- **推薦成績**：所有查詢都以登入者的 userId 綁定（`loadPlatformReferralDashboard`），涵蓋這個人名下全部推薦碼（自助與管理員建立）。顯示：透過連結選方案的商家數、已付款的商家數（都以商家去重；已付款只算至少有一筆佣金不是 `void`、帳目淨額大於 0 的商家，全額退款／拒付／作廢沖回的不算）、佣金累計（已記帳尚未撥款／撥款處理中／已撥款／已沖回）與最近 50 筆明細（月份、金額、狀態；有未結案拒付的另外標「拒付處理中」）。合計與筆數在資料庫加總，明細只用 `ORDER BY ... LIMIT 50` 讀最新 50 筆。合計只加總 TWD；其他幣別的佣金不混加，列在明細並在頁面註明「另有 N 筆其他幣別沒有計入」（平台方案目前只收 TWD）。金額取佣金帳目（ledger）淨額；狀態依佣金 `void` 與該月份 `PlatformReferralPayout`（`batched` → 撥款處理中、`paid` → 已撥款，其餘為已記帳）。**已撥款是實際付出去的金額（A22-05）**：等於已付出款的金額合計，付款後才退款的部分同時算在已撥款與已沖回；已付月份之後補上、還沒付的佣金算在「已記帳，尚未撥款」，併進別的月份的批次後算「撥款處理中」（`platformReferralPayoutCorrections`）。明細裡這種佣金在差額付出前顯示「已記帳，尚未撥款」。**已知限制（n-3）**：`PlatformReferralPayout` 是「推薦人＋月份」的彙總，沒有記錄每筆佣金屬於哪次撥款，所以狀態只能依月份判斷；`syncPlatformReferralPayoutsForMonth` 不會把新佣金併進已 `batched`／`paid` 的月份（該列略過並列為差額，見「推薦獎金出款與退款」），正常流程下月份判斷不會錯，但如果有人手動改資料，畫面可能顯示錯誤。要做正式撥款前，先加上佣金與撥款的對應，改成依每筆佣金判斷。不顯示被推薦者的商家名稱、姓名、Email、電話（客戶清單是之後的步驟）。
- **推薦怎麼留到選方案（M-1）**：`/r/<code>` 記一筆點擊（`PlatformReferralClick.expiresAt` = 點擊後 30 天），只把 click id 放進 HttpOnly cookie `celebratedeal_platform_referral`（30 天）。方案頁**每次進來都讀這個 cookie**，不再需要 `?referral=1`（舊網址的 `referral=1` 照樣忽略），所以朋友沒登入被導去登入／註冊、建立商家、之後從選單進方案頁，或 owner 按選方案被要求重做 MFA 再回來，推薦都還在。商家聯盟的「直接進入公開頁」重設（`/api/affiliate-attribution/direct-entry`）只清商家推廣 cookie，不再清平台推薦 cookie。安全邊界不變：網址參數不能指定推薦碼；cookie 只有 `/r/<code>` 能設定（點另一個推薦連結會換成新的點擊，最後點的算）；30 天以資料庫的 `expiresAt` 為準，不會因為重新讀取而延長；結帳時表單的 click id 必須等於 cookie，再由伺服器重新判斷一次（`evaluatePlatformReferralClick`，方案頁與結帳共用同一套規則）。端到端回歸：`src/app/(app)/billing/plans/referral-flow.db.test.ts`。
- **自我推薦不算（m-1）**：選方案建立歸因時（`capturePlatformReferralAttribution`，買方 userId 與 vendorId 來自 session），推薦碼擁有者就是選方案的人，或在買方商家擔任能管帳務的財務角色（`VENDOR_FINANCE_ROLES`：owner、admin、accountant，任何成員狀態），就不建立 `PlatformReferralAttribution`，方案照常購買，付款後也不會產生平台推薦佣金。推薦人只是對方商家的其他角色（例如 support、編輯）照常歸因。方案頁看到這種連結時顯示「這是你自己（或你的商家負責帳務的成員）的推薦連結…不會記錄推薦人」，不帶 click id 進結帳（只是顯示，伺服器仍會再判斷一次）。另外開一個沒有任何成員資格的帳號，系統無法自動判斷，所以**撥款前必須人工核對推薦人和買方商家的身分與收款帳戶**（推薦人的收款帳戶、身分證字號或統編，不能和買方商家的擁有者、財務成員或發票資料相同；相同或可疑的配對先暫停撥款並作廢該筆佣金）。
- **只推薦第一次購買（m-2）**：只有「從來沒付費買過平台方案、也還沒有成為訂閱的推薦歸因」的商家才會建立新歸因。已付費過的商家（`PaymentTransaction` 狀態 paid／partially_refunded／refunded，且是平台方案付款）透過連結換方案，不會產生新歸因與新佣金，方案頁顯示「推薦只算第一次購買」。尚未付款的選擇（`pending_payment`、被後來的選擇取代的 `payment_superseded`、`payment_failed`）不算既有歸因：商家付款前改選別的方案時，舊選擇的歸因會被釋放，推薦跟著新的選擇（同一個點擊可以再用，不會撞唯一索引）。免費方案不建立歸因，不會用掉商家唯一一次的推薦。
  - **舊的免費方案歸因（複查 R-4，2026-12-24 修正）**：#892 之前選免費方案也會建立歸因，掛在 `active`／`ended` 的訂閱上，以前會讓從未付費的商家被永久判成「推薦只算第一次購買」。現在掛在**免費方案訂閱**（`BillingPlan.monthlyPriceCents` ≤ 0）上的歸因和未付款的選擇同樣處理（`NOT_PURCHASED_SUBSCRIPTION_WHERE`，`src/lib/platform-referral.ts`）：不擋新歸因；商家第一次選付費方案時釋放，一家商家仍只有一位推薦人。這個瀏覽器有推薦 cookie 就用 cookie 的點擊（R-3，付款前最後點的算）；沒有 cookie 就把舊歸因自己的點擊搬過去（同 R-1 (a)），點擊過了 30 天就不搬。每次都重新跑 `evaluatePlatformReferralClick`，**商家只要付過平台方案就一律不能換推薦人**，方案後來改成免費也一樣（看付款紀錄，不看方案現價）。不改寫既有資料，只在商家選付費方案時處理。回歸：`referral-flow.db.test.ts` 的「review R-4」。
  - **不可直接把既有的免費方案改成付費，要新增一個方案**（A19-06 審查 MINOR-1）：「免費」看的是 `BillingPlan.monthlyPriceCents` 的現值。把免費方案的價格從 0 改成大於 0，掛在它上面的舊歸因就會被當成已購買，從未付費的商家再點推薦連結只會看到「推薦只算第一次購買」，推薦人拿不到佣金（只會少記，不會多發）。後台沒有改價功能，只有 seed、腳本或直接改資料會發生。回歸測試固定了這個目前行為。
- **方案頁不顯示推薦人（m-3）**：被推薦的商家只看到一句「你是透過朋友的推薦連結來的。」，有折扣時加上「第一次購買的第一期有折扣。」；不顯示推薦人姓名、推薦碼、歸因狀態或佣金規則。沒有推薦時完全不提。
- **停用（m-5）**：推薦碼擁有者帳號不是 `active`（被 hold 或停用）時，不記錄新點擊、不建立新歸因，付款時也不產生新佣金（`accruePlatformReferralCommission` 讀歸因的 owner 狀態；付款本身照常）。平台管理員在 `/admin/billing/platform-referral-payouts` 的「自助推薦碼」區塊可以看最新 200 組自助碼（碼、擁有者 Email、建立時間、狀態、歸因數）並停用／重新啟用（`setPlatformReferralCodeActiveAction`：平台管理員＋15 分鐘內 MFA step-up、CSRF、只改 `selfServeOwnerUserId` 不為 NULL 的碼、寫 audit log `deactivate_platform_referral_code`／`activate_platform_referral_code`）。停用推薦碼擋新點擊、新歸因與之後的續費佣金；已建立歸因、之後才第一次付款的訂閱仍會記第一次付款佣金，需要在撥款前人工作廢（或用下面「只停一家被推薦商家」先擋下）。已記帳的佣金都不會被自動改動。停用推薦碼影響這個推薦人的**所有**商家；只要停其中一家，用「只停一家被推薦商家」。
- **換方案或沿用結帳時推薦不會掉（複查 R-1，2026-12-20 修正）**：都在選方案的同一個 Serializable 交易內處理（`src/lib/platform-plan-checkout.ts`）。
  - (a) 朋友點連結選了方案但沒付款，之後在沒有推薦 cookie 的裝置（或表單沒帶 click id）重新選方案：伺服器找這個商家最新一筆「掛在未付款選擇（`pending_payment`／`payment_superseded`／`payment_failed`）上」的歸因（`unpaidPlatformReferralClickId`），用它的 click 重新跑一次 `evaluatePlatformReferralClick`（30 天內、推薦碼啟用、擁有者帳號 active、不是自我推薦、商家從沒付費過平台方案），通過才把歸因搬到新的訂閱（`capturePlatformReferralAttribution` 先釋放舊的未付款歸因，再在新訂閱建立，同一個 click 不會撞唯一索引）；click 過期或推薦碼停用就不搬，新訂閱沒有推薦人。有 cookie 時先用 cookie 的 click（最後點的算）；那個 click 送出時已經不能用（例如方案頁打開後被別家商家用掉）才退回搬舊歸因，和方案頁不提供無效 click 的行為一致。
  - (b) 朋友在點連結**之前**已自己選過方案 P（沒付款），點連結後回方案頁看到「已記錄」，再選 P 走沿用既有結帳（`existingPlanCheckout` 的 reuse）：沿用的訂閱還沒有歸因時，用同一套規則補上（`captureReusedPlanReferral`）；已經有歸因就不改。自我推薦照樣擋下。A21-10 起，補上推薦後金額會變（有折扣）的舊結帳不沿用，改開新結帳；金額不變（例如管理員碼）才沿用。
  - 回歸：`src/app/(app)/billing/plans/referral-flow.db.test.ts`（「review R-1」區塊，含搬過去之後付款會產生第一次付款佣金）、`src/app/(app)/billing/plans/actions.test.ts`。
- **結帳失敗後推薦不會掉（A19-06 審查 MINOR-2，A20-03 修正）**：金流建立結帳失敗（`failPlatformPlanCheckout`）或回報付款失敗（付款通知 `failed`）時，訂閱變成 `payment_failed`，歸因**留在這筆訂閱上、不刪除**（以前會刪，舊的歸因又已在選方案時釋放，推薦就整個消失）。商家之後不論失敗幾次、從哪個裝置重選，都照 R-1 (a) 搬到新的訂閱，付款成功時推薦人拿到第一次付款佣金。
  - 規則不變：30 天仍從點擊算起、不延長，失敗後超過 30 天才重選就沒有推薦；失敗後又點了別人的有效連結，以新的為準；付過款的商家不能換推薦人。
  - **同一個點擊只屬於一家商家**（唯一索引）。同一瀏覽器的點擊在 A 商家結帳失敗後，B 商家可以拿來選方案（A 的結帳有推薦折扣、而且還可能開通時不行，見「推薦人等級、新客折扣與個別約定」）；此時 A 的歸因會在同一個交易內刪除（`capturePlatformReferralAttribution`，只刪這個點擊、那家商家、狀態是 `payment_failed` 或 `payment_superseded` 的歸因），並寫一筆**平台層級**稽核 `release_platform_referral_attribution`（`vendorId` 為 NULL；內容有點擊、原商家、新商家、推薦人與原因），推薦爭議時在 `/admin/audit-logs` 的「平台」範圍查。A、B 兩家自己的稽核都看不到對方。A 之後付款就沒有推薦佣金，除非再點一次推薦連結，或 B 也失敗後 A 用同一個 cookie 拿回來。A 的結帳還在等付款、或 A 已付款時，B 不能用（`used`）。
  - 留著的歸因本身**不產生佣金**：`accruePlatformReferralCommission` 直接擋下 `payment_failed` 的訂閱。失敗後才到的付款成功通知（A21-02 F-3；以前被拒絕）：沒有改選過不同方案時照常開通、推薦人拿到第一次付款佣金；改選過不同方案時不開通、不產生佣金，改建待處理事項。
  - 留著的歸因**不算數**：`/referrals` 的「透過連結選方案的商家」、管理員的被推薦商家清單與總數、自助推薦碼的歸因數都排除 `payment_failed` 與 `payment_superseded`（A21-11：例如付款失敗後改選免費方案，歸因還留在舊選擇上，但不算推薦，點擊也可以給別家商家用），重選方案後才重新計入。停止中或停止過的商家本來就會列出，此時仍顯示推薦碼與推薦人，選方案時間顯示「—」。停止／恢復照常可用，失敗期間也能停止。
  - 並發：選方案與付款通知都是 Serializable，衝突時自動重試；失敗處理只改仍是 `pending`／`pending_payment` 的列，所以付款先入帳時，後到的失敗不會動到歸因（續費佣金每個月都要讀它）。
  - **付了被取代的舊結帳（A21-02 F-1）**：不啟用方案、不產生佣金，也**不算「已付過款」**（交易帶 `platformPaymentWorkItem` marker，`platformReferralVendorHasPaidPlan` 排除），所以商家之後真正買方案時推薦照常成立。A21-02 上線前的舊紀錄沒有 marker，仍算已付過款，需要人工處理。
  - 回歸：`src/app/(app)/billing/plans/referral-after-failed-checkout.db.test.ts`。
- **開著舊方案頁時又點了別人的推薦連結**（A20-03 審查 MINOR-1）：以最後點的連結為準。推薦人由伺服器依這個瀏覽器的 cookie 決定；表單帶的點擊只用來判斷使用者看過的是誰（`referrerChangedSincePage`）。和目前有效的點擊不是同一位推薦人（包括舊頁面沒有推薦，或顯示的是別的裝置帶過來的推薦）時，不建立結帳，先回方案頁確認（`?error=confirm_price`）。重新點同一位朋友的連結、金額也沒變時不多問；新的連結無效（自己的、過期的、已付過款的商家）時也不多問。例外：已有還可以付款、金額相同的結帳時，確認後沿用那一筆與它原本的推薦（R-1 (b)）。
- **已知限制（複查 R-3）**：30 天內「最後點的連結算」：朋友付款前點了另一位推薦人的連結，推薦就換人。推薦人之間的爭議以資料庫點擊紀錄為準，由平台人工處理。
- **推薦頁的說法（m-6、n-1）**：不承諾撥款：「目前佣金只記帳。是否撥款與撥款方式，平台確認後會另行公告，正式撥款前會請你同意推薦條款。」並白話說明「朋友每個月付月費，系統每個月都會替你記一筆佣金」，佣金明細每筆標「第一次付款」「這個月的月費」或「換方案付款」；續費那一列的月份是付的那個月的月費（`serviceMonthKey`，例如 1 月的月費 2 月才付，顯示 1 月），撥款狀態仍依入帳月份（`monthKey`）對應。正式撥款前要先上線推薦條款與同意紀錄。
- **已知、接受的時間差（n-7）**：自我推薦在選方案（建立歸因）時判斷；第一次付款的佣金不再重判。如果選方案之後、第一次付款通知之前，推薦人才被加成買方商家的財務角色，第一次付款的佣金仍會成立；時間窗很短，由撥款前的人工核對處理。續費佣金每個月付款時都會重新判斷（見下一節）。
- **平台管理員**：可以取得推薦碼（n-6，產品決定不擋）。
- **還沒做**：推薦人看得到的被推薦客戶清單、撥款、推薦條款同意紀錄。推薦人等級與新客折扣見下面的 A21-10。

### 平台推薦：續費佣金（2026-12-20，第二步）

owner 決定：每個使用者都能當推薦人；佣金來自被推薦商家的**月費**；只有一層；**沒有月數上限**，被推薦商家持續付月費，推薦人就持續有佣金。和商家聯盟（`Affiliate`）是兩套東西，互不影響。實作：`accruePlatformReferralRenewalCommission`（`src/lib/platform-referral-commission.ts`），由付款通知呼叫。

- **誰是「被推薦商家」**：該商家有一筆第一次付款的平台推薦佣金（`PlatformReferralCommission.kind = first_payment`），不是 `void`，而且帳目淨額大於 0。第一次付款全額退款或拒付敗訴（變成 `void`），或帳目淨額被沖到 0（多次部分退款加起來等於全額、但金流沒送全額退款事件；或管理員作廢了含這筆的撥款）之後，如果這個商家沒有其他仍有效的方案付款佣金（`plan_change`），就不再產生續費佣金；之前已產生的續費佣金不動。退款後還有另一筆有效方案付款的情況，見「推薦人等級、新客折扣與個別約定」的「退掉一筆、還有另一筆」。
  - 注意：作廢撥款（`voidPlatformReferralPayout`）是以「推薦人＋月份」為單位，會把那個推薦人那個月**所有**佣金沖到 0。如果那個月有好幾家商家的第一次付款，作廢撥款會讓這幾家之後都不再有續費佣金（除非之後月份另有仍有效的方案付款佣金），不只可疑的那一家。作廢只含續費的月份則不影響之後的續費。要只停一家商家，請用「只停一家被推薦商家」（下一節），不要用作廢撥款。
- **什麼時候產生**：被推薦商家的每月帳單（`Invoice`）付款成功時。只認伺服器建立的帳單付款交易（metadata `billingPurpose = invoice_payment` 與 `invoiceId`，`startInvoicePaymentCheckout` 寫入），帳單以「交易的商家 + invoiceId」重新讀取；付款通知的內容不能指定帳單或商家。和第一次付款佣金在同一個 Serializable 付款交易、同一套冪等規則下建立（同一筆交易重送只回傳原本那筆）。
- **怎麼算**：計算基礎只用該帳單的 `monthlyFeeCents`（不含超量費、服務費、交易手續費、推廣管理費、稅）；月費是 0 就不建。比例由 `resolvePlatformReferralRateBps`（`src/lib/platform-referral-program.ts`）決定：自助碼用推薦人**付款那個月**的比例（A21-10），管理員碼用第一次付款佣金的 `commissionRateBpsSnapshot`。每筆佣金照樣存比例 snapshot，之後不再改。推薦人、推薦碼 snapshot 與 `subscriptionId` 沿用第一次付款那筆。
- **欄位**：`kind`（`first_payment`／`renewal`）、`invoiceId`（只有續費有，CHECK 保證）、`grossAmountCents` = 計算基礎（續費是月費）、`paidAmountCents` = 這筆付款實收（續費是帳單總額）、`serviceMonthKey` = 這筆佣金付的是哪個月、`monthKey` = 佣金記帳的月份（付款通知的月份，撥款彙總用這個）。
- **服務月份（`serviceMonthKey`）**：第一次付款佔用它付款的月份；續費用 `Invoice.monthKey`。`Invoice.monthKey` 是月結的**用量月份**：`generateSettlementForVendor(vendorId, monthKey)` 依那個月的用量與方案產生帳單，月費是那個月的方案價，到期日是下個月的帳單日（`invoiceDueAt`）。所以 12 月 10 日第一次付款（佔用 2026-12），2027-01 的帳單（2 月初付款）才是第一筆續費。
- **不發續費佣金的情況**（都回傳 null，付款本身照常完成）：
  - 商家沒有第一次付款佣金（從沒被推薦），或它的方案付款佣金（第一次付款與之後的換方案）全都已 `void` 或帳目淨額 ≤ 0。
  - 帳單月費為 0、帳單不是 `paid`、或這筆付款金額和帳單總額不符。
  - 帳單月份早於第一次付款的月份，或那個月已有有效佣金：第一次付款已經付了自己那個月（A21-01 起這個月的帳單月費本來就是 0；這條擋 A21-01 之前開出、重複收月費的舊帳單，不會發兩次佣金），推薦之前月份的帳單也不算。
  - 同一商家同一個服務月份已經有有效的平台推薦佣金（全額沖回的不算；例如同月有兩張帳單，或那個月已有換方案佣金）。
  - 同一張帳單已經有續費佣金（重送付款通知、同一張帳單兩筆付款交易，包括同時到達）。
  - 推薦碼已被停用：停用之後不再產生新的續費佣金，已產生的不動。
  - 推薦人帳號不是 `active`（hold、停用、刪除）。
  - 推薦人目前在該商家擔任 owner／admin／accountant（`VENDOR_FINANCE_ROLES`，任何成員狀態）：和選方案時擋自我推薦是同一個判斷（`referralOwnerBuyerVendorRoleSelect`），每個月付款時重新判斷；support 等其他角色照常。
- **資料庫最後防線**（migration `20261220100000_platform_referral_renewal_commission`）：`(vendorId, serviceMonthKey)` 唯一（同一商家同一月份最多一筆；A21-10 起只算狀態不是 `void` 的佣金）、`invoiceId` 唯一（每張帳單最多一筆）、第一次付款每個訂閱與每個商家各最多一筆（`kind = first_payment` 的 partial unique index）。程式先查再建；同時到達的兩個付款通知由 Serializable 衝突或唯一索引擋下，付款通知既有的重試（P2034／P2002，最多 3 次）重跑後讀到已建立的那筆。
- **退款與拒付**：沿用 `applyPlatformReferralRefund`／`applyPlatformReferralDispute`（以 `paymentTransactionId` 找佣金，所以只會動到那一個月）。部分退款沖回 = 佣金 ×（退款金額 ÷ `paidAmountCents`），以實收為分母，不用月費（例如帳單 NT$1,500 含月費 NT$1,000，退 NT$750 沖回一半佣金）；最多沖到帳目淨額為 0。全額退款或拒付敗訴只把那個月的續費佣金設成 `void`，第一次付款與其他月份不受影響，之後的月份照常產生。同一張帳單被付了兩次（例如商家開兩個分頁各付一次）時，續費佣金只掛在先處理完的那筆交易上；退重複付款時要退**沒有掛佣金的那筆交易**，否則該月佣金會被作廢，推薦人少一個月（可在 `PlatformReferralCommission.paymentTransactionId` 查是哪一筆）。第一次付款的 `paidAmountCents` 等於計算基礎，算法和以前一樣。
- **撥款彙總與推薦頁**：`PlatformReferralPayout` 照舊依「推薦人＋`monthKey`」加總 ledger，續費自然併入付款當月；`/referrals` 的「透過連結選方案的商家」「已付款的商家」都以不同商家計數，續費只會增加佣金筆數與金額，不會增加商家數。每月都有續費之後，退款落在已 `batched`／`paid` 月份的情況會比以前常見；處理方式見「推薦獎金出款與退款」。佣金與撥款的逐筆對應、把退款沖回記在退款當月（審查 NIT-4）仍未做。
- **只停一家商家**：見下一節；停止中的商家不產生續費佣金。
- **回歸測試**：`src/lib/platform-referral-renewal.db.test.ts`（兩個月各一筆、月費 0、M-1 與同月重複帳單、重送與同帳單兩筆付款、同時兩筆付款、部分退款比例、全額退款只作廢該月、拒付敗訴、第一次付款全額退款後停止、第一次付款被多次部分退款退完或所在月份的撥款被作廢後停止、推薦碼停用、推薦人變成商家 owner／admin／accountant、推薦人帳號停用、跨租戶、沒被推薦的商家、DB 唯一限制、撥款彙總與推薦頁計數）、`src/lib/platform-referral-commission.test.ts`。

### 平台推薦：推薦人等級、新客折扣與個別約定（2026-12-25，A21-10）

比例、門檻、天數與上限都在 `src/lib/platform-referral-program.ts`，要調整只改這一個檔案（個別約定的上限另有資料庫 CHECK，調高要加 migration）。

| 等級 | 付費商家 | 朋友第一期 | 推薦人佣金 |
|---|---|---|---|
| 新手 `novice` | 0～9 | 95 折（5%） | 20% |
| 進階 `advanced` | 10～29 | 92 折（8%） | 22% |
| 高手 `expert` | 30～99 | 9 折（10%） | 25% |
| 大師 `master` | 100 以上 | 9 折（10%） | 30% |

- **只適用自助推薦碼**。管理員建立的舊碼沒有等級、沒有折扣，維持自己的比例。
- **付費商家怎麼算**（`countPayingReferredVendors`，`src/lib/platform-referral-tier.ts`）：這位推薦人的商家，而且第一次付款已超過 7 天、那筆佣金沒有作廢也沒有沖到 0（第一次付款退掉後，改看仍有效的換方案付款那一筆）、目前有 `active` 的付費方案、沒有到期日已過 30 天以上的未付帳單、沒有被平台停止推薦佣金、推薦人不是它的 owner／admin／accountant。7 天與 30 天都從**那個月的第一刻**往回算。
- **每月重算一次**：每位推薦人每月一筆 `PlatformReferralMonthlyTier`（`ownerUserId + monthKey` 唯一），月份用 `utcMonthKey`（UTC，台灣時間每月 1 日早上 8 點換月）。存了就不改，整個月都用那一筆；下個月可能升也可能降。
  - 每日排程 `/api/jobs/platform-referral-tiers`（`ensurePlatformReferralMonths`，每輪最多 200 位）替有商家付過款或有生效約定的推薦人存當月的一筆。
  - 結帳或付款需要當月等級而還沒有紀錄時，在自己的 Serializable 交易內用同一套規則算好並存起來。同時發生時只會有一筆：後到的交易被擋下重跑後讀到已存的那筆。
  - 頁面只讀，不寫入。
  - 小差異：商家「目前有沒有付費方案、有沒有欠費、有沒有被停止」看的是計算當下的狀態，所以晚幾天補算可能和 1 日計算的人數不同；存下後就固定。
- **新客折扣**：只打第一期，條件和建立推薦歸因完全相同（第一次購買、點擊 30 天內、不是自我推薦、推薦碼啟用、推薦人帳號正常）。`planPricing`（`src/lib/platform-plan-checkout.ts`）在選方案的同一個 Serializable 交易內決定。
  - 折扣後金額 `referralDiscountedPriceCents` **無條件進位到整數新台幣**，例如 NT$2,980 打 95 折是 NT$2,831，NT$990 是 NT$941。
  - 比例與原價存進歸因（`discountBpsSnapshot`、`listPriceCentsSnapshot`）和付款 metadata（`referralDiscountBps`、`referralListPriceCents`）；前端送來的金額或比例一律不採用。PayUni 回傳金額照舊和伺服器存的交易金額核對，不符就拒絕。
  - 付款前換方案、換裝置、結帳失敗後重試，都依當時有效的歸因重算；金額不同的待付款結帳不沿用，依 A21-02 的規則關閉後另開。
  - **金額和畫面不同就再確認一次**（`src/lib/plan-first-payment.ts`）：方案表單帶上畫面顯示的第一期金額 `shownFirstPaymentCents`，伺服器只拿來比對，不採用。和交易內算出的金額不同時（開著頁面時點了別人的連結、點擊到期、跨月等級改變、個別約定結束、方案改價），不建立結帳、不動舊的待付款，回方案頁顯示新金額（`?error=price_changed`；頁面缺這個欄位，或開著時換了推薦連結，則是 `?error=confirm_price`，只請使用者確認金額，不說金額有變動）。沒有這個欄位的舊頁面只接受原價；有折扣時同樣要求再確認。
  - **還可能開通的折扣結帳會占住點擊**（`otherVendorHoldsClick`）：待付款、已付款，或付款失敗但之後沒有改選別的方案。這時歸因留在 A 商家，舊結帳之後付款成功照常有第一次付款佣金與續費佣金；A 只是重選同一個方案、結果是舊的那筆先付款成功時，歸因會搬回那一筆（`replaceLaterAttempts`，A21-11）：推薦人、推薦碼與點擊跟著歸因走，折扣與原價改記實際付款那一筆的（`referralPriceSnapshot`）。A 之後選了不同的方案（封測方案不算）、回到目前方案而放棄，或同方案已由另一筆付款開通時，舊結帳不會再開通，點擊就讓出來。「舊結帳還能不能開通」只寫在一個地方：`latePaymentCanActivate`（`src/lib/platform-late-plan-payment.ts`），付款通知的開通規則（`applyPaidPlan`）也用它。別家商家看到「這個推薦連結已經用在另一筆購買」，重新點一次連結就有自己的折扣。沒有折扣的點擊（管理員碼）維持原本可以接手的規則。同一人開多家店、各自重新點連結，每家第一次購買仍有折扣。
  - 付過款之後（包括已全額退款）沒有折扣；月費帳單與換方案都是原價。staging 真實付款測試方案的固定價格不打折。
  - 平台停止推薦佣金的商家，第一次購買仍有折扣：停止只擋佣金，不改變給商家看到的價格。
- **佣金**：以**實際付的金額**計算；比例用付款那個月（付款通知時間）的比例。已存在的佣金紀錄一律不改，重送付款通知也沿用原本的比例。
- **換方案佣金**（`kind = plan_change`，`accruePlatformReferralPlanChangeCommission`）：被推薦商家之後再買方案（通常是升級），那次結帳收的就是當月月費，當月帳單不再收月費，所以由這筆結帳產生佣金。規則和續費佣金相同（第一次付款佣金仍有效、推薦碼啟用、推薦人帳號正常、沒有自我推薦、沒有停止），以原價、付款當月的比例計算；同一商家同一個月最多一筆有效佣金，和帳單月費、第一次付款共用；全額退款、拒付敗訴或已沖到 0 的那筆不佔住當月，同月再買方案會有新的佣金。付了但沒有啟用方案的結帳（被新的選擇取代）不產生佣金。退款、拒付沿用同一套沖回。同一個月第二次換方案（前一筆沒有全額退款）、或第一次付款當月就換方案，不再多發。
- **退掉一筆、還有另一筆**（`accrueRemainingPlanPayment`，`src/lib/platform-referral-commission.ts`）：owner 的規則是商家持續付費，推薦人就持續有佣金。某一筆佣金被全額沖回時（全額退款、拒付敗訴，或部分退款把佣金沖到 0），如果這家商家在**同一個月**還有另一筆已開通、沒有全額退款、還沒有佣金的方案付款，就在同一個 Serializable 交易內替那一筆補上 `plan_change` 佣金。最常見的是第一次購買的同月就升級，之後退掉第一筆。
  - 金額：那一筆的實付金額 × 付款當月的比例（管理員碼用自己的比例），之前已部分退款的比例一併扣掉；之後再退款照常沖回。同月有好幾筆時，用最新的一筆，也就是商家現在的方案。
  - 之後的月費佣金與推薦人的等級人數照常計算，人數的 7 天從那一筆的付款時間算起。
  - 沒有開通方案的付款（進待處理）不算。商家被停止推薦佣金、推薦人是商家的財務角色、推薦碼停用、推薦人帳號停用時都不補；停止後又恢復的，恢復前就建立的結帳也不補。
  - 退款重送、付款通知重送、同時發生時，同一個月仍最多一筆有效佣金，同一筆付款最多一筆佣金。
  - **沒有其他有效付款時推薦就結束**：第二筆先退、第一筆再退，或只有一筆就退掉，都不補、不計入人數。之後商家再買方案：沒有第一期折扣，不會建立新的推薦，也不會接回原本的推薦，所以沒有佣金。
  - 只有**讓佣金從有變成 0 的那次事件**會補記：全額退款、把佣金沖光的部分退款、拒付敗訴。拒付開始或撤銷、重送的通知都不會。
  - 作廢出款（`voidPlatformReferralPayout`）是財務對整個月的決定：不會觸發補記，之後的退款、拒付或付款通知也不會讓那個月再有佣金（`serviceMonthTaken` 看到沖銷帳 `reversal` 就視為已佔用）。
- **個別約定**（`PlatformReferralNegotiatedTerms`，`src/lib/platform-referral-terms.ts`）：平台財務管理員在 `/admin/billing/platform-referrers` 替單一推薦人設定折扣（0～15%）與佣金（1～35%），都是整數百分比，要填原因。上限伺服器與資料庫都擋。佣金最低 1%：0% 時第一次付款不會有佣金紀錄，這家商家之後就永遠沒有續費佣金。
  - 折扣立即對新的結帳生效；佣金從下個月 1 日起。結束約定時相同：折扣立即回到等級，佣金下個月回到等級。
  - 一位推薦人同時只有一份生效中的約定（`activeOwnerUserId` 唯一）；修改會結束舊的、另建新的，不覆寫。表單帶畫面上看到的那一份（`expectedTermsId`），內容已被別人改過就拒絕。
  - 動作 `setPlatformReferralTermsAction`、`endPlatformReferralTermsAction`：CSRF、`requireFinanceAdminStepUp`、Serializable，同交易寫稽核 `set_platform_referral_terms`／`end_platform_referral_terms`（`vendorId` 為 NULL 的平台紀錄）。
- **畫面**：方案頁付款前顯示「第一期 95 折：NT$2,831（原價 NT$2,980），之後每月 NT$2,980」，沒有折扣完全不提；點的是自己（或同商家帳務成員）的連結時，方案頁顯示原價，不出現任何推薦說明（A22-01）；`/referrals` 顯示這個月的等級、付費商家數、朋友的折扣、自己的佣金比例、再幾家可以升級；`/admin/billing/platform-referrers`（`src/lib/admin-platform-referrers.ts`，`requireFinanceAdmin`）列出所有有推薦碼的人，每頁 50 位、可搜尋姓名、Email 或推薦碼，個別約定的排最前面。
- 回歸：`src/lib/platform-referral-program.test.ts`、`src/lib/platform-referral-tier.db.test.ts`、`src/app/(app)/billing/plans/referral-discount.db.test.ts`、`src/app/actions/platform-referral-terms-actions.db.test.ts`。

### 平台推薦：推薦獎金出款與退款（A21-03）

實作：`src/lib/platform-referral-payout.ts`。只記錄財務已在外部完成的轉帳，不會真的匯款。所有寫入都在呼叫端的 Serializable 交易內。

- **月份要結束才能進批次**：以 UTC 月份判斷（`settlementMonthEnded`，和月結鎖定同一個函式），否則 `month_not_ended`。
- **標記已出款會重新加總**：`markPlatformReferralPayoutPaid` 在同一交易內重加佣金帳目，和批次金額不同就拒絕（`ledger_changed`，「進批次後有退款或拒付…請先重算這筆」）。退款與拒付沖回時會讀推薦人的所有出款列（`readPayoutHoldingCommission`；包含可能帶著這個月差額的之後月份，A22-05），所以同時發生時資料庫一定讓其中一筆重來，不會照舊金額付出去。
- **重算這筆**：`recalculatePlatformReferralPayout` 只接受 `batched`；金額改成目前帳目淨額、離開批次回到 `pending`，原批次總額與筆數同步扣掉，下一次建批次再收進去。淨額為 0 時改成 `void` 並寫固定原因，不留在批次；之後那個月又有新佣金時會重新變成 `pending`。金額沒變就拒絕（`ledger_unchanged`）。
- **同步整個月**：只略過金額對不上的那幾列，其他推薦人照常進批次。
- **畫面與動作**：`/admin/billing/platform-referral-payouts` 有差額時，最上方列出「金額和佣金帳目不同的出款」；只有 `batched` 有「重算這筆」（`recalculatePlatformReferralPayoutAction`：財務 step-up、CSRF、表單只帶出款 id、稽核 `recalculate_platform_referral_payout`）。有差額的 `batched` 列在下方表格不顯示「記錄已付款／作廢」，要先重算。三個出款動作遇到交易衝突會整段重試，最多 3 次。建立批次的稽核紀錄會記下被略過的出款 id。
- **差額清單**：`listPlatformReferralPayoutDifferences` 列出不是 `pending` 且和帳目不同的列。已出款之後才退款的也在這裡，差額是負數代表多付；**不會自動追回**，由財務人工處理。
- **已付月份之後又補上佣金：差額併到下一個月付（A22-05，owner 2026-12-29）**：已付的出款列不改寫。建立某個月的批次時，`syncPlatformReferralPayoutsForMonth` 把這位推薦人更早的 `paid` 月份多出來、還沒被帶走的淨額，寫進該月出款的 `adjustmentAmountCents`（`finalAmountCents` ＝ 當月佣金＋補前期差額）；該月沒有佣金也會產生一筆。那個月已進批次或已付就輪到再下一個月；只往之後的月份帶，不會帶回更早的月份。畫面在金額下方顯示「含補前期差額」。
  - **同一筆只付一次**：不另存差額來自哪個月，每次以推薦人為單位計算（`payoutPositionsSql`）：「已付月份多出來的總和」減「所有未作廢出款（含 `pending`、`batched`）的 `adjustmentAmountCents` 總和」，先抵最早的月份。兩個批次同時執行時各自讀到對方要寫的列，PostgreSQL 會中止其中一個再重跑。寫入一定要在 Serializable 交易內。
  - **帶走之後該佣金又被退款**：出款還在批次裡就拒絕標記已付款（`ledger_changed`），重算後只留下仍有效的差額；已經付出去則列在差額清單（那筆出款的負數差額），人工處理。這時之後新補上的佣金會先和這筆多付的差額相抵，抵完才再往後帶。
  - **付多的月份不會從之後的出款扣**：維持上一條「不自動追回」的規則，也不和其他月份的正數差額互抵。
  - **作廢出款只取消當月佣金**：帶進來的前期差額不沖回，會再併入之後的月份；要取消那部分，處理原本那筆佣金的退款或拒付。已作廢的月份之後又有新佣金仍只列在差額清單，不會自動併入。
- 回歸：`src/lib/platform-referral-payout.db.test.ts`（部分／全額退款後拒絕出款、兩個方向的併發、重算、略過、差額、月份未結束、差額併月與併發）、`src/lib/platform-referral-payout.test.ts`。

### 平台推薦：只停一家被推薦商家（2026-12-23，獨立複查 A8）

用途：某一家被推薦商家被查出是推薦人自己的分身、或推薦有爭議時，只停那一家的平台推薦佣金，推薦人的其他商家照常。實作：`src/lib/platform-referral-vendor-stop.ts`，資料表 `PlatformReferralVendorStop`（migration `20261223100000_platform_referral_vendor_stop`，一家商家一列）。

- **在哪裡操作**：`/admin/billing/platform-referral-payouts` 的「被推薦商家」區塊（`src/lib/admin-referred-vendors.ts`）。只有平台財務管理員能看（`requireFinanceAdmin`，通過後才讀資料）。一家商家一列，列出**所有**有平台推薦歸因（結帳失敗後留著的不算）、平台推薦佣金或停止列的商家，沒有總筆數上限：伺服器端分頁，每頁 50 家，停止中的排最前面（最近停止的先），其餘依選方案時間由新到舊；頁碼超過最後一頁時顯示最後一頁，頁碼上限 500。
  - **搜尋**（網址參數 `q`，最長 100 字，GET 表單）：不分大小寫比對商家名稱、網址代稱，或這家商家任何一筆歸因／佣金的推薦人姓名、Email、推薦碼；`%`、`_`、`\` 當一般文字。搜尋和分頁都在資料庫做，不受目前頁面限制。
  - **欄位**：商家名稱與網址代稱、推薦碼、推薦人 Email、選方案時間（取最新一筆歸因；只剩佣金的商家，推薦碼與推薦人取最新一筆佣金，選方案時間顯示「—」）、推薦佣金狀態（照常／已停止＋停止時間與原因；恢復過的顯示恢復時間）。每列有「停止推薦佣金」（原因必填，最多 500 字，送出前跳出破壞性確認）或「恢復」（送出前確認）；送出後回到同一個搜尋與頁碼（只帶回搜尋字與頁碼，路徑由伺服器固定），中途被要求重做 MFA 也一樣；成功時在清單標題下顯示固定訊息（`?status=vendor_stopped`／`vendor_resumed`，停止的商家會移到第一頁最前面）。
  - 這頁的查詢一律依序執行、不同時發出（staging 的 Transaction Pooler 只有一條連線，同時查詢會 P2024，複查 A8 MINOR-2，做法同 `/admin/billing/dashboard`）；清單固定兩個查詢（筆數、當頁資料），不逐列查詢。
  - 回歸：`src/lib/admin-referred-vendors.db.test.ts`（230 家分頁每家剛好一次、最早的停止／恢復商家可搜尋到、推薦人搜尋、特殊字元、一家多筆歸因／佣金取最新一筆、同一時間選方案的跨頁順序）、`page.source-attribution.test.tsx`（非平台管理員不讀資料、搜尋與頁碼帶進連結和表單）。
- **權限與檢查**（`setPlatformReferralVendorStopAction`）：CSRF（`assertServerActionSecurity`）、平台財務管理員＋15 分鐘內 MFA step-up（`requireFinanceAdminStepUp`）、`vendorId` 最長 64 字、`mode` 只接受 `stop`／`resume`、停止原因去頭尾空白後 1–500 字。`vendorId` 必須是「有平台推薦歸因或平台推薦佣金」的商家（**恢復**時已有停止列就可以，不要求歸因或佣金還在：停止後結帳失敗、點擊又被別家商家用掉而沒有歸因的商家仍能恢復，A19-06 審查 MINOR-2），否則不寫任何東西並顯示「找不到這家有平台推薦紀錄的商家」（不會建立孤兒列）。操作者與時間都由伺服器決定，表單送來的其他欄位一律忽略。Serializable 交易；同一家重複停止或重複恢復不做任何變更、也不寫 audit（冪等）；已經停止中的商家再按一次停止（例如兩個分頁、帶了新的原因），原因**不會**被改寫，頁面顯示固定訊息「這家商家已經是停止狀態，原因沒有變更。」（`?error=vendor_already_stopped`，訊息用白名單對照，不回顯輸入，複查 A8 NIT-1）；另一個請求先改了狀態時用條件式 `updateMany`／唯一鍵擋下，回頁面顯示衝突。每次真的變更都寫 audit log：`stop_platform_referral_vendor`／`resume_platform_referral_vendor`，before／after 是停止列（含原因、操作者、時間）與當時這家商家的佣金筆數；`vendorId` 記 NULL（平台紀錄），商家自己的稽核頁看不到停止原因。
- **停止中**：這家商家的第一次付款（`accruePlatformReferralCommission`）與每月月費（`accruePlatformReferralRenewalCommission`）都不產生新佣金，回傳 null，不丟錯；付款、方案啟用、帳單入帳本身照常。判斷在付款通知同一個 Serializable 交易內讀取。判斷的是**系統處理／入帳的時間**，不是金流回報的付款時間：停止前就在金流付款成功、但付款通知在停止後才處理的（金流延遲、重試用盡後的補救、主動對帳補單、管理員重新入帳），一律不發（複查 A8 NIT-4）。停止以**商家**為單位：商家付款前改選方案、歸因被搬到新訂閱（R-1）、換訂閱，停止都照樣有效。停止不影響新歸因的建立（推薦人的連結照常記錄），只擋佣金。
- **已經產生的佣金與出款不變**：停止與恢復都不改任何既有佣金、帳目或 `PlatformReferralPayout`。要取消既有佣金，走既有的退款／拒付流程或作廢出款（作廢出款以「推薦人＋月份」為單位，會連同那個月的其他商家一起沖回，見上一節）。
- **恢復**：恢復之後，只有**恢復之後才新建立的結帳（`PaymentTransaction`）**付款會產生佣金：以伺服器建立結帳的時間 `createdAt` 對照 `resumedAt`，不看金流送來的付款時間，也不看付款通知處理的時間。停止期間付的月份不補發；恢復前就建立、恢復後才付款的結帳也不補發；這些付款的付款通知之後重送，也不會產生佣金。再次停止會改寫同一列（新的原因、操作者、時間）。
  - 為什麼不改成「恢復後才入帳的就算」（複查 A8 MINOR-1 評估過）：`PaymentTransaction` 沒有由伺服器在入帳時寫入的時間欄位（沒有 `paidAt`，也沒有 `updatedAt`）；唯一跟付款有關的時間 `occurredAt` 寫的是金流送來的時間（`payment-webhooks.ts` 的 `payload.occurredAt`，金流沒給才用伺服器時間）。用它判斷，停止期間付款、恢復後才補單或重送的付款就可能變成會發。不改 schema 的前提下，維持保守的 `createdAt` 規則。
- **停止時還沒第一次付款**：第一次付款佣金只看那筆結帳是不是恢復之後才建立的。依既有規則，續費佣金要有第一次付款佣金（未 `void`、帳目淨額 > 0）才會產生，而一家商家只算第一次購買（m-2，之後換方案也不會再有新歸因）。所以：
  - 第一次付款發生在停止期間，或者付款用的結帳是**恢復之前**建立的（包括停止前就開好、商家恢復後重選**同一個方案**時沿用的那筆：方案結帳的 idempotency key 固定為 `platform-plan:v1:<vendorId>:<planId>`，pending 的結帳會被沿用，見 `src/lib/platform-plan-checkout.ts`），就**永遠沒有第一次付款佣金，之後的續費也不會有**，等於這家的推薦永久不計佣金。
  - 只有付款用的結帳是恢復之後才新建立的才可能計算。未付款的方案結帳**不會自己過期**（plan 結帳沒有庫存保留的逾時；主動對帳查到金流「逾期」也不改狀態），所以新結帳只會在兩種情況出現：商家恢復後改選**另一個方案**，或舊結帳被金流回報付款失敗（`failed`）後再選方案。
  - 新結帳還要符合平台推薦原本的條件，推薦才會記到新選擇上（`evaluatePlatformReferralClick`，見 `src/lib/platform-referral.ts`）：推薦連結的點擊還在 30 天有效期內（`expiresAt`，不會延長）、推薦碼仍啟用、推薦人帳號仍是正常狀態、推薦人不是選方案的本人、也不是這家商家的 owner／admin／accountant，而且這家商家還沒有付過方案。點擊已超過 30 天的，改選方案後也不會有推薦。
  - 所以「先停一下再恢復」對還沒付款、手上有未完成方案結帳的商家等於永久取消這次推薦。只想暫停、之後要照常給佣金的商家，請在它第一次付款之後再停止；不確定時，不要對還沒付款的商家用停止。
  - 回歸：`platform-referral-vendor-stop.db.test.ts` 的「stopped before the first payment」與「stopped and resumed before the first payment」（沿用恢復前的結帳不發、恢復後新建的結帳會發）。
- **和停用推薦碼的差別**：停用推薦碼（`setPlatformReferralCodeActiveAction`）影響那個推薦人的**所有**被推薦商家，擋新點擊、新歸因與之後的續費，但已建立歸因、之後才第一次付款的仍會記第一次付款佣金；只停一家商家則只影響那一家，第一次付款與續費都擋，推薦人其他商家照常，也不擋新點擊與新歸因。
- **推薦人自己的 `/referrals`**：不列被推薦商家，也不顯示停止原因。停止前已記帳的佣金照常顯示；停止期間不會有新的佣金列，「已付款的商家」只依既有佣金計算。
- **同時停止與付款**：停止在 Serializable 交易內先讀這家商家的佣金數（寫進 audit），再寫停止列；付款通知先讀停止列再建佣金。兩者重疊時 PostgreSQL 一定讓其中一個失敗（P2034）：付款通知自動重試後看到停止、不建佣金；停止失敗則回頁面顯示衝突，重新整理後再按一次即可（audit 會記到那筆在它之前建立的佣金）。不會出現停止已成功、audit 看起來在先，卻仍有沒看到停止而建立的佣金。
- **已知限制**：恢復前後幾毫秒內開始的結帳，以**應用伺服器時鐘**判斷先後：`resumedAt` 是 action 的 `new Date()`；`PaymentTransaction.createdAt` 雖然是 `@default(now())`，但 Prisma Client（6.19）在應用端產生這個值並寫進 INSERT，不是 PostgreSQL 的 `CURRENT_TIMESTAMP`（2026-12-23 在可拋棄的 PostgreSQL 16 上確認：INSERT 明列 `createdAt`，值晚於交易開始時間、落在應用端呼叫前後之間，複查 A8 NIT-3；以 Prisma 6.19 實測為準，升級 Prisma 時要重新確認）。兩個時間都來自伺服器，金流與外部都影響不了；不同台應用伺服器之間的時鐘誤差只影響恢復前後極短時間內建立的結帳。程式回滾到這個 migration 之前的版本時，停止不再生效（見 `prisma/rollback-compatibility.json`）。
- **回歸測試**：`src/lib/platform-referral-vendor-stop.db.test.ts`（第一次付款前停止、停止又恢復後沿用舊結帳不發／新結帳會發、第一次付款後停止只影響該商家、恢復後只有之後的付款有佣金且停止期間不補發、付款通知重送、停止與恢復冪等、R-1 搬動歸因後仍有效、不影響既有佣金與出款金額、沒有推薦紀錄或不存在的商家被拒、DB CHECK／唯一、刪除商家時停止列一起刪除、兩種競爭順序）、`src/app/actions/platform-referral-payout-actions.test.ts`（CSRF、MFA step-up、非平台管理員、原因缺漏／空白／過長、商家沒有推薦紀錄、冪等與重複停止的提示、衝突、audit）、`src/app/actions/finance-step-up.test.ts`、`src/lib/platform-referral-commission.test.ts`、`src/app/admin/billing/platform-referral-payouts/page.source-attribution.test.tsx`。

### 折扣碼（A4-01，owner 2026-11-23）

商家在 `/discount-codes`（owner／admin）建立買家結帳時輸入的碼；權威實作是 `src/lib/discount-codes.ts`，資料模型見 Prisma 不變量 `20261124100000_discount_codes`。

- **碼與條件**：每個商家內唯一、不分大小寫（6–32 個英數字、`-`、`_`）。固定金額（NT$ 整數）或百分比（1–100）；全部商品或指定商品（只能選自己商店的商品）；開始／結束時間（商家時區輸入）；總使用上限、每位買家上限（以結帳 Email 判斷，不分大小寫）、最低消費（主商品＋加購商品的原價）；啟用／停用。不能刪除，只能停用。
- **金額**：只取自伺服器的 `DiscountCode`。折扣只套用在主商品，加購商品維持原價；主商品至少付 **NT$1**（PayUni 最低金額），TWD 折扣以整數元無條件捨去，所以折扣後永遠大於 0。結帳頁的預覽（`POST /api/payments/checkout/discount-code`）只是顯示；送出時瀏覽器帶「看到的折扣」，伺服器重新計算，不一致就拒絕（`DISCOUNT_CODE_CHANGED`），不會用另一個金額收款。
- **一筆訂單一種優惠**：折扣碼不能和快閃優惠或加購折抵（post-purchase credit）同時使用，伺服器拒絕（`DISCOUNT_CODE_NOT_COMBINABLE`），結帳頁在這兩種情況不顯示輸入框；確認快閃優惠時會移除已套用的碼。買家輸入折扣碼時，已領取的自動化／直播優惠券**不會被使用**、可以留到下次（理由：買家主動選擇並看過折扣碼的金額，優惠券不會因此被消耗掉）。
- **使用次數**：結帳時在建立訂單的同一個 Serializable 交易內保留——條件更新（同一 `revision`、啟用、在期間內、未達總上限）加一，再數同一買家已保留／已使用的次數，最後寫 `DiscountCodeRedemption`；任何一步不通過整筆訂單回滾，所以併發時也不會超用。待付款的訂單會先佔用次數。超過總上限或每人上限對買家都回同一個 `DISCOUNT_CODE_USAGE_LIMIT`（不讓回應證實某個 Email 用過這個碼），伺服器記錄（`discount_code_refused`，只有 id 與原因）仍分開。**每人上限是盡力而為，不是防濫用機制**：它只認結帳時填的 Email，換一個 Email 就是另一個買家，也會因下面的「重新計入」被超過；要限制濫用請用總上限、期間或停用。
- **釋放**：訂單轉為付款失敗（PayUni 失敗回呼、建立付款頁失敗）或逾期未付（庫存保留 30 分鐘到期）時，在同一交易釋放使用次數。之後 PayUni 仍收到這筆款（逾期後付款、付款失敗後又回報已付款，既有規則都允許）時，使用紀錄改為已使用並**重新計入**，即使因此超過總上限或每人上限（例如失敗後同一買家已用釋放出來的次數再下一單）——買家已付折扣後金額，不拒收也不補差額。
- **退款**：部分或全額退款都**不歸還**使用次數（避免買了退、退了再用）；需要時由商家調高上限。
- **快照**：訂單保存原價（`subtotalAmountCents`）、折扣後金額（`totalAmountCents`）；`DiscountCodeRedemption` 保存當時的碼、折扣方式與數值、原價、折扣與實付；付款交易 metadata 也記下碼與折扣。商家之後修改或停用折扣碼不影響已建立的訂單；修改會讓 `revision` 加一，用舊條件報價、尚未建立的結帳會被拒絕。
- **佣金**：以折扣後的實付金額計算（付款交易的 `grossAmountCents`；商家佣金政策的主商品行金額扣掉折扣）。部分／全額退款沿用既有規則：依退款占實付金額的比例沖回、全額退款歸零並作廢。
- **租戶**：碼只在「被購買商品的商家」內查；用 A 商家的碼結 B 商家的商品，與輸入不存在的碼得到完全相同的回應（`DISCOUNT_CODE_INVALID`），不洩漏碼存在。
- **猜碼限制**（審查 m-1、MJ-1、MN-1、MN-2、NT-2；實作 `src/lib/discount-code-lookup-throttle.ts`）：
  - 碼至少 6 個字元；後台建立頁提示商家用不易猜的碼（8 個字元以上、混合英文與數字）。
  - **只有「碼不存在」算失敗**：查不到、別家的碼、停用、不在期間、不適用的商品（對外一律 `DISCOUNT_CODE_INVALID`，看不出碼存不存在）才計入。查到碼、已達使用上限、未達最低消費都表示碼存在，不計入，所以直播時大量買家輸入正確的碼不會把碼鎖住。
  - **三層上限**：每個 IP 每分鐘 10 次（`checkRateLimit`，預覽與沒帶 token 的結帳共用；IP 的取得方式由 A4-03 修正）；不看 IP 的**每商品每 10 分鐘 300 次**失敗；不看 IP 的**每商家每 10 分鐘 1000 次**失敗（避免商品數乘上單品上限後放大太多）。10 分鐘是固定時段（`DiscountCodeLookupThrottle`）。
  - **先預扣再查碼**：查碼前在同一個語句以 `INSERT … ON CONFLICT DO UPDATE … WHERE failureCount < 上限 RETURNING` 對商品與商家各預扣一次；拿不到就回 429、不查碼。查到碼或結果不計入時退回預扣。所以並發的錯誤猜測真的去查碼的次數不會超過上限。代價：查詢進行中的正確輸入也暫時佔一個名額，計數接近上限時，同時湧入的正確輸入可能短暫拿到 429。
  - **超過上限**：到時段結束前，該商品（或整個商家）的所有折扣碼查詢——包括正確的碼——都回 429 `DISCOUNT_CODE_TRY_LATER`（含 Retry-After），猜中與否看不出來；不帶折扣碼仍可結帳。代價：有人故意大量輸錯可以讓商品或商家暫時無法用新查的折扣碼（每輪最長 10 分鐘）。
  - **預覽 token**：預覽成功時回傳 30 分鐘的 HMAC token（`src/lib/discount-code-preview-token.ts`，用途 `discountCodePreview`），綁定商家、商品、碼與碼的 revision。結帳帶有效 token 時跳過上面的 IP 與商品／商家上限；沒帶或 token 不符（偽造、過期、別的碼或商品）時照常經過上限，所以結帳不會變成繞過檢查的猜碼管道。token 不決定金額：金額仍只取自 `DiscountCode`，商家修改過碼（revision 不同）時拒絕（`DISCOUNT_CODE_CHANGED`）。所以已在預覽套用的買家，即使商品之後被鎖，仍能結帳。
  - **計數寫入失敗**（NT-2）：預扣寫不進資料庫時，當作上限已滿回 429 並記錄 `discount_code_throttle_failed`（只有操作與錯誤類型），不中斷請求、也不放行猜碼；退回失敗只記錄，計數因此偏嚴。
  - **後續**：商品或商家被鎖住時通知商家（Email／後台提示），排在後續項目，目前只有伺服器記錄。
- **編輯器 `coupon` 元件**：放在訂單表單步驟的頁面上，該步驟的結帳頁就顯示折扣碼輸入框；元件的「預填折扣碼」只預填輸入框，仍由伺服器確認。一般商品結帳頁在商家有適用於該商品的啟用中折扣碼時顯示輸入框，`?code=` 只預填。

### 付款期限與庫存保留（A7 PR ①）

- **送什麼**：所有 PayUni UPP 結帳（買家商品結帳、方案訂閱、帳單付款、加購恢復，都經 `createCheckoutSession`）送 `TradeLExpireSec=600`（`PAYUNI_TRADE_EXPIRE_SEC`）。綁卡驗證（`createPaymentMethodSetupSession`）原本就送 600，不受影響。PayUni 文件寫明不帶時預設就是 600，所以本 PR 可能只是把預設值寫明並以測試鎖住，實際行為不變；Sandbox 驗證確認。
- **與庫存保留的關係**：只有買家商品結帳保留庫存，保留 30 分鐘（`INVENTORY_RESERVATION_TTL_MS`）。付款頁在保留到期前就停止收款，中間留 10 分鐘餘裕（`PAYMENT_NOTIFY_GRACE_MS`，涵蓋表單送出延遲、刷卡授權收尾、Notify／Return 送達與時鐘差）。三個值都在 `src/lib/checkout-payment-window.ts`，模組載入時檢查「期限＋餘裕 ≤ 保留」與「60 ≤ 期限 ≤ 600」，不成立就丟錯（`checkout-payment-window.test.ts` 鎖住）。PayUni 只接受 60～600 秒，送不出 30 分鐘；保留不縮短。
- **買家結帳的舊表單重送（A20-06）**：同一個冪等鍵重送時，只有在庫存保留到期前、而且沒有任何付款證據時，才回傳當初存下的 PayUni 表單。過了保留期限（不必等釋放 job 跑完），或有等待處理的已付款通知、可能已收款的人工對帳事件（這時交易會一直停在 `pending`），`POST /api/payments/checkout` 與 recovery API 都回 409 `PAYMENT_CONFIRMING`，不交出表單，改走〈訂單逾期後先確認付款結果〉的確認流程。訂單已不是 `pending` 時（釋放 job 跑完、已付款或失敗），`POST /api/payments/checkout` 先用 `loadBuyerRepayDecisions` 判斷：確認中同樣回 `PAYMENT_CONFIRMING`；已付款回 `CHECKOUT_PAID`；其他結束狀態回 `CHECKOUT_FINISHED`。這支 API 的三種代碼都要先通過識別碼與買家資料比對才會回，結帳頁收到後都保留識別碼，請買家重新整理；重新整理後照 recovery API 的回答顯示確認中或「確認後開始新訂單」。判斷在 `loadPendingCheckoutHold`（`src/lib/buyer-repay-guard.ts`），只讀、綁 `(vendorId, orderId)`；`demo` 訂單沒有遠端付款，不受影響。只是不再交出表單，不取消交易：買家在已開著的付款頁付款，仍照舊入帳。
- **結帳資格過期（A20-06 m-4）**：結帳資格（admission）有效 30 分鐘，在查訂單之前就先驗。過期、簽章或瀏覽器 cookie 對不上、和送出的商家／商品／識別碼不符，都回 409 `CHECKOUT_ADMISSION_EXPIRED`；此時還沒有查訂單，所以不透露訂單是否存在。結帳頁只丟掉資格和它簽過的優惠價，保留識別碼（瀏覽器不能用 `sessionStorage` 時也留在記憶體），請買家再按一次，用同一個識別碼重新申請資格：
  - 沒有原訂單：依當下的商品與優惠建立第一張；有快閃價或升級折抵時，先顯示新簽的價格，買家再確認一次才送出。
  - 原訂單仍可付款：取回原付款表單。`pending` 但已過保留期限或有付款證據：`PAYMENT_CONFIRMING`。
  - 原訂單已不是 `pending`：資格 API（`POST /api/payments/checkout/admission`）直接回 `PAYMENT_CONFIRMING` 或 `CHECKOUT_FINISHED`。這一步只驗識別碼、還沒比對買家資料，所以已付款也只說「已結束」，和 recovery API 相同。
  - 連續第二次仍被拒，而且那張資格還不到 30 分鐘（多半是瀏覽器擋 cookie）：不再請買家重按，改請他允許 Cookie 後重新整理或聯絡客服。重新取得的資格自己也放超過 30 分鐘，只是買家又等太久，仍顯示第一則「再按一次」（A21-06 n-8）。
  - 商品內容、快閃優惠、銷售頁或加購條件變更是另外的 409，見下方〈新訂單的條件不再成立〉。
- **資料和原訂單不同時保留識別碼（A21-06 p-2）**：識別碼已有這位商家、這個商品的訂單，而重送的買家資料、加購、折扣碼或銷售頁內容和它不同時，`POST /api/payments/checkout` 回 409 `CHECKOUT_DETAILS_DIFFER`（private no-store；不說訂單狀態，付款與否都是同一個回答）。結帳頁保留識別碼，請買家改回當時的資料，或重新整理後走「已找到原本的待付款訂單」。所以第一次回應遺失、買家改了 Email 再送，不會再建立第二張訂單；保留識別碼只會少建立訂單，不會多收款。
- **新訂單的條件不再成立（A21-06 審查 m-1）**：伺服器先確認這個識別碼沒有訂單，才回下列 409；沒有建立訂單、沒有扣款。結帳頁只丟掉資格和它簽過的優惠價，**保留識別碼**，下一次按購買用同一個識別碼重新申請資格。所以兩個分頁都按了重新購買、商家又剛好改商品時，兩邊仍用同一個識別碼，只會有一筆新訂單。
  - `CHECKOUT_PRODUCT_CHANGED`：商品價格或內容變更。再按一次；價格不同時先顯示新價格（連續改價也一樣）。
  - `CHECKOUT_OFFER_CHANGED`：銷售頁、加購商品、推薦條件或優惠券變更。請買家重新整理。
  - `CHECKOUT_SOLD_OUT`：售完。`CHECKOUT_NOT_SELLABLE`：改成外部結帳，或交付設定未完成。
  - 原有的 `FLASH_SALE_UNAVAILABLE` 與加購商品的 `FEATURE_DISABLED` 同樣保留識別碼。
- **識別碼仍會清掉的情況**：只剩沒有已知代碼的 409，也就是識別碼屬於另一筆不同商品的結帳。
- **頁面上的價格已經不是現在的價格（A21-06 p-1）**：結帳頁申請資格時帶上畫面顯示的價格（`displayedPrice`），資格 API 回這次簽署的商品版本的價格與幣別（`currentPrice`）。兩者不同（漲價或降價都一樣）就先顯示新價格、清掉已套用的折扣碼，按鈕改成「確認新價格並前往付款」，買家再按一次才建立訂單。
  - `displayedPrice` 只用來要求回答，伺服器不拿它計算；金額一律來自 `Product`，送出訂單時仍比對資格簽過的 `revision`，中途再改價會被拒絕。
  - 沒帶這個欄位（舊版前端）就不回 `currentPrice`，行為不變。已有訂單的識別碼沿用原訂單價格、快閃價與加購折抵走各自簽署的 `offer`，都不回。銷售頁（`/lp/.../checkout`）不帶：它本來就逐一比對發布版本與商品版本，不符會請買家重新整理。
- **單筆付款上限 NT$199,999（A21-06）**：PayUni 一筆信用卡交易最多 NT$199,999（`src/lib/payment-providers/payuni-amount.ts`）。折扣後的結帳總額超過時，`POST /api/payments/checkout` 在保留庫存、核銷快閃名額與優惠券、建立訂單**之前**回 422 `CHECKOUT_AMOUNT_OVER_LIMIT`。商家仍可儲存超過上限的售價（可能用外部結帳，或搭配折扣）；商品表單的售價欄與直播快速建立都寫明上限，商品列表頁會列出售價超過上限、又沒有外部結帳網址的商品。
- **舊表單的期限從何時起算（待 Sandbox 確認）**：保留到期前重送、以及方案結帳「繼續付款」（`platform-plan-checkout.ts` 的 `reuse`，沒有時間上限）時，回傳的是當初存下的表單，`Timestamp` 是舊的。若 PayUni 從 `Timestamp` 起算期限，超過 10 分鐘的舊表單送出會被拒；若從打開付款頁才起算，舊表單仍可付款，付款可能晚於庫存保留到期。買家結帳最多再晚 10 分鐘，已算在 80 分鐘確認期內；方案結帳的 `reuse` 仍沒有這個檢查。
- **drill 白名單**：lost-callback drill 的 UPP 欄位白名單（`scripts/payuni-lost-callback-drill.mjs` 的 `UPP_ENCRYPTED_FIELDS`／`UPP_TRADE_EXPIRE_SEC`）要跟著 checkout 實際送出的欄位改，否則 staging drill 會 `FORM_FIELDS_REJECTED`。
- **合併前無法在 Sandbox 驗證**：所有 PayUni Sandbox 付款流程（`secure-staging-validation.yml` 的 WP4 任務、`staging-payuni-lost-callback.yml`）都只能從受保護的 master 觸發，且 `source_sha` 必須已在 master 上（`verifyShaOnProtectedMaster`），只打固定 staging alias；alias 只由 `staging-auto-deploy.yml` 指向 master 的新部署，`ai/**` 分支的 Vercel Git 部署是關閉的。所以本 PR 只能合併後在 staging 驗證，失敗就 revert（staging 會自動部署 revert）。
- **限制**：付款期限只降低、不消除晚到付款：保留到期後才到的已收款通知仍走既有「逾時後 paid」路徑（售完時的處理見下一節）。

### 付款後商品已售完（A7 PR ②）

**快閃名額與優惠券何時退回（A21-06 1-F2）**：訂單建立時核銷的快閃名額、直播優惠券與自動化優惠券，只有在**確定沒有人能付這筆訂單**時才退回：建立付款頁失敗（`provider_checkout_failed`）或存付款資料失敗（`checkout_metadata_failed`），交易沒有 `providerTradeNo`，也沒有存下付款表單（存下了就可能被另一個重送拿走）。`failPendingCheckoutAndReleaseInventory` 在關閉訂單的同一個 Serializable 交易內，用綁 `vendorId`＋`usedOrderId` 的條件更新清掉（`releaseCheckoutClaims`），買家可以用同一張券或同一個名額再買；庫存與折扣碼使用次數原本就會退回。**其他未付款的結束（付款失敗、逾時、查不到結果）刻意不退**：款項可能晚到，退了會讓限量名額超賣、一張券用兩次。

保留已釋放（逾時、付款失敗、建立付款頁失敗）後才到的已驗證付款，重扣庫存改為**全有或全無**：`applyPaymentInventoryTransition` 先以 `SELECT … FOR NO KEY UPDATE`（綁 `vendorId`，與其他庫存寫入相同的商品順序逐列鎖；鎖等級與條件式 UPDATE 相同，不擋參照商品的外鍵寫入）鎖住快照內所有商品，全部上架且數量足夠才逐一條件式扣減；任一不足或下架就**不寫任何庫存**、回報售完（`insufficient`／`inactive`），不丟例外。快照指向不存在或別家商家的商品是資料錯誤（`InventoryReservationInputError`），整筆回滾、走既有失敗告警與重試。

售完時，付款通知管線（`processPaymentWebhookOnce`）在同一個 Serializable 交易內：

- **先記帳**：交易照常變 `paid`，金額只取自伺服器的 `PaymentTransaction`；
- 交易 metadata `paymentOversold`（原因、對帳事件 id、保留釋放原因、售完原因、付款事件 id、時間；無個資）；
- 訂單事件 `payment.oversold`（dedupKey `payment.oversold:<交易 id>`），**訂單狀態、金額、權限、出貨、服務都不動**，維持 `expired`／`payment_failed`（A8-04：已取消的訂單維持 `cancelled`，見下方〈已取消訂單收到付款〉）；訂單是其他狀態時整筆回滾，沿用既有失敗路徑；
- 一筆 `needs_manual_reconciliation` 的 `WebhookEvent`（`eventId = manual:oversold:<交易 id>`，`payload.reconciliation.reason = oversold_after_expiry`、`matchedTransaction` 為交易 id）＝待退款工作，出現在 A8 待人工對帳清單；
- AuditLog `payment_oversold_recorded`。

只認「交易 paid」的下游一律跳過（`fulfilsPaidOrder = paid && !oversold`）：訂單轉換、追蹤、成交信、團隊歸因、課程分潤、商家聯盟方案（含銷量計數）、舊版固定佣金、平台推薦、點擊轉換；提交後也不開發票、不跑 `payment_paid` 自動化（含 LINE）。提交後只對「第一次寫下售完」的那次送一次告警（`captureOperationalError`，`operation=oversold_after_expiry`，只有 monitoring 白名單欄位）。

冪等：交易帶有 `paymentOversold` 後，任何之後的 paid 事件（重送、Return／Notify、補單、重試、不同 event id）都不再扣庫存、不轉訂單、不告警，只確保待退款工作存在（已結案的不重開）；商家補庫存後也不會改成出貨。兩筆晚到付款搶最後一件時，列鎖讓後到者等待或得到序列化衝突，重試後讀到 0 而走售完；不會兩筆都履行。

退款收尾：售完訂單退款時（平台 PayUni 退款與退款通知共用 `reconcileCommerceOrderRefundForPayment`），只有帶 `payment.oversold:<交易 id>` 事件的 `expired`／`payment_failed` 訂單走例外分支：不寫 `CommerceOrderRefund`、不改訂單，改記 `refund.oversold` 事件（金額與以交易計的累計）；其他未付款訂單仍拒絕退款。全額退款時 `applyPostRefundInTransaction` 在同一交易把這筆待退款工作結案；部分退款維持開啟。釋放過的保留不會被加回庫存，沒有發票折讓。A8 人工結案對售完事件只接受「已在金流後台全額退款」與「其他（必填備註）」，其餘回 `reason_not_allowed`。

呈現（A7 PR ③，判斷函式 `src/lib/oversold-payment-state.ts`，只讀伺服器紀錄：訂單狀態、`payment.oversold` 事件、主要交易的狀態與已退金額，從不把交易 metadata 帶到頁面）：

- **買家**（`/checkout/result`、`/support/orders`、`/support/orders/<grantId>`）：待退款時橘色徽章「已收款・商品已售完」並說明「不會出貨或開通、客服會聯絡並全額退款、請勿重新付款」；退款後徽章「已退款（商品售完）」，退款金額取交易的 `refundedAmountCents`（訂單的已退金額一直是 0）。兩種狀態都不顯示重新付款、恢復加購、購買後加購、學員中心與 LINE 開播提醒入口，也不顯示品項的履約／內容入口；保留訂單進度與客服案件連結。
- **商家**（`/orders`、`/orders/<id>`）：「超賣待處理」（紅）／「超賣已退款」（灰）與副標，詳情頁說明「不要出貨或開通、平台會退款、不會寄信或推播」，時間軸 `payment.oversold`、`refund.oversold` 顯示中文；列表可用狀態篩選「超賣待處理」（`status=oversold`）。查詢與事件子查詢都綁目前 `vendorId`；不寄信、不推 LINE。
- **平台財務**：A8 列表 `filter=oversold`（開啟中且 `eventId` 以 `manual:oversold:` 開頭）；A8 詳細頁對售完事件顯示說明、交易金額（以事件的 `vendorId` 綁 `matchedTransaction`）、「前往退款」（A6 退款搜尋頁，以訂單編號查詢）、可直接全額預填的退款表單（退款後回到本頁，`refund-return-path.ts` 只接受 `/admin/billing/webhooks/<id>`、id 為 1–64 個英數 `_-`、不保留任何參數），結案表單只列允許的兩個原因。A6 退款頁頁首在有開啟中的售完工作時顯示「超賣待退款 N 筆 →」連到 A8 篩選頁；「處理中的退款」仍只放已送出金流的 `RefundRecord`。
- **以「已在金流後台全額退款」結案**（審查 M-2；A9-01 起會記帳）：買家、商家頁一律顯示「已退款」；商家 `status=oversold` 篩選排除這些訂單。判斷只讀 `manual:oversold:<交易 id>` 事件的狀態與結案註記（`manualReconciliationCloseResolution("refunded_at_provider")`），綁訂單的 `vendorId`。A9-01 之後結案會同時記下退款（見下方〈售完退款與月結〉），交易變成 `refunded`，頁面顯示實際退款金額；A9-01 之前這樣結案的舊資料沒有退款紀錄、交易仍是 `paid`，頁面的退款金額寫「已由金流退款」。以「其他」結案維持原判斷。
- **手續費政策（2026-12-05 主對話代擁有者決定，審查 M-1）**：售完不是成立的銷售，商家不負擔任何費用。售完的退款把剩餘金額與剩餘的金流費、平台費全數退回商家（金流手續費由平台吸收）；A8 詳細頁與 A6 退款搜尋頁（有開啟中售完工作的交易）的退款表單都預填這三個值，由伺服器的交易紀錄減去已處理退款計算、不為負，送出後仍由退款動作驗證。月結（`calculateSettlement`）對這筆的金流費與平台費淨額因此為 0。以「已在金流後台全額退款」結案，或 PayUni 自己送來全額退款通知時，A9-01 起同樣退回這兩筆剩餘費用。
- **直播成效**（`/lives/<id>/analytics`）：已付款訂單數、直播／回放付費訂單與營收、聯盟來源的成交訂單與貢獻金額，都只算交易 `paid` **且**訂單 `paid`／`partially_refunded`；售完的付款歸在「未成交」。首頁總覽（以訂單 `paid` 計）、限時促購成交（已要求訂單 `paid`）、漏斗頁成交（訂單須有 `paidAt`）、客戶 CRM 與直播購買播報都以訂單狀態計，本來就不含售完。

限制（主對話決定，見 work-queue）：提交後、告警前程序中斷會漏告警（工作仍在 A8 清單）；直播限時名額與晚到付款的關係未涵蓋。（「月結鎖定前不檢查未處理的售完事件」已由 A9-01 補上，見下節。）

### 釋放保留前等待已付款通知（A17，G-0 簽核 MINOR-1）

買家在期限內付款，但已付款通知處理時暫時失敗（例如搶購高峰的連續 Serializable 衝突），事件變成 `failed` 等 webhook-retry 重試。以前這段時間保留若剛好到期，會被釋放、庫存可能被別人買走，重試成功時這位**準時付款**的買家被記成售完並建立退款工作。現在 `releaseExpiredInventoryReservations` 每讀一頁候選就用**一次**查詢（`src/lib/inventory-paid-webhook-hold.ts` 的 `findPaymentsAwaitingPaidWebhook`，走 `WebhookEvent(status, createdAt)` 索引）找出「有等待中的已付款事件」的交易，這些列這一輪不釋放，計入 job 回應的 `inventory.heldForPaidWebhook`（與人工對帳的 `inventory.held` 分開）。

- **哪些事件算等待中**：`eventType = paid`、保存的 `payload.normalized` 也是 paid，狀態是 `received`、`retrying`、`failed` 或 `exhausted`，而且最後一次變動（`updatedAt`）在 72 小時內（`PAID_WEBHOOK_HOLD_MS`）。`processed`、`needs_manual_reconciliation`、`manual_reconciliation_resolved` 與其他狀態都不算。
  - `received`：建立事件的請求在 claim 前中斷（例如 claim 時連線池逾時、route 回 500）。webhook-retry job 不處理 `received`，但 PayUni 重送與補單排程都會以 `claimPaymentWebhookEvent` 接手入帳，所以和 `failed` 一樣等待（A17 審查 MINOR-1）。
  - `failed`（還有重試額度）與 `retrying`：每次 claim 與交回都會寫入事件（`updatedAt` 更新），正常重試中的事件不會 72 小時沒有變動；這個上限只防 retry job 一直失敗時永久保留（審查 NIT-1）。
  - `exhausted`（或 `failed` 已達上限）：沒有自動重試，只能由補單或平台財務重新入帳；每次失敗的重新入帳嘗試也會讓 72 小時重新起算。
- **比對只用伺服器紀錄**：事件的 provider 與 `normalized.provider` 都要等於交易的 `providerName`，`normalized.orderNumber` 等於交易的訂單編號（`(providerName, orderNumber)` 全域唯一），金額等於交易的 `grossAmountCents`、有帶幣別時等於交易幣別（金額或幣別不符的事件管線一定拒絕，不 hold；金額 0 也不 hold）。事件已寫入的 `vendorId`（處理完才有）或 payload 帶的商家提示只能**排除**：不是這筆交易的商家就不 hold，從不用來找交易。可觸發 hold 的事件只有兩個寫入者：付款回呼 route（先 `verifySignature`、再 `normalizePayload`，簽章錯誤回 401、格式錯誤回 400，都不建事件；PayUni 的拒絕結果走人工對帳事件，`eventType` 是 `manual_reconciliation`）與補單排程（已驗章的 PayUni 交易查詢）。
- **各終點之後**：入帳成功（重試、PayUni 重送或補單）→ 付款管線本身把保留 `committed`、訂單轉 paid；交給人工對帳（例如舊格式 PayUni 事件）→ 不再因事件 hold，若有 `paymentManualReconciliation` 保留則照舊計入 `held`；用盡後被補單或財務重新入帳 → 同成功；72 小時內沒有任何變動 → 照舊釋放，之後若再入帳就走晚到付款（重新取得庫存，或售完＋退款工作）；非付款事件或金額不符 → 從一開始就不 hold。
- **為什麼有時間上限**：人工對帳的 hold 沒有期限，因為財務有「結案」動作可以解除；用盡（或停在 `received`、PayUni 不再重送）的已付款事件只能被重新入帳，沒有不入帳就結束的動作，沒有上限的話庫存可能永遠卡住。用盡時已有 Sentry `webhook-retry-requires-attention`（reason `exhausted`）告警，72 小時涵蓋週末。上限過後最壞的結果就是這次修改之前的行為，錢不會遺失。
- **併發**：判斷在每列的 Serializable 交易**之前**做，只會讓那一列「不寫」；交易內仍先看交易是否已 paid（paid 優先 committed）。所以付款與釋放同時進行時，結果仍是原本兩種之一（付款先提交→交付；釋放先提交→重新取得庫存或售完退款），不會重複還庫存或重複入帳。在那一頁的事件查詢之後才失敗的通知，那一列這一輪就照常被釋放，之後入帳走既有的晚到付款路徑。
- **每輪名額與掃描上限（A17 審查 MINOR-2）**：被保留的列（人工對帳與等待已付款通知）一直是 `reserved`、`expiresAt` 最早，每輪都會被讀到。為了不讓它們擋住後面的列，釋放改成依 `(expiresAt, id)` 由舊到新分頁讀取（每頁最多 `limit` 列，keyset 分頁不重複），被保留的列**不佔** `limit` 名額；`limit`（預設 100）只算「有嘗試寫入」的列（釋放、轉已使用，或期間被改過而不變）。整輪最多讀 `limit × EXPIRY_CLEANUP_SCAN_FACTOR`（5）＝ 500 列、最多 5 次事件查詢。60 秒期限在每一列開始前、以及**讀下一頁之前**都會檢查（A19-05；以前期限剛好在一頁結束時到期，還會多讀一頁、多查一次事件）；第一頁一定會讀。`limit` 不是正整數時在讀任何資料前丟 `RangeError`，不會看起來像「沒有到期的保留」。人工對帳保留在讀頁後以一次查詢判斷（`findPendingPaymentsHeldForManualReconciliation`，由 PostgreSQL 檢查 `status = 'pending'` 且 metadata 的保留標記是物件，只回傳 id，不把每頁最多 100 筆 metadata 載進程式），不開交易直接計入 `held`（交易內仍會再檢查一次，涵蓋讀頁之後才加上的保留）；這些列也不納入事件查詢，所以舊的人工對帳保留不會把事件查詢的 `createdAt` 下界往前拉（審查 NIT-2），下界只受「這一頁其他列」影響：那些列不是這一輪就釋放，就是對應的事件在 72 小時內有變動（事件查詢另加 `updatedAt > now − 72h`）。例外是同一筆付款的已付款事件一直被重新入帳失敗而不斷更新，這種情況下界仍可能早於 72 小時，但每頁最多 `limit` 筆付款、一輪最多 5 次查詢。
- **回應欄位**（`inventory`）：`examined` 這一輪決定的列數（含被保留的列）、`released`、`committed`、`held`（人工對帳保留）、`heldForPaidWebhook`（等待已付款通知）、`deferred`（已讀到但因 60 秒期限或 `limit` 用完而留給下一輪的列；還沒讀的頁不計）、`holdBacklog`（`held + heldForPaidWebhook >= limit` 時為 `true`）。
- **告警**（A19-05 改）：每輪都呼叫 `reportInventoryHoldBacklogAlert`，由它決定要不要送 error 等級 Sentry。共四種，各自獨立去重、可以同時送：`scan_limit`（兩種保留合計達到掃描上限 500 列，**排在後面的到期保留全都釋放不到，不分商家**）、`paid_notification`（等待付款通知的列自己達到 100）、`manual_reconciliation`（等待人工對帳的列自己達到 100）、`mixed`（兩者各自不到 100、加起來達到）。訊息 `webhook_retry_requires_attention: inventory held, waiting for <種類>`，fingerprint `["webhook-retry-requires-attention", "inventory_hold_backlog", <種類>]`（不同種類是不同的 Sentry issue），tag `source=webhook_retry`、`reason=inventory_hold_backlog`、`waiting_for=<種類>`，extra 只有計數（`examined`、`released`、`held`、`heldForPaidWebhook`、`deferred`）。告警不改變 job 的回應（仍是 200）。
  - **不重複送**：沿用付款方式綁定回呼的做法，以 AuditLog 當去重紀錄（`action = inventory_hold_backlog_alerted`、`targetType = InventoryHoldBacklog`、`targetId = <種類>:<級數>`，級數＝列數除以 100 取整、最多 5；`vendorId` 為空，只有計數）。同一種類、同級或更高級在時間窗內送過就不再送：`scan_limit`、`paid_notification` 與 `mixed` 6 小時、`manual_reconciliation` 24 小時。再多 100 列（升一級）或換一種類會立刻送；`scan_limit` 與 `mixed` 只有一級。
  - **解除後重新起算**：告警過的種類解除時寫一筆 `inventory_hold_backlog_cleared`（`targetId = <種類>:cleared`），去重只看最後一次解除之後的告警，所以解除後再發生會立刻告警。解除的條件：`scan_limit` 是合計低於 500；`paid_notification`、`manual_reconciliation` 是自己低於 100；`mixed` 是合計低於 100。同一次積壓只寫一筆；沒有積壓也沒告警過時不寫任何資料。列數剛好在門檻上下來回時，每次重新達到都會告警，這是刻意偏向多送。降級（例如 200 變 150）不算解除。
  - **送不出去就不算已告警**：Sentry 沒有啟用（沒設 DSN）、丟錯，或 2 秒內沒把佇列送完（`Sentry.flush` 回 `false`）時不寫去重紀錄，下一輪再送。Sentry 伺服器端拒收（額度用完、限流）SDK 不會回報，這種情況仍會記成已告警。查不到或寫不進去重紀錄時也照送。兩個 job 同時執行時最多多送一次。
- **沒有加 `(status, expiresAt, id)` 索引**（A19-05 量測後決定，PostgreSQL 16、合成資料）：現況**不是**掃整張表，而是掃完整個 `InventoryReservation_productId_status_idx`（這個索引很小）。30 萬列時每頁 2–4 ms、100 萬列時 5–13 ms；加了索引後每頁約 0.4–1 ms（索引頁不在快取時量到一次 11 ms）。一輪最多 5 頁、每 5 分鐘一輪，100 萬列時最多省下約 0.06 秒。代價是每次結帳新增保留的 WAL 多約 18%、每次狀態變更多約 25%，索引本身 82 MB（100 萬列，比其他任何一個索引都大），還要多一支失敗時須由 owner 手動處理的 `CONCURRENTLY` migration。保留總數接近千萬列、或這個掃描出現在慢查詢時再重新評估；屆時優先考慮部分索引 `(expiresAt, id) WHERE status = 'reserved'`（128 kB，狀態變更不增加 WAL），但 Prisma 以參數傳狀態，generic plan 用不到它，要先確認查詢寫法。
- **已知限制**：
  - 被保留的列超過 500 列（掃描上限）時，更後面的到期保留這一輪不會被讀到，要等保留有結論；達到 500 列時一定會送獨立的 `scan_limit` 告警，不受其他種類已送過的影響。
  - 同一筆訂單的已付款通知還在等重試時，若又成功處理到一筆付款失敗通知（`failed`，或補單查到失敗），`applyPaymentInventoryTransition` 仍會釋放這筆保留，不受這裡的 hold 影響（審查列為後續；PayUni 會不會在 paid 之後對同一個 `MerTradeNo` 送失敗未驗證）。
  - webhook-retry job 不會把停在 `received` 的已付款事件轉成 `failed`；PayUni 不再重送、補單又沒開時，只能等 72 小時上限（後續可讓 job 回收並告警）。

### 付款通知簽章錯誤的稽核上限（A19-05，A4-03 後續）

付款通知（`/api/webhooks/payments`）與綁卡通知（`/api/webhooks/payment-methods`）是公開網址，任何人都能送簽章錯誤的內容。以前每一次都寫一筆 AuditLog，可以被用來灌爆資料表。現在由 `src/lib/payment-signature-failure-audit.ts` 的 `recordPaymentSignatureFailure` 統一處理：

- **每種通知、每個金流、每 10 分鐘**（固定時段）最多 20 筆明細（`payment_webhook_signature_failed`／`payment_method_setup_signature_failed`），其中同一來源 IP（IPv6 以 /64 計）最多 5 筆，所以一個來源灌量不會把另一個來源（例如金鑰設錯時的 PayUni）的紀錄擠掉。
- **彙總**：超過上限後，單一執行個體擋下的次數到 1、10、100、1,000…時各寫一筆 `payment_webhook_signature_failures_suppressed`／`payment_method_setup_signature_failures_suppressed`（`targetType = PaymentSignatureFailureWindow`，每個時段每一級只有一筆），`after` 有 `suppressedAtLeast`、`windowStart`、`windowMinutes`。執行個體之間不加總，所以這是**下限**，實際次數可能更多。
- **兩層**：先看執行個體記憶體（同步決定，用完後不再查資料庫），再看資料庫已有的筆數（跨執行個體共用的上限）。多個執行個體同一瞬間開始時可能多出幾筆，每個執行個體最多 20 筆。刻意不用共用限流（`checkRateLimit`）：灌量會吃掉 Upstash 額度，`cloudflare_waf` 設定下又完全不計數。
- **不記未驗證的內容**：只有設定的金流代碼、內容位元組數與可信來源 IP（規則見〈客戶端 IP 信任規則〉）；不記 User-Agent、body、網址參數或任何標頭文字。彙總不記 IP。
- **不影響回應**：一律維持 401（付款人瀏覽器的 ReturnURL 維持 303 到原本的「未驗證」頁）。稽核讀寫失敗也一樣，每個時段向監控回報一次（`source = payment_signature_failure_audit`）；以前寫入失敗會變成 500，或讓綁卡 ReturnURL 顯示 `processing_failed`。
- **不影響合法通知**：簽章正確的通知完全不經過這裡，即使同一個 IP 已經超過上限也照常處理。

測試：`src/lib/payment-signature-failure-audit.db.test.ts`（真實 route、真實 PayUni 驗簽、兩個商家）。

**簽章正確、但結果無法處理的付款通知**（A19-05 審查 MINOR-2）：付款人的 ReturnURL 表單會經過自己的瀏覽器，外層 `Status` 又不在簽章內，所以可以改掉它、重複送出，以前每次都寫一筆 `payment_webhook_not_actionable`。現在比照綁卡通知，**同一筆交易、同一個結果 24 小時內只寫一筆**：

**同一個人工對帳事件通常只告警一次（A21-11）**：Notify 與 Return 會回報同一個事件，PayUni 或付款人也可能重送。「需要人工對帳」與「無法記錄」的 Sentry 告警用上面同一筆 `payment_webhook_not_actionable` 稽核判斷：24 小時內同一結果、同一原因已經記過就不再送。兩個通知同時到達時可能各送一次；查不到稽核時照送。第一次告警前中斷，下次重送會補送，因為稽核在告警之後才寫。財務結案後又被重新列入的事件會再告警一次；**例外**：重新列入已寫入、送出告警前中斷，而且 24 小時內已有稽核時，之後的重送不會補送，事件仍在待人工對帳清單，要從清單處理。

- 有人工對帳事件時，稽核照舊掛在事件上（`targetType = WebhookEvent`），同一事件、同一原因只寫一次。沒有事件時（等待付款、已入帳、無法建立對帳紀錄）`targetType = PaymentWebhookResult`，`targetId` 是金流＋結果＋原因＋訂單編號＋金流交易編號＋交易狀態＋付款方式的雜湊，只用已驗章的值，所以改外層 `Status` 或 `source` 不會產生新的一筆。
- 沒有訂單編號也沒有金流交易編號時分不出是不是同一筆交易，所以每次都記。
- 只少寫重複的稽核。回應碼、導向頁面、付款狀態、人工對帳事件與保留、Sentry 告警都不變；查詢失敗時照寫、不擋通知。

### 售完退款與月結（A9-01）

售完（含 A8-04 已取消訂單收到付款）的款項在收款當月先算成商家營收、金流費與平台費算成商家成本，退款時再扣回。A9-01 讓三種結束方式（平台 PayUni 退款、PayUni 自己送來的全額退款通知、以「已在金流後台全額退款」結案）對商家的月結結果相同，並在退款記帳前擋下月結鎖定。退款記在哪個月份維持 D-32／F-039（審查 MAJOR-1 選 B，主對話 2026-12-09）：記帳當月、跳過已鎖定的月份，不改記到收款月份。

- **以「已在金流後台全額退款」結案會記帳**（`src/lib/oversold-provider-refund.ts`，由 `closeManualReconciliationEvent` 在同一個 Serializable 交易內呼叫）。條件：事件是售完退款工作、備註必填（PayUni 退款編號或退款日期，伺服器驗證，沒填回 `closeError=note_required_provider_refund`、不寫任何資料）、找得到這筆事件**同一商家**的交易（`matchedTransaction` 以事件的 `vendorId` 綁定），而且事件 id 正是 `manual:oversold:<這筆交易 id>`（與月結鎖定檢查認定交易的方式相同）、交易是買家訂單的付款（與月結營收相同的條件 `SETTLEMENT_REVENUE_TRANSACTION_WHERE`，所以不需要方案費的退款投影）、帶有付款管線寫下的 `paymentOversold` 標記、狀態 `paid`／`partially_refunded`。記一筆 `processed` 的 `RefundRecord`：金額＝付款金額減交易已退金額，金流費、平台費＝交易紀錄的費用減已處理退款已退的費用（不為負），全部只取伺服器紀錄，不看表單、不呼叫金流；`providerEventId = manual-close:oversold:<交易 id>`（受 `("paymentTransactionId","providerEventId")` 部分唯一索引保護），月份照 F-039 取記帳當下、跳過已鎖定的月份。交易改成 `refunded`（以原狀態與原已退金額為條件更新，被改過就整筆重試或回 `closeError=conflict`），再走和平台退款相同的 `applyPaymentRefundAccounting`（售完訂單只記 `refund.oversold` 事件、不寫 `CommerceOrderRefund`、訂單維持原狀態）與 `applyPostRefundInTransaction`（庫存不變），提交後同樣呼叫 `applyPostRefundAfterCommit`。結果與平台 PayUni 全額退款（表單預填值）相同：當月營收、金流費、平台費淨額都是 0。稽核兩筆：事件的結案稽核 `after` 帶 `providerRefund`（退款紀錄 id、金額、兩項費用、月份）；交易本身另有一筆 `refund_payment_transaction`（`targetType: "PaymentTransaction"`，和平台退款同一個 action，`before`／`after` 為交易狀態、金額與費用，`after` 另帶 `source: "oversold_refunded_at_provider_close"`、`providerRefund` 與財務備註）。A8 詳細頁顯示「已結案，並在本系統記下這筆金流後台退款」（`close=refund_booked`），並說明退款記在本月（本月已鎖定時記在之後第一個未鎖定的月份）。
- **冪等**：只有「開啟中的工作被這次結案」才會記帳，第二次結案回 `already_closed`；同時兩次結案只有一次成功（另一次看到已結案或序列化衝突、不寫任何資料）；交易已是 `refunded` 時不再記帳；之後的已付款重送不變。若 PayUni 之後對這筆後台退款送來退款通知（審查 MINOR-3）：交易已是 `refunded`、有這筆 `manual-close:oversold:<交易 id>` 的已處理退款，而通知金額等於那筆退款時，`validatePaymentWebhookInvariants` 把它當成已記帳退款的重送（`duplicateRefundEvent`），事件照常處理完成（`processed`，原始通知留在 `WebhookEvent`），不新增退款、不改任何金額或狀態，也不變成要財務手動略過的失敗事件。金額不同的通知不是這筆退款，交易已沒有可退金額，照舊被拒。
- **PayUni 的退款通知先到（結案前）**（審查 MINOR-3）：webhook 全額退款（`refunded`）遇到帶 `paymentOversold` 標記的交易時，金流費、平台費不取通知帶的值（PayUni 通常不帶平台費），改成和上面相同的「交易費用減已處理退款已退的費用」，所以商家同樣不負擔費用；這筆全額退款也照既有規則自動把售完工作結案。部分退款通知仍用通知帶的費用，之後的全額退款（任何一種方式）會退回剩下的費用。
- **不記帳的情況**：以「其他」結案（只結案）；交易還有 `pending` 的平台退款保留時拒絕結案、不寫任何資料（`refund_in_progress`，A8 詳細頁提示先到退款對帳頁確認）；已全額退款（`RefundRecord` 金額必須大於 0，所以不另記只有費用的退款）；事件的商家找不到這筆交易、事件 id 不是這筆交易的、交易不是買家訂單或沒有售完標記（照舊只結案，不碰任何金額）。
- **A9-01 之前結案的舊資料**（審查 MINOR-2）：A9-01 之前以「已在金流後台全額退款」結案的工作沒有退款紀錄，交易仍是 `paid`，月結仍把它算成商家營收；鎖定檢查只看開啟中的工作，抓不到它們。唯讀偵測腳本 `scripts/oversold-unbooked-provider-closes.ts` 列出這些工作（另列以「其他」結案、交易仍未退款的工作供人工判斷；結束碼只由前者決定），只輸出 id、結案原因代碼、交易狀態、收款月份與數量，用法見 runbook。**補記退款不在 A9-01 做**：會動到月結金額，需要 owner 授權（後續項目）。
- **月結鎖定**：`lockSettlementAction` 在同一個 Serializable 鎖定交易內呼叫 `assertSettlementLockable`（`src/lib/settlement-period.ts`）：先檢查退款與結轉沒變（F-039），再數這個商家開啟中的售完退款工作，只要有一筆的款項是在這個月份結束前收的（或讀不到這個商家的這筆交易）就拒絕鎖定，回 `/admin/billing/settlements?error=oversold_refund_pending&settlement=<月結 id>`；月結頁說明原因，並列出擋住這筆月結的每一筆售完工作，各自連到 `/admin/billing/webhooks/<事件 id>`（審查 MINOR-1；網址的月結 id 只用來查詢，商家與月份取自月結紀錄）。這個商家開啟中的售完工作達到 500 筆讀取上限時直接拒絕鎖定並提示（審查 NIT-2，fail closed）。只擋鎖定，不擋產生月結草稿（讓財務先看到數字）。以「其他」結案的工作不再擋。
- **鎖定交易的寫法（A21-11）**：交易在 `src/lib/settlement-lock.ts`（`lockSettlement`）。佣金、推廣者出款與課程出款都用整批查詢與整批寫入（ledger 每 5,000 筆一次），不可以改回逐筆讀 ledger：以前約 600 筆佣金就超過 5 秒交易上限，之後怎麼按都失敗。仍是一個 Serializable 交易，不拆開，時限 30 秒；超過時回 `?error=lock_busy`，沒有任何變更。序列化失敗與死結（含 Prisma 沒有對應成 P2034 的 40P01）都回 `?error=conflict`。
  - **這個檢查的目的**（審查 MAJOR-1，選 B）：逼財務先把售完退款記帳，讓之後的月結一定扣回；它**不保證款項不先付出去**。退款記在記帳當月，所以常見的「月初鎖上個月」流程是：上個月收的售完款項先擋住上個月的鎖定 → 財務本月退款或結案，退款記進本月 → 上個月的退款沒變，不必重新產生就能鎖定，並照原數字撥出這筆款項 → 本月月結出現對應的扣回（退款金額與兩項費用；本月不夠扣時轉成負餘額結轉，見 F-039）。商家之後沒有營收或停用時，扣回可能收不回來，這是維持 D-32 的已知風險。付款與退款在同一個未鎖定月份時，退款直接抵掉營收，該月要先重新產生（否則 `stale_settlement`）再鎖定。
  - **擋的範圍**（審查 MINOR-1，主對話決定維持）：之前月份（甚至已鎖定月份）收的款項也會擋之後每個月的鎖定，直到工作處理完；只有月份結束後才收的款項不擋。代價是一筆沒處理的售完工作會延後這個商家之後所有月份的撥款，所以月結頁直接列出要處理的工作，runbook 也要求部署前先清查。

### 月結鎖定後才入帳的付款（A20-11）

金流的付款通知可能遲到（月底付款、次月通知、補單查詢 A-2 05、人工對帳、管理員重送），而每個月只鎖定一次。以前月結只看付款時間（`occurredAt`），原月份鎖定後才入帳的付款不會出現在任何月結，商家收不到這筆錢。

- **規則**：與退款相同（F-039／D-32），原月份已鎖定時記到「第一個未鎖定的月份」。付款第一次變成已付款時，`processPaymentWebhook` 在同一個 Serializable 交易內把該月份寫進 `PaymentTransaction.settlementMonthKey`（`latePaymentSettlementMonthKey`，`src/lib/settlement-period.ts`）；原月份沒鎖定就維持 NULL，代表付款時間的 UTC 月份。`occurredAt` 不改，仍是真正的付款時間。之後的重送、退款、拒付都不改這一欄。
- **只有一種讀法**：凡是要加總某個月結月份的付款，一律用 `settlementMonthPaymentWhere(monthKey, monthRange(monthKey))`（`src/lib/settlement-month-scope.ts`），不可以只用 `occurredAt`。目前使用者：`calculateSettlement`（商家與平台月結頁、帳單、撥款批次都讀它寫下的結果）、鎖定檢查、課程分潤出款、用量頁「本月成交額」。報表、訂單、直播成效看的是「何時付款」，仍用 `occurredAt`。
- **範圍**：只有商家營收付款（`SETTLEMENT_REVENUE_TRANSACTION_WHERE`：`buyer_order`，或有訂單的 `unclassified`）。平台方案費、帳單付款、未分類付款的規則不變。
- **費用**：總額、金流費、平台費都在併入月計算。聯盟佣金與平台月費規則不變。商家自收（byo）的月結沒有撥款，併入月只多列出營收。撥款與否看**併入月**的方案收款方式；併入月沒有方案時視為平台代收，照樣產生月結（見下一節）。
- **退款**：退款月份不會早於付款的併入月（併入月是第一個未鎖定月份，退款也取第一個未鎖定月份），所以同月互抵、跨月扣回、負餘額結轉都照 F-039。
- **鎖定前檢查**（`assertSettlementLockable`，依序）：
  0. 平台費用還沒開帳單（A21-01，在鎖定交易之前檢查）→ `draft_before_month_end`／`invoice_missing`，見〈帳單金額的規則（A21-01）〉。
  1. 月份還沒結束（UTC；台灣時間次月 1 日 08:00）→ `month_not_ended`。平台月結頁在那之前不顯示鎖定按鈕。
  2. 本月要扣抵的負餘額來自還沒鎖定的較早月份 → `carry_source_unlocked`，月結頁寫出要先鎖哪個月（`openCarrySourceMonths`）。先鎖本月會把還可能改變的扣抵固定下來，來源月份之後就無法重算（`carry_forward_target_locked`）。
  3. 退款或結轉改變（F-039）、付款總額或費用改變（A20-11）→ `stale_settlement`，請財務重新產生。選擇擋下而不是自動納入，因為鎖定的金額必須是財務看過的那一份；帳單也是在產生時寫入。付款檢查是兩個彙總查詢，不隨付款筆數增加往返次數。要不要核對費用與撥款，由**該月方案的收款方式**決定，不由草稿上的 0 推斷：平台代收的月份，草稿的撥款基數必須等於營收減費用；商家自收的月份必須是 0。草稿產生後收款方式變了也會回 `stale_settlement`。
  4. 開啟中的售完退款（A9-01）→ `oversold_refund_pending`。
- **併發**：入帳交易讀「哪些月份已鎖定」、寫付款；鎖定交易讀付款、寫 `lockedAt`。兩者重疊時 PostgreSQL 一定中止其中一個：入帳會自動重試並改記下一個月；鎖定回 `conflict` 或 `stale_settlement`。
- **看得懂**：商家月結頁與平台月結頁都在併入月列出「本期包含先前月份的付款」（原付款月份、筆數、付款金額、訂單編號，最多 20 個）。
- **課程講師與團隊分潤（F／G）**：原本有同樣的漏付，而且遲到的分潤會讓原月份的待出款與帳目不符、永遠無法登記為已出款。出款的彙總、詳細頁與登記出款都改用同一個月份規則。**推廣佣金**用自己的 `AffiliateCommission.monthKey`（A20-04），與付款的月份在同一個入帳交易、由同一個付款時間、同一個 `firstOpenSettlementMonthKey` 決定，所以同一筆遲到訂單的付款與佣金落在同一個月份，由那個月份的同一次鎖定一起結算。例外只有佣金比付款晚建立（重送補建）：佣金取補建當時的第一個未鎖定月份，可能比付款晚，但一定是還會鎖定的月份。
- **已知限制**：付款所屬月份鎖定後，金流又送來不同的手續費時，不會重算已鎖定的月結（既有行為）。下面的腳本會列出差額（`feeDifferences`），由財務決定是否補調整。
- **A20-11 之前漏掉的付款**：不自動改任何資料，也不改已鎖定的月結。唯讀腳本（正式站要 owner 授權，`DATABASE_URL` 由核准的 shell 注入）：

  ```sh
  DATABASE_URL=<由核准的 shell 注入> node --import tsx scripts/settlement-missed-payments.ts
  ```

  它比對每個已鎖定月結存下的總額與該月付款現在的總額，列出不同的月份、鎖定後才入帳的付款（以伺服器寫訂單事件的時間為準），以及應補給商家的 `missedNetCents`（總額減金流費、平台費；之後的退款已在退款當月扣過，不再扣一次）。`explained: true` 表示列出的付款剛好等於差額；`false` 要逐筆查，不可直接補。每一列都有 `collection`：`platform` 平台代收、`merchant` 商家自收；商家自收的月份不撥款，`missedNetCents` 固定是 0。另外列出三種，都只列出、不改帳：
  - `monthsWithoutSettlement`：月份已結束、有收款（`paymentCount`）、要扣回的退款（`refundCount`）或要扣回的結轉（`carriedInCents`，負數），但沒有月結。從最早的月份開始，到平台月結頁產生該月月結即可。
  - `unpaidPlatformMonths`：月結已算進這些付款，但錢是平台收的（付款的 `paymentMode = 'platform'`），月結撥款基數卻是 0。`platformNetCents` 是平台收到、扣掉費用與退款後的淨額。先查該月方案的收款方式為什麼是商家自收，不要直接補。
  - `feeDifferences`：已鎖定月份的手續費與付款上現在的手續費不同。`owedToMerchantCents` 正數是少撥給商家，負數是多撥。
  結束碼 0＝四種都沒有、1＝至少一種有、2＝設定或讀取失敗。每種最多 500 列，超過時列在 `truncated`／`truncatedLists`。
  補回：平台收款的商家，由財務在該商家**未鎖定**月份的月結用「人工調整」補 `missedNetCents`（既有流程：必填原因、達門檻要第二人核准、寫 audit），原因寫上交易 id。調整只收整數新台幣，有角分時由財務決定進位。商家自收的月份不用補。腳本之後仍會列出已補的月份（已鎖定的月結不變），所以補之前要先查該交易 id 是否已在調整紀錄裡。
- **A20-11 之前漏掉的課程付款（講師出款卡住）**：這種付款的 `settlementMonthKey` 是 NULL，遲到的分潤仍算在原月份，原月份的待出款與帳目不符，登記「已出款」與「作廢」都會回 `conflict`。人工調整只補商家，解不開講師出款，畫面上也沒有其他做法。處理方式是工程人員在 owner 授權下，把該筆付款的 `settlementMonthKey` 設成這個商家第一個未鎖定的月份（就是現在新付款的規則），再重新產生那個月的月結：商家款項與講師分潤都改由那個月結算，原月份的待出款恢復相符、可以登記。**這和人工調整只能擇一**；已經用人工調整補過商家的付款不可以再改月份，否則會重複撥款，要先由財務沖回該筆調整。
- **舊的遲到佣金與舊的遲到付款不一樣**：A20-04 之前留在已鎖定月份的推廣佣金，會在同一商家下次鎖定月結時自動移到第一個未鎖定月份；A20-11 之前漏掉的付款不會自動移動，要照上面兩點人工處理。
- **部署順序**：migration（欄位、索引）先於程式。新舊程式同時執行時，舊程式不認得這一欄，只會少算、不會重複算；為避免少算，**部署期間不要產生或鎖定月結；部署後先重新產生草稿再鎖定**（步驟見 `docs/production-database-runbook.md` §9.5）。

### 月結用哪個方案、沒有方案時怎麼算（A20-11 第二輪）

以前月結與排程只看「目前 `active`」的訂閱。商家在月初換方案、或方案款全額退款之後，上個月就算不出月結，平台代收的錢撥不出去（審查 MAJOR-1／2、12-16 金流稽核 M-4）。

- **月份決定方案**：月份 M 的方案是到 M 月底仍有效的訂閱（`startedAt < 月底`，`endedAt` 為空或 `>= 月底`；月底指次月 1 日 00:00 UTC）中 `startedAt` 最新的一筆，只收真的啟用過的 `active`、`ended`。`pending_payment`／`payment_failed`／`payment_superseded` 沒啟用過，預約下個月才換的 `scheduled`（與取消後的 `schedule_cancelled`，A22-03）還沒啟用，`payment_refunded` 已全額退款，都不算。系統有四處會寫 `ended`，都只結束原本 `active` 的訂閱：方案付款入帳、改選免費方案與預約的較便宜方案生效，會在同一交易換成新方案；平台管理員結束封測方案（`endBetaPlan`，A21-05）沒有接續的方案，規則仍成立——封測涵蓋到月底的月份算封測方案（費用全是 0），月中結束的那個月沒有方案，買家款照常月結撥款、不開帳單。條件只寫在 `src/lib/settlement-plan.ts`，月結計算、排程、鎖定檢查、兩個月結頁與找漏腳本都用它，不可以另寫一份。
- **換方案的月份**最多只有一張帳單，用月底時的方案；新方案在那個月付款開通的，月費已在選方案時付清，帳單不再收（A21-01）。月份結束後才換方案，那個月仍用舊方案。
- **月中換方案、新方案又全額退款**：那個月沒有方案，不開月費帳單，買家款照常撥。舊方案在月中就結束了，不會因為新方案退款而被當成整個月的方案來收費（第二輪複查 MAJOR-1）。
- **方案首期款全額退款（決策，2026-12-25）**：退掉的是開通時那一筆，但該訂閱之後在任何月份都不再算方案。退款前已開的帳單照常要付，系統不作廢也不改金額；退款時還沒開帳單的月份不補收月費。因此重新產生已開帳單的月份時，月結的月費會是 0，帳單仍是原金額，這是預期的，不影響撥款；要不要改帳單由財務另外處理。
- **沒有方案、但當月有錢**（已收款的商家營收付款、當月入帳的退款、上期結轉，或已有草稿）：照樣產生月結，視為平台代收（買家結帳一律由平台收款）。月費、超額費、金流月費、聯盟管理費都是 0；付款上記錄的金流手續費與交易服務費照扣，因為撥款是用它們算的。**不建立也不修改帳單**，之前已開的帳單維持原樣。
- **沒有方案也沒有錢**：手動產生回 `missing_subscription`，月結頁說明不需要月結，不寫任何資料。
- **排程對象**：有方案涵蓋上個月的商家，加上上個月有錢的其他商家（`vendorIdsWithSettlementMoney`，四個分組查詢，不逐商家查），每家一次。沒有方案時帳單日用預設 5。結果的 `settledWithoutPlan` 是「沒有方案但有產生月結」的家數（包含在 `processed` 內）。
- **帳單已付款或已退款時仍可重新產生**（還沒付款的帳單見〈帳單金額的規則（A21-01）〉）：帳單完全不動；月結更新付款、退款、手續費、結轉與撥款。月費、超額費、金流月費、聯盟管理費沿用帳單的金額，交易服務費與金流手續費用新算的值。金額不同時，同一交易寫一筆 audit `settlement_paid_invoice_kept`（各欄位的帳單金額與新算金額；排程每次重算都會寫，直到該月鎖定），月結頁提示帳單沒有變，排程計入 `terminalInvoiceConflicts`（也包含在 `processed` 內）。差額要不要另外收退，由財務決定。
- **看得見還沒有月結的錢**：平台月結頁「有款項但還沒有月結」列出最近 3 個已結束月份的商家與月份（最多 50 列，一次彙總查詢），並分開寫出「有收款」、「要扣回的退款」、「要扣回的結轉」的筆數與金額。只有退款或結轉的月份也會列出：沒有產生月結時，之後的月份仍可以鎖定並全額撥款，這筆錢就少扣了；補產生該月月結後，負餘額會結轉到下一個未鎖定的月份扣回。「帶入產生月結」只預填既有表單，送出時照常驗證。更早的月份用上一節的腳本找。兩處共用 `src/lib/settlement-month-sql.ts` 的 `monthsWithoutSettlementSql`。

### 已取消訂單收到付款（A8-04）

訂單已是 `cancelled` 時才到的已驗證付款，以前在訂單轉換丟「Cancelled orders cannot be paid」，整筆回滾、付款通知一直失敗重試（錢已被金流收走）。A8-04 起比照「付款後商品已售完」記帳，售完原因為 `order_cancelled`：

- 只有「這次通知讓交易從未付款變成 `paid`」才走這個分支（交易原本的狀態不是 `paid`）。交易早已 `paid`、訂單之後才被改成 `cancelled` 的重播照既有冪等路徑：同一個 eventId 的重播什麼都不改，不同 eventId 的重播在訂單轉換被拒（「Cancelled orders cannot be paid」）並整筆回滾；兩者都不寫 marker、不開退款工作、不動庫存。
- 判斷在庫存步驟之前（`applyCancelledOrderPaidInventory`，以 `vendorId`＋`primaryPaymentTransactionId` 讀訂單）：訂單是 `cancelled` 就**不重扣庫存**；保留若還是 `reserved`，在同一交易釋放回可售（`releaseReason = order_cancelled`，之後不能被結帳恢復重新取得：`reacquireReleasedCheckoutInventory` 的允許清單不含它）；已釋放的保留不動。保留若是 `committed`（已交付）**一律拒絕**，丟專屬錯誤 `Cancelled order payment has a committed reservation; manual review required.`（資料不一致、重試也一樣，需人工處理；歸類 `inventory_conflict`、整筆回滾），不會把已交付的件數加回庫存。
- 其餘與售完相同：交易 `paid`（金額取伺服器紀錄）、`paymentOversold` marker（`cause: order_cancelled`）、`payment.oversold` 訂單事件（訂單維持 `cancelled`）、一筆 `manual:oversold:<交易 id>` 待退款工作（`payload.reconciliation.cause = order_cancelled`）、AuditLog、所有「交易 paid」的下游都跳過、提交後告警一次（訊息 `Paid checkout for a cancelled order`、`operation=paid_after_order_cancelled`、`status=order_cancelled`、fingerprint `payment-paid-order-cancelled`；`operation` 與 fingerprint 都和售完的 `oversold_after_expiry` 分開，監控依任一欄位分組都不會混在一起）。付款事件本身標 `processed`，回呼回 200，不再重試；重送與重複事件只確保工作存在。
- 退款：`reconcileCommerceOrderRefundForPayment` 對帶 `payment.oversold` 事件的 `cancelled` 訂單也走售完分支（記 `refund.oversold`、不寫 `CommerceOrderRefund`）；全額退款自動結案；手續費政策同售完（不是成立的銷售）。
- 呈現：同一套售完狀態判斷（`oversold-payment-state.ts` 把 `cancelled` 納入），文字依訂單狀態切換——買家「已收款・訂單已取消」／「已退款（訂單已取消）」，商家「取消後收款待處理」／「取消後收款已退款」，時間軸「訂單已取消後才收到款項（待平台退款）」；A8 詳細頁標題「訂單取消後才收到款項」。三處都依**訂單狀態**判斷（`oversoldOrderReason`；A8 詳細頁讀這筆交易經 vendor 綁定關聯的 `primaryCommerceOrder.status`），不看工作項目的 `cause`，所以同一筆款項在各頁說法一致。商家 `status=oversold` 篩選與 A8／A6 的「超賣待退款」計數也包含這些訂單。
- 目前系統沒有把訂單改成 `cancelled` 的功能（只有資料修正或日後的功能會產生），這是防禦性處理。`draft` 訂單收到付款仍維持既有失敗路徑（「Order cannot accept this payment transition.」、整筆回滾），有測試鎖住。
- 尚未處理（後續）：已取消後才收到款項的訂單，折扣碼使用（`confirmDiscountCodeRedemption`／`releaseDiscountCodeRedemption`）與加購抵扣（post-purchase credit）都不會被確認或釋放，因為訂單沒有轉 `paid`、也沒有走過期釋放。日後加入取消功能時，應在取消當下一併釋放保留的庫存、折扣碼使用與加購抵扣。

### 庫存不可為負（A8-04）

`Product.inventory` 有資料庫限制 `Product_inventory_nonnegative_check`（`inventory >= 0`，欄位 NOT NULL）。所有扣庫存的寫入原本就帶 `inventory >= 數量` 條件，限制不會在正常流程觸發；若觸發（未來的寫入或觸發器），結帳與結帳恢復得到 `InventoryUnavailableError`（結帳回 409「售完」），晚到付款的重扣得到既有的 `inventory_conflict` 失敗（整筆回滾、重試），都不會把含資料列內容的資料庫錯誤往外傳。Migration 把既有負庫存改成 0 並逐筆寫 AuditLog（`product_inventory_negative_reset`，只有前後數值，以及當下仍被保留佔住的件數 `committedReservationUnits`／`heldReservationUnits`）。這些件數在之後退款或保留釋放時會照原本的保留加回庫存，但它們早已算在被歸零的負值裡；請商家等那些退款處理完再調一次庫存（runbook：`docs/operations/prisma-migration-guards-runbook.md` §9）。

### 訂單逾期後先確認付款結果，再提供重新付款（PAY-09，A19-01）

`expired` 只代表我們的庫存保留到期，不代表買家沒付款：PayUni 的通知可能遺失或還在重試。以前買家頁面一逾期就顯示「重新付款」，已付款的買家可能付第二次。現在所有會引導買家再付一次的入口都問同一個純函式 `buyerRepayDecision`（`src/lib/buyer-repay-guard.ts`），結果只有四種：

| 結果 | 意思 | 買家看到 |
|---|---|---|
| `none` | 不是未付款結束的訂單，或已收款待退款 | 不提供付款 |
| `confirming_evidence` | 有證據可能已付款 | 「正在確認付款結果，請先不要重複付款」，只有客服與查看訂單，**絕對不出現重新購買** |
| `confirming_window` | 還在確認期，或補單查不到結果而財務還沒結案；沒有任何付款證據 | 「正在確認付款結果，若已完成付款請不要重複付款」，另有次要動作「我確定還沒付款，重新購買」 |
| `retry` | 可以重新付款 | 原本的重新付款／恢復入口 |

- **判斷順序**：
  1. 訂單不是 `payment_failed`／`expired`，或有 `payment.oversold` 事件 → `none`（售完由〈付款後商品已售完〉的呈現處理）。
  2. 有等待處理的已付款通知（同一套 A17 比對 `findPaymentsAwaitingPaidWebhook`，但**不設 72 小時上限**：那個上限只為了讓庫存不要永遠卡住，不代表買家沒付款；庫存釋放仍是 72 小時），或有開啟中、可能已收款的人工對帳事件（同商家、`matchedTransaction` 是這筆交易；`trade_expired` 與 `provider_pending_exhausted` 代表沒收到款項、`query_attempts_exhausted` 與 `window_expired` 只代表查不到結果，都不算）→ `confirming_evidence`，不受確認期限制，`payment_failed` 也一樣。
  3. 交易本身已收款但訂單沒有轉 `paid` → `confirming_evidence`。
  4. `payment_failed`（金流明確回失敗）→ `retry`，立即可重試。
  5. `expired` 且確定沒付款 → `retry`：PayUni 已驗章回覆逾期（`trade_expired` 事件，或補單 `closed / provider_expired`），或 `demo` provider（沒有遠端交易）。
  6. `expired` 而補單放棄時仍查不到結果（`query_attempts_exhausted`、`window_expired`）→ `confirming_window`，直到財務結案：提醒不要重複付款，買家確認後可重新購買。
  7. 其他 `expired` → 確認期內 `confirming_window`，之後 `retry`，並附「若你已完成付款，請先聯絡我們確認，不要重複付款。」
- **確認期 80 分鐘**（`REPAY_CONFIRMATION_WINDOW_MS`，從保留實際釋放時間 `InventoryReservation.releasedAt` 起算，約為結帳後 1 小時 50 分）＝付款頁期限 10 分鐘（保留到期前一刻仍可能拿到舊表單）＋通知餘裕 10 分鐘＋補單在這個時段最長的查詢間隔 1 小時（`paymentReconcileDelayMs(3)`；補單約在結帳後 15、30、60、120 分鐘查詢）。所以確認期內一定有一次補單查詢晚於買家最後可能付款的時間；`buyer-repay-guard.test.ts` 用實際的補單間隔鎖住這一點，改任何一個常數都會重新推導。補單間隔在 `src/lib/payment-reconcile-schedule.ts`。
- **重新購買（`confirming_window`）**：沒付款就離開的買家不必等 80 分鐘。按鈕（`src/components/repurchase-button.tsx`，沿用 `ConfirmActionButton`）一定先問「確定還沒有付款嗎？」並說明已付款會重複付款、請先聯絡客服，確認後才進入。能不能給由伺服器決定：`BuyerRepay.repurchaseHref` 只在 `confirming_window`、訂單沒有加購抵扣、而且有商品時才有值；**折抵訂單一律沒有**，不會退回全額結帳。
- **同一個分頁的舊訂單紀錄**：結帳頁把訂單識別存在該分頁的 `sessionStorage`，回到同一商品的結帳頁會先問 recovery API，而不是直接顯示新結帳。所以這裡一定要有重新購買，否則買家會卡住。買家確認後，結帳頁會**再問一次伺服器**（10 秒沒回應當作查詢失敗）；只有伺服器再次明確回 `PAYMENT_CONFIRMING` 且 `repurchaseAllowed: true` 才換新識別碼、開始新的購買。訂單已付款、出現付款證據、回應讀不出來或查詢失敗，都不清除舊紀錄，也不換識別碼。
- **只確認一次（A21-06 M7）**：買家在結果頁或訂單查詢確認「還沒付款，重新購買」後，結帳頁直接進入可填寫的表單，不再問同一個問題。
  - 確認紀錄放在這個分頁的 `sessionStorage`（`saveRepurchaseConfirmation`：商家、商品、舊訂單識別碼、時間），由 `BuyerRepay.repurchaseOrder` 提供，和 `repurchaseHref` 一起給。它**不在網址上**，帶參數或分享連結都不能略過確認；結帳頁一讀就刪，只用一次，5 分鐘內、而且和這一頁要問的舊訂單是同一筆才算數。
  - 確認紀錄本身不授權任何事：結帳頁仍先問 recovery API，只有伺服器當下回 `repurchaseAllowed: true` 才進表單。剛好已付款、出現付款證據、仍可付款、沒有庫存或查詢失敗，都照原本的畫面顯示。
  - 伺服器允許重新購買時一併回 `repurchaseKey`：由舊訂單的識別碼固定推導（`src/lib/checkout-repurchase-key.ts`）的新訂單識別碼。兩個分頁同時確認會拿到同一個，`(vendorId, checkoutIdempotencyKey)` 唯一鍵保證只建立一筆新訂單。換用前先問這個新識別碼是否已有訂單，有就顯示那一筆，不給空白表單。在結帳頁上按「重新購買」走同一段流程。
  - **送出時伺服器再判斷一次（A21-06 審查 m-2）**：重新購買的表單可能開著很久，這段時間舊訂單可能付款成功。結帳頁送出時帶舊訂單的識別碼（`replacedIdempotencyKey`，不可猜的 UUID；訂單 id 不算），`assertReplacedOrderMayBeBoughtAgain`（`src/lib/checkout-replaced-order.ts`）先驗證新識別碼確實由「這個商家＋這個商品＋舊識別碼」推導，再用同一組商家與商品查舊訂單，並用同一個 `buyerRepayDecision` 判斷。查商品之前問一次，建立訂單的 Serializable 交易裡再問一次；不允許就回 409 `REPLACED_ORDER_CHANGED`，整筆回復，不占庫存與優惠券。
  - 剛付款、有付款證據、舊訂單仍可付款、別的商家或商品的訂單、不存在的訂單，**回答完全相同**，不透露是哪一種。結帳頁說明「原訂單可能已經付款成功，這次沒有建立新訂單」並提供查看訂單的連結，同時把這個分頁換回舊訂單的識別碼；重新整理就顯示舊訂單目前的狀態。
  - 沒帶這個欄位的舊頁面，行為與以前相同。舊的伺服器看不懂新欄位（`replacedIdempotencyKey`、`displayedPrice`）會在讀寫任何資料前回 400，新頁面會去掉該欄位再送一次，等於當時的行為。
- **沒有庫存時不提供重新購買（A20-06 m-1）**：商品庫存是 0 時（可能就是被買家自己的訂單占住，釋放 job 每 5 分鐘才跑），結帳頁不顯示重新購買、「確認後開始新訂單」與可重新購買的時間，也不清除識別碼與訂單紀錄，改請買家稍後重新整理。庫存釋放後重新整理，就照原流程購買。若一直沒有庫存（真的賣完），買家看到的是同一段說明，不能購買。
- **跨頁面的舊訂單**：識別碼依「商家＋商品」共用，舊訂單紀錄則依頁面路徑存放。買家在銷售頁（`/lp/.../checkout`）下單、再從 `/checkout/<vendor>/<product>` 進來時，這個路徑沒有紀錄；結帳頁改用該商品現有的識別碼去問同一支 recovery API，不再先顯示空白表單、送出時才被拒絕。
- **套用的入口**：`/checkout/result`（重新付款、恢復加購）；`/support/orders` 與 `/support/orders/<grantId>`、`/support/requests`（不再只寫「付款逾期」）；結帳頁的「上次的訂單」與 `/checkout/recover/<grantId>`（`POST /api/payments/checkout/recovery` 回 409 `PAYMENT_CONFIRMING` 與布林值 `repurchaseAllowed`；不是 `true` 就不提供重新購買）；購買後加購（兩種確認中都先擋；前一筆 PayUni 加購逾期會釋放抵扣，加購會再次出現）：結果頁不顯示加購連結、`/checkout/offer` 顯示確認中、`POST /api/checkout/upsell` 的 `accept` 回 409，畫面說明前一筆加購付款正在確認。
- **加購期限已過就不叫買家等**（A20-06 r-2，`sourceOrderAddOnHolds`）：原訂單付款滿 24 小時或已出貨後（`postPurchaseSourceLapsed`，與能不能加購同一個判斷），前一筆加購若沒有任何付款證據，上述三處改說「加購已結束」（API 代碼 `ADD_ON_ENDED`），並提醒如果先前已付款請不要重複付款。有付款證據（`confirming_evidence`）時照舊說付款確認中。
- **只讀、綁商家**：訂單來自買家 grant（或結帳自己的 key），每個查詢都再綁 `(vendorId, orderId)`；不寫入、不改訂單或金額。
- **原訂單的資料填錯（A20-06 R-1）**：找回待付款的原訂單時，買家填的資料必須和原訂單相同。當時 Email 填錯又沒付款的買家，畫面會說明三條路：等到庫存保留到期（recovery API 的 `repurchaseAvailableAt`，折抵訂單不提供）後重新整理就能重新購買；用當時填的 Email 繼續原訂單；或聯絡客服。不顯示當時填的資料，連遮罩也不給。送出被拒絕時，文字說明可能是資料和原訂單不同，不再說「商品可能已售完」。
- **限制**：
  - **付款失敗後能否在原付款頁再付成功，尚未證實**（A20-06，2026-12-24 查官方公開文件：沒有說可以，也沒有說不行）。目前 `payment_failed` 立即可重試；若 Sandbox 證實可以再付，買家在原頁再付又另開新訂單會付兩次，要改成先確認。來源、影響與建議見 `docs/launch/payuni-tradestatus-mapping.md` §5.1。
  - **買家不能提早放棄待付款的原訂單**（A20-06 評估後決定不做）：結帳後最多約 30 分鐘內，同一個分頁不能改開新訂單。原因是伺服器查不到付款證據，不等於沒有付款：買家可能正在另一個分頁輸入卡號、銀行可能剛授權而通知還沒到，PayUni 的 `UNKNOWN` 也可能之後才成功；信用卡付款頁也沒有公開的「取消未付款交易」API（官方文件的取消只有超商代碼）。提早作廢並釋放庫存，會讓買家付到兩筆，或讓已付款的人買不到。等保留到期再讓買家確認後重新購買，才涵蓋得到這些情況。
  - **重新購買剩下的時間差**（A21-06 審查 m-2）：伺服器只看得到已經存進資料庫的付款結果。買家在舊付款頁付款成功、但通知還沒存進來，或在建立新訂單的交易開始之後才存進來，仍會建立新訂單；新訂單建立後舊訂單才付款也一樣。這時買家會有一筆已付款、一筆待付款的訂單；兩筆都付了，要由客服退其中一筆。重新購買在保留 30 分鐘到期後就提供，而到期前一刻才打開的舊付款頁最長還能再付 10 分鐘，所以這段時間最需要注意；之後只剩遲到或遺失的通知。同一個新識別碼的重送取回那筆已建立的新訂單，不再看舊訂單。
  - 這是引導，不是禁止付款：買家從商品頁、直播或到達頁重新開始結帳，仍可建立新訂單。
  - Production 沒開 `PAYMENT_RECONCILE_ENABLED` 時，遺失的通知不會被查到，確認期過後只剩提醒文字。釋放 job 若延遲超過約 1 小時，補單的查詢間隔已拉長到 2 小時，確認期內不保證有一次查詢。
  - `confirming_window` 靠買家自己聲明沒付款；若他其實付了款而通知遺失，仍可能重複付款，要由補單發現後退款。
  - 訂單逾期**之後**才收到金流明確失敗（補單記 `settled / failed_applied`）時，仍當成結果未明。一般訂單可確認後重新購買；只影響折抵訂單與加購，最多多等 80 分鐘（A19-01 審查 m-4，決定不改）。

### 失敗付款通知的重試分商家輪流（A21-04，2026-12-25）

- `/api/jobs/webhook-retry` 每輪最多重試 20 筆，由 `processDueWebhookRetries` 以一個查詢排序：每家商家先各一筆，再各第二筆，單一商家大量失敗不會擋住其他商家。同一商家內順序不變：租約過期的 `retrying`（最舊先），再依 `nextRetryAt`。
- 事件要處理成功才會寫入 `vendorId`，所以失敗事件以（金流商、訂單編號）對到 `PaymentTransaction` 取得商家；這只決定順序，入帳仍由付款管線自行確認商家。對不到付款的事件合為一組。不採用事件內容自稱的商家。
- 從 request 開始 240 秒（`WEBHOOK_RETRY_DEADLINE_MS`）後不再開始新的事件，沒處理到的維持原狀，下一輪再處理；回應的 `leftAtDeadline` 是這一輪因時間用完而留下的筆數。兩輪重疊時，另一輪已經重試過的事件（`retryCount` 或 `updatedAt` 已變）不會在同一時間再試一次。重試間隔、次數上限、告警與租約恢復規則不變。
- 回歸：`src/lib/webhook-retry-fairness.db.test.ts`。

### 付款通知遺失時的主動查詢（A-2 05）

PayUni 的 Notify 整個遺失時，`/api/jobs/payment-reconcile`（`JOB_SECRET`，每 5 分鐘，與 webhook-retry 同頻率）主動向 PayUni 交易查詢並補單。權威實作是 `src/lib/payment-pending-reconciliation.ts`；查詢只在 adapter 的 `queryPendingPayment`（`src/lib/payment-providers/payuni.ts`，唯讀、只帶 `MerTradeNo`、回應必須通過 HashInfo 與解密）。

- **開關**：部署環境要設 `PAYMENT_RECONCILE_ENABLED=true` 才會執行；沒設（含 Production 預設）時回 `skipped: "disabled"`，不掃描、不查詢、不寫入。另外 PayUni 未設定（`checkoutReadiness` 不是 `ready`，含 Preview＋正式商店）時回 `skipped: "provider_unavailable"`。
- **掃描**：PayUni、`paymentMode = platform`、狀態 `pending` 或 `expired`（`expired` 是本地庫存保留 30 分鐘逾時，不是 PayUni 的決定；既有規則允許逾時後 paid）、建立 15 分鐘到 3 天、沒有 `paymentManualReconciliation` 保留（自己這列仍 active 的例外，見下）、且還沒到期前不重查。partial index `PaymentTransaction_payuni_reconcilable_createdAt_idx` 只收 PayUni 的 pending／expired 交易。每輪最多 20 筆，依商家輪流（每家最早到期的一筆排在任何一家的第二筆之前），40 秒後不再開始新的查詢，每次查詢最多 10 秒。
- **狀態**：每筆交易一列 `PaymentPendingReconciliation`（`vendorId`＋交易 id 複合外鍵）。認領＝在查詢前以「目前次數與到期時間」條件更新次數與下次查詢時間，所以兩個重疊的 run 只有一個會查。等待 15 分鐘、30 分鐘、1 小時……最長 12 小時；最多查 10 次（約在結帳後 52 小時）。
- **入帳只走回呼路徑**：查到 `TradeStatus 1`＋`PaymentType 1`＋`DataSource A` 且沒有退款或請款取消時，組成與 UPP Notify 相同的 payload（同一個 event id `TradeNo:1`、同樣不帶手續費、幣別、商家與推廣碼），與回呼共用同一列 `WebhookEvent` 與 claim（`src/lib/payment-webhook-event-claim.ts`），再以伺服器紀錄的 vendor／交易／訂單編號作為 expected scope 交給 `processPaymentWebhook`。佣金、庫存、訂單、權限、收據、追蹤與 `payment_paid` 自動化都在同一條管線，結果與回呼一致（`payment-pending-reconciliation.db.test.ts` 以快照比對兩條路徑）。`2`／`3` 同樣以失敗回呼的 event id 入帳為 failed。
- **退款與請款判斷**（官方交易查詢 Ver 2.0 信用卡欄位）：以 `RefundStatus`／`RefundType`／`RefundAmt` 判斷是否有退款；`RemainAmt` 只在 `CloseStatus = 2`（請款成功）時與 `TradeAmt` 比對；`CloseStatus` 1／7／9（申請中、處理中、未申請）或沒有這個欄位時不看 `RemainAmt`，照常入帳；`CloseStatus = 3`（請款取消）轉人工（`capture_cancelled`），表外的值也轉人工（`close_status_unknown`）。**待 Sandbox 驗證**：請款前 `RemainAmt`／`CloseAmt` 的實際值、授權取消是否以 `CloseStatus 3` 呈現、自動請款商店付款後幾分鐘內回報的 `CloseStatus`。
- **只入帳一次**：回呼與補單同時到達時，誰先 claim 到 `WebhookEvent` 誰處理；另一方得到 processed（重複）或 503（PayUni 會重送）／下輪再看。管線本身仍是 Serializable 交易，事件結案時再比對 claim。事件被別人持有到第 10 次查詢時轉人工（`event_in_progress_exhausted`）。
- **金額**：只取自伺服器的交易紀錄。PayUni 回傳的 `TradeAmt` 與交易金額不同時不入帳，轉人工並告警（管線內的不變式也會再拒絕一次）。
- **不改狀態的結果**（買家訂單；商家的方案與帳單付款在這裡關閉，見〈平台方案與帳單付款：放棄、改選、重複扣款與金額不符〉）：`4`（逾期，未收款）停止查詢、不改狀態（保留期限照常釋放）；`0`／`8`／`9` 或 `DataSource B` 下輪再查；`QUERY03001`（已驗章的查無）下輪再查。查滿 10 次仍查無時，**只有每次都查無**才停止（`closed`，PayUni 沒有這筆交易＝沒有收款，不需要人工）；曾經查到過交易（`providerTradeSeen`）後又查無的轉人工（`not_found_after_trade_seen`）。每輪只要有查無，就送一筆含數量的 warning（`operation=not_found_summary`），用來發現商店代號或環境設錯。
- **人工處理的界線**（`needs_manual_review`，同時在平台後台 webhook 頁新增一筆 `needs_manual_reconciliation` 事件 `manual:reconcile:<訂單編號>:<原因>`、Sentry `payment-reconcile-manual-review`、AuditLog `payment_reconcile_manual_review`）：
  - 可能已收款、會在 pending 交易加上 `paymentManualReconciliation` 保留（jsonb 合併，不覆寫其他 metadata），庫存不被逾期釋放：金額不符（`amount_mismatch`）、非信用卡收款（`payment_type_not_allowed`）、表外的 TradeStatus（`trade_status_unknown`）、PayUni 已退款但本地從未入帳（`refunded_at_provider`）、請款取消（`capture_cancelled`）、表外的請款狀態（`close_status_unknown`）、同一訂單編號有多筆交易且其中一筆 `TradeStatus 1`（`multiple_trades`）。
  - 不保留交易：多筆交易但都沒收款（`multiple_trades`）、查詢錯誤（網路、簽章、解密、格式）查滿 10 次（`query_attempts_exhausted`，error）、PayUni 一直停在待付款（`provider_pending_exhausted`，warning）、曾查到又查無（`not_found_after_trade_seen`）、事件被持有到上限（`event_in_progress_exhausted`）、交易超過 3 天視窗但補單列仍 active（`window_expired`，每輪先掃）、事件已在人工佇列，或是已用盡重試、但不能自動恢復的事件（不是已付款事件、PayUni 回報的交易與事件記錄的訂單或商家對不上、或恢復到第 10 次查詢仍失敗）（`event_needs_attention`，不另建事件）。簽章或解密失敗每次都以 error 告警。
  - 寫入順序：先建立人工事件、寫保留、送告警與 AuditLog，**最後**才把補單列標成 `needs_manual_review`。任何一步失敗時列維持 `active`，下次到期時整段重做（每一步都可重複執行）；若只有最後一步失敗，下輪看到自己寫的保留就直接補標終態，不再查 PayUni。
  - 之後若收到這筆訂單的已驗證付款（回呼或補單），只有代表「還沒有結果」的五種人工事件會在同一個入帳交易內自動結案（`manual_reconciliation_resolved`）：`query_attempts_exhausted`、`provider_pending_exhausted`、`event_in_progress_exhausted`、`not_found_after_trade_seen`、`window_expired`。其餘原因（`refunded_at_provider`、`capture_cancelled`、`close_status_unknown`、`amount_mismatch`、`multiple_trades`、`trade_status_unknown`、`payment_type_not_allowed`）是付款事件解釋不了的狀況，維持開啟等人工處理。
  - 例外：已經超過 3 天視窗、從沒查到過交易、而且最後一次是查無的補單列，每輪開頭直接關閉（`closed / not_found`，計入 `notFoundClosed`），不轉人工。
- **入帳失敗**：管線丟錯時事件標 `failed`、15 分鐘後由 webhook-retry 接手（有重試上限與用盡告警）。A7 之後付款時已售完**不是**失敗：管線照常入帳並記為「售完待退款」（見〈付款後商品已售完〉），補單列記為 `settled / paid_applied`；`InventoryUnavailableError` 的告警分支（`webhook_retry_requires_attention`）只保留作防禦。其他失敗的補單列記為 `*_handed_to_retry`：PayUni 回報**已付款**的（`paid_handed_to_retry`）維持 `active` 並記下 `providerTradeSeen`，到期後照常再查（金流資金審查 F-5：之後若事件在故障期間用盡重試，下次查詢仍能恢復；之後最後一次查詢若查不到，照 #664 m-2 轉人工 `not_found_after_trade_seen`，不直接結案），只有第 10 次查詢的失敗記為 `settled`；其他決策（例如付款失敗 `failed_handed_to_retry`）照 F-5 之前記為 `settled`，交給 webhook-retry 的重試與用盡告警（F-5 審查 m-2）。
- **重試用盡的已付款事件（金流資金審查 2026-12-16 F-5）**：暫時性故障（連線池、migration 鎖、部署切換）期間，PayUni 每次重送都會立刻重新 claim 並算一次，加上 webhook-retry，5 次額度可能在故障期間用完（`exhausted`，或 `failed` 且 `retryCount >= maxRetries`）；之後 PayUni 再送一律 503、webhook-retry 不再處理。共用邏輯在 `src/lib/payment-webhook-exhausted-recovery.ts`，兩條恢復路徑都走同一條 `processPaymentWebhook`（以伺服器的 vendor／交易／訂單編號作 expected scope，金額、商店代號、訂單編號、vendor 綁定的檢查全部照舊；商品已售完或訂單已過期照既有晚到付款規則處理，例如售完退款工作）：
  - **補單自動恢復**：PayUni 查詢確認 `TradeStatus 1` 且金額等於交易紀錄（不等時照舊轉人工 `amount_mismatch`、不入帳），交易仍是 `pending`／`expired`，而事件是同一筆交易的已付款事件（事件已記的 `vendorId`、保存的訂單編號都要和這筆交易一致，否則轉人工 `event_needs_attention`）時，以「恢復 claim」重新處理：條件式把事件從 `exhausted`／`failed`（以讀到的狀態與次數為條件）改成 `retrying`，`retryCount + 1`，仍在上限以上，所以 PayUni 重送與 webhook-retry 都不會接手，也不用到 provider 的重試額度。成功：補單列 `settled / paid_applied`、AuditLog `payment_webhook_exhausted_recovered`（`job:payment-reconcile`）。失敗：事件回到 `exhausted`、AuditLog `payment_webhook_exhausted_recovery_failed`、Sentry `payment-reconcile-exhausted-recovery`，補單列維持 `active`（`paid_exhausted_recovery_failed`），下次到期再試；第 10 次查詢仍失敗轉人工。額度就是補單本身的 10 次查詢與退避。
  - **平台財務手動恢復**：A8 詳細頁（`/admin/billing/webhooks/<id>`）對「重試已用盡的已付款事件」顯示「付款通知重試已用盡：確認付款後重新入帳」卡片（取代該事件的「手動重送」），勾選「已在 PayUni 後台確認這筆已付款且金額相符」後送出 `recoverExhaustedPaidWebhookAction`：與其他財務寫入相同的 15 分鐘 MFA step-up（`requireFinanceAdminStepUp`，返回該詳細頁），表單只帶事件 id。伺服器以事件保存的已付款 payload 找唯一一筆 `(providerName, orderNumber)` 交易，檢查事件 vendor、訂單編號、金額與幣別、交易仍是 `pending`／`expired`，先寫 AuditLog `payment_webhook_exhausted_recovery_requested`（寫不進去就不處理），再走同一個恢復 claim 與管線，最後寫 `payment_webhook_exhausted_recovered` 或 `..._recovery_failed`（`actorId` 為操作者）。交易已是已付款時回 `already_settled`，不改任何資料；交易已是已付款、部分退款或已退款時，詳細頁不顯示卡片，改顯示一行「已經入帳（目前狀態：…），不需要重新入帳」（F-5 審查 n-3）；舊格式無法重新證明的 PayUni 已付款事件不提供。
  - **入帳後的步驟失敗（F-5 審查 m-1）**：入帳交易已 commit、之後的步驟（例如電子發票、稽核寫入）才丟錯時，以「事件已 `processed` 且 `retryCount` 等於這次恢復 claim 的值」判定是這次自己入帳的（每次恢復 claim 都會讓次數 +1，管線只在 claim 仍成立時結案），照常記 `payment_webhook_exhausted_recovered`（補單列 `settled / paid_applied`；手動路徑導回「這次已重新入帳，但入帳之後的步驟發生錯誤」），另外寫 AuditLog `payment_webhook_exhausted_recovery_post_commit_failed` 並送 error 告警（`exhausted_recovery_post_commit`）。次數不同的 `processed` 才是別人先入帳（`already_processed`）。
  - **只入帳一次**：恢復 claim 與一般 claim 一樣是條件式更新，管線結案時在 Serializable 交易內再比對 claim，所以補單、平台財務與 PayUni 重送同時到時只有一方入帳（`payment-pending-reconciliation.db.test.ts` 的 F-5 區塊鎖定）。
  - **處理中的事件（F-5 競爭修正 2026-12-19）**：事件已用盡重試時，PayUni 重送只拿到 503、webhook-retry 只會標 `exhausted`，所以會讓事件變成 `retrying` 的只有恢復 claim（補單排程，或另一位管理員的重新入帳）。平台財務送出時若讀到 `retrying`，回 `claimed_elsewhere`（不寫 AuditLog、不 claim、不入帳），詳細頁以卡片外的錯誤橫幅說明「正在由補單排程或另一位管理員處理、約多久會有結果」；事件已變成「重試中」或「已處理」、卡片不再顯示時橫幅照樣出現。重試還沒用完的 `failed` 事件仍回 `blocked: not_exhausted`。持有者中途中斷時，處理權超過 `WEBHOOK_RETRY_LEASE_MS`（10 分鐘）後由每 5 分鐘一輪的 webhook-retry（`recoverStaleWebhookRetryClaim`）收回：`retryCount >= maxRetries` 的恢復 claim 改回 `exhausted` 並送 `exhausted` 告警，之後可再重新入帳，補單下次到期也會再試。鎖定測試：`payment-pending-reconciliation.db.test.ts` 的 “tells an administrator the event is claimed elsewhere while the reconciler's recovery holds it”、“still blocks an administrator on a failed paid event that has automatic retries left”，以及 `src/app/admin/billing/webhooks/[id]/page.test.tsx` 的 “shows the claimed-elsewhere outcome outside the card …”。
  - **沒有做的**：PayUni 重送的 claim 不受 `nextRetryAt` 節流（審查建議的 (c)）。節流會讓故障排除後的重送也拿到 503、延後入帳，並改變 route 測試鎖定的「重送立即重試」行為；有上面兩條恢復路徑後，額度用盡不再是死路。
- **Sandbox 實測（A4-05）**：`.github/workflows/staging-payuni-lost-callback.yml`，只在受保護的 master、staging Preview 環境執行。`phase=pay`（要 `source_sha`＋`deployment_host`，先過 lineage 與 alias 自證）用該 SHA 唯一的 WP4 合成買家結帳（NT$1，伺服器定價，與其他 WP4 任務共用「每個 SHA 一筆」的額度）付款：送出 UPP 表單前，runner 以 Sandbox 金鑰解開伺服器產生的 EncryptInfo，逐欄確認商店、訂單編號、金額、只收信用卡與兩個 staging 回呼網址都是應用程式產生的值，只把 `NotifyURL`／`ReturnURL` 換成 staging 上沒有路由的 `/api/qa/payuni-lost-callback-sink`；Return 在隔離瀏覽器內攔下、只在記憶體驗章確認 PayUni 回報已付款，不轉送給應用程式。付款步驟不帶 GitHub token、出站只到 staging alias 與 PayUni Sandbox。接著 `scripts/payuni-lost-callback-proof.ts` 在 `SET TRANSACTION READ ONLY` 快照內確認交易仍未決、沒有任何 paid 事件，並以唯讀交易查詢記下 `CloseStatus`／`RemainAmt` 等代碼；只有 PayUni 同時回報該筆 `FOUND`＋`TradeStatus 1`＋`DataSource A` 時才判定 `CALLBACK_WITHHELD`（回呼確實遺失），否則是 `NO_POSTING_OBSERVED`，不算通過。等 15 分鐘以上、跑過 `scheduled-jobs.yml job=payment-reconcile` 後執行 `phase=verify`，**必須**給 `source_sha` 與 `pay_run_id`（上一步 pay 的 run id）：workflow 先查 GitHub 確認該 run 是本 workflow 在 master 上成功的 `workflow_dispatch`，下載它的 `payuni-lost-callback-pay-<sha>` artifact，`pay.json` 必須是 `PAID_CALLBACK_WITHHELD` 且 `sourceSha` 相同，否則在注入任何 secret 前停止。之後的唯讀證明要求：交易 paid、paid 事件恰好一筆且由補單建立、訂單 `payment.paid` 一筆、補單列 `settled / paid_applied`、補單 AuditLog 一筆、沒有人工事件；再跑一次補單與 verify，數字不變即證明不會重複入帳。收據只有列舉值、計數與合成金額。
  - **交易查詢的 Result 編碼**：PayUni 的 EncryptInfo 是 PHP `http_build_query` 字串，Result 陣列解密後是平的 `Result[0][MerTradeNo]=…` 欄位，不是一個 `Result` 值（#189 在 trade/close 已見過）。app 的 `payUniResultRows` 一直支援；drill 原本只讀 `Result`，所以 run 45376157147 在 Return 已驗章付款後仍六次 `ROW_REJECTED`（A4-05 修正）。pay 收據與 proof 的 provider 證據多了去識別化的 `resultShape`（`ARRAY`／`OBJECT`／`JSON_STRING`／`QUERY_STRING`／`BRACKET_FIELDS`／`ABSENT`／`NONE`）與 `rowCheck`（`MATCHED`／`NO_ROWS`／`MULTIPLE_ROWS`／`ROW_NOT_OBJECT`／`ORDER_ABSENT`／`ORDER_MISMATCH`／`NONE`），只有列舉值（proof 以 drill 的清單白名單，不在清單內一律 `NONE`）。`MerTradeNo` 與 app 相同只接受字串或數字、trim 後比對。pay 收據升為 `celebratedeal-payuni-lost-callback-pay/v2`：`PAID_CALLBACK_WITHHELD` 必須同時是 `FOUND`＋`rowCheck MATCHED`＋`providerQueryPaid`，否則收據驗證與 verify gate 都拒絕；v1 收據不再接受。drill 與 app 的 Result 讀法以 `scripts/payuni-result-rows-parity.test.ts` 同一張 fixture 表鎖定。`scheduled-jobs.yml job=payment-reconcile` 的 log 另印補單計數（`candidates`、`examined`、`paid`、`pending`、`queryErrors`、`manualReview`…）與 `skipped=disabled|provider_unavailable`，不改變 outcome。
  - **送出後的對話框**：頁面上的「確定」modal 一律不點、直接以 `PAYMENT_CONFIRMATION_DIALOG` 停下；原生 alert／confirm 先 dismiss（不接受）再記錄，之後最多再等 15 秒，Return 回來就照常驗章，否則同樣停下。停下時 log 會多一行 `payuni_lost_callback_dialog=`（WP4 是 `wp4_payuni_dialog_text=`），只有去識別化的對話框文字與按鈕、被擋的第三方網域、送出後 PayUni POST 次數 `payuniPostsAfterSubmit` 與秒數。**`payuniPostsAfterSubmit > 0` 代表表單已送到 PayUni，可能已建立交易：重跑前先到 PayUni Sandbox 後台（或唯讀交易查詢）確認該訂單的交易狀態**，不要直接換 SHA 再付一次。
  - **欄位清單**：另印一行 `payuni_lost_callback_form_fields=`（WP4 是 `wp4_payuni_form_fields=`），唯讀列出付款頁主框架、open shadow root 與最多 7 個 iframe 裡的每個控制項：`name`／`id`、label 或 placeholder 文字（去識別化）、type、`required`／`aria-required`、是否為空、是否勾選、是否 `:invalid`／停用，另含只靠 class 的勾選元件與「條款／政策／同意」那一句。
    - 觸發時機：drill 在頁面「確定」modal 或原生 dialog 停下時（停止結果、回呼計數與秒數先定，之後才蒐集）；WP4 在送出步驟的診斷時，且瀏覽器仍停在 PayUni UPP 頁面，也就是看到「確定」modal（`PAYMENT_CONFIRMATION_*`／`PAYMENT_VALIDATION_*`），或送出後沒有導回（例如原生 dialog 後 `RETURN_CALLBACK_UNMAPPED`）。已導回 staging 結果頁時不蒐集。
    - **不記任何欄位的值**：是否為空在頁面內算完、只帶回布林值；與頁面上已輸入值相同的相鄰文字（輸入回顯）不會當成 label；`name`／`id`／placeholder 先套對話框文字遮罩再套結構白名單，所以 `12/30` 變 `#`、含數字的識別碼變 `ID`、16 字以上的長字串（例如 `radioOptionpayGroupCredit`）變 `TOKEN`。
    - `missingInfoDialog: true` 表示對話框是「請確認付款資訊已填寫」（2026-11-24 run 45362693554 起 PayUni 新增必填欄位）；它比對的是去識別化後的對話框文字，**文字被判為 `REDACTED`（例如含 4 個以上數字）時 `missingInfoDialog` 會是 `false`**，此時直接看 dialog 那一行。判讀時找 `required` 或 `ariaRequired` 為真且 `empty: true`／`checked: false` 的那一欄。蒐集不點、不填、不送出，也不改變停止代碼。
    - **一定印出、附原因碼**（A4-05：run 45388812344 停在對話框，dialog 行有印，form_fields 行完全沒有）：舊版把「單一 frame 超過 2 秒」「PayUni 頁面內腳本拋錯」「導頁使 context 消失」「頁面已關」「沒有 frame」全部變成同一個 `null`，`null` 就不印。現在這一行一定印出，開頭是 `status`：`CAPTURED`、`PARTIAL`（部分 frame 或部分階段失敗）、`TIMEOUT`、`SCRIPT_ERROR`、`CONTEXT_DESTROYED`、`TARGET_CLOSED`、`FRAME_DETACHED`、`EMPTY`、`NO_FRAMES`、`PAGE_CLOSED`、`CAPTURE_FAILED`、`NOT_PAYUNI_PAGE`（WP4 已離開 PayUni）；`outcomes` 逐 frame 列出同一組代碼與頁面內失敗的階段（例如 `AGREEMENT:TypeError`，只有固定的階段名與錯誤類別，不含訊息）。頁面內各階段各自 try/catch，一段壞掉其他段照樣回傳；若「已輸入值」那一段失敗，就不回傳任何 label 或條款文字（無法排除回顯）。時間預算：主框架 6 秒、每個 iframe 2 秒，每個 frame 都以剩餘的整體預算為上限，整體最多 15 秒。格式化本身若拋錯，該行印 `{"status":"FORMAT_FAILED"}`，不影響其他行。
  - **UPP 文件被拒**（run 47449813192 第 1 次：`PAYMENT_PROVIDER_HTTP_REJECTED`，4 秒後 proof 的交易查詢也是 `QUERY_HTTP_REJECTED`，2 分鐘後查詢恢復為 `NOT_FOUND`，判斷為 PayUni Sandbox 暫時拒絕）：另印一行 `payuni_lost_callback_upp_http=<狀態碼>`（只有 100–599 的整數，讀不到是 `UNKNOWN`），收據形狀不變。5xx／429 多半是 PayUni 端暫時性，3xx／4xx 才要回頭查表單。注意同一個 `source_sha` 的 WP4 送出預約已用掉，重跑要等新的 master commit 部署後用新的 sha。
  - **填寫時序與送出前檢查**（A4-05：同一份程式 run 45362693554、45388812344 出現「請確認付款資訊已填寫」，45376157147 付款成功）：兩支 runner（drill 與 WP4 買家／訂閱）共用同一段流程——UPP 頁面先等 `domcontentloaded`＋`load`（兩段共用 15 秒，逾時記錄後照樣交給下面的檢查決定）；「一次付清」最多等 20 秒、信用卡選項 10 秒；只填四個已知欄位（卡號、到期日、CVV、Email，exact placeholder），每欄先 `clear()`、再逐鍵輸入（每鍵 40 ms）、輸完立刻 blur，Email 也不再用 `fill()`。
    - **送出前檢查**（WP4 的診斷步驟是 `PRESUBMIT`，不會算到某一欄）：每一輪依序確認——送出前沒有出現過原生 dialog、「確定」modal 不可見、四欄在頁面內比對都等於輸入值（容許頁面插入的空白／`-`／`/` 與遮罩字元，長度必須相同，只帶回 true/false）、「確認送出」為 enabled、PayUni 的 document／script／XHR／fetch 請求沒有進行中且已安靜 1 秒；**連續兩輪**都成立才按一次「確認送出」。已等待超過 5 秒仍未結束的 PayUni 請求（長輪詢、keep-alive）不算進行中，只計入 `payuniIgnored`。每次 evaluate／isEnabled／isVisible 都以剩餘時間為上限，整個檢查最多 15 秒（另加最後一次記帳）；從頁面開啟到送出前的最壞情況是載入 15 秒＋選付款方式 30 秒＋各欄定位逾時＋檢查 15 秒。
    - **送出前出現對話框**：drill 在開始填寫前就註冊唯一的原生 dialog handler，只 dismiss（不接受）加記錄，送出前與送出後分開計數；WP4 另加只計數的 listener（dismiss 仍由原本的 handler 處理）。送出前出現過 dialog 或看得到「確定」modal，檢查立刻以 `DIALOG_BEFORE_SUBMIT` 結束，不點 modal、不送出。
    - **沒穩定就不送出**：drill 為 `PAYMENT_FIELDS_UNSETTLED`（收據 `paymentSubmissions: 0`），WP4 為 `PAYMENT_FIELDS_REJECTED`（訂閱流程不會標記送出）。停止碼定了之後，兩者都照樣唯讀蒐集一次 form_fields。**這兩個代碼都沒有送出卡片、沒有扣款，但該 SHA 的 WP4 付款預約（`paymentAttemptPosts`）已經用掉，重跑必須換新的 SHA。** WP4 買家流程收據的 `browserPaymentSubmissions` 在開瀏覽器前就記為 1，是「最多送出一次」的上限，不代表真的按了送出；實際有沒有按，看 `wp4_payuni_presubmit` 的 `status` 是否為 `SETTLED`，以及 `wp4_payuni_browser_diagnostic` 的 `step`。
    - 每次執行都印一行 `payuni_lost_callback_presubmit=`（WP4 是 `wp4_payuni_presubmit=`，只要頁面等待開始過就印，通過時也印）：`status`（`SETTLED`／`FIELDS_UNSETTLED`／`SUBMIT_DISABLED`／`NETWORK_BUSY`／`UNSTABLE`／`DIALOG_BEFORE_SUBMIT`）、`pageLoad`（`LOADED`／`DOM_ONLY`／`TIMEOUT`／`FAILED`）、四欄的 true/false、按鈕是否 enabled、進行中與被忽略的 PayUni 請求數（`payuniInflight`／`payuniIgnored`）、送出前的 dialog 數（`dialogsBeforeSubmit`）、「確定」是否可見（`confirmationVisible`）、等了幾毫秒與檢查次數，用來比較成功與失敗的 run。送出後遇到任何對話框仍然停下，不點「確定」、不重送。
- **凍結商家**：與 PayUni 回呼完全相同——照常查詢與入帳（交易、訂單、佣金、月結資料），數位／課程權限留在 pending、`payment.paid` 事件標 `fulfillmentHeld`、不跑 `payment_paid` 自動化；解除凍結時由既有流程開通。理由：錢已經被收，凍結只擋交付，不能讓已付款的買家停在「未付款」。

### 平台方案與帳單付款：放棄、改選、重複扣款與金額不符（A21-02，金流稽核 12-16 第 2 份）

商家付平台方案費與月費帳單時沒有庫存保留，所以沒有任何排程會讓放棄的付款結束。原則：**已驗證的收款一定記帳，不回滾；用不上的收款一定有待處理事項與告警。**

- **再按一次付款（F-2，`src/lib/platform-payment-retry.ts`）**：
  - 建立未滿 15 分鐘，交回同一份表單。另一個請求還在建立付款頁時，照舊請商家稍後再試。
  - 滿 15 分鐘、方案已被改選（例如 A → B → A），或金額與方案／帳單不同：不再交出舊表單，先在資料庫交易**之外**用 `queryPendingPayment` 問 PayUni 一次（10 秒逾時；同一筆 1 分鐘內只查一次，以 `PaymentPendingReconciliation.lastQueriedAt` 條件更新，不佔補單的 10 次）。
  - 已付款或付款失敗：交給補單的 `applyProviderDecision`，和付款通知同一條管線、同樣的金額與身分檢查。
  - 失敗、逾期、查無：關閉舊付款後建立新付款。
  - 還沒付款（`TradeStatus` 0／8／9）：建立未滿 60 分鐘回「確認中」；滿 60 分鐘視為放棄並關閉。`DataSource B` 的已付款（處理中）永遠不視為放棄。
  - 要人工判斷（金額不符、退款、多筆交易、曾查到又查無……）：沿用補單的人工事件與保留，畫面顯示「正在由平台人工確認」。平台結案後商家可以重新付款；但 PayUni 仍回報有收款、而財務不是以「已在金流後台全額退款」結案時，會重新列入人工。例外：請款取消（`capture_cancelled`）以「已向金流確認沒有收款（或授權已取消）」結案後，下一次按付款就關閉舊付款並重新開始；金額不符等其他原因用這個理由結案仍會重新列入。
  - 查詢失敗：不關閉、不開新單。
- **關閉（`src/lib/unpaid-platform-payment-close.ts`）**：同一個 Serializable 交易內，條件是同商家、仍是 `pending`、PayUni 平台收款、用途是方案或帳單、沒有訂單、沒有庫存保留、沒有人工保留。交易改成 `expired` 並清掉冪等鍵，方案 `pending_payment` → `payment_failed`，寫 AuditLog `platform_payment_closed_unpaid`（原因）。查詢期間付款通知先入帳時，關閉不會寫入任何東西。用 `expired` 是因為補單會繼續追 `expired`，之後才到的付款仍會入帳。
- **補單排程**：方案與帳單付款得到「逾期」、最後一次「查無」，或超過 3 天且從沒查到過時，用同一個函式關閉。買家訂單的行為不變。
- **超過 3 天的舊付款**：商家重試時 PayUni 回未付款而關閉後，補單列同時結束，不會再多一筆 `window_expired` 待辦（補單本來就不再查超過 3 天的付款）。
- **不適用**：demo 等沒有查詢功能的付款方式、staging 的正式金流方案測試（Preview＋正式商店，含 retry permit）維持原本規則。
- **付了已改選的方案（F-1）**：不開通，建立 `manual:plan-superseded:<交易 id>`。商家的方案頁顯示「這筆付款需要平台處理」。不產生推薦佣金，也不算第一次購買。
- **改選回目前方案**：等於放棄之後選的方案。還在等付款的，以及比目前方案晚選、已失敗或已關閉（`payment_failed`）的選擇，都改成 `payment_superseded`；之後才到的錢進待辦，**不會自動換方案**，結果不再取決於舊付款有沒有先被關閉。比目前方案更早的失敗選擇維持原狀，因為目前方案就是它們之後更新的選擇，錢到了同樣進待辦（目前方案之後全額退款也一樣）。推薦歸因留在原選擇上，和其他被取代的選擇規則相同。封測方案商家不能自己選，套用時也不改已開始的付款，所以不會讓付款變成 `payment_superseded`。
- **選新方案（A21-11）**：付費、免費或重選同一個方案都一樣，同商家較早的 `pending_payment` 與 `payment_failed` 全部改成 `payment_superseded`。已啟用、已結束、已退款的訂閱與別的商家不受影響。舊的錢晚到時：
  - **之後改選過不同方案**：一律進待辦，和舊付款有沒有先被關閉、新選擇後來是否也關閉、失敗或全額退款都無關。A → B → A 時，第一筆 A 也一樣，因為中間改選過 B。
  - **之後選的都是同一個方案，而且都還沒付款**：先到的那筆照常開通，不進待辦；之後的同方案選擇改成 `payment_superseded`，推薦歸因跟著移到開通的那筆，推薦人照常拿到第一次付款佣金。同方案的第二筆之後也付款，就是重複收款，進待辦（`manual:plan-superseded:<交易 id>`）；開通的那筆後來全額退款也不會改用第二筆。
  - 商家重選過同一個方案後又改選回目前方案，等於都放棄，錢到了進待辦。
- **失敗後又付款成功（F-3）**：方案是 `payment_failed` 時照常開通；商家之後還選過不同的方案（不論那個選擇現在是什麼狀態）則照 F-1，重選同一個方案見上一項。入帳時會再查一次，涵蓋 A21-11 之前留下的舊資料。平台套用的封測方案（`beta-growth`）是平台給的，不算商家的選擇：商家先開始付款、管理員之後才套用封測方案時，付款照常開通並取代封測方案，舊付款已先被關閉時也一樣。
- **帳單付款用不上（F-6）**：金額與帳單不同（`invoice_amount_mismatch`）、帳單已由另一筆付清（`invoice_already_paid`）或帳單不是可付款狀態（`invoice_not_payable`）：交易照記 `paid`，帳單不改，建立 `manual:invoice-payment:<交易 id>`。事件未結案前，商家不能再付這張帳單。之後不論從平台退款、退款對帳或收到退款通知，都不看也不改帳單。`failed` 通知不比對金額。
- **同一訂單被扣兩次（F-4，方案、帳單、買家訂單都適用）**：交易已入帳且有 `providerTradeNo`，又收到不同 `TradeNo` 的已付款（回呼、補單查詢或重試用盡的恢復）：交易、訂單、庫存、佣金都不動，建立 `manual:duplicate-capture:<交易 id>:<新 TradeNo>`，回 200。這第二筆的退款通知也不會記到原交易；如果第二筆從沒被記錄過（付款通知遺失），這個退款通知會被拒絕（`order_ambiguous`，事件留在失敗清單並告警，由人工核對），付款、帳單、佣金與交易編號都不變。
- **第二筆被拒收，或沒有交易編號（A21-14）**：付款方式不允許等被拒收的回呼，以已驗簽的 `TradeNo` 判斷是不是已入帳的那一筆。相同才算重複（回 `already_processed`、不留紀錄）；不同或缺編號一律建立 `manual:<TradeNo，缺編號時為 MerTradeNo>:<TradeStatus>:<PaymentType>` 並告警，`reconciliation` 記 `providerTradeNo`（這一筆）；建立當下付款已入帳時另記 `bookedProviderTradeNo`。事件比入帳早時沒有後者，所以詳細頁的「對應的付款」一律從付款讀目前已入帳的編號（綁定事件的商家），並提醒不要退那一筆。`TradeNo`、`MerTradeNo` 是交易識別碼，PayUni 的編號是 19～20 位純數字，**不可套用「像卡號就丟掉」的防護**；那個防護只用在代碼、自由文字與付款方式參照。比對兩個編號一律用 `paymentTradeReference`（`src/lib/payment-providers/types.ts`）。已收款但沒有 `TradeNo` 的信用卡通知（`trade_number_missing`）進人工對帳，不入帳。
- **補單排程會查沒有編號的收款（A21-14 審查 MINOR-1）**：保留原因是 `trade_number_missing`、而且沒有其他被拒收的收款加入同一個保留時，`/api/jobs/payment-reconcile` 照樣查 PayUni；其他原因的保留照舊不查。
  - 只有「剛好一筆已收款、金額等於交易紀錄」才入帳，走一般付款管線，並在**同一個 Serializable 交易**內以條件式更新結案那個事件（`closeUnnumberedCollection`，仍是待處理才改；稽核 `payment_webhook_manual_reconciliation_auto_closed` 記編號）。
  - 其餘答案都不改付款、不套用失敗或逾期、不移除保留，所以不會提早釋放庫存；答案寫進同一個事件的 `reconciliation.providerQuery`，不另開事件。
  - 查詢期間保留有變（財務結案，或又有一筆被拒收）時，**不論 PayUni 回什麼**，這次的答案都作廢（`hold_changed`），補單列維持 active，下次到期再依一般規則查；有收款但不能自動入帳時會另開 `manual:reconcile:…`，所以財務途中結案不會讓錢離開清單。最後一次查詢與 3 天視窗的清掃也一樣。
  - 付款由別的路徑入帳時，這個事件維持待處理，由財務確認：一般付款通知先入帳、入帳失敗後由 webhook-retry 完成，或通知到達時付款已因庫存保留逾時變成 `expired`（這時沒有保留標記，補單照一般規則入帳）。
  - 付款已是 `failed`，或補單列已結束（例如 PayUni 先前回答逾期）時不會再查。詳細頁會提醒財務不要先結案。
- **自動結案只認同一張訂單的同一個編號（A21-14 審查 MINOR-4）**：`resolveManualReconciliationForPaidTrade` 除了事件鍵的前綴，還比對 `reconciliation.orderNumber` 與完整編號，因為 `LIKE` 的 `_` 會符合任何字元。
- **多筆交易（`multiple_trades`）**：人工事件的 `reconciliation.reportedTrades` 記總筆數與前 10 筆的編號、狀態。
- **待處理事項（`src/lib/platform-payment-work-items.ts`）**：與售完相同，事件、稽核與 marker 寫在付款的同一個交易內，每筆只建一次；提交後送一次 error 告警（fingerprint `platform-payment-work-item`）。結案原因只能是「已在金流後台全額退款」（備註必填）或「其他」。**這種結案不記退款**，所以優先用平台退款：方案與帳單事項在平台全額退款（含逾時後由退款對帳記帳）後自動結案，部分退款維持開啟。重複扣款不會自動結案，因為平台退款只會退已入帳的那一筆。平台退款還在等 PayUni 結果時，方案與帳單事項不能手動結案（`closeError=refund_in_progress`），退款對帳記帳後會自動結案；重複扣款事項不受限制，因為那筆退款與第二筆扣款無關。
- **退掉沒開通的方案付款不影響用量額度**：有 marker 的方案付款全額退款時，只把那筆訂閱改成 `payment_refunded`，不建立也不修改 `VendorUsageLimit`（平台退款、退款對帳、退款通知都一樣）。所以沒有方案的商家、有啟用中方案的商家，封測方案的商家，以及只有額度紀錄的商家，直播都不受影響。
- 回歸：`src/lib/platform-payment-states.db.test.ts`、`src/lib/platform-payment-retry.db.test.ts`、`src/lib/payment-pending-reconciliation.db.test.ts`；平台退款與退款對帳兩條路徑在 `src/lib/platform-refund-side-effects.db.test.ts`。

### 退款搜尋與處理中退款清單（A6 R-09）

平台財務用 `/admin/billing/refunds` 找出任何日期的交易並建立退款，頁首另列所有尚未確認結果的退款。讀取邏輯在 `src/lib/admin-refund-search.ts`，頁面是 `src/app/admin/billing/refunds/page.tsx`。

- **入口與權限**：頁面以 `requireFinanceAdmin()` 把關，只有平台管理員（`isPlatformAdmin`）且已設定 MFA 的人進得來；商家的 owner／admin／accountant 不行（他們用租戶範圍的 `/billing`）。這頁**刻意是跨商家的平台頁面**，查詢不綁單一商家；商家篩選只縮小清單，不授權。從財務總覽 `/admin/billing/dashboard` 連入。
- **搜尋條件**（GET 參數）：
  - `q`：訂單編號、金流交易編號（`providerTradeNo`）或客服案件編號，需完整輸入、最長 128 字元；訂單與案件編號系統產生的是大寫，貼上小寫會一併比對大寫版本。案件編號會帶出該案件的退款交接交易與訂單主要付款交易（案件最多取 10 筆）。
  - `status`：只有 `paid`、`partially_refunded`、`refunded`；`vendor`：商家 id（最長 64 字元）；`from`／`to`：付款日期（台灣時間、含當日，格式 YYYY-MM-DD，不存在的日期會被忽略）。
  - **必須至少有 `q`、`status`、`vendor` 其中之一才會讀資料庫**；只有日期時不查詢，頁面提示要搭配其他條件（沒有以 `occurredAt` 開頭的索引，只靠日期會掃全部商家的付款）。
  - 結果依付款時間由新到舊，每頁 20 筆；商家下拉最多列 500 家，網址上不在清單內的商家 id 仍會當作有效篩選。
- **處理中的退款**：`RefundRecord.status = "pending"`＝退款已送出給付款服務、結果尚未確認的保留紀錄；全平台、不限日期、依建立時間最舊的排最前，每頁 20 筆，分頁參數 `pendingPage`，與搜尋結果的 `page` 各自獨立。每筆顯示訂單編號（沒有則金流交易編號或交易 id）、商家、退款金額、建立時間與已等待時間，並連到 `/admin/billing/refund-reconciliation/<交易 id>` 的退款對帳頁。等待超過 24 小時（`PENDING_REFUND_OVERDUE_HOURS`）以紅色標示，**只是畫面標示**：正式環境沒有排程可以據此告警（R-02）。
- **與退款流程的關係**：搜尋結果列中，交易有 `pending` 退款時不顯示退款表單（結果確認前不能再送新的退款），PayUni 交易另給「開啟退款對帳」連結；`paid`／`partially_refunded` 且已退金額小於付款金額才顯示退款表單（`RefundTransactionForm`）；其餘顯示「此交易目前不可建立新退款」。退款金額與費用的驗證、PayUni 退款與記帳都不在這頁，仍由退款動作與對帳頁處理，這頁只讀紀錄。付款後商品已售完的退款工作在 A8 待人工對帳清單，不在「處理中的退款」；頁首有開啟中的售完工作時顯示「超賣待退款 N 筆」連到 `/admin/billing/webhooks?filter=oversold`，該交易的結果列會預填全額退款與兩項費用（見〈付款後商品已售完〉、〈售完退款與月結〉）。
- **索引與限制**：四個 CONCURRENTLY 索引各自是單一陳述式的 migration（`20261205120000`–`20261205120300`）：`PaymentTransaction(orderNumber)`、`PaymentTransaction(providerTradeNo)`、`RefundRecord(status, createdAt)`、`SupportCase(caseNumber)`，都不以 `vendorId` 開頭，因為這頁跨商家查詢；`schema.prisma` 有對應的 `@@index`，`src/lib/refund-search-index-schema-contract.test.ts` 鎖定 migration 與 schema 一致。分頁是 offset 式，頁碼上限 500；搜尋與清單各自另外 `count` 一次。頁面的資料庫讀取是依序執行，不平行（staging 的 Transaction Pooler 只有一條連線）。
- **`pending` 怎麼結束**：PayUni 退款送出前先建立一筆 `pending` 退款保留（`request:` 事件 id）。PayUni 明確回成功時，同一交易內改成 `processed` 並更新交易為 `refunded`／`partially_refunded`（`src/lib/payuni-refund-execution.ts`）；PayUni 明確拒絕（請求格式類錯誤）改成 `failed`；逾時或結果不明時保留 `pending` 並改標 `ambiguous:`，等退款對帳（`reconcilePayUniRefund`）依 PayUni 查詢結果結案。若 PayUni 一再確認沒有退款，財務管理員可在保留建立 36 小時後（24 小時窗口加兩次間隔 6 小時的確認）手動釋放，改成 `failed`（`src/lib/payuni-refund-hold-release.ts`，F-046）。
- **相關檔案**：`src/app/admin/billing/refunds/page.tsx`、`src/lib/admin-refund-search.ts`、`src/lib/oversold-refund-prefill.ts`、`src/app/admin/billing/refund-reconciliation/[id]/page.tsx`、`src/lib/refund-search-index-schema-contract.test.ts`、`prisma/migrations/20261205120000_payment_transaction_order_number_idx` 至 `20261205120300_support_case_case_number_idx`。

### 平台月費帳單：開立、繳費期限與逾期（A6）

平台向商家收的月費帳單（`Invoice`，`invoiceType: "monthly"`）由 billing-cycle 排程（`src/lib/billing-cycle-job.ts`）或管理員在 `/admin/billing/settlements` 手動產生，兩者都走 `generateSettlementForVendor`（`src/lib/billing-cycle.ts`）。日期規則在 `src/lib/billing.ts`。正式站目前不排 billing-cycle（月費收款尚未開放）。

- **何時開立**：排程每次處理「上個月」，對象是有方案涵蓋上個月的商家，加上沒有方案但上個月有錢的商家（後者只產生月結、不開帳單，A20-11）。商家的帳單日（`VendorSubscription.billingCycleDay`，預設 5）到了才產生，也就是 `invoiceIssueAt(monthKey, billingCycleDay)`：上個月結束後那個月的帳單日 00:00 UTC。帳單日超過當月天數時取當月最後一天（例如帳單日 31 遇到 2 月取 28 或 29 日）。之後每次執行都會重算同一個月份的**月結與撥款**，直到月結鎖定；已經開出去的帳單金額不會跟著改（A21-01）。
- **繳費期限（`Invoice.dueAt`）**：存**到期日台灣時間 23:59:59.999**（15:59:59.999 UTC），商家在畫面顯示的那一天整天都能準時繳費。`invoicePaymentDeadline`＝下列兩者較晚的一個到期日：
  - 排定期限 `invoiceDueAt`＝開立日加 `INVOICE_PAYMENT_TERM_DAYS`（7）天；
  - 帳單**第一次建立**那天（UTC 日期）加 7 天。
  準時開立時兩者相同。延後開立時（排程停擺後補跑、Stream 用量對帳不符讓月結被擋、管理員手動補產生舊月份、帳單日 28～31 號的商家在當月沒產生成功）期限從建立那天起算，所以帳單不會一建立就逾期。起算點是 `Invoice.createdAt`（建立時寫入本次執行時間，之後不會改），重新產生只讀它，期限不會因為每天重新產生而往後移。
- **何時標成逾期**：每次排程結尾把 `status = issued` 且到期日（台灣時間）已經過完的帳單改成 `overdue`，條件是 `dueAt < taiwanDayStart(now)`（今天台灣時間 00:00）；只動 `issued` 且金額大於 0 的帳單，不動其他狀態。到期日當天任何時間執行都不會標逾期，台灣時間隔天 00:00 起才會；正常排程是隔天 01:22。
- **逾期目前只影響顯示**：商家帳單頁顯示橘色「已逾期」。`overdue` 與 `issued` 一樣可以付款（`invoice-actions.ts`、`payment-webhooks.ts` 都接受兩者），對帳也都當成未結，沒有停權、催繳或通知。商家帳單列表與明細的「繳費期限」只顯示台灣時間的日期，不顯示時間。
- **2026-12-24 之前存的期限**：舊程式存到期日 00:00 UTC（台灣 08:00），到期日 08:00 之後手動觸發排程就會提早標逾期（複審 NIT-A）。處理方式不需要資料修補：(1) 逾期條件比較「天」，所以舊值也等到台灣隔天才算逾期；(2) 還會被重新產生的月份（上個月、月結未鎖定），下一次產生時把 `dueAt` 改成同一天的 23:59:59.999，之後每次算出來都一樣；提早被標成 `overdue` 的，當天重新產生時改回 `issued`；(3) 不再重新產生的舊帳單維持原值。畫面只顯示日期，三種情況顯示的日期都不變。
- **到期日仍以 UTC 日期起算**：正常開立的帳單在台灣時間開立日隔天 01:22 建立，畫面上「建立時間 → 繳費期限」看起來可能只差 6 天（例如建立 8/6 01:22、期限 8/12，實際約 6 天 22 小時）。改用台灣日期起算會讓所有準時開立的帳單到期日往後一天，所以沒有改；月份與帳期（`monthRange`）同樣維持 UTC 切月，等會計師確認。
- **重新產生時哪些狀態不會被改**：
  - `paid`／`partially_refunded`／`refunded`：金額不同時整張帳單不動、只更新月結並把差額寫進 audit（A20-11；以前是拒絕重新產生）；金額相同只更新 `dueAt`，狀態與 `paidAt` 不變。
  - `issued`／`draft`：更新 `dueAt`，狀態不變；金額只有財務手動重新產生時才更新（見下一節）。
  - `void`：完全不動，手動或排程都不會恢復。
  - `overdue`：同 `issued`；只有算出來的期限還沒過（`dueAt >= now`；`dueAt` 剛寫成台灣時間當日結束，所以與逾期條件互補，不會來回跳）時才以條件式更新（限定這張帳單、這個商家、狀態仍是 `overdue`）改回 `issued`。這是為了 A6 之前的舊帳單：舊版把開立日直接當期限，帳單一開立就被標成逾期。期限已過的仍維持 `overdue`。
  - 帳單用「商家、月份、`invoiceType`」找，不用帳單編號找（見下一節）。新帳單的編號萬一和別的商家相同，唯一鍵會擋下（`conflict`），不覆寫。
- **租戶與範圍**：排程 route（`/api/jobs/billing-cycle`）只驗 CRON／JOB secret，不接受任何參數，永遠處理全平台。`runBillingCycleJob(now, { vendorIds })` 的商家範圍只給程式內部與 DB 測試用，讓測試只碰自己建立的商家。

### 平台出款給商家：匯款檔、退回與重新出款（A21-04，2026-12-25）

- **匯款檔只含待匯款的項目**：`GET /admin/billing/payouts/[id]/csv` 只輸出 `pending` 與 `retrying`。財務會把整個檔案上傳銀行，所以 `paid`、`failed`、`cancelled` 不可出現。沒有待匯款項目時不產生檔案，回批次頁 `?error=nothing_to_transfer`。
- **下載過、還沒標記結果的項目不會自動再進檔案**（`src/lib/payout-transfer-file.ts`）：每次下載寫一筆稽核 `download_payout_csv`（範圍、筆數、總額、每個項目的 id 與 `attempt`＝當時的 `retryCount`、確認過的重複項目；不記帳號），這也是「下載過什麼」的唯一紀錄。待匯款項目分成兩組：`needed`（沒下載過，或下載後被銀行退回並標記 retry，屬於新的一次）與 `repeated`（同一次已在先前的檔案裡）。A21-04 之前的下載稽核沒有項目 id，視為當時批次內所有待匯款項目都下載過。
  - 預設連結 `?seen=<version>` 只給 `needed`；整批要用頁面的確認表單 `?scope=all&confirm=<version>`。`version` 由目前兩組清單與所有下載紀錄算出，清單變了或有人剛下載過就失效，所以一次確認只能下載一次。
  - 不符時不給檔案，回批次頁說明：`already_downloaded`（沒有新的項目）、`download_changed`（清單已變）、`confirm_repeat`（整批需要重新確認，列出會重複的項目）。
  - 檢查與寫稽核在同一個交易，並先鎖住批次列（`FOR UPDATE`）；兩個人同時下載時，第二個一定看得到第一個的紀錄。
- **帳戶沒換就重新出款要確認**（`src/lib/payout-returned-account.ts`）：商家目前的出款帳戶和最近一次取消的退回出款相同時，月結管理顯示警告，`createPayoutBatchAction` 沒收到該筆的 `returnedAccountConfirmed`（值是被取消項目的 id）就回 `?error=returned_account`、不寫任何資料；確認記在 `create_payout_batch` 稽核。之後同一帳戶有一筆付款成功就不再詢問。
- **和推薦獎金沖回（A21-03）互不影響**：推薦獎金用自己的表（`PlatformReferralPayout`），不會進商家匯款檔。同一商家的方案費退款與「取消並重新出款」先後或同時發生，結果相同。
- **取消並重新出款**（`cancelFailedPayoutItemAction` → `src/lib/payout-reissue.ts`）：只有 `failed` 且綁定月結的項目可取消；需要財務 step-up、取消原因（500 字內）、勾選已向銀行確認退回，送出前再確認一次。一個 Serializable 交易內：項目改 `cancelled` 並清空 `settlementId`（帳戶快照與金額不變）；月結回到 `locked`、清空批次與出款日；重算批次筆數、總額與狀態；寫稽核 `cancel_failed_payout_item`。月結與項目的批次、金額或狀態不一致時整筆不寫，回 `cancel_conflict`。
- **之後**：月結在月結管理可再放進新批次，新批次讀取商家目前的出款帳戶（變更後有 24 小時冷卻，期間建立批次會被拒絕）。「標記 retry」則是匯到同一個帳戶。
- **每筆月結最多一個有效項目**：`PayoutItem_vendorId_settlementId_key`（`settlementId` 有值時唯一）加上 `PayoutItem_cancelled_released_check`（`cancelled` 必須沒有 `settlementId`）由資料庫保證。原月結的月份與 id 寫在項目的 `failReason`（`formatCancelledPayoutNote`），批次頁顯示「原 YYYY-MM 月結」。
- **批次狀態**（`derivePayoutBatchStatus`）：`cancelled` 項目不計入筆數、總額與狀態；全部取消的批次是 `cancelled`；其餘沒有失敗或重試項目時回到 `exported`（曾匯出）或 `draft`。
- 回歸：`src/app/actions/payout-reissue-actions.db.test.ts`、`src/lib/payout-reissue-refund.db.test.ts`、`src/lib/payout-cancelled-status-migration.db.test.ts`、`src/lib/payout-state.test.ts`。

### 帳單金額的規則（A21-01）

平台開給商家的帳單：不重複收、開了就不變、不該開的不開。判斷都在 `src/lib/billing.ts`（金額）、`src/lib/plan-fee-month.ts`（月費、封測、權限）與 `src/lib/billing-cycle.ts` 的 `decideInvoice`（帳單要怎麼動），結果是 `invoiceOutcome`。

- **平台只收月費與超量費**（A22-01）：金流月費（`paymentServiceFeeCents`）、交易服務費率（`transactionFeeRateBps`）與聯盟結算管理費（`affiliateManagementFeeCents`）在所有方案都是 0。欄位與計算保留，舊月結與舊帳單才能重算；畫面上這三項是 0 就不列，舊帳單有金額照常列出，CSV 欄位不變。金流手續費由統一金流收取，不是平台費用。
  - 方案（月費／每月觀看／影片儲存／每月寄信）：Starter NT$2,980／300 小時／1,200 分／10,000 封；Growth NT$7,980／1,000 小時／3,000 分／30,000 封；Team / Pro NT$17,800／2,333 小時／6,000 分／60,000 封；封測方案的額度與 Growth 相同、0 元。數字在 `prisma/seed.ts` 與 `src/lib/beta-plan.ts`；`includedEmails` 是 0 代表不限。
  - 改方案價格時，還沒付款的結帳保留原金額：商家再選一次會先看到新金額並確認（`?error=price_changed`），舊的那筆在確認前先付款成功就照原金額開通。
- **選方案付款的那個月不再收月費**（M-1）：該月採用的訂閱（`settlementMonthPlan`）如果是同一個月在方案結帳付款開通的，月費是 0，其他費用照算，不按天折算。只認伺服器建立的方案付款：同一商家、metadata `billingPurpose = platform_subscription_checkout` 且 `platformSubscriptionId` 就是這筆訂閱、狀態 `paid` 或 `partially_refunded`。全額退款、付款失敗、`payment_superseded` 都不算；沒有經過結帳的訂閱（例如人工建立）照收。
  - 「哪個月付款」是付款通知 `occurredAt` 的 UTC 月份：webhook 在同一個交易把它寫成 `VendorSubscription.startedAt`，也用它算平台推薦第一次付款的 `serviceMonthKey`，兩邊都走 `utcMonthKey`，不可以另寫一份。不用付款列自己的 `occurredAt`，因為後來的狀態變更會改它。
  - 帳單列表、帳單明細（含列印）與兩個月結頁會顯示「本月月費已在選方案時付清」。
  - **推薦續費佣金**：計算基礎是帳單月費，所以月費 0 的月份沒有續費佣金。第一次開通的月份本來就由第一次付款的佣金涵蓋。商家之後**升級方案**的那個月，月費改由方案結帳收、不在帳單上，而方案結帳只有商家的第一次付款有佣金，所以那個月推薦人目前沒有佣金；會在 A21-10 補上。
- **帳單開出去之後，排程不改金額**（M-2／F-6）：帳單是 `issued`／`overdue` 時，排程只更新月結與撥款。重算不同就計入排程結果 `openInvoiceDifferences`，後台月結頁「帳單金額和最新計算不同」列出兩個金額（`readOpenInvoiceDifferences`，最多 50 列；帳單付款、作廢或改成一致後就消失）。
  - 財務在月結頁手動「產生月結」時才更新帳單金額，而且帳單要還沒付款、沒有進行中（`pending`）的帳單付款。商家正在付款時帳單不變、月結照樣更新，頁面說明原因。付款檢查與帳單更新在同一個 Serializable 交易，商家建立帳單付款也是 Serializable 並讀同一張帳單，所以兩者同時發生時一定有一方重試，付款金額永遠等於帳單金額。
  - 月結鎖定後不能重新產生，帳單就維持原金額；要改帳單請在鎖定之前。有差異的月份，鎖定按鈕上方會先寫出兩個金額與這個後果。
  - 清單只在重新產生真的能改帳單時（`canRegenerate`：未鎖定、月份已結束、該月可以開帳單）才給「帶入產生月結」，否則寫明帳單維持原金額。
  - 已付款／已退款的帳單沿用 A20-11；沒有方案的月份（方案付款已全額退款）帳單也沿用 A20-11，維持原樣且不列入差異清單。
- **沒有「平台方案、帳單、用量與月結」模組（`billing`）就不開帳單**（M-5）：排程與手動都只產生月結，已存在的帳單不動，計入 `settledWithoutInvoice`。月結上的方案費用顯示 0，因為沒有向商家收。之後才開放**不補開**以前月份：商家必須現在有權限，而且在該月結束時（次月 1 日 00:00 UTC）就有。月底當時的權限取自月底之後第一筆 `update_vendor_beta_feature_grants` 稽核的 `before`；之後沒有變更過就是目前的值。直接改資料庫的權限沒有稽核，會被當成一直如此。
- **同一筆交易服務費只收一次**（M-6 b）：平台代收的月份，付款上的 `platformFeeCents` 已從撥款扣掉，帳單的交易服務費是 0。只有商家自行收款（`paymentMode = byo`）的月份平台沒有撥款可扣，才列在帳單上；目前沒有這種付款。月結的 `transactionServiceFeeCents` 在兩種情況都存當月的費用。
- **月份結束後才開帳單**：月份（UTC，`settlementMonthEnded`）還沒結束時，財務仍可產生月結草稿查看，但不建立也不修改帳單（`month_not_ended`），頁面說明月份結束後才會開帳單。否則會開出只算到當天的帳單，之後排程又不會改它。
- **應收還沒開帳單就不能鎖定**（`settlementLockBillingError`，`src/lib/billing-cycle.ts`）：鎖定的月份不會再產生，帳單就永遠開不出來。`lockSettlementAction` 在鎖定交易之前檢查，兩種情況擋下，並在月結頁寫出是哪個商家、哪個月份；其他商家與月份照常鎖定（目前一次只能鎖一筆，沒有整批鎖定）：
  - `draft_before_month_end`：月結最後一次寫入早於月份結束（月中看的草稿）。
  - `invoice_missing`：該月有方案、可以開帳單、沒有任何月費帳單，而重新計算後應收大於 0（或算不出來）。影片用量對帳未解決而算不出來時，直接回 `stream_reconciliation_required`（A21-16）。這裡重新計算，不看草稿存的費用：草稿可能在月底之後只改了人工調整，或是在 `billing` 模組暫時關閉時產生的，存的費用是 0。
  - 沒有方案、月底時沒有 `billing` 模組、應收 0、帳單已作廢的月份本來就不開帳單，照常可以鎖定。
  - 不處理也會恢復：排程每天重算上個月未鎖定的月結，帳單日之後就會開帳單，再鎖定即可。更早的月份要由財務手動產生。
  - 檢查之後、鎖定之前才入帳的方案付款或新開的帳單會讓答案改變，所以檢查前先記下判斷依據（`settlementInvoiceBasis`：帳單 id，或方案訂閱 id 與模組是否開放），鎖定交易內再讀一次，不同就回 `?error=conflict`，再按一次會得到真正的原因。
  - 影片服務使用量對帳未解決時不能產生月結：回 `?error=stream_reconciliation_required&vendor=…&month=…`，畫面連到 `/admin/billing/stream-reconciliation`，並保留表單的商家與月份。
  - **鎖定時再檢查一次影片使用量對帳（A21-16）**：對帳可能在草稿產生之後才匯入或決定，而鎖定後月結與帳單都不再計算，錯的用量費會永遠留著。`lockSettlement` 在鎖定的 Serializable 交易內呼叫 `assertSettlementStreamUsage`（`src/lib/stream-usage-reconciliation.ts`）；「未解決」的判斷（`MISMATCH` 或 `ESCALATED`）與產生月結共用 `blockingStreamUsageReconciliation`。
    - 未解決：回同一個 `stream_reconciliation_required`（帶商家與月份），什麼都不寫入。
    - 曾決定採用影片服務的分鐘數（`ACCEPT_PROVIDER`）：財務最後一次手動產生（稽核 `generate_settlement` 記下的 `calculation.streamUsageReconciliationId`）必須用到最新的那筆對帳，否則回 `stream_usage_changed`，頁面附「帶入產生月結」。每日排程重算不算數，因為它不改已開立的帳單。例外：帳單是在所有對帳紀錄最後一次變更**之後**才第一次開立（`invoice.createdAt` 是那次產生開始的伺服器時間，之後不變），金額已用到最新的對帳，直接放行；時間剛好相同時以擋下為準。
    - 全部一致，或決定沿用平台帳本：用量費不變，不必重新產生。沒有方案或月底時沒有 `billing` 模組的月份不收用量費，不檢查（`invoiceBasisIsBilled`）。
    - 匯入對帳的交易會讀該月月結，所以和鎖定重疊時一定有一方衝突：匯入先完成，鎖定以 `conflict` 失敗；鎖定先完成，匯入自動重試一次，稽核記 `settlementLocked: true`。月份鎖定之後才匯入的不一致不會改月結，仍留在對帳頁待處理。
- **每個商家每個月只有一張月費帳單**：帳單編號含商家網址（slug），商家可以隨時改網址，所以**不可以用編號或 slug 找帳單**；一律在產生月結的交易內用 `vendorId`＋`monthKey`＋`invoiceType` 找（`monthInvoice`），編號開立後不變。不需要另加唯一鍵：每次產生都先寫同一列月結（`(vendorId, monthKey)` 唯一），交易是 Serializable，兩次產生重疊時一定有一方以 `conflict` 失敗，改網址夾在中間也一樣。更早的版本若已經開出兩張，已付款的優先，其次是未作廢的；另一張不會自動處理，而且還能付款。月結管理頁的「同一個月有兩張以上的帳單」會列出這些月份（`readDuplicateMonthInvoices`，唯讀，不含已作廢的），由財務決定保留哪一張。
- **沒有金額就不開帳單**（m-1）：總額 0 不建立帳單（計入 `settledWithoutInvoice`）。未付款的帳單手動重新產生後變成 0，改成 `void`，保留開立時的金額；作廢後不會恢復，也不會重開。作廢之後該月又算出金額時，沒有人會被收費：排程計入 `voidInvoiceDifferences`，並寫稽核 `settlement_void_invoice_kept`（手動產生時頁面也會說明），由平台人員決定怎麼處理。商家帳單頁的累計金額不含作廢帳單。舊的 0 元帳單不會被標成逾期，手動重新產生就會作廢。
- **封測方案涵蓋過的月份不收超額費**：`beta-growth` 在該月任何時間有效過（`betaPlanCoveredMonth`），整個月的超額費是 0，封測期間的免費用量不會因為月中改買付費方案而被收費。方案付款的通知遲到、付款時間早於封測方案的開始時間時，被取代的方案結束時間不會早於它自己的開始時間（`endReplacedPlans`），所以仍算涵蓋過那個月。
- **改成較便宜的方案，下個月 1 日才換**（A22-03，owner 2026-12-29 決定）：這個月照原方案收費和使用，所以月底降級不會讓整個月變便宜。月份界線和月結一樣用 UTC（台灣 1 日早上 8 點）。升級、同價更換、沒有方案或封測方案時的選購照舊：付款後立即生效。
  - **什麼算較便宜**（`src/lib/plan-downgrade.ts` 的 `isPlanDowngrade`）：目標方案月費低於目前有效且付費方案的月費，免費方案也算。Sandbox 與 staging 的測試方案（NT$1～3）不適用，照舊付款後立即生效。
  - **不用先付款**：月費在月份結束後由帳單收，所以降級只登記一筆 `VendorSubscription`，狀態 `scheduled`、`startedAt` = 下個月 1 日。其他地方只讀 `active`／`ended`，生效前它對額度、月結、付款、推薦與報表都沒有作用。預約只能由 `schedulePlanDowngrade`（`src/lib/platform-plan-downgrade.ts`）建立：和升級相同的守門（CSRF、owner、`billing` 模組、15 分鐘內 MFA），並比對對話框顯示的月費與生效日，不同就請商家重看頁面。舊頁面把較便宜的方案送到結帳時，也只請商家重看，不建立付款。
  - **生效**（`applyDuePlanChange`，`src/lib/scheduled-plan-change.ts`）：舊方案的 `endedAt` 與新方案的 `startedAt` 都是預定的 1 日，不是執行時間，並更新 `VendorUsageLimit` 的額度；所以晚跑、重跑的結果和準時相同，同一個月不會多收或用錯方案。執行的時機：`webhook-retry` 排程（每 5 分鐘，不需另外啟用）、`billing-cycle` 排程開始時，以及產生月結、選方案、方案付款、方案退款之前（同一個交易）。所以排程停擺時月結也不會用錯方案。播放額度是在生效執行時才換；觀看量按月累計，換上後整個月都算進新額度。方案頁在 1 日之後就不再顯示「取消更換」；排程還沒跑、商家按下的是舊頁面時，方案在同一個交易換上，頁面寫「方案已經更換，來不及取消。」（`?status=plan_started`）。對話框寫出具體月份（「12 月照 Team / Pro 收費和使用」），台灣 1 日清晨（UTC 仍是上個月）也不會誤會。
  - **預約期間**：再選另一個較便宜的方案就取代預約；選目前方案或按「取消更換」就取消（狀態 `schedule_cancelled`）；升級付款成功、目前方案全額退款、套用封測方案，都在同一個交易取消預約；取消已收款的預約時，平台財務在 commit 之後收到警示（四種退款路徑、付款通知、封測方案都一樣）。生效時如果已沒有有效的付費方案，也只取消、不換。商家被凍結時照常更換，但不解除凍結，也不恢復已撤銷的使用權。建立預約時，先前沒付款的方案選擇一律作廢，之後才到的款項依 A21-02 交給平台財務。
  - **生效前方案有變動**：漲價照生效後當月的月費收（和其他商家一樣）。下架就不換：維持原方案，寫稽核 `scheduled_plan_change_unavailable` 並發出警示，由平台聯絡商家。
  - **推薦**：降級不是購買，不建立推薦歸屬、沒有第一期折扣；每月推薦佣金照帳單實收的月費。
  - **規則上線前已建立的較便宜方案結帳單**：付款成功時不立即生效，也變成下個月 1 日生效的預約，這筆錢就是下個月的月費，所以下個月帳單月費是 0。是不是「較便宜」用結帳當時定下的金額判斷（`paidPlanStartsNextMonth`）：付款金額低於目前方案的月費才算，月費以結帳時存的 `currentPlanMonthlyPriceCents` 為準，規則上線前的結帳單沒有這個值，就用目前方案現在的月費。所以結帳後才調價，不會讓已付款的升級等到下個月，也不會讓已付款的降級在當月生效。推薦佣金在預約期間不記，生效時才記（`plan_change`，服務月份是生效的月份、比例是那個月的），所以被取消的預約不會佔住月份，那個月的帳單照常有續約佣金。全額退款後補記同月另一筆方案付款時（`accrueRemainingPlanPayment`），也以方案開始的月份找付款。這種已收款的預約如果之後被取消（取消更換、升級、退款、下架），款項進平台待處理清單（`plan_superseded_payment`）由財務退款。
  - **已知、這次不做（需要 migration）**：每個商家最多一筆 `scheduled` 只靠 Serializable 交易保證，沒有 partial unique index；排程每 5 分鐘用 `status`＋`startedAt` 找到期的預約，目前只有 `(vendorId, status)` 索引，資料量變大後要加 `(status, startedAt)`。
  - 稽核：`schedule_plan_change`、`cancel_scheduled_plan_change`、`apply_scheduled_plan_change`、`scheduled_plan_change_unavailable`。
  - 回歸：`src/lib/scheduled-plan-change.db.test.ts`（真實 PostgreSQL：月底降級、下月只收一次、排程停擺一整個月、重跑、並行升級與生效、取消、退款、封測、漲價、下架、推薦佣金）。
- **回歸測試**：`src/lib/invoice-amount-rules.db.test.ts`（真實 PostgreSQL，含鎖定時漏開帳單、改商家網址、兩次產生重疊、排程連跑三天、付款進行中重新產生、付款與重新產生同時發生、月中升級、退款、封測、0 元）。

## 租戶與權限

從已驗證使用者、active membership、current vendor、platform role 與 capability 追到最後一個 DB 操作。每個輸入 ID 及 relation connect 必須以 compound ownership predicate 或 server-side ownership check 綁定；不先做 global query 再於記憶體過濾。

| 資料 | 範圍 | 必要負向回歸 |
| --- | --- | --- |
| Product／video／form／live／script／role | vendorId＋feature permission | 外租戶不能 read／connect／mutate |
| Payment account／transaction／refund | vendorId＋實際 finance capability | 外租戶不能 list／export／mutate |
| Settlement／invoice／payout | vendor view；platform 明確 mutation | vendor finance 不能操作全域資源 |
| Affiliate／click／commission | vendorId＋affiliate ownership | referral code 不能跨 tenant |
| Audit／webhook | 平台或租戶範圍、必要去識別 | 不揭露其他 tenant、payload 或 secret |

### 商家成員角色範圍（F-025 現況，2026-11）

| 角色 | 後台 | 夥伴佣金 | 聯盟出款 | 買家客服資料 |
| --- | --- | --- | --- | --- |
| owner／admin | 可進入 | 全部（本商家） | 可標記已付款／作廢；需 15 分鐘內 MFA step-up | 客服案件全部 |
| accountant | 可進入（財務頁） | 全部（本商家，`requireVendorFinance`） | 同 owner：需 MFA step-up；不能核准收款資料或匯出提領 CSV（只限 owner／admin） | 不可進入客服案件 |
| support | 只有客服案件與帳號安全 | 不可 | 不可 | 本商家全部客服案件（不限指派給自己）；買家姓名與 Email 只看遮罩值，案件內容（買家回覆、內部紀錄）解密顯示；不可看付款或退款原因 |
| partner（夥伴） | 不可（永遠不成為 vendor context，所有商家 guard 導回夥伴入口） | 只有自己被授權的推廣者（`AffiliatePortalAccess` 綁定成員與使用者；上線看得到下線訂單的層級，但第 2 層以上不揭露推廣碼） | 不可 | 不可 |

聯盟出款另受平台開關 `AFFILIATE_PAYOUTS_DISABLED`（F-052）約束：開啟時任何角色都不能標記已付款或匯出提領 CSV；不論開關，標記已付款都必須有已啟用的商家出款政策與已匯出的扣繳快照。support 讀取範圍目前不縮小：案件多數未指派，縮成「只看指派給自己」會讓客服無法接手，留待有客服排班需求時再評估。

### 報名名單、學員、訂單 CSV 匯出（WO-D1，2026-12）

三個匯出都帶走未遮罩的姓名、Email 與電話，控管靠重新驗證與稽核紀錄，不靠遮罩。共用守門在 `src/lib/personal-data-export.ts`，CSV 編碼在 `src/lib/csv-export.ts`（所有後台 CSV 共用同一個防公式注入規則）。

| 路由 | 內容 | 篩選 |
| --- | --- | --- |
| `/forms/[id]/submissions/export` | 一份報名表的報名者：報名時間、姓名、Email、電話、驗證狀態、來源、直播名稱 | 驗證狀態、直播（`liveId`）、來源、日期 |
| `/customers/export` | 每位報名過的學員一列（依 `customerKeyHash` 合併，取最近一次報名），附累計已付款訂單數（paid、partially_refunded、refunded）；依使用者目前的銷售專案範圍。不限學員人數：報名紀錄新到舊分批讀取，每位學員第一次出現（最近一次報名）才寫出 | 無 |
| `/orders/export` | 訂單編號、下單時間、商品、訂單金額（`totalAmountCents`）、幣別、付款狀態、顧客姓名與 Email（解開訂單的加密信封，失敗時用遮罩值） | 與 `/orders` 相同（`src/lib/order-list-filters.ts`）＋日期 |

- 學員匯出的硬上限算「讀取的報名紀錄」：500,000 筆（開始前數到超過就回 413；串流中超過讓下載失敗）。AuditLog 的 `rowCount` 是讀取的報名紀錄數，`filters.rowCountUnit` 為 `registrations`，是寫出學員數的上限。
- 電子發票匯出（`/billing/electronic-invoices/export`，finance 角色）比照：同站檢查 → 財務角色 → 15 分鐘內 MFA → 共用速率限制 → 筆數（上限 50,000，超過回 413，可用 `from`／`to` 台灣日期分段）→ AuditLog `download_electronic_invoices_csv`（只記筆數與日期）→ keyset 分批串流。
- 訂單匯出解不開買家加密信封時，該列用遮罩值，檔案最後多一行「# 注意：有 N 筆訂單…」說明筆數（只在 N > 0 時出現，不含密文與訂單編號），伺服器同時以 `captureOperationalError` 記 `status=decrypt_failed`、`undecryptableCount`。
- 順序固定（報名名單與訂單匯出）：同站檢查（`isSameSiteNavigation`：`Sec-Fetch-Site` 只接受 `same-origin`／`none`，有 Origin／Referer 時必須是本站，否則 403，不讀 session、不查資料、不寫稽核）→ owner／admin（`requireVendorManagerContext`）→ 15 分鐘內 MFA（未通過導向驗證後回清單頁）→ 速率限制（每帳號每分鐘 5 次，IP 層與帳號層共用 `ACCOUNT_RATE_LIMITS.personal_data_export` 一份定義）→ 輸入的 formId／liveId／productId 以目前商家驗證，不屬於就 404（不是空檔）→ 同時進行的匯出數（A15-03，見下）→ 筆數（以開始匯出的時間點凍結）→ 超過上限回 413 並說明怎麼縮小範圍（報名名單 500,000 筆、訂單 200,000 筆；A14-06 前是 10,000 筆）→ 寫 AuditLog → 以 keyset 分批查詢串流輸出。
- 串流輸出的上限是固定值（不是開始時數到的筆數）：報名名單 500,000 筆（`PERSONAL_DATA_EXPORT_MAX_ROWS`）、訂單 200,000 筆（`PERSONAL_DATA_ORDER_EXPORT_MAX_ROWS`）。讀滿上限後再探一筆，還有資料就讓下載失敗（`PersonalDataExportLimitError`），不會默默少一筆。串流中途出錯時，伺服器以 `captureOperationalError` 記一筆 `source=personal_data_export`、`operation`（registrations／customers／orders／electronic_invoices）、`status`（`stream_failed`／`row_limit_exceeded`／`deadline_exceeded`），不含錯誤訊息與個資。
- 分批讀取（A14-06）：每批都是「原本的篩選條件（含 `vendorId` 或 `formId`＋`form.vendorId`）AND 游標條件」，游標是上一批最後一列的 `(createdAt, id)`，排序 `createdAt desc, id desc`，同一時間的多筆以 id 排開，不漏不重複。游標條件多帶一個 `createdAt <= 游標時間`，讓 PostgreSQL 從游標位置開始讀新索引 `CommerceOrder (vendorId, createdAt, id)`／`FormSubmission (formId, createdAt, id)`；沒有這兩個索引時每一批都要把整個商家（或整份表單）的資料讀一遍再排序，筆數一多就慢到無法完成。訂單每批 200 筆、報名每批 500 筆，記憶體只放一批。
- 時間上限（A14-06）：個資匯出超過 270 秒（`PERSONAL_DATA_EXPORT_STREAM_DEADLINE_MS`，比平台預設的 300 秒早）就不再讀下一批，讓下載失敗並記 `deadline_exceeded`。四個匯出都從收到請求起算（權限檢查、計數、寫稽核都算在內；學員與電子發票匯出在 A15-03 前是從第一次讀取起算）。這個檢查只在瀏覽器要下一批時才做，所以通常能在平台切斷前留下紀錄，但不是一定：瀏覽器完全停止讀取時，程式停在原地，平台在 300 秒切斷連線，不會有 `deadline_exceeded` 紀錄。合成資料 200,000 筆訂單在本機 PostgreSQL 約 50–65 秒讀完（A15-03 再量一次：200,000 筆訂單 62.9 秒、24.7 MB；500,000 筆報名 23.9 秒、51.8 MB；同一個 Node 程序 RSS 最多增加約 37／50 MB，記憶體只放一批）。下載失敗時請商家用日期區間或篩選分批匯出。
- 暫時性錯誤重試（A14-06 審查 MINOR-3）：每一批的讀取遇到可重試的資料庫錯誤（連線池忙碌 P2028／P2024；serialization failure 或死結 P2034／40001／40P01）時，同一個游標重讀，最多讀 3 次，中間等 200 ms、800 ms，每次重讀前也檢查 270 秒期限。其他錯誤、3 次都失敗或超過期限，照舊讓下載失敗並記 `stream_failed`。只重試讀取那一步：把一批資料轉成 CSV 時會累計筆數（解不開的訂單、已寫出的學員），重跑會算兩次，所以不重試。
- 未驗證（A14-06 審查 MINOR-2）：中途失敗（期限、上限、資料庫錯誤）時，伺服器以 `controller.error()` 結束串流。A15-03 在本機用 Next 實際送出 route handler 回應的 `pipeToNodeResponse` 接上真的 HTTP 連線驗證：中途資料庫錯誤時連線被切斷，HTTP client 收到的回應是未完成（`complete=false`，沒有 chunked 結尾），不會被當成正常結束的檔案（`src/lib/personal-data-export-concurrency.db.test.ts`；把 `controller.error()` 改成 `close()` 時這個測試會失敗）。但**經過 Vercel 代理時瀏覽器是否一樣顯示「下載失敗」，而不是一個看起來完整的檔案，尚未在 staging 驗證**。大檔（20 萬筆訂單、50 萬筆報名）在 Vercel 上的耗時與檔案大小也只在本機量過。開放大量匯出前要在 staging 用合成資料各量一次，並刻意觸發一次中途失敗（例如暫時把期限調小）。檔尾不加完成標記，避免改變 CSV 格式。
- 每個商家同時進行的匯出數（A15-03，A14-06 審查 MINOR-3）：四個個資匯出（報名名單、學員、訂單、電子發票）合計，同一個商家同時最多 2 個串流（`PERSONAL_DATA_EXPORT_MAX_CONCURRENT_PER_VENDOR`）。每個串流一次只讀一批，最多占一條連線；2 個讓管理者可以同時下載訂單和一份報名名單，又不會讓同商家的多位管理者（每人每分鐘 5 次、每次最長 270 秒）同時開十幾個串流，和直播觀眾搶同一個連線池。第三個請求在權限、MFA、限流與輸入檢查之後、數筆數之前就被擋下（所以最多 50 萬列的計數也算在內），回 429、`Retry-After` 最多 30 秒，文字「目前已有 2 個匯出正在進行，請等其中一個下載完成後再試。」，不寫稽核。名額是有到期時間的租約（`withPersonalDataExportSlot` → `acquireConcurrencyLease`，`src/lib/rate-limit.ts`），key 只有商家 id；Upstash 上跨執行個體共用，串流讀完、失敗、超過期限、瀏覽器中斷（串流被 cancel）時歸還，回 413／404 或開始串流前出錯也會立刻歸還。**回應還沒送出時瀏覽器就離開**（例如計數還在跑時重按匯出、關掉分頁）時，Next 不會讀也不會 cancel 串流，所以另外監聽 `request.signal`：連線在回應完成前關閉就歸還（審查 MAJOR-1）；歸還請求用 `after()` 登記，避免 Vercel 在回應結束後凍結函式、`ZREM` 沒送到（審查 MINOR-2）；交給 `after()` 的等待最晚在 330 秒時由一個不會撐住程序的計時器結束並歸還名額，所以就算 Next 在讀 body 之前出錯，`waitUntil` 或自架關機也不會一直等（A16-02，複查 NIT-A）；`after()` 在請求內失敗（例如平台沒有提供 `waitUntil`）時，每個執行個體告警一次 `personal_data_export`／`slot_keep_alive`／`after_unavailable`，在請求外（測試、腳本）則不告警（複查 NIT-F）。交出名額後回傳的回應如果沒有 body，會立刻歸還（複查 NIT-B）。**下載中途斷線時可能短暫多一條連線（這一批讀取與重試結束前，負載高時可能數秒）**：斷線的 abort 會立刻歸還名額，但正在跑的那一批查詢（含最多兩次重試）還沒結束，在這一批讀取與重試結束前（負載高時可能數秒），同一個商家可以再開新的匯出，短暫多占一條連線；影響很小，接受（複查 NIT-C）。HEAD 一律回 405，不占名額也不寫稽核（審查 MINOR-1；Next 原本會用 GET 處理 HEAD）；四個 route 也自己回 OPTIONS（204），兩者的 `Allow` 都是 `GET, OPTIONS`（A16-02，複查 NIT-D：Next 自動產生的 OPTIONS 會把 export 的 HEAD 也列進去，和 405 不一致）。名額已滿的 429 仍會用掉每分鐘 5 次的下載額度（審查 NIT-7，沒有改）。歸還沒送到（平台在 300 秒強制結束、瀏覽器停止讀取、Upstash 暫時故障）時，名額 330 秒（`PERSONAL_DATA_EXPORT_SLOT_TTL_MS`，大於 270 秒期限與平台 300 秒）後自動過期。Upstash 故障時改由各執行個體在記憶體各自計數（和下載限流同屬 `FALLBACK_RATE_LIMIT_SCOPES`：故障不該讓商家拿不到自己的資料，MFA 與 PostgreSQL 帳號層的每分鐘 5 次仍然有效），Upstash 變數未設定時回 503。不需要 migration（advisory lock 或新表都會在整段串流期間占住一條連線）。細節見 `docs/production-rate-limit-runbook.md` §7 第 14 點。測試：`src/lib/rate-limit-lease.test.ts`、`src/lib/personal-data-export.test.ts`、`src/lib/personal-data-export-concurrency.db.test.ts`。大型匯出期間仍會持續借還 Prisma 連線，與直播觀眾熱路徑共用同一個連線池，要在 staging 壓測時一起量。
- CSV 防公式注入（`csvCell`）：跳過開頭的空白、控制字元、DEL、零寬字元後，若是 `= + - @` 或全形 `＝ ＋ － ＠` 就加單引號；值以 tab、CR、DEL、U+200B–U+200D、U+FEFF 開頭時也加單引號。
- AuditLog：`download_registrations_csv`／`download_customers_csv`／`download_orders_csv`，`after` 只有 `rowCount` 與篩選條件；搜尋文字只記「有沒有用」。
- 不匯出付款方式、卡號片段、交易細節與內部 id；日期都是台灣時間。
- 只在結帳留下資料、沒有報名的買家不在學員匯出內，請用訂單匯出。

### 封測方案（O-22，A21-05，2026-12-25）

沒有方案的商家（沒有 `active` 的 `VendorSubscription`，`VendorUsageLimit` 沒有資料或上限為 0）直播分鐘**不設上限**，費用由平台負擔。封測期間商家不能自己結帳，所以由平台管理員在 `/admin/vendor-features` 逐家套用。

- **方案資料**：`BillingPlan` code `beta-growth`、名稱「封測方案（Growth 額度）」，額度與 `growth` 相同（每月 60,000 分鐘、寄信 30,000 封），`isActive: false`（商家方案頁不列出、結帳拒絕），所有費用與費率都是 0。常數只在 `src/lib/beta-plan.ts`。第一次套用時若資料庫沒有這筆就建立；已經有就照用、不改內容，但若它會收費、可販售或沒有分鐘上限，套用會拒絕（`plan_invalid`）。
- **權限**：與封測模組授權相同：CSRF → 平台財務管理員 → 15 分鐘內 MFA。表單只送商家 ID（結束時加原因），方案、額度與金額都由伺服器決定。
- **套用**（`applyBetaPlan`，`src/lib/beta-plan-admin.ts`，一個 Serializable 交易）：建立 `active` 訂閱（`platform`、帳單日 5）、寫入額度與 `entitlementStatus: "active"`、下個月 1 日（UTC）重設、寫稽核 `apply_beta_plan`。本月已用量保留；只有 `resetAt` 已過期的舊 `streamMinutesUsed` 歸零，避免上一期的數字因為重設日往後移又被算進本月。
- **不取代別的方案**：已經有其他進行中的方案就拒絕；已經是封測方案回「已套用」。付款中的方案（`pending_payment`）不動，付款成功時照一般換方案流程結束封測方案並換成付費額度（付款通知、商家重試、補單都一樣）；封測方案不算「更新的選擇」，不會讓這筆錢變成待處理事項（A21-02 F-3）。套用、結帳與付款通知都是 Serializable，同時發生時只會留下一個進行中的方案。
- **結束**（`endBetaPlan`）：必填原因（只進稽核 `end_beta_plan`），訂閱改 `ended`，額度回到沒有方案（全部為 0、不設上限）。只對 `beta-growth` 有效。結束後有買家款的月份仍照常月結、撥款，不收方案費用：月中結束的那個月沒有方案，不開帳單；月份過完、排程日前才結束的，上個月仍算封測方案（費用全是 0，也不開帳單，A21-01）。規則見「月結用哪個方案、沒有方案時怎麼算（A20-11 第二輪）」，不必先月結才能結束。
- **收費與推薦**：月底仍是封測方案的月份，月結照常產生，但月費、超額、金流月費與管理費都是 0。月中改買付費方案的月份依月底的付費方案計算（封測涵蓋過的月份不收超額費，另由 A21-01 處理）。封測方案不是「第一次購買」，之後透過推薦連結買付費方案，推薦人仍有佣金。
- **畫面**：每家商家的卡片顯示方案、實際生效的每月上限與本月已用（和播放檢查讀同樣的資料：`src/lib/vendor-plan-overview.ts`）；清單上方顯示全部未凍結商家中還沒有方案的家數。
- 測試：`src/lib/beta-plan-admin.db.test.ts`、`src/app/actions/finance-step-up.db.test.ts`、`src/app/(app)/billing/plans/referral-flow.db.test.ts`、`src/app/admin/vendor-features/page.test.tsx`。

### 封測合作協議閘門（O-11，2026-11-20）

商家要先同意現行版本的《封測合作協議》才能使用後台。條文與版本只在 `src/lib/beta-agreement-content.ts`；公開頁 `/policies/beta-agreement` 與後台彈窗讀同一份。

| 角色 | 未同意時 |
| --- | --- |
| owner（active） | `/beta-agreement` 阻擋式彈窗：全文、乙方（商家名稱＋自己的帳號 Email，伺服器帶入）、捲到底才能勾選、勾選後才能送出；同意後回原頁（安全的站內路徑）或 `/dashboard` |
| admin／accountant／support／其他後台角色 | 同一頁，只顯示「等待商家 owner 同意」與全文，沒有同意按鈕；Server Action 也拒絕（`owner_required`） |
| partner | 不受影響（本來就不會成為 vendor context） |
| 平台管理員 | 不受影響（甲方），即使同時是某商家成員 |
| 學員、買家、公開頁 | 不受影響 |

- 閘門在 `requireVendorContext`（所有後台頁、layout、Server Action）、`requireVendorOwner` 與 `requireMerchantApiActor`（回 403 `BETA_AGREEMENT_REQUIRED`）。
- 直接用 `getCurrentAuth` 授權的 API 在角色檢查之後呼叫共用的 `betaAgreementApiResponse(auth)`，同樣回 403 `BETA_AGREEMENT_REQUIRED`：`products/upsert`、`live-danmaku/scripted` 的 POST（暖場腳本，協議第 5 條）、`live-danmaku`／`live-interactions/cards`／`live-chat/instructor`／`live-presenter` 的講師 POST、聯盟報酬匯出、`live-media` 的 `offer`（`heartbeat`／`stop` 不擋，部署當下正在進行的直播不會被切斷）。測試：`src/lib/beta-agreement-api-routes.db.test.ts`。
- 後續（尚未加閘門）：`media/videos/status`，以及上述 API 的 GET（講師端讀取）。未同意的商家打不開呼叫它們的後台頁，風險只剩直接打 API 讀自己商家的資料。
- `billing/plans/select` 的原生表單把 `/beta-agreement` 列在可轉址清單（`REDIRECT_PATHS`），未同意時轉到閘門而不是 500。
- 等待頁（非 owner）有「切換商家」，與 `/vendor-suspended` 共用 `src/lib/session-vendor-switch.ts`；稽核 `before.from = beta_agreement_pending`。
- 平台管理員本人是 owner 時不受閘門限制，但可自己開 `/beta-agreement` 為該商家同意。沒有 active owner 的商家見 `docs/goal-beta-prep-2026Q4/BETA-OPS.md`。
- 條文全文的 sha256 綁在版本號上（`src/lib/beta-agreement.test.ts`），audit `after.agreementSha256` 記錄同意當下的全文 hash；甲方名稱與信箱寫死在協議模組，不隨客服信箱變動。
- 判斷依據：這個 vendor 有沒有 `UserPolicyConsent(context = beta_agreement, agreementVersion = 現行版本)`；任何 owner 的同意都算，別的 vendor 的不算。條文實質變動時換版本號，所有商家下一次進後台都要重新同意。現行版本 `beta-2026.12.24`（2026-12-24 甲方聯絡信箱改為 support@carry-digital-nomad.in.net，O-9）。
- 同意副本（A10-07，owner 2026-12-09）：同意成功後（`after()`，不拖慢導頁）寄一封 Email 到同意者帳號的登入信箱：短摘要信（2026-12-16 owner 決定；原因：2026-12-12 staging 寄給 Gmail 的全文長信被 Gmail 以 550-5.7.1「likely unsolicited mail」退回，同網域的短信正常送達，SPF/DKIM/DMARC 都正確，問題在長篇法律條文加 SHA-256 字串的內容）：信首「如果這不是你本人的操作，請忽略這封信，並到客服頁聯絡我們」（連到 `/support`，不放甲方個人 Email）、「這是你同意的內容副本，請保存」、協議名稱、版本、同意時間（台灣時間）、同意者帳號（目前登入信箱）、乙方商家名稱（登入信箱還沒驗證時改寫「你的商家帳號」，不放註冊者自填的名稱；純文字版的換行與控制字元換成空白）、甲方名稱，加一個連結「查看你同意的版本全文」。信裡不放條文全文與 SHA-256；全文與 SHA-256 在公開頁 `/policies/beta-agreement/<版本>`（不需登入，未知版本 404），內容來自 `src/lib/beta-agreement-archive.ts` 的版本封存，所以連結顯示的是當事人同意的那一版，不是最新版。`/policies/beta-agreement`（不帶版本）仍只顯示目前版本。**改版規則：`BETA_AGREEMENT_VERSION` 換新版本時，必須先把舊版條文原樣複製成封存裡的凍結物件（封存的物件寫入後不得修改），再加入新版；`beta-agreement-archive.test.ts` 會檢查現行版本一定在封存中且內容與現行條文完全相同，沒加就會失敗。** 全部由伺服器紀錄帶入（同意列 → 帳號、商家），不讀表單。每筆同意列最多一封：`PolicyConsentCopyEmail.consentId` 唯一，插入即取得寄送權，重複送出或並行都不重寄；寄信服務 idempotency key 是 `policy-consent-copy:<consentId>`。屬平台交易信，直接走 `sendTransactionalEmail`（與帳號安全通知相同），不進商家的 `EmailDelivery` 佇列、不受每日上限。寄信失敗不影響同意：網路錯誤、5xx、429 等 1.5 秒後重試一次；409（同一 idempotency key 的請求還在處理或內容不同）是否已寄出不確定，不當成已寄出，記 `failed`（`lastErrorCode = uncertain`）交給補寄以同一個 key 再確認；仍失敗就記 `failed`、稽核 `policy_consent_copy_failed`，不告警。`/api/jobs/email-deliveries` 每輪最後補寄 `failed` 與停在 `sending` 超過 15 分鐘的副本，最多 3 輪、只在 23 小時內，用盡才告警一次（`retry_exhausted`）；沒設定寄信服務時不補寄也不告警。同意列的版本不在版本封存時（未知版本）不寄，不會寄出指到錯誤條文的連結；封存內的舊版本仍會寄出指向該版本的連結。
- 註冊條款副本（同 PR）：`merchant_registration` 與 `vendor_member_invitation` 的使用條款／隱私通知同意，在登入信箱驗證後才寄（不寄給未驗證地址）：商家註冊在點驗證連結成功那一次（`/api/auth/email-verification/confirm`），成員邀請建立的新帳號在接受邀請後（邀請連結已證明信箱）。內容是同意時間、帳號、兩份條款的版本與連結。同樣每筆同意列一封。重設密碼完成、既有帳號接受成員邀請、登入 Email 變更完成，只有在這次動作確實把信箱從未驗證變成已驗證時才排入（`scheduleRegistrationPolicyConsentCopies`，只寄還沒寄過的）；早已驗證的帳號不會因為之後重設密碼、接受邀請或改信箱而收到很久以前那次同意的副本（複查 MINOR-N1）。Email 變更的還原連結恢復的是帳號原本的地址，不排入。排程或 hook 出錯一律只記錄，不影響驗證、同意或變更本身。
- 新註冊：註冊頁只提示「進入後台前會請你閱讀並同意」並連到公開頁；`registerAction` 不寫協議同意，註冊後第一次進後台（`/welcome`）走同一個彈窗，同意後回 `/welcome`，同一人只同意一次。
- 測試與 fixture：e2e 以 `tests/e2e/helpers/beta-agreement.ts` 的 `seedBetaAgreementForLogin` 在登入前寫入同一種同意列（fixture，閘門照常檢查）；閘門本身由 `tests/e2e/beta-agreement.spec.ts` 與 `registration-onboarding.spec.ts` 用鍵盤操作驗證。staging WP4 合成商家由 `ensureWp4SandboxFixture` 寫入同意列；`staging-first-success.mjs` 在註冊後走 `BETA_AGREEMENT` 步驟。

### 沒有雙重驗證的帳號：登記與變更登入 Email 前的 Email 驗證碼（A9-b ②，SEC-01，2026-12-05）

沒有任何 factor 的帳號（商家使用者、平台管理員、夥伴都一樣），要先輸入寄到**目前登入 Email** 的 6 位數驗證碼，才能：

- 登記 TOTP（用途 `mfa_enrollment`）；
- 申請變更登入 Email（用途 `email_change`，審查 M-1：否則拿到密碼的人可以先把帳號改到自己的信箱，再用新信箱收登記驗證碼）。

只知道密碼、收不到這個信箱的人，就無法替帳號登記自己的驗證器，也無法把帳號搬走（F-169「先到先登記」）。`MFA_ENROLLMENT_ENFORCED`（A9-b ①）因此可以安全開啟。

| 步驟 | 行為 |
| --- | --- |
| 1. 寄碼 | `/mfa/setup`、`/settings/security` 的雙重驗證區，以及「變更登入 Email」卡片，先顯示「開始前：確認這是你的 Email」（只顯示遮罩後的地址），按鈕原生 POST `/api/settings/security/mfa/email-code/send`，表單只帶用途（`purpose`，其他值一律當作登記），不帶地址；收件人一律是帳號目前的登入 Email（伺服器在 `User` 列鎖內讀取）。寄新碼時只作廢**同一個登入 session、同一用途**的舊碼（審查 m-1：另一個登入不能讓你的碼失效）。上限：每個（帳號、登入 session）15 分鐘 3 封；每個帳號 24 小時內 10 封（各用途合計，以碼的資料列計算）。重設密碼成功時刪除該帳號全部碼（審查 m-A），所以把入侵者踢出去的 owner 可以立刻重新收碼。 |
| 2. 輸入碼 | 原生 POST `/api/settings/security/mfa/email-code/verify`。只比對**這個登入 session、這個用途**最新的有效碼：10 分鐘內、最多 5 次，第 5 次錯就作廢。碼以 HMAC 綁定帳號、session、用途與登入 Email，換了 Email、換了 session（例如另一個拿到密碼的人登入）、別的帳號或別的用途（登記的碼不能拿來改 Email，反之亦然）都用不了。同一帳號（不分 session、用途）錯誤也累計：15 分鐘內 10 次鎖 1 小時；任意連續 24 小時內 20 次（滑動窗口，每次錯誤記一列 `AccountEmailCodeFailure`，A10-02）鎖 24 小時；鎖定期間不比對碼也不寄碼，重設密碼可解除。 |
| 3a. 登記 | 驗證後 30 分鐘內才會出現「開始設定」按鈕與 QR code（`startMfaEnrollment` 也會檢查）；完成設定的交易在 `User` 列鎖內重新讀 factor（審查 m-3），只有 session 與列鎖內都看到 factor 才免驗證碼，否則消耗這筆已驗證的碼，沒有就不寫 factor（`mfa_email_required`）。 |
| 3b. 變更登入 Email | 驗證後才顯示新 Email 與目前密碼的表單；`requestAccountEmailChangeAction` 先檢查本 session 有已驗證的 `email_change` 碼（沒有回 `email_change_otp_required`，不檢查密碼、不寫任何東西），之後在 `processAccountEmailChangeRequest` 的 `User` 列鎖交易內消耗它（列鎖內沒有 factor 也一定要），沒有就不建立變更（`email_code_required`，寫 `account_email_change_suppressed`）。一個碼只能送出一次變更。 |
| 4. 通知 | 登記成功後寄「你的帳號已開啟雙重驗證」到登入 Email：不含驗證碼、密鑰或任何連結，附「不是你本人操作」的處理步驟（換信箱密碼、聯絡客服移除、用忘記密碼重設）。寄送失敗只寫稽核 `mfa_enabled_notice_failed`，不影響登記。變更登入 Email 原本就會寄通知與還原連結到目前的 Email。 |

- 移除 factor 的通知：客服移除工具（`removeAccountMfaBySupport`）原本就寄；解除帳號安全暫停並勾選刪除 factor（`releaseAccountSecurityHold`）現在也寄同一封無連結通知。使用者目前沒有自行移除 factor 的入口。
- 登入信箱已失效、又沒有 factor 的帳號無法自行登記或改 Email：平台管理員在 `/admin/account-holds` 用「客服變更登入 Email」工具處理（A9-02，`src/lib/account-login-email-support.ts`），採**兩人核准**：一位平台管理員送出申請（新 Email 兩次、處理原因、工單＋負責人書面核准編號＋身分核對備註、遮罩後的目前 Email），**另一位**平台管理員在申請 30 分鐘後、24 小時內輸入遮罩後的新 Email 核准才生效（A10-01：最短等待讓本人收到申請通知後能提出異議；太早核准回 `too_early` 並顯示剩餘分鐘，清單顯示「最早可核准時間」，DB CHECK `SupportLoginEmailChangeRequest_approval_window_check` 也擋）；申請人不能核准自己的申請（DB CHECK 也擋），任何平台管理員都能取消。每一步都需 15 分鐘內 MFA step-up，伺服器另在交易內確認操作者（與核准時的申請人）是有 factor 的 active 平台管理員。只處理 active、沒有平台角色、沒有 factor、不是自己的帳號；有爭議的帳號一律拒絕（7 天內被移除過 MFA：`User.mfaRemovedAt` 由 `UserMfaFactor` 的 DELETE trigger 在每次刪除時寫入，含 operator 手動 SQL，上線前的移除則看稽核 `account_mfa_removed_by_support`／`factorsRemoved > 0` 的 hold release／`mfa_admin_reset`；有可用的還原／取消連結；在變更鎖定期）；申請與核准必須是兩位不同的自然人，只有一位平台管理員時不得使用、也不得另開帳號，申請與核准時都在 `User` 列鎖下檢查；核准時帳號 Email 必須仍是申請時的地址，新 Email 不得被其他帳號使用或在還原期內保留。生效時密碼停用、新 Email 視為未驗證、撤銷所有 session、作廢密碼重設連結、未完成的變更與還原連結、解除 LINE 登入（`revokeUserLineAccess`），寫 `account_login_email_changed_by_support`（帶創辦人商家 `vendorId`，不含 Email），並寄無連結通知到新舊信箱；等待清單顯示申請通知是否送出（已送出／寄送失敗／沒有寄送紀錄；不是已送出時核准表單顯示警告，要求先聯繫本人），自由文字中的 Email（含全形「＠」，先 NFKC 正規化）以遮罩顯示（稽核保留原文）；創辦人商家 Email 不能同步時完成畫面提示另開工單。本人用「忘記密碼」從新信箱回來。程序見 `docs/launch/account-security-hold-runbook.md`「登入信箱已失效、且沒有雙重驗證」。開啟強制登記前要先通知負責人確認信箱收得到信。
- A9-02：每筆登入 Email 變更請求記錄 `verifiedBy`（`email_code` 或 `recent_mfa`）。migration `20261210101000` 執行當下**所有**開著的請求都沒有 `verifiedBy`，全部作廢並稽核（`account_email_change_legacy_request_voided`），包括 #772 之後合法建立的請求，申請者需重新提出；migration 之後、新程式上線前建立、仍沒有 `verifiedBy` 的請求在確認時被拒絕並作廢，帳號不變；還原連結照常可用。Production 先 migrate 再部署。A11-02：migration `20261212100000` 之後，資料庫直接拒絕新建立、沒有 `verifiedBy` 的請求（CHECK `UserEmailChangeRequest_verifiedBy_required_check`，截止時間是該環境執行 migration 當下），之後新增的建立路徑漏寫會在建立時失敗；之前的舊列不受影響，仍可被作廢。
- 不受影響：已有 factor 的帳號（不寄碼、不檢查；登記與變更 Email 照舊走 step-up 與 `/mfa/verify`）；備用碼與重設流程；觀眾端與公開頁。強制登記被擋的 owner／accountant 走同一組只需 `requireAuth` 的頁面與 POST，不會死循環。
- 寄信走既有 `sendTransactionalEmail`（Resend，`RESEND_API_KEY`、`EMAIL_FROM`）。沒有寄信設定時驗證碼寄不出去，畫面顯示「寄送失敗」，沒有 factor 的帳號無法登記雙重驗證、也無法變更登入 Email；已有 factor 的帳號不受影響。各環境怎麼處理：
  - **preflight（審查 m-2）**：`MFA_ENROLLMENT_ENFORCED=true` 而寄信設定不完整時直接 fail（訊息說明驗證碼寄不出去、會把 owner／accountant 擋在後台外）；未開啟強制時不檢查寄信。
  - **本機開發**：不設 `MFA_ENROLLMENT_ENFORCED`（預設自願登記），後台照常使用。要實際走登記或變更 Email，就在本機設定寄信（Resend 測試金鑰），或在可拋棄的本機資料庫用合成帳號、直接以 Prisma 寫入一筆 factor（只限本機，不可對 staging 或正式環境這樣做）。
  - **CI**：單元與資料庫測試以 `src/test/resend-mailbox.ts` 把 Resend API 換成記憶體信箱，從收到的信讀出驗證碼；Playwright 的伺服器不設寄信，改用 `tests/e2e/helpers/mfa-enrollment-email.ts`：它代替信箱，為該帳號最新的登入 session 寫入一筆**尚未驗證**的碼（與寄碼步驟相同的 HMAC，測試程序與伺服器共用合成 `CSRF_SECRET`）並回傳明碼，測試再把碼輸入真正的表單，所以驗證、QR code 步驟與完成設定時的消耗都照常由應用程式檢查。
  - **staging**：受既有寄信保護，信只寄得到允許的收件人。要測試沒有 factor 的帳號登記或變更 Email，請用寄得到的測試信箱；在 staging 開啟 `MFA_ENROLLMENT_ENFORCED` 前，先確認測試商家的 owner／accountant 收得到信，或先替他們登記好 factor，否則他們會被擋在設定頁。
- 稽核只記 row id 與 provider message id，從不記碼：登記用途是 `mfa_enrollment_email_code_sent`、`mfa_enrollment_email_code_failed`、`mfa_enrollment_email_code_suppressed`（超過寄送上限）、`mfa_enrollment_email_verified`、`mfa_enrollment_email_code_exhausted`；變更 Email 用途是同樣後綴的 `email_change_email_*`。資料表與不變式見 `docs/codex-goal/PRISMA_INVARIANTS.md`；測試 `src/lib/mfa-enrollment-email.db.test.ts`。

### 商家凍結（F-036／B02-14）

平台管理員在 `/admin/vendor-features` 凍結或解除凍結整個商家（需要 15 分鐘內 MFA step-up；填寫內部原因；寫 AuditLog `vendor_suspended`／`vendor_suspension_lifted`）。權威資料是 `Vendor.suspendedAt`，判斷只走 `src/lib/vendor-suspension-state.ts`，各頁不自行判斷。

唯一的另一個寫入者是 staging 限定的首次成功 runner 清理（R-10，`src/lib/staging-first-success-cleanup.ts`）：只在 `isWp4BoundNonProductionRuntime()` 下、由 `JOB_SECRET` 保護的 ops route 執行，只凍結 runner 自己的合成商家（`suspendedReason` 固定為 `staging_first_success_cleanup`，actor `job:staging-first-success-cleanup`），凍結效果與上表完全相同；停用滿 7 天後才可手動刪除（第一次刪除前須 owner 同意，見 OWNER-ACTIONS）。Production 不可能執行。用法見 `docs/launch/staging-first-success-runner.md`。

| 入口 | 凍結中的行為 |
| --- | --- |
| 後台登入 | 可以登入（session 記錄該 vendor），落地 `/vendor-suspended`「商家已暫停」頁；同時是其他未凍結商家成員的人可在該頁「切換商家」（只在目前 session 的商家已凍結時可用；只能切到自己 active、非 partner、未凍結的成員身分；session 變更與 `session_vendor_switched` audit 同一交易，audit 只記「切換自凍結商家」不記原商家）；平台管理員仍回平台後台 |
| 平台凍結操作 | `/admin/vendor-features`：需填原因、勾選確認、15 分鐘內 MFA step-up；原因只在平台後台顯示 |
| 後台頁面與 layout、Server Action | `getCurrentAuth` 不給 vendor／member，`requireVendorContext`／`requireVendorOwner` 一律導向 `/vendor-suspended`，不做任何寫入 |
| 後台 API | `requireMerchantApiActor` 回 403 `VENDOR_SUSPENDED`；其他以 `auth.vendor` 判斷的 route 回 401／403 |
| 夥伴 portal | 該 vendor 的授權清單與對帳單不出現（404），提領／收款資料操作 404 |
| 直播觀看、入場、回放來源、常青場次 | `publicLiveAvailabilityWhere` 排除，404 |
| 報名表頁與送出 | 頁面 404；`/api/form-submissions` 回「Form not found」404；指定場次清單（`loadPublicLiveSessions`）不列出 |
| Email 驗證連結（`/api/form-submissions/verify`） | 與無效連結相同的「invalid」結果，不寫入 |
| 更換場次連結（`/api/live-session-switch`） | 與無效連結相同，不兌換、不給 cookie；解除後原連結在期限內仍可用 |
| 一頁式網站（`/lp`）、團隊夥伴頁（`/p`） | proxy 狀態、頁面與 runtime gate 都排除，404 |
| 結帳頁、`/api/payments/checkout` | 結帳頁 404；API 在讀取冪等重放前就回 404「Product not available」；直播間不列商品 |
| 結帳恢復（`/api/payments/checkout/recovery`）、加購／降購（`/api/checkout/upsell`） | 404（與未知結帳／無可用方案相同），不寫入、不簽發 token |
| 學員 portal | 凍結時同一交易刪除該 vendor 全部 `StudentPortalAccessToken`（F-030 的 grant 檢查上線後所有學員 session 即失效）；另外每次請求都擋：`requireStudentPortalSession` 的 vendor 查詢排除凍結商家、`loadFeatureGateVendor` 把凍結商家視為所有模組關閉（課程、通知、社群、預約等 route 404）；登入頁 404、不寄登入連結、連結無法兌換 |
| PayUni 付款回呼（含通知遺失時的補單查詢，A-2 05） | 照常驗章、入帳（交易、訂單、佣金、月結資料），但數位／課程權限留在 pending、不建立學員付款通知；`payment.paid` 事件標 `fulfillmentHeld`。解除凍結時同一交易開通已付款訂單的 pending 權限 |
| Email 與 LINE 排程、付款收據 | 不寄、不推播、不 claim，列維持 queued；解除後照常寄送（仍套用寄送前檢查）。學員通知 job 跳過該 vendor |
| 電子發票、月結、webhook 重試、追蹤事件 | 不變（金流與法定義務照常） |

已接受的取捨：凍結期間排隊的行銷信在解除後才會寄出，依賴既有寄送前檢查（例如直播已結束的提醒會被 supersede）；解除凍結不補寫凍結期間略過的學員付款通知。解除時先以短交易解除凍結，再分批（每批 500 筆、各自交易）開通，每張被開通的訂單寫一筆 `fulfillment.released_after_suspension` 事件；中途失敗時其餘權限維持 pending，平台後台會顯示「開通暫停期間的付款」可重跑。

買家客服頁（`/support`，依結帳時的 buyer grant cookie）在凍結期間**保留已付款買家的交付連結**（2026-11-10 owner 決定，原 m5）：買家已付款，要保障其取得內容，所以 `/support` 刻意不加凍結檢查，已付款買家仍能查看訂單、開啟凍結前已開通的交付內容、建立客服案件。這不會讓凍結商家新增銷售或發布：結帳、一頁式網站、報名與直播入口仍依上表關閉；凍結期間才入帳的**數位／課程**付款，entitlement 仍維持 pending，`/support` 顯示「付款確認並開通後」而不給連結，解除凍結後才開通；**服務類**商品沒有 entitlement，凍結期間才付款的買家在 `/support` 仍可看到下單時保存的服務交付說明，這是刻意保留（保障已付款買家，商家恢復後依說明履約）；全額退款照常撤銷該筆訂單的交付內容。回歸測試見 `src/lib/owner-learner-access-policy.db.test.ts`。

### 平台稽核紀錄查詢（WO-D5，2026-12）

`/admin/audit-logs` 只給平台管理員（`requireFinanceAdmin`），並要求 15 分鐘內通過 MFA（`requireRecentMfa`）。讀取模型在 `src/lib/audit-log-search.ts`，顯示端遮蔽在 `src/lib/audit-redaction.ts`，動作白話對照在 `src/lib/audit-action-labels.ts`（未列入的動作顯示原字串）。

- **一定有界**：必須選一個商家或「平台層級紀錄」（`vendorId IS NULL`；`AuditLog.vendor` 是 `onDelete: SetNull`，已刪除商家的紀錄也會出現在這裡），加上台灣時間的日期範圍（預設最近 7 天，最長 90 天）；缺任何一個都不查詢。查詢走 `[vendorId, createdAt, id]` 索引（A8-05，`20261209101100_audit_log_vendor_created_at_id_idx`；索引順序就是分頁順序，不必再排序），以 `(createdAt, id)` 游標分頁，每頁 50 筆；游標條件另加 `createdAt <= 游標時間`，讓索引從游標位置開始讀。「平台層級紀錄」（`vendorId IS NULL`）PostgreSQL 不會把 `IS NULL` 當成等值條件，所以這個範圍仍是讀出日期範圍內的列再取前 51 筆排序（合成資料 7 天 1.2 萬列約 16 ms）；量大時再考慮 `("createdAt","id") WHERE "vendorId" IS NULL` 部分索引。
- **列表不含敏感值**：只回遮罩後的 IP（IPv4 留前三段、IPv6 留前三組），`actorLabel`／`targetId` 不是單純識別碼時當自由文字遮蔽（Email、手機、市話、身分證字號、長數字、像密碼的長字串），`targetType = Auth`（登入表單輸入的內容）一律顯示「[已遮蔽]」；不讀 `before`／`after`／`userAgent`。
- **展開詳情**：以同一個商家範圍與日期範圍綁定 id 查詢（他商家或範圍外的 id 回「找不到」）；顯示完整 IP 與 `before`／`after`，但 `before`／`after` 只顯示白名單鍵（id、狀態、時間、金額分、次數、布林等），其他鍵與敏感鍵（email、phone、token、secret、address、LINE user id、ip 開頭等，黑名單優先）一律顯示「[已遮蔽]」，白名單字串再做同樣的自由文字遮蔽；本身是 Email、電話或非一般欄位名的鍵名改成「[鍵名已遮蔽 #n]」，每個物件最多顯示 100 個欄位。
- **查詢本身也留稽核**：每次查詢寫 `platform_audit_log_searched`（條件與筆數；查單一商家時 `targetType = Vendor`、`targetId` = 商家 id，可用索引反查誰看過某商家；操作者篩選只有單純識別碼會原樣保存，其他值只存第一個字與長度），每次展開寫 `platform_audit_log_detail_viewed`，都在顯示資料前寫入；寫入失敗就不顯示。

### 學員 portal session 撤銷（F-030）

學員 session 只在當初兌換的 magic-link 列存在時有效，刪除該 vendor＋customer 的列即撤銷。以下流程會撤銷，且每處都綁目前 vendor：

- 商家封鎖 Email（`upsertBlacklistAction`，類型 `email`）：與封鎖同一交易呼叫 `revokeStudentPortalSessions`，撤銷該 Email 在本商家的學員 session；交易 commit 後再冪等呼叫一次，刪掉封鎖交易尚未 commit 時通過檢查的請求所建立、交易內撤銷看不到的連結，避免它換出 7 天的 session；其他商家不受影響。被封鎖的 Email **不能再申請學員登入連結**（2026-11-10 owner 決定）：`requestMagicLinkAction` 對每個請求都與資格查詢並行查本商家的有效 Email 黑名單，封鎖中的 Email 不建立 token、不排信，回應與「沒有可存取內容」的 Email 完全相同（同樣的查詢、同樣的通用訊息），不洩漏是否被封鎖或是否存在；寄送前 `dispatchEmailDelivery` 再查一次，封鎖前一刻排入的登入信改為 `suppressed`（`recipient_blacklisted`，寄送紀錄頁顯示「收件者在本商家黑名單中」）。解除封鎖後即可重新申請；其他商家的黑名單不適用。比對使用正規化（小寫、去空白）後的 Email；#136 引入正規化之前寫入的黑名單列沒有正規化回填，含大寫或前後空白的舊列不會被比中，需要時由商家重新封鎖該 Email。
- 全額退款：**刻意不撤銷** session。退款撤銷的課程／數位權限由每次請求的權益檢查擋下（課程頁、證書、社群回 404），而退款後的學員仍須保持登入，才能取消該商品的通知同意（既有 e2e `tests/e2e/learner-notifications.spec.ts`、`native-course-learning.spec.ts` 鎖住此行為）。本 PR 一度在退款時撤銷，造成 Release browser gates 5 個 spec 失敗，已移除。2026-11-10 owner 確認此政策：全額退款只撤銷**該筆訂單**所交付的內容（`convergeFullRefundFulfillment` 在退款交易內撤銷該訂單所有品項的 entitlement 與交付快照、取消未完成的服務與出貨），學員中心、課程、證書、社群與 `/support` 的交付連結都依此擋下；不登出學員，同一學員其他已付款訂單不受影響；部分退款不撤銷任何權限，累計退款達訂單全額時才撤銷；重複的退款回呼不會再改動權限。回歸測試見 `src/lib/owner-learner-access-policy.db.test.ts`。
- 商家被凍結：`revokeAllStudentPortalSessionsForVendor` 在凍結交易內批次撤銷該 vendor 全部學員 session（見上）。
- 客戶匿名化（`scripts/anonymize-customer.ts`，個資刪除請求）：原本就在同一交易刪除該 vendor＋customer 的列。
- 客戶 Email 變更：目前沒有任何「變更客戶 Email」的流程（商家或學員都無法改買家 Email），所以沒有接線；日後新增時必須在同一交易對舊 Email 呼叫 `revokeStudentPortalSessions`。

UI 隱藏不能充當權限。每個新增敏感 read／mutation／export／relation 用第二租戶回歸；拒絕不得洩漏存在性。Schema 變更評估 tenant key、FK、unique、index、既有 RLS 與 forward migration；RLS 是額外防線，不取代 server guard 或 audit。安全、finance、role、ownership 變更須有適當 audit。

Session 與機器憑證（F-016、F-030、F-036）：

- 後台 session cookie 是 `__Host-celebrate_session`（`Secure`、`Path=/`、無 `Domain`，`secure` 不再看 `NODE_ENV`），寫入與刪除一律經 `src/lib/session-cookie.ts`。本機 http 開發只靠瀏覽器對 `localhost`／`127.0.0.1` 的安全來源例外（Chromium、Firefox 可用；Safari 不行）。舊名 `celebrate_session` 只在 2026-12-15（`LEGACY_AUTH_COOKIE_SUNSET`）前作為讀取備援，且只接受 `UserSession.createdAt` 早於 2026-11-04（`LEGACY_AUTH_COOKIE_ISSUED_BEFORE`，本 PR 部署日）的 session；上線後新建的 session 只認 `__Host-` 名稱。登入時會清掉舊名。過渡期間子網域仍可能以舊名塞入部署前的 token，**sunset 之後才完全防止子網域塞 cookie**；sunset 後移除讀取備援。Playwright 手動放 cookie 時用 `domain`＋`path: "/"`＋`secure: true`，不要用 `url`。
- 平台管理員（`platformRole=platform_admin`）的 session 自建立起 24 小時失效（讀取時以 `UserSession.createdAt` 判斷，涵蓋舊 session）；商家後台 session 維持 14 天。敏感操作另有 `requireRecentMfa` step-up。
- 學員 portal session 最長 7 天，且只在當初兌換的 magic-link 列（`StudentPortalAccessToken`，同 vendor、同 customerKeyHash、已 consumed）仍存在時有效；登出、同一瀏覽器重新登入（先撤銷被覆蓋 cookie 的那一列）、`revokeStudentPortalSessions` 或客戶匿名化刪除該列即撤銷。`revokeStudentPortalSessions` 已接到商家封鎖 Email 與商家凍結（批次版 `revokeAllStudentPortalSessionsForVendor`）；全額退款刻意不撤銷，見「商家凍結」後的「學員 portal session 撤銷」；目前沒有變更客戶 Email 的流程。後台「撤銷學員登入」操作仍列為後續工作（F-030 M2）。任何清理該表的排程都必須保留已 consumed 的列至少 7 天。登入連結與 session cookie 的 `issuedAt` 容許比讀取端時鐘快至多 60 秒，規則見下方「伺服器時鐘偏差」；到期時間不放寬，連結仍只能兌換一次。
- Provider smoke 端點（test-email／analytics／monitoring、Cloudflare upload／live input）只認 `OPS_SMOKE_SECRET`，vendor 一律是部署設定的 `SMOKE_VENDOR_ID`；排程 `/api/jobs/*` 與 preflight 仍用 `JOB_SECRET`。

### 伺服器時鐘偏差（2026-11）

Web instance、排程 job 與資料庫各用自己的時鐘；一台寫入、另一台幾乎立刻讀取的時間戳，不能對「比我現在晚」零容忍。規則：

- 只放寬「簽發／記錄時間落在讀取端未來」這一側，上限 60 秒，唯一來源是 `src/lib/server-clock-skew.ts` 的 `SERVER_CLOCK_SKEW_SECONDS`／`SERVER_CLOCK_SKEW_MS`；`STUDENT_PORTAL_CLOCK_SKEW_SECONDS`、CSRF、recent MFA、evergreen viewer session 都引用它（`server-clock-skew.test.ts` 鎖住相等）。超過 60 秒不算時鐘差，照舊拒絕。Cloudflare Stream 簽名 token 的 `nbf` 往前 30 秒（`STREAM_TOKEN_CLOCK_SKEW_SECONDS`）是給 provider 驗證用的另一個值，不併入。
- 到期時間與 TTL 一律不延長：`expiresAt <= now` 照舊失效；以 `e > now + TTL` 判斷「未來簽發」的 token 改為 `e > now + TTL + 60`。舊金鑰的 rotation 判斷（`expiryFitsPreRotationIssue`、`issuedBeforeRotation`）不加容許值。
- 只用在伺服器寫入、且位於 HMAC／AEAD 保護值或伺服器資料列內的時間戳；client 無法選擇這些值，容許值不會讓偽造或過期的 token、cookie 通過。
- 業務先後順序（例如「同意早於確認」）不加容許值，改在寫入端依因果順序記錄：確認諮詢提醒的交易讀到所有符合條件管道的同意（各管道一列），若因時鐘差落在未來 60 秒內，確認時間記為 `max(現在, 最晚的 consentedAt)`，來源事件的 `occurredAt` 用同一個值。fan-out（`consentedAt <= occurredAt`）與派送（`consentedAt <= confirmedAt`）的嚴格比較因此在每個管道都成立，不會靜默漏發；超過時鐘偏差窗口的同意（包括確認後才重新同意）仍照舊壓掉。

| 位置 | 比較的時間戳 | 零容忍時的後果 |
| --- | --- | --- |
| `student-portal-auth.ts`、`email-delivery.ts`（學員 portal，#633） | 登入連結與 session cookie 的 `issuedAt` vs 讀取端時鐘 | 開了有效連結仍被送回登入頁、登入信不寄 |
| `learner-notification-dispatch.ts` 諮詢提醒派送 | payload `confirmedAt` vs 派送 job 時鐘；`startTime <= clock_timestamp() + 1 hour (+60 秒)` 是 DB 時鐘 vs 以 app 時鐘到期的來源 | 提醒永久 `suppressed`（`CONSULTATION_BOOKING_UNAVAILABLE`），不重試；放寬後提醒最多提早 60 秒寄出 |
| `learner-consultation-reminders.ts` 確認提醒 | `LearnerNotificationPreference.consentedAt` vs 確認端時鐘 | 409 `verification_required`，學員重試可恢復 |
| `team-funnel-attribution.ts` 歸因 cookie | 簽章內 `issuedAt` vs 結帳／表單端時鐘 | 歸因靜默丟失（影響佣金）；30 天 TTL 與 `AffiliateClick.createdAt` 視窗不變 |
| `form-submission-chat-session.ts` 報名後聊天 session | 簽章內到期秒數（簽發時間＋30 天） | 報名者的聊天 session 失效 |
| `registration-submission-receipt.ts` 報名成功回條 | 加密回條內 `expiresAt`（簽發時間＋60 秒） | 報名後感謝頁不顯示成功 |
| `live-viewer-pass.ts` 直播觀看 pass | 簽章內 `e`（最多簽發時間＋120 秒） | 觀看 pass 失效 |
| `live-session-result.ts`、`live-session-switch-token.ts`、`form-submission-line-binding-session.ts` | 簽章內 `e`（簽發時間＋TTL） | 感謝頁場次、更換場次連結、LINE 綁定失效 |

新增時間戳檢查時沿用這個常數，不要把容許值加到到期判斷上。

### 客戶端 IP 信任規則（A4-03，2026-11-24）

正式與 staging 網域的 DNS 在 Spaceship，直接指向 Vercel，不經 Cloudflare（O-7＝否），所以 Cloudflare WAF／rate rule 都不存在，限流只能在應用層做（D-20）。任何用戶端都能自己送 `cf-connecting-ip`、`true-client-ip`、`x-client-ip`、`forwarded` 等標頭，它們一律不採信。

- **唯一入口**：`src/lib/request-client-ip.ts` 的 `getTrustedClientIp(request 或 headers)`。限流（`checkRateLimit`）、稽核紀錄（`requestAuditMeta`）、session 的 `ipAddress`、密碼重設信、Turnstile `remoteip`、CSP 回報上限都走它。Server Action 為限流重建 Request 時，用 `copyTrustedClientIpHeaders(await headers())` 只複製它會讀的兩個標頭。
- **Vercel 部署（`VERCEL_ENV` 為 `production` 或 `preview`）**：讀 `x-real-ip`，沒有時讀 `x-forwarded-for` 第一個位址。依據：Vercel 官方 Request headers 文件寫明 `x-forwarded-for` 由 Vercel 覆寫、不轉送外部送來的值以防偽造，`x-real-ip` 與它相同；`@vercel/functions` 的 `ipAddress()` 也是讀這個標頭。Vercel Function 只能經 Vercel edge 進入，沒有可繞過的直連入口。格式不合（逗號、換行、非 IP、超過 16 跳）時視為沒有 IP，不退回其他標頭。
- **本機開發與測試（`NODE_ENV` 不是 `production`）**：讀同樣兩個標頭（本機 Next server 在沒有時以 socket 位址補上 `x-forwarded-for`），都沒有時用 runtime 位址。Next 的 server 用 `??=`，**保留**用戶端送來的 `x-forwarded-for`，所以這個模式只能用在不對外的環境。
- **本機 Playwright（`next start`，`NODE_ENV=production`）**：只有 `isExplicitLocalE2eRuntime` 成立時（`E2E_TEST_MODE=true`，`NEXT_PUBLIC_APP_URL` 是 loopback 且等於 `E2E_BASE_URL`）才比照本機模式，讓 smoke 測試以 `X-Forwarded-For` 隔離限流桶。e2e 不設 `VERCEL_ENV`。
- **其他 production runtime（CI build smoke、自架）**：不支援，一律回 null；限流把這類請求算進同一個 `unknown` 桶（偏嚴，不會被偽造標頭分桶），並每個執行個體每分鐘最多記一筆 `client_ip_unresolved` 錯誤 log（只含信任模式名稱）。
- **不可以在非 Vercel 的主機設定 `VERCEL_ENV`**（也不要把 `vercel env pull` 的檔案拿去對外的主機用）：它是「edge 已覆寫 `x-real-ip`／`x-forwarded-for`」的唯一訊號，設錯會讓用戶端自己送的 `x-forwarded-for` 被採信。
- **IPv6**：限流鍵把 IPv6 位址截到 /64（同一個用戶通常握有整個 /64，逐位址分桶等於可以輪換）；IPv4-mapped 位址（`::ffff:0:0/96`）改用內嵌的 IPv4 分桶。稽核紀錄、session 與 Turnstile 仍用完整位址。CSP 回報上限相同。
- **preflight 與健康檢查**：`CLIENT_IP_TRUST` 檢查在 Vercel 上（`VERCEL=1` 或有 `VERCEL_ENV`）而信任模式是 `none` 時 FAIL；CI 等非 Vercel 的 production 只給 WARN，避免 CI 的 `NODE_ENV=production` preflight 與 build 失敗。`RATE_LIMIT_PROVIDER=cloudflare_waf` 時：Vercel Production（`VERCEL_ENV=production`）FAIL；Vercel Preview（staging）只給 WARN，訊息相同，避免未確認的 staging 設定擋住所有 staging 部署。`/api/health` 與 `/api/admin/preflight` 回報 `clientIpTrust`（只有模式名稱）；provider 名稱在 `/api/admin/preflight` 的 `rateLimit.provider`。
- **部署後 smoke**：`scripts/external-smoke.ts`（只打 staging／preview）與 `scripts/qa/go-nogo-public-probe.mjs` 斷言 `/api/health` 的 `clientIpTrust === "vercel-edge"`；staging 另斷言 `deployment.commitSha` 存在（證明 Vercel 系統變數有進到 runtime）。Production 的健康檢查刻意不回部署身分（`commitSha` 一律 null），所以 Production（`GO_NOGO_TARGET=production`）只檢查信任模式。**建議（未實作）**：另設自訂變數 `DEPLOYMENT_PLATFORM=vercel`，在它存在而 `VERCEL_ENV` 缺少時讓 preflight 與執行時都 fail，補上 Vercel 系統變數沒進 runtime 時偵測不到的盲點。
- **直播觀眾（MAJOR-A）**：每個請求要同時通過兩道限流。(1) 寬鬆的每 IP 上限：`live-updates-read-ip` 每分鐘 5400（180×30）、`live-chat-read-ip` 1800（60×30）、`live-chat-write-ip` 600，讓同一個 NAT 或電信 CGNAT 後面的一整班觀眾不會互相卡住，同時限制單一來源靠開很多 admission 或報名把額度放大的倍數。(2) 身分桶：讀取（`live-updates-read` 180、`live-chat-read` 60）用以 query 的 vendorId／liveId 驗章、未過期、綁定本次 admission cookie 的 viewer pass（`liveViewerPassRateLimitIdentity`）；發言（`live-chat-write` 60）用驗章通過的聊天 session（`chatSpeakerRateLimitIdentity`，以報名 `submissionId` 的雜湊分桶）。兩者都不查資料庫，驗不過才退回 IP。注意：每次新的 admission 會拿到新的 pass、也就是新的桶，所以身分桶本身不是單一來源的上限，上限靠第 (1) 道。聊天發言仍要求有可信 IP（黑名單與紀錄用）。
- **直播抽獎匿名參加（A7-06）**：沒有已驗證報名的觀眾，依「該輪抽獎＋可信來源 IP＋User-Agent」每輪最多 3 筆、依「該輪＋IP」每輪最多 20 筆，計數存在 PostgreSQL 限額表（`live_draw_entry_source`、`live_draw_entry_ip`），key 是 HMAC（derived key 用途 `live-draw-entry-source`，tier 2，沒有 legacy key，已登記在 `docs/staging-production-env-vars.md` §7 的輪替表）；參加失敗會退回計數（`refundAccountRateLimit` 只接受這兩個 scope）。已驗證報名者以報名 ID 每輪一筆。
- **觀眾入場 cookie 只讀本場（A10-03）**：入場憑證與通行證只讀 `celebratedeal_live_viewer_<liveId 雜湊 24 碼>`、`celebratedeal_live_pass_<…>`；A7-06 之前全站共用的 `celebratedeal_live_viewer`／`celebratedeal_live_pass` 不再讀取也不再清除（Max-Age 90 秒／2 分鐘，自然過期）。只帶舊 cookie 的瀏覽器在下一次入場續期（每 30 秒）時被當成新觀眾重新入場：拿到本場的新 cookie，不需要重新驗證 Email（報名 cookie 不受影響）。在那次續期之前：聊天輪詢（`live-updates`）遇到 401 會自動重新入場；互動面板（`live-advanced-interactions`）遇到 401 只顯示「連線已中斷，請重新進入直播」，要觀眾自己重新整理；最晚 30 秒的定時續期也會補上本場 cookie。代價是舊的那一列 session 最多再佔一個同時觀看名額 90 秒（該場接近人數上限時，這段時間的續期可能被拒，要等下一次續期），以及互動身分（`participantHash`）換新一次（已參加某輪抽獎的匿名觀眾可在同一輪再參加一次，仍受每來源 3 筆限制）。測試站自 #799（12-08）起已沒有有效的舊 cookie；**正式站仍是 2026-07 版，會直接跳過 #799 的回退期**，所以正式站第一次部署這一版時要避開進行中的直播（見 `docs/launch/production-cutover-runbook.md` S7）。
- **抽獎「排除本場直播先前已中獎者」（A10-03）**：得獎者以兩個鍵排除，符合任一個就排除：入場憑證的 SHA-256（`participantHash`，資料庫不存憑證本身），以及得主用過的已驗證報名 ID（`formSubmissionId`）：得獎那筆參加的報名，加上本場任何一筆以得主入場憑證送出、帶著報名的參加（匿名得獎後下一輪用同一個憑證帶報名參加，這個報名也一併排除）。報名 ID 只來自簽章的報名 cookie：參加前以它查詢確認屬於這個商家、這場直播、`VERIFIED`，寫入時再由複合外鍵 `(liveId, formSubmissionId)` 保證是同一場；不接受 request body。已報名的得獎者清掉 cookie、換新的入場憑證再參加下一輪，仍會因為同一個報名被排除。兩邊都沒有報名（`null`）時不算相符。查詢都綁 `vendorId`＋`liveId`（`previousLuckyDrawWinners`，`src/lib/live-interaction.ts`）。**剩餘限制**：沒有報名的觀眾只能以這次連線（入場憑證）辨識。入場 cookie 只活 90 秒，所以未報名的得獎者離開超過約 90 秒再回來、換瀏覽器或換裝置，或已報名的得獎者不帶報名 cookie 改以匿名參加，下一輪都可能再中獎。Studio 的勾選項已照實說明；高價值獎品請用「限購買者」或要求報名驗證。
- **同一場直播兩輪同時開獎（A11-02，A10-03 review NIT-4）**：開獎（`drawLiveInteractionWinnerAction`）的讀取資格、讀先前得主、寫得主與核銷碼都在同一個 SERIALIZABLE 交易；兩輪同時開獎時 PostgreSQL 會中止其中一個（P2034）。被中止的交易什麼都沒寫入，action 以 `runSerializable`（`src/lib/serializable-retry.ts`，共 3 次、短退避、`isTransientTransactionConflict`）重跑整個交易：重跑會重新讀「這輪還沒開獎」與先前得主，所以不會重複開獎、也不會抽到另一輪剛抽出的人（仍由 SSI 保證）。**A15-02**：同一個 vendor 的同一場直播，開獎讀到該輪的 `liveId` 後先取交易層級 advisory lock（`pg_advisory_xact_lock(hashtextextended('live-lucky-draw:<vendorId>:<liveId>', 0))`），同場的開獎輪流進行。等鎖的那次嘗試快照已固定（SERIALIZABLE 在第一個查詢就取快照），通常仍會被 SSI 中止，但它的重跑一定在對方 commit 之後才開始，所以看得到對方的得主；不再發生「重跑比對方 commit 還早、又被中止，3 次用完」（2026-12-14 CI 偶發失敗的根因）。等鎖的嘗試沒被中止的例外（例如兩輪都沒勾「排除先前得主」），結果仍可排成序列順序，一樣正確。只算同場的開獎時，每次重跑都對應另一輪的 commit，所以 3 次嘗試涵蓋同一場 3 輪同時開獎；4 輪以上同時按，最後一輪可能回「請稍等幾秒再按一次」。**A16-05 實測上限**：只計同場，而且每一輪都在 3 秒內抽完放鎖時，某一輪失敗代表它 3 次嘗試各被一個不同的同場 commit 中止，所以同時按 N 輪時，要嘛全部成功，要嘛至少 3 輪成功。持鎖超過 3 秒（例如「限購買者」資格查詢很慢，等待者等鎖逾時）、交易逾時，或其他 SERIALIZABLE 交易的偽衝突，都可能讓成功的輪數更少（A16-05 review MINOR-2）。不論哪種情況，沒抽出的輪次一律回「請稍等幾秒再按一次」；不會變成錯誤頁，失敗的輪次不留下得主、核銷碼或稽核，不會重複中獎，得主一定是該輪自己的參加者，總得主數不超過參加人數。本機 PostgreSQL 16 各 30 次的自然時序：同時 3 輪 0 次失敗（拿掉鎖的舊程式同樣情境 90 輪中 13 輪回請稍等，即 A15-02 修掉的競態）；同時 4 輪 30 次中 26 次有 1 輪回請稍等；同時 6 輪平均約 3.7 輪成功（180 輪中 70 輪回請稍等）。商家再按一次就會抽出（`interaction-actions-draw.db.test.ts` 以「每個持鎖者都等其他未完成的開獎排上隊」強制最壞情況：4 輪固定 3 成功 1 忙碌、6 輪固定 3 成功 3 忙碌，再逐一重按時只會多抽到還沒中過獎的人）。**這不是絕對保證**：同時進行的核銷，或其他直播／其他 vendor 的 SERIALIZABLE 交易，可能因 predicate lock 落在同一頁而造成 SSI 偽衝突，這些不受鎖排序，仍可能用掉重試次數，最後回忙碌訊息（改版前就有的限制）。排隊時間算在等待者自己的交易內。Prisma 的交易時限（明寫為 5 秒）不會中斷正在等鎖的查詢：A16-05 以前等待者會一直等到持鎖者放鎖（實測持鎖 8 秒就等 8.4 秒）才得到 P2028，期間占著一條連線。A16-05 起取鎖前先以 `set_config('lock_timeout', '3s', true)` 設定本交易的等鎖上限（也涵蓋後面寫入時的列鎖），等超過 3 秒由 PostgreSQL 結束（55P03），交易回滾、什麼都沒寫（寫到一半也整筆撤回），回「請稍等幾秒再按一次」並記營運錯誤（`status: lock_timeout`），不自動重跑。被取消的查詢（57014）同樣回請稍等，但另記 warning `status: lock_wait_cancelled`：PostgreSQL 有時把等鎖逾時回報成 57014，但 `statement_timeout` 或人工取消也是 57014，分開記才不會把「查詢一直很慢」誤看成鎖競爭（A16-05 review MINOR-1，比照 `reportCancelledRuleLockWait`）。持鎖者跑得慢（例如「限購買者」的資格查詢很大）而讓等待者其餘步驟超過交易時限（P2028），或連線池滿（P2024），同樣回請稍等並記 `status: db_busy`，不會變成錯誤頁（A15-02 review MINOR-1）。3 次都失敗才回中性的「目前有其他操作正在處理這場直播的抽獎，請稍等幾秒再按一次「隨機抽出得獎者」。」（衝突也可能來自同時進行的核銷，所以不說是哪一個動作；A11-02 review NIT-1）並記一筆營運錯誤（`live_lucky_draw`／`draw`／`conflict`），不寫稽核。同一輪被兩個視窗同時按，重跑時看到已開獎，回「抽獎場次不存在或已經抽過獎。」。
- **呼叫端已知身分時**：`checkRateLimit(request, key, limit, windowMs, { clientIp })` 直接指定桶身分（直播聊天、購買廣播、live-updates 傳入已解析的 IP；講師私訊傳 `null` 搭配 per-user key；upsell 傳固定的 `authenticated-buyer` 搭配 grant 雜湊 key）。不可把原始標頭值傳進 `clientIp`。
- **直播聊天**：`liveChatIpTrustConfig` 在 Vercel 部署上與上面相同（不再需要 `x-celebratedeal-live-chat-ingress` proof，因為沒有任何前置 proxy 能注入它）；非 Vercel 的 production（本機 E2E）仍沿用 ingress proof 合約，本機開發仍只用 runtime 位址。
- `RATE_LIMIT_PROVIDER` 只選計數儲存，不決定信任哪個標頭。`cloudflare_waf` 時 `checkRateLimit` 不計數；網域不經 Cloudflare，所以 Production 的 preflight 直接 FAIL，staging 給 WARN；兩者都應使用 `RATE_LIMIT_PROVIDER=upstash_redis`。**staging 的 `/api/admin/preflight` 若出現這個 `RATE_LIMIT_PROVIDER` WARN，請 owner 把 staging 改為 `upstash_redis`（並設定 `UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`）。** **Production 部署的前置條件（MINOR-B）**：Production 是 `cloudflare_waf` 時 build 的 preflight 會失敗，owner 必須先在 Production 改成 `upstash_redis` 並設好 Upstash 兩個變數，才能部署。
- **Upstash 故障（A8-02，R-14／SEC-04）**：`checkRateLimit` 呼叫 Upstash 最多等 800 毫秒；失敗、逾時、回應不對或拒絕執行（含額度用完）時，那個請求改用同一個 key 與上限在這個執行個體的記憶體計數（超過一樣 429）。逾時一次或連續 3 次失敗才冷卻 15 秒；冷卻結束只讓一個請求去試 Upstash。記憶體依 scope 分開，每個 scope 最多 5,000 個桶，滿了新 key 回 429，不丟掉還在計時的桶。每個 scope 都必須列在 `FAIL_CLOSED_RATE_LIMIT_SCOPES`（重設密碼 request／confirm／smoke、`payout-account-step-up`、`mfa-recovery-regeneration`，故障時 503）或 `FALLBACK_RATE_LIMIT_SCOPES`，沒歸類的測試失敗、執行時當成 503。Upstash 變數未設定仍對所有 scope 回 503（Production preflight 本來就 FAIL）。告警走 `captureOperationalError`（fingerprint `rate-limit-provider-unavailable`，只有 scope 與結果，不含 IP／Email／帳號），每個 status 每個執行個體每 5 分鐘最多一則。登入 Email 超過 320 字元（與註冊相同）直接失敗，`login-source-email` 的 key 是 Email 的 HMAC。細節與「備援時沒有第二層的 scope」清單見 `docs/production-rate-limit-runbook.md` §7；測試 `src/lib/rate-limit.test.ts`。
- **Upstash key 分環境（2026-12-24）**：測試站與正式站共用一個 Upstash 資料庫，所以每個 key 都帶環境區段：`celebratedeal:<環境>:rl:…`、`celebratedeal:<環境>:lease:…`。環境由 `rateLimitKeyEnvironment()` 從 `VERCEL_ENV` 決定（`production`／`preview`，其他一律 `development`）。新增任何寫入 Upstash 的程式都要經過 `src/lib/rate-limit.ts` 的 `upstashKey`。指令額度仍是共用的，見 `docs/production-rate-limit-runbook.md` §2。
- 測試：`src/lib/trusted-client-ip.test.ts`（偽造 `cf-connecting-ip`／`true-client-ip` 不改變限流鍵）、`src/lib/request-client-ip.test.ts`、`src/app/api/security/csp-report/route.test.ts`。

**CSP 轉強制（R-01）**：要等本項上線、並在 staging 累積一段時間的 `csp_violation` 回報後再評估；A4-03 本身不改 `CSP_ENFORCE`。

### 公開報名的真人驗證（A20-01，2026-12-24）

公開報名表使用與商家註冊相同的 Turnstile 金鑰（`src/lib/turnstile.ts`），action 是 `public_registration`；註冊、重寄驗證信與報名的 token 不能互用。

- **沒通過不等於拒絕**：驗證元件壞掉不能讓商家流失真正的報名者。有效 token 只受原本每來源每分鐘 10 次的上限；沒有 token、token 無效、action 或網域不符、Cloudflare 連不上、金鑰只設一半時，改走嚴格額度：**每個來源、每張表單 10 分鐘 5 筆不同的報名**（`src/lib/registration-human-check.ts`）。5 筆與指定場次既有的「每來源每場 10 分鐘 5 次」相同，約為一般額度的二十分之一。超過才回 429（`Human verification required`），畫面請對方完成驗證後再送出。
- **沒有設定 Turnstile**：完全不檢查，也不碰嚴格額度，行為與之前相同。
- **重送不重複扣額度**：額度以「不同的報名」計（`claimIdempotentSlot`），同一來源重送同一筆（同表單、同場直播、同 Email）直接放行，包含第一次已通過、token 已用掉的情況。判斷只看這個來源自己送過什麼，**不看這個 Email 是否已報名**，所以從其他來源完成的報名查不出來。已知且接受的範圍：額度用完後，共用同一個 IP 的人可以從「放行或 429」看出某個 Email 在 10 分鐘內是否從這個 IP 送過同一張表單、同一場直播。新增例外時不要擴大這個範圍。
- **沒有 JavaScript 的原生表單**走嚴格額度；被擋下時導回原頁並保留欄位，token 不進草稿、也不算報名答案。
- **前端**：`RegistrationTurnstile` 放在送出按鈕之後，訪客開始使用表單（或送出失敗後）才載入，平常不佔版面；每次送出結束後重新取得 token。同頁多張表單共用一次 `api.js` 載入，載入中才出現的表單也會拿到元件；載入失敗時，下一張表單出現或下一次送出結束後會再試（`src/components/turnstile-widget.tsx`，刻意不用 `next/script`，它做不到這兩點）。元件建立失敗不影響頁面，報名改走嚴格額度。只有公開頁提供 site key（`registrationRetryBoundary` 與直播頁資料），編輯器與預覽不會載入。新增報名入口時要一起帶上元件與 `registrationTurnstilePayload`。
- **紀錄**：每次未通過寫一行 `registration_human_check_v1`（商家 id、表單 id、原因、是否放行），沒有 token、IP 或報名者資料。設定問題有自己的原因：`secret_invalid`（Cloudflare 說金鑰錯誤或缺少）、`hostname_not_allowed`（token 是真的，但網域不在允許清單）、`not_configured`（只設一半，或在部署環境用測試金鑰），並送監控告警（每個執行個體、每種原因 5 分鐘最多一次，只帶固定字串）。假 token 只會得到 `rejected`，別張表單的 token 是 `action_mismatch`，兩者都不告警。**告警抓不到的情況**：Cloudflare widget 的 Hostname 沒有包含目前網域時，訪客根本拿不到 token，只會看到 `missing` 大量出現，要去檢查 widget 的 Hostname。
- **限制**：換很多 IP 的攻擊者每個 IP 仍有 5 筆；沒有整張表單的總量上限，因為 Cloudflare 故障時會擋到真正的報名者。

### 沒有指定直播的一頁式網站報名（A21-08，2026-12-25）

一頁式網站沒有選直播時只收名單。即使同一張報名表也綁在某場公開直播上（發布前或發布後綁的都一樣），訪客仍可報名；頁面沒有場次可選，所以不要求場次。

- **伺服器自己確認來源**（`src/app/api/form-submissions/route.ts` 的 `liveSelectionRequirement`），請求內容只用來指出要查哪一頁：多步驟網站（有 `funnelStepId`）沿用 `resolveTrustedFunnelSubmission`（已發布版本、同表單、版本沒有直播、有造訪紀錄）；單頁用 `landingPageId` 重讀已發布版本（`publishedSinglePageCollectsWithoutLive`：同商家、同專案、已發布未封存、版本的表單相同且 `liveId` 為 null；多步驟內容不走這條）。
- **仍回 400「Live session selection required」**：`/form/[slug]`（有場次清單可選；頁面送出時帶 `__registrationEntry=hosted_form`，即使網址有 `lp` 也要選場次。這個標記只會讓規則變嚴；部署前就開著、沒有標記的頁面照舊處理）、別家商家的頁面、草稿、已下架、已封存、版本有指定直播、版本用別張表單、多步驟網站沒帶步驟或步驟驗不過。有場次可選的表單顯示「請先選擇要參加的直播場次。」；沒有場次可選的頁面表單與問卷顯示「這個頁面的設定已變更或報名已截止，請重新整理後再試。」。原生表單重試也一樣。
- **結果等同一般表單報名**：`liveId` 為 null、`source: "form"`。只寄 Email 確認信；沒有直播的報名確認信、提醒、開播通知、觀看連結、課後信與追銷序列（這些都以直播或場次選收件人）。名單匯出算「表單」來源；受眾與顧客資料照表單彙整；`form_registered` 自動化照常觸發（限定某頁面的規則仍需多步驟網站的步驟來源，限定某場直播的觸發條件不適用）。報名不會建立任何學員權限。
- **同一人兩種報名**：同一個 Email 先在頁面留名單、再從 `/form` 選場次報名直播，是兩筆報名、兩封 Email 確認信，`form_registered` 觸發兩次（與同一人報名兩場直播相同）。
- **發布提醒**：頁面有報名表、沒有選直播，而表單正用在公開場次時，編輯器的發布檢查顯示提醒（不擋發布；提醒查詢失敗時記錄錯誤並略過）。
- 測試：`src/app/api/form-submissions/page-without-live.db.test.ts`。

### 觀眾入場續期與暫時性失敗（A12-05，A12-02 審查 M-2）

觀看頁每 30 秒向 `/api/live-admission` 續期一次。以前只要一次續期失敗（網路斷一下、資料庫衝突、限流），播放器就被拆掉、聊天也停住，最長 30 秒；同一個 Wi-Fi 超過約 60 人時續期還會被每 IP 限流擋下。現在的規則：

- **兩種失敗**：伺服器回應帶 `retryable`。`retryable: true`（暫時性）：交易衝突重試用盡（503，`Retry-After: 2`）、限流（429，沿用限流器的 `Retry-After`）、限流服務不可用（503，`Retry-After: 30`）、其他非預期錯誤（500，`Retry-After: 5`；例如資料庫連不上。這類錯誤會用 `captureOperationalError` 寫進監控，只帶 `source: "live_admission"` 等固定標籤與錯誤類別／Prisma code，不帶 cookie、token 或 id，審查 m-3：前端能撐約一分鐘，不寫監控的話資料庫持續出錯從外面看不出來）。`retryable: false`（終止性）：直播不存在或場次已結束（404）、人數已滿、點數不足、本月分鐘數用完、缺付款方式、商家授權撤銷（都是 429，內容一律是「Playback temporarily unavailable」，不說是哪一種，避免公開商家的帳務狀態）、格式錯誤（400）、同源檢查失敗（403）。本月分鐘數用完以前會變成 500，現在歸為終止性。
- **Cookie**：終止性失敗照舊清掉讀取用的 viewer pass；暫時性失敗**不清**。這不會延長權限：pass 本來就跟著 session 在 90 秒內到期，只有成功的入場才會換發新的。
- **前端**（`useLiveAdmission`，`src/lib/live-admission-client.ts`）：成功時伺服器回 `expiresInMs`（90 秒），前端以「送出請求的時間＋90 秒－10 秒安全邊際」當作這次入場的有效期限（用相對時間，不受手機時鐘誤差影響）。暫時性失敗時，期限內保持播放、聊天照常輪詢，並以 2、5、10、20 秒（之後每 20 秒，±20% 隨機錯開；伺服器的 `Retry-After` 較長時照它，但最多 30 秒）重試；過了期限仍沒成功就停止播放，之後照常重試。終止性失敗立即停止播放。單次請求 15 秒沒回應就中止並視為暫時性失敗；即使每次請求都卡住，期限一到也會停止播放。沒有 `retryable` 的回應：429 與 5xx 視為暫時性，其他 4xx 視為終止性。
- **續期與首次入場分開限流**：請求帶著本場、驗章通過、未過期、綁定這次入場 cookie 的 viewer pass，才算續期（`liveViewerPassRenewal`）。續期依序要通過三個限流（每分鐘）：`live-admission-renewal`（每個觀眾 session 12 次，正常 2 次加上重試與重新整理）、`live-admission-renewal-live:<直播 id>`（同一個 IP 看同一場 480 次，約 200 人在同一個 NAT 後面看同一場）、`live-admission-renewal-ip`（同一個 IP 所有直播合計 600 次）。先檢查自己的 session，所以單一 session 超出額度的請求不會吃掉同一個 IP 其他觀眾的額度（審查 m-2）；每次續期仍是一個資料庫交易，所以每 IP 上限從原本設計的 2,400 降到 600（審查 m-4）。**480 與 600 是起始值，staging 壓測後可以調整**（`src/app/api/live-admission/route.ts` 的 `RENEWAL_IP_LIVE_LIMIT`、`RENEWAL_IP_LIMIT`）。其他請求（新觀眾、沒有或偽造的 pass、別場或別的 cookie 的 pass、格式錯誤）仍是 `live-admission` 每 IP 每分鐘 120 次，沒有放寬。限流在讀完 body 之後才做（需要 body 裡的直播 id；`readJsonBody` 有大小上限）。同一個 IP 的 200 位觀眾每分鐘續期 2 次不會被擋（`src/app/api/live-admission/route.test.ts` 用真的記憶體限流器驗證，也驗證 481／601 次會被擋、單一 session 打 700 次不影響其他觀眾）。三個續期 scope 都列在 `FALLBACK_RATE_LIMIT_SCOPES`：Upstash 故障時改用各執行個體的記憶體計數（A8-02），每個 scope 每個執行個體最多 5,000 個桶，所以單一執行個體一分鐘內超過約 5,000 位不同觀眾續期時，超出的人的續期會被 429（前端視為暫時性，入場到期前不影響播放）。A14-02 起三個限流用一次 Upstash 呼叫查完（`checkRateLimits`，一個 EVAL），計數與回應和依序查三次相同：在第一個被擋的限流停下，之後的不計數。有兩點和以前不同：Upstash 故障時的冷卻以「Upstash 呼叫次數」計（一整批算一次，所以要連續 3 個續期請求失敗才冷卻，以前一個請求就累積 3 次）；整批三個限流一定由同一個來源計數（全部 Upstash 或全部記憶體備援，不再一個請求裡部分用 Upstash、部分用記憶體）。備援同樣依序、遇到拒絕就停（細節見 `docs/production-rate-limit-runbook.md` §7 第 12 點）。
- **續期只延長自己那一列**：續期在資料庫只做一次有條件的更新：pass 裡的 session id、這個商家、這場直播、這個入場 token、而且離到期還有 5 秒以上（`LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS`）。它照樣重新檢查直播狀態、場次、商家授權、點數、分鐘數與付款方式，但不數人數、不新增 session；用 Read Committed 交易，不再和首次入場的 Serializable 交易互相衝突。找不到那一列（已離開、已過期、快到期、別場的 session）就改走首次入場：套用每 IP 120 次限流與人數上限。
- **到期判斷重新取時間（審查 m-1）**：請求開始時讀到的時間，等到真正寫入時可能已經過時（等連線、重試、權益檢查）。以前剛好在到期前後送出的續期，可能在那一列已經過期、名額也已經給了新觀眾之後，才把它延長，人數因此超過上限。現在「自己那一列算不算還佔著名額」在寫入前重新取一次時間，而且只有離到期超過 5 秒才算；不到 5 秒的交給首次入場（Serializable 交易，數人數時不把自己算進去，有空位才延長，沿用原 token）。數人數仍用請求開始的時間，所以剛到期的人還算在內，只會偏向拒絕。剩下的風險是不同執行個體的時鐘差超過 5 秒，或單一請求在取時間之後又卡住 5 秒以上才寫入；兩者都要非常異常的狀況，影響也只是同時在線人數多 1 到幾位，不會少收錢。
- **過期的 session 不再免費復活**：首次入場帶的 token 若對到自己這場已過期的那一列，以前會直接延長（不檢查人數）；現在要有空位才延長（沿用原 token，互動身分不變），人數已滿就拒絕。
- **Serializable 衝突重試**：首次入場改用 `withSerializableRetry`，最多 5 次（原本 3 次），指數退避加完整隨機（最多 25、50、100、200 毫秒），死結（40P01）也重試；仍失敗才回暫時性的 503。
- **前端到期計時器**：到期計時器比實際時間早觸發（例如系統時間被往回調）時會重新設定，不會等到下一次失敗才停止播放（審查 n-1）。
- 測試：`src/lib/live-admission-client.test.ts`、`src/components/live-playback.test.tsx`（「transient renewal failures (A12-05)」）、`src/app/api/live-admission/route.test.ts`、`src/lib/live-quota-admission.test.ts`、`src/lib/live-quota-admission.db.test.ts`（真的 PostgreSQL：續期與搶最後名額同時進行時續期全部成功、人數不超過上限、沒有非預期錯誤；過期 session 不會在額滿時復活；別場或別商家的 pass 延長不到這一列；續期送出時還沒到期、寫入時已到期而名額已給別人，不會被延長；快到期的自己那一列有空位時照常延長；續期時直播剛結束回 404、商家授權剛撤銷回 429，都清掉 pass、不延長；用真的記憶體限流器，單一 session 第 13 次續期回暫時性 429、不清 cookie、不影響別人）。這個 DB 測試在競賽前先把連線池開好：冷的連線池會讓每個請求同時開新連線，開發機上 Docker Desktop 的轉埠偶爾讓其中一個連線失敗（Prisma P1001），這就是審查 m-3 看到偶發 500 的原因，不是入場邏輯的問題。A16-04 起這個檔的第一個入場前也先把連線池開好；兩個「等鎖到 `lock_timeout`」的測試會在持鎖期間讀資料庫的時鐘（`clock_timestamp() - now()` 對照 `performance.now()`），失敗時把實際等待時間、回報的錯誤碼與訊息、時鐘差一起印出；只有在資料庫時鐘往回跳 250 毫秒以上時才重跑整段情境（最多 3 次），斷言不變；第一個測試另外把回 503 的新觀眾依序重試一次，要求最後剛好放行應有人數（細節見 `docs/codex-goal/PRISMA_INVARIANTS.md` A16-04 段）。

## 瀏覽器 QA

風險決定覆蓋範圍，使用固定非 Production 與唯一合成資料。角色涵蓋受影響的 anonymous、owner、staff、finance、platform admin 未驗證／已驗證 MFA；狀態涵蓋 empty、loading、validation／authorization／provider error、success、duplicate、large list、expired session。

驗證實際交付介面、可見結果、URL／state、API 回應及必要 DB 落地；相關情境另檢查 console errors 與 failed network requests。輸入欄位仍有文字不能證明 POST 成功。敏感流程包含登入／return／reset／MFA recovery、建立並發布商品／video／form／script／live、public playback／referral／CTA／lead、server-priced checkout／paid／refund／duplicate callback、vendor read-only finance／platform settlement／payout、跨租戶 ID 竄改。

視覺與 responsive 變更檢查 Chromium 與相關 390×844、768×1024、1280×800、1440×900 viewport；重大 UI 變更另驗 keyboard、a11y、clipping／overlap／內容密度。一般與受控 browser runner 沿用現行 [playwright.config.ts](../playwright.config.ts) 和 [CI](../.github/workflows/ci.yml)，必要時使用既有 scoped disposable runner。

證據記錄 `scenario | role | viewport | data state | result | revision/head | evidence | issue`，區分本機合成、外部 Sandbox 與 Production。問題回報附 severity、重現步驟、expected／actual、owner 及必要 console／network 證據；只存有界、去識別分類，不保存 raw log、URL query、header 或 payload。敏感旅程關閉可能保留 token／cookie／payload 的 trace／screenshot／video，改存有界且去識別的狀態；只有已確認不含敏感資訊的視覺 fixture 才保留影像。不得停用 assertions、盲改 snapshot、重試掩蓋固定失敗或把 external-required 改成 PASS。

### Staging browser smoke（合併後自動部署流程）

repo 改為私人（GitHub Team）後 merge queue 不再運作，PR 直接合併進 master。每次 master 有新 commit，`.github/workflows/staging-auto-deploy.yml` 會建立 `staging-deploy/<sha8>` 分支、先以 `scripts/staging-migrate.mjs deploy` 把該 commit 的 pending migration 套用到測試站資料庫（與手動 `staging-migrate.yml` 同一套守門、environment、secret 與 concurrency group；divergence、P3009 或套用失敗就整個 run 失敗、不部署）、再以 Vercel API 部署測試站 Preview（只限 `celebrate-deal-staging`，ref 必須是 `staging-deploy/*`，拒絕 production）、等 READY、先通過下述 lineage 與受保護 master 檢查，且確認 master 未前進、alias 目前的 commit 是新 commit 的祖先（alias 只往前移），才把固定 alias 指向新部署，再以 alias 自證確認（細節與 owner 要放進專用 environment `staging-auto-deploy` 的 `VERCEL_STAGING_DEPLOY_TOKEN` 見 `docs/launch/staging-auto-deploy.md`）。browser smoke 在 alias 切換之後執行（run summary 會列出可直接執行的指令）。`<sha>` 為該 master commit 的完整 40 碼 SHA，`<host>` 為 Vercel 為該 SHA 建立的 `celebrate-deal-staging-*.vercel.app` immutable host：

```
gh workflow run staging-browser-smoke.yml --ref master -f source_sha=<sha> -f deployment_host=<host> -f surface=fixed_alias
```

要多檢查第十、十一批的商家可見功能，加上 `-f checks=merchant_a10`（預設 `core`，行為與以前完全相同）。額外檢查（`scripts/staging-browser-smoke-merchant.mjs`）只用同一個合成商家 session 唯讀開頁，桌機與 375px 各跑一次：影片列表（含「刪除重試用盡」提示的文案）與 `/billing/*` 八頁不得出現詞彙表禁用的英文字、不得有英文標題、不得出現錯誤頁；`/dashboard`、`/products` 與上述頁面在 375px 不得橫向溢出（超過 1px 視為失敗）。回執只記數量與固定代碼，不記頁面文字。管理員頁（`/admin/*`）、客服改 Email、同意書副本信需要兩位平台管理員或真實信箱，測試站 smoke 帳號沒有，只能用本機驗證（`docs/review-2026-12/a11-05-a10-browser-qa.md`）。

lineage 步驟（`node scripts/mvp-payuni-sandbox-e2e.mjs --verify-lineage`）依序驗證：GitHub Deployment 紀錄（environment `Preview – celebrate-deal-staging`）的最新 success status 指向 `<host>` 且 SHA 完全相同（紀錄與該 status 都必須由 `vercel[bot]`（Bot）建立；其他人建立的 status 略過，若其他人的 success 指向不同 host 則以 `GITHUB_DEPLOYMENT_STATUS_CREATOR_UNTRUSTED` 擋下）；`<sha>` 為 `master` 本身或其祖先（GitHub compare API，不比對分支名稱，因此從 `staging-deploy/*` 分支（以前是 `gh-readonly-queue/*`）部署的 master commit 可通過；Vercel 的 GitHub 部署紀錄 ref 仍是完整 sha，不是分支名稱；所有 surface 都檢查）；alias 自證：對 alias `GET /api/health`，回應的 `deployment.commitSha` 必須等於 `<sha>`、`deployment.vercelUrl` 必須等於 `<host>`（兩者由 Vercel 注入，只在 Preview 回傳）。Vercel 防火牆會以 403 拒絕直接探測 immutable host，所以只有 `immutable_preview` 才探測該 host。下一步 `--verify-alias` 是獨立的 Vercel API 證明；token 無權限（401／403／缺少）時才退回同一個 master 檢查加 alias 自證——這和 lineage 步驟是同一道證明，不是第二道。自證只擋得住誠實但未審查的部署，擋不了偽造，長期應修好 `VERCEL_TOKEN` 權限。host 與 SHA 的綁定由前述 Deployment 紀錄證明。所有受保護 runner（WP2／WP4／LINE／funnel）同樣只在 alias 自證通過後打 alias，細節見 `docs/launch/secure-staging-runner.md`「固定 alias 自證」。

## 設計與互動

先定義頁面受眾、單一主要工作、資料密度與 mobile workflow；重用目前 [ui.tsx](../src/components/ui.tsx)、[globals.css](../src/app/globals.css) 的元件與 token。定義 default、hover、focus-visible、disabled、loading、empty、error、success、selected，再做視覺調整。

後台保持中性、清楚、適當資訊密度；橘／紅橘／金保留給 conversion、urgency、success 或主要動作。文字使用自然繁中、舒適行高與直接動詞。不要無產品理由加入紫藍漸層、發光裝飾、玻璃效果、巨大圓角、巢狀卡片、emoji icon 或競爭的主要 CTA；mobile 不能只是縮小 desktop。

驗證 hierarchy、label／metadata、table scanning／filter／pagination／empty／error、form recovery、visible focus／current／live semantics、contrast 及 reduced motion。動畫用於說明狀態；慶祝需真實確認事件及既有使用者授權。沒有實際驗證不能宣稱 a11y／responsive 完成。

## 驗收與交付

先核對 git scope、migrations、secret／tenant／payment／commission／idempotency／audit、對應 unit／integration／DB／browser／build／preflight 與 unresolved findings。每次證據綁目前 revision/head，保留所有失敗與歷史 checksum。外部 provider 缺證據就明確 blocked，不以 mock 或本機 demo 代替真實 Sandbox 成功。

PR 合併前 CI 必須通過；security／payment／DB 變更另需一次獨立審查（`.claude/agents/reviewer.md`），不得自行核准。Production、正式 DB／付款／退款／寄信仍需要另外明確授權。

交付回報包含 scope、已通過與失敗的 gate、證據、外部相依、forward migration 與可恢復方式、必要 review、實際下一步與 owner；不要把未驗證配置或 requested/resolved model 當成 observed。

## 已接受的殘餘風險

- 直播網址（`Live.slug`）全站唯一。草稿自動存檔與送出時的「直播網址已被使用」提示，會讓任何商家成員得知某個網址是否已被任何租戶使用（只回布林值，不回 id）。這與送出時資料庫唯一鍵衝突本來就能得到的訊號相同；若日後要改成租戶命名空間，另開議題。

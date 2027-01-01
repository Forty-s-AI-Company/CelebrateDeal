# 工作佇列

這份清單是自動執行（`/loop 依 docs/work-queue.md 逐項處理`）的唯一來源。它取代 `docs/fable-queue.md` 的「仍未做」段落；該檔保留為 F-1 到 F-5 的歷史紀錄。

盤點基準：master `7f026911`（#606），2026-11-17。現況以程式與已合併 PR 為準，不以文件敘述為準。

## 執行規則

- 由上往下處理「A 可直接做」；每項一個 `ai/*` 分支、一個 PR，依 `AGENTS.md` 與 `CLAUDE.md` 的分工、測試、審查、merge queue 流程合併。
- **高**風險（金流、auth、租戶、migration、刪資料）＝派 `engineer-hard`，合併前一次獨立審查。**一般**＝派 `engineer`。
- 每項完成後在本檔把狀態改成「已完成（PR 連結）」，並寫下未驗證的部分。
- 遇到需要 owner 的決定、金鑰或 Production 操作就跳過該項，記到「C 等 owner」，繼續下一項；不要停下整個佇列。
- **owner 於 2026-11-17 同意**：依本檔順序執行；staging 的部署（含切 staging alias）、staging migration（`staging-migrate.yml`，先 `status` 再 `deploy`）與 PayUni Sandbox 測試付款可以不經詢問執行，使用合成資料。需要 staging 驗證的項目，合併後在 staging 驗證完才算完成。
- Production 部署、正式資料庫、正式付款與退款、正式寄信：一律需要 owner 另外授權，不在本佇列的自動範圍內。

## A. 可直接做（依序）

| 順序 | ID | 項目 | 風險 | 規模 | 完成標準 | 狀態 |
|---|---|---|---|---|---|---|
| 1 | Q-01 | 兩個不穩定 e2e（救援碼、學員推播） | 一般 | S | merge queue 連續 10 次不因這兩個測試失敗；不加 retry／skip | 已完成 [#607](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/607)、[#629](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/629)。推播測試根因：測試在 SW 的 `showNotification` 交給平台前就呼叫 `getNotifications()`，Chromium 會刪除尚未顯示的通知；改為先等 SW 回報已顯示。CI reporter 原本丟棄所有 stdout，診斷改由 annotation 在失敗時輸出。Linux 容器 30 次重複全過。同檔另有三個學員登入連結測試不穩（見 Q-16） |
| 2 | P-573 | Dependabot 正式相依（React 19.3.1 等 6 個，#573） | 一般 | S | 重新產生 lockfile（`magicast` 缺鎖檔）；完整 CI 與 e2e 通過 | 已完成 [#614](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/614)（與 #572 合併處理，兩個 Dependabot PR 已關閉）。axe 4.14 新規則連帶修正帳號選單、上傳區、範本庫按鈕的可存取名稱；browser-dev 的 axe 掃描排除無腳本權限的 `iframe[sandbox=""]`（Chromium 159 下 axe 無法在其中執行），改以 title 斷言。staging browser smoke run 44007306822 PASS |
| 3 | P-572 | Dependabot 開發相依（Playwright 1.65 等，#572） | 一般 | S | 同上；確認 `.github/actions/playwright-chromium` 快取 | 已完成，併入 [#614](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/614) |
| 4 | P-569 | GitHub Actions 版本升級（#569） | 高（動到 production workflow） | S | 更新 TAP 契約測試第 624 項認可的 blob；逐一確認 action 主版本變更；審查 | 已完成 [#609](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/609)（取代 #569，獨立審查通過）。後續 [#611](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/611)：帶 secret 的 job 明確關閉 setup-node 快取、全面 SHA 釘選。未驗證：v7 upload／v8 download 尚未在 staging-backup-recovery 實跑 |
| 5 | P-561 | staging 首次成功路徑 runner（#561） | 高（註冊、Turnstile 略過條件） | S | 同步 master、CI 通過、對目前 head 補一次審查；workflow 實跑待 staging 授權 | 已完成 [#561](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/561)（合併 `4c367772`，head 經獨立審查）。2026-11-17 staging 套用 9 個 migration（run 43983333501），alias 切到 `dpl_J6oqRLraJuthMj2f1BvzaXYgDdSB`（回滾點 `dpl_2wM7J2796QCBaUdAgoxpfgU3TH8K`），首次成功路徑 run 43983659367 PASS（15 步）。後續見 R-10 |
| 6 | Q-10 | `payment_paid` 自動化補跑 job | 高 | M | 回應後工作被中止時，下一輪 job 補跑且不重複（設計文件 §8）；PG 測試 | 已完成 [#613](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/613)（兩輪獨立審查；`action_failed` 以比對再寫入重試一次）。staging：alias 切到 `ca1c82d6` 後手動 webhook-retry run 44000422870 http=200。未驗證：平台實際中止 `after()` 的情境、大量訂單的查詢計畫 |
| 7 | Q-06 | Email 序列「買了就停」（`stopOnPurchase`） | 高 | M | 已付款訂單的買家不再收到後續步驟；退款不恢復；租戶隔離測試 | 已完成 [#618](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/618)（獨立審查通過）。owner 2026-11-17 決定：同商家任何商品都算購買、退款不恢復。未驗證：瀏覽器實際操作後台；已知限制見 `docs/domain-workflows.md`（0 元訂單也算購買、寄送前檢查與寄出之間的毫秒級視窗） |
| 8 | Q-04 | 課後信 job 遇 serialization failure 中止整輪 | 一般 | S–M | 單筆失敗不影響同輪其他寄送；有重試上限 | 已完成 [#621](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/621)。未驗證：衝突以測試注入，未在真實並發下重現 |
| 9 | Q-14 | `CourseLesson.chapterId` 收緊 NOT NULL | 高（migration） | S | 修復腳本兩個查詢皆 0 後才加；登記 `PRISMA_INVARIANTS.md`。staging 驗證待授權 | 已完成 [#624](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/624)（獨立審查；SQL 回填與 TS repair 逐列一致，含 Unicode trim）。staging migrate run 44034196836 套用 3 條；alias 切到 `02c996fe` 健康檢查正常。Production 部署須先 migrate 再上程式、低流量時段 |
| 10 | Q-15 | 課程章節排序、刪除、搬移單元 | 一般 | M | 學員進度與證書不受影響；e2e | 已完成 [#616](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/616)（獨立審查通過）。第一次章節管理操作會讓學員端改採後台順序（已記於 `PRISMA_INVARIANTS.md`）。未驗證：手機版面 |
| 11 | U-03 | 編輯器 inspector 對付款元件的說明與 restricted 狀態同步 | 一般 | S | 已綁商品時不再顯示「尚未連接」；`coupon` 維持說明文字 | 已完成 [#610](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/610)。未驗證：沒有在瀏覽器實際操作編輯器 |
| 12 | Q-02 | 其他 e2e hydration 競態（accessibility、announcement-center、commerce-orders、course-player） | 一般 | S–M | 先重現或取得 CI 樣本再改 | 已完成，無需修改：2026-11-05～11-17 的 30 筆 CI 失敗中，這些 spec 沒有 hydration 競態紀錄（相關的兩個已由 #590、#593 修好）。另：`learner-notifications.spec.ts` 在 #607 後仍失敗一次（#608 佇列），併入第 1 項觀察 |
| 13 | Q-03 | 範本庫 `TemplateCard` 對比不足 | 一般 | S | 先在 master 重現；axe 無新增違規 | 已完成 [#615](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/615)：master 上 27 處，原因是縮圖預覽的背景被 axe 當成卡片底色；縮圖外框加 `contain-paint isolate`，未改顏色；新增範本庫 axe e2e |
| 14 | Q-12 | 延遲步驟細節（快照損壞重試、連帶撤回、補跑輪流；地址索引另列高） | 一般 | S–M | 各自有測試 | 已完成 [#628](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/628)（獨立審查）：快照損壞第二次才停止、`failed` run 已排隊的信照寄、無 Email 補跑商家輪流、`FormSubmission` 驗證地址索引（staging run 44056948778 已套用）。已知限制：輪流查詢在積壓大時線性成長 |
| 15 | Q-13 | 規則被鎖超過 2 秒時漏建延遲步驟 | 一般 | M | 先重現；補建不重複 | 已完成 [#631](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/631)：規則忙碌時改留待補建紀錄，由排程補建，不重複建立。已知限制：商家儲存規則持有鎖時，請求路徑最多可等 15 秒 |
| 16 | Q-11 | 三個隱藏 trigger 接上呼叫端（`form_no_show`、`viewer_watch_progress`、`webinar_attended_duration_gte`） | 一般 | M×3 | 每個 trigger 一個 PR；接上後才在後台顯示 | `form_no_show` 已完成 [#623](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/623)（兩輪獨立審查）：新增觀看紀錄表、放在封測授權 `automation_form_no_show` 後（預設不開）、staging run 44045862771 套用 3 條 migration。已知限制：換裝置或手機內建瀏覽器驗證會被誤判未出席（後台已說明，根本解法見 Q-17）。`viewer_watch_progress` 已完成 [#647](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/647)（兩輪獨立審查）：新表 `LiveWatchProgress` 由 admission 心跳在伺服器端以 DB 時鐘計時（每 25 秒、只在報名者自己的場次播放中）；真人直播結束後以實際播放長度判斷；封測授權 `automation_watch_progress`（預設關）。staging migrate run 44207053294 套用 3 條，alias 切到 `3c6f295b`，browser smoke run 44207403127、首次成功路徑 run 44207410336 PASS。未驗證：瀏覽器實際觀看後觸發、`test:db:concurrency`；沒有發券時無可用 Email 範本（見後續項目）。`webinar_attended_duration_gte` 已完成 [#651](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/651)（兩輪獨立審查）：沿用同一份 `LiveWatchProgress` 與同一段掃描，分鐘門檻（後台 5/15/30/60），真人直播播出中即可觸發，跨場次累加；獨立封測授權 `automation_watch_duration`（預設關）；migration 停用舊秒數條件的規則並加授權允許值；同一人經不同表單報名同一場直播只觸發一次（兩個 watch trigger）。staging migrate run 44231513678 套用 2 條；alias 先切到 `bfd240ba` 時 browser smoke 在手機「更多」逾時，回滾後查明是 smoke 在 hydration 前點擊（#654 修正，非產品回歸），再切到 `460eb8a0` 後 browser smoke run 44243347045、首次成功路徑 run 44243352539 PASS。A 段收尾：`d5b9cbb7`（含 #655、#656）的 browser smoke 因換頁取消上一頁 chunk 被判 `abortedScript`，查明為 smoke 判定問題（兩版皆會發生），[#658](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/658)（兩輪獨立審查）改為離開頁面前等同站 script／stylesheet 載完（load 後 500ms 無關鍵請求、上限 10 秒，超時算 `pending*` critical），只原諒導覽前已在途且導覽確實完成的請求；最終 alias 切到 `38b634b6`，browser smoke run 44275012896、首次成功路徑 run 44275021100 PASS。未驗證：瀏覽器實際觀看後觸發、`test:db:concurrency` |
| 17 | Q-09 | `payment_paid` 的延遲步驟 | 高（金流、migration） | L | `DelayedStepRun` 加訂單欄位；到點重讀訂單；退款後不寄 | 已完成 [#640](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/640)（三輪獨立審查）：`DelayedStepRun.commerceOrderId`；到點重讀訂單，全額退款／取消／測試單停止，部分退款照跑；收件 Email 只限本商家已驗證報名或已使用的學員登入連結；付款後才改的步驟不回頭套用；金鑰 ID 不在 keyring 時重試而不略過。staging migrate run 44175685097 套用 2 條，alias 切到 `d7f4e800`（回滾點 `dpl_6U6asKTYybuYxLvitSK7gbY4wU7G`），browser smoke run 44176042509、首次成功路徑 run 44176052166 PASS。未驗證：staging 上實際付款後到點寄出延遲步驟（需開授權並等待到期）；keyring 超過約 50 分鐘未修復時整條 run 停止（設計文件已記） |
| 18 | U-04 | 通用元件採用（28 個手寫輸入框、Toast、Tabs 分批遷移） | 一般 | M，分批 | 每批視覺與 a11y 不退步 | 封測前範圍已完成：[#625](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/625)、[#641](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/641)、[#648](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/648)、[#656](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/656)。`Field` 現支援受控、id、pattern、onFocus、inputMode、隱藏 label；遷移課程單元、互動角色與腳本、品牌設定、常青場時間、範本與客服篩選、團隊模板、表單建立器、CRM 搜尋。`live-fixed-sessions-editor` 刻意不遷移（需放寬 `Field` 的 name 契約，效益小）。金額相關（`stream-allocation-editor`、`product-form-client`）、大型檔案（`media-upload-field`、`live-stepper-form`、`live-interaction-studio`、`consultation-booking-calendar`）、漏斗編輯器組移到封測後（後續項目）。未驗證：四批都沒有畫面比對 |
| 19 | Q-05 | 發布檢查改成純讀 preflight | 一般 | M | 檢查不取得發布鎖、不寫入 | 已完成 [#619](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/619)。檢查與正式發布共用 `assertDraftPublishable`；同一份測試對舊實作只有「不取鎖」兩項不同。純讀看不到的寫入期競爭（自動表單 slug、版本號唯一鍵）仍只在正式發布時回報 |
| 20 | R-02 | `.gitattributes`（LF） | 一般 | S | 不造成全 repo 換行 diff | 已完成 [#626](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/626)：104 個誤存 CRLF 的文字檔轉 LF（內容無變更），已套用的 CRLF migration 以 `-text` 保留；順帶修正 CodeQL 標出的反斜線跳脫 |
| 21 | R-07 | 外部排程 Cloudflare Worker 檔進 repo | 一般 | S | `wrangler.toml` 與 worker 可直接部署；部署由 owner 做 | 已完成 [#617](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/617)：`ops/cloudflare/scheduled-jobs-worker/`。部署（`wrangler login`、`secret put JOB_SECRET`、`deploy`）仍待 owner（B-1） |
| 22 | D-01 | 文件與程式不一致（ROADMAP 課程列、GO-NO-GO §0／§7／F-019、OWNER-ACTIONS 補 Dependency graph 與 S4） | 一般 | S | 逐項對照程式後修正 | 已完成 [#627](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/627) |
| 23 | R-05 | 兩租戶 action 矩陣其餘部分（F-134） | 高（租戶） | M–L | 先盤點未涵蓋的 action，再補回歸測試 | 已完成 [#638](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/638)：盤點表 `docs/codex-goal/TENANT_ACTION_MATRIX.md`，補上高風險 action 的兩租戶 DB 測試，未發現跨租戶漏洞。其餘 35 個 action 只有靜態檢查、沒有 DB 測試（見下方後續項目） |
| 24 | R-04 | L3 重構（`actions.ts` 拆分、結帳抽服務、付款 reconciler、adapter 契約） | 高 | L | 每步行為不變、測試不弱化；一次一個模組 | 封測前範圍已完成：① adapter 契約 [#652](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/652)（共用契約測試、provider 不得依賴 webhook 引擎、demo／ecpay-like 只能經 registry 匯入）② 刪除 40 個轉呼叫 wrapper [#653](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/653)（名稱集合快照）③ 品牌設定、聯盟新增、webhook 重送搬出 [#655](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/655)（先補 `retryWebhookEventAction` 行為測試與 42 個 SSRF 案例）。`actions.ts` 2,473 → 1,909 行，上限 2,000。三步皆經獨立審查。出處 F-005／F-008／F-009／F-010（`docs/review-2026Q4/10-findings-register.md`、`11-architecture.md`）。④ 直播 action 搬出（可選）與 ⑤ 結算／出款／退款搬出、⑥ 結帳抽服務、⑦ 對帳註冊表延到封測後（主對話決定：動到金流主流程，現有 route 測試全是 mock，需先補真 DB 黃金案例；⑤ 在第一次正式月結之後），列在後續項目 |
| 25 | R-10 | 首次成功路徑 runner 每次執行留下的合成商家、直播與報名的清理或停用（只認 `cdfs-` 前綴） | 高（刪資料） | M | 只動 runner 建立的資料；先停用再刪；留收據 | 停用部分已完成 [#632](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/632)：runner 結束時停用自己建立的 `cdfs-` 商家並留收據（staging run 44082301730 停用 2 個）。刪除模式依 #543 需要備份與 owner 同意，列在 C 段 |
| 26 | Q-16 | 學員 magic link 登入後偶發被送回登入頁（`learner-notifications.spec.ts` 三個測試在 Linux 重複時 flaky） | 高（auth） | M | 在未修改的 master 重現；查清是產品競態或測試；token 一次性與綁定不變 | 已完成 [#633](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/633)：根因是學員 session 對時鐘偏差零容忍，改為容許 60 秒；token 一次性與綁定不變 |
| 27 | Q-17 | 個人觀看連結：提醒信與開播通知帶簽章連結，開啟時設定報名 cookie，降低 `form_no_show` 誤判 | 高（auth、租戶） | M | 連結一次性或有期限、綁定報名與商家；不洩漏他人報名 | 已完成 [#634](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/634)（獨立審查）：連結有期限、綁定報名與商家，開啟時只設定「僅出席」cookie，不授予完整報名權限。未做：固定場次以 cookie 當場次提示（後續項目） |
| 28 | Q-18 | 自動化 Email 範本依觸發條件限制可選項（避免缺連結的信） | 一般 | S–M | 既有規則不中斷；後台只列出可用範本；伺服器端驗證 | 已完成 [#636](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/636)：依觸發條件限制範本，伺服器端驗證；新規則不能再選 `class_reminder` 等缺連結的範本，既有規則照常寄送。未做：`form_registered`、無折價券的 `payment_paid` 缺一個通用無連結範本（後續項目） |
| 29 | Q-19 | 其餘時鐘偏差零容忍的檢查統一 | 高（auth） | S–M | 共用常數；不放寬一次性與期限 | 已完成 [#635](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/635)：`SERVER_CLOCK_SKEW_SECONDS = 60` 集中在 `src/lib/server-clock-skew.ts`，csrf、recent MFA、常青場等共用。未改：fan-out 的 `consentedAt <= occurredAt` 排序檢查 |

## A2. 第二批（2026-11-19 由主對話排序，owner 指示「順序由你決定」）

排序原則：先做擴大開通前必須修的、安全加固與阻擋 CI 的，再做商家直接有感的，最後是小幅改善。每項規則同 A 段（分支、測試、審查、merge queue、需要時 staging 驗證）。

| 順序 | ID | 項目 | 風險 | 狀態 |
|---|---|---|---|---|
| 1 | A2-01 | 觀看觸發「同一人已執行」排除改為不掃整張 `FormSubmission`（#651 MINOR-A） | 高（租戶、效能） | 已完成 [#663](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/663)（兩輪審查）：派送前小查詢＋`duplicate_person` 紀錄，新索引以單句 `CONCURRENTLY` 建立（repo 第一個）。52 萬筆合成資料下大商家掃描 113 秒 → 0.4 秒。staging migrate run 44382582196 套用；browser smoke 44382917457、首次成功 44382926058 PASS |
| 2 | A2-02 | demo adapter 加固；聯絡網址 SSRF 判斷三份統一並補 IPv4 變形測試 | 高（金流、安全） | 已完成 [#661](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/661)（審查）：`provider` 不可被 body 覆寫、registry 只認自有 key；三份 SSRF 判斷統一成 `contact-url-rules.ts`＋`contact-url-safety-node.ts`，共用案例表三實作一致。未做：100.64/10、NAT64、6to4 等網段（後續項目） |
| 3 | A2-03 | `funnel-operations.spec.ts:83` 偶發失敗；盤點其他靠 `?saved=1` 判斷完成的 spec | 一般 | 已完成 [#662](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/662)：根因是編輯器 3 秒自動儲存與測試點擊競態；另修 `automation-delayed-steps` 同類問題，其餘 spec 盤點無需修改 |
| 4 | A2-04 | 通用無連結 Email 範本 | 一般 | 已完成 [#665](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/665)（三輪審查）：`generic_message`「自訂訊息（不含連結）」，7 種 trigger 皆可用；姓名只在已驗證時帶入、像網址改用預設稱呼；預約姓名改精確比對（修掉 ILIKE `_` 萬用字元）；所有自動化信帶商家頁尾；內文禁止連結但不誤擋 `Node.js`。staging 已上（`b8038c00`） |
| 5 | A2-05 | PayUni 回呼遺失時主動查詢補單排程 | 高（金流） | 已完成 [#664](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/664)（三輪審查）：`/api/jobs/payment-reconcile`，與回呼共用入帳路徑與 `WebhookEvent` claim；金額只取伺服器紀錄；退款／請款取消／金額不符轉人工；需 `PAYMENT_RECONCILE_ENABLED=true`（staging Preview 已設，Production 未設、需 owner 同意）。staging migrate run 44408557820 套用 2 條；手動觸發 job http=200。未驗證：Sandbox 實測遺失回呼補單、請款前 `RemainAmt`／`CloseStatus` 的實際值、「以部分退款退完剩餘金額」的 PayUni 行為（後續項目） |
| 6 | A2-06 | 其餘 35 個租戶 action 補兩租戶 DB 測試 | 高（租戶） | 已完成 [#666](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/666)：36 個入口全部覆蓋，未發現跨租戶漏洞；`TENANT_ACTION_MATRIX.md` 更新。觀察：`savePartnerPageAction` 部分寫入、`duplicateInteractionScriptAction` 錯誤無提示、`LiveStudioDraft.liveId` FK 未綁 vendor（後續項目） |
| 7 | A2-07 | fan-out 的 `consentedAt <= occurredAt` 改用共用時鐘偏差 | 一般 | 已完成 [#667](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/667)，並修正 QA runner 中「事件後 1 秒同意」的舊案例 |
| 8 | A2-08 | 商家儲存規則持鎖時，請求路徑最多阻塞 15 秒 | 一般 | 已完成 [#671](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/671)（三輪審查）：四個請求路徑入口最多等約 2 秒，逾時寫入 `AutomationDeferredDispatch` 由 job 補派；依 eventId 去重（不看版本）、時間退避 48 小時、P2028／P2024 也延後。staging migrate run 44463060855 套用；alias 切到 `71f6c954`，browser smoke 44463257138、首次成功 44463263419 PASS |
| 9 | A2-09 | http 環境下 LINE 動作失敗不拖垮整個延遲步驟 | 一般 | 已完成 [#673](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/673)（審查）：四種確定性設定錯誤只略過該 LINE 動作並記原因碼，其他動作照做、步驟 completed；正式環境的非 HTTPS 按鈕送 warning。alias 切到 `65be5c14`，browser smoke 44474092809、首次成功 44474098204 PASS。不在範圍：直播提醒／開播通知的 LINE |
| 10 | A2-10 | 固定場次以個人觀看連結當場次提示 | 高（auth） | 已完成 [#669](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/669)（兩輪審查）：場次提示 cookie（`lsh1`，只帶報名 id，HMAC 涵蓋 vendor／live／到期），三處共用 `resolveViewerFixedSession`；提示場次取消或未開始而他場在播時退回公開時程。未做：開連結後商家關回放或移場次的邊界（後續項目） |
| 11 | A2-11 | 手機底部「更多」不靠 JS 的後備 | 一般 | 已完成 [#668](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/668)：原生 popover，hydration 後轉交 React 抽屜。未實測：實機 iOS Safari、舊 Android |
| 12 | A2-12 | DB 測試不依賴外部 `CSRF_SECRET` | 一般 | 已完成 [#667](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/667)：21 個 DB 測試檔改用 `vi.stubEnv` |
| 13 | A2-13 | 既有信件（驗證信、序列信、範本、收據）姓名可被用來釣魚 | 高（安全） | 已完成 [#670](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/670)（三輪審查）：共用 `safe-recipient-name.ts`，驗證信不帶姓名、像網址（含不可見字元繞過）改預設稱呼。部署前已排入的提醒保留原內容（重新產生腳本改為後續項目） |

## A3. 第三批（2026-11-19，從後續項目挑出、不需 owner 的部分）

| 順序 | ID | 項目 | 風險 | 狀態 |
|---|---|---|---|---|
| 1 | A3-01 | SSRF 規則補 100.64/10、192.0.0/24、198.18/15、224/4 以上、`fec0::/10`，以及 IPv4-compatible／NAT64／6to4 內嵌位址（#661 審查） | 高（安全） | 已完成 [#676](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/676)：共用案例表 69 → 105 |
| 2 | A3-02 | `savePartnerPageAction` 全有全無；`duplicateInteractionScriptAction` 錯誤提示；`LiveStudioDraft` 複合外鍵（#666） | 高（租戶、migration） | 已完成 [#677](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/677)（審查）：migration `20261119150000`／`150100`（先查 PG15+、跨商家草稿計數 > 0 即中止）。staging（PG 17.6）migrate run 44494314941 套用；alias 切到 `cdc54354`，browser smoke 44494584348 PASS，首次成功 44494622752 第 1 次 FORM 逾時、重跑 PASS（同一偶發，見 A3-05）。**Production migrate 前須確認 PostgreSQL ≥ 15**（runbook `prisma-migration-guards-runbook.md` §8）。未做：DROP 拆檔（審查 MINOR-3）、交易內再確認商品狀態（MINOR-5，既有） |
| 3 | A3-03 | 部署前已排入提醒的原地重算腳本（compare-and-set，#670 複審） | 高（寄信） | 已完成 [#683](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/683)（兩輪審查）：`scripts/rerender-queued-reminder-content.ts`，預設 dry-run；只改寫內容與 #670 前版本完全相等、且可證明從未送達 Resend 的列，其餘計 `ambiguousAttempt`／`unrecognized`／`stale`；CAS 推進 `updatedAt` 讓寄送端搶單失敗後寄新內容；Production 需 owner 授權值。runbook `production-database-runbook.md` §9.4。**未執行**：staging 與 Production 都還沒跑（staging 需注入 staging 的 DB 與金鑰，Production 需 owner 授權）。殘留：`ambiguousAttempt` 的 exhausted 列手動重送仍寄舊內容 |
| 4 | A3-04 | 場次提示：開連結後商家關回放或移場次的邊界（#669 複審 MINOR-A） | 高（auth） | 已完成 [#680](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/680)（審查）：提示場次已結束且無回放（關回放、過回放窗或截止、改到已結束場次）時退回公開時程；cookie 格式與驗證不變。未處理 3 個 NIT。未驗證：瀏覽器實測 |
| 5 | A3-05 | 首次成功路徑 runner 記錄卡住的動作；`accountant-foreign-message-template-edit-direct-url.spec.ts` 偶發；互動腳本列表 `?error=conflict` 提示 | 一般 | 已完成 [#679](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/679)：失敗時輸出動作 trace（artifact 與 `staging_first_success_failed_action=`）；e2e 外部請求斷言改為任何跨來源都算違規並列出請求；列表顯示衝突提示。FORM 偶發逾時根因未證實（推測儲存後 `waitForURL`），待 trace 再發時確認 |

順帶修的 CI 偶發：[#681](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/681)（預約 fixture 同毫秒撞唯一鍵）、[#682](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/682)（釣魚標記被隨機 token 誤中）、[#684](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/684)（小商家公平性測試改用確定性起點）。

A3 全部合併後 staging：alias 切到 `ca83e82c`（無新 migration，status run 44529242731），browser smoke 44529502603、首次成功 44529510578 PASS（15 步全過）。

不排入 A3：PayUni Sandbox 實測（另排）、邀請信主旨的商家名稱（開放自由註冊時才需要）、R-04 ④～⑦、U-04 封測後部分、picomatch 例外到期。

封測後才做（不排入 A2）：R-04 ④～⑦、U-04 金額相關與大型表單、picomatch 例外到期處理。

後續項目（原始清單，已排入 A2／A3 的以該編號為準）：

- `form_registered` 與無折價券 `payment_paid` 的通用無連結 Email 範本（#636 延伸）。
- http 環境下 LINE 動作失敗會讓整個延遲步驟失敗（既有行為）。
- 固定場次以「僅出席」cookie 當場次提示（#634 選項 b）。
- 其餘 35 個租戶 action 補兩租戶 DB 測試（#638 延伸）。
- fan-out 的 `consentedAt <= occurredAt` 改用共用時鐘偏差（#635 延伸）。
- 商家儲存規則持有鎖時，請求路徑最多阻塞 15 秒（#631 延伸）。
- ~~`tests/e2e/affiliate-portal.spec.ts:76` 在 browser gate 偶發逾時~~：已修 [#644](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/644)（測試在撤銷寫入前就重新載入；改為等 DB 授權更新）。其他 spec 若靠 `?saved=1` 橫幅判斷完成，可能有同類風險，未盤點。
- PayUni 若以 `partially_refunded` 退完剩餘金額，付款端會拒收、訂單停在部分退款（#640 審查 NIT-B）；需確認 PayUni 實際行為。
- `automation-delayed-step-start-lock.db.test.ts` 依賴外部 `CSRF_SECRET`，本機沒設會失敗（CI 有設）。
- PayUni 回呼整筆遺失時沒有主動查詢補單的排程（`queryPayment` 只用在 Sandbox 與 ops 路徑），目前只能人工對帳。屬新功能，不放進 R-04（2026-11-18 盤點）。
- R-04 封測後步驟：④ 直播 action 搬出（可選）、⑤ 結算／出款／退款搬出（第一次正式月結之後）、⑥ 結帳抽服務、⑦ 對帳註冊表、拆分 `actions.test.ts` 並移除假 Prisma。
- U-04 封測後：金額相關表單（`stream-allocation-editor`、`product-form-client`）、大型檔案（`media-upload-field`、`live-stepper-form`、`live-interaction-studio`、`consultation-booking-calendar`）、漏斗編輯器組。
- ~~觀看觸發的「同一人已執行」排除在全平台報名數變大後會掃整張 `FormSubmission`（#651 複審 MINOR-A）~~：A2-01（`ai/watch-same-person-perf`）選 (a)：派送前一刻以新索引 `FormSubmission_live_email_normalized_idx` 查同一人，已執行的規則記成 `skipped / duplicate_person`，掃描移除 `NOT EXISTS`；一併修 `s2` 綁商家、延遲步驟回 `condition_unsupported` 兩項 NIT。52 萬筆合成資料大商家掃描 34 秒／113 秒 → 0.3 秒／0.4 秒（`PRISMA_INVARIANTS.md` 2026-11-19 節）。未驗證：正式資料規模的 EXPLAIN。
- 觀看觸發：沒有發券時沒有可用 Email 範本（Q-18 限制），「看到 50% 寄一封信」目前做不到；併入通用無連結範本。
- 手機底部「更多」在 hydration 前點擊沒有反應（慢速手機的體驗問題，#654 調查發現）；評估不靠 JS 的後備。
- `tests/e2e/funnel-operations.spec.ts:83` 偶發失敗（#655 CI run 44242232428，retry 後通過）。
- demo adapter：body 可覆寫 `provider`（`{ provider: "demo", ...rawPayload }`）、registry 以 `providers[id]` 查表會命中原型 key；正式環境有三層防線擋住，改用 `Object.hasOwn` 並把 `provider` 移到 spread 之後（#652 審查 MINOR-4、NIT）。
- 聯絡網址 SSRF 判斷有三份（`lib/contact-url-safety.ts`、`email-delivery-pii.ts`、`brand-settings-form.tsx`）且規則已不一致；補 IPv4 變形寫法（`2130706433`、`0x7f.0.0.1`、`127.1`）測試並共用案例表（#655 審查）。
- PayUni Sandbox 實測：遺失回呼時補單入帳、請款前 `RemainAmt`／`CloseStatus` 實際值、以部分退款退完剩餘金額的行為（A2-05）。
- SSRF 規則補 100.64/10、198.18/15、多播、NAT64、6to4、IPv4-compatible 位址（#661 審查）。
- 部署前已排入提醒的重新產生：改用原地重算內容的 compare-and-set 腳本（不改狀態）（#670 複審）。
- 商家名稱出現在邀請信與學員登入信主旨；若開放商家自由註冊需另行處理（#670 審查）。
- 場次提示：開連結後商家關回放或移場次時，提示可能擋住正在播的公開場次（#669 複審 MINOR-A）。
- `savePartnerPageAction` 先寫文字後驗商品造成部分寫入；`duplicateInteractionScriptAction` 錯誤無提示；`LiveStudioDraft.liveId` FK 未綁 vendor（#666）。
- ~~`automation-line-push-policy.db.test.ts` 計時斷言偶發失敗~~：[#674](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/674) 改用 PG 端證據。
- 首次成功路徑 runner 失敗時記錄是哪個動作逾時（2026-11-19 staging FORM 步驟兩次偶發逾時，重跑通過）。
- `accountant-foreign-message-template-edit-direct-url.spec.ts:12` 偶發失敗（#664 CI）。
- npm audit 對 picomatch（GHSA-fc5q-39xc-vjpf）的例外於 2027-01-01 到期；上游出修補版後移除（#642）。該 advisory 已於 2026-11-18 撤回，例外已於 A19-04 移除。
- 部署前已排入提醒的重新產生：改用原地重算內容的 compare-and-set 腳本（不改狀態），#670 複審建議。背景：A2-13 部署前已排入、尚未寄出的 `live_reminder` 與直播通知保留原本的內容（可能含未清理的姓名）；#670 第一版提案腳本是先標成 `superseded` 再靠 reconcile 重建，但 reconcile 每批只處理 100 筆且沿用之前的進度，依 `incomplete` 重跑時已救回的提醒會再被標掉而永遠不寄，已移除。

## A4. 第四批（2026-11-23 owner 決定後新增）

| # | ID | 項目 | 風險 | 狀態 |
|---|---|---|---|---|
| 1 | A4-01 | 通用折扣碼與編輯器 `coupon` 元件（U-10、U-11）；佣金以折扣後實付金額計算 | 高（金流、佣金） | 已完成，三輪獨立審查（[#702](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/702)；規則見 domain-workflows「折扣碼」） |
| 2 | A4-02 | 常青場課後信只寄給看過的報名者：共用開場時間模式與常青結束後補寄目前寄給所有已驗證報名者，要改成與逐觀眾模式一致（Q-17 決定） | 一般 | 已完成 [#696](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/696)（以 `LiveRegistrationAttendance` 判斷；未驗證 `test:db:concurrency`） |
| 3 | A4-03 | 應用層限流不採用可偽造的來源 IP 標頭，並為 `/api/security/csp-report` 加限流（D-20；O-7＝否，網域不經 Cloudflare）；完成後才評估 CSP 轉強制（R-01） | 高（安全） | 已完成 [#701](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/701)（兩輪審查＋複審）：只採信 Vercel 提供的 IP；直播雙層上限；`cloudflare_waf` 在 Production FAIL、Preview WARN；R-01 CSP 轉強制延後評估。Production 部署前需改 `upstash_redis`。後續：付款 webhook 簽章失敗時的 AuditLog 寫入節流（金流，另排） |
| 4 | A4-04 | Stream 簽章網址 staging 驗證（`docs/operations/stream-signed-urls-plan.md` §8 第 3 步）；之後鎖定新上傳與既有影片前要再問 owner | 一般 | ✅ 完成（2026-11-25，鎖定前）：[#699](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/699) 主動查詢備援；瀏覽器驗證 workflow [#709](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/709)、lineage 修正 [#710](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/710)、runner 修正 #711／#713／#714；播放器 403 後無法恢復的 app bug 由 [#712](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/712) 修好。`76df2ecf` 的 run 45574586283：Chrome（hls.js）full **PASS**（token 形式入口、exp＝回放截止、4 種恢復情境、續期後跨過第一個 token 過期多播 175 秒且 0 卡頓、頁面巡檢 7 頁）；Playwright WebKit quick 原被 runner 換頁時的取消回報誤判 BLOCKED，[#716](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/716) 修正後 `249ff1b7` 的 run 45592578706：Chrome 與 WebKit quick 皆 **PASS**（4 種恢復 PASS，WebKit 5 個良性換頁取消、0 個真錯誤）。**鎖定（§8 第 4–5 步，owner 11-25 同意）失敗並已回滾（11-26）**：[#718](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/718) 的 workflow 鎖定 WP4 合成商家 1 支影片後，run 45660238209 的入口 manifest 全部 401「failed to verify signature」——staging 的 `SIGNING_KEY_ID` 與 `PEM` 不是同一把金鑰（建立時多建過一把；鎖定前 Cloudflare 不驗簽章所以沒發現）。已 `unlock`（run 45664454564）、`CLOUDFLARE_STREAM_LOCK_NEW_UPLOADS` 改 `false`，播放恢復 200。owner 11-26 執行 `scripts/staging-stream-signing-key-reset.ps1` 重建金鑰（[#720](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/720) 修正腳本的 Vercel 登入路徑與編碼），`CLOUDFLARE_STREAM_LOCK_NEW_UPLOADS` 改回 `true`，重新鎖定 WP4 合成商家 1 支影片（run 45698342122 `video/updated:1`）。**鎖定後第一次 full（run 45699233512）RENEWAL FAIL**：第一個 token 過期後 27 個 segment 全部 `401 unauthorized signature expired`（診斷 [#722](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/722)，run 45713686375：`new_token_requests:0 never_ok:27`）——Cloudflare 的 segment 簽章由抓 playlist 時的 token 衍生，hls.js 的 VOD playlist 只載一次，續期拿到的新 token 從未被使用（鎖定前 Cloudflare 不擋所以沒發現）。[#725](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/725)（已獨立審查）在每次續期與 401／403 恢復前用新 token 重抓 VOD playlist 並改寫後續 segment／init 網址，原生 HLS 則換 `src` 並保留位置。**`2d06ca7f` 的 run 45731280971：鎖定狀態下 Chrome full PASS**（`post_lock_playback:PASS(LOCKED_VIDEO_PLAYED_PAST_FIRST_TOKEN_EXP)`、`new_token_playlists:1 new_token_segments:30 first_token_after_exp:0`、`renewal_errors total:0`、6 種恢復情境含 `token_expiry_401` 皆 PASS、origin `invalid_token:401 unsigned_uid:401 video_lock:LOCKED`），WebKit quick PASS。staging 影片維持鎖定；Production 未鎖，需另問 owner。另合併 [#721](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/721)（商家直播預覽改用 hls.js／原生 HLS）、[#723](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/723)（不再以原生 src 重複抓 manifest）；[#724](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/724)（lineage 只信任 vercel[bot] 建立的 status）待合併。#725 審查後續（不擋合併）：續期當下進行中的 playlist 請求可能漏換；原生 HLS 連續失敗 3 次後按播放不重試；runner 讀不到 playlist 內容時應記 INCONCLUSIVE；重抓的 playlist 缺 segment 時退回 reload；補測試。清理：Cloudflare 有 2 把未使用的 Stream key 待刪。未涵蓋：真 Safari（原生 HLS，需 owner 手測）、直播續期（無合成推流）、直播預覽播放器（`EvergreenPreviewPlayer` 用原生 `<video src>`，Chrome 可能不能播）、鎖定後行為（需 owner 同意 §8 第 4–5 步）。後續：lineage 檢查 success status 建立者（MINOR-1）、hls.js 前原生 src 造成重複抓 manifest、MINOR-A、NIT-1～4 |
| 5 | A4-05 | PayUni Sandbox 實測補單；通過後再請 owner 授權 Production `PAYMENT_RECONCILE_ENABLED=true`（D-9） | 高（金流） | 完成（2026-11-25）：runner [#698](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/698)、診斷 [#700](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/700)、查詢解析 [#705](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/705)、填寫時序 [#706](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/706)。staging 784f99f2：pay run 45434598868 = `PAID_CALLBACK_WITHHELD`（欄位全數穩定、無提示視窗）；verify run 45438345833 與重跑 45438718731 皆 `RECONCILED_ONCE`，paid 事件 1 筆、來源 RECONCILER、retry 0。未驗證：實際由哪一次排程補單（手動 run 45438182916 時 candidates=0，推測 Cloudflare Worker 排程先補）；`scripts/payuni-issued-recovery-browser.mjs` 仍用舊填寫流程。owner 11-25 決定 Production D-9 先不開 |
| 6 | A4-06 | LINE E2E runner `PRISMA_INIT_FAILED` | 一般 | 已完成 [#693](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/693) |

## A5. 第五批（2026-12-04，上線前審查 A 類修正）

來源：`docs/review-2026-12/workorders-1-fixes.md`（每張單的現況、檔案範圍與驗收條件在該檔）。owner 授權自動決定，報告第 13 節的未決事項一律採報告的建議預設值，並在完成時記下。順序依該檔「哪些可以平行」。

| # | ID | 項目 | 風險 | 狀態 |
|---|---|---|---|---|
| 0 | A5-DEP | 相依套件安全更新（Dependabot：cross-spawn critical、ws high、terser、minimatch、glob） | 一般 | 已完成 [#757](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/757)（以 overrides 修補）；Dependabot #745、#748–#750 已關閉 |
| 1 | A5-A4 | 「AI 主持人」改名為「自動主持（預寫腳本）」並在角色表單加說明 | 一般 | 已完成 [#754](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/754) |
| 2 | A5-A5 | 結帳頁發票欄位說明（決策 6 預設甲） | 一般 | 已完成 [#753](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/753) |
| 3 | A5-A10 | 單場報表「建立待付款訂單」標籤與查詢一致；首頁總覽比率口徑加註 | 一般 | 已完成 [#752](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/752) |
| 4 | A5-A1a | 預覽頁：繼續編輯、前往發布、移除工程欄位、可複製連結 | 一般 | 已完成 [#755](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/755) |
| 5 | A5-A1b | 專案發布檢查：列出缺哪一項、確認直播真的可公開、成功後顯示連結 | 一般 | 已完成 [#756](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/756) |
| 6 | A5-A3 | 「即時直播」選項隱藏（決策 4 預設甲），接在 A4 之後 | 一般 | 已完成 [#754](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/754) |
| 7 | A5-A1c | 精靈發布步驟說明與專案發布的關係，接在 A3 之後 | 一般 | 已完成 [#754](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/754) |
| 8 | A5-A2 | 封測協議第 5 條與觀眾端一致 | 一般＋審查 | 需 owner：決策 2 與律師看過的最終文字，記到 C 段 |
| 9 | A5-A9a | 財務操作統一要求 15 分鐘內重新驗證 | 高 | 已完成 [#759](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/759)（已獨立審查） |
| 10 | A5-A8 | 付款通知失敗告警、人工對帳結案 | 高 | 已完成 [#765](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/765)（已獨立審查）。結案後被保留的庫存要靠過期清理工作釋放，Production 沒有這個排程（見 C 段）。後續：瀏覽器實測結案表單 |
| 11 | A5-A6 | 退款搜尋頁與處理中退款清單 | 高 | 已完成 [#764](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/764)（已獨立審查；4 個 CONCURRENTLY 索引）。後續：Playwright 退款流程、`domain-workflows.md` 補退款搜尋段落 |
| 12 | A5-A7 | 付款後售完的處理 | 高 | 已完成（三個 PR）。設計在 `docs/review-2026-12/a7-oversold-design.md`。① 已完成 [#766](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/766)：PayUni 10 分鐘付款期限，Sandbox run 47412654494 證實 PayUni 接受（`PAID_CALLBACK_WITHHELD`）；未驗證：付款頁是否顯示期限、超過 600 秒送出、舊表單重送、方案結帳超過 10 分鐘恢復（舊表單結果決定是否要做設計 §11 的重送防護）。② 已完成 [#767](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/767)（已獨立審查；合併後 staging f915f7eb Sandbox 演練 pay run 47456357751 `PAID_CALLBACK_WITHHELD`、verify run 47460798241 `RECONCILED_ONCE`，補單入帳、訂單 paid、保留 committed）：記帳、標記售完、退款工作、跳過佣金與通知；已知：大量搶購時晚到付款可能先記為處理失敗、等重試排程或人工重送才入帳。③ 已完成 [#769](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/769)（已獨立審查）：買家、商家、平台財務呈現與統計排除；售完退款時金流費與平台費全數退回商家（2026-12-05 主對話代 owner 決定，平台吸收金流手續費）。未驗證：staging 瀏覽器 QA（需在 staging 造一筆售完訂單）。後續：以「已在金流後台退款」結案時月結費用未調整（與商家不負擔費用不一致）、`executePayUniRefund` 先呼叫 PayUni 退款才檢查訂單能否退款（審查 MINOR-3，既有問題）、月結鎖定檢查售完事件、`Product.inventory` 沒有非負限制、已取消訂單收到付款會失敗、直播限時搶購名額與晚到付款 |
| 13 | A5-A9b | 商家擁有者與會計強制雙重驗證（預設旗標關） | 高 | 第一部分已完成 [#760](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/760)（旗標預設關）。第二部分已完成 [#772](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/772)（已獨立審查兩輪）：沒有雙重驗證的帳號，首次登記與變更登入 Email 前都要輸入寄到目前登入 Email 的一次性碼；登記與解除暫停寄通知信；重設密碼清除驗證碼與每日上限；MFA preflight 改回 pass（寄信設定不完整時 fail）。未驗證：Playwright e2e、實際寄信、瀏覽器畫面。開啟強制登記前 owner 要知道：登入信箱失效又沒有雙重驗證的帳號只能照 `docs/launch/account-security-hold-runbook.md` 人工處理，沒有客服變更登入 Email 工具。後續：帳號層級猜碼鎖、過期碼清理、部署後作廢未確認的 Email 變更請求、客服變更登入 Email 工具 |

## A6. 第六批（2026-12-05，上線前審查改善類工作單 `docs/review-2026-12/workorders-2-improvements.md`）

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | WO-B2 | 畫面用語改成詞彙表用語並加入自動檢查 | 已完成 [#770](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/770)。後續：admin／billing／affiliates／LINE 設定頁的既有豁免、白名單外 `.ts`（如 `funnel-flow.ts`「Webinar 播放頁」）仍有舊詞 |
| 2 | WO-X2 | 觀看頁等候室倒數改成時:分:秒 | 已完成 [#771](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/771)。未驗證：瀏覽器實看 |
| 3 | WO-X1 | 就地新增商品必須選交付方式（決策：不預設，必選） | 已完成 [#774](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/774) |
| 4 | WO-B7 | 未儲存離開提醒 | 已完成 [#773](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/773) |
| 5 | WO-B3 | 「略過設定」改「稍後再填」並建預設專案 | 已完成 [#775](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/775) |
| 6 | WO-B8 | 複製連結與網址代稱說明 | 已完成 [#776](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/776)。後續：品牌／團隊設定的代稱自動帶入 |
| 7 | WO-B9 | 指標定義說明 | 已完成 [#777](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/777) |
| 8 | WO-B1 | 上線導引合併重複項、進度數字一致、首頁主按鈕 | 已完成 [#778](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/778)。後續：手機版面板預設展開可能太佔空間 |
| 9 | WO-B6 | 常青場開關放進建立精靈 | 已完成 [#779](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/779)。後續：從精靈建立時沒寫常青場稽核紀錄 |
| 10 | WO-B4 | 直播預覽改活動總覽 | 已完成 [#780](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/780) |
| 11 | WO-B5 | 追單三件套預設內容 | 已完成 [#781](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/781)。決策（代 owner）：之前買過的人仍會收到「看過沒買」，只算這場最早報名之後的購買 |
| 12 | WO-B10 | 寄送吞吐可調、每商家每日上限、白話失敗原因 | 已完成 [#783](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/783)。決策：每日上限預設只統計不擋；交易信一律寄、提醒信到上限略過、行銷信 80% 延後。後續：強制上限前先加 `(vendorId,status,sentAt)` 索引；調大批次前先在 staging 量測 |
| 13 | WO-D3 | 出席與觀看時間分析 | 已完成 [#782](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/782)。決策：少於 5 人不顯示觀看時間、小於 5 的分組合併、平均與中位數取整分鐘；殘餘風險已列入律師問題 L-6(8) |
| 14 | WO-D5 | 平台稽核紀錄查詢頁 | 已完成 [#784](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/784)。後續：少見寫法的電話（如 `0912.345.678`）在操作者篩選仍可能存原文；部分正常 id 被誤遮；`[vendorId, createdAt, id]` 索引；~~商家清單只列前 500 家~~（A9-04 已改為搜尋＋分頁） |
| 15 | WO-D1 | 報名、學員、訂單 CSV 匯出 | 已完成 [#785](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/785)。後續見 PR 描述（學員超過 1 萬無法匯出、訂單解密失敗未計數、電子發票匯出缺稽核與限流等） |
| 16 | WO-D4 | Resend 退信與投訴回寫 | 已完成 [#786](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/786)（含 `providerMessageId` 索引 migration）。決策：登入連結與 Email 驗證信不受停止寄送名單影響；Production 缺密鑰只警告不擋部署。需要 owner 設定密鑰才會生效（見 C 段）。後續：`email.failed`／`email.suppressed` 事件、回報早於寄送編號寫回的情況 |
| 17 | WO-D2 | 來源成效分析 | 已完成 [#788](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/788)。決策：出席欄「全有或全無」，任一來源出席或未出席少於 5 人就整欄不顯示（窮舉測試證明推不回個人） |
| 18 | D2 後續 | 報名時保存 UTM 連結參數 | 已完成 [#789](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/789)。決策：UTM 格式不符只丟掉參數，報名照常成功 |
| — | 偶發測試 | `buyer-support-access.db.test.ts` 併發發放客服權限偶發一筆被拒 | 已修 [#787](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/787)：根因是正式程式用 Serializable 造成同商家不同訂單互相中止（結帳 API 回 503），改 READ COMMITTED。`payment-webhooks.test.ts` 負載下 5 秒逾時仍待查 |

## A7. 第七批（2026-12-08，上線前審查剩餘的安全與資料工作單）

本批在私人期間逐項於本機驗證與獨立審查，2026-12-08 公開窗口一次送 CI 合併。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A7-05 | 買家客服頁狀態標籤改白話 | 已完成 [#794](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/794) |
| 2 | A7-09 | DB 測試偶發逾時（常青場測試改 createMany，覆蓋維持 150 人） | 已完成 [#795](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/795)。後續：其他偶發逾時仍待查 |
| 3 | A7-01 | R2 圖片上傳強化（SEC-07）：預簽簽入大小與型別、先傳 `uploads/` 再由伺服器複製到 `images/`、狀態機、每成員／每商家限流、清理、逾時 | 已完成 [#796](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/796)（已獨立審查）。2026-12-08 staging（55a2fa2c）r2 smoke run 47964963976 PASS（瀏覽器實際上傳、公開讀取、0 錯誤）；海報上傳未另外手動測。後續：全平台孤兒物件清理；R2 `uploads/` 生命週期規則見 C 段 |
| 4 | A7-02 | 公開報名防濫用（SEC-09）：蜜罐欄位、同信箱驗證信跨商家每小時 5 封／每天 20 封、每商家保底 1 封、商家可手動補寄一次 | 已完成 [#797](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/797)（已審查＋兩次複查；2 支 migration）。**Production 必須先 migrate 再部署程式**。後續：`platformRecipientHash` 保存期限、Turnstile、最短填寫時間 |
| 5 | A7-03 | 直播聊天訊息隱藏／取消隱藏，觀眾端同步移除 | 已完成 [#798](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/798)（已審查＋複查）。後續：MINOR-B 索引 |
| 6 | A7-06 | 觀眾入場 cookie 依場次區分、抽獎去重與匿名限流 | 已完成 [#799](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/799)（已審查＋複查）。後續：移除舊 cookie 相容、歷屆得主排除改用 token hash、個人資料 cookie 跨場共用 |
| 7 | A7-04 | 表單必須屬於專案；直播與表單專案一致 | 已完成 [#800](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/800)（已審查＋兩次複查）。staging 腳本需要已發布的「Stream Playback QA 專案」（已寫入 Stream 驗收前置條件）；後續 NIT-C／NIT-D／MINOR-D 已於 A10-04 處理 |
| 8 | A7-08 | 商家啟用里程碑（首次發布、完成導引時間）與平台管理頁 | 已完成 [#801](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/801)（已審查；migration `20261208121000`）。Production 先 migrate |
| 9 | A7-07 | 退役 `Vendor.passwordHash`（改成固定值並以 trigger／CHECK 鎖住） | 已完成 [#802](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/802)（已審查；migration `20261208122000`）。Production 先 migrate；舊雜湊仍存在既有備份。後續：之後另開 migration 刪除欄位 |
| — | staging migration | 發現 `staging-auto-deploy` 不會套用 migration，staging 落後 12-05 起 10 支 | 2026-12-08 已以 `staging-migrate` deploy（run 47965218832）全部套用；skill 已補步驟。~~後續：讓自動部署偵測到 pending migration 時失敗或自動套用~~ ✅ A8-01（#804）已完成 |
| — | 窗口流程 | CI 公開窗口改由 Claude 直接切換、不問 owner | 已完成 [#793](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/793) |

## A8. 第八批（2026-12-08，上線前審查與 A7 留下的後續）

owner 2026-12-08 指示「接下來自動製作到完成」。本批在本機驗證、高風險項獨立審查後，同日公開窗口一次送 CI 合併。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A8-01 | 測試站自動部署先套用 pending migration 再部署 | 已完成 [#804](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/804)（已審查）。2026-12-08 run 48016586946 實際套用 A8-05 的 migration，之後各次部署回 `No pending migrations to apply.`。未驗證：`resolve-rolled-back` 未對真資料庫跑過。後續：暫停自動 migrate 的變數、Prisma 套件獨立分組 |
| 2 | A8-05 | 寄送用量、稽核查詢、聊天隱藏 id 索引與增量隱藏清單（A7 MINOR-B） | 已完成 [#806](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/806)（3 支 `CONCURRENTLY` 索引 migration，已在 staging 套用）。未驗證：兩個分頁實際隱藏／取消隱藏、真實資料的 EXPLAIN。後續：穩定後刪除被取代的 `AuditLog_vendorId_createdAt_idx` |
| 3 | A8-03 | PayUni 退款先檢查可退性再呼叫；已退未記帳留下對帳事件與告警 | 已完成 [#807](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/807)（已審查）。未驗證：PayUni Sandbox 實際退款、退款頁瀏覽器 QA、Sentry 實際收到告警 |
| 4 | A8-06 | Email 一次性碼帳號層級猜碼鎖（15 分鐘 10 次鎖 1 小時、24 小時 20 次鎖 24 小時）與過期碼清理 | 已完成 [#809](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/809)（已審查＋複查）。後續：要嚴格「任意 24 小時」需改滑動窗口 |
| 5 | A8-08 | payment-webhooks DB 測試負載下逾時 | 已完成 [#805](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/805)。後續：`*.db.test.ts` 統一逾時設定 |
| 6 | A8-07 | 精靈建立常青場寫稽核紀錄；使用者可見舊用語改詞彙表用語（A7 MINOR-A 已由 #798 涵蓋） | 已完成 [#808](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/808)。未驗證：Playwright 名稱斷言未跑。後續：`admin/**`、`billing/**` 舊用語仍豁免 |
| 7 | A8-09 | 商家可永久刪除已封存且未使用的影片（R-20） | 已完成 [#812](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/812)（已審查）。**未驗證：真的 Cloudflare 刪除與 404 錯誤碼 10003**，上正式站前要在 staging 實測（見 C 段）。後續：卡在「刪除中」的排程重試、直播輸入本身的刪除、用量對帳 |
| 8 | A8-04 | 庫存不可為負（CHECK 兩段 migration）；已取消訂單收到付款改走售完退款流程 | 已完成 [#810](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/810)（已審查；migration `20261209102000`、`20261209102100`）。**Production 部署前先依 runbook §9 查負庫存，並先 migrate**。未驗證：PayUni Sandbox「已取消訂單收到付款」、瀏覽器 QA。後續：日後做「取消訂單」時要一併釋放庫存、折扣碼與加購抵扣；`draft` 訂單收到付款 |
| 9 | A8-02 | 限流服務（Upstash）故障時改用記憶體備援並告警（R-14）；重設密碼等高風險動作改回 503 | 已完成 [#811](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/811)（已審查＋複查）。未驗證：staging 故障演練（見 C 段）。後續：preflight 顯示備援狀態、放寬同時在線人數時重估記憶體容量 |

## A9. 第九批（2026-12-09，先前各批留下、不需 owner 的後續）

owner 2026-12-09 指示「繼續做下一批」。本批在本機驗證、高風險項獨立審查＋複查後，同日公開窗口一次送 CI 合併。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A9-02 | 客服變更登入 Email 工具（兩位平台管理員核准、有爭議帳號一律拒絕、生效時撤銷 session 與 LINE 登入）；作廢 #772 之前的 Email 變更請求 | 已完成 [#814](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/814)（已審查＋兩次複查；migration `20261210101000`、`20261210101100`，staging 已套用）。主對話決定：MAJOR 改成兩人核准。未驗證：瀏覽器、實際寄信。後續：申請到核准的最短等待、`mfaRemovedAt` 欄位 |
| 2 | A9-01 | 售完工作以「已在金流後台全額退款」結案時記全額退款（費用全退商家，與 PayUni 退款按鈕一致）；有未結售完退款時擋月結鎖定；舊方式結案的唯讀偵測腳本 | 已完成 [#815](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/815)（已審查＋複查）。主對話決定：維持 D-32（退款記在結案當月、之後月結扣回），鎖定檢查只保證扣回、不保證不先撥款。未驗證：PayUni Sandbox 後台退款會不會送通知及金額。後續：舊方式結案資料的補記（需 owner 授權）、`domain-workflows.md` 退款搜尋段落 |
| 3 | A9-03 | 學員匯出分批串流（不再限 1 萬人）、訂單解密失敗計數、電子發票匯出補稽核與限流 | 已完成 [#816](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/816)。後續：訂單與名單匯出 1 萬筆上限是否放寬、大量時背景產檔（需決定） |
| 4 | A9-04 | 稽核頁：電話少見寫法遮罩、系統 id 不誤遮、商家清單可搜尋分頁 | 已完成 [#817](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/817)。索引已由 #806 涵蓋，未新增 |
| 5 | A9-05 | Resend `email.failed`／`email.suppressed` 事件；回報早於寄送編號寫回時回 503 讓 Resend 重送 | 已完成 [#818](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/818)。需在 Resend 後台加訂這兩個事件（見 C 段） |
| 6 | A9-06 | 卡在「刪除中」的影片每日自動重試（退避、6 次上限、與商家手動重試共用租約） | 已完成 [#820](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/820)（已審查＋複查；migration `20261210105000`）。需部署新版排程 Worker 才會在 Production 執行（見 C 段）。後續：用盡時主動通知商家（需決定） |
| 7 | A9-07 | DB 測試逾時統一 30 秒；preflight 顯示限流備援狀態；品牌與團隊網址代稱自動帶入；手機版上線導引預設收合（收合時仍有「繼續」連結） | 已完成 [#819](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/819)。未驗證：真實手機瀏覽器 |

## A10. 第十批（2026-12-09，先前各批留下的小後續與上線準備）

owner 2026-12-09 指示「繼續第十批，其他能自動的都處理」，並決定：法務不必看太重，以產品實際行為為準；商家同意後寄一份同意書副本到信箱。高風險項獨立審查＋複查後，同日公開窗口送 CI。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A10-01 | 客服變更登入 Email：申請後至少 30 分鐘才能核准（程式＋DB CHECK）；新欄位 `User.mfaRemovedAt`（刪除 MFA factor 的 trigger 寫入）；等待清單顯示通知狀態並遮蔽全形 Email | 已完成 [#822](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/822)（已審查＋複查；migration `20261211100000`，staging 已套用）。未驗證：瀏覽器、實際寄信。部署期間不要使用這個工具。後續：`verifiedBy` CHECK |
| 2 | A10-02 | Email 一次性碼 24 小時 20 次改成滑動窗口（新表 `AccountEmailCodeFailure`）；抽獎額度退回只允許抽獎 scope | 已完成 [#823](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/823)（已審查；migration `20261211101000`）。部署當下舊計數歸零一次（最多多 19 次嘗試，已接受） |
| 3 | A10-03 | 停止讀取舊的共用入場 cookie；歷屆得主改以入場憑證或已驗證報名辨識排除 | 已完成 [#824](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/824)（已審查）。正式站第一次部署要避開進行中的直播（runbook S7 已加）。已知限制：未報名觀眾換裝置即為新身分（Studio 已說明）。後續「同場兩輪同時開獎的錯誤訊息」已由 A11-02、A15-02、A16-05 處理（2026-12-24 重新查證） |
| 4 | A10-04 | 封存專案提示改白話；staging 播放診斷不限前 100 筆（MINOR-D、MINOR-B' 已在 master） | 已完成 [#825](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/825) |
| 5 | A10-05 | `admin/**`、`billing/**` 畫面改用詞彙表用語並納入自動檢查 | 已完成 [#826](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/826)。後續：payable、void 等未列入詞彙表的工程用語 |
| 6 | A10-06 | 偶發失敗測試：隨機 id 剛好像電話或含 `912`、e2e 冷啟動 | 已完成 [#827](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/827)。後續：Playwright CI reporter 輸出失敗的檔名 |
| 7 | A10-07 | 同意封測協議後寄副本（版本、時間、全文）；註冊條款在信箱驗證後寄版本與連結；失敗由 email 排程補寄；協議第 5 條改成與實際一致，版本 `beta-2026.12.09` | PR [#828](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/828)（已審查＋複查；migration `20261211103000`）；合併狀態見 `.claude/ci-batch/state.md`。Production 要先 migrate 再部署。未驗證：真實信件外觀。條文未經律師審閱（owner 決定） |
| 8 | A10-08 | 影片自動刪除重試用盡後，影片列表提示商家並回報一次 error 告警 | 已完成 [#829](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/829)。後續：要不要寄 Email |
| 9 | A10-09 | 正式站排程 Worker 設定（`[env.production]`）與停擺告警（heartbeat ping） | 已完成 [#830](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/830)。只有設定與文件，尚未部署（見 C 段）。`webhook-retry` 是否排入要看 B03-07 gate |

## A11. 第十一批（2026-12-12，上線演練與小後續）

owner 2026-12-11「開始第十一批」。高風險項獨立審查（A11-01 含複查），同一公開窗口送 CI 並在 staging 實際演練。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A11-01 | 測試站上線流程演練（審查 R-03）：`staging-release-rehearsal.yml`（備份→隔離還原比對→migrate→部署→程式回滾與切回，中途取消會自動切回）＋ `docs/runbooks/release-rehearsal.md` | 已完成 [#833](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/833)（已審查＋複查）。2026-12-12 run 48857010377 全部 PASS：PG 17、179 表／3,502 列一致、回滾 4.9 秒、切回 1.1 秒。未驗證：回滾目標是同一個 commit（舊程式配新 schema 沒驗到）、取消 run 時的自動切回只有測試。後續：正式站部署／回滾 workflow、正式備份排程 |
| 2 | A11-02 | 新的 Email 變更請求必須記錄驗證方式（DB CHECK，舊列豁免）；同場兩輪同時開獎自動重試 3 次，仍失敗顯示白話訊息 | 已完成 [#832](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/832)（已審查；migration `20261212100000`，staging 已套用） |
| 3 | A11-03 | 後台與帳務頁狀態改白話（payable、void、paid 等列入詞彙表）；CI 失敗列出測試檔與行號；建置失敗顯示錯誤（遮掉密鑰行）；瀏覽器實測發現的英文標題與手機溢出 | 已完成 [#835](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/835)。後續：`affiliates/[id]` 佣金原始狀態、Reference／Gross 等英文欄位標籤 |
| 4 | A11-04 | `domain-workflows.md` 補退款搜尋與處理中退款清單 | 已完成 [#834](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/834) |
| 5 | A11-05 | 第十批功能本機瀏覽器實測（客服改 Email 等待、同意書副本信、影片刪除提示、後台用語、手機版） | 已完成（報告與截圖在本機 `docs/review-2026-12/a11-05-*`，不進 repo）。全部通過，5 個低嚴重度發現已在 A11-03 修掉 2 個（另 2 個為既定例外或資訊）。未驗證：staging、真實信箱、真實 Safari |

## A12. 第十二批（2026-12-12，正式站上線工具與測試站實測）

owner 2026-12-12「開始第十二批」。高風險項獨立審查（A12-01、A12-05 含複查），同一公開窗口送 CI 並在 staging 實測。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A12-01 | 正式站部署與回滾 workflow（`production-deploy.yml`、`production-rollback.yml`，兩段 owner 核准；可跳過或執行 migration）、正式備份排程（`production-backup.yml`，預設關閉）、`docs/runbooks/production-deploy-rollback.md` | 已完成 [#837](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/837)（已審查＋複查）。未驗證：沒有對正式站實際執行（需 owner 設定環境密鑰與核准，見 C 段） |
| 2 | A12-02 | 測試站壓力測試 workflow（`staging-load-test.yml`）與 runbook | 已完成 [#838](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/838)（已審查）。2026-12-12 run 48912973683（觀眾 50、結帳 10、3 分鐘）：功能全部正常（50 人入場、10 筆拿到付款頁、0 次限流），但結論 FAIL：p95 延遲超標（入場 3.5 秒、互動更新 2.3 秒、觀看分鐘回報 6 秒、提問 3.4 秒）、入場 5 次 500（1.47%，測試站紀錄已過保留期查不到原因）。測試站是 Vercel Hobby＋Supabase 免費方案，延遲不代表正式站；正式站升級後要再測 |
| 3 | A12-03 | 測試站瀏覽器檢查加第十、十一批商家頁（`checks=merchant_a10`） | 已完成 [#839](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/839)。首次實測發現影片庫與方案頁有英文，由 A12-07 處理 |
| 4 | A12-04 | 佣金狀態、Reference／Gross 等英文欄位與付款服務名稱改白話 | 已完成 [#840](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/840) |
| 5 | A12-05 | 觀眾入場續期暫時失敗時不中斷播放（前端撐到伺服器到期前）、續期限流改以入場憑證計並加每 IP（600）與每 IP＋直播（480）上限、500 寫監控 | 已完成 [#841](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/841)（已審查＋複查）。後續：限流上限等正式規格壓測後調整；長時間資料庫故障時監控事件節流（審查 NIT-2） |
| 6 | A12-06 | 測試站瀏覽器檢查被新版封測協議擋住：發 session 前替合成商家補記同意 | 已完成 [#842](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/842)（已審查）。2026-12-12 run 48919577014 基本檢查 PASS |
| 7 | A12-07 | 影片庫與方案頁的英文（A12-03 實測發現）：「Cloudflare Stream」改「Cloudflare 影片服務」；影片標題與方案名稱（商家輸入或品牌名）標為商家內容，檢查時略過 | 已完成 [#843](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/843)。後續（產品決定）：方案名稱 Starter／Growth 等要不要改中文 |
| 8 | A12-08 | 瀏覽器檢查讀標題時仍會讀到已隱藏的商家內容（隱藏元素回傳原文），改在選取時直接排除 | 已完成 [#844](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/844)。2026-12-12 run 48929963207 `checks=merchant_a10` PASS |

## A13. 第十三批（2026-12-12，測試站實測與小後續）

owner 2026-12-12「要」（第十三批）。高風險項獨立審查，同一公開窗口送 CI 並在 staging 實測。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A13-01 | 上線演練可回滾到較舊的 commit（驗證舊程式配新 schema，A11-01 未驗證項） | 已完成 [#849](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/849)（已審查＋複查）。2026-12-13 run 49009491174 PASS：回滾目標 bbf239e4（#851，A13-03 兩支 migration 之前），中間 2 支登記為相容；舊程式在新 schema 健康檢查通過；回滾 25.2 秒、切回 1.5 秒；備份還原 179 表／3,532 列一致。後續：偵測盲點（REVOKE、FORCE RLS、CREATE POLICY、新表 RESTRICT 指向既有表，審查複查 MINOR-1）|
| 2 | A13-02 | staging 影片永久刪除實測（Cloudflare 已刪除 uid 的 404／10003，A8-09 未驗證項） | 已完成 [#850](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/850)（已審查＋複查）。2026-12-13 run 49003788187 PASS：已刪除的 uid 讀取與再刪除都回 404＋10003、程式判為已不存在；錯誤帳號回 403＋10000、判為錯誤；成功刪除回 200 空 body、判為已刪除；測試影片已清除 |
| 3 | A13-03 | 寄信用量與稽核查詢索引；移除被取代的稽核索引（WO-B10、WO-D5、A8-05 後續） | 已完成 [#848](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/848)（已審查）。前兩個索引 A8-05 已加；本次以 preflight＋`DROP INDEX CONCURRENTLY` 刪除舊稽核索引，staging 已套用（migration `20261212130000`、`20261212130100`）。**Production：部署前唯讀確認新索引 `indisvalid`；drop 失敗需 owner 手動 resolve** |
| 4 | A13-04 | 觀眾入場錯誤監控節流（A12-05 NIT-2）；壓測腳本改讀 `retryable` 並輸出可查紀錄的資訊 | 已完成 [#845](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/845) |
| 5 | A13-05 | 稽核紀錄電話遮蔽補齊、id 不誤遮、商家清單上限（WO-D5 後續） | 已完成 [#846](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/846)（含修正偶發失敗的稽核 DB 測試） |
| 6 | A13-06 | 查證「尚未判斷」F-059、F-015、F-137、F-148 | 已完成（報告在本機 `docs/review-2026-12/a13-06-open-questions.md`）。F-015（快取不會串到別人、發布後即更新）、F-148 結案；F-137 權限面無問題，剩 CI 重複執行與 DB 併發測試覆蓋率門檻未生效（A13-08）；F-059 需 owner 決定（掛 D-37，見 C 段）；新發現 N-1～N-3 |
| 7 | A13-07 | staging 重跑壓測並當場查紀錄；觀眾熱路徑延遲分析與改善 | 已完成 [#852](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/852)（已審查）＋ A13-09。本機模擬觀看分鐘回報 p95 9.7 秒 → 0.74 秒。2026-12-13 staging 重跑壓測 run 49008363389（50 觀眾、10 結帳）：功能全部正常、**500 由 5 次降為 0**；入場 7 次為可重試的 503（預期行為）；仍 FAIL（p95 入場 4.3 秒、互動更新 2.4 秒、觀看分鐘 4.35 秒、提問 4.8 秒、取號 3.9 秒；連 p50 都 1～2 秒，請求經 iad1 轉 hnd1，判斷以測試站免費方案與跨區往返為主）。Vercel 查不到程式錯誤紀錄（錯誤走 Sentry）。後續：提問的忙碌 503 缺 `retryable` 被歸為 server_error；首次入場 Serializable 同時湧入衝突（需設計決定）；續期 3 次 Upstash 合併；正式規格再壓測（C-26） |
| 8 | A13-08 | workflow checkout 加 `persist-credentials: false`（N-3）；`test:db:concurrency` 啟用覆蓋率門檻（F-137 剩餘，不得調低門檻） | 部分完成 [#847](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/847)：checkout 已設 `persist-credentials: false`。覆蓋率門檻未做：加覆蓋率後全套 DB 測試本機跑超過 50 分鐘仍未完成，遠超 CI 該步驟 20 分鐘上限；後續要先在 CI 量基準，再決定拆獨立 job 或只在 master push 跑 |
| 9 | A13-09 | 觀眾熱路徑遇到連線池忙碌（Prisma P2028／P2024）改回可重試 503，不再當 500 | 已完成 [#853](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/853) |

## A14. 第十四批（2026-12-14，A13 留下的後續與小改善）

owner 2026-12-14「要」（第十四批）。高風險項獨立審查，同一公開窗口送 CI 並在 staging 實測。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A14-01 | 觀眾端忙碌 503 一律帶 `retryable: true` 與 `Retry-After`（含提問），壓測不再誤算成伺服器錯誤；提問畫面提示問題還在 | 已完成，隨 [#856](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/856) 合併（原 PR #855 關閉） |
| 2 | A14-02 | 觀眾入場續期的三個限流合併成一次 Upstash 往返（`checkRateLimits`，嚴格驗證回應） | 已完成 [#856](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/856)（已審查）。staging 壓測 `rateLimitProviderUnavailable` 為 0。後續：staging 上 Upstash 多 key EVAL 的獨立確認 |
| 3 | A14-03 | 首次入場同時湧入衝突的設計 | 已完成設計（本機 `docs/review-2026-12/a14-03-admission-design.md`，建議方案 B），實作為 A14-08 |
| 4 | A14-04 | 回滾相容檢查補偵測：REVOKE、FORCE RLS、POLICY、非 CASCADE 外鍵、SET DEFAULT、停用觸發器、動態 SQL 等 | 已完成 [#857](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/857)（已審查＋複查）。後續：ON UPDATE 偵測（複查 MINOR-5） |
| 5 | A14-05 | DB 覆蓋率獨立 workflow（只在 master push／手動，先只量測）、DB 測試逾時集中設定、Playwright 失敗清單寫入摘要 | 已完成 [#858](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/858)。後續：看第一次 `DB coverage` run 的基準再設 `DB_COVERAGE_MIN_*` 並關閉量測模式（不得調低） |
| 6 | A14-06 | 訂單匯出上限 20 萬筆、報名名單 50 萬筆，改 keyset 分批串流；兩個索引 migration（`20261214100000`、`20261214100100`） | 已完成，隨 [#861](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/861) 合併（已審查；原 PR #859 關閉）。查詢計畫測試確認走新索引。後續：每商家同時匯出數上限；staging 大檔與中途失敗實測 |
| 7 | A14-07 | 手機版上線導引預設收合；建立專案時網址代稱跟著名稱自動帶入 | 已完成 [#860](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/860)。後續：staging 375px 實際畫面確認 |
| 8 | A14-08 | 首次入場改成每場排隊進場（Read Committed＋`pg_advisory_xact_lock`、每場記憶體佇列 2 秒／100 人、忙碌監控 `live_admission_seat_lock_busy`） | 已完成 [#861](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/861)（已審查＋複查）。後續：C-26 前處理租約交接（複查 MINOR-A）；NIT-A/B/C；續期讀取並行（NIT-3） |

**2026-12-14 staging 實測（master 0720e673）：**
- 壓測 run 49206871400 FAIL：13 次 500 集中在 03:46:27～28 同一秒、橫跨四個端點（pdx1／sfo1），Vercel 查不到紀錄，判斷為一次性的平台或連線瞬斷。立刻重跑 run 49207861306：3,023 次請求 **0 次 500**，跑滿全程；仍 FAIL 在 p95（入場 3.45 秒、觀看分鐘 4.0 秒、提問 2.8 秒）與入場 5 次忙碌 503 被算進 `SERVER_ERRORS_live-admission`。後續：查壓測腳本為何把帶 `retryable` 的入場忙碌 503 算進伺服器錯誤門檻；正式規格再壓測（C-26）
- 上線演練 run 49209030596 PASS：回滾目標 323a9e9a（A14-06 兩支 migration 之前），舊程式在新 schema 通過；回滾 15.1 秒、切回 1.2 秒
- 瀏覽器 smoke（core）run 49209834195 PASS（演練後的新部署 host，lineage VERIFIED）

## A15. 第十五批（2026-12-15，A14 留下的後續）

owner 2026-12-15「要」（第十五批）。高風險項獨立審查，同一公開窗口送 CI 並在 staging 實測。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A15-01 | 壓測腳本：帶 `retryable` 的忙碌 503 不再算伺服器錯誤，另設 `temporarily_unavailable` 比例門檻 2%（整體與每端點） | 已完成 [#865](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/865)。staging 壓測忙碌 503 為 0，門檻未觸發 |
| 2 | A15-02 | 同一場直播的抽獎以 `pg_advisory_xact_lock`（`live-lucky-draw:<vendorId>:<liveId>`）排隊；P2028／P2024 回「請稍等再按一次」；修掉偶發失敗的併發測試 | 已完成 [#866](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/866)（已審查，MINOR-1/2、NIT-1/3 已修）。後續：同場連續 4 輪以上的上限情境 |
| 3 | A15-03 | 每商家同時最多 2 個個資匯出（Upstash sorted-set 租約 330 秒、請求中斷即釋放、HEAD 回 405） | 已完成 [#867](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/867)（已審查＋複查）。**未在 staging 實測**（需要商家登入）：同時三個匯出第三個回 429、下載前關分頁立即釋放、無 `rate-limit-provider-unavailable` 告警、大檔與中途失敗。後續：複查 MINOR-A（Vercel `supportsCancellation` 是否讓中斷訊號真的送到）與 NIT |
| 4 | A15-04 | 首次入場排隊：租約 7 秒逾時自動交棒、斷線離隊、快速路徑不開交易 | 已完成，隨 [#869](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/869) 合併（已審查；原 PR #868 關閉）。已知：本機 Docker 時鐘倒退會讓 lock-timeout DB 測試偶發失敗（master 同樣），CI 通過 |
| 5 | A15-05 | 回滾相容檢查補 ON UPDATE 外鍵（`FOREIGN_KEY_NO_UPDATE_CASCADE`） | 已完成 [#869](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/869) |
| 6 | A15-09 | DB 覆蓋率門檻：依基準設 repo variables `DB_COVERAGE_MIN_*`（statements 57.2、branches 54.8、functions 63.3、lines 61.2） | 已完成（設定，無 PR）。後續：關閉 `DB_COVERAGE_MEASURE_ONLY` 量測模式（A16-03 已改為 `DB_COVERAGE_GATE=summary`：Vitest 全域門檻跳過，只用 repo variables 當門檻；四個 variables 全沒設時 workflow 會失敗並說明，門檻只能往上調） |
| — | A14-07 | 手機 375px 實際畫面 | ✅ A16-01 staging run 49415958960 PASS |

**2026-12-15 staging 實測（master 9c690077）：**
- 壓測 run 49345028739：2,795 次請求 **0 次 500、0 次忙碌 503**；仍 FAIL 在 p95（入場 3.8 秒、提問 3.9 秒、觀看分鐘 3.8 秒、播放來源 2.8 秒、即時更新 2.15 秒）。正式規格再壓測（C-26）
- 上線演練 run 49347402847 PASS：回滾目標 37cfeeb1（A14 完成點），舊程式在新 schema 通過；回滾 15.3 秒、切回 11.5 秒
- 瀏覽器 smoke（core）run 49349040093 PASS（演練後的新部署 host）
- 每週安全稽核 12-14 排程因倉庫私人（CI 額度 0）沒跑起來；窗口內重跑 run 49345122915 PASS

## A16. 第十六批（2026-12-15，A15 留下的後續）

owner 2026-12-15「要」（第十六批）。高風險項獨立審查，同一公開窗口送 CI 並在 staging 實測。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A16-01 | staging 瀏覽器 smoke 新增 `checks=merchant_a16`：手機 375px（上線導引預設收合、網址代稱自動帶入、無水平溢出）與個資匯出同時上限（第 3 個 429、中斷後釋放） | 已完成 [#871](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/871)。staging run 49415958960：手機 375px **PASS**（A14-07 實測完成）；匯出同時上限**未能驗證**（QA 商家報名名單太少，3 個請求都在 1 個串流結束前完成，`SLOTS_NOT_HELD`）。後續：QA 商家補足大量合成報名資料（需 staging 合成資料寫入），再跑 merchant_a16 驗 A15-03 複查 MINOR-A |
| 2 | A16-02 | 個資匯出名額收尾（A15-03 複查 NIT-A～F）：330 秒保底釋放、無 body 立即釋放、HEAD 405／OPTIONS 204、`after()` 失敗告警一次 | 已完成 [#872](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/872)（已審查，NIT-1～3 已修） |
| 3 | A16-03 | DB 覆蓋率門檻正式生效（`DB_COVERAGE_GATE=summary`，只用 repo variables，未設時失敗）；上線前檢查早已顯示限流備援狀態（`/api/admin/preflight`，A8-02 後續結案） | 已完成 [#873](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/873)。master 第一次 gate 模式 run 通過 |
| 4 | A16-04 | 首次入場 DB 測試去偶發與診斷（時鐘回跳偵測重跑、失敗印錯誤碼）；續期讀取評估後不並行（同交易單一連線，效益 <0.5ms） | 已完成 [#874](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/874)（已審查，MINOR-1 與 NIT-1～5 已修）。已知：本機 20 次對 20 次統計不顯著；「續期 6 個 503」原因未明，現在失敗會印出原因 |
| 5 | A16-05 | 抽獎等鎖最多 3 秒（`SET LOCAL lock_timeout`）、等鎖逾時與查詢取消分開監控；補同時 4～6 輪 DB 測試 | 已完成 [#875](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/875)（已審查，MINOR-1/2、NIT-1～3 已修；CI 第一次因 runner 連線池只有 5 條失敗，測試改用獨立 16 連線的 client 後通過）。後續：同時 4 輪以上要全部成功需提高重試次數或不計等鎖失敗的嘗試（改核心重試邏輯，待評估） |

**2026-12-15 staging 實測（master 7606b9cf）：**
- 壓測 run 49412267636：3,002 次請求 **0 次 500**；入場忙碌 503 4/336（1.2%，低於 2% 門檻）；仍 FAIL 在 p95（入場 3.75 秒、觀看分鐘 4.0 秒、提問 3.4 秒、播放來源 2.2 秒、即時更新 2.1 秒）。正式規格再壓測（C-26）
- 上線演練 run 49414134395 PASS：回滾目標 dff0dece；回滾 15.4 秒、切回 24.6 秒
- 瀏覽器 smoke core run 49415552719 PASS；merchant_a16 run 49415958960 PASS（手機 PASS、匯出上限未能驗證）

## A17. 第十七批（2026-12-16～12-20，收款修正、平台推薦與 owner 手動項目）

12-16～12-19 的公開窗口合併 #877～#892；高風險項皆經獨立審查。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A17-01 | 正式站部署／回滾／migration／備份限定觸發帳號＋確認字串（C-27 N-1 (c)） | 已完成 [#881](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/881)。repository variable `PRODUCTION_DEPLOY_ALLOWED_ACTORS` 已存在，內容由 owner 確認只有自己的帳號 |
| 2 | A17-02 | 封測協議副本信改摘要＋版本全文連結 | 已完成 [#882](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/882)；12-19 測試信送達 |
| 3 | A17-03 | 驗證信／重設信／歡迎頁提醒查看垃圾郵件匣 | 已完成 [#884](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/884)、[#890](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/890)。Gmail 偶發擋信原因未確認，正式寄件網域見 C 段 O-29 |
| 4 | A17-04 | 佣金 0 元不建佣金列（C4-1） | 已完成 [#885](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/885) |
| 5 | A17-05 | 直播報名專案只在商品屬於該專案時記入訂單（F1） | 已完成 [#886](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/886) |
| 6 | A17-06 | 重試用盡的已付款通知自動補入帳、財務手動重新入帳（F-5）與競爭結果修正 | 已完成 [#887](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/887)、[#891](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/891) |
| 7 | A17-07 | 課程付款講師或推廣者不符時講師全拿（R1／R2） | 已完成 [#888](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/888) |
| 8 | A17-08 | 關閉團隊上線佣金（D-35） | 已完成 [#889](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/889) |
| 9 | A17-09 | 自助平台推薦頁 `/referrals`（migration `selfServeOwnerUserId`） | 已完成 [#892](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/892)；staging e92a2775 已用 owner 帳號實測。R-2（被推薦商家清單）與 R-4 已由 A19-06 處理 |
| 10 | A17-10 | 平台推薦續費佣金＋修 R-1（換方案時歸因掉失） | 已移到 A18-05 合併；「只停一家商家推薦佣金」的管理員工具見 A18-06 |
| 11 | A17-11 | 視覺改版第一批、直播列表依專案篩選 | 已完成 [#877](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/877)、[#879](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/879)、[#880](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/880) |

## A18. 第十八批（2026-12-23，上線複查與修正）

來源：`/loop 目前已經可以上線了嗎？` 的上線複查（表 A：A1～A8）與付款關卡簽核（`docs/review-2026-12/g0-payment-gates-signoff-20261223.md`）。高風險項皆經獨立審查；審查報告在本機 `docs/review-2026-12/a17-*.md`（檔名沿用 a17 前綴）。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A18-01 | 上線文件更正（複查 A1～A4、B8、B9）：切換手冊、環境變數清單 K 節、回滾說法、`uptime-monitoring.md`、`staging-backup-recovery.yml` 標 RETIRED | [#900](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/900) |
| 2 | A18-02 | 付款關卡 G-0.2／G-0.3 獨立簽核；正式站必須排 `webhook-retry`；Sentry 規則改五個付款 fingerprint | [#900](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/900)（文件）。簽核為唯讀審查，沒有重跑測試 |
| 3 | A18-03 | 月費帳單 7 天繳費期限、延後開立從建立日起算（複查 A6） | [#896](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/896)。已知限制：`dueAt` 存 UTC 00:00，見 `docs/domain-workflows.md` |
| 4 | A18-04 | 平台作廢已鎖定推廣佣金時重算待出款（複查 A7、PAY-07）；拒付未結不可作廢；總覽頁錯誤訊息；退款記帳死結重試 | [#897](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/897) |
| 5 | A18-05 | 平台推薦續費佣金＋修 R-1（原 A17-10） | [#895](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/895)。正式站部署前要再跑一次唯讀前置 SQL（需 owner 授權） |
| 6 | A18-06 | 只停一家被推薦商家的推薦佣金（複查 A8；migration `20261223100000_platform_referral_vendor_stop`） | [#899](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/899)。先套 migration 再部署程式 |
| 7 | A18-07 | 已付款通知等待重試時不釋放庫存保留（簽核 MINOR-1）＋ PayUni 形狀的售完 DB 測試（MINOR-4） | [#898](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/898)。`webhook-retry` 回應多 `inventory.heldForPaidWebhook` |
| 8 | A18-08 | Dependabot：production 6 項、development 4 項 | #893、#894 |

驗證：七個 PR 的 PR CI 與 merge queue CI 都通過（#897 第一次 PR CI 在 `next build` 的頁面型別檢查失敗：`src/app/admin/billing/dashboard/page.tsx` 的 props 參數有預設值，`38df37a9` 拿掉後通過；#893、#894 顯示的失敗是 12-21 倉庫私人時沒跑成的紀錄，重跑通過）。staging 自動部署五次都成功（`3da1aadc`、`3f6cfd41`、`aa23c2ee`、`9b40b6b6`、`b8819752`）；`migrate` job 套用了 `20261220100000_platform_referral_renewal_commission` 與 `20261223100000_platform_referral_vendor_stop`。`/api/health`：commitSha `b8819752`、database ok。`staging-browser-smoke.yml`（core、fixed_alias，run 51235307969）PASS。`scheduled-jobs.yml` 手動跑 `webhook-retry` 兩次（`9b40b6b6`、`b8819752`）：http 200、outcome ok、exhausted 0。

未驗證：三個改到的畫面（月費帳單期限、財務總覽錯誤訊息、只停一家推薦佣金區塊）沒有在瀏覽器實際看過（owner 的 staging 帳號是商家身分，帳單模組在封測期間隱藏）；`webhook-retry` 回應的 `inventory.heldForPaidWebhook`／`holdBacklog` 沒有直接看到（runner 只印計數）；`inventory_hold_backlog` 告警是否進 Sentry；獨立審查皆為唯讀、沒有重跑測試；release rehearsal 與 load test 這次沒跑。

後續的處理結果（2026-12-24，見 A19、A20）：

- 已完成：B1（A19-01）、B2（A19-02）、B4 與 `env.ts` 訊息（A19-04）、B6（A20-02）、B10（A20-01）、簽核 MINOR-2（A20-06）、A18-03（A19-06）、A18-04 的卡住出款／0 元結案／稽核同交易／Prisma 衝突重試（A19-03、A20-04）、A18-06 的 200 筆清單（A19-06）、A18-07 的期限檢查與積壓告警（A19-05）。
- 不做：A18-07 的 `InventoryReservation (status, expiresAt, id)` 索引（量測後效益小於結帳寫入成本，A19-05）；「等待已付款通知的列不開交易」（交易內先檢查 paid 有保護作用）；`PaymentTransaction` 伺服器入帳時間欄位（只影響「停止後又恢復推薦、且用恢復前的舊結帳付款」，不值得上線前動付款主表）。
- B7 Sentry `Invalid forward reference`：查過，設 `deploymentId` 擋不住（比對發生在解碼之後），沒有改程式。成因未證實；要處理的話由 owner 在 Vercel 開 Skew Protection 後觀察。
- 等 owner 或會計師：B3 月結 UTC 切月；平台在商家轉帳後才作廢佣金時要不要通知商家；已付出佣金的追回流程。

## A19. 第十九批（2026-12-24，第十八批留下的後續）

來源：A18 的後續清單與上線複查表 B。動到付款、佣金、庫存的都經過獨立審查，報告在本機 `docs/review-2026-12/a19-*.md`。這一批沒有 migration。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A19-01 | 訂單逾期後先確認付款結果，不引導買家重複付款（PAY-09） | 已完成 [#908](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/908)（已審查＋複查）。沒有付款證據時仍靠買家聲明未付款 |
| 2 | A19-02 | 課程訂單的推廣佣金比例以結帳當下為準（PAY-10） | 已完成 [#905](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/905)（已審查） |
| 3 | A19-03 | 作廢後的拒付不再卡住出款；0 元待出款自動結案 | 已完成 [#906](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/906)（已審查＋複查） |
| 4 | A19-04 | 移除已撤回的 picomatch 例外與退役的備份還原 workflow；更正限流訊息 | 已完成 [#904](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/904)。`scripts/staging-backup-recovery.mjs` 已沒有流程呼叫，要先把白名單檢查搬出來才能刪 |
| 5 | A19-05 | 庫存釋放期限、積壓告警分類去重、付款通知稽核上限 | 已完成 [#909](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/909)（已審查）。Sentry 規則要用 tag `source=webhook_retry`，不要用訊息完全相等 |
| 6 | A19-06 | 月費帳單期限到台灣時間當日結束；被推薦商家清單可搜尋分頁；舊免費方案歸因不再擋推薦 | 已完成 [#907](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/907)（已審查） |

另外在同一個公開窗口合併：正式站備份的新公鑰 [#901](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/901)、限流 key 加環境區段 [#902](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/902)、客服聯絡信箱改用平台網域 [#903](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/903)。

## A20. 第二十批（2026-12-24，A19 審查與實看留下的後續）

報告在本機 `docs/review-2026-12/a20-*.md`。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A20-01 | 公開報名表加 Turnstile 真人驗證；沒通過時改走嚴格額度，不直接拒絕 | 已完成 [#911](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/911)（已審查）。沒設金鑰時行為不變；設好後要用手機從 LINE 實際報名一筆驗收（O-26） |
| 2 | A20-02 | 互動腳本內建範本拿掉「限量」「不補貨」「直播限定」等無法保證的說法 | 已完成 [#910](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/910) |
| 3 | A20-03 | 商家方案結帳失敗後保留推薦歸因 | 已完成 [#912](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/912)（已審查） |
| 4 | A20-04 | 遲到佣金併入下一個未鎖定月份；舊作廢佣金不擋結案；0% 推廣者對帳不再誤報；標記出款遇衝突自動重試 | 已完成 [#914](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/914)（已審查） |
| 5 | A20-06 | 重複付款後續：逾期或可能已付款時不再交出舊付款表單、加購已結束的說明、找回訂單填錯時的下一步 | 已完成 [#916](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/916)（已審查） |
| 6 | A20-07 | 平台財務可搜尋全部聯盟佣金並作廢；全站會先確認的送出按鈕在頁面就緒前停用 | 已完成 [#913](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/913)（已審查） |
| 7 | A20-08 | 本機瀏覽器實看第十九、二十批畫面（合成資料） | 已完成。看到的問題由 A20-10 修正，已合併 [#918](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/918) |
| 8 | A20-09 | 推薦後續：舊分頁沿用舊推薦人、接手推薦時的平台稽核、自助推薦碼清單 200 筆上限 | 沒有單獨做，併入 A21-10：舊分頁送出時重新確認、點擊占用與釋放規則、接手點擊時寫平台稽核；推薦碼清單改用可搜尋分頁的平台推薦人頁 |
| 9 | A20-11 | 月結鎖定後才確認的付款併入下一個未鎖定月份撥給商家（原本不會進任何一期） | 已完成 [#917](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/917)（已審查＋複查；兩支 migration，第二支 CONCURRENTLY） |
| 10 | A20-12 | CI 的 PostgreSQL 整套測試拆成兩段平行跑（原本貼近 20 分鐘上限） | 已完成 [#915](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/915) |

驗證：合併後 staging 自動部署與 migration 成功，browser smoke（core、merchant_a10）通過。

後續：除「PayUni 付款失敗後原頁能否再付成功」（用 Sandbox 失敗卡實測，`docs/launch/payuni-tradestatus-mapping.md` §5.1）外，都已在 A21 完成。

## A21. 第二十一批（2026-12-25～12-28，12-16 金流稽核漏排項目、owner 已決定未做的項目）

來源：12-16 金流稽核第二、三組（先前漏排）、對照過去 owner 決定找到的三項缺漏、A20 審查後續。報告在本機 `docs/review-2026-12/a21-*.md`。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A21-01 | 平台帳單不重複收、開出後不自動改、不該開的不開 | 已完成 [#924](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/924)（已審查＋複查） |
| 2 | A21-02 | 方案費與帳單付款不再卡死；用不上的收款一定有待處理事項 | 已完成 [#922](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/922)（已審查＋複查） |
| 3 | A21-03 | 退款後一併更正方案、推薦佣金與帳單 | 已完成 [#919](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/919)（已審查） |
| 4 | A21-04 | 銀行退回的出款可用新帳戶重出；匯款檔不含已付款項目；付款通知重試更公平 | 已完成 [#926](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/926)（已審查＋複查；兩支 migration） |
| 5 | A21-05 | 後台一鍵讓封測商家套用 Growth 額度（O-22） | 已完成 [#920](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/920) |
| 6 | A21-06 | 重新購買只確認一次、改價先提醒、沒送到金流的訂單退回名額與券 | 已完成 [#923](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/923)（已審查＋複查） |
| 7 | A21-07 | 正式站不顯示「最新消息」；佣金頁用目前餘額並分頁 | 已完成 [#927](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/927)（已審查） |
| 8 | A21-08 | 沒有指定直播的一頁式網站可以報名 | 已完成 [#921](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/921)（已審查） |
| 9 | A21-09 | 直播間商品按鈕走下線自己的連結 | 已完成 [#925](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/925)（已審查＋兩次複查） |
| 10 | A21-10 | 推薦人等級、新客第一期折扣與個別約定 | 已完成 [#934](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/934)（已審查＋三次複查；migration 20261226100000） |
| 11 | A21-11 | 付款與月結後續小修（同方案重選、月結鎖定改整批、告警去重等） | 已完成 [#929](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/929)（已審查＋複查） |
| 12 | A21-12 | 商家月結分組、帳單清單手機版、後台英文狀態 | 已完成 [#928](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/928) |
| 13 | A21-13 | 報名之後的點擊才能保留推廣佣金 | 已完成 [#930](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/930)（已審查） |
| 14 | A21-14 | 純數字交易編號不再被當成卡號丟掉，第二筆收款一定有待處理紀錄 | 已完成 [#932](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/932)（已審查＋兩次複查） |
| 15 | A21-15 | 後台財務頁剩下的英文、手機版橫向捲動、補測試 | 已完成 [#933](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/933) |
| 16 | A21-16 | 瀏覽器實看找到的畫面問題；鎖定月結時再檢查影片用量對帳 | 已完成 [#936](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/936)（已審查） |

驗證：每次合併後 staging 自動部署與 migration 成功，browser smoke（core、merchant_a10）通過。

後續（不擋上線）：

- `scripts/staging-backup-recovery.mjs` 沒有 workflow 或 npm script 執行，但它的測試仍在 `secure:staging:contract` 內；要刪需一併改測試與該 script，並保留 `staging-backup-recovery-source.mjs`。
- 綁卡 token（`CreditHash`）含 12 位以上連續數字時會被卡號防護拒絕；先向 PayUni 確認格式。
- 財務總覽仍顯示部分原始代碼（`WebhookEvent`、`payuni`、`paid`）。
- PayUni 真實通知的 `TradeNo` 格式待 Sandbox 或正式樣本確認。

## A22. 第二十二批（2026-12-29～2027-01-01，owner 12-29 逐題決定的 14 題）

來源：`docs/review-2026-12/00-owner-final-list-20261228.md` 第二節（本機）。八項各自獨立審查後合成一個 PR [#940](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/940)，整批再審查一次（BLOCKER／MAJOR 0）。四支 migration：20261229100000（價格與額度）、20261229110000／110100（課程分潤月結）、20261229140000（`DelayedStepRun.monthlyLimitHeldAt`）。

| 序 | ID | 項目 | 狀態 |
|---|---|---|---|
| 1 | A22-01 | 價格 2,980／7,980／17,800、只收月費、額度調整、方案頁寫明金流手續費 | 已完成 #940 |
| 2 | A22-02 | 每月寄信上限：只延後純寄信步驟，7 天後放掉 | 已完成 #940 |
| 3 | A22-03 | 降級（含免費方案）下個月 1 日生效、月底前可取消 | 已完成 #940 |
| 4 | A22-04 | 佣金資格：課程訂單、停用推廣者、自己買不計；報名後 30 天歸因 | 已完成 #940 |
| 5 | A22-05 | 停用推廣者彈窗、佣金作廢通知、推薦獎金更正補差額 | 已完成 #940 |
| 6 | A22-06 | 課程分潤按月結算、NT$500 最低匯款、修正重複付分潤 | 已完成 #940（另做 40 組金流模擬） |
| 7 | A22-07 | 學生首頁分潤卡與明細、講師課程分潤頁 | 已完成 #940 |
| 8 | A22-08 | 寫死 2026 年的日期測試 | 已完成 #940 |

驗證：CI 全部通過；staging 自動部署與 migration 成功；browser smoke core（重跑一次，第一次是單一腳本載入中斷）與 merchant_a10 通過。

後續（不擋上線）：

- 新畫面用 owner 帳號在 staging 截圖（owner 的 Chrome 測試站登入已過期，等 owner 登入）。
- A22 之前的版本不能當退回目標（退回手冊 §5.1）；正式站第一次部署就包含 A22，影響不大。
- 月結切月時區、課程代收代付與扣繳：問會計師與律師。
- 我替 owner 預設的五個做法（客服身分看不到分潤卡、停用前付款但通知晚到不給佣金、30 天內任何一般商品都算、共用電腦後報名者覆蓋、免費方案也算降級）寫在 `docs/progress-overview.md` 第 23 節，owner 要改再改。
- Dependabot #938（setup-node、codeql-action）改 workflow 檔，會讓鎖定 workflow 內容的測試失敗（含 `APPROVED_BACKUP_BLOBS`）；要一起更新測試並審查後才能合併。

## B. 需要 owner 先做產品決定

> 2026-11-23：owner 決定本段全部照「建議」欄。需要實作的已排入 A4；其餘維持封測後。

| ID | 項目 | 要決定的事 | 建議 |
|---|---|---|---|
| U-10、U-11 | 通用折扣碼與編輯器 `coupon` 元件 | 要不要做；折扣後佣金以哪個金額計算 | 做；佣金以折扣後實付金額計算 |
| Q-08 | Email 序列與延遲步驟的寄送上限 | 一個商家一天最多寄幾封、排程多久跑一次（影響追銷信可能晚多久到） | 開通第一個商家前再決定 |
| Q-17 | 常青場課後信 | 沒看直播的報名者要不要寄；跨裝置是否要補記 | 只寄給看過的人 |
| Q-07 | 不綁直播的序列與 LINE 步驟 | 要不要做 | 封測回饋後再排 |
| U-12 | 多方案／買家訂閱 | 要不要做（依賴 PayUni 約定 Token，只能在正式站驗證） | 封測後 |
| U-13 | 自訂網域 | 要不要做 | 封測後 |
| U-01 | onboarding 殘留 | 舊任務（測試訂單、Logo、邀請成員）是否加回；`/merchant-onboarding` 是否保留 | 不加回；保留 |
| R-03 | 文件封存搬移 | 何時做（DECISIONS 寫封測後） | 封測後 |
| — | CodeQL 是否設必要檢查；買家可見的 AI 內容是否標示 | — | CodeQL 先不設；AI 內容標示 |

## C. 等 owner 的金鑰、帳號或 Production 授權

詳細步驟在 `docs/goal-beta-prep-2026Q4/OWNER-ACTIONS.md`。這裡只列被擋住的工程項目。

| 被擋的工程項目 | 擋它的事 |
|---|---|
| AI M1–M4（情境引導、一句話建場、文案、課程大綱） | Cloudflare AI Gateway 與 Workers AI token |
| 含退款的對帳 runner 實跑（R-06）、財務 QA | O-14 `PAYUNI_QA_FINANCE_TOTP_SECRET` |
| 還原演練、F-058／F-074、Supabase 遷東京（O-15） | O-4 Supabase 升級與備份 |
| ~~Dependency review 檢查~~ | ✅ 2026-11-23 已開啟 Dependency graph |
| LINE E2E | secrets 已齊（2026-11-23）；剩 runner 問題 A4-06 |
| #561 workflow 實跑、合併後切 staging alias | staging 授權（見執行規則）、`VERCEL_TOKEN` 權限 |
| ~~合併後自動部署測試站並切 alias~~ | ✅ 2026-12-04 O-28 完成，[#746](https://github.com/Forty-s-AI-Company/CelebrateDeal/pull/746) 首次自動部署 run 47165706274 成功 |
| ~~外部排程生效（R-07）~~ | ✅ 2026-11-23 Worker 已部署並驗證 |
| CSP 轉強制（R-01） | 網域不經 Cloudflare（O-7＝否），改等 A4-03 應用層限流；累積違規報告 |
| 封測協議第 5 條與觀眾端一致（A5-A2） | 決策 2 與律師看過的最終文字 |
| Production 過期保留清理排程（A8 結案後釋放庫存；R-02） | Production 沒有排 `/api/jobs/webhook-retry`；要排程或手動觸發需 owner 授權 |
| 政策頁內容、F-103「部分互動」字樣 | O-9～O-11 法定資料與律師意見 |
| 資料保存排程啟用（R-09） | 確認 `scheduled-jobs.yml` 的觸發方式後由 owner 同意開啟 |
| staging 合成資料清理（R-08） | 備份與 owner 同意 |
| 首次成功路徑 runner 的刪除模式（R-10） | 備份與 owner 同意（#543：封測期間合成資料不刪） |
| D4 退信回寫實際生效 | 在 Resend 為 staging 與 Production 各建一個 webhook endpoint（訂閱 delivered、delivery_delayed、bounced、complained），把 `RESEND_WEBHOOK_SECRET` 設到 Vercel；未設定前路由一律拒絕，不影響部署 |
| A7-01 上傳暫存檔自動清除 | 在 Cloudflare R2 的 staging 與 Production bucket 各加一條生命週期規則：前綴 `uploads/` 的物件 1 天後刪除（程式已清理大部分，這是保險） |
| A7-02／A7-07／A7-08 上 Production | 三支以上 migration 必須先跑完 Production migrate 才能部署新程式（否則寄信與商家讀寫會失敗）；隨 Production 部署授權一起處理 |
| A7-07 舊密碼雜湊 | 欄位已改固定值，但既有資料庫備份仍含舊雜湊；備份到期輪替後才完全消失，不需動作，只需知悉 |
| A8-04／A8-05 上 Production | 先依 `docs/operations/prisma-migration-guards-runbook.md` §9 唯讀查詢負庫存並記錄，再跑 Production migrate，最後部署程式；隨 Production 部署授權一起處理 |
| A8-09 影片永久刪除上正式站 | 在 staging 用測試影片實測 Cloudflare 兩種 404（已刪除的 uid 應回 10003、帳號 ID 錯誤則不是）與成功回應格式。A13-02 起不需要另外準備測試影片：合併並部署到 staging 後手動跑 `staging-stream-delete-smoke.yml`（自建合成影片、走 App 刪除、記錄實際狀態碼與錯誤碼），步驟見 `docs/operations/stream-video-delete-smoke-runbook.md`；結果 PASS 才算驗證完成。✅ 2026-12-13 run 49003788187 PASS（404＋10003 假設成立），剩正式站部署 |
| A8-02 限流故障演練 | 在 staging 暫時把 `UPSTASH_REDIS_REST_URL` 改成無效值：確認登入、結帳可用、重設密碼回 503、Sentry 收到告警，再改回（Vercel 環境變數由 owner 或授權後操作）；Upstash 升付費方案並設用量告警；封測協議受託處理者清單補 Upstash |
| A8 告警通知 | Sentry 確認 `rate-limit-provider-unavailable`、`paid_after_order_cancelled`、退款已送出未記帳（A8-03）三種告警會通知 owner |
| A9-06 影片自動重試在 Production 執行 | 部署新版排程 Worker（先部署 Worker、再部署 App），Worker 會每日呼叫 `/api/jobs/video-deletion-retry` |
| A9-05 新寄信事件 | Resend 後台的 webhook 加訂 `email.failed` 與 `email.suppressed`（與 D4 的 webhook 設定一起做） |
| A9-02 兩人核准 | ✅ 2026-12-16 owner 確認正式站只有一位管理員，Production 不使用這個工具。owner 確認 Production 平台管理員是否至少兩位不同的人；只有一位時不得使用客服變更 Email 工具 |
| A9-01 上 Production | 部署前依 runbook 唯讀查詢開啟中的售完工作與舊方式結案資料；偵測腳本對 Production 唯讀執行需 owner 授權 |
| A10-09 正式站排程 | 確認正式站網域；在停擺監控服務（例如 Healthchecks.io）建兩個檢查並把網址設成 Worker secret；`wrangler deploy --env production`（步驟在 `ops/cloudflare/scheduled-jobs-worker/README.md`） |
| A10-07 同意書副本 | staging 實際勾一次同意，確認收到的信排版正常 |
| A10-03 正式站部署 | 第一次部署這一版時避開進行中的直播 |
| A11-01 正式站切換前置 | ✅ 2026-12-12 owner 查得 170012，前置查詢 0 筆卡住的 migration，已填入 runbook |
| A12-01 正式站部署工具 | GitHub `production` 環境設 secret `VERCEL_PRODUCTION_DEPLOY_TOKEN`、variable `VERCEL_PRODUCTION_PROJECT_ID`，確認 required reviewers；Vercel 關閉正式網域自動指派；確認網域 `celebratedeal.carry-digital-nomad.in.net`；首次部署（S8）後設 `PRODUCTION_ROLLBACK_NOT_BEFORE`；Cloudflare 放行 `/api/health`、`/login` 檢查；選擇性開啟 `PRODUCTION_BACKUP_SCHEDULE_ENABLED` |
| N-1 正式站沒有核准關卡（A13-06） | ✅ 2026-12-16 owner 選 (c)，已由 #881 實作；剩 owner 設定 PRODUCTION_DEPLOY_ALLOWED_ACTORS。GitHub `Production` 環境目前**沒有** required reviewer（Team 方案＋private repo 不提供）。設定正式 secret 前要選一種：(a) 上線操作期間 repo 保持 public 並設 reviewer；(b) 升級 Enterprise；(c) workflow 限定觸發者＋確認輸入（只防誤觸，擋不住同一帳號）。AI 代理使用的是 owner 的 `gh` 登入 |
| N-2 多餘的 repo 層級 `JOB_SECRET` | ✅ 2026-12-16 已刪除。沒有 workflow 用到、且不受分支限制；owner 確認後在 GitHub 刪除（無法復原） |
| F-059 財務紀錄連帶刪除 | 刪商家會連帶刪付款、訂單、退款、發票、結算等；正式程式沒有刪除路徑，風險在手動 SQL 或日後的刪帳號功能。等 D-37 保存政策決定；選軟關閉則改成有財務紀錄就不能刪（約 1.5 人日） |
| A12-02 壓力測試 | 2026-12-24 查明：測試站與正式站共用同一個 Upstash 資料庫（免費方案只能有一個，owner 決定先不付費）。分支 `ai/rate-limit-env-namespace` 在限流與租約 key 加上環境區段把兩站分開；合併後才能把觀眾數調到 50 以上，但壓測仍會消耗共用的每月 50 萬次額度。正式規格壓測等方案確定後再授權 |
| Production 部署與 migration | O-19、O-20、O-26、正式金流授權 |
| 正式寄件網域（O-29） | owner 決定並註冊正式寄件網域，在 Resend 驗證後設定 `EMAIL_FROM`；紀錄見 `docs/launch/email-deliverability-gmail-20261217.md` |

## 尚未判斷

- ~~F-059、F-015、F-137、F-148~~ 2026-12-12 A13-06 已查證，結論見 A13 段與 C 段。

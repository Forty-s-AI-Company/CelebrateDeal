/**
 * 商家在儀表板、單場報表與顧客頁看到的數字，各自「怎麼算」的白話說明。
 *
 * 內容如實描述「目前」的算法（依 docs/review-2026-12 報告 11.1–11.2 節），不代表理想口徑；
 * 日後口徑修正（A10）時，請同步更新這裡的文字。鍵名給其他頁面（例如活動總覽）引用，請保持穩定。
 * 這個檔案會把文字顯示在畫面上，已列入 ui-copy-glossary.test.ts 的畫面用 .ts 白名單。
 */

export const METRIC_KEYS = [
  "views",
  "registrations",
  "verifiedRegistrations",
  "attendance",
  "attendanceRate",
  "watchTime",
  "watchTimeDistribution",
  "sourcePerformance",
  "productClicks",
  "buttonClicks",
  "playProgress",
  "viewToRegistrationRatio",
  "ordersCreated",
  "paidOrders",
  "paidAmount",
  "refunds",
  "commission",
  "liveCheckouts",
  "livePaidOrders",
  "liveUnpaidOrders",
  "emailSent",
  "emailFailed",
  "viewerMessages",
  "scheduledMessages",
  "siteVisitors",
  "customerWonRate",
] as const;

export type MetricKey = (typeof METRIC_KEYS)[number];

export type MetricDefinition = {
  /** 數字的名稱（給說明按鈕的無障礙名稱使用）。 */
  name: string;
  /** 一句白話說明這個數字怎麼來。 */
  definition: string;
  /** 看這個數字時要留意的地方；沒有就省略。 */
  caveat?: string;
};

export const METRIC_DEFINITIONS: Record<MetricKey, MetricDefinition> = {
  views: {
    name: "觀看人次",
    definition: "成功進入直播間的瀏覽器數；同一個瀏覽器在統計期間內只算一次。",
    caveat: "這不是「人數」：同一個人換裝置、換瀏覽器或清除記錄後再進來，會被算成不同的觀看。",
  },
  registrations: {
    name: "報名",
    definition: "送出報名表的筆數。",
    caveat: "含還沒點驗證信的 Email；想看真正有效的名單，請看「完成 Email 驗證」。",
  },
  verifiedRegistrations: {
    name: "完成 Email 驗證",
    definition: "報名後有點開驗證信、完成 Email 驗證的人數。",
  },
  attendance: {
    name: "出席",
    definition: "完成 Email 驗證的報名者中，實際進場看過這場直播（含回放）的人數；同一人多次進場只算一次。",
    caveat: "出席與觀看時間以報名時使用的瀏覽器為準；在其他裝置觀看的人不會被計入，實際數字可能較高。從提醒信或開播通知裡的個人觀看連結進場的裝置也認得。",
  },
  attendanceRate: {
    name: "出席率",
    definition: "出席人數 ÷ 完成 Email 驗證的報名數。",
    caveat: "分子只認得報名時的瀏覽器，換裝置觀看的人不算出席，所以出席率會偏低；還沒有人出席時顯示「還沒有資料」。",
  },
  watchTime: {
    name: "觀看時間",
    definition: "每位出席者在自己的場次播放中被累計的時間，取平均與中位數（排在正中間那位的時間，比較不受少數看很久的人影響），只顯示到分鐘。",
    caveat: "只計直播播放中的時間，看回放不累計：只看回放、沒有觀看進度的出席者也算出席，但觀看時間以 0 分計，會拉低平均與中位數。同一人開多個分頁或裝置也不會重複累計。出席人數少於 5 人時，為保護觀眾隱私不顯示觀看時間。",
  },
  watchTimeDistribution: {
    name: "觀看時間分布",
    definition: "出席者依觀看時間分成 0–5、5–15、15–30、30 分鐘以上四組的人數，各組相加等於出席人數。",
    caveat: "剛好 5 分鐘算在 5–15 分鐘這組，其他分界也一樣算在較長的那一組。只看回放、沒有觀看進度的出席者以 0 分計，會落在 0–5 分鐘這組。為保護觀眾隱私，只有 1 到 4 人的組別會和相鄰組別合併，所以有時看到的組別比較少。",
  },
  sourcePerformance: {
    name: "來源成效",
    definition: "把這場直播的每一筆報名歸到一個來源（推廣碼、連結參數，或直接或未標記），再分別數報名、已驗證、出席、已付款訂單與金額，各來源的報名數加起來等於整場報名數。",
    caveat: "推廣碼是系統記錄（只算本場直播的點擊）；連結參數（UTM）是瀏覽器自己帶的字串，可能不完整，也可能被亂填。同時有兩種時以推廣碼為準。已付款訂單的合計與「直播來源已付款訂單」相同，沒有對應到報名的訂單另列一行。來源太多時只列前 10 個，其餘合併為「其他」。只要有任何一個來源（含「其他」與「直接或未標記」）出席或沒出席的人數少於 5 人（0 人也一樣），整欄出席都不顯示，為保護觀眾隱私；整場出席人數請看出席區塊。",
  },
  productClicks: {
    name: "商品點擊",
    definition: "在直播間點過商品卡的觀看人次；同一個瀏覽器只算一次。",
    caveat: "和觀看人次一樣是瀏覽器數，不是人數。",
  },
  buttonClicks: {
    name: "按鈕點擊",
    definition: "在直播間點過購買等行動按鈕的觀看人次；同一個瀏覽器只算一次。",
    caveat: "和觀看人次一樣是瀏覽器數，不是人數。",
  },
  playProgress: {
    name: "播放進度",
    definition: "回報過播放進度的觀看人次；同一個瀏覽器只算一次。",
    caveat: "只表示有看到一定進度並回報，不代表看完。",
  },
  viewToRegistrationRatio: {
    name: "已驗證報名數 ÷ 觀看人次",
    definition: "完成 Email 驗證的報名數，除以同一期間的觀看人次，只是方向參考。",
    caveat: "分子是報名的人，分母是進場的瀏覽器，兩者不是同一群人，所以只是約略比例，可能超過 100%。",
  },
  ordersCreated: {
    name: "訂單建立",
    definition: "這段期間建立的訂單筆數，不論後來有沒有付款。",
    caveat: "含待付款、付款失敗與取消的訂單，所以會比實際成交多；不含不扣款的測試訂單。",
  },
  paidOrders: {
    name: "完成付款且未退款的訂單",
    definition: "這段期間建立、金流已確認付款，而且沒有退款的訂單筆數。",
    caveat: "有退款（含部分退款）的訂單與不扣款的測試訂單不計入；數字取自系統記錄的訂單狀態。首頁下方的各場圖表、成效排行與單場分析頁把部分退款訂單算成已成交，所以那裡的下單數可能比這裡多。",
  },
  paidAmount: {
    name: "完成付款且未退款的金額",
    definition: "上述訂單的實收金額加總，幣別為新台幣。",
    caveat: "有退款的訂單（含部分退款）整筆不計入；其他幣別的訂單不計入。成效排行的營收則包含部分退款訂單、扣掉已退的金額。",
  },
  refunds: {
    name: "退款",
    definition: "已完成退款的金額與筆數。",
    caveat: "系統有記錄退款，但單場報表與首頁總覽目前沒有單獨顯示，請到訂單頁查看。",
  },
  commission: {
    name: "佣金",
    definition: "依推廣夥伴帶來的實付金額計算；發生退款時會沖回對應的佣金。首頁顯示期間內產生的佣金，扣掉退款與拒付已沖回的部分（沖回後的淨額）。",
    caveat: "部分退款的訂單仍會留下沖回後的剩餘佣金，但上方「營收」不含部分退款訂單，所以佣金和營收不是同一批訂單；佣金依付款時間分期，營收依訂單建立時間分期。只有 Owner、Admin、Accountant 看得到。封測期間只累計、不實際出款。",
  },
  liveCheckouts: {
    name: "直播來源訂單",
    definition: "從這場直播的頁面進入結帳、因此建立的訂單筆數。",
    caveat: "含待付款、已付款與失敗的訂單，不是「還沒付款的訂單」；直接開啟結帳頁建立的訂單不會算進來。",
  },
  livePaidOrders: {
    name: "直播來源已付款訂單",
    definition: "上述直播來源訂單中，金流已確認付款且訂單已成立的筆數。",
    caveat: "全額退款的訂單不計入；部分退款的訂單仍算已付款，且報表上的金額沒有扣除退款。",
  },
  liveUnpaidOrders: {
    name: "直播來源未付款訂單",
    definition: "直播來源訂單扣掉已付款訂單的差額。",
    caveat: "包含待付款、付款失敗、取消與售完退款，不一定是還有機會成交的訂單。",
  },
  emailSent: {
    name: "Email 寄送成功",
    definition: "系統已成功寄出的信件封數。",
    caveat: "寄出不代表對方有收到或打開；之後被退信或被回報為垃圾信的信件也算在內，可到「寄送管理」查看每封的送達狀況。",
  },
  emailFailed: {
    name: "Email 寄送失敗",
    definition: "寄送失敗的信件封數，含重試次數用完仍失敗的信件。",
    caveat: "首頁總覽與單場報表的統計範圍不同：首頁看近 7 天全部信件，單場報表只看這場直播相關的信件。",
  },
  viewerMessages: {
    name: "真實留言",
    definition: "真實觀眾在直播間留下、並且可見的留言數。",
    caveat: "排程留言腳本的發言不會計入。",
  },
  scheduledMessages: {
    name: "排程留言腳本",
    definition: "你設定好、會按時間自動出現的留言腳本數。",
    caveat: "這是設定數，不是觀眾反應，也不列入任何轉換率。",
  },
  siteVisitors: {
    name: "訪客",
    definition: "打開報名頁或一頁式網站的瀏覽器數，用瀏覽器記號去除重複。",
    caveat: "只是約略數字：重新整理與機器人也可能被算進去，只能當趨勢參考，不能當作成交證據。",
  },
  customerWonRate: {
    name: "成交轉換率",
    definition: "標記為「已成交」的學員，佔全部學員的比例。",
    caveat: "由你手動標記，不是付款資料；有沒有付款請看訂單。",
  },
};

export function getMetricDefinition(key: MetricKey): MetricDefinition {
  return METRIC_DEFINITIONS[key];
}

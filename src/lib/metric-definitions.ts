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
    definition: "報名者實際進場看過直播的人數。",
    caveat: "只認得帶著報名憑證進場的裝置；報名者換裝置進場時不會被算到，所以會偏低。",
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
    caveat: "含待付款、付款失敗與取消的訂單，所以會比實際成交多。",
  },
  paidOrders: {
    name: "完成付款且未退款的訂單",
    definition: "這段期間建立、金流已確認付款，而且沒有退款的訂單筆數。",
    caveat: "有退款（含部分退款）的訂單不計入；數字取自系統記錄的訂單狀態。",
  },
  paidAmount: {
    name: "完成付款且未退款的金額",
    definition: "上述訂單的實收金額加總，幣別為新台幣。",
    caveat: "有退款的訂單整筆不計入；其他幣別的訂單不計入。",
  },
  refunds: {
    name: "退款",
    definition: "已完成退款的金額與筆數。",
    caveat: "系統有記錄退款，但單場報表與首頁總覽目前沒有單獨顯示，請到訂單頁查看。",
  },
  commission: {
    name: "佣金",
    definition: "依推廣夥伴帶來的實付金額計算；發生退款時會沖回對應的佣金。",
    caveat: "封測期間只累計、不實際出款。",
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

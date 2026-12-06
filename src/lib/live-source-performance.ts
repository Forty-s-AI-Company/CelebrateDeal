import { Prisma, type PrismaClient } from "@prisma/client";
import { ATTENDANCE_PRIVACY_MIN_COUNT } from "@/lib/live-attendance-analytics";

/**
 * WO-D2：單場報表的「來源成效」區塊。每一筆報名只歸到一個來源，所以各來源列的報名數加總
 * 一定等於整場的報名數。
 *
 * 來源怎麼判斷（由先到後，第一個符合就用）：
 * 1. 推廣碼（kind = "promo"）：報名帶有伺服器端的推廣點擊紀錄（FormSubmission.affiliateClickId →
 *    AffiliateClick，且點擊屬於同一個商家、liveId 是本場）。這是系統紀錄，可信度高。
 * 2. 連結參數（kind = "utm"）：報名的 attribution.utm 內的 source／campaign（客戶端自報）。
 *    可信度較低：瀏覽器送什麼就記什麼，也可能根本沒有帶。
 *    注意：目前報名 API 雖然驗證 utm 欄位，卻還沒有把它寫進 attribution（也沒有任何前端送出），
 *    所以現有資料裡通常沒有這一類；寫入端補上後，這裡不用改就會開始出現。
 * 3. 其餘（kind = "direct"）：「直接或未標記」。
 *
 * 其他欄位：
 * - 已驗證：verificationStatus = VERIFIED（與單場報表的「Email 已驗證」同一條件）。
 * - 出席：已驗證且有 LiveRegistrationAttendance（與 D3 的出席人數同一份資料與條件）。
 * - 已付款訂單與金額：只認伺服器紀錄。付款交易已付款、訂單狀態為 paid 或 partially_refunded，
 *   交易 metadata 的 sourceLiveId 是這場直播，且 formSubmissionId 指向這場的報名（兩者都是伺服器
 *   在結帳時寫入）。金額取交易的 grossAmountCents，與單場報表其他已付款數字同一口徑。
 *   沒有對應到本場報名的訂單（例如直接開結帳頁）無法歸到來源，另列在「無法對應報名的訂單」。
 *
 * 安全與隱私：
 * - 全部在資料庫內以 vendorId 與 liveId 聚合；報名表、點擊、出席、付款交易與訂單都各自帶 vendorId。
 * - 推廣碼的範圍與分組鍵與單場報表既有的「聯盟來源」表一致：只認 liveId 為本場、vendorId 為本商家的
 *   點擊，依 COALESCE(affiliateId, referralCode) 分組，名稱取推廣夥伴名稱（沒有才用推廣碼）。
 * - 連結參數是客戶端自報字串：SQL 先轉小寫並截到 MAX_LABEL_CHARS 字（超過加「…」，與畫面同一長度，
 *   所以不會出現標籤一模一樣的兩列），列數只取前 MAX_SOURCE_ROWS 列，其餘合併成「其他」；回傳前再
 *   移除控制、方向與不可見填充字元，並限制連續組合字元。頁面一律以一般文字輸出（React 會跳脫）。
 * - 出席人數（D2 審查 MAJOR-1 與複查 MAJOR-1R，負責人決定採「全有或全無」）：所有來源列（含「其他」與
 *   「直接或未標記」）都滿足「出席 ≥ 5」且「已驗證但未出席 ≥ 5」時才顯示整欄；只要有一列不滿足，整欄
 *   都不顯示。隱藏規則是公開的，若只隱藏不達標的列，攻擊者可以重跑規則，從「哪幾列被隱藏」反推確切值；
 *   整欄一起隱藏時，隱藏樣式只透露「至少有一列人數太少」。見 attendanceColumnWithheld 與它的窮舉測試。
 * - 已付款訂單沒有對應到這場報名的部分（例如直接開結帳頁但帶有本場來源）另列「無法對應報名的訂單」，
 *   讓合計與上方「直播來源已付款訂單」卡片一致。
 *
 * 這個檔案的標籤會顯示在畫面上，已列入 ui-copy-glossary.test.ts 的畫面用 .ts 白名單。
 */

export type SourcePerformanceDb = Pick<PrismaClient, "$queryRaw">;

/** 推廣碼與連結參數合計最多列出的來源列數；「直接或未標記」與「其他」另外算。 */
export const MAX_SOURCE_ROWS = 10;
/** 畫面上來源名稱的最大字數（超過會加上「…」）。 */
export const MAX_LABEL_CHARS = 40;

export const DIRECT_SOURCE_LABEL = "直接或未標記";

export type SourceKind = "promo" | "utm" | "direct" | "other" | "unmatched";

export type LiveSourcePerformanceRow = {
  /** 這份結果內唯一的鍵，給畫面當 key 用；不含任何使用者輸入。 */
  key: string;
  kind: SourceKind;
  /** 已清理、已截長的顯示名稱。 */
  label: string;
  /** kind 為 "other" 時，被合併的來源個數；其餘為 1。 */
  mergedSources: number;
  /** 這一列包含客戶端自報的連結參數來源（kind 為 "utm"，或「其他」合併了連結參數來源）。 */
  includesSelfReported: boolean;
  registrations: number;
  verified: number;
  /** 出席人數；人數太少（或為了防反推而一併隱藏）時為 null。「無法對應報名的訂單」沒有出席欄，也是 null。 */
  attendees: number | null;
  /** 因人數太少或為防反推而隱藏。 */
  attendanceWithheld: boolean;
  paidOrders: number;
  paidAmountCents: number;
};

export type LiveSourcePerformance = {
  rows: LiveSourcePerformanceRow[];
  /** 各列加總，必等於整場的報名數。 */
  totalRegistrations: number;
  totalVerified: number;
  totalPaidOrders: number;
  totalPaidAmountCents: number;
  /** 是否有來源列被合併進「其他」。 */
  hasMergedSources: boolean;
  /** 是否有已付款訂單無法對應到這場的報名（合計才會和上方卡片一致）。 */
  hasUnmatchedOrders: boolean;
  /** 是否有任一列的出席人數因人數太少而隱藏。 */
  attendanceWithheld: boolean;
};

export type SourceQueryRow = {
  kind: string;
  rank: bigint | number | null;
  promoKey: string | null;
  promoName: string | null;
  utmSource: string | null;
  utmCampaign: string | null;
  registrations: bigint | number;
  verified: bigint | number;
  attended: bigint | number;
  paidOrders: bigint | number;
  paidCents: bigint | number;
  groupCount: bigint | number;
  /** 這一列包含幾個連結參數來源（客戶端自報）。 */
  utmGroups: bigint | number;
};

const CONTROL_OR_DIRECTIONAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** 看不見卻佔位的填充字元（韓文與 Hangul 填充、點字空白、高棉不可見元音）。 */
const INVISIBLE_FILLERS = /[\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/gu;
/** 連續組合字元只保留前 2 個，避免疊字（zalgo）蓋到鄰近的列。 */
const EXCESS_COMBINING_MARKS = /(\p{M}{2})\p{M}+/gu;

/** 清理客戶端自報的字串：移除控制、方向與不可見填充字元、限制組合字元、合併空白、截長。全空白時回傳 null。 */
export function sanitizeSourceText(value: string | null | undefined, maxChars = MAX_LABEL_CHARS): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(CONTROL_OR_DIRECTIONAL, " ")
    .replace(INVISIBLE_FILLERS, " ")
    .replace(EXCESS_COMBINING_MARKS, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  // 只剩組合字元或標點以外的空白時（沒有任何可見的字）當作沒有值。
  if (!cleaned || !/[^\p{M}\p{Z}\p{C}]/u.test(cleaned)) return null;
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : cleaned;
}

function count(value: bigint | number | null | undefined) {
  return Number(value ?? 0);
}

function labelFor(row: SourceQueryRow, kind: SourceKind): string {
  if (kind === "direct") return DIRECT_SOURCE_LABEL;
  if (kind === "other") return `其他（${count(row.groupCount)} 個來源）`;
  if (kind === "unmatched") return "無法對應報名的訂單";
  if (kind === "promo") return sanitizeSourceText(row.promoName) ?? "未知推廣來源";
  return `${sanitizeSourceText(row.utmSource) ?? "（未填來源）"} / ${sanitizeSourceText(row.utmCampaign) ?? "（未填活動）"}`;
}

/**
 * 出席隱私規則：全有或全無。回傳 true 表示整欄出席都不顯示。
 * 每一列給「已驗證」與「出席」；所有列都滿足「出席 ≥ minCount」且「已驗證但未出席 ≥ minCount」時
 * 才顯示（雙向都要滿足，看不出某一位有沒有出席；0 人與全員出席都不滿足）。
 * 不做逐列隱藏或連帶隱藏：規則是公開的，攻擊者能重跑規則，從哪幾列被隱藏反推確切人數
 * （複查 MAJOR-1R）。沒有任何來源列時回傳 false（沒有東西可顯示）。
 */
export function attendanceColumnWithheld(
  rows: readonly { verified: number; attended: number }[],
  minCount = ATTENDANCE_PRIVACY_MIN_COUNT,
): boolean {
  return rows.some((row) => !(row.attended >= minCount && Math.max(row.verified - row.attended, 0) >= minCount));
}

/** 純計算：把資料庫的來源列轉成畫面用的列，並套用清理與出席隱私門檻。 */
/**
 * 資料庫依清理前的字串分組；兩個只差在零寬字元、控制字元或多餘組合字元的連結參數，清理後標籤
 * 一模一樣，這裡併成同一列（複查 NIT-2）。報名數等欄位相加，所以加總不變。
 */
function mergeSameLabelUtmRows(rows: readonly SourceQueryRow[]): SourceQueryRow[] {
  const merged = new Map<string, SourceQueryRow>();
  const others: SourceQueryRow[] = [];
  for (const row of rows) {
    if (row.kind !== "utm") {
      others.push(row);
      continue;
    }
    const label = labelFor(row, "utm");
    const existing = merged.get(label);
    if (!existing) {
      merged.set(label, { ...row });
      continue;
    }
    existing.rank = Math.min(count(existing.rank), count(row.rank));
    for (const field of ["registrations", "verified", "attended", "paidOrders", "paidCents"] as const) {
      existing[field] = count(existing[field]) + count(row[field]);
    }
  }
  return [...others, ...merged.values()];
}

export function buildSourcePerformance(input: readonly SourceQueryRow[]): LiveSourcePerformance {
  const rows = mergeSameLabelUtmRows(input);
  const rankOf = (row: SourceQueryRow) => {
    if (row.kind === "direct") return Number.MAX_SAFE_INTEGER - 2;
    if (row.kind === "other") return Number.MAX_SAFE_INTEGER - 1;
    if (row.kind === "unmatched") return Number.MAX_SAFE_INTEGER;
    return count(row.rank);
  };
  const ordered = [...rows].sort((a, b) => rankOf(a) - rankOf(b));
  // 「無法對應報名的訂單」沒有報名與出席，不參與出席隱私判斷。
  const judged = ordered.filter((row) => row.kind !== "unmatched");
  const columnWithheld = attendanceColumnWithheld(judged.map((row) => ({ verified: count(row.verified), attended: count(row.attended) })));
  const result: LiveSourcePerformanceRow[] = ordered.map((row, index) => {
    const kind: SourceKind = row.kind === "promo" || row.kind === "utm" || row.kind === "other" || row.kind === "unmatched" ? row.kind : "direct";
    const noAttendanceColumn = kind === "unmatched";
    const withheld = columnWithheld && !noAttendanceColumn;
    return {
      key: `${kind}-${index}`,
      kind,
      label: labelFor(row, kind),
      mergedSources: kind === "other" ? count(row.groupCount) : 1,
      includesSelfReported: kind === "utm" || (kind === "other" && count(row.utmGroups) > 0),
      registrations: count(row.registrations),
      verified: count(row.verified),
      attendees: withheld || noAttendanceColumn ? null : count(row.attended),
      attendanceWithheld: withheld,
      paidOrders: count(row.paidOrders),
      paidAmountCents: count(row.paidCents),
    };
  });
  return {
    rows: result,
    totalRegistrations: result.reduce((sum, row) => sum + row.registrations, 0),
    totalVerified: result.reduce((sum, row) => sum + row.verified, 0),
    totalPaidOrders: result.reduce((sum, row) => sum + row.paidOrders, 0),
    totalPaidAmountCents: result.reduce((sum, row) => sum + row.paidAmountCents, 0),
    hasMergedSources: result.some((row) => row.kind === "other"),
    hasUnmatchedOrders: result.some((row) => row.kind === "unmatched"),
    attendanceWithheld: columnWithheld,
  };
}

/**
 * 載入單場來源成效。呼叫前必須已確認 liveId 屬於 vendorId（單場報表以
 * `live.findFirst({ id, vendorId })` 找不到時回 404）；這裡的每個查詢仍各自帶 vendorId 與 liveId。
 */
export async function loadLiveSourcePerformance(
  db: SourcePerformanceDb,
  scope: { vendorId: string; liveId: string },
  maxRows = MAX_SOURCE_ROWS,
): Promise<LiveSourcePerformance> {
  const { vendorId, liveId } = scope;
  const limit = Math.max(1, Math.floor(maxRows));
  // 小寫、去頭尾空白，超過 MAX_LABEL_CHARS 字就截斷並加「…」（與畫面同一長度）；只取字串型別的值。
  const utmText = (key: "source" | "campaign") => {
    const path = Prisma.raw(`'{utm,${key}}'`);
    return Prisma.sql`CASE WHEN jsonb_typeof(fs."attribution" #> ${path}) = 'string' THEN NULLIF(
      CASE WHEN char_length(lower(btrim(fs."attribution" #>> ${path}))) > ${MAX_LABEL_CHARS}::int
        THEN left(lower(btrim(fs."attribution" #>> ${path})), ${MAX_LABEL_CHARS}::int) || '…'
        ELSE lower(btrim(fs."attribution" #>> ${path})) END, '') END`;
  };
  const rows = await db.$queryRaw<SourceQueryRow[]>(Prisma.sql`
    WITH regs AS (
      SELECT
        fs."id",
        (fs."verificationStatus" = 'VERIFIED') AS "verified",
        ac."id" AS "clickId",
        COALESCE(ac."affiliateId", ac."referralCode", 'unknown') AS "promoKey",
        COALESCE(a."name", ac."referralCode", '未知推廣來源') AS "promoName",
        ${utmText("source")} AS "utmSource",
        ${utmText("campaign")} AS "utmCampaign"
      FROM "FormSubmission" fs
      INNER JOIN "RegistrationForm" rf ON rf."id" = fs."formId" AND rf."vendorId" = ${vendorId}
      -- Same scope as the 聯盟來源 table: this vendor's clicks on this live only.
      LEFT JOIN "AffiliateClick" ac
        ON ac."id" = fs."affiliateClickId" AND ac."vendorId" = ${vendorId} AND ac."liveId" = ${liveId}
      LEFT JOIN "Affiliate" a ON a."id" = ac."affiliateId" AND a."vendorId" = ${vendorId}
      WHERE fs."liveId" = ${liveId}
    ), paid_tx AS (
      -- Same definition of a sale as the rest of the report: payment paid AND the order fulfilled.
      SELECT pt."id", pt."metadata"->>'formSubmissionId' AS "formSubmissionId", pt."grossAmountCents" AS "cents"
      FROM "PaymentTransaction" pt
      INNER JOIN "CommerceOrder" co
        ON co."vendorId" = ${vendorId} AND co."primaryPaymentTransactionId" = pt."id"
      WHERE pt."vendorId" = ${vendorId}
        AND pt."status" = 'paid'
        AND co."status" IN ('paid', 'partially_refunded')
        AND pt."metadata"->>'sourceLiveId' = ${liveId}
    ), order_totals AS (
      SELECT "formSubmissionId", COUNT(DISTINCT "id") AS "paidOrders", COALESCE(SUM("cents"), 0) AS "paidCents"
      FROM paid_tx
      GROUP BY "formSubmissionId"
    ), per_registration AS (
      SELECT
        r."verified",
        CASE WHEN r."clickId" IS NOT NULL THEN r."promoKey" END AS "gPromo",
        CASE WHEN r."clickId" IS NOT NULL THEN r."promoName" END AS "gName",
        CASE WHEN r."clickId" IS NULL THEN r."utmSource" END AS "gSource",
        CASE WHEN r."clickId" IS NULL THEN r."utmCampaign" END AS "gCampaign",
        (r."verified" AND EXISTS (
          SELECT 1 FROM "LiveRegistrationAttendance" lra
          WHERE lra."vendorId" = ${vendorId} AND lra."liveId" = ${liveId} AND lra."formSubmissionId" = r."id"
        )) AS "attended",
        COALESCE(o."paidOrders", 0) AS "paidOrders",
        COALESCE(o."paidCents", 0) AS "paidCents"
      FROM regs r
      LEFT JOIN order_totals o ON o."formSubmissionId" = r."id"
    ), grouped AS (
      SELECT
        "gPromo", "gSource", "gCampaign",
        MAX("gName") AS "promoName",
        COUNT(*) AS "registrations",
        COUNT(*) FILTER (WHERE "verified") AS "verified",
        COUNT(*) FILTER (WHERE "attended") AS "attended",
        SUM("paidOrders") AS "paidOrders",
        SUM("paidCents") AS "paidCents"
      FROM per_registration
      GROUP BY "gPromo", "gSource", "gCampaign"
    ), ranked AS (
      SELECT g.*, ROW_NUMBER() OVER (
        ORDER BY g."registrations" DESC, g."verified" DESC, g."gPromo", g."gSource", g."gCampaign"
      ) AS "rn"
      FROM grouped g
      WHERE g."gPromo" IS NOT NULL OR g."gSource" IS NOT NULL OR g."gCampaign" IS NOT NULL
    )
    SELECT 'direct'::text AS "kind", NULL::bigint AS "rank", NULL::text AS "promoKey", NULL::text AS "promoName",
      NULL::text AS "utmSource", NULL::text AS "utmCampaign",
      g."registrations"::bigint AS "registrations", g."verified"::bigint AS "verified", g."attended"::bigint AS "attended",
      g."paidOrders"::bigint AS "paidOrders", g."paidCents"::bigint AS "paidCents", 1::bigint AS "groupCount", 0::bigint AS "utmGroups"
    FROM grouped g
    WHERE g."gPromo" IS NULL AND g."gSource" IS NULL AND g."gCampaign" IS NULL
    UNION ALL
    SELECT CASE WHEN k."gPromo" IS NOT NULL THEN 'promo' ELSE 'utm' END, k."rn"::bigint, k."gPromo", k."promoName",
      k."gSource", k."gCampaign",
      k."registrations"::bigint, k."verified"::bigint, k."attended"::bigint,
      k."paidOrders"::bigint, k."paidCents"::bigint, 1::bigint,
      (CASE WHEN k."gPromo" IS NULL THEN 1 ELSE 0 END)::bigint
    FROM ranked k
    WHERE k."rn" <= ${limit}
    UNION ALL
    SELECT 'other'::text, NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
      SUM(k."registrations")::bigint, SUM(k."verified")::bigint, SUM(k."attended")::bigint,
      SUM(k."paidOrders")::bigint, SUM(k."paidCents")::bigint, COUNT(*)::bigint,
      COUNT(*) FILTER (WHERE k."gPromo" IS NULL)::bigint
    FROM ranked k
    WHERE k."rn" > ${limit}
    HAVING COUNT(*) > 0
    UNION ALL
    -- Paid orders of this live that cannot be tied to one of its registrations.
    SELECT 'unmatched'::text, NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
      0::bigint, 0::bigint, 0::bigint,
      (t."orders" - COALESCE(m."orders", 0))::bigint, (t."cents" - COALESCE(m."cents", 0))::bigint, 1::bigint, 0::bigint
    FROM (SELECT COUNT(DISTINCT "id") AS "orders", COALESCE(SUM("cents"), 0) AS "cents" FROM paid_tx) t
    CROSS JOIN (SELECT SUM("paidOrders") AS "orders", SUM("paidCents") AS "cents" FROM per_registration) m
    WHERE t."orders" - COALESCE(m."orders", 0) > 0
  `);
  return buildSourcePerformance(rows);
}

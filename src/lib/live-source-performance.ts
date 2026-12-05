import { Prisma, type PrismaClient } from "@prisma/client";
import { ATTENDANCE_PRIVACY_MIN_COUNT } from "@/lib/live-attendance-analytics";

/**
 * WO-D2：單場報表的「來源成效」區塊。每一筆報名只歸到一個來源，所以各來源列的報名數加總
 * 一定等於整場的報名數。
 *
 * 來源怎麼判斷（由先到後，第一個符合就用）：
 * 1. 推廣碼（kind = "promo"）：報名帶有伺服器端的推廣點擊紀錄（FormSubmission.affiliateClickId →
 *    AffiliateClick，且點擊屬於同一個商家）。這是系統紀錄，可信度高。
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
 *   沒有對應到報名的訂單（例如直接開結帳頁）無法歸到來源，不會出現在任何一列。
 *
 * 安全與隱私：
 * - 全部在資料庫內以 vendorId 與 liveId 聚合；報名表、點擊、出席、付款交易與訂單都各自帶 vendorId。
 * - 連結參數是客戶端自報字串：SQL 先轉小寫並截到 80 字，列數只取前 MAX_SOURCE_ROWS 列，其餘合併成
 *   「其他」，所以灌入大量不同的值也撐不大頁面；回傳前再移除控制與方向字元並截到 MAX_LABEL_CHARS 字。
 *   頁面一律以一般文字輸出（React 會跳脫）。
 * - 出席人數：任一來源列的出席人數為 1 到 4 人時不回傳數字（null），與 D3 的小人數門檻一致；
 *   為避免用整場出席總數減其他列反推，被隱藏的列合計至少要有 ATTENDANCE_PRIVACY_MIN_COUNT 人，
 *   不夠就連同出席人數最少的其他列一起隱藏。
 *
 * 這個檔案的標籤會顯示在畫面上，已列入 ui-copy-glossary.test.ts 的畫面用 .ts 白名單。
 */

export type SourcePerformanceDb = Pick<PrismaClient, "$queryRaw">;

/** 推廣碼與連結參數合計最多列出的來源列數；「直接或未標記」與「其他」另外算。 */
export const MAX_SOURCE_ROWS = 10;
/** 畫面上來源名稱的最大字數（超過會加上「…」）。 */
export const MAX_LABEL_CHARS = 40;

export const DIRECT_SOURCE_LABEL = "直接或未標記";

export type SourceKind = "promo" | "utm" | "direct" | "other";

export type LiveSourcePerformanceRow = {
  /** 這份結果內唯一的鍵，給畫面當 key 用；不含任何使用者輸入。 */
  key: string;
  kind: SourceKind;
  /** 已清理、已截長的顯示名稱。 */
  label: string;
  /** kind 為 "other" 時，被合併的來源個數；其餘為 1。 */
  mergedSources: number;
  registrations: number;
  verified: number;
  /** 出席人數；1 到 4 人（或為了防反推而一併隱藏）時為 null。 */
  attendees: number | null;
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
  /** 是否有任一列的出席人數因人數太少而隱藏。 */
  attendanceWithheld: boolean;
};

export type SourceQueryRow = {
  kind: string;
  rank: bigint | number | null;
  promoKey: string | null;
  promoCode: string | null;
  utmSource: string | null;
  utmCampaign: string | null;
  registrations: bigint | number;
  verified: bigint | number;
  attended: bigint | number;
  paidOrders: bigint | number;
  paidCents: bigint | number;
  groupCount: bigint | number;
};

const CONTROL_OR_DIRECTIONAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** 清理客戶端自報的字串：移除控制與方向字元、合併空白、截長。全空白時回傳 null。 */
export function sanitizeSourceText(value: string | null | undefined, maxChars = MAX_LABEL_CHARS): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(CONTROL_OR_DIRECTIONAL, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : cleaned;
}

function count(value: bigint | number | null | undefined) {
  return Number(value ?? 0);
}

function labelFor(row: SourceQueryRow, kind: SourceKind): string {
  if (kind === "direct") return DIRECT_SOURCE_LABEL;
  if (kind === "other") return `其他（${count(row.groupCount)} 個來源）`;
  if (kind === "promo") return sanitizeSourceText(row.promoCode) ?? "（沒有記錄推廣碼）";
  return `${sanitizeSourceText(row.utmSource) ?? "（未填來源）"} / ${sanitizeSourceText(row.utmCampaign) ?? "（未填活動）"}`;
}

/**
 * 小人數保護（與 D3 同一門檻）：出席 1 到 minCount-1 人的列不顯示數字；若被隱藏的列合計不到 minCount
 * 人，再加上出席人數最少的其他列，直到合計達到門檻或沒有其他列為止。0 人的列照常顯示 0。
 * 回傳每一列是否要隱藏。
 */
export function attendanceWithheldFlags(attendees: readonly number[], minCount = ATTENDANCE_PRIVACY_MIN_COUNT): boolean[] {
  const withheld = attendees.map((value) => value > 0 && value < minCount);
  if (!withheld.some(Boolean)) return withheld;
  let hiddenSum = attendees.reduce((sum, value, index) => (withheld[index] ? sum + value : sum), 0);
  const candidates = attendees
    .map((value, index) => ({ value, index }))
    .filter((item) => item.value > 0 && !withheld[item.index])
    .sort((a, b) => a.value - b.value || a.index - b.index);
  for (const candidate of candidates) {
    if (hiddenSum >= minCount) break;
    withheld[candidate.index] = true;
    hiddenSum += candidate.value;
  }
  return withheld;
}

/** 純計算：把資料庫的來源列轉成畫面用的列，並套用清理與出席隱私門檻。 */
export function buildSourcePerformance(rows: readonly SourceQueryRow[]): LiveSourcePerformance {
  const ordered = [...rows].sort((a, b) => {
    const rankA = a.kind === "direct" ? Number.MAX_SAFE_INTEGER - 1 : a.kind === "other" ? Number.MAX_SAFE_INTEGER : count(a.rank);
    const rankB = b.kind === "direct" ? Number.MAX_SAFE_INTEGER - 1 : b.kind === "other" ? Number.MAX_SAFE_INTEGER : count(b.rank);
    return rankA - rankB;
  });
  const flags = attendanceWithheldFlags(ordered.map((row) => count(row.attended)));
  const result: LiveSourcePerformanceRow[] = ordered.map((row, index) => {
    const kind: SourceKind = row.kind === "promo" || row.kind === "utm" || row.kind === "other" ? row.kind : "direct";
    const withheld = flags[index] === true;
    return {
      key: `${kind}-${index}`,
      kind,
      label: labelFor(row, kind),
      mergedSources: kind === "other" ? count(row.groupCount) : 1,
      registrations: count(row.registrations),
      verified: count(row.verified),
      attendees: withheld ? null : count(row.attended),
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
    attendanceWithheld: flags.some(Boolean),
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
  const rows = await db.$queryRaw<SourceQueryRow[]>(Prisma.sql`
    WITH regs AS (
      SELECT
        fs."id",
        (fs."verificationStatus" = 'VERIFIED') AS "verified",
        ac."id" AS "clickId",
        COALESCE(ac."referralCode", ac."affiliateId", 'unknown') AS "promoKey",
        ac."referralCode" AS "promoCode",
        CASE WHEN jsonb_typeof(fs."attribution" #> '{utm,source}') = 'string'
          THEN NULLIF(left(lower(btrim(fs."attribution" #>> '{utm,source}')), 80), '') END AS "utmSource",
        CASE WHEN jsonb_typeof(fs."attribution" #> '{utm,campaign}') = 'string'
          THEN NULLIF(left(lower(btrim(fs."attribution" #>> '{utm,campaign}')), 80), '') END AS "utmCampaign"
      FROM "FormSubmission" fs
      INNER JOIN "RegistrationForm" rf ON rf."id" = fs."formId" AND rf."vendorId" = ${vendorId}
      LEFT JOIN "AffiliateClick" ac ON ac."id" = fs."affiliateClickId" AND ac."vendorId" = ${vendorId}
      WHERE fs."liveId" = ${liveId}
    ), order_totals AS (
      -- Same definition of a sale as the rest of the report: payment paid AND the order fulfilled.
      SELECT pt."metadata"->>'formSubmissionId' AS "formSubmissionId",
        COUNT(DISTINCT pt."id") AS "paidOrders",
        COALESCE(SUM(pt."grossAmountCents"), 0) AS "paidCents"
      FROM "PaymentTransaction" pt
      INNER JOIN "CommerceOrder" co
        ON co."vendorId" = ${vendorId} AND co."primaryPaymentTransactionId" = pt."id"
      WHERE pt."vendorId" = ${vendorId}
        AND pt."status" = 'paid'
        AND co."status" IN ('paid', 'partially_refunded')
        AND pt."metadata"->>'sourceLiveId' = ${liveId}
      GROUP BY 1
    ), per_registration AS (
      SELECT
        r."verified",
        CASE WHEN r."clickId" IS NOT NULL THEN r."promoKey" END AS "gPromo",
        CASE WHEN r."clickId" IS NOT NULL THEN r."promoCode" END AS "gCode",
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
        MAX("gCode") AS "promoCode",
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
    SELECT 'direct'::text AS "kind", NULL::bigint AS "rank", NULL::text AS "promoKey", NULL::text AS "promoCode",
      NULL::text AS "utmSource", NULL::text AS "utmCampaign",
      g."registrations"::bigint AS "registrations", g."verified"::bigint AS "verified", g."attended"::bigint AS "attended",
      g."paidOrders"::bigint AS "paidOrders", g."paidCents"::bigint AS "paidCents", 1::bigint AS "groupCount"
    FROM grouped g
    WHERE g."gPromo" IS NULL AND g."gSource" IS NULL AND g."gCampaign" IS NULL
    UNION ALL
    SELECT CASE WHEN k."gPromo" IS NOT NULL THEN 'promo' ELSE 'utm' END, k."rn"::bigint, k."gPromo", k."promoCode",
      k."gSource", k."gCampaign",
      k."registrations"::bigint, k."verified"::bigint, k."attended"::bigint,
      k."paidOrders"::bigint, k."paidCents"::bigint, 1::bigint
    FROM ranked k
    WHERE k."rn" <= ${limit}
    UNION ALL
    SELECT 'other'::text, NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
      SUM(k."registrations")::bigint, SUM(k."verified")::bigint, SUM(k."attended")::bigint,
      SUM(k."paidOrders")::bigint, SUM(k."paidCents")::bigint, COUNT(*)::bigint
    FROM ranked k
    WHERE k."rn" > ${limit}
    HAVING COUNT(*) > 0
  `);
  return buildSourcePerformance(rows);
}

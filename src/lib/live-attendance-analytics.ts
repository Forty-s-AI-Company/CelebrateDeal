import type { PrismaClient } from "@prisma/client";

/**
 * WO-D3：單場報表的「出席」區塊（出席人數、出席率、平均與中位觀看時間、觀看時間分布）。
 *
 * 資料來源（都由伺服器寫入，瀏覽器不送任何數字）：
 * - LiveRegistrationAttendance：哪一筆已驗證報名曾被放行進場（含回放）。
 * - LiveWatchProgress.watchedSeconds：那筆報名在自己的場次「播放中」被累計的秒數（回放不累計）。
 *
 * 隱私：這裡只回傳彙總數字。查詢只選 formSubmissionId 與 watchedSeconds，不讀姓名、Email、
 * 電話或任何報名內容，回傳值也不含任何報名 id，所以頁面拿不到、也送不出個人層級資料。
 * 個人層級（誰出席、看多久）要先確認隱私通知，屬第二階段（報告 11.4）。
 *
 * 小人數保護（負責人 2026-12-06 決定）：
 * - 出席者少於 ATTENDANCE_PRIVACY_MIN_COUNT 人時，只回傳出席人數與出席率；平均、中位數與分布
 *   在這裡就不回傳（null／空陣列），頁面拿不到，所以也不可能顯示。
 * - 分布中人數 1 到 4 的組別，與相鄰組別合併，直到每一組都是 0 人或至少 5 人。每一組都顯示確切
 *   人數、沒有隱藏的格子，所以無法用「總人數減其他組」反推出小組人數（只標「少於 5」做不到這點）。
 * - 平均與中位數在回傳前就取整到「整分鐘」（D3 審查 MAJOR-1），頁面拿不到秒數。
 *
 * 殘餘風險（D3 審查 MAJOR-1，已列入給律師的隱私清單，報告 11.4）：門檻只防「單次查看」就反推。
 * - 前後相減：出席者陸續進場時（常青、指定場次最明顯），比較前後兩次的平均就能推算新進場者的
 *   觀看時間；取整到分鐘後誤差約為「人數 × 30 秒」，仍可能推出大概。
 * - 灌假出席者：商家用自己的報名湊滿 5 人（例如只看回放、以 0 分計），就能推算真實觀眾的觀看時間。
 *
 * 租戶邊界：三個查詢都帶 vendorId 與 liveId；attendance 與 progress 另外要求關聯的報名
 * 屬於同一個 live、已驗證，且報名表屬於同一個 vendor（schema 的複合外鍵已綁定，查詢仍自己加條件）。
 *
 * 指定場次與常青直播：先只算整場合計，不分場次（docs/domain-workflows.md「單場報表的出席區塊」）。
 *
 * 這個檔案的標籤會顯示在畫面上，已列入 ui-copy-glossary.test.ts 的畫面用 .ts 白名單。
 */

export type AttendanceDb = Pick<PrismaClient, "formSubmission" | "liveRegistrationAttendance" | "liveWatchProgress">;

export type WatchTimeBucketKey = "under5" | "from5to15" | "from15to30" | "atLeast30";

/** 小人數保護門檻：出席者或分布的一組少於這個人數時不單獨顯示。 */
export const ATTENDANCE_PRIVACY_MIN_COUNT = 5;

export type WatchTimeBucket = {
  /** 原始組別的鍵；合併後的組以 + 串接，例如 `under5+from5to15`。 */
  key: string;
  label: string;
  /** 下限（含），秒。 */
  minSeconds: number;
  /** 上限（不含），秒；最後一級沒有上限。 */
  maxSeconds: number | null;
  count: number;
};

export type LiveAttendanceSummary = {
  /** 這場直播、這個商家完成 Email 驗證的報名數（出席率的分母）。 */
  verifiedRegistrations: number;
  /** 上述報名中有出席紀錄的人數。 */
  attendees: number;
  /** 出席 ÷ 已驗證報名，百分比取到小數一位；沒有已驗證報名時為 null。 */
  attendanceRatePercent: number | null;
  /**
   * 出席者少於 ATTENDANCE_PRIVACY_MIN_COUNT 人（且至少 1 人）時為 true：
   * 平均、中位數與分布都不回傳。
   */
  watchTimeWithheld: boolean;
  /** 出席者的平均觀看時間，以秒表示但已四捨五入到整分鐘（60 的倍數）；沒有出席者或 watchTimeWithheld 時為 null。 */
  averageWatchedSeconds: number | null;
  /** 出席者觀看時間的中位數（偶數筆取中間兩筆的平均），以秒表示但已四捨五入到整分鐘。沒有出席者或 watchTimeWithheld 時為 null。 */
  medianWatchedSeconds: number | null;
  /**
   * 出席者依觀看時間分組的人數，每組都是 0 人或至少 ATTENDANCE_PRIVACY_MIN_COUNT 人；
   * 各組相加等於 attendees。watchTimeWithheld 或沒有出席者時為空陣列。
   */
  buckets: WatchTimeBucket[];
  /** 有小組因人數 1 到 4 而與相鄰組別合併時為 true。 */
  bucketsMerged: boolean;
};

const MINUTE = 60;

const BUCKETS: ReadonlyArray<Omit<WatchTimeBucket, "count">> = [
  { key: "under5", label: "0–5 分鐘", minSeconds: 0, maxSeconds: 5 * MINUTE },
  { key: "from5to15", label: "5–15 分鐘", minSeconds: 5 * MINUTE, maxSeconds: 15 * MINUTE },
  { key: "from15to30", label: "15–30 分鐘", minSeconds: 15 * MINUTE, maxSeconds: 30 * MINUTE },
  { key: "atLeast30", label: "30 分鐘以上", minSeconds: 30 * MINUTE, maxSeconds: null },
];

/** 四捨五入到整分鐘，回傳秒數（60 的倍數）。 */
export function roundToMinute(seconds: number) {
  return Math.round(seconds / MINUTE) * MINUTE;
}

function cleanSeconds(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 中位數：排序後取中間；偶數筆取中間兩筆的平均。空陣列回傳 null。 */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 依觀看秒數分成四組的原始人數（未做小人數保護，只在這個檔案內與測試使用）。 */
export function bucketWatchTimes(seconds: readonly number[]): WatchTimeBucket[] {
  const values = seconds.map(cleanSeconds);
  return BUCKETS.map((bucket) => ({
    ...bucket,
    count: values.filter((value) => value >= bucket.minSeconds && (bucket.maxSeconds === null || value < bucket.maxSeconds)).length,
  }));
}

function bucketLabel(minSeconds: number, maxSeconds: number | null) {
  if (minSeconds === 0 && maxSeconds === null) return "所有出席者";
  if (maxSeconds === null) return `${minSeconds / MINUTE} 分鐘以上`;
  return `${minSeconds / MINUTE}–${maxSeconds / MINUTE} 分鐘`;
}

function combine(a: WatchTimeBucket, b: WatchTimeBucket): WatchTimeBucket {
  return {
    key: `${a.key}+${b.key}`,
    label: bucketLabel(a.minSeconds, b.maxSeconds),
    minSeconds: a.minSeconds,
    maxSeconds: b.maxSeconds,
    count: a.count + b.count,
  };
}

/**
 * 小人數保護：由短到長把人數 1 到 minCount-1 的組併入下一組，直到這組是 0 人或至少 minCount 人；
 * 最後剩下的小組再往前併。總人數至少 minCount 時，結果每組都是 0 人或至少 minCount 人。
 */
export function mergeSmallBuckets(buckets: readonly WatchTimeBucket[], minCount = ATTENDANCE_PRIVACY_MIN_COUNT) {
  const isSafe = (bucket: WatchTimeBucket) => bucket.count === 0 || bucket.count >= minCount;
  const groups: WatchTimeBucket[] = [];
  let open: WatchTimeBucket | null = null;
  for (const bucket of buckets) {
    open = open ? combine(open, bucket) : { ...bucket };
    if (isSafe(open)) {
      groups.push(open);
      open = null;
    }
  }
  while (open) {
    const previous = groups.pop();
    if (!previous) {
      groups.push(open);
      break;
    }
    open = combine(previous, open);
    if (isSafe(open)) {
      groups.push(open);
      open = null;
    }
  }
  return { buckets: groups, merged: groups.length < buckets.length };
}

/**
 * 純計算：由已驗證報名數與每位出席者的觀看秒數算出彙總，並套用小人數保護。
 * 沒有觀看進度的出席者以 0 秒計（例如只進場一次、還沒到第一次累計）。
 */
export function summarizeLiveAttendance(input: {
  verifiedRegistrations: number;
  attendeeWatchedSeconds: readonly number[];
}): LiveAttendanceSummary {
  const verifiedRegistrations = Math.max(0, Math.floor(input.verifiedRegistrations));
  const seconds = input.attendeeWatchedSeconds.map(cleanSeconds);
  const attendees = seconds.length;
  const attendanceRatePercent = verifiedRegistrations > 0
    ? Math.round((Math.min(attendees, verifiedRegistrations) / verifiedRegistrations) * 1000) / 10
    : null;
  if (attendees < ATTENDANCE_PRIVACY_MIN_COUNT) {
    return {
      verifiedRegistrations,
      attendees,
      attendanceRatePercent,
      watchTimeWithheld: attendees > 0,
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
      buckets: [],
      bucketsMerged: false,
    };
  }
  const merged = mergeSmallBuckets(bucketWatchTimes(seconds));
  return {
    verifiedRegistrations,
    attendees,
    attendanceRatePercent,
    watchTimeWithheld: false,
    averageWatchedSeconds: roundToMinute(seconds.reduce((sum, value) => sum + value, 0) / attendees),
    medianWatchedSeconds: roundToMinute(medianOf(seconds)!),
    buckets: merged.buckets,
    bucketsMerged: merged.merged,
  };
}

/** 觀看時間的白話格式，只到分鐘：不到 1 分、約 12 分、約 1 小時 5 分。 */
export function formatWatchDuration(totalSeconds: number) {
  const minutes = Math.round(cleanSeconds(totalSeconds) / MINUTE);
  if (minutes === 0) return "不到 1 分";
  if (minutes < 60) return `約 ${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `約 ${hours} 小時` : `約 ${hours} 小時 ${rest} 分`;
}

/**
 * 已驗證、屬於這場直播，且報名表屬於這個商家的報名。單場報表的「Email 已驗證」卡片與出席率的
 * 分母用同一個條件，而且只查一次（D3 審查 nit-1）。
 */
export function verifiedRegistrationWhere(scope: { vendorId: string; liveId: string }) {
  return { liveId: scope.liveId, verificationStatus: "VERIFIED" as const, form: { vendorId: scope.vendorId } };
}

/**
 * 載入單場出席彙總。呼叫前必須已確認 liveId 屬於 vendorId（單場報表以
 * `live.findFirst({ id, vendorId })` 找不到時回 404）；這裡的每個查詢仍各自帶兩者。
 *
 * `verifiedRegistrations`：呼叫端已用 verifiedRegistrationWhere(scope) 數過時傳入（數字或進行中的
 * 查詢），避免重複查詢；沒傳時這裡自己數。
 */
export async function loadLiveAttendanceSummary(
  db: AttendanceDb,
  scope: { vendorId: string; liveId: string },
  verifiedRegistrations?: number | Promise<number>,
): Promise<LiveAttendanceSummary> {
  const registration = verifiedRegistrationWhere(scope);
  const [verifiedCount, attendances, progress] = await Promise.all([
    verifiedRegistrations ?? db.formSubmission.count({ where: registration }),
    db.liveRegistrationAttendance.findMany({
      where: { vendorId: scope.vendorId, liveId: scope.liveId, formSubmission: registration },
      select: { formSubmissionId: true },
    }),
    db.liveWatchProgress.findMany({
      where: { vendorId: scope.vendorId, liveId: scope.liveId, formSubmission: registration },
      select: { formSubmissionId: true, watchedSeconds: true },
    }),
  ]);
  const watchedBySubmission = new Map(progress.map((row) => [row.formSubmissionId, row.watchedSeconds]));
  const attendeeIds = new Set(attendances.map((row) => row.formSubmissionId));
  return summarizeLiveAttendance({
    verifiedRegistrations: verifiedCount,
    attendeeWatchedSeconds: [...attendeeIds].map((id) => watchedBySubmission.get(id) ?? 0),
  });
}

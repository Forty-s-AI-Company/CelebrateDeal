import { describe, expect, it, vi } from "vitest";
import {
  ATTENDANCE_PRIVACY_MIN_COUNT,
  bucketWatchTimes,
  formatWatchDuration,
  loadLiveAttendanceSummary,
  medianOf,
  mergeSmallBuckets,
  roundToMinute,
  summarizeLiveAttendance,
  verifiedRegistrationWhere,
  type AttendanceDb,
} from "./live-attendance-analytics";

const MINUTE = 60;

describe("medianOf", () => {
  it("空陣列沒有中位數", () => {
    expect(medianOf([])).toBeNull();
  });

  it("奇數筆取排序後正中間那筆，與輸入順序無關", () => {
    expect(medianOf([900, 60, 3_000])).toBe(900);
    expect(medianOf([5])).toBe(5);
  });

  it("偶數筆取中間兩筆的平均", () => {
    expect(medianOf([600, 0, 1_200, 300])).toBe(450);
    expect(medianOf([1, 2])).toBe(1.5);
  });

  it("不改動傳入的陣列", () => {
    const values = [3, 1, 2];
    medianOf(values);
    expect(values).toEqual([3, 1, 2]);
  });
});

describe("summarizeLiveAttendance", () => {
  it("沒有出席者時，比例與時間都是 null（畫面顯示「還沒有資料」而不是 0%）", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 12, attendeeWatchedSeconds: [] });
    expect(summary).toMatchObject({
      verifiedRegistrations: 12,
      attendees: 0,
      watchTimeWithheld: false,
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
      buckets: [],
    });
  });

  it("沒有已驗證報名時出席率為 null，不會除以零", () => {
    expect(summarizeLiveAttendance({ verifiedRegistrations: 0, attendeeWatchedSeconds: [] }).attendanceRatePercent).toBeNull();
  });

  it("門檻常數是 5", () => {
    expect(ATTENDANCE_PRIVACY_MIN_COUNT).toBe(5);
  });

  it("單筆：只回出席人數與出席率，觀看時間與分布不回傳", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 4, attendeeWatchedSeconds: [12 * MINUTE] });
    expect(summary).toEqual({
      verifiedRegistrations: 4,
      attendees: 1,
      attendanceRatePercent: 25,
      watchTimeWithheld: true,
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
      buckets: [],
      bucketsMerged: false,
    });
  });

  it("4 位出席者：仍然不回傳觀看時間與分布", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 8, attendeeWatchedSeconds: [MINUTE, 10 * MINUTE, 20 * MINUTE, 40 * MINUTE] });
    expect(summary).toMatchObject({
      attendees: 4,
      attendanceRatePercent: 50,
      watchTimeWithheld: true,
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
      buckets: [],
    });
  });

  it("5 位出席者：回傳平均、中位數與合併後的分布", () => {
    const summary = summarizeLiveAttendance({
      verifiedRegistrations: 10,
      attendeeWatchedSeconds: [MINUTE, 2 * MINUTE, 3 * MINUTE, 4 * MINUTE, 40 * MINUTE],
    });
    expect(summary).toMatchObject({
      attendees: 5,
      attendanceRatePercent: 50,
      watchTimeWithheld: false,
      averageWatchedSeconds: 10 * MINUTE,
      medianWatchedSeconds: 3 * MINUTE,
      bucketsMerged: true,
    });
    // 0–5 分鐘 4 人、30 分鐘以上 1 人：都太小，合併成一組。
    expect(summary.buckets.map((bucket) => [bucket.label, bucket.count])).toEqual([["所有出席者", 5]]);
  });

  it("每組都至少 5 人時不合併，四組照原樣", () => {
    const seconds = [
      ...Array(5).fill(MINUTE),
      ...Array(6).fill(10 * MINUTE),
      ...Array(7).fill(20 * MINUTE),
      ...Array(8).fill(45 * MINUTE),
    ];
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 30, attendeeWatchedSeconds: seconds });
    expect(summary.bucketsMerged).toBe(false);
    expect(summary.buckets.map((bucket) => [bucket.label, bucket.count])).toEqual([
      ["0–5 分鐘", 5],
      ["5–15 分鐘", 6],
      ["15–30 分鐘", 7],
      ["30 分鐘以上", 8],
    ]);
  });

  it("平均與中位數在回傳前就四捨五入到整分鐘（D3 審查 MAJOR-1）；出席率取到小數一位", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 9, attendeeWatchedSeconds: [100, 101, 100, 101, 100, 101] });
    expect(summary.attendanceRatePercent).toBe(66.7);
    // 100.5 秒 → 約 1.7 分 → 2 分
    expect(summary.averageWatchedSeconds).toBe(2 * MINUTE);
    expect(summary.medianWatchedSeconds).toBe(2 * MINUTE);
  });

  it("回傳的平均與中位數一定是整分鐘，前後只差一位出席者也看不出秒數", () => {
    const base = [61, 122, 183, 244, 305, 366, 427];
    for (let extra = 0; extra < 400; extra += 7) {
      const summary = summarizeLiveAttendance({ verifiedRegistrations: 20, attendeeWatchedSeconds: [...base, extra] });
      expect(summary.averageWatchedSeconds! % MINUTE, String(extra)).toBe(0);
      expect(summary.medianWatchedSeconds! % MINUTE, String(extra)).toBe(0);
    }
    // 平均 29 秒取整為 0；30 秒以上進位
    expect(summarizeLiveAttendance({ verifiedRegistrations: 5, attendeeWatchedSeconds: [29, 29, 29, 29, 29] }).averageWatchedSeconds).toBe(0);
    expect(summarizeLiveAttendance({ verifiedRegistrations: 5, attendeeWatchedSeconds: [30, 30, 30, 30, 30] }).averageWatchedSeconds).toBe(MINUTE);
  });

  it("roundToMinute 四捨五入到 60 的倍數", () => {
    expect(roundToMinute(0)).toBe(0);
    expect(roundToMinute(29)).toBe(0);
    expect(roundToMinute(30)).toBe(60);
    expect(roundToMinute(1_364)).toBe(23 * MINUTE);
  });

  it("中位數不受少數看很久的人影響", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 5, attendeeWatchedSeconds: [60, 120, 180, 240, 36_000] });
    expect(summary.medianWatchedSeconds).toBe(180);
    expect(summary.averageWatchedSeconds).toBe(7_320);
  });

  it("負數或非數字的秒數以 0 計，出席率不超過 100%", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 1, attendeeWatchedSeconds: [-5, Number.NaN, 0, 0, 0] });
    expect(summary.averageWatchedSeconds).toBe(0);
    expect(summary.buckets[0]).toMatchObject({ key: "under5", count: 5 });
    expect(summary.attendanceRatePercent).toBe(100);
  });
});

describe("bucketWatchTimes", () => {
  it("分界值算在較長的那一組，各組相加等於人數", () => {
    const seconds = [0, 5 * MINUTE - 1, 5 * MINUTE, 15 * MINUTE - 1, 15 * MINUTE, 30 * MINUTE - 1, 30 * MINUTE, 3 * 60 * MINUTE];
    const buckets = bucketWatchTimes(seconds);
    expect(buckets.map((bucket) => bucket.count)).toEqual([2, 2, 2, 2]);
    expect(buckets.map((bucket) => bucket.label)).toEqual(["0–5 分鐘", "5–15 分鐘", "15–30 分鐘", "30 分鐘以上"]);
  });
});

describe("mergeSmallBuckets（分布小組保護）", () => {
  const groups = (counts: number[]) => mergeSmallBuckets(bucketWatchTimes(counts.flatMap((count, index) => Array(count).fill([0, 5, 15, 30][index]! * MINUTE))));
  const shown = (counts: number[]) => groups(counts).buckets.map((bucket) => [bucket.label, bucket.count]);

  it("1 到 4 人的組併入相鄰組，直到每組都是 0 人或至少 5 人", () => {
    expect(shown([2, 0, 3, 7])).toEqual([["0–30 分鐘", 5], ["30 分鐘以上", 7]]);
    expect(shown([0, 3, 5, 0])).toEqual([["0–5 分鐘", 0], ["5–30 分鐘", 8], ["30 分鐘以上", 0]]);
    expect(shown([5, 6, 1, 0])).toEqual([["0–5 分鐘", 5], ["5 分鐘以上", 7]]);
  });

  it("最後剩下的小組往前併；必要時併成「所有出席者」", () => {
    expect(shown([6, 0, 0, 1])).toEqual([["所有出席者", 7]]);
    expect(shown([5, 0, 0, 4])).toEqual([["所有出席者", 9]]);
    expect(shown([7, 5, 0, 2])).toEqual([["0–5 分鐘", 7], ["5 分鐘以上", 7]]);
  });

  it("任何結果都沒有 1 到 4 人的組，總數不變；沒有合併時 merged 為 false", () => {
    for (const counts of [[1, 1, 1, 2], [4, 4, 4, 4], [0, 0, 0, 5], [9, 1, 9, 1], [1, 9, 1, 9], [3, 0, 0, 3]]) {
      const result = groups(counts);
      for (const bucket of result.buckets) expect(bucket.count === 0 || bucket.count >= ATTENDANCE_PRIVACY_MIN_COUNT, String(counts)).toBe(true);
      expect(result.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(counts.reduce((a, b) => a + b, 0));
    }
    expect(groups([5, 0, 6, 0]).merged).toBe(false);
  });
});

describe("formatWatchDuration", () => {
  it("只顯示到分鐘，用白話的分、小時表示", () => {
    expect(formatWatchDuration(0)).toBe("不到 1 分");
    expect(formatWatchDuration(29)).toBe("不到 1 分");
    expect(formatWatchDuration(45)).toBe("約 1 分");
    expect(formatWatchDuration(12 * MINUTE)).toBe("約 12 分");
    expect(formatWatchDuration(12 * MINUTE + 30)).toBe("約 13 分");
    expect(formatWatchDuration(60 * MINUTE)).toBe("約 1 小時");
    expect(formatWatchDuration(65 * MINUTE + 10)).toBe("約 1 小時 5 分");
    expect(formatWatchDuration(-1)).toBe("不到 1 分");
  });
});

describe("loadLiveAttendanceSummary", () => {
  function fakeDb(rows: {
    verified: number;
    attendances: { formSubmissionId: string }[];
    progress: { formSubmissionId: string; watchedSeconds: number }[];
  }) {
    const db = {
      formSubmission: { count: vi.fn().mockResolvedValue(rows.verified) },
      liveRegistrationAttendance: { findMany: vi.fn().mockResolvedValue(rows.attendances) },
      liveWatchProgress: { findMany: vi.fn().mockResolvedValue(rows.progress) },
    };
    return db;
  }

  it("每個查詢都綁 vendorId、liveId，且關聯的報名必須是同一場、已驗證、同一商家的報名表", async () => {
    const db = fakeDb({ verified: 0, attendances: [], progress: [] });
    await loadLiveAttendanceSummary(db as unknown as AttendanceDb, { vendorId: "vendor-a", liveId: "live-a" });

    const registration = { liveId: "live-a", verificationStatus: "VERIFIED", form: { vendorId: "vendor-a" } };
    expect(db.formSubmission.count).toHaveBeenCalledWith({ where: registration });
    expect(db.liveRegistrationAttendance.findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-a", liveId: "live-a", formSubmission: registration },
      select: { formSubmissionId: true },
    });
    expect(db.liveWatchProgress.findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-a", liveId: "live-a", formSubmission: registration },
      select: { formSubmissionId: true, watchedSeconds: true },
    });
  });

  it("呼叫端傳入已驗證報名數時不再自己查（D3 審查 nit-1）", async () => {
    const db = fakeDb({ verified: 999, attendances: [], progress: [] });
    const summary = await loadLiveAttendanceSummary(db as unknown as AttendanceDb, { vendorId: "vendor-a", liveId: "live-a" }, Promise.resolve(8));
    expect(db.formSubmission.count).not.toHaveBeenCalled();
    expect(summary.verifiedRegistrations).toBe(8);
    expect(verifiedRegistrationWhere({ vendorId: "vendor-a", liveId: "live-a" })).toEqual({ liveId: "live-a", verificationStatus: "VERIFIED", form: { vendorId: "vendor-a" } });
  });

  it("只讀報名 id 與秒數，不選姓名、Email 或報名內容", async () => {
    const db = fakeDb({ verified: 0, attendances: [], progress: [] });
    await loadLiveAttendanceSummary(db as unknown as AttendanceDb, { vendorId: "vendor-a", liveId: "live-a" });
    const selected = [
      ...Object.keys(db.liveRegistrationAttendance.findMany.mock.calls[0]![0].select),
      ...Object.keys(db.liveWatchProgress.findMany.mock.calls[0]![0].select),
    ];
    expect(selected.sort()).toEqual(["formSubmissionId", "formSubmissionId", "watchedSeconds"]);
  });

  it("以出席者為母體：沒有觀看進度的出席者算 0 秒，沒有出席紀錄的進度不算", async () => {
    const db = fakeDb({
      verified: 10,
      attendances: ["s1", "s2", "s3", "s4", "s5", "s6"].map((formSubmissionId) => ({ formSubmissionId })),
      progress: [
        { formSubmissionId: "s1", watchedSeconds: 20 * MINUTE },
        { formSubmissionId: "s2", watchedSeconds: 40 * MINUTE },
        { formSubmissionId: "s3", watchedSeconds: 10 * MINUTE },
        { formSubmissionId: "s4", watchedSeconds: 10 * MINUTE },
        { formSubmissionId: "s5", watchedSeconds: 10 * MINUTE },
        { formSubmissionId: "orphan", watchedSeconds: 90 * MINUTE },
      ],
    });
    const summary = await loadLiveAttendanceSummary(db as unknown as AttendanceDb, { vendorId: "vendor-a", liveId: "live-a" });
    // s6 has no progress (0 s); the orphan progress row has no attendance and is ignored.
    expect(summary.attendees).toBe(6);
    expect(summary.attendanceRatePercent).toBe(60);
    expect(summary.medianWatchedSeconds).toBe(10 * MINUTE);
    expect(summary.averageWatchedSeconds).toBe(15 * MINUTE);
    expect(summary.buckets.map((bucket) => [bucket.label, bucket.count])).toEqual([["所有出席者", 6]]);
    expect(JSON.stringify(summary)).not.toMatch(/"s\d"|orphan/);
  });
});

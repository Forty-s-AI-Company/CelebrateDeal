import { describe, expect, it, vi } from "vitest";
import {
  formatWatchDuration,
  loadLiveAttendanceSummary,
  medianOf,
  summarizeLiveAttendance,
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
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
    });
    expect(summary.buckets.map((bucket) => bucket.count)).toEqual([0, 0, 0, 0]);
  });

  it("沒有已驗證報名時出席率為 null，不會除以零", () => {
    expect(summarizeLiveAttendance({ verifiedRegistrations: 0, attendeeWatchedSeconds: [] }).attendanceRatePercent).toBeNull();
  });

  it("單筆：出席率、平均、中位數與分組都來自那一筆", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 4, attendeeWatchedSeconds: [12 * MINUTE] });
    expect(summary).toMatchObject({
      attendees: 1,
      attendanceRatePercent: 25,
      averageWatchedSeconds: 720,
      medianWatchedSeconds: 720,
    });
    expect(summary.buckets.map((bucket) => [bucket.key, bucket.count])).toEqual([
      ["under5", 0],
      ["from5to15", 1],
      ["from15to30", 0],
      ["atLeast30", 0],
    ]);
  });

  it("分界值算在較長的那一組，各組相加等於出席人數", () => {
    const seconds = [0, 5 * MINUTE - 1, 5 * MINUTE, 15 * MINUTE - 1, 15 * MINUTE, 30 * MINUTE - 1, 30 * MINUTE, 3 * 60 * MINUTE];
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 10, attendeeWatchedSeconds: seconds });
    expect(summary.buckets.map((bucket) => bucket.count)).toEqual([2, 2, 2, 2]);
    expect(summary.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(summary.attendees);
    expect(summary.buckets.map((bucket) => bucket.label)).toEqual(["0–5 分鐘", "5–15 分鐘", "15–30 分鐘", "30 分鐘以上"]);
  });

  it("平均與中位數四捨五入到整秒；出席率取到小數一位", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 3, attendeeWatchedSeconds: [100, 101] });
    expect(summary.attendanceRatePercent).toBe(66.7);
    expect(summary.averageWatchedSeconds).toBe(101);
    expect(summary.medianWatchedSeconds).toBe(101);
  });

  it("中位數不受少數看很久的人影響", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 5, attendeeWatchedSeconds: [60, 120, 180, 240, 36_000] });
    expect(summary.medianWatchedSeconds).toBe(180);
    expect(summary.averageWatchedSeconds).toBe(7_320);
  });

  it("負數或非數字的秒數以 0 計，出席率不超過 100%", () => {
    const summary = summarizeLiveAttendance({ verifiedRegistrations: 1, attendeeWatchedSeconds: [-5, Number.NaN] });
    expect(summary.averageWatchedSeconds).toBe(0);
    expect(summary.buckets[0]!.count).toBe(2);
    expect(summary.attendanceRatePercent).toBe(100);
  });
});

describe("formatWatchDuration", () => {
  it("用白話的秒、分、小時表示", () => {
    expect(formatWatchDuration(0)).toBe("0 秒");
    expect(formatWatchDuration(45)).toBe("45 秒");
    expect(formatWatchDuration(12 * MINUTE)).toBe("12 分");
    expect(formatWatchDuration(12 * MINUTE + 30)).toBe("12 分 30 秒");
    expect(formatWatchDuration(60 * MINUTE)).toBe("1 小時");
    expect(formatWatchDuration(65 * MINUTE + 59)).toBe("1 小時 5 分");
    expect(formatWatchDuration(-1)).toBe("0 秒");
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
      verified: 5,
      attendances: [{ formSubmissionId: "s1" }, { formSubmissionId: "s2" }, { formSubmissionId: "s3" }],
      progress: [
        { formSubmissionId: "s1", watchedSeconds: 20 * MINUTE },
        { formSubmissionId: "s2", watchedSeconds: 40 * MINUTE },
        { formSubmissionId: "orphan", watchedSeconds: 90 * MINUTE },
      ],
    });
    const summary = await loadLiveAttendanceSummary(db as unknown as AttendanceDb, { vendorId: "vendor-a", liveId: "live-a" });
    expect(summary.attendees).toBe(3);
    expect(summary.attendanceRatePercent).toBe(60);
    expect(summary.medianWatchedSeconds).toBe(20 * MINUTE);
    expect(summary.averageWatchedSeconds).toBe(20 * MINUTE);
    expect(summary.buckets.map((bucket) => bucket.count)).toEqual([1, 0, 1, 1]);
    expect(JSON.stringify(summary)).not.toMatch(/s1|s2|s3|orphan/);
  });
});

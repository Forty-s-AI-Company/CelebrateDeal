import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db";
import { loadLiveAttendanceSummary } from "@/lib/live-attendance-analytics";

// WO-D3 單場報表「出席」區塊的彙總，跑在可拋棄的 PostgreSQL：商家、報名表、直播、
// 報名、出席與觀看進度都是真的資料列（合成資料）。不呼叫任何外部服務。

vi.setConfig({ testTimeout: 30_000 });

const db = getDb();
const vendorIds: string[] = [];
const MINUTE = 60;
const now = new Date();

afterEach(async () => {
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

async function tenant() {
  const key = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: { name: `出席報表商家 ${key}`, slug: `attendance-analytics-${key}`, email: `vendor-${key}@example.test`, passwordHash: "synthetic-only" },
  });
  vendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "報名表", slug: `attendance-form-${key}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] },
  });
  const video = await db.video.create({
    data: { vendorId: vendor.id, title: "預錄影片", videoUrl: "https://media.example.test/attendance.mp4", durationSec: 3_600, status: "ready", sourceType: "url" },
  });
  return { vendor, form, video };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

function live(t: Tenant) {
  return db.live.create({
    data: {
      vendorId: t.vendor.id,
      formId: t.form.id,
      videoId: t.video.id,
      title: "出席報表直播",
      slug: `attendance-live-${randomUUID().slice(0, 12)}`,
      scheduledAt: now,
      status: "scheduled",
      streamMode: "vod",
    },
  });
}

function registration(formId: string, liveId: string, verified = true) {
  return db.formSubmission.create({
    data: {
      formId,
      liveId,
      name: "王小明",
      email: `lead-${randomUUID().slice(0, 8)}@example.test`,
      verificationStatus: verified ? "VERIFIED" : "UNVERIFIED",
      verifiedAt: verified ? now : null,
    },
  });
}

/** 出席，並可選擇記一筆觀看進度（秒）。 */
async function attend(vendorId: string, liveId: string, formSubmissionId: string, watchedSeconds?: number) {
  await db.liveRegistrationAttendance.create({
    data: { vendorId, liveId, formSubmissionId, firstAdmittedAt: now, lastAdmittedAt: now },
  });
  if (watchedSeconds !== undefined) {
    await db.liveWatchProgress.create({
      data: { vendorId, liveId, formSubmissionId, watchedSeconds, firstCreditedAt: now, lastCreditedAt: now },
    });
  }
}

/** 一次新增多位已驗證報名並出席；`undefined` 表示有出席但沒有觀看進度。 */
async function attendees(t: Tenant, liveId: string, watched: (number | undefined)[]) {
  for (const seconds of watched) {
    const s = await registration(t.form.id, liveId);
    await attend(t.vendor.id, liveId, s.id, seconds);
  }
}

describe("loadLiveAttendanceSummary（PostgreSQL）", () => {
  it("空資料：有已驗證報名但沒有人出席", async () => {
    const t = await tenant();
    const l = await live(t);
    await registration(t.form.id, l.id);
    await registration(t.form.id, l.id, false);

    const summary = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: l.id });

    expect(summary).toMatchObject({
      verifiedRegistrations: 1,
      attendees: 0,
      watchTimeWithheld: false,
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
      buckets: [],
    });
  });

  it("單筆：只回出席人數與出席率，觀看時間不回傳", async () => {
    const t = await tenant();
    const l = await live(t);
    await attendees(t, l.id, [17 * MINUTE]);
    await registration(t.form.id, l.id);

    const summary = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: l.id });

    expect(summary).toEqual({
      verifiedRegistrations: 2,
      attendees: 1,
      attendanceRatePercent: 50,
      watchTimeWithheld: true,
      averageWatchedSeconds: null,
      medianWatchedSeconds: null,
      buckets: [],
      bucketsMerged: false,
    });
  });

  it("4 人不顯示觀看時間；第 5 人出席後才回傳平均、中位數與分布", async () => {
    const t = await tenant();
    const l = await live(t);
    await attendees(t, l.id, [2 * MINUTE, 6 * MINUTE, 8 * MINUTE, 20 * MINUTE]);

    const four = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: l.id });
    expect(four).toMatchObject({ attendees: 4, attendanceRatePercent: 100, watchTimeWithheld: true, averageWatchedSeconds: null, buckets: [] });

    await attendees(t, l.id, [44 * MINUTE]);
    const five = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: l.id });
    expect(five).toMatchObject({
      attendees: 5,
      watchTimeWithheld: false,
      averageWatchedSeconds: 16 * MINUTE,
      medianWatchedSeconds: 8 * MINUTE,
      bucketsMerged: true,
    });
    // 1 / 2 / 1 / 1 人：每組都太小，合併成一組。
    expect(five.buckets.map((bucket) => [bucket.label, bucket.count])).toEqual([["所有出席者", 5]]);
  });

  it("中位數：偶數位出席者取中間兩位的平均；沒有進度的出席者算 0 秒；分布小組合併", async () => {
    const t = await tenant();
    const l = await live(t);
    await attendees(t, l.id, [undefined, 1, 2, 3, 4, 10, 11, 20, 25, 28].map((minutes) => (minutes === undefined ? undefined : minutes * MINUTE)));

    const summary = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: l.id });

    expect(summary.attendees).toBe(10);
    expect(summary.attendanceRatePercent).toBe(100);
    // 0, 1, 2, 3, 4, 10, 11, 20, 25, 28 分鐘 → 中間兩位 4 與 10 分鐘
    expect(summary.medianWatchedSeconds).toBe(7 * MINUTE);
    // 104 分 ÷ 10 = 10.4 分 → 取整為 10 分
    expect(summary.averageWatchedSeconds).toBe(10 * MINUTE);
    // 0–5 分鐘 5 人；5–15 分鐘 2 人與 15–30 分鐘 3 人各自太小 → 合併；30 分鐘以上 0 人照常顯示
    expect(summary.bucketsMerged).toBe(true);
    expect(summary.buckets.map((bucket) => [bucket.label, bucket.count])).toEqual([["0–5 分鐘", 5], ["5–30 分鐘", 5], ["30 分鐘以上", 0]]);
  });

  it("跨租戶不混入：別家商家的直播與資料、掛在本場但報名表屬於別家的報名，都不計入", async () => {
    const a = await tenant();
    const b = await tenant();
    const liveA = await live(a);
    const liveB = await live(b);

    await attendees(a, liveA.id, Array(5).fill(6 * MINUTE));
    // 別家商家自己的直播：大量出席與長時間觀看。
    await attendees(b, liveB.id, Array(5).fill(90 * MINUTE));
    // 報名表屬於商家 B、卻掛在商家 A 這場直播的報名（schema 允許），不算 A 的報名或出席。
    const foreignForm = await registration(b.form.id, liveA.id);
    await attend(a.vendor.id, liveA.id, foreignForm.id, 90 * MINUTE);

    const summaryA = await loadLiveAttendanceSummary(db, { vendorId: a.vendor.id, liveId: liveA.id });
    expect(summaryA).toMatchObject({
      verifiedRegistrations: 5,
      attendees: 5,
      attendanceRatePercent: 100,
      averageWatchedSeconds: 6 * MINUTE,
      medianWatchedSeconds: 6 * MINUTE,
    });
    expect(summaryA.buckets.map((bucket) => [bucket.label, bucket.count])).toEqual([["0–5 分鐘", 0], ["5–15 分鐘", 5], ["15–30 分鐘", 0], ["30 分鐘以上", 0]]);

    // 商家 B 拿商家 A 的直播 id 來查：拿不到 A 的出席或觀看時間。
    const crossed = await loadLiveAttendanceSummary(db, { vendorId: b.vendor.id, liveId: liveA.id });
    expect(crossed).toMatchObject({ attendees: 0, averageWatchedSeconds: null, buckets: [] });
    expect(crossed.verifiedRegistrations).toBe(1); // 只有那筆用 B 報名表掛到 A 直播的報名；它的出席列屬於 A，不算給 B。
  });

  it("跨直播不混入：同一商家另一場直播的出席與觀看時間不算進這一場", async () => {
    const t = await tenant();
    const first = await live(t);
    const second = await live(t);

    await attendees(t, first.id, Array(5).fill(2 * MINUTE));
    await attendees(t, second.id, Array(6).fill(45 * MINUTE));

    const summary = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: first.id });
    expect(summary).toMatchObject({
      verifiedRegistrations: 5,
      attendees: 5,
      averageWatchedSeconds: 2 * MINUTE,
      medianWatchedSeconds: 2 * MINUTE,
    });
    expect(summary.buckets.map((bucket) => bucket.count)).toEqual([5, 0, 0, 0]);
  });

  it("出席紀錄還在但報名已不是已驗證時不計入", async () => {
    const t = await tenant();
    const l = await live(t);
    const s = await registration(t.form.id, l.id);
    await attend(t.vendor.id, l.id, s.id, 20 * MINUTE);
    await db.formSubmission.update({ where: { id: s.id }, data: { verificationStatus: "UNVERIFIED" } });

    const summary = await loadLiveAttendanceSummary(db, { vendorId: t.vendor.id, liveId: l.id });
    expect(summary).toMatchObject({ verifiedRegistrations: 0, attendees: 0, attendanceRatePercent: null, watchTimeWithheld: false });
  });
});

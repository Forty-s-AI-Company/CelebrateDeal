import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db";
import {
  DIRECT_SOURCE_LABEL,
  MAX_LABEL_CHARS,
  MAX_SOURCE_ROWS,
  loadLiveSourcePerformance,
} from "@/lib/live-source-performance";

// WO-D2 單場報表「來源成效」，跑在可拋棄的 PostgreSQL：商家、報名表、直播、報名、推廣點擊、
// 出席、付款交易與訂單都是真的資料列（合成資料）。不呼叫任何外部服務。

vi.setConfig({ testTimeout: 30_000 });

const db = getDb();
const vendorIds: string[] = [];
const now = new Date();

afterEach(async () => {
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

async function tenant() {
  const key = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: { name: `來源成效商家 ${key}`, slug: `source-perf-${key}`, email: `vendor-${key}@example.test`, passwordHash: "synthetic-only" },
  });
  vendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "報名表", slug: `source-form-${key}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] },
  });
  const video = await db.video.create({
    data: { vendorId: vendor.id, title: "預錄影片", videoUrl: "https://media.example.test/source.mp4", durationSec: 3_600, status: "ready", sourceType: "url" },
  });
  const live = await db.live.create({
    data: {
      vendorId: vendor.id,
      formId: form.id,
      videoId: video.id,
      title: "來源成效直播",
      slug: `source-live-${randomUUID().slice(0, 12)}`,
      scheduledAt: now,
      status: "scheduled",
      streamMode: "vod",
    },
  });
  return { vendor, form, live };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

/** 同一個商家的第二場直播。 */
async function live2(t: Tenant) {
  const video = await db.video.findFirstOrThrow({ where: { vendorId: t.vendor.id } });
  return db.live.create({
    data: {
      vendorId: t.vendor.id,
      formId: t.form.id,
      videoId: video.id,
      title: "另一場直播",
      slug: `source-live2-${randomUUID().slice(0, 12)}`,
      scheduledAt: now,
      status: "scheduled",
      streamMode: "vod",
    },
  });
}

function scope(t: Tenant) {
  return { vendorId: t.vendor.id, liveId: t.live.id };
}

async function register(
  t: Tenant,
  options: { verified?: boolean; attribution?: Prisma.InputJsonValue; affiliateClickId?: string; attended?: boolean } = {},
) {
  const verified = options.verified ?? true;
  const submission = await db.formSubmission.create({
    data: {
      formId: t.form.id,
      liveId: t.live.id,
      name: "王小明",
      email: `lead-${randomUUID().slice(0, 8)}@example.test`,
      verificationStatus: verified ? "VERIFIED" : "UNVERIFIED",
      verifiedAt: verified ? now : null,
      ...(options.attribution ? { attribution: options.attribution } : {}),
      ...(options.affiliateClickId ? { affiliateClickId: options.affiliateClickId } : {}),
    },
  });
  if (options.attended) {
    await db.liveRegistrationAttendance.create({
      data: { vendorId: t.vendor.id, liveId: t.live.id, formSubmissionId: submission.id, firstAdmittedAt: now, lastAdmittedAt: now },
    });
  }
  return submission;
}

function utm(source?: string, campaign?: string): Prisma.InputJsonValue {
  return { landingPageId: "lp-synthetic", evidence: "client_reported", utm: { ...(source === undefined ? {} : { source }), ...(campaign === undefined ? {} : { campaign }) } };
}

function click(t: Tenant, referralCode: string) {
  return db.affiliateClick.create({
    data: { vendorId: t.vendor.id, liveId: t.live.id, referralCode, visitorId: `visitor-${randomUUID().slice(0, 8)}`, landingPath: "/form/synthetic" },
  });
}

async function order(
  t: Tenant,
  formSubmissionId: string,
  options: { amount?: number; paymentStatus?: string; orderStatus?: "paid" | "pending_payment" | "partially_refunded" | "expired"; sourceLiveId?: string } = {},
) {
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id,
      providerName: "synthetic",
      orderNumber: `SP-${randomUUID().slice(0, 12)}`,
      grossAmountCents: options.amount ?? 100_000,
      status: options.paymentStatus ?? "paid",
      metadata: { sourceLiveId: options.sourceLiveId ?? t.live.id, formSubmissionId },
    },
  });
  await db.commerceOrder.create({
    data: {
      vendorId: t.vendor.id,
      orderNumber: `SPO-${randomUUID().slice(0, 12)}`,
      checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"),
      primaryPaymentTransactionId: payment.id,
      status: options.orderStatus ?? "paid",
      subtotalAmountCents: options.amount ?? 100_000,
      totalAmountCents: options.amount ?? 100_000,
      buyerEncryptedEnvelope: "synthetic-not-real-pii",
      buyerMaskedName: "合成買家",
      buyerMaskedEmail: "s***@example.test",
    },
  });
}

describe("loadLiveSourcePerformance（PostgreSQL）", () => {
  it("沒有任何報名：沒有列、全部為 0", async () => {
    const t = await tenant();
    const result = await loadLiveSourcePerformance(db, scope(t));
    expect(result).toMatchObject({ rows: [], totalRegistrations: 0, hasMergedSources: false, attendanceWithheld: false });
  });

  it("沒有來源資料：全部歸「直接或未標記」", async () => {
    const t = await tenant();
    await register(t);
    await register(t, { verified: false });
    await register(t, { attribution: { landingPageId: "lp-synthetic", evidence: "client_reported" } });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ kind: "direct", label: DIRECT_SOURCE_LABEL, registrations: 3, verified: 2 });
  });

  it("推廣碼、連結參數與直接三種來源：各列報名數加總等於整場報名數，且每筆只算一個來源", async () => {
    const t = await tenant();
    const alpha = await click(t, "alpha-code");
    const beta = await click(t, "beta-code");
    await register(t, { affiliateClickId: alpha.id });
    await register(t, { affiliateClickId: alpha.id, verified: false });
    await register(t, { affiliateClickId: beta.id });
    // 同時有推廣碼與連結參數：以系統紀錄的推廣碼為準，不重複計算。
    await register(t, { affiliateClickId: beta.id, attribution: utm("newsletter", "spring") });
    await register(t, { attribution: utm("Newsletter ", "Spring") });
    await register(t, { attribution: utm("newsletter", "spring") });
    await register(t, { attribution: utm("facebook") });
    await register(t, { attribution: utm("", "") });
    await register(t);
    const total = await db.formSubmission.count({ where: { liveId: t.live.id } });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(total).toBe(9);
    expect(result.totalRegistrations).toBe(total);
    expect(result.rows.reduce((sum, row) => sum + row.registrations, 0)).toBe(total);
    const byLabel = new Map(result.rows.map((row) => [row.label, row]));
    expect(byLabel.get("alpha-code")).toMatchObject({ kind: "promo", registrations: 2, verified: 1 });
    expect(byLabel.get("beta-code")).toMatchObject({ kind: "promo", registrations: 2, verified: 2 });
    // 大小寫與前後空白歸成同一個來源。
    expect(byLabel.get("newsletter / spring")).toMatchObject({ kind: "utm", registrations: 2 });
    expect(byLabel.get("facebook / （未填活動）")).toMatchObject({ kind: "utm", registrations: 1 });
    // 空字串的連結參數與沒有來源的報名都是「直接或未標記」。
    expect(byLabel.get(DIRECT_SOURCE_LABEL)).toMatchObject({ kind: "direct", registrations: 2 });
    expect(new Set(result.rows.map((row) => row.key)).size).toBe(result.rows.length);
  });

  it("已付款訂單與金額只計伺服器紀錄：付款且訂單成立才算，部分退款仍算", async () => {
    const t = await tenant();
    const code = await click(t, "paid-code");
    const buyer = await register(t, { affiliateClickId: code.id });
    const lurker = await register(t, { affiliateClickId: code.id });
    const direct = await register(t);
    await order(t, buyer.id, { amount: 150_000 });
    await order(t, buyer.id, { amount: 50_000, orderStatus: "partially_refunded" });
    // 不算：訂單待付款、付款失敗、付款後訂單過期（售完退款）。
    await order(t, buyer.id, { amount: 99_000, paymentStatus: "pending", orderStatus: "pending_payment" });
    await order(t, lurker.id, { amount: 77_000, paymentStatus: "failed", orderStatus: "pending_payment" });
    await order(t, lurker.id, { amount: 66_000, orderStatus: "expired" });
    await order(t, direct.id, { amount: 30_000 });
    // 不算：交易屬於別場直播。
    await order(t, direct.id, { amount: 12_345, sourceLiveId: "another-live" });

    const result = await loadLiveSourcePerformance(db, scope(t));

    const promo = result.rows.find((row) => row.kind === "promo");
    const directRow = result.rows.find((row) => row.kind === "direct");
    expect(promo).toMatchObject({ paidOrders: 2, paidAmountCents: 200_000 });
    expect(directRow).toMatchObject({ paidOrders: 1, paidAmountCents: 30_000 });
    expect(result.totalPaidOrders).toBe(3);
    expect(result.totalPaidAmountCents).toBe(230_000);
  });

  it("出席沿用 D3 的條件：只算已驗證且有出席紀錄的報名，同一人只算一次；人數夠多的來源才顯示", async () => {
    const t = await tenant();
    const code = await click(t, "attend-code");
    const other = await click(t, "other-code");
    // 兩個來源各有 6 人出席、6 人未出席，都符合雙向門檻。
    for (const target of [code, other]) {
      for (let index = 0; index < 6; index += 1) await register(t, { affiliateClickId: target.id, attended: true });
      for (let index = 0; index < 6; index += 1) await register(t, { affiliateClickId: target.id });
    }
    // 未驗證卻有出席紀錄：不算出席（與 D3 的分母與分子一致）。
    await register(t, { affiliateClickId: code.id, verified: false, attended: true });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      expect(row).toMatchObject({ kind: "promo", verified: 12, attendees: 6, attendanceWithheld: false });
    }
    expect(result.rows.reduce((sum, row) => sum + row.registrations, 0)).toBe(25);
    expect(result.attendanceWithheld).toBe(false);
  });

  it("出席隱私（全有或全無）：一個來源出席 3 人、其他為 0，整欄隱藏，連 0 也不顯示", async () => {
    const t = await tenant();
    const solo = await click(t, "solo-code");
    for (let index = 0; index < 3; index += 1) await register(t, { affiliateClickId: solo.id, attended: true });
    await register(t, { affiliateClickId: solo.id });
    await register(t, { attribution: utm("podcast", "ep1") });
    await register(t);

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows.length).toBeGreaterThanOrEqual(3);
    for (const row of result.rows) expect(row, row.label).toMatchObject({ attendees: null, attendanceWithheld: true });
    expect(result.attendanceWithheld).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/"attendees":\d/u);
    expect(JSON.stringify(result)).not.toMatch(/王小明|@example\.test/u);
  });

  it("出席隱私：已驗證只有 1 人的來源，不論這個人有沒有出席，整欄都隱藏", async () => {
    for (const attended of [true, false]) {
      const t = await tenant();
      const big = await click(t, "big-code");
      const big2 = await click(t, "big2-code");
      for (const target of [big, big2]) {
        for (let index = 0; index < 5; index += 1) await register(t, { affiliateClickId: target.id, attended: true });
        for (let index = 0; index < 5; index += 1) await register(t, { affiliateClickId: target.id });
      }
      await register(t, { attribution: utm("podcast", "ep1"), attended });

      const result = await loadLiveSourcePerformance(db, scope(t));

      expect(result.attendanceWithheld, String(attended)).toBe(true);
      expect(result.rows.every((row) => row.attendanceWithheld && row.attendees === null)).toBe(true);
    }
  });

  it("出席隱私：複查反例（已驗證 12／11／20／1，出席 6／5／4／1）整欄隱藏，看不出推廣 D 那位有沒有出席", async () => {
    const t = await tenant();
    const plan: [string, number, number][] = [["code-a", 12, 6], ["code-b", 11, 5], ["code-c", 20, 4], ["code-d", 1, 1]];
    for (const [code, verified, attended] of plan) {
      const target = await click(t, code);
      for (let index = 0; index < verified; index += 1) await register(t, { affiliateClickId: target.id, attended: index < attended });
    }

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows).toHaveLength(4);
    expect(result.attendanceWithheld).toBe(true);
    for (const row of result.rows) expect(row, row.label).toMatchObject({ attendees: null, attendanceWithheld: true });
  });

  it("出席隱私：「直接或未標記」與「其他」也算在內，任何一列不達標就整欄隱藏；全部達標才顯示", async () => {
    const t = await tenant();
    const code = await click(t, "good-code");
    const fill = async (attribution: Prisma.InputJsonValue | undefined, verified: number, attended: number, clickId?: string) => {
      for (let index = 0; index < verified; index += 1) {
        await register(t, { ...(clickId ? { affiliateClickId: clickId } : {}), ...(attribution ? { attribution } : {}), attended: index < attended });
      }
    };
    await fill(undefined, 10, 5, code.id);
    await fill(undefined, 10, 5); // 直接或未標記：達標
    await fill(utm("s1", "c"), 10, 5);
    await fill(utm("s2", "c"), 10, 5);

    const allGood = await loadLiveSourcePerformance(db, scope(t), 3);
    expect(allGood.rows.map((row) => row.kind)).toEqual(["promo", "utm", "utm", "direct"]);
    expect(allGood.attendanceWithheld).toBe(false);
    expect(allGood.rows.map((row) => row.attendees)).toEqual([5, 5, 5, 5]);

    // 列數上限壓到 1：連結參數來源被併進「其他」，把它換成人數太少的來源，「其他」列不達標，整欄隱藏。
    const t3 = await tenant();
    const code3 = await click(t3, "good-code");
    for (let index = 0; index < 10; index += 1) await register(t3, { affiliateClickId: code3.id, attended: index < 5 });
    for (let index = 0; index < 10; index += 1) await register(t3, { attended: index < 5 });
    for (let index = 0; index < 4; index += 1) await register(t3, { attribution: utm("s1", "c"), attended: index < 1 });
    const weakOther = await loadLiveSourcePerformance(db, scope(t3), 1);
    expect(weakOther.rows.map((row) => row.kind)).toEqual(["promo", "direct", "other"]);
    expect(weakOther.attendanceWithheld).toBe(true);
    expect(weakOther.rows.every((row) => row.attendees === null && row.attendanceWithheld)).toBe(true);

    // 「直接或未標記」不達標，也一樣整欄隱藏。
    const t2 = await tenant();
    const code2 = await click(t2, "good-code");
    for (let index = 0; index < 10; index += 1) await register(t2, { affiliateClickId: code2.id, attended: index < 5 });
    for (let index = 0; index < 3; index += 1) await register(t2, { attended: true });
    const weakDirect = await loadLiveSourcePerformance(db, scope(t2));
    expect(weakDirect.rows.map((row) => row.kind)).toEqual(["promo", "direct"]);
    expect(weakDirect.rows.every((row) => row.attendees === null && row.attendanceWithheld)).toBe(true);
  });

  it("惡意或超長的連結參數：安全顯示、截長、不含控制字元，並與其他來源分開計算", async () => {
    const t = await tenant();
    const longValue = "x".repeat(5_000);
    await register(t, { attribution: utm("<script>alert(1)</script>", "‮evil\u0007 \n name") });
    await register(t, { attribution: utm(longValue, longValue) });
    await register(t, { attribution: { utm: { source: ["array"], campaign: { nested: true } } } });
    await register(t, { attribution: { utm: "not-an-object" } });
    await register(t, { attribution: ["list"] });
    await register(t, { attribution: { utm: { source: 12345 } } });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.totalRegistrations).toBe(6);
    const utmRows = result.rows.filter((row) => row.kind === "utm");
    expect(utmRows).toHaveLength(2);
    for (const row of result.rows) {
      expect(Array.from(row.label).length).toBeLessThanOrEqual(2 * (MAX_LABEL_CHARS + 1) + 3);
      expect(row.label).not.toMatch(/[\u0000-\u001f‮]/u);
    }
    expect(utmRows.some((row) => row.label.includes("<script>alert(1)</script>"))).toBe(true);
    // 型別不對的值（陣列、物件、數字、字串）一律當作沒有來源。
    expect(result.rows.find((row) => row.kind === "direct")).toMatchObject({ registrations: 4 });
  });

  it("列數上限：超過 MAX_SOURCE_ROWS 的來源合併為「其他」，加總仍等於整場報名數", async () => {
    const t = await tenant();
    // 第 i 個來源有 (13 - i) 筆報名，確保排名固定。
    for (let source = 1; source <= 13; source += 1) {
      for (let n = 0; n < 14 - source; n += 1) await register(t, { attribution: utm(`source-${String(source).padStart(2, "0")}`, "c") });
    }
    await register(t);
    const total = await db.formSubmission.count({ where: { liveId: t.live.id } });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows.filter((row) => row.kind === "utm")).toHaveLength(MAX_SOURCE_ROWS);
    expect(result.rows.filter((row) => row.kind === "utm")[0]).toMatchObject({ label: "source-01 / c", registrations: 13 });
    const other = result.rows.find((row) => row.kind === "other");
    expect(other).toMatchObject({ mergedSources: 3, label: "其他（3 個來源）", registrations: 3 + 2 + 1 });
    expect(result.hasMergedSources).toBe(true);
    expect(result.rows.at(-1)?.kind).toBe("other");
    expect(result.totalRegistrations).toBe(total);
    expect(result.rows.reduce((sum, row) => sum + row.registrations, 0)).toBe(total);
    // 「直接或未標記」永遠獨立一列，不會被合併進「其他」。
    expect(result.rows.find((row) => row.kind === "direct")).toMatchObject({ registrations: 1 });
  });

  it("推廣碼與「聯盟來源」表同一口徑：同一位推廣夥伴的多個推廣碼合成一列、顯示夥伴名稱；別場的點擊不算推廣碼", async () => {
    const t = await tenant();
    const affiliate = await db.affiliate.create({ data: { vendorId: t.vendor.id, name: "王推廣", code: `aff-${randomUUID().slice(0, 10)}` } });
    const first = await db.affiliateClick.create({ data: { vendorId: t.vendor.id, liveId: t.live.id, affiliateId: affiliate.id, referralCode: "code-one", visitorId: "v1", landingPath: "/form/x" } });
    const second = await db.affiliateClick.create({ data: { vendorId: t.vendor.id, liveId: t.live.id, affiliateId: affiliate.id, referralCode: "code-two", visitorId: "v2", landingPath: "/form/x" } });
    const noCode = await db.affiliateClick.create({ data: { vendorId: t.vendor.id, liveId: t.live.id, visitorId: "v3", landingPath: "/form/x" } });
    const otherLive = await live2(t);
    const elsewhere = await db.affiliateClick.create({ data: { vendorId: t.vendor.id, liveId: otherLive.id, referralCode: "elsewhere", visitorId: "v4", landingPath: "/form/x" } });
    await register(t, { affiliateClickId: first.id });
    await register(t, { affiliateClickId: second.id });
    await register(t, { affiliateClickId: noCode.id });
    await register(t, { affiliateClickId: elsewhere.id });

    const result = await loadLiveSourcePerformance(db, scope(t));
    const byLabel = new Map(result.rows.map((row) => [row.label, row]));

    expect(byLabel.get("王推廣")).toMatchObject({ kind: "promo", registrations: 2 });
    expect(byLabel.get("未知推廣來源")).toMatchObject({ kind: "promo", registrations: 1 });
    // 別場直播的點擊不算推廣碼（與聯盟來源表只算本場點擊一致），這筆歸直接。
    expect(byLabel.get(DIRECT_SOURCE_LABEL)).toMatchObject({ kind: "direct", registrations: 1 });
    expect(result.totalRegistrations).toBe(4);
    expect(byLabel.has("elsewhere")).toBe(false);
  });

  it("前 40 字相同的長連結參數併成同一列，不會出現兩列一模一樣的標籤", async () => {
    const t = await tenant();
    const prefix = "p".repeat(60);
    await register(t, { attribution: utm(`${prefix}-one`, "c") });
    await register(t, { attribution: utm(`${prefix}-two`, "c") });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ kind: "utm", registrations: 2 });
    expect(result.rows[0]?.label).toBe(`${"p".repeat(MAX_LABEL_CHARS)}… / c`);
  });

  it("合計與上方卡片一致：沒有對應到本場報名的已付款訂單另列「無法對應報名的訂單」", async () => {
    const t = await tenant();
    const code = await click(t, "paid-code");
    const buyer = await register(t, { affiliateClickId: code.id });
    await order(t, buyer.id, { amount: 100_000 });
    // 本場的付款交易，但沒有報名 id 或指向不存在的報名。
    await order(t, "no-such-registration", { amount: 40_000 });
    await order(t, "", { amount: 5_000 });
    await order(t, buyer.id, { amount: 9_999, paymentStatus: "pending", orderStatus: "pending_payment" });

    const result = await loadLiveSourcePerformance(db, scope(t));

    const unmatched = result.rows.find((row) => row.kind === "unmatched");
    expect(unmatched).toMatchObject({ label: "無法對應報名的訂單", registrations: 0, paidOrders: 2, paidAmountCents: 45_000, attendees: null, attendanceWithheld: false });
    expect(result.rows.at(-1)?.kind).toBe("unmatched");
    expect(result.hasUnmatchedOrders).toBe(true);
    expect(result.totalPaidOrders).toBe(3);
    expect(result.totalPaidAmountCents).toBe(145_000);
    expect(result.totalRegistrations).toBe(1);
  });

  it("「其他」合併了連結參數來源時標示含自報資料", async () => {
    const t = await tenant();
    for (let source = 0; source < 3; source += 1) await register(t, { attribution: utm(`s-${source}`, "c") });

    const result = await loadLiveSourcePerformance(db, scope(t), 1);

    expect(result.rows.find((row) => row.kind === "other")).toMatchObject({ mergedSources: 2, includesSelfReported: true });
    expect(result.totalRegistrations).toBe(3);
  });

  it("跨租戶：別的商家的報名、推廣點擊、出席與訂單都不會混入", async () => {
    const mine = await tenant();
    const other = await tenant();
    const otherCode = await click(other, "other-vendor-code");
    await register(mine, { attribution: utm("mine", "c") });
    await register(other, { affiliateClickId: otherCode.id, attribution: utm("other", "c"), attended: true });
    // 我的報名被塞了別家的推廣點擊 id：當作沒有推廣碼，不顯示別家的推廣碼。
    const forged = await register(mine, { affiliateClickId: otherCode.id });
    // 別家的已付款交易，metadata 指向我的直播與我的報名：不算在我這邊。
    await order(other, forged.id, { amount: 888_000, sourceLiveId: mine.live.id });

    const result = await loadLiveSourcePerformance(db, scope(mine));

    expect(result.totalRegistrations).toBe(2);
    expect(result.totalPaidOrders).toBe(0);
    expect(result.totalPaidAmountCents).toBe(0);
    expect(result.rows.map((row) => row.label).sort()).toEqual([DIRECT_SOURCE_LABEL, "mine / c"].sort());
    expect(JSON.stringify(result)).not.toContain("other-vendor-code");

    // 拿別家的 liveId 配我的 vendorId：查不到任何報名。
    const crossed = await loadLiveSourcePerformance(db, { vendorId: mine.vendor.id, liveId: other.live.id });
    expect(crossed.rows).toEqual([]);
    expect(crossed.totalRegistrations).toBe(0);
  });
});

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

  it("出席沿用 D3 的條件：只算已驗證且有出席紀錄的報名，同一人只算一次", async () => {
    const t = await tenant();
    const code = await click(t, "attend-code");
    for (let index = 0; index < 6; index += 1) await register(t, { affiliateClickId: code.id, attended: true });
    await register(t, { affiliateClickId: code.id });
    // 未驗證卻有出席紀錄：不算出席（與 D3 的分母與分子一致）。
    await register(t, { affiliateClickId: code.id, verified: false, attended: true });

    const result = await loadLiveSourcePerformance(db, scope(t));

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ kind: "promo", registrations: 8, verified: 7, attendees: 6, attendanceWithheld: false });
  });

  it("出席隱私門檻：來源只有 1 到 4 人出席時不回傳人數，且不能用整場出席總數反推", async () => {
    const t = await tenant();
    const big = await click(t, "big-code");
    const small = await click(t, "small-code");
    for (let index = 0; index < 6; index += 1) await register(t, { affiliateClickId: big.id, attended: true });
    await register(t, { affiliateClickId: small.id, attended: true });
    await register(t, { affiliateClickId: small.id });
    await register(t, { attribution: utm("podcast", "ep1") });

    const result = await loadLiveSourcePerformance(db, scope(t));
    const byLabel = new Map(result.rows.map((row) => [row.label, row]));

    // 只有 1 人出席的來源被隱藏；隱藏合計不到 5 人，所以連出席最少的另一列（6 人）一起隱藏。
    expect(byLabel.get("small-code")).toMatchObject({ attendees: null, attendanceWithheld: true, registrations: 2 });
    expect(byLabel.get("big-code")).toMatchObject({ attendees: null, attendanceWithheld: true });
    // 沒有人出席的列照常顯示 0。
    expect(byLabel.get("podcast / ep1")).toMatchObject({ attendees: 0, attendanceWithheld: false });
    expect(result.attendanceWithheld).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/王小明|@example\.test/u);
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

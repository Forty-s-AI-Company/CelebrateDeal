import { randomBytes, randomUUID } from "node:crypto";
import type { CommerceOrderStatus, Prisma } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";

import { appendCommissionLedgerEntry } from "@/lib/affiliate-commission-accounting";
import { getDb } from "@/lib/db";
import {
  readDashboardAnalyticsWindows,
  readDashboardHeadlineMetrics,
  readDashboardLivePerformance,
  readDashboardRegistrationSources,
} from "@/lib/dashboard-overview-read-model";
import { loadLiveOverviewCounts } from "@/lib/live-overview";

// 後台首頁改版的彙總查詢，跑在可拋棄的 PostgreSQL（合成資料，不呼叫外部服務）。
// 每個情境都建立兩個商家，確認另一個商家的資料不會混進來。

const db = getDb();
const vendorIds: string[] = [];
const now = new Date();
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

afterEach(async () => {
  const ids = vendorIds.splice(0);
  try {
    await db.vendor.deleteMany({ where: { id: { in: ids } } });
  } catch (error) {
    // 佣金分錄是 append-only，會擋住刪除商家；可拋棄資料庫保留這些合成資料（同 settlement-affiliate-commission.db.test.ts）。
    if (!(error instanceof Error) || !/append-only|foreign key constraint|RESTRICT setting/i.test(error.message)) throw error;
  }
});

async function tenant(label: string) {
  const key = randomUUID().slice(0, 12);
  const vendor = await db.vendor.create({
    data: { name: `首頁商家 ${label} ${key}`, slug: `dash-overview-${key}`, email: `dash-${key}@example.test` },
  });
  vendorIds.push(vendor.id);
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "報名表", slug: `dash-form-${key}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] },
  });
  const video = await db.video.create({
    data: { vendorId: vendor.id, title: "預錄影片", videoUrl: "https://media.example.test/dash.mp4", durationSec: 3_600, status: "ready", sourceType: "url" },
  });
  return { vendor, form, video };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

function createLive(t: Tenant, options: { title?: string; scheduledAt?: Date; status?: string; projectId?: string } = {}) {
  return db.live.create({
    data: {
      vendorId: t.vendor.id,
      formId: t.form.id,
      videoId: t.video.id,
      title: options.title ?? "首頁測試直播",
      slug: `dash-live-${randomUUID().slice(0, 12)}`,
      scheduledAt: options.scheduledAt ?? daysAgo(1),
      status: options.status ?? "ended",
      streamMode: "vod",
      projectId: options.projectId,
    },
  });
}

function register(t: Tenant, options: { liveId?: string; createdAt?: Date; verified?: boolean; attribution?: Prisma.InputJsonValue; affiliateClickId?: string } = {}) {
  const verified = options.verified ?? false;
  return db.formSubmission.create({
    data: {
      formId: t.form.id,
      liveId: options.liveId ?? null,
      name: "合成報名者",
      email: `lead-${randomUUID().slice(0, 8)}@example.test`,
      verificationStatus: verified ? "VERIFIED" : "UNVERIFIED",
      verifiedAt: verified ? now : null,
      createdAt: options.createdAt ?? daysAgo(1),
      ...(options.attribution ? { attribution: options.attribution } : {}),
      ...(options.affiliateClickId ? { affiliateClickId: options.affiliateClickId } : {}),
    },
  });
}

function view(t: Tenant, options: { liveId?: string; visitorId?: string; createdAt?: Date; eventType?: string; trusted?: boolean } = {}) {
  return db.analyticsEvent.create({
    data: {
      vendorId: t.vendor.id,
      liveId: options.liveId ?? null,
      eventType: options.eventType ?? "page_view",
      visitorId: options.visitorId ?? `visitor-${randomUUID().slice(0, 8)}`,
      trustLevel: options.trusted === false ? "LEGACY_UNVERIFIED" : "ADMITTED_LIVE_SESSION",
      createdAt: options.createdAt ?? daysAgo(1),
    },
  });
}

/** 訂單狀態對應的主付款交易狀態（正式環境的寫入路徑會一起改）。 */
const PAYMENT_STATUS_FOR_ORDER: Record<CommerceOrderStatus, string> = {
  draft: "pending",
  pending_payment: "pending",
  paid: "paid",
  payment_failed: "failed",
  expired: "expired",
  cancelled: "expired",
  partially_refunded: "partially_refunded",
  refunded: "refunded",
};

async function order(t: Tenant, options: {
  amount?: number;
  status?: CommerceOrderStatus;
  createdAt?: Date;
  isTestOrder?: boolean;
  currency?: string;
  sourceLiveId?: string;
  refunded?: number;
} = {}) {
  const amount = options.amount ?? 100_000;
  const status = options.status ?? "paid";
  const refunded = options.refunded ?? (status === "refunded" ? amount : status === "partially_refunded" ? Math.floor(amount / 2) : 0);
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: t.vendor.id,
      providerName: "synthetic",
      orderNumber: `DO-${randomUUID().slice(0, 12)}`,
      grossAmountCents: amount,
      // 與正式環境的狀態轉換一致：每一條退款路徑（PayUni 退款執行與對帳、webhook、手動退款）都會
      // 同時把付款交易改成 partially_refunded／refunded，未付款的訂單付款交易也不是 paid。
      status: PAYMENT_STATUS_FOR_ORDER[status],
      refundedAmountCents: refunded,
      metadata: options.sourceLiveId ? { sourceLiveId: options.sourceLiveId } : {},
    },
  });
  return db.commerceOrder.create({
    data: {
      vendorId: t.vendor.id,
      orderNumber: `DOO-${randomUUID().slice(0, 12)}`,
      checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"),
      primaryPaymentTransactionId: payment.id,
      status: options.status ?? "paid",
      isTestOrder: options.isTestOrder ?? false,
      currency: options.currency ?? "TWD",
      subtotalAmountCents: amount,
      totalAmountCents: amount,
      paidAmountCents: amount,
      refundedAmountCents: refunded,
      buyerEncryptedEnvelope: "synthetic-not-real-pii",
      buyerMaskedName: "合成買家",
      buyerMaskedEmail: "s***@example.test",
      createdAt: options.createdAt ?? daysAgo(1),
    },
  });
}

async function commission(t: Tenant, options: { amount: number; attributedAt?: Date; refund?: number; reversal?: number; status?: "approved" | "void" }) {
  const affiliate = await db.affiliate.create({
    data: { vendorId: t.vendor.id, name: "合成夥伴", code: `DASH-${randomUUID()}`.toUpperCase(), commissionRateBps: 1000 },
  });
  const key = randomUUID();
  const row = await db.affiliateCommission.create({
    data: {
      vendorId: t.vendor.id, affiliateId: affiliate.id, monthKey: "2026-12", sourceType: "webhook", sourceId: key,
      deduplicationKey: `dash-commission-${key}`, referralCode: affiliate.code, orderNumber: `DC-${key.slice(0, 8)}`,
      orderAmountCents: options.amount * 10, commissionBaseAmountCents: options.amount * 10, netReferenceAmountCents: options.amount * 10,
      commissionRateBps: 1000, commissionAmountCents: options.amount, status: options.status ?? "approved",
      attributedAt: options.attributedAt ?? daysAgo(1),
    },
  });
  await appendCommissionLedgerEntry(db, {
    vendorId: t.vendor.id, affiliateCommissionId: row.id, entryType: "accrual", providerName: "payuni",
    eventIdentity: `paid-${key}`, amountCents: options.amount, occurredAt: options.attributedAt ?? daysAgo(1),
  });
  if (options.refund) {
    await appendCommissionLedgerEntry(db, {
      vendorId: t.vendor.id, affiliateCommissionId: row.id, entryType: "refund", providerName: "payuni",
      eventIdentity: `refund-${key}`, amountCents: -options.refund, occurredAt: now,
    });
  }
  if (options.reversal) {
    await appendCommissionLedgerEntry(db, {
      vendorId: t.vendor.id, affiliateCommissionId: row.id, entryType: "reversal", providerName: "payuni",
      eventIdentity: `reversal-${key}`, amountCents: -options.reversal, occurredAt: now,
    });
  }
  return row;
}

describe("readDashboardHeadlineMetrics（PostgreSQL）", () => {
  it("新商家：沒有直播也沒有資料，全部為 0 且 hasLive 為 false", async () => {
    const t = await tenant("new");
    const result = await readDashboardHeadlineMetrics(db, t.vendor.id, now, { includeCommission: true });
    expect(result.hasLive).toBe(false);
    expect(result.current).toEqual({ registrations: 0, verifiedRegistrations: 0, ordersCreated: 0, paidOrders: 0, revenueCents: 0, commissionCents: 0 });
    expect(result.previous).toEqual(result.current);
  });

  it("營收只算本期建立、已付款、未退款、非測試、TWD 的訂單；前一期另計", async () => {
    const t = await tenant("orders");
    await createLive(t);
    await order(t, { amount: 120_000 });
    await order(t, { amount: 30_000 });
    await order(t, { amount: 500_000, isTestOrder: true });
    await order(t, { amount: 700_000, status: "refunded" });
    await order(t, { amount: 900_000, status: "partially_refunded" });
    await order(t, { amount: 40_000, status: "pending_payment" });
    await order(t, { amount: 800_000, currency: "USD" });
    await order(t, { amount: 66_000, createdAt: daysAgo(10) });
    await order(t, { amount: 77_000, createdAt: daysAgo(20) });

    const other = await tenant("orders-other");
    await order(other, { amount: 9_990_000 });

    const result = await readDashboardHeadlineMetrics(db, t.vendor.id, now, { includeCommission: true });
    expect(result.hasLive).toBe(true);
    expect(result.current).toMatchObject({ paidOrders: 2, revenueCents: 150_000 });
    // 訂單建立含待付款、退款與其他幣別，但不含測試訂單。
    expect(result.current.ordersCreated).toBe(6);
    expect(result.previous).toMatchObject({ paidOrders: 1, revenueCents: 66_000, ordersCreated: 1 });

    const otherResult = await readDashboardHeadlineMetrics(db, other.vendor.id, now, { includeCommission: true });
    expect(otherResult.current).toMatchObject({ paidOrders: 1, revenueCents: 9_990_000, ordersCreated: 1 });
    expect(otherResult.hasLive).toBe(false);
  });

  it("報名與已驗證只算本商家報名表的報名，依建立時間分本期與前一期", async () => {
    const t = await tenant("regs");
    await register(t, { verified: true });
    await register(t);
    await register(t, { createdAt: daysAgo(9), verified: true });
    await register(t, { createdAt: daysAgo(30) });
    const other = await tenant("regs-other");
    await register(other, { verified: true });

    const result = await readDashboardHeadlineMetrics(db, t.vendor.id, now, { includeCommission: true });
    expect(result.current).toMatchObject({ registrations: 2, verifiedRegistrations: 1 });
    expect(result.previous).toMatchObject({ registrations: 1, verifiedRegistrations: 1 });
  });

  it("佣金取分錄淨額（與月結一樣不排除作廢）：退款沖回會扣掉，作廢前已全額沖回的淨額是 0，期間外與其他商家不算", async () => {
    const t = await tenant("commission");
    await commission(t, { amount: 5_000 });
    await commission(t, { amount: 3_000, refund: 1_000 });
    // 真實的作廢路徑：先入帳、再補沖回分錄把淨額歸零，最後改成 void（審查 N-1）。
    await commission(t, { amount: 4_000, reversal: 4_000, status: "void" });
    await commission(t, { amount: 2_500, attributedAt: daysAgo(10) });
    await commission(t, { amount: 9_000, attributedAt: daysAgo(40) });
    const other = await tenant("commission-other");
    await commission(other, { amount: 70_000 });

    const result = await readDashboardHeadlineMetrics(db, t.vendor.id, now, { includeCommission: true });
    expect(result.current.commissionCents).toBe(7_000);
    expect(result.previous.commissionCents).toBe(2_500);
    expect((await readDashboardHeadlineMetrics(db, other.vendor.id, now, { includeCommission: true })).current.commissionCents).toBe(70_000);
  });

  it("非財務角色不查佣金：佣金回傳 null，其他數字照常", async () => {
    const t = await tenant("commission-hidden");
    await commission(t, { amount: 5_000 });
    await order(t, { amount: 12_000 });
    const result = await readDashboardHeadlineMetrics(db, t.vendor.id, now, { includeCommission: false });
    expect(result.current).toMatchObject({ commissionCents: null, paidOrders: 1, revenueCents: 12_000 });
    expect(result.previous.commissionCents).toBeNull();
  });
});

describe("readDashboardAnalyticsWindows（PostgreSQL）", () => {
  it("只算成功入場的不重複瀏覽器，分本期與前一期，其他商家不混入", async () => {
    const t = await tenant("views");
    await view(t, { visitorId: "a" });
    await view(t, { visitorId: "a" });
    await view(t, { visitorId: "b" });
    await view(t, { visitorId: "c", trusted: false });
    await view(t, { visitorId: "a", eventType: "product_click" });
    await view(t, { visitorId: "b", eventType: "cta_click" });
    await view(t, { visitorId: "d", createdAt: daysAgo(10) });
    const other = await tenant("views-other");
    await view(other, { visitorId: "z" });

    await expect(readDashboardAnalyticsWindows(db, t.vendor.id, now)).resolves.toEqual({
      currentViews: 2, previousViews: 1, currentProductClicks: 1, currentCtaClicks: 1,
    });
  });
});

describe("readDashboardLivePerformance（PostgreSQL）", () => {
  it("只列本商家已開播的直播，新到舊；各場報名、觀看、下單、營收不混入其他商家或測試、全額退款訂單", async () => {
    const t = await tenant("lives");
    const older = await createLive(t, { title: "較早的場次", scheduledAt: daysAgo(5) });
    const newer = await createLive(t, { title: "最近的場次", scheduledAt: daysAgo(1), status: "live" });
    await createLive(t, { title: "還沒開播", scheduledAt: new Date(now.getTime() + DAY), status: "scheduled" });
    await createLive(t, { title: "草稿", scheduledAt: daysAgo(2), status: "draft" });

    await register(t, { liveId: newer.id });
    await register(t, { liveId: newer.id });
    await register(t, { liveId: older.id });
    await view(t, { liveId: newer.id, visitorId: "v1" });
    await view(t, { liveId: newer.id, visitorId: "v1" });
    await view(t, { liveId: newer.id, visitorId: "v2" });
    await order(t, { sourceLiveId: newer.id, amount: 50_000 });
    await order(t, { sourceLiveId: newer.id, amount: 70_000, isTestOrder: true });
    await order(t, { sourceLiveId: newer.id, amount: 90_000, status: "refunded" });
    await order(t, { sourceLiveId: older.id, amount: 20_000 });

    // 另一個商家的訂單即使 metadata 寫了這場直播的 id 也不能算進來。
    const other = await tenant("lives-other");
    await order(other, { sourceLiveId: newer.id, amount: 999_000 });
    await view(other, { liveId: newer.id, visitorId: "foreign" });

    const rows = await readDashboardLivePerformance(db, t.vendor.id, now);
    expect(rows.map((row) => row.title)).toEqual(["最近的場次", "較早的場次"]);
    expect(rows[0]).toMatchObject({ id: newer.id, registrations: 2, views: 2, paidOrders: 1, revenueCents: 50_000 });
    expect(rows[1]).toMatchObject({ id: older.id, registrations: 1, views: 0, paidOrders: 1, revenueCents: 20_000 });
    expect(await readDashboardLivePerformance(db, other.vendor.id, now)).toEqual([]);
  });

  it("下單與單場分析頁同一成交口徑：付款交易仍是已付款才算，部分退款與全額退款都不算；與數字磚一致（複查 MINOR-1）", async () => {
    const t = await tenant("lives-fulfilled");
    const live = await createLive(t, { title: "部分退款場次", scheduledAt: daysAgo(1) });
    await order(t, { sourceLiveId: live.id, amount: 50_000 });
    await order(t, { sourceLiveId: live.id, amount: 80_000, status: "partially_refunded", refunded: 30_000 });
    await order(t, { sourceLiveId: live.id, amount: 90_000, status: "refunded", refunded: 90_000 });
    await order(t, { sourceLiveId: live.id, amount: 40_000, status: "pending_payment" });

    const [row] = await readDashboardLivePerformance(db, t.vendor.id, now);
    expect(row).toMatchObject({ id: live.id, paidOrders: 1, revenueCents: 50_000 });

    // 與單場分析頁 / 活動總覽 loadLiveOverviewCounts 同一個數字（兩邊都不算部分退款）。
    const single = await loadLiveOverviewCounts(db, { vendorId: t.vendor.id, liveId: live.id });
    expect(single.paidOrders).toBe(row!.paidOrders);

    // 上方數字磚（只算 paid 訂單）也是同一批。
    const headline = await readDashboardHeadlineMetrics(db, t.vendor.id, now, { includeCommission: false });
    expect(headline.current).toMatchObject({ paidOrders: 1, revenueCents: 50_000 });
  });

  it("用 PaymentTransaction_vendorId_sourceLiveId_paid_idx 找各場的已付款交易", async () => {
    const t = await tenant("lives-plan");
    const live = await createLive(t, { scheduledAt: daysAgo(1) });
    await order(t, { sourceLiveId: live.id });
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      const rows = await tx.$queryRaw<Array<{ "QUERY PLAN": string }>>`
        EXPLAIN SELECT COUNT(*) FROM "PaymentTransaction" pt
        WHERE pt."vendorId" = ${t.vendor.id} AND pt."status" = 'paid' AND pt."metadata"->>'sourceLiveId' = ${live.id}`;
      return rows.map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("PaymentTransaction_vendorId_sourceLiveId_paid_idx");
  });

  it("回傳每場直播所屬專案（未歸屬為 null），不改變任何數字", async () => {
    const t = await tenant("project-id");
    const project = await db.salesProject.create({
      data: { vendorId: t.vendor.id, name: "合成專案", slug: `dash-project-${randomUUID().slice(0, 8)}`, mode: "live_course", primaryFlow: "live", status: "published" },
    });
    const inProject = await createLive(t, { title: "專案內", scheduledAt: daysAgo(1), projectId: project.id });
    const unattached = await createLive(t, { title: "未歸屬", scheduledAt: daysAgo(2) });
    await order(t, { sourceLiveId: inProject.id, amount: 10_000 });
    const rows = await readDashboardLivePerformance(db, t.vendor.id, now);
    expect(rows.find((row) => row.id === inProject.id)).toMatchObject({ projectId: project.id, paidOrders: 1, revenueCents: 10_000 });
    expect(rows.find((row) => row.id === unattached.id)).toMatchObject({ projectId: null, paidOrders: 0 });
  });

  it("依 limit 只取最近幾場", async () => {
    const t = await tenant("limit");
    for (let index = 1; index <= 3; index += 1) await createLive(t, { title: `場次 ${index}`, scheduledAt: daysAgo(index) });
    const rows = await readDashboardLivePerformance(db, t.vendor.id, now, 2);
    expect(rows.map((row) => row.title)).toEqual(["場次 1", "場次 2"]);
  });
});

describe("readDashboardRegistrationSources（PostgreSQL）", () => {
  it("每筆報名只算一個來源：推廣碼優先於連結參數，其餘為直接；期間外與其他商家不算", async () => {
    const t = await tenant("sources");
    const other = await tenant("sources-other");
    const ownClick = await db.affiliateClick.create({ data: { vendorId: t.vendor.id, referralCode: "OWN", visitorId: "v-own", landingPath: "/form/x" } });
    const foreignClick = await db.affiliateClick.create({ data: { vendorId: other.vendor.id, referralCode: "FOREIGN", visitorId: "v-foreign", landingPath: "/form/y" } });
    const utm = (source: string): Prisma.InputJsonValue => ({ evidence: "client_reported", utm: { source } });

    await register(t, { affiliateClickId: ownClick.id, attribution: utm("facebook") });
    await register(t, { attribution: utm("facebook") });
    await register(t, { attribution: utm("   ") });
    await register(t, { attribution: { evidence: "client_reported", utm: { campaign: "winter" } } });
    await register(t);
    // 別商家的點擊不能讓這筆報名變成推廣來源。
    await register(t, { affiliateClickId: foreignClick.id });
    await register(t, { createdAt: daysAgo(40), attribution: utm("old") });
    await register(other, { attribution: utm("other") });

    await expect(readDashboardRegistrationSources(db, t.vendor.id, now)).resolves.toEqual({ promo: 1, utm: 2, direct: 3 });
  });
});

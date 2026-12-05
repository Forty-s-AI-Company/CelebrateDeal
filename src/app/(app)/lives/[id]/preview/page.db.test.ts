import { randomBytes, randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";

// WO-B4 against PostgreSQL: the live overview loads only the current vendor's live
// (another vendor's id is a 404) and its numbers count only this vendor's rows for this
// live, with orders limited to paid ones that came from the live page. Every vendor,
// registration, event and order is synthetic.
const state = vi.hoisted(() => ({ vendorId: "" }));
vi.mock("next/navigation", () => ({
  notFound: (): never => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/auth", () => ({ requireVendorManager: vi.fn(async () => ({ id: state.vendorId })) }));

import LivePreviewPage from "./page";
import { loadLiveOverviewCounts } from "@/lib/live-overview";

const AMOUNT_CENTS = 10_000;
const created = { vendorIds: [] as string[] };

function unique(prefix: string) {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

async function createVendor(label: string) {
  const key = randomUUID();
  const vendor = await getDb().vendor.create({
    data: { name: `B4 ${label} ${key.slice(0, 6)}`, slug: `b4-${key}`, email: `b4-${key}@example.test`, passwordHash: "synthetic-only" },
  });
  created.vendorIds.push(vendor.id);
  return vendor;
}

async function createLive(vendorId: string) {
  return getDb().live.create({
    data: { vendorId, title: "B4 合成直播", slug: `b4-live-${randomUUID()}`, scheduledAt: new Date(Date.now() + 3_600_000), status: "scheduled" },
  });
}

async function createForm(vendorId: string) {
  return getDb().registrationForm.create({
    data: { vendorId, name: "B4 form", slug: `b4-form-${randomUUID()}`, headline: "Register", fields: [{ key: "name", label: "姓名", type: "text", required: true }], isActive: true },
  });
}

async function createOrder(vendorId: string, kind: "paid" | "pending" | "refunded", sourceLiveId: string | null) {
  const db = getDb();
  const orderNumber = unique("CD-B4");
  const now = new Date();
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId,
      providerName: "demo",
      providerTradeNo: unique("TRADE"),
      orderNumber,
      grossAmountCents: AMOUNT_CENTS,
      gatewayFeeCents: 0,
      platformFeeCents: 0,
      netAmountCents: AMOUNT_CENTS,
      status: kind === "pending" ? "pending" : "paid",
      occurredAt: now,
      metadata: sourceLiveId ? { sourceLiveId } : {},
    },
  });
  await db.commerceOrder.create({
    data: {
      vendorId,
      orderNumber,
      checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"),
      primaryPaymentTransactionId: payment.id,
      status: kind === "paid" ? "paid" : kind === "refunded" ? "refunded" : "pending_payment",
      paidAmountCents: kind === "pending" ? 0 : AMOUNT_CENTS,
      paidAt: kind === "pending" ? null : now,
      subtotalAmountCents: AMOUNT_CENTS,
      totalAmountCents: AMOUNT_CENTS,
      buyerEncryptedEnvelope: "synthetic-not-real-pii",
      buyerMaskedName: "合成買家",
      buyerMaskedEmail: "s***@example.test",
    },
  });
}

async function renderOverview(vendorId: string, liveId: string) {
  state.vendorId = vendorId;
  return renderToStaticMarkup(await LivePreviewPage({ params: Promise.resolve({ id: liveId }) }));
}

function countCell(html: string, label: string) {
  const match = html.match(new RegExp(`${label}</dt><dd[^>]*><span[^>]*>([^<]*)</span>`, "u"));
  return match?.[1];
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const db = getDb();
  const vendorIds = created.vendorIds.splice(0);
  await db.commerceOrder.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
});

afterAll(async () => {
  await getDb().$disconnect();
});

describe("live overview (PostgreSQL)", { timeout: 30_000 }, () => {
  it("returns not found for another vendor's live and still renders it for its owner", async () => {
    const [vendorA, vendorB] = [await createVendor("a"), await createVendor("b")];
    const liveA = await createLive(vendorA.id);

    await expect(renderOverview(vendorB.id, liveA.id)).rejects.toThrow("NOT_FOUND");
    await expect(renderOverview(vendorA.id, "live-that-does-not-exist")).rejects.toThrow("NOT_FOUND");
    const html = await renderOverview(vendorA.id, liveA.id);
    expect(html).toContain("活動總覽");
    expect(html).toContain("B4 合成直播");
    expect(html).toContain(`https://app.example.test/live/${liveA.slug}`);
  });

  it("counts only this vendor's rows for this live, and only paid orders that came from the live page", async () => {
    const db = getDb();
    const [vendorA, vendorB] = [await createVendor("a"), await createVendor("b")];
    const liveA = await createLive(vendorA.id);
    const otherLiveA = await createLive(vendorA.id);
    const formA = await createForm(vendorA.id);
    const formB = await createForm(vendorB.id);

    // Registrations: 2 on this live (1 verified), 1 on another live, and another vendor's form claiming this live.
    await db.formSubmission.create({ data: { formId: formA.id, liveId: liveA.id, name: "甲", email: `b4-${randomUUID()}@example.test`, verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    await db.formSubmission.create({ data: { formId: formA.id, liveId: liveA.id, name: "乙", email: `b4-${randomUUID()}@example.test` } });
    await db.formSubmission.create({ data: { formId: formA.id, liveId: otherLiveA.id, name: "丙", email: `b4-${randomUUID()}@example.test`, verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    await db.formSubmission.create({ data: { formId: formB.id, liveId: liveA.id, name: "丁", email: `b4-${randomUUID()}@example.test`, verificationStatus: "VERIFIED", verifiedAt: new Date() } });

    // Views: two distinct visitors (one repeated) on this live; untrusted, other event types,
    // another live and another vendor's events never count.
    const event = (data: { vendorId?: string; liveId: string; visitorId: string; eventType?: string; trustLevel?: "ADMITTED_LIVE_SESSION" | "LEGACY_UNVERIFIED" }) =>
      db.analyticsEvent.create({ data: { vendorId: data.vendorId ?? vendorA.id, liveId: data.liveId, visitorId: data.visitorId, eventType: data.eventType ?? "page_view", trustLevel: data.trustLevel ?? "ADMITTED_LIVE_SESSION" } });
    await event({ liveId: liveA.id, visitorId: "visitor-1" });
    await event({ liveId: liveA.id, visitorId: "visitor-1" });
    await event({ liveId: liveA.id, visitorId: "visitor-2" });
    await event({ liveId: liveA.id, visitorId: "visitor-3", trustLevel: "LEGACY_UNVERIFIED" });
    await event({ liveId: liveA.id, visitorId: "visitor-4", eventType: "product_click" });
    await event({ liveId: otherLiveA.id, visitorId: "visitor-5" });
    await event({ vendorId: vendorB.id, liveId: liveA.id, visitorId: "visitor-6" });

    // Orders: one paid from this live; pending, fully refunded, direct-checkout (no source),
    // another live's, and another vendor's paid order claiming this live are all excluded.
    await createOrder(vendorA.id, "paid", liveA.id);
    await createOrder(vendorA.id, "pending", liveA.id);
    await createOrder(vendorA.id, "refunded", liveA.id);
    await createOrder(vendorA.id, "paid", null);
    await createOrder(vendorA.id, "paid", otherLiveA.id);
    await createOrder(vendorB.id, "paid", liveA.id);

    expect(await loadLiveOverviewCounts(db, { vendorId: vendorA.id, liveId: liveA.id })).toEqual({
      registrations: 2,
      verifiedRegistrations: 1,
      views: 2,
      paidOrders: 1,
    });
    // The other vendor asking for vendor A's live id sees only its own rows.
    expect(await loadLiveOverviewCounts(db, { vendorId: vendorB.id, liveId: liveA.id })).toEqual({
      registrations: 1,
      verifiedRegistrations: 1,
      views: 1,
      paidOrders: 1,
    });

    const html = await renderOverview(vendorA.id, liveA.id);
    expect(countCell(html, "報名數")).toBe("2");
    expect(countCell(html, "已驗證報名數")).toBe("1");
    expect(countCell(html, "觀看人次")).toBe("2");
    expect(countCell(html, "已付款訂單數")).toBe("1");
    expect(html).toContain("不含直接開啟結帳頁的訂單");
  });
});

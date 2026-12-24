import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listReferredVendors, parseReferredVendorFilters, referredVendorsHref, REFERRED_VENDOR_PAGE_SIZE } from "@/lib/admin-referred-vendors";
import { getDb } from "@/lib/db";

// The list is platform-wide and other files may leave referred vendors in the
// shared test database, so every assertion narrows by this file's run token
// (part of the vendor names) or by a value only this file created.
const db = getDb();
const token = `rv${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const VENDOR_COUNT = 230;
const ids = { users: [] as string[], vendors: [] as string[], plan: "" };
const base = new Date("2026-06-01T00:00:00.000Z").getTime();
const vendorId = (index: number) => `${token}-v${String(index).padStart(3, "0")}`;

async function referrer(label: string) {
  const user = await db.user.create({ data: { name: `${label} ${token}`, email: `${label.toLowerCase()}-${token}@example.test`, passwordHash: "synthetic" } });
  ids.users.push(user.id);
  const code = await db.platformReferralCode.create({ data: { ownerUserId: user.id, code: `${label.toLowerCase()}${token}`, commissionRateBps: 2_000, isActive: true } });
  return { user, code };
}

let alice: Awaited<ReturnType<typeof referrer>>;
let bob: Awaited<ReturnType<typeof referrer>>;

/** Vendor 0 chose its plan first, vendor 229 last; only vendor 7 came from Bob. */
beforeAll(async () => {
  alice = await referrer("Alice");
  bob = await referrer("Bob");
  ids.plan = (await db.billingPlan.create({ data: { code: token, name: token, monthlyPriceCents: 99_000 } })).id;
  const indexes = Array.from({ length: VENDOR_COUNT }, (_, index) => index);
  ids.vendors = indexes.map(vendorId);
  await db.vendor.createMany({
    data: indexes.map((index) => ({
      id: vendorId(index),
      name: `${token} 商家 ${index === 3 ? "50%_off\\" : index}`,
      slug: `${token}-slug-${index}`,
      email: `${vendorId(index)}@example.test`,
    })),
  });
  await db.vendorSubscription.createMany({
    data: indexes.map((index) => ({ id: `${vendorId(index)}-s`, vendorId: vendorId(index), planId: ids.plan, paymentMode: "platform", status: "active", startedAt: new Date(base) })),
  });
  const codeFor = (index: number) => (index === 7 ? bob : alice);
  await db.platformReferralClick.createMany({
    data: indexes.map((index) => ({ id: `${vendorId(index)}-c`, referralCodeId: codeFor(index).code.id, visitorId: vendorId(index), landingPath: "/billing/plans", expiresAt: new Date(base) })),
  });
  await db.platformReferralAttribution.createMany({
    data: indexes.map((index) => ({
      referralCodeId: codeFor(index).code.id,
      clickId: `${vendorId(index)}-c`,
      subscriptionId: `${vendorId(index)}-s`,
      ownerUserId: codeFor(index).user.id,
      codeSnapshot: codeFor(index).code.code,
      commissionRateBpsSnapshot: 2_000,
      createdAt: new Date(base + index * 60_000),
    })),
  });
  // The two oldest vendors: one stopped now, one resumed. Vendor 1's referral
  // was released afterwards: only its stop row is left.
  await db.platformReferralVendorStop.createMany({
    data: [
      { vendorId: vendorId(0), reason: "分身", stoppedById: "admin", stoppedAt: new Date(base) },
      { vendorId: vendorId(1), reason: "只剩停止列", stoppedById: "admin", stoppedAt: new Date(base + 1_000) },
      { vendorId: vendorId(2), reason: "已查明", stoppedById: "admin", stoppedAt: new Date(base), resumedAt: new Date(base + 5_000), resumedById: "admin" },
    ],
  });
  await db.platformReferralAttribution.delete({ where: { subscriptionId: `${vendorId(1)}-s` } });
});

afterAll(async () => {
  await db.platformReferralAttribution.deleteMany({ where: { ownerUserId: { in: ids.users } } });
  await db.platformReferralCode.deleteMany({ where: { ownerUserId: { in: ids.users } } });
  await db.vendorSubscription.deleteMany({ where: { vendorId: { in: ids.vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: ids.vendors } } });
  await db.billingPlan.deleteMany({ where: { id: ids.plan } });
  await db.user.deleteMany({ where: { id: { in: ids.users } } });
});

const list = (q: string, page = 1) => listReferredVendors(db, parseReferredVendorFilters({ q, page: String(page) }));
const listedIds = async (q: string, page = 1) => (await list(q, page)).rows.map((row) => row.vendorId);

describe("referred vendor list beyond 200 vendors (PostgreSQL)", () => {
  it("reaches every vendor exactly once by paging: stopped now first, then the newest selections", async () => {
    const seen: string[] = [];
    for (let page = 1; page <= 5; page += 1) {
      const result = await list(token, page);
      expect(result).toMatchObject({ total: VENDOR_COUNT, page, pageCount: 5 });
      expect(result.rows).toHaveLength(page < 5 ? REFERRED_VENDOR_PAGE_SIZE : VENDOR_COUNT - 4 * REFERRED_VENDOR_PAGE_SIZE);
      seen.push(...result.rows.map((row) => row.vendorId));
    }
    const newestFirst = Array.from({ length: VENDOR_COUNT - 2 }, (_, offset) => vendorId(VENDOR_COUNT - 1 - offset));
    expect(seen).toEqual([vendorId(1), vendorId(0), ...newestFirst]);
    // Past the end shows the last page instead of an empty one.
    expect(await list(token, 400)).toMatchObject({ page: 5, rows: [expect.anything(), ...Array(29).fill(expect.anything())] });
  });

  it("finds the oldest stopped and resumed vendors by name or slug, whatever the letter case", async () => {
    expect((await list(`${token}-SLUG-0`.toUpperCase())).rows).toEqual([{
      vendorId: vendorId(0),
      vendorName: `${token} 商家 0`,
      vendorSlug: `${token}-slug-0`,
      codeSnapshot: alice.code.code,
      ownerEmail: alice.user.email,
      selectedAt: new Date(base),
      stopReason: "分身",
      stoppedAt: new Date(base),
      resumedAt: null,
    }]);
    expect((await list(`${token}-slug-1`)).rows[0]).toMatchObject({ vendorId: vendorId(1), codeSnapshot: null, ownerEmail: null, selectedAt: null, stopReason: "只剩停止列" });
    expect((await list(`${token} 商家 2`)).rows.at(-1)).toMatchObject({ vendorId: vendorId(2), resumedAt: new Date(base + 5_000) });
  });

  it("finds a vendor by its referrer's name, email or code, including a referrer known only from a commission", async () => {
    for (const query of [`Bob ${token}`, bob.user.email, bob.code.code]) expect(await listedIds(query)).toEqual([vendorId(7)]);

    // Vendor 1 has no attribution left; a commission still names its referrer.
    const payment = await db.paymentTransaction.create({
      data: { vendorId: vendorId(1), purpose: "platform_subscription", providerName: "demo", paymentMode: "platform", grossAmountCents: 99_000, netAmountCents: 99_000, currency: "TWD", status: "paid", orderNumber: `RV-${token}` },
    });
    const commission = await db.platformReferralCommission.create({
      data: {
        ownerUserId: bob.user.id, vendorId: vendorId(1), subscriptionId: `${vendorId(1)}-s`, paymentTransactionId: payment.id, kind: "first_payment",
        codeSnapshot: bob.code.code, commissionRateBpsSnapshot: 2_000, grossAmountCents: 99_000, paidAmountCents: 99_000, commissionAmountCents: 19_800,
        currency: "TWD", monthKey: "2026-06", serviceMonthKey: "2026-06", status: "pending",
      },
    });
    try {
      expect(await listedIds(bob.user.email)).toEqual([vendorId(1), vendorId(7)]);
      expect((await list(bob.user.email)).rows[0]).toMatchObject({ codeSnapshot: bob.code.code, ownerEmail: bob.user.email, selectedAt: null });
      expect((await list(token)).total).toBe(VENDOR_COUNT);
    } finally {
      await db.platformReferralCommission.delete({ where: { id: commission.id } });
      await db.paymentTransaction.delete({ where: { id: payment.id } });
    }
  });

  /** `count` vendors with one subscription each, found by `search`; each test removes its own (removeExtra). */
  async function extraVendors(label: string, count: number) {
    const extra = Array.from({ length: count }, (_, index) => `${token}-${label}-${String(index).padStart(3, "0")}`);
    await db.vendor.createMany({ data: extra.map((id) => ({ id, name: `${label}-${token.slice(2)}`, slug: `${label}-${id.slice(2)}`, email: `${id}@example.test` })) });
    await db.vendorSubscription.createMany({ data: extra.map((id) => ({ id: `${id}-s`, vendorId: id, planId: ids.plan, paymentMode: "platform", status: "active" })) });
    return { ids: extra, search: `${label}-${token.slice(2)}` };
  }

  async function attribute(subscriptionId: string, from: typeof alice, createdAt: Date) {
    const id = `${subscriptionId}-a`;
    await db.platformReferralClick.create({ data: { id: `${id}-c`, referralCodeId: from.code.id, visitorId: id, landingPath: "/billing/plans", expiresAt: createdAt } });
    await db.platformReferralAttribution.create({ data: {
      id, referralCodeId: from.code.id, clickId: `${id}-c`, subscriptionId, ownerUserId: from.user.id, codeSnapshot: from.code.code, commissionRateBpsSnapshot: 2_000, createdAt,
    } });
  }

  async function commission(vendor: string, from: typeof alice, kind: "first_payment" | "renewal", monthKey: string, createdAt: Date) {
    const payment = await db.paymentTransaction.create({
      data: { vendorId: vendor, purpose: "platform_subscription", providerName: "demo", paymentMode: "platform", grossAmountCents: 99_000, netAmountCents: 99_000, currency: "TWD", status: "paid", orderNumber: `RV-${randomUUID()}` },
    });
    const invoice = kind === "renewal"
      ? await db.invoice.create({ data: { vendorId: vendor, monthKey, invoiceNumber: `RV-${randomUUID()}`, monthlyFeeCents: 99_000, subtotalCents: 99_000, totalCents: 99_000, status: "paid" } })
      : null;
    await db.platformReferralCommission.create({
      data: {
        ownerUserId: from.user.id, vendorId: vendor, subscriptionId: `${vendor}-s`, paymentTransactionId: payment.id, invoiceId: invoice?.id ?? null, kind,
        codeSnapshot: from.code.code, commissionRateBpsSnapshot: 2_000, grossAmountCents: 99_000, paidAmountCents: 99_000, commissionAmountCents: 19_800,
        currency: "TWD", monthKey, serviceMonthKey: monthKey, status: "pending", createdAt,
      },
    });
  }

  async function removeExtra(vendors: string[]) {
    await db.platformReferralCommission.deleteMany({ where: { vendorId: { in: vendors } } });
    await db.platformReferralAttribution.deleteMany({ where: { subscription: { vendorId: { in: vendors } } } });
    await db.invoice.deleteMany({ where: { vendorId: { in: vendors } } });
    await db.paymentTransaction.deleteMany({ where: { vendorId: { in: vendors } } });
    await db.vendorSubscription.deleteMany({ where: { vendorId: { in: vendors } } });
    await db.vendor.deleteMany({ where: { id: { in: vendors } } });
  }

  it("shows the newest attribution of a vendor with several, even beside a newer commission of another referrer", async () => {
    const extra = await extraVendors("multi", 1);
    const vendor = extra.ids[0]!;
    try {
      await db.vendorSubscription.createMany({ data: ["s2", "s3"].map((suffix) => ({ id: `${vendor}-${suffix}`, vendorId: vendor, planId: ids.plan, paymentMode: "platform", status: "ended" })) });
      // The newest one is neither the first nor the last inserted.
      await attribute(`${vendor}-s`, alice, new Date(base));
      await attribute(`${vendor}-s2`, bob, new Date(base + 2_000));
      await attribute(`${vendor}-s3`, alice, new Date(base + 1_000));
      await commission(vendor, alice, "first_payment", "2026-06", new Date(base + 9_000));

      expect(await list(extra.search)).toMatchObject({ total: 1, rows: [{ vendorId: vendor, codeSnapshot: bob.code.code, ownerEmail: bob.user.email, selectedAt: new Date(base + 2_000) }] });
    } finally {
      await removeExtra(extra.ids);
    }
  });

  it("shows the newest commission's referrer for a vendor with commissions only", async () => {
    const extra = await extraVendors("paid", 1);
    const vendor = extra.ids[0]!;
    try {
      await commission(vendor, alice, "first_payment", "2026-06", new Date(base));
      await commission(vendor, bob, "renewal", "2026-08", new Date(base + 2_000));
      await commission(vendor, alice, "renewal", "2026-07", new Date(base + 1_000));

      expect(await list(extra.search)).toMatchObject({ total: 1, rows: [{ vendorId: vendor, codeSnapshot: bob.code.code, ownerEmail: bob.user.email, selectedAt: null }] });
    } finally {
      await removeExtra(extra.ids);
    }
  });

  it("keeps one order across pages when more vendors than fit on a page chose a plan at the same moment", async () => {
    const extra = await extraVendors("same", REFERRED_VENDOR_PAGE_SIZE + 11);
    try {
      const createdAt = new Date(base);
      // Inserted backwards, so the insertion order is not the expected one.
      const reversed = [...extra.ids].reverse();
      await db.platformReferralClick.createMany({ data: reversed.map((id) => ({ id: `${id}-c`, referralCodeId: alice.code.id, visitorId: id, landingPath: "/billing/plans", expiresAt: createdAt })) });
      await db.platformReferralAttribution.createMany({ data: reversed.map((id) => ({
        referralCodeId: alice.code.id, clickId: `${id}-c`, subscriptionId: `${id}-s`, ownerUserId: alice.user.id, codeSnapshot: alice.code.code, commissionRateBpsSnapshot: 2_000, createdAt,
      })) });

      const pages = [await listedIds(extra.search, 1), await listedIds(extra.search, 2)];
      expect(pages.map((page) => page.length)).toEqual([REFERRED_VENDOR_PAGE_SIZE, 11]);
      expect(pages.flat()).toEqual(extra.ids);
    } finally {
      await removeExtra(extra.ids);
    }
  });

  it("treats %, _ and backslash as ordinary characters, and quotes as data", async () => {
    expect(await listedIds(`${token} 商家 50%_off\\`)).toEqual([vendorId(3)]);
    expect(await listedIds(`${token}%`)).toEqual([]);
    expect(await listedIds(`${token}' OR '1'='1`)).toEqual([]);
  });

  it("does not list a vendor without any platform referral", async () => {
    const plain = await db.vendor.create({ data: { name: `plain-${token}`, slug: `plain-${token}`, email: `plain-${token}@example.test` } });
    try {
      expect(await list(`plain-${token}`)).toEqual({ rows: [], total: 0, page: 1, pageCount: 1 });
    } finally {
      await db.vendor.delete({ where: { id: plain.id } });
    }
  });
});

describe("referred vendor list URL", () => {
  it("bounds the search text and page", () => {
    expect(parseReferredVendorFilters(undefined)).toEqual({ query: "", page: 1 });
    expect(parseReferredVendorFilters({ q: ["a\u0000b", "x"], page: "0" })).toEqual({ query: "a b", page: 1 });
    expect(parseReferredVendorFilters({ q: "x".repeat(300), page: "9999" })).toEqual({ query: "x".repeat(100), page: 500 });
    expect(parseReferredVendorFilters({ page: "2e1" }).page).toBe(1);
    // An emoji at the limit is dropped whole, never cut into half a character.
    expect(parseReferredVendorFilters({ q: `${"x".repeat(99)}\u{1f600}` }).query).toBe("x".repeat(99));
    expect(parseReferredVendorFilters({ q: `${"x".repeat(98)}\u{1f600}y` }).query).toBe(`${"x".repeat(98)}\u{1f600}`);
    expect(referredVendorsHref()).toBe("/admin/billing/platform-referral-payouts#referred-vendors");
    expect(referredVendorsHref({ query: "a&b", page: 2 }, { error: "conflict" })).toBe("/admin/billing/platform-referral-payouts?error=conflict&q=a%26b&page=2#referred-vendors");
  });
});

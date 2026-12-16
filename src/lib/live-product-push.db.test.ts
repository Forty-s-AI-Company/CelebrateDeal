import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient, type CommerceFulfillmentType } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertLocalTestDatabase } from "../../scripts/local-database-safety";
import { replaceLiveProductBindings } from "./live-product-bindings";
import { LiveProductPushPayload } from "./live-product-push-contract";
import {
  commandLiveProductPush,
  loadLiveProductPushHostState,
  LiveProductPushAccessDenied,
  LiveProductPushError,
  readViewerLiveProductPush,
  toLivePushedProduct,
} from "./live-product-push";

let db: PrismaClient;
const vendorIds: string[] = [];
beforeAll(() => { assertLocalTestDatabase("DATABASE_URL", process.env.DATABASE_URL); db = new PrismaClient({ log: [] }); });
afterEach(async () => {
  const ids = vendorIds.splice(0);
  await db.auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  await db.vendor.deleteMany({ where: { id: { in: ids } } });
});
afterAll(async () => { await db.$disconnect(); });

type ProductOptions = {
  priceCents?: number; compareAtCents?: number | null; isActive?: boolean; inventory?: number;
  fulfillmentTypeConfirmed?: boolean; commerceDomain?: string; fulfillmentType?: CommerceFulfillmentType;
};

async function fixture(options: { liveStatus?: string; isEvergreen?: boolean; sessionMode?: string; betaFeatureGrants?: string[] } = {}) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic push vendor", slug: `push-${suffix}`, email: `${suffix}@example.test`,
    betaFeatureGrants: options.betaFeatureGrants ?? [] } });
  vendorIds.push(vendor.id);
  const product = (name: string, data: ProductOptions = {}) => db.product.create({ data: {
    vendorId: vendor.id, name, slug: `product-${randomUUID()}`, priceCents: data.priceCents ?? 1200, compareAtCents: data.compareAtCents ?? null,
    isActive: data.isActive ?? true, fulfillmentTypeConfirmed: data.fulfillmentTypeConfirmed ?? true, fulfillmentType: data.fulfillmentType ?? "physical",
    commerceDomain: data.commerceDomain ?? "merchant", inventory: data.inventory ?? 10,
    description: "合成商品說明", imageUrl: "https://images.example.test/p.jpg",
  } });
  const live = await db.live.create({ data: { vendorId: vendor.id, title: "Synthetic live", slug: `live-${suffix}`, scheduledAt: new Date(),
    status: options.liveStatus ?? "live", isEvergreen: options.isEvergreen ?? false, sessionMode: options.sessionMode ?? "single" } });
  const otherLive = await db.live.create({ data: { vendorId: vendor.id, title: "Other live", slug: `other-${suffix}`, scheduledAt: new Date(), status: "live" } });
  const a = await product("商品 A", { priceCents: 1200, compareAtCents: 2000 });
  const b = await product("商品 B", { priceCents: 3000, compareAtCents: 2500 });
  const hidden = await product("隱藏商品");
  const inactive = await product("下架商品", { isActive: false });
  const liveProductA = await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: live.id, productId: a.id, sortOrder: 0, offerLabel: "直播限定", offerPriceCents: 1 } });
  const liveProductB = await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: live.id, productId: b.id, sortOrder: 1 } });
  const liveProductHidden = await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: live.id, productId: hidden.id, sortOrder: 2, isVisible: false } });
  const liveProductInactive = await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: live.id, productId: inactive.id, sortOrder: 3 } });
  const otherLiveProduct = await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: otherLive.id, productId: a.id } });
  const actor = { userId: `user-${suffix}`, role: "owner" };
  const push = (liveProductId: string, liveId = live.id) => commandLiveProductPush(db, { vendor, actor, command: { action: "push", liveId, liveProductId } });
  const retract = (expectedLiveProductId: string) => commandLiveProductPush(db, { vendor, actor, command: { action: "retract", liveId: live.id, expectedLiveProductId } });
  const addProduct = async (name: string, data: ProductOptions = {}) => {
    const created = await product(name, data);
    const liveProduct = await db.liveProduct.create({ data: { vendorId: vendor.id, liveId: live.id, productId: created.id, sortOrder: 10 } });
    return { product: created, liveProduct };
  };
  return { vendor, live, otherLive, a, b, liveProductA, liveProductB, liveProductHidden, liveProductInactive, otherLiveProduct, actor, push, retract, addProduct };
}

async function auditActions(vendorId: string) {
  return (await db.auditLog.findMany({ where: { vendorId }, orderBy: { createdAt: "asc" }, select: { action: true, targetId: true } })).map(row => row.action);
}

describe("live product push (disposable PostgreSQL)", () => {
  it("pushes one card at a time: a new push replaces the old one, retract clears it, each change audited once", async () => {
    const f = await fixture();
    let state = await f.push(f.liveProductA.id);
    expect(state.pushedLiveProductId).toBe(f.liveProductA.id);
    state = await f.push(f.liveProductB.id);
    expect(state.pushedLiveProductId).toBe(f.liveProductB.id);
    const live = await db.live.findUniqueOrThrow({ where: { id: f.live.id } });
    expect(live.pushedLiveProductId).toBe(f.liveProductB.id);
    expect(live.productPushedAt).toBeInstanceOf(Date);
    state = await f.retract(f.liveProductB.id);
    expect(state.pushedLiveProductId).toBeNull();
    // A second retract changes nothing and writes no audit row.
    await f.retract(f.liveProductB.id);
    expect(await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true, productPushedAt: true } }))
      .toEqual({ pushedLiveProductId: null, productPushedAt: null });
    expect(await auditActions(f.vendor.id)).toEqual(["live_product_pushed", "live_product_pushed", "live_product_push_retracted"]);
  });

  it("refuses another live's, a hidden, an inactive and a foreign vendor's product without writing", async () => {
    const f = await fixture();
    const foreign = await fixture();
    for (const id of [f.otherLiveProduct.id, f.liveProductHidden.id, f.liveProductInactive.id, foreign.liveProductA.id, "missing-live-product"]) {
      await expect(f.push(id)).rejects.toMatchObject({ status: 404 });
    }
    // The foreign vendor's live cannot be addressed at all.
    await expect(f.push(foreign.liveProductA.id, foreign.live.id)).rejects.toBeInstanceOf(LiveProductPushError);
    await expect(commandLiveProductPush(db, { vendor: f.vendor, actor: f.actor, command: { action: "settings", liveId: foreign.live.id, purchaseBroadcastEnabled: false } }))
      .rejects.toMatchObject({ status: 404 });
    expect(await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } })).toEqual({ pushedLiveProductId: null });
    expect(await db.live.findUniqueOrThrow({ where: { id: foreign.live.id }, select: { pushedLiveProductId: true, purchaseBroadcastEnabled: true } }))
      .toEqual({ pushedLiveProductId: null, purchaseBroadcastEnabled: true });
    expect(await auditActions(f.vendor.id)).toEqual([]);
    expect(await loadLiveProductPushHostState(db, f.vendor, foreign.live.id)).toBeNull();
  });

  it("refuses to push on an ended, evergreen or fixed-session live, and their viewers never see a stored push", async () => {
    for (const [options, reason] of [
      [{ liveStatus: "ended" }, "ended"],
      [{ isEvergreen: true }, "evergreen"],
      [{ sessionMode: "fixed_sessions" }, "fixed_sessions"],
    ] as const) {
      const f = await fixture(options);
      await expect(f.push(f.liveProductA.id)).rejects.toMatchObject({ status: 409 });
      const state = await loadLiveProductPushHostState(db, f.vendor, f.live.id);
      expect(state).toMatchObject({ pushAvailable: false, pushUnavailableReason: reason, pushedLiveProductId: null, pushedUnavailable: null });
      // A push stored before the Live became fixed-session (or by older code) is not shown to any session.
      await db.live.update({ where: { id: f.live.id }, data: { pushedLiveProductId: f.liveProductA.id, productPushedAt: new Date() } });
      expect((await readViewerLiveProductPush(db, { vendorId: f.vendor.id, liveId: f.live.id })).pushed).toBeNull();
      expect(await auditActions(f.vendor.id)).toEqual([]);
    }
  });

  it("serves viewers the checkout price (Product.priceCents), never LiveProduct.offerPriceCents, and the original price only when higher", async () => {
    const f = await fixture();
    const scope = { vendorId: f.vendor.id, liveId: f.live.id };
    expect(await readViewerLiveProductPush(db, scope)).toEqual({ pushed: null, cardSize: "small", purchaseBroadcast: { enabled: true, showOnMobile: true } });
    await f.push(f.liveProductA.id);
    const first = LiveProductPushPayload.parse(await readViewerLiveProductPush(db, scope));
    expect(first.pushed).toMatchObject({ liveProductId: f.liveProductA.id, productId: f.a.id, name: "商品 A", priceCents: 1200, compareAtCents: 2000,
      currency: "TWD", offerLabel: "直播限定", description: "合成商品說明", imageUrl: "https://images.example.test/p.jpg" });
    await f.push(f.liveProductB.id);
    const second = LiveProductPushPayload.parse(await readViewerLiveProductPush(db, scope));
    expect(second.pushed?.priceCents).toBe(3000);
    expect(second.pushed).not.toHaveProperty("compareAtCents");
  });

  it("reads as nothing pushed once the product is hidden, removed or deactivated after the push", async () => {
    const f = await fixture();
    const scope = { vendorId: f.vendor.id, liveId: f.live.id };
    await f.push(f.liveProductA.id);
    await db.liveProduct.update({ where: { id: f.liveProductA.id }, data: { isVisible: false } });
    expect((await readViewerLiveProductPush(db, scope)).pushed).toBeNull();
    expect((await loadLiveProductPushHostState(db, f.vendor, f.live.id))?.pushedLiveProductId).toBeNull();
    await db.liveProduct.update({ where: { id: f.liveProductA.id }, data: { isVisible: true } });
    await db.product.update({ where: { id: f.a.id }, data: { isActive: false } });
    expect((await readViewerLiveProductPush(db, scope)).pushed).toBeNull();
    await db.product.update({ where: { id: f.a.id }, data: { isActive: true } });
    await db.liveProduct.delete({ where: { id: f.liveProductA.id } });
    expect((await readViewerLiveProductPush(db, scope)).pushed).toBeNull();
    // Ending the room also stops the card.
    await f.push(f.liveProductB.id);
    await db.live.update({ where: { id: f.live.id }, data: { status: "ended" } });
    expect((await readViewerLiveProductPush(db, scope)).pushed).toBeNull();
  });

  it("stores card size and ticker settings, audits only real changes, and denies a suspended vendor's viewers", async () => {
    const f = await fixture();
    const settings = (command: { cardSize?: "small" | "large"; purchaseBroadcastEnabled?: boolean; purchaseBroadcastShowOnMobile?: boolean }) =>
      commandLiveProductPush(db, { vendor: f.vendor, actor: f.actor, command: { action: "settings", liveId: f.live.id, ...command } });
    const state = await settings({ cardSize: "large", purchaseBroadcastShowOnMobile: false });
    expect(state).toMatchObject({ cardSize: "large", purchaseBroadcast: { enabled: true, showOnMobile: false } });
    await settings({ cardSize: "large" });
    await settings({ purchaseBroadcastEnabled: false });
    expect(await readViewerLiveProductPush(db, { vendorId: f.vendor.id, liveId: f.live.id }))
      .toEqual({ pushed: null, cardSize: "large", purchaseBroadcast: { enabled: false, showOnMobile: false } });
    expect(await auditActions(f.vendor.id)).toEqual(["live_product_push_settings_updated", "live_product_push_settings_updated"]);
    await db.vendor.update({ where: { id: f.vendor.id }, data: { suspendedAt: new Date(), suspendedReason: "合成" } });
    await expect(readViewerLiveProductPush(db, { vendorId: f.vendor.id, liveId: f.live.id })).rejects.toBeInstanceOf(LiveProductPushAccessDenied);
    // A mismatched vendor/live pair never resolves.
    const other = await fixture();
    await expect(readViewerLiveProductPush(db, { vendorId: other.vendor.id, liveId: f.live.id })).rejects.toBeInstanceOf(LiveProductPushAccessDenied);
  });

  it("the database refuses an unknown card size and a half-set push", async () => {
    const f = await fixture();
    await expect(db.live.update({ where: { id: f.live.id }, data: { productCardSize: "huge" } })).rejects.toThrow();
    await expect(db.live.update({ where: { id: f.live.id }, data: { pushedLiveProductId: f.liveProductA.id } })).rejects.toThrow();
  });
});

async function auditRows(vendorId: string) {
  return db.auditLog.findMany({ where: { vendorId }, orderBy: { createdAt: "asc" }, select: { action: true, actorId: true, actorLabel: true, before: true, after: true } });
}

/** Holds the Live row lock from a third connection until `release`, so the commands under test queue behind it together.
 * It takes the same mode as the push and the save (FOR NO KEY UPDATE): queueing behind it proves that mode serializes them. */
async function holdLiveLock(liveId: string) {
  let release!: () => void;
  let locked!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lockTaken = new Promise<void>(resolve => { locked = resolve; });
  const holder = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Live" WHERE "id" = ${liveId} FOR NO KEY UPDATE`;
    locked();
    await gate;
  }, { timeout: 30_000, maxWait: 10_000 });
  await lockTaken;
  return { release, holder };
}

async function waitForLockWaiters(count: number) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [row] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*)::bigint AS waiting FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`;
    if (Number(row?.waiting ?? 0) >= count) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`expected ${count} lock waiters`);
}

describe("live product push review fixes (disposable PostgreSQL)", () => {
  it("keeps the push on the same product when the Live's products are saved again, and clears it with an audit row when the product is removed", async () => {
    const f = await fixture();
    const pushed = await f.push(f.liveProductA.id);
    const pushedAt = pushed.pushedAt;
    // A value resolved before the transaction (no auth query while the Live is locked).
    const auditActor = { actorId: "synthetic-editor", actorLabel: "admin" };
    // Save again with the same product (new LiveProduct ids): the push follows product A.
    await db.$transaction(tx => replaceLiveProductBindings(tx, { vendorId: f.vendor.id, liveId: f.live.id, productIds: [f.b.id, f.a.id] }, { auditActor }));
    const rebound = await db.liveProduct.findFirstOrThrow({ where: { vendorId: f.vendor.id, liveId: f.live.id, productId: f.a.id } });
    expect(rebound.id).not.toBe(f.liveProductA.id);
    const live = await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true, productPushedAt: true } });
    expect(live).toEqual({ pushedLiveProductId: rebound.id, productPushedAt: new Date(pushedAt!) });
    expect((await readViewerLiveProductPush(db, { vendorId: f.vendor.id, liveId: f.live.id })).pushed).toMatchObject({ productId: f.a.id, liveProductId: rebound.id });
    expect(await auditActions(f.vendor.id)).toEqual(["live_product_pushed"]);

    // Save without product A: the push is cleared in the same transaction and audited.
    await db.$transaction(tx => replaceLiveProductBindings(tx, { vendorId: f.vendor.id, liveId: f.live.id, productIds: [f.b.id] }, { auditActor }));
    expect(await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true, productPushedAt: true } }))
      .toEqual({ pushedLiveProductId: null, productPushedAt: null });
    const rows = await auditRows(f.vendor.id);
    expect(rows.map(row => row.action)).toEqual(["live_product_pushed", "live_product_push_retracted"]);
    expect(rows[1]).toMatchObject({ actorId: "synthetic-editor", actorLabel: "admin",
      before: { pushedLiveProductId: rebound.id, productId: f.a.id }, after: { pushedLiveProductId: null, reason: "product_removed_from_live" } });

    // Another vendor's save never touches this Live's push or bindings.
    const other = await fixture();
    const reboundB = await db.liveProduct.findFirstOrThrow({ where: { vendorId: f.vendor.id, liveId: f.live.id, productId: f.b.id } });
    await f.push(reboundB.id);
    const bindingsBefore = await db.liveProduct.count({ where: { vendorId: f.vendor.id, liveId: f.live.id } });
    const before = await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } });
    await db.$transaction(tx => replaceLiveProductBindings(tx, { vendorId: other.vendor.id, liveId: f.live.id, productIds: [] }, { auditActor }));
    expect(before).toEqual({ pushedLiveProductId: reboundB.id });
    expect(await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } })).toEqual(before);
    expect(await db.liveProduct.count({ where: { vendorId: f.vendor.id, liveId: f.live.id } })).toBe(bindingsBefore);
  });

  it("retract is a compare-and-set: a push replaced by another host answers 409 with the latest state and is kept", async () => {
    const f = await fixture();
    await f.push(f.liveProductA.id);
    await f.push(f.liveProductB.id);
    const error = await f.retract(f.liveProductA.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LiveProductPushError);
    expect(error).toMatchObject({ status: 409, state: { pushedLiveProductId: f.liveProductB.id } });
    expect(await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } })).toEqual({ pushedLiveProductId: f.liveProductB.id });
    expect(await auditActions(f.vendor.id)).toEqual(["live_product_pushed", "live_product_pushed"]);
    expect((await f.retract(f.liveProductB.id)).pushedLiveProductId).toBeNull();
  });

  it("only pushes what checkout would sell, marks sold-out products, and reports a stored push that stopped being sellable", async () => {
    const f = await fixture();
    const free = await f.addProduct("免費商品", { priceCents: 0 });
    const unconfirmed = await f.addProduct("未確認出貨商品", { fulfillmentTypeConfirmed: false });
    const soldOut = await f.addProduct("售完商品", { inventory: 0 });
    for (const item of [free, unconfirmed]) await expect(f.push(item.liveProduct.id)).rejects.toMatchObject({ status: 404 });
    let state = await loadLiveProductPushHostState(db, f.vendor, f.live.id);
    const row = (id: string) => state?.products.find(product => product.liveProductId === id);
    expect(row(free.liveProduct.id)).toMatchObject({ pushable: false });
    expect(row(unconfirmed.liveProduct.id)).toMatchObject({ pushable: false });
    expect(row(soldOut.liveProduct.id)).toMatchObject({ pushable: true, soldOut: true });
    expect(row(f.liveProductA.id)).toMatchObject({ pushable: true, soldOut: false });

    await f.push(f.liveProductA.id);
    await db.product.update({ where: { id: f.a.id }, data: { isActive: false } });
    state = await loadLiveProductPushHostState(db, f.vendor, f.live.id);
    expect(state).toMatchObject({ pushedLiveProductId: null, pushedAt: null, pushedUnavailable: { liveProductId: f.liveProductA.id, name: "商品 A" } });
    expect((await readViewerLiveProductPush(db, { vendorId: f.vendor.id, liveId: f.live.id })).pushed).toBeNull();
    // A removed product is reported too (name read without the visibility filter).
    await db.liveProduct.update({ where: { id: f.liveProductA.id }, data: { isVisible: false } });
    expect((await loadLiveProductPushHostState(db, f.vendor, f.live.id))?.pushedUnavailable).toEqual({ liveProductId: f.liveProductA.id, name: "商品 A" });
    // The host can retract that stale push.
    state = await f.retract(f.liveProductA.id);
    expect(state).toMatchObject({ pushedLiveProductId: null, pushedUnavailable: null });
    expect(await auditActions(f.vendor.id)).toEqual(["live_product_pushed", "live_product_push_retracted"]);
  });

  it("follows the courses module: a course product cannot be pushed while it is closed, and a pushed one disappears when it closes", async () => {
    const closed = await fixture();
    const course = await closed.addProduct("合成課程", { commerceDomain: "course", fulfillmentType: "course" });
    await expect(closed.push(course.liveProduct.id)).rejects.toMatchObject({ status: 404 });
    expect((await loadLiveProductPushHostState(db, closed.vendor, closed.live.id))?.products.find(item => item.liveProductId === course.liveProduct.id))
      .toMatchObject({ pushable: false });

    const open = await fixture({ betaFeatureGrants: ["courses"] });
    const openCourse = await open.addProduct("合成課程", { commerceDomain: "course", fulfillmentType: "course" });
    expect((await open.push(openCourse.liveProduct.id)).pushedLiveProductId).toBe(openCourse.liveProduct.id);
    const scope = { vendorId: open.vendor.id, liveId: open.live.id };
    expect((await readViewerLiveProductPush(db, scope)).pushed?.productId).toBe(openCourse.product.id);
    const closedVendor = await db.vendor.update({ where: { id: open.vendor.id }, data: { betaFeatureGrants: [] } });
    expect((await readViewerLiveProductPush(db, scope)).pushed).toBeNull();
    expect((await loadLiveProductPushHostState(db, closedVendor, open.live.id))?.pushedUnavailable).toMatchObject({ liveProductId: openCourse.liveProduct.id });
  });

  it("serializes two pushes at once: one wins, and each audit row records the push it really replaced", async () => {
    const f = await fixture();
    const { release, holder } = await holdLiveLock(f.live.id);
    const first = f.push(f.liveProductA.id);
    const second = f.push(f.liveProductB.id);
    await waitForLockWaiters(2);
    release();
    await holder;
    await Promise.all([first, second]);
    const final = (await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } })).pushedLiveProductId;
    expect([f.liveProductA.id, f.liveProductB.id]).toContain(final);
    const other = final === f.liveProductA.id ? f.liveProductB.id : f.liveProductA.id;
    const rows = await auditRows(f.vendor.id);
    expect(rows).toHaveLength(2);
    const byAfter = new Map(rows.map(row => [(row.after as { pushedLiveProductId: string }).pushedLiveProductId, row.before]));
    expect(byAfter.get(other)).toEqual({ pushedLiveProductId: null });
    expect(byAfter.get(final!)).toEqual({ pushedLiveProductId: other });
  });

  it("serializes a retract with a push at once: the new push always survives", async () => {
    const f = await fixture();
    await f.push(f.liveProductA.id);
    const { release, holder } = await holdLiveLock(f.live.id);
    const retract = f.retract(f.liveProductA.id);
    const push = f.push(f.liveProductB.id);
    await waitForLockWaiters(2);
    release();
    await holder;
    const [retracted, pushed] = await Promise.allSettled([retract, push]);
    expect(pushed.status).toBe("fulfilled");
    if (retracted.status === "rejected") expect(retracted.reason).toMatchObject({ status: 409, state: { pushedLiveProductId: f.liveProductB.id } });
    expect(await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } })).toEqual({ pushedLiveProductId: f.liveProductB.id });
    const actions = await auditActions(f.vendor.id);
    expect(actions.filter(action => action === "live_product_pushed")).toHaveLength(2);
    expect(actions.filter(action => action === "live_product_push_retracted")).toHaveLength(retracted.status === "fulfilled" ? 1 : 0);
  });

  it("a save holding the Live lock still lets viewers write rows that reference the Live, and a push still waits for it", async () => {
    const f = await fixture();
    await f.push(f.liveProductA.id);
    // A viewer analytics event checks its foreign key to Live with KEY SHARE (as seats, chat and registrations do); fail fast instead of waiting.
    const insertViewerEvent = () => db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
      return tx.analyticsEvent.create({ data: { vendorId: f.vendor.id, liveId: f.live.id, eventType: "page_view", visitorId: `visitor-${randomUUID()}` } });
    });

    /** Runs `lock` in its own transaction and keeps it open until `release`, as a long save transaction would. */
    async function holdWith(lock: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
      let release!: () => void;
      let locked!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const lockTaken = new Promise<void>(resolve => { locked = resolve; });
      const holder = db.$transaction(async tx => { await lock(tx); locked(); await gate; }, { timeout: 30_000, maxWait: 10_000 });
      await lockTaken;
      return { release, holder };
    }

    // The save's own lock (replaceLiveProductBindings) does not block the insert.
    const saving = await holdWith(tx => replaceLiveProductBindings(tx, { vendorId: f.vendor.id, liveId: f.live.id, productIds: [f.a.id, f.b.id] }));
    await expect(insertViewerEvent()).resolves.toMatchObject({ liveId: f.live.id });
    // Host writes are still serialized behind the save.
    const pushB = f.push(f.liveProductB.id);
    await waitForLockWaiters(1);
    saving.release();
    await saving.holder;
    // liveProductB's row was replaced by the save, so the queued push reads the saved bindings and refuses it.
    await expect(pushB).rejects.toMatchObject({ status: 404 });
    const reboundA = await db.liveProduct.findFirstOrThrow({ where: { vendorId: f.vendor.id, liveId: f.live.id, productId: f.a.id } });
    expect((await db.live.findUniqueOrThrow({ where: { id: f.live.id }, select: { pushedLiveProductId: true } })).pushedLiveProductId).toBe(reboundA.id);

    // Control: the former FOR UPDATE lock does block the same insert, so the check above is meaningful.
    const strong = await holdWith(tx => tx.$queryRaw`SELECT "id" FROM "Live" WHERE "id" = ${f.live.id} FOR UPDATE`);
    await expect(insertViewerEvent()).rejects.toThrow();
    strong.release();
    await strong.holder;
    expect(await db.analyticsEvent.count({ where: { vendorId: f.vendor.id, liveId: f.live.id } })).toBe(1);
  });

  it("truncates long text by code point without splitting an emoji and stays within the contract", () => {
    const product = { id: "p1", name: `${"名".repeat(199)}😀尾`, description: null, priceCents: 100, compareAtCents: null, currency: "TWD", imageUrl: null,
      isActive: true, fulfillmentTypeConfirmed: true, inventory: 1, commerceDomain: "merchant", fulfillmentType: "physical" };
    const card = toLivePushedProduct({ id: "lp1", offerLabel: `${"a".repeat(79)}😀`, product }, new Date("2026-12-16T00:00:00.000Z"));
    expect(card?.name).toBe("名".repeat(199));
    expect(card?.offerLabel).toBe("a".repeat(79));
    const fits = toLivePushedProduct({ id: "lp1", offerLabel: null, product: { ...product, name: `${"名".repeat(198)}😀尾` } }, new Date());
    expect(fits?.name).toBe(`${"名".repeat(198)}😀`);
  });
});
describe("checkout price source", () => {
  it("checkout still charges Product.priceCents and does not read LiveProduct.offerPriceCents (keep the pushed card price in step)", () => {
    const source = readFileSync(path.join(process.cwd(), "src/app/api/payments/checkout/route.ts"), "utf8");
    expect(source).toContain("const checkoutAmountCents = product.priceCents + ");
    expect(source).not.toContain("offerPriceCents");
  });
});

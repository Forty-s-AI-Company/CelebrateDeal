import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertLocalTestDatabase } from "../../scripts/local-database-safety";
import { LiveProductPushPayload } from "./live-product-push-contract";
import {
  commandLiveProductPush,
  loadLiveProductPushHostState,
  LiveProductPushAccessDenied,
  LiveProductPushError,
  readViewerLiveProductPush,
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

async function fixture(options: { liveStatus?: string; isEvergreen?: boolean } = {}) {
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic push vendor", slug: `push-${suffix}`, email: `${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  const product = (name: string, data: { priceCents?: number; compareAtCents?: number | null; isActive?: boolean } = {}) => db.product.create({ data: {
    vendorId: vendor.id, name, slug: `product-${randomUUID()}`, priceCents: data.priceCents ?? 1200, compareAtCents: data.compareAtCents ?? null,
    isActive: data.isActive ?? true, fulfillmentTypeConfirmed: true, fulfillmentType: "physical", commerceDomain: "merchant",
    description: "合成商品說明", imageUrl: "https://images.example.test/p.jpg",
  } });
  const live = await db.live.create({ data: { vendorId: vendor.id, title: "Synthetic live", slug: `live-${suffix}`, scheduledAt: new Date(),
    status: options.liveStatus ?? "live", isEvergreen: options.isEvergreen ?? false } });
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
  return { vendor, live, otherLive, a, b, liveProductA, liveProductB, liveProductHidden, liveProductInactive, otherLiveProduct, actor, push };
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
    state = await commandLiveProductPush(db, { vendor: f.vendor, actor: f.actor, command: { action: "retract", liveId: f.live.id } });
    expect(state.pushedLiveProductId).toBeNull();
    // A second retract changes nothing and writes no audit row.
    await commandLiveProductPush(db, { vendor: f.vendor, actor: f.actor, command: { action: "retract", liveId: f.live.id } });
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

  it("refuses to push on an ended or evergreen live", async () => {
    for (const options of [{ liveStatus: "ended" }, { isEvergreen: true }]) {
      const f = await fixture(options);
      await expect(f.push(f.liveProductA.id)).rejects.toMatchObject({ status: 409 });
      const state = await loadLiveProductPushHostState(db, f.vendor, f.live.id);
      expect(state?.pushAvailable).toBe(false);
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
    expect(second.pushed).not.toHaveProperty("offerLabel");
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

describe("checkout price source", () => {
  it("checkout still charges Product.priceCents and does not read LiveProduct.offerPriceCents (keep the pushed card price in step)", () => {
    const source = readFileSync(path.join(process.cwd(), "src/app/api/payments/checkout/route.ts"), "utf8");
    expect(source).toContain("const checkoutAmountCents = product.priceCents + ");
    expect(source).not.toContain("offerPriceCents");
  });
});

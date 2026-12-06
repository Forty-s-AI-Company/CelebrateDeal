import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  BUYER_SUPPORT_COOKIE_PREFIX,
  buyerVisibleSupportCaseScopes,
  hashBuyerSupportToken,
  issueBuyerSupportGrant,
  resolveBuyerOrderDetail,
  resolveBuyerOrderItemDelivery,
  resolveBuyerSupportGrants,
  rotateBuyerSupportGrant,
} from "@/lib/buyer-support-access";
import { protectOrderItemDeliverySnapshot } from "@/lib/product-delivery";

beforeEach(() => {
  process.env.CSRF_SECRET = "g7-48-buyer-delivery-test-secret-32-bytes";
});

describe("buyer support order capability", () => {
  it("limits public case queries to an exact order that was created by or shared with the buyer", () => {
    expect(buyerVisibleSupportCaseScopes([
      { id: "grant-1", vendorId: "vendor-1", orderId: "order-1" },
    ])).toEqual([{
      vendorId: "vendor-1",
      orderId: "order-1",
      OR: [
        { createdByBuyerGrantId: "grant-1" },
        { events: { some: { audience: "buyer" } } },
      ],
    }]);
  });

  it("stores only a SHA-256 hash when issuing a per-order cookie", async () => {
    const create = vi.fn(async ({ data }) => ({ cookieKey: data.cookieKey }));
    const db = {
      buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback) => callback({
        buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null), create },
      })),
    };
    const cookie = await issueBuyerSupportGrant(db as never, {
      request: new Request("https://example.test/checkout"),
      vendorId: "vendor-1",
      orderId: "order-1",
      now: new Date("2026-08-08T12:00:00.000Z"),
    });
    const stored = create.mock.calls[0][0].data;

    expect(cookie.name).toMatch(new RegExp(`^${BUYER_SUPPORT_COOKIE_PREFIX}[a-f0-9]{32}$`, "u"));
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(stored.tokenHash).toBe(hashBuyerSupportToken(cookie.value));
    expect(JSON.stringify(stored)).not.toContain(cookie.value);
    expect(stored.vendorId).toBe("vendor-1");
    expect(stored.orderId).toBe("order-1");
    // Serializable page-level predicate locks made other orders' checkouts
    // abort each other; the unique index and rotationCount CAS are enough.
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  });

  it("re-runs the grant transaction after a serialization failure instead of failing a placed order", async () => {
    const create = vi.fn(async ({ data }) => ({ cookieKey: data.cookieKey }));
    const tx = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null), create } };
    const $transaction = vi.fn()
      .mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("could not serialize access", { code: "P2034", clientVersion: "test" }))
      .mockImplementation(async (callback) => callback(tx));
    const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null) }, $transaction };

    const cookie = await issueBuyerSupportGrant(db as never, {
      request: new Request("https://example.test/checkout"),
      vendorId: "vendor-1",
      orderId: "order-1",
    });

    expect($transaction).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data.tokenHash).toBe(hashBuyerSupportToken(cookie.value));
  });

  it("does not retry a non-transient grant failure", async () => {
    const $transaction = vi.fn().mockRejectedValue(new Error("buyer_support_conflict"));
    const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null) }, $transaction };

    await expect(issueBuyerSupportGrant(db as never, {
      request: new Request("https://example.test/checkout"),
      vendorId: "vendor-1",
      orderId: "order-1",
    })).rejects.toThrow("buyer_support_conflict");
    expect($transaction).toHaveBeenCalledTimes(1);
  });

  describe("same-order race", () => {
    const serializationFailure = () => new Prisma.PrismaClientKnownRequestError(
      "could not serialize access", { code: "P2034", clientVersion: "test" },
    );
    const otherRequestsGrant = { id: "grant-1", cookieKey: "a".repeat(32), rotationCount: 0 };
    const issue = (db: unknown) => issueBuyerSupportGrant(db as never, {
      request: new Request("https://example.test/checkout"),
      vendorId: "vendor-1",
      orderId: "order-1",
      now: new Date("2026-08-08T12:00:00.000Z"),
    });

    it("does not rotate a grant another request created after this one found none", async () => {
      const create = vi.fn();
      const updateMany = vi.fn();
      const tx = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(otherRequestsGrant), create, updateMany } };
      const $transaction = vi.fn(async (callback) => callback(tx));
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null) }, $transaction };

      await expect(issue(db)).rejects.toThrow("buyer_support_conflict");
      expect($transaction).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("fails with a conflict instead of rotating when the retry finds the other request's new grant", async () => {
      const create = vi.fn();
      const updateMany = vi.fn();
      const tx = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(otherRequestsGrant), create, updateMany } };
      const $transaction = vi.fn()
        .mockRejectedValueOnce(serializationFailure())
        .mockImplementation(async (callback) => callback(tx));
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null) }, $transaction };

      await expect(issue(db)).rejects.toThrow("buyer_support_conflict");
      expect($transaction).toHaveBeenCalledTimes(2);
      expect(create).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("reports the other request's concurrent insert as a conflict without retrying", async () => {
      const create = vi.fn().mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed", { code: "P2002", clientVersion: "test" },
      ));
      const tx = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null), create } };
      const $transaction = vi.fn(async (callback) => callback(tx));
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(null) }, $transaction };

      await expect(issue(db)).rejects.toThrow("buyer_support_conflict");
      expect($transaction).toHaveBeenCalledTimes(1);
    });

    it("does not rotate again when another request rotated the existing grant first", async () => {
      const updateMany = vi.fn();
      const existing = {
        id: "grant-1", cookieKey: "a".repeat(32), tokenHash: hashBuyerSupportToken("x".repeat(43)),
        expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null, rotationCount: 2,
      };
      const tx = { buyerSupportOrderGrant: {
        findUnique: vi.fn().mockResolvedValue({ id: "grant-1", cookieKey: existing.cookieKey, rotationCount: 3 }),
        updateMany,
      } };
      const $transaction = vi.fn()
        .mockRejectedValueOnce(serializationFailure())
        .mockImplementation(async (callback) => callback(tx));
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(existing) }, $transaction };

      await expect(issue(db)).rejects.toThrow("buyer_support_conflict");
      expect($transaction).toHaveBeenCalledTimes(2);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("still retries a conflict from another order and rotates the unchanged grant", async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const existing = {
        id: "grant-1", cookieKey: "a".repeat(32), tokenHash: hashBuyerSupportToken("x".repeat(43)),
        expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null, rotationCount: 2,
      };
      const tx = { buyerSupportOrderGrant: {
        findUnique: vi.fn().mockResolvedValue({ id: "grant-1", cookieKey: existing.cookieKey, rotationCount: 2 }),
        updateMany,
      } };
      const $transaction = vi.fn()
        .mockRejectedValueOnce(serializationFailure())
        .mockImplementation(async (callback) => callback(tx));
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(existing) }, $transaction };

      const cookie = await issue(db);

      expect($transaction).toHaveBeenCalledTimes(2);
      expect(cookie.name).toBe(`${BUYER_SUPPORT_COOKIE_PREFIX}${existing.cookieKey}`);
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: "grant-1", vendorId: "vendor-1", orderId: "order-1", rotationCount: 2 },
        data: expect.objectContaining({
          tokenHash: hashBuyerSupportToken(cookie.value),
          rotationCount: { increment: 1 },
        }),
      }));
    });

    it("fails with a conflict without retrying when a concurrent rotation wins the compare-and-set", async () => {
      // Under READ COMMITTED both requests can read rotationCount 2; the loser's
      // UPDATE waits for the winner, is re-checked against rotationCount 3 and
      // matches no row.
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const existing = {
        id: "grant-1", cookieKey: "a".repeat(32), tokenHash: hashBuyerSupportToken("x".repeat(43)),
        expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null, rotationCount: 2,
      };
      const tx = { buyerSupportOrderGrant: {
        findUnique: vi.fn().mockResolvedValue({ id: "grant-1", cookieKey: existing.cookieKey, rotationCount: 2 }),
        updateMany,
      } };
      const $transaction = vi.fn(async (callback) => callback(tx));
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(existing) }, $transaction };

      await expect(issue(db)).rejects.toThrow("buyer_support_conflict");
      expect($transaction).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: "grant-1", vendorId: "vendor-1", orderId: "order-1", rotationCount: 2 },
      }));
    });
  });

  describe("request that already holds the live cookie", () => {
    const token = "t".repeat(43);
    const existing = {
      id: "grant-1", cookieKey: "a".repeat(32), tokenHash: hashBuyerSupportToken(token),
      expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null, rotationCount: 2,
    };
    const issueWithCookie = (db: unknown) => issueBuyerSupportGrant(db as never, {
      request: new Request("https://example.test/checkout", {
        headers: { cookie: `${BUYER_SUPPORT_COOKIE_PREFIX}${existing.cookieKey}=${token}` },
      }),
      vendorId: "vendor-1",
      orderId: "order-1",
      now: new Date("2026-08-08T12:00:00.000Z"),
    });

    it("keeps the cookie and touches only the vendor's grant for that order", async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const $transaction = vi.fn();
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(existing), updateMany }, $transaction };

      const cookie = await issueWithCookie(db);

      expect(cookie).toEqual({
        name: `${BUYER_SUPPORT_COOKIE_PREFIX}${existing.cookieKey}`, value: token, expiresAt: existing.expiresAt,
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: "grant-1", vendorId: "vendor-1", orderId: "order-1" },
        data: { lastAccessedAt: new Date("2026-08-08T12:00:00.000Z") },
      });
      expect($transaction).not.toHaveBeenCalled();
    });

    it("fails instead of returning the cookie when the grant disappeared", async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const db = { buyerSupportOrderGrant: { findUnique: vi.fn().mockResolvedValue(existing), updateMany }, $transaction: vi.fn() };

      await expect(issueWithCookie(db)).rejects.toThrow("buyer_support_unavailable");
    });
  });

  it("resolves only an exact cookie-name and token-hash pair", async () => {
    const token = "a".repeat(43);
    const cookieKey = "b".repeat(32);
    const grant = {
      id: "grant-1", cookieKey, tokenHash: hashBuyerSupportToken(token),
      vendorId: "vendor-1", orderId: "order-1", rotationCount: 0,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null,
      order: { id: "order-1" },
    };
    const db = { buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([grant]) } };

    await expect(resolveBuyerSupportGrants(db as never, {
      getAll: () => [{ name: `${BUYER_SUPPORT_COOKIE_PREFIX}${cookieKey}`, value: token }],
    }, new Date("2026-08-08T00:00:00.000Z"))).resolves.toEqual([grant]);
    await expect(resolveBuyerSupportGrants(db as never, {
      getAll: () => [{ name: `${BUYER_SUPPORT_COOKIE_PREFIX}${"c".repeat(32)}`, value: token }],
    }, new Date("2026-08-08T00:00:00.000Z"))).resolves.toEqual([]);
    const query = db.buyerSupportOrderGrant.findMany.mock.calls[0]?.[0];
    expect(query.include.order.select.items).toEqual({ orderBy: { lineIndex: "asc" }, take: 1, select: { productId: true } });
    expect(JSON.stringify(query)).not.toContain("buyerEncryptedEnvelope");
  });

  it("rotates with compare-and-swap and never returns the old token", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      buyerSupportOrderGrant: {
        findUnique: vi.fn().mockResolvedValue({
          id: "grant-1", cookieKey: "d".repeat(32), rotationCount: 3,
          revokedAt: null, expiresAt: new Date("2027-01-01T00:00:00.000Z"),
        }),
        updateMany,
      },
    };
    const result = await rotateBuyerSupportGrant(tx as never, {
      grantId: "grant-1", expectedRotationCount: 3,
      now: new Date("2026-08-08T00:00:00.000Z"),
    });

    expect(result.rotationCount).toBe(4);
    expect(result.cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ rotationCount: 3 }),
      data: expect.objectContaining({
        tokenHash: hashBuyerSupportToken(result.cookie.value),
        rotationCount: { increment: 1 },
      }),
    }));
  });

  it("resolves a buyer order through the active exact-order grant using a public-safe projection", async () => {
    const token = "e".repeat(43);
    const cookieKey = "f".repeat(32);
    const grant = {
      id: "grant-1", cookieKey, tokenHash: hashBuyerSupportToken(token),
      vendorId: "vendor-1", orderId: "order-1", rotationCount: 0,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null,
      order: { id: "order-1" },
    };
    const findFirst = vi.fn().mockResolvedValue({ id: "order-1", orderNumber: "CD-001" });
    const db = {
      buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([grant]) },
      commerceOrder: { findFirst },
    };

    await expect(resolveBuyerOrderDetail(db as never, {
      getAll: () => [{ name: `${BUYER_SUPPORT_COOKIE_PREFIX}${cookieKey}`, value: token }],
    }, "grant-1", new Date("2026-08-08T00:00:00.000Z"))).resolves.toEqual({
      id: "order-1", orderNumber: "CD-001",
    });

    const query = findFirst.mock.calls[0]?.[0];
    expect(query.where).toEqual(expect.objectContaining({
      id: "order-1",
      vendorId: "vendor-1",
      buyerSupportOrderGrants: { some: expect.objectContaining({ id: "grant-1", revokedAt: null }) },
    }));
    const serializedSelect = JSON.stringify(query.select);
    for (const forbidden of [
      "buyerEncryptedEnvelope", "shippingEncryptedEnvelope", "checkoutIdentityHash",
      "trackingNumber", "trackingUrl", "accessEncryptedEnvelope", "paymentTransactionId",
      "refundRecordId", "sanitizedData", "destinationEncryptedEnvelope", "instructionsEncryptedEnvelope",
    ]) {
      expect(serializedSelect).not.toContain(forbidden);
    }
    expect(serializedSelect).toContain("shippingMaskedSummary");
    expect(serializedSelect).toContain("serviceMaskedSummary");
    expect(serializedSelect).toContain("deliverySnapshot");
    expect(serializedSelect).toContain("destinationMaskedSummary");
  });

  it("reveals an immutable delivery only for the exact active buyer grant and fulfillment", async () => {
    const token = "g".repeat(43);
    const cookieKey = "1".repeat(32);
    const now = new Date("2026-08-08T00:00:00.000Z");
    const binding = { vendorId: "vendor-1", orderId: "order-1", orderItemId: "item-1", snapshotId: "snapshot-1" };
    const encrypted = protectOrderItemDeliverySnapshot({
      destinationUrl: "https://delivery.example.com/buyer/content",
      instructions: "請先下載教材。",
    }, binding);
    const grant = {
      id: "grant-1", cookieKey, tokenHash: hashBuyerSupportToken(token),
      vendorId: "vendor-1", orderId: "order-1", rotationCount: 0,
      expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null,
      order: { id: "order-1" },
    };
    const findFirst = vi.fn().mockResolvedValue({
      id: "item-1", vendorId: "vendor-1", orderId: "order-1", productName: "數位教材", fulfillmentType: "digital",
      order: { orderNumber: "CD-001", status: "paid" },
      entitlement: { status: "granted", expiresAt: null, revokedAt: null },
      serviceFulfillment: null,
      deliverySnapshot: {
        id: "snapshot-1", deliveryKind: "digital_link", title: "教材下載",
        ...encrypted,
        allowlistSnapshot: { hostname: "delivery.example.com", pathPrefix: "/buyer/content", allowQuery: false },
        revokedAt: null,
      },
    });
    const db = {
      buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([grant]) },
      commerceOrderItem: { findFirst },
    };

    await expect(resolveBuyerOrderItemDelivery(db as never, {
      getAll: () => [{ name: `${BUYER_SUPPORT_COOKIE_PREFIX}${cookieKey}`, value: token }],
    }, { grantId: "grant-1", itemId: "item-1", now })).resolves.toEqual({
      orderNumber: "CD-001",
      productName: "數位教材",
      deliveryKind: "digital_link",
      title: "教材下載",
      destinationUrl: "https://delivery.example.com/buyer/content",
      instructions: "請先下載教材。",
    });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "item-1", vendorId: "vendor-1", orderId: "order-1" }),
    }));
  });

  it("fails closed for foreign, expired, refunded, revoked, or tampered delivery access", async () => {
    const token = "h".repeat(43);
    const cookieKey = "2".repeat(32);
    const now = new Date("2026-08-08T00:00:00.000Z");
    const grant = {
      id: "grant-1", cookieKey, tokenHash: hashBuyerSupportToken(token), vendorId: "vendor-1", orderId: "order-1",
      rotationCount: 0, expiresAt: new Date("2027-01-01T00:00:00.000Z"), revokedAt: null, order: { id: "order-1" },
    };
    const cookieSource = { getAll: () => [{ name: `${BUYER_SUPPORT_COOKIE_PREFIX}${cookieKey}`, value: token }] };
    const binding = { vendorId: "vendor-1", orderId: "order-1", orderItemId: "item-1", snapshotId: "snapshot-1" };
    const encrypted = protectOrderItemDeliverySnapshot({ destinationUrl: "https://delivery.example.com/buyer/content", instructions: null }, binding);
    const activeItem = {
      id: "item-1", vendorId: "vendor-1", orderId: "order-1", productName: "數位教材", fulfillmentType: "digital",
      order: { orderNumber: "CD-001", status: "paid" }, entitlement: { status: "granted", expiresAt: null, revokedAt: null },
      serviceFulfillment: null,
      deliverySnapshot: {
        id: "snapshot-1", deliveryKind: "digital_link", title: "教材下載", ...encrypted,
        allowlistSnapshot: { hostname: "evil.example.com", pathPrefix: "/buyer/content", allowQuery: false }, revokedAt: null,
      },
    };

    const foreignDb = { buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([grant]) }, commerceOrderItem: { findFirst: vi.fn().mockResolvedValue(null) } };
    await expect(resolveBuyerOrderItemDelivery(foreignDb as never, cookieSource, { grantId: "grant-1", itemId: "foreign", now })).resolves.toBeNull();

    const expiredGrant = { ...grant, expiresAt: new Date("2026-08-07T00:00:00.000Z") };
    const expiredFind = vi.fn();
    await expect(resolveBuyerOrderItemDelivery({
      buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([expiredGrant]) }, commerceOrderItem: { findFirst: expiredFind },
    } as never, cookieSource, { grantId: "grant-1", itemId: "item-1", now })).resolves.toBeNull();
    expect(expiredFind).not.toHaveBeenCalled();

    for (const item of [
      { ...activeItem, order: { ...activeItem.order, status: "refunded" } },
      { ...activeItem, deliverySnapshot: { ...activeItem.deliverySnapshot, revokedAt: now } },
      activeItem,
    ]) {
      const db = { buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([grant]) }, commerceOrderItem: { findFirst: vi.fn().mockResolvedValue(item) } };
      await expect(resolveBuyerOrderItemDelivery(db as never, cookieSource, { grantId: "grant-1", itemId: "item-1", now })).resolves.toBeNull();
    }
  });

  it("does not query order details when the requested grant is unavailable", async () => {
    const findFirst = vi.fn();
    const db = {
      buyerSupportOrderGrant: { findMany: vi.fn().mockResolvedValue([]) },
      commerceOrder: { findFirst },
    };

    await expect(resolveBuyerOrderDetail(db as never, { getAll: () => [] }, "foreign-grant"))
      .resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});

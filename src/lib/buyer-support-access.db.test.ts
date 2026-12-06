import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";
import { hashBuyerSupportToken, issueBuyerSupportGrant, type BuyerSupportCookie } from "@/lib/buyer-support-access";

type GrantDb = Parameters<typeof issueBuyerSupportGrant>[0];

const vendors: string[] = [];
afterEach(async () => {
  await getDb().vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});

async function fixture(orderCount: number) {
  const db = getDb();
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: {
    name: "Buyer support race fixture", slug: `bs-race-${suffix}`, email: `${suffix}@example.test`, passwordHash: "synthetic",
  } });
  vendors.push(vendor.id);
  const orderIds: string[] = [];
  for (let index = 0; index < orderCount; index += 1) {
    const order = await db.commerceOrder.create({ data: {
      vendorId: vendor.id, orderNumber: `BS-RACE-${suffix}-${index}`, checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"), subtotalAmountCents: 1000, totalAmountCents: 1000,
      buyerEncryptedEnvelope: "synthetic-not-real-pii", buyerMaskedName: "合成買家", buyerMaskedEmail: "s***@example.test",
    } });
    orderIds.push(order.id);
  }
  return { vendorId: vendor.id, orderIds };
}

/**
 * The real client, except that the request's first grant lookup (the one made
 * before its transaction) waits on `gate` after reading. Lookups inside the
 * transaction go through the transaction client and are never held.
 */
function heldAfterFirstRead(gate: Promise<void>, onRead: () => void): GrantDb {
  const db = getDb();
  const delegate = db.buyerSupportOrderGrant;
  const held = new Proxy(delegate, {
    get(target, property) {
      if (property === "findUnique") {
        return async (args: Parameters<typeof delegate.findUnique>[0]) => {
          const row = await target.findUnique(args);
          onRead();
          await gate;
          return row;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { $transaction: db.$transaction.bind(db), buyerSupportOrderGrant: held } as GrantDb;
}

/** The real client, counting every grant transaction attempt (retries included). */
function countingAttempts(counter: { attempts: number }): GrantDb {
  const db = getDb();
  const $transaction = ((...args: Parameters<typeof db.$transaction>) => {
    counter.attempts += 1;
    return db.$transaction(...args);
  }) as typeof db.$transaction;
  return { $transaction, buyerSupportOrderGrant: db.buyerSupportOrderGrant } as GrantDb;
}

/**
 * The real client, except that the grant lookup inside each transaction waits
 * on `gate` after reading, so two requests both read the same rotationCount
 * before either writes. Every transaction attempt is counted.
 */
function heldInsideTransaction(gate: Promise<void>, onRead: () => void, counter: { attempts: number }): GrantDb {
  const db = getDb();
  const holdLookup = (tx: Prisma.TransactionClient) => new Proxy(tx, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "buyerSupportOrderGrant") return value;
      const delegate = value as Prisma.TransactionClient["buyerSupportOrderGrant"];
      return new Proxy(delegate, {
        get(inner, method) {
          if (method === "findUnique") {
            return async (args: Parameters<typeof delegate.findUnique>[0]) => {
              const row = await inner.findUnique(args);
              onRead();
              await gate;
              return row;
            };
          }
          const member = Reflect.get(inner, method, inner);
          return typeof member === "function" ? member.bind(inner) : member;
        },
      });
    },
  });
  const $transaction = (async (operation: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) => {
    counter.attempts += 1;
    return db.$transaction((tx) => operation(holdLookup(tx)), options as never);
  }) as unknown as GrantDb["$transaction"];
  return { $transaction, buyerSupportOrderGrant: db.buyerSupportOrderGrant } as GrantDb;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const request = () => new Request("http://127.0.0.1:31046/checkout");

async function grantFor(vendorId: string, orderId: string) {
  return getDb().buyerSupportOrderGrant.findUniqueOrThrow({
    where: { vendorId_orderId: { vendorId, orderId } },
    select: { cookieKey: true, tokenHash: true, rotationCount: true },
  });
}

describe("issueBuyerSupportGrant on PostgreSQL", () => {
  it("gives every concurrently issued order of one vendor its own single grant", async () => {
    const { vendorId, orderIds } = await fixture(8);

    const results = await Promise.allSettled(orderIds.map((orderId) => issueBuyerSupportGrant(getDb(), {
      request: request(), vendorId, orderId,
    })));

    expect(results.map((result) => result.status)).toEqual(orderIds.map(() => "fulfilled"));
    const grants = await getDb().buyerSupportOrderGrant.findMany({ where: { vendorId }, select: { orderId: true } });
    expect(grants.map((grant) => grant.orderId).sort()).toEqual([...orderIds].sort());
    for (const [index, orderId] of orderIds.entries()) {
      const cookie = (results[index] as PromiseFulfilledResult<BuyerSupportCookie>).value;
      const grant = await grantFor(vendorId, orderId);
      expect(grant.rotationCount).toBe(0);
      expect(grant.tokenHash).toBe(hashBuyerSupportToken(cookie.value));
      expect(cookie.name).toBe(`celebrate_support_${grant.cookieKey}`);
    }
  });

  it("issues concurrent grants for different orders of one vendor without aborting each other", async () => {
    // Under Serializable, each lookup of a not-yet-existing grant locked the
    // whole unique-index leaf page that the other orders insert into, so most
    // of these attempts failed with P2034 and some exhausted the retries.
    for (let round = 0; round < 3; round += 1) {
      const { vendorId, orderIds } = await fixture(12);
      const counter = { attempts: 0 };

      const results = await Promise.allSettled(orderIds.map((orderId) => issueBuyerSupportGrant(countingAttempts(counter), {
        request: request(), vendorId, orderId,
      })));

      expect(results.map((result) => result.status)).toEqual(orderIds.map(() => "fulfilled"));
      expect(counter.attempts).toBe(orderIds.length);
    }
  });

  it("does not revoke a grant another request for the same order created after this one found none", async () => {
    const { vendorId, orderIds: [orderId] } = await fixture(1);
    const gate = deferred();
    const read = deferred();

    const late = issueBuyerSupportGrant(heldAfterFirstRead(gate.promise, read.resolve), { request: request(), vendorId, orderId });
    await read.promise;
    const first = await issueBuyerSupportGrant(getDb(), { request: request(), vendorId, orderId });
    gate.resolve();

    await expect(late).rejects.toThrow("buyer_support_conflict");
    const grant = await grantFor(vendorId, orderId);
    expect(grant.rotationCount).toBe(0);
    expect(grant.tokenHash).toBe(hashBuyerSupportToken(first.value));
  });

  it("leaves the same order with one grant whose token belongs to a successful response under concurrency", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { vendorId, orderIds: [orderId] } = await fixture(1);
      const gate = deferred();
      let reads = 0;
      const bothRead = () => { reads += 1; if (reads === 2) gate.resolve(); };

      const results = await Promise.allSettled([0, 1].map(() => issueBuyerSupportGrant(
        heldAfterFirstRead(gate.promise, bothRead), { request: request(), vendorId, orderId },
      )));

      const succeeded = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      expect(succeeded.length).toBeGreaterThanOrEqual(1);
      const grants = await getDb().buyerSupportOrderGrant.findMany({ where: { vendorId, orderId }, select: { id: true } });
      expect(grants).toHaveLength(1);
      const grant = await grantFor(vendorId, orderId);
      // Both requests found no grant, so neither may rotate the other's.
      expect(grant.rotationCount).toBe(0);
      expect(succeeded).toHaveLength(1);
      expect(grant.tokenHash).toBe(hashBuyerSupportToken(succeeded[0].value));
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toEqual(new Error("buyer_support_conflict"));
      }
    }
  });

  it("rotates at most once when two requests for the same order race without holding them", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { vendorId, orderIds: [orderId] } = await fixture(1);

      const results = await Promise.allSettled([0, 1].map(() => issueBuyerSupportGrant(getDb(), {
        request: request(), vendorId, orderId,
      })));

      const succeeded = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      expect(succeeded.length).toBeGreaterThanOrEqual(1);
      const grant = await grantFor(vendorId, orderId);
      expect(grant.rotationCount).toBeLessThanOrEqual(1);
      expect(succeeded.map((cookie) => hashBuyerSupportToken(cookie.value))).toContain(grant.tokenHash);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toEqual(new Error("buyer_support_conflict"));
      }
    }
  });

  it("lets only one of two requests that both read the same rotationCount rotate, and the other fails without retrying", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { vendorId, orderIds: [orderId] } = await fixture(1);
      const original = await issueBuyerSupportGrant(getDb(), { request: request(), vendorId, orderId });
      const gate = deferred();
      let reads = 0;
      const bothRead = () => { reads += 1; if (reads === 2) gate.resolve(); };
      const counters = [{ attempts: 0 }, { attempts: 0 }];

      // Neither request carries the cookie, so both decide to rotate grant
      // rotationCount 0 and reach the compare-and-set together.
      const results = await Promise.allSettled(counters.map((counter) => issueBuyerSupportGrant(
        heldInsideTransaction(gate.promise, bothRead, counter), { request: request(), vendorId, orderId },
      )));

      const succeeded = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      const rejected = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      expect(succeeded).toHaveLength(1);
      expect(rejected).toEqual([new Error("buyer_support_conflict")]);
      expect(counters.map((counter) => counter.attempts)).toEqual([1, 1]);
      const grant = await grantFor(vendorId, orderId);
      expect(grant.rotationCount).toBe(1);
      expect(grant.tokenHash).toBe(hashBuyerSupportToken(succeeded[0].value));
      expect(grant.tokenHash).not.toBe(hashBuyerSupportToken(original.value));
      expect(succeeded[0].name).toBe(original.name);
    }
  });

  it("settles a same-order race on the first attempt of each request instead of through serialization retries", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { vendorId, orderIds: [orderId] } = await fixture(1);
      const counters = [{ attempts: 0 }, { attempts: 0 }];

      const results = await Promise.allSettled(counters.map((counter) => issueBuyerSupportGrant(countingAttempts(counter), {
        request: request(), vendorId, orderId,
      })));

      expect(results.some((result) => result.status === "fulfilled")).toBe(true);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toEqual(new Error("buyer_support_conflict"));
      }
      expect(counters.map((counter) => counter.attempts)).toEqual([1, 1]);
    }
  });
});

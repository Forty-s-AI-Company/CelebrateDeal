import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it } from "vitest";

// A13-07 on the disposable PostgreSQL database: every heartbeat of a vendor
// locks the same vendor-month counter row, so without member or page quotas
// that lock is taken by the last statement before COMMIT. The shared client
// is replaced by one that records each SQL statement (text only, no values).
const statements: string[] = [];
let recording = false;
const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
client.$on("query", (event) => {
  if (recording) statements.push(event.query.replace(/\s+/g, " ").trim());
});
(globalThis as unknown as { prisma?: PrismaClient }).prisma = client;

const { getDb } = await import("@/lib/db");
const { recordStreamUsageLedgerEntry } = await import("@/lib/stream-usage");

const db = getDb();
const vendorIds: string[] = [];
const capturedAt = new Date("2026-07-15T12:00:00.000Z");
const monthKey = "2026-07";

afterEach(async () => {
  recording = false;
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
});

afterAll(async () => {
  await client.$disconnect();
  delete (globalThis as unknown as { prisma?: PrismaClient }).prisma;
});

async function vendorWithLive(streamMinutesLimit: number) {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const vendor = await db.vendor.create({
    data: { name: `A13-07 lock order ${suffix}`, slug: `a1307-lock-${suffix}`, email: `a1307-lock-${suffix}@example.test` },
  });
  vendorIds.push(vendor.id);
  const live = await db.live.create({
    data: { vendorId: vendor.id, title: "A13-07 heartbeat fixture", slug: `a1307-live-${suffix}`, scheduledAt: capturedAt, status: "live" },
  });
  await db.vendorUsageLimit.create({
    data: { vendorId: vendor.id, streamMinutesLimit, resetAt: new Date("2026-07-01T00:00:00.000Z") },
  });
  return { vendorId: vendor.id, liveId: live.id };
}

async function recorded<T>(work: () => Promise<T>) {
  statements.length = 0;
  recording = true;
  try {
    return await work();
  } finally {
    recording = false;
  }
}

const isCounterUpdate = (sql: string) => sql.startsWith("UPDATE \"StreamUsageMonthlyCounter\"");
const isCounterStatement = (sql: string) => sql.includes("\"StreamUsageMonthlyCounter\"");

describe("stream usage counter lock order on PostgreSQL (A13-07)", () => {
  it("writes the ledger row first and reserves the counter as the last statement before COMMIT", async () => {
    const scope = await vendorWithLive(600);
    // The month's counter row already exists after the first heartbeat.
    await recordStreamUsageLedgerEntry({ ...scope, eventId: randomUUID(), watchSeconds: 60, capturedAt });

    const result = await recorded(() => recordStreamUsageLedgerEntry({ ...scope, eventId: randomUUID(), watchSeconds: 30, capturedAt }));

    expect(result.duplicate).toBe(false);
    const update = statements.findIndex(isCounterUpdate);
    const ledgerInsert = statements.findIndex((sql) => sql.startsWith("INSERT INTO") && sql.includes("\"StreamUsageLedgerEntry\""));
    expect(update).toBeGreaterThan(-1);
    expect(ledgerInsert).toBeGreaterThan(-1);
    expect(ledgerInsert).toBeLessThan(update);
    expect(statements.slice(update + 1)).toEqual(["COMMIT"]);
    // The reads run before BEGIN, so the transaction itself is only the writes.
    const begin = statements.indexOf("BEGIN");
    expect(statements.slice(0, begin).every((sql) => sql.startsWith("SELECT"))).toBe(true);

    const counter = await db.streamUsageMonthlyCounter.findUnique({ where: { vendorId_monthKey: { vendorId: scope.vendorId, monthKey } } });
    expect(counter?.watchSeconds).toBe(90);
  });

  it("answers a replayed event from the read, without a write transaction or the counter", async () => {
    const scope = await vendorWithLive(600);
    const eventId = randomUUID();
    await recordStreamUsageLedgerEntry({ ...scope, eventId, watchSeconds: 60, capturedAt });

    const replay = await recorded(() => recordStreamUsageLedgerEntry({ ...scope, eventId, watchSeconds: 60, capturedAt }));

    expect(replay.duplicate).toBe(true);
    expect(statements).not.toContain("BEGIN");
    expect(statements.some(isCounterStatement)).toBe(false);
    const counter = await db.streamUsageMonthlyCounter.findUnique({ where: { vendorId_monthKey: { vendorId: scope.vendorId, monthKey } } });
    expect(counter?.watchSeconds).toBe(60);
  });

  it("seeds a month's first counter from the earlier ledger rows and adds its own row once", async () => {
    const scope = await vendorWithLive(0);
    await db.streamUsageLedgerEntry.create({
      data: { ...scope, eventId: randomUUID(), monthKey, watchSeconds: 300, source: "DIRECT_PLAYBACK", capturedAt },
    });

    await recordStreamUsageLedgerEntry({ ...scope, eventId: randomUUID(), watchSeconds: 45, capturedAt });

    const counter = await db.streamUsageMonthlyCounter.findUnique({ where: { vendorId_monthKey: { vendorId: scope.vendorId, monthKey } } });
    expect(counter?.watchSeconds).toBe(345);
    const ledger = await db.streamUsageLedgerEntry.aggregate({ where: { vendorId: scope.vendorId, monthKey }, _sum: { watchSeconds: true } });
    expect(ledger._sum.watchSeconds).toBe(345);
  });

  it("rolls the ledger row back when the reservation finds the quota exhausted", async () => {
    const scope = await vendorWithLive(1);
    await recordStreamUsageLedgerEntry({ ...scope, eventId: randomUUID(), watchSeconds: 45, capturedAt });
    const refusedEventId = randomUUID();

    await expect(recordStreamUsageLedgerEntry({ ...scope, eventId: refusedEventId, watchSeconds: 30, capturedAt }))
      .rejects.toMatchObject({ name: "StreamQuotaExceededError" });

    expect(await db.streamUsageLedgerEntry.findUnique({ where: { eventId: refusedEventId } })).toBeNull();
    expect(await db.streamUsageAllocationEntry.count({ where: { vendorId: scope.vendorId } })).toBe(1);
    const counter = await db.streamUsageMonthlyCounter.findUnique({ where: { vendorId_monthKey: { vendorId: scope.vendorId, monthKey } } });
    expect(counter?.watchSeconds).toBe(45);
  });

  it("admits a first heartbeat of the month that fits the quota only when its own row is counted once", async () => {
    const scope = await vendorWithLive(1);
    await db.streamUsageLedgerEntry.create({
      data: { ...scope, eventId: randomUUID(), monthKey, watchSeconds: 10, source: "DIRECT_PLAYBACK", capturedAt },
    });

    // 10 + 45 = 55 fits 60; counting the new row twice (10 + 45 + 45) would have refused it.
    await expect(recordStreamUsageLedgerEntry({ ...scope, eventId: randomUUID(), watchSeconds: 45, capturedAt }))
      .resolves.toMatchObject({ duplicate: false });
    const counter = await db.streamUsageMonthlyCounter.findUnique({ where: { vendorId_monthKey: { vendorId: scope.vendorId, monthKey } } });
    expect(counter?.watchSeconds).toBe(55);
  });
});

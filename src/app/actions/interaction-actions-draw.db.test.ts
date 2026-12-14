import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "", userId: "" }));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireVendorManagerContext: async () => ({
    auth: { user: { id: runtime.userId }, member: { id: "synthetic-member", role: "owner" } },
    vendor: { id: runtime.vendorId },
  }),
}));

import * as dbModule from "@/lib/db";
import { getDb } from "@/lib/db";
import { drawLiveInteractionWinnerAction } from "./interaction-actions";

/**
 * A10-03 review NIT-4: rounds of the same live drawn at the same moment.
 * Each draw reads the live's earlier winners inside a Serializable
 * transaction. A15-02: draws of one Live take turns on an advisory lock, so a
 * draw that waited still holds the snapshot it took before waiting; PostgreSQL
 * aborts it (P2034) once it writes, and the action re-runs it after the other
 * draw has committed, so the retry sees that winner and excludes it.
 *
 * The holder of the lock pauses before reading the earlier winners until
 * pg_locks shows the other draws waiting for it, so every run takes the
 * contended path (before A15-02 the retry could start before the other draw
 * committed and lose again; CI 2026-12-14).
 *
 * The exact transaction counts assume no other Serializable work writes the
 * live_interaction_* tables of this database meanwhile: SSI predicate locks
 * can cover a whole page or relation, so a concurrent test file (even for
 * another vendor) can cost extra aborts. Both Vitest configs run DB test
 * files one at a time (`fileParallelism: false`); keep it that way for this
 * file.
 *
 * Synthetic vendor, live and entries; the merchant session and CSRF check are
 * stubbed.
 */
const vendors: string[] = [];

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-lucky-draw-retry-secret-over-32-bytes");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const ids = vendors.splice(0);
  await getDb().auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  await getDb().vendor.deleteMany({ where: { id: { in: ids } } });
});

async function liveWithRounds(count: number) {
  const db = getDb();
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Lucky draw retry fixture", slug: suffix, email: `${suffix}@example.test` } });
  vendors.push(vendor.id);
  const form = await db.registrationForm.create({ data: { vendorId: vendor.id, name: "Fixture", slug: suffix, headline: "Fixture", fields: [] } });
  const live = await db.live.create({ data: { vendorId: vendor.id, formId: form.id, title: "Fixture", slug: suffix, scheduledAt: new Date(), status: "live" } });
  const round = (title: string) => db.liveInteractionRun.create({
    data: {
      vendorId: vendor.id,
      liveId: live.id,
      source: "manual",
      eventType: "lucky_draw",
      title,
      status: "closed",
      startsAt: new Date(Date.now() - 60_000),
      endsAt: new Date(),
      configuration: { kind: "lucky_draw", durationSec: 60, eligibility: "all_viewers", slogan: "entry", excludePreviousWinners: true },
    },
  });
  const rounds = [];
  for (let index = 0; index < count; index += 1) rounds.push(await round(`Round ${index + 1}`));
  // The same viewers, one per round, entered every round.
  const viewers = rounds.map((_, index) => `viewer-${index + 1}-${suffix}`);
  for (const run of rounds) {
    await db.liveInteractionResponse.createMany({
      data: viewers.map((participantHash) => ({ vendorId: vendor.id, liveId: live.id, runId: run.id, participantHash, eventType: "lucky_draw", value: "entry" })),
    });
  }
  return { vendor, live, rounds };
}

/** Sessions waiting for the draw lock of this vendor's Live (key as in interaction-actions.ts). */
async function drawLockWaiters(db: ReturnType<typeof getDb>, vendorId: string, liveId: string) {
  const key = `live-lucky-draw:${vendorId}:${liveId}`;
  // A bigint advisory key is stored as classid (high 32 bits), objid (low 32 bits), objsubid 1.
  const rows = await db.$queryRaw<Array<{ waiting: number }>>`
    SELECT count(*)::int AS "waiting" FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid::bigint = ((hashtextextended(${key}, 0) >> 32) & 4294967295)
      AND objid::bigint = (hashtextextended(${key}, 0) & 4294967295)`;
  return rows[0]?.waiting ?? 0;
}

/**
 * A client whose first read of the earlier winners (made by the draw holding
 * the lock) waits until `waiters` other draws are queued on the lock. Those
 * draws took their snapshot before the holder commits, so PostgreSQL must
 * abort each of them once. Counts the transactions it opens.
 */
function lockContentionClient(scope: { vendorId: string; liveId: string }, waiters: number) {
  const db = getDb();
  let holderPaused = false;
  let waitersSeen = 0;
  const counters = { transactions: 0 };
  const extended = db.$extends({
    query: {
      liveInteractionRun: {
        async findMany({ args, query }) {
          if (!holderPaused) {
            holderPaused = true;
            // Bounded below Prisma's 5 s interactive-transaction timeout; fails loudly instead of hanging.
            const deadline = Date.now() + 4_000;
            while ((waitersSeen = await drawLockWaiters(db, scope.vendorId, scope.liveId)) < waiters) {
              if (Date.now() > deadline) throw new Error(`only ${waitersSeen} of ${waiters} draws queued on the draw lock`);
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          return query(args);
        },
      },
    },
  });
  const client = new Proxy(extended, {
    get(target, property, receiver) {
      if (property === "$transaction") {
        return (...args: unknown[]) => {
          counters.transactions += 1;
          return (target.$transaction as (...inner: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { client, counters, waitersSeen: () => waitersSeen };
}

function drawForm(runId: string) {
  const form = new FormData();
  form.set("runId", runId);
  return form;
}

/**
 * Draws every round at once while the first draw to take the lock waits for
 * the others to queue on it, then checks the committed result: every round
 * succeeded, each winner is one of its own round's entries, nobody won twice,
 * and only the committed attempts left a claim code and an audit entry.
 */
async function drawAllRoundsAtOnce(count: number) {
  const { vendor, live, rounds } = await liveWithRounds(count);
  runtime.vendorId = vendor.id;
  runtime.userId = `synthetic-user-${randomUUID()}`;
  const { client, counters, waitersSeen } = lockContentionClient({ vendorId: vendor.id, liveId: live.id }, count - 1);
  vi.spyOn(dbModule, "getDb").mockReturnValue(client as unknown as ReturnType<typeof getDb>);

  const results = await Promise.all(rounds.map((run) => drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm(run.id))));

  expect(waitersSeen()).toBe(count - 1);
  expect(results).toEqual(rounds.map((run) => expect.objectContaining({ status: "success", runId: run.id })));

  vi.restoreAllMocks();
  const drawn = await getDb().liveInteractionRun.findMany({ where: { vendorId: vendor.id, liveId: live.id }, select: { id: true, winnerResponseId: true } });
  expect(drawn).toHaveLength(count);
  expect(drawn.every((run) => run.winnerResponseId !== null)).toBe(true);
  const winners = await getDb().liveInteractionResponse.findMany({
    where: { vendorId: vendor.id, id: { in: drawn.map((run) => run.winnerResponseId!) } },
    select: { runId: true, participantHash: true, claimTokenHash: true },
  });
  expect(winners).toHaveLength(count);
  // Each round's winner is one of its own entries, and nobody won twice.
  expect(new Set(winners.map((winner) => winner.runId))).toEqual(new Set(rounds.map((run) => run.id)));
  expect(new Set(winners.map((winner) => winner.participantHash)).size).toBe(count);
  expect(winners.every((winner) => winner.claimTokenHash !== null)).toBe(true);
  // Only the committed attempts left a claim code and an audit entry.
  expect(await getDb().liveInteractionResponse.count({ where: { vendorId: vendor.id, claimTokenHash: { not: null } } })).toBe(count);
  expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "live_interaction_winner_drawn" } })).toBe(count);
  return counters.transactions;
}

describe("drawing rounds of one live at the same moment (A10-03 review NIT-4, A15-02, PostgreSQL)", () => {
  it("retries the round PostgreSQL aborted, so both rounds succeed with different winners", async () => {
    const transactions = await drawAllRoundsAtOnce(2);
    // The holder commits at once; the waiter's first attempt read stale winners
    // and was aborted, and its one retry started after the holder committed.
    expect(transactions).toBe(3);
  });

  it("lets three rounds drawn at once all succeed within the three attempts", async () => {
    const transactions = await drawAllRoundsAtOnce(3);
    // Both waiters were aborted at least once; nobody needed a fourth attempt.
    expect(transactions).toBeGreaterThanOrEqual(5);
    expect(transactions).toBeLessThanOrEqual(6);
  });
});

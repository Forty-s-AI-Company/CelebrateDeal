import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "", userId: "" }));
const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureOperationalError: monitoring.captureOperationalError,
}));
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
 * What these tests protect (A15-02 review NIT-2). They do not replay the CI
 * flake of 2026-12-14 on the code before A15-02: their pause waits for draws
 * queued on the draw lock, and that code took no lock, so the pause would
 * time out ("only 0 of N draws queued") before any draw ran. The race they
 * guard is the one the lock closes: before A15-02 an aborted draw retried
 * after a 0-20 ms backoff, possibly while the draw it lost to had not yet
 * committed, so the retry read the same stale winners and could be aborted
 * again until its three attempts ran out. Here every waiter queues behind an
 * uncommitted holder, which is that window held open; a draw that retried
 * without waiting for the commit, or a lock taken after the earlier winners
 * are read, breaks the exact counts and the "nobody won twice" checks.
 * Measured on PostgreSQL 16 (A16-05, 30 trials of three rounds at once with
 * no pause): without the lock 13 of 90 rounds answered busy; with it, none.
 *
 * Four or more rounds at once (A16-05): an attempt that waited while another
 * draw of this Live committed is aborted (its snapshot predates it), so three
 * attempts guarantee three rounds, not more. While every draw of this Live
 * releases the lock within the draw's 3 s lock_timeout, a draw that fails had
 * all three attempts aborted by three different commits; so either every
 * round succeeds or at least three do. A holder slower than the lock timeout
 * (waiters give up, 55P03), a transaction timeout (P2028) or an SSI false
 * positive from other Serializable work can leave fewer rounds drawn (A16-05
 * review MINOR-2). Either way every round not drawn answers the busy message
 * with nothing written. The worst case of the fast-holder bound is forced
 * below: every lock holder waits until all other unfinished draws are
 * queued, so each commit makes every other waiter stale.
 *
 * Synthetic vendor, live and entries; the merchant session and CSRF check are
 * stubbed.
 */
const vendors: string[] = [];
const BUSY_MESSAGE = "目前有其他操作正在處理這場直播的抽獎，請稍等幾秒再按一次「隨機抽出得獎者」。";
const ALL_WON_MESSAGE = "所有參與者皆已在先前場次中過獎，無其他符合資格之參與者。";
/**
 * Bound of every pause below: shorter than the pausing holder's own
 * transaction timeout (5 s), so a pause that never sees its waiters throws a
 * clear error instead of ending in P2028. It does not keep the waiters inside
 * their 3 s lock_timeout: that is counted per lock wait from when each waiter
 * queued, possibly across several pauses (A16-05 review NIT-1). The whole
 * forced sequence stays far below it (longest single lock wait measured
 * about 0.26 s locally; the review passed it with Postgres limited to 0.05
 * CPU).
 */
const PAUSE_DEADLINE_MS = 2_500;

/**
 * Connection pool of the concurrent draws (A16-05, CI run 49395812322).
 * Prisma's default pool is 2 x physical CPUs + 1: 5 connections on a CI
 * runner. Six draws at once, plus the pausing holder's pg_locks polling, need
 * more; a draw that gets no connection within maxWait (2 s) fails with P2028
 * and answers busy before ever queuing on the draw lock, which breaks the
 * forced counts and starves the "queued" wait. In production that is the
 * intended busy answer (db_busy); here these tests are about the draw lock,
 * so their draws run on a client of their own whose pool fits every draw at
 * once, whatever the machine. Same database and schema as getDb().
 */
const CONTENTION_CONNECTION_LIMIT = 16;
let contentionDb: PrismaClient | null = null;

function contentionBaseClient() {
  if (!contentionDb) {
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.searchParams.set("connection_limit", String(CONTENTION_CONNECTION_LIMIT));
    contentionDb = new PrismaClient({ datasourceUrl: url.toString() });
  }
  return contentionDb;
}

afterAll(async () => {
  await contentionDb?.$disconnect();
});

beforeEach(() => {
  monitoring.captureOperationalError.mockClear();
  vi.stubEnv("CSRF_SECRET", "synthetic-lucky-draw-retry-secret-over-32-bytes");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const ids = vendors.splice(0);
  await getDb().auditLog.deleteMany({ where: { vendorId: { in: ids } } });
  await getDb().vendor.deleteMany({ where: { id: { in: ids } } });
});

async function liveWithRounds(count: number, viewerCount = count) {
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
  // The same viewers (one per round unless given) entered every round.
  const viewers = Array.from({ length: viewerCount }, (_, index) => `viewer-${index + 1}-${suffix}`);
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

async function pauseUntilQueued(
  db: ReturnType<typeof getDb>,
  scope: { vendorId: string; liveId: string },
  expected: () => number,
) {
  const deadline = Date.now() + PAUSE_DEADLINE_MS;
  let queued = 0;
  while ((queued = await drawLockWaiters(db, scope.vendorId, scope.liveId)) < expected()) {
    if (Date.now() > deadline) throw new Error(`only ${queued} of ${expected()} draws queued on the draw lock`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return queued;
}

/**
 * A client that pauses the draw holding the lock at its read of the earlier
 * winners (made only under the lock) until other draws are queued on the
 * lock; those draws took their snapshot before the holder commits, so
 * PostgreSQL must abort each of them once. Counts the transactions it opens.
 *
 * - `first`: only the first holder pauses, until `waiters` draws are queued.
 * - `every`: every holder pauses until all other unfinished draws
 *   (`othersUnfinished`) are queued: the worst case, where each commit makes
 *   every other draw stale.
 */
function lockContentionClient(
  scope: { vendorId: string; liveId: string },
  mode: { kind: "first"; waiters: number } | { kind: "every"; othersUnfinished: () => number },
) {
  const db = contentionBaseClient() as unknown as ReturnType<typeof getDb>;
  let holderPaused = false;
  let waitersSeen = 0;
  const counters = { transactions: 0 };
  const extended = db.$extends({
    query: {
      liveInteractionRun: {
        async findMany({ args, query }) {
          if (mode.kind === "every") {
            await pauseUntilQueued(db, scope, mode.othersUnfinished);
          } else if (!holderPaused) {
            holderPaused = true;
            waitersSeen = await pauseUntilQueued(db, scope, () => mode.waiters);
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

function draw(runId: string) {
  return drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm(runId));
}

async function fixtureFor(count: number, viewerCount = count) {
  const fixture = await liveWithRounds(count, viewerCount);
  runtime.vendorId = fixture.vendor.id;
  runtime.userId = `synthetic-user-${randomUUID()}`;
  return fixture;
}

/**
 * The committed state after concurrent draws: every round reported as drawn
 * has exactly one winner from its own entries, with a claim code; every other
 * round is untouched (no winner, no claim code on any of its entries); nobody
 * won twice; claim codes and audit entries match the drawn rounds exactly, so
 * an aborted or busy attempt left nothing behind.
 */
async function expectCommittedDraws(
  scope: { vendorId: string; liveId: string },
  rounds: Array<{ id: string }>,
  drawnRunIds: Set<string>,
) {
  const db = getDb();
  const runs = await db.liveInteractionRun.findMany({ where: { vendorId: scope.vendorId, liveId: scope.liveId }, select: { id: true, winnerResponseId: true } });
  expect(runs).toHaveLength(rounds.length);
  for (const run of runs) {
    expect(run.winnerResponseId !== null, `round ${run.id} drawn`).toBe(drawnRunIds.has(run.id));
  }
  const winnerIds = runs.flatMap((run) => run.winnerResponseId ? [run.winnerResponseId] : []);
  const winners = await db.liveInteractionResponse.findMany({
    where: { vendorId: scope.vendorId, id: { in: winnerIds } },
    select: { id: true, runId: true, participantHash: true, claimTokenHash: true },
  });
  expect(winners).toHaveLength(drawnRunIds.size);
  for (const run of runs) {
    if (!run.winnerResponseId) continue;
    // The winner is one of this round's own entries.
    expect(winners.find((winner) => winner.id === run.winnerResponseId)?.runId).toBe(run.id);
  }
  expect(new Set(winners.map((winner) => winner.participantHash)).size).toBe(drawnRunIds.size);
  expect(winners.every((winner) => winner.claimTokenHash !== null)).toBe(true);
  expect(await db.liveInteractionResponse.count({ where: { vendorId: scope.vendorId, claimTokenHash: { not: null } } })).toBe(drawnRunIds.size);
  expect(await db.liveInteractionResponse.count({ where: { vendorId: scope.vendorId, winnerClaimCodeEncryptedEnvelope: { not: null } } })).toBe(drawnRunIds.size);
  expect(await db.auditLog.count({ where: { vendorId: scope.vendorId, action: "live_interaction_winner_drawn" } })).toBe(drawnRunIds.size);
}

/**
 * Draws every round at once while the first draw to take the lock waits for
 * the others to queue on it, then checks the committed result: every round
 * succeeded, each winner is one of its own round's entries, nobody won twice,
 * and only the committed attempts left a claim code and an audit entry.
 */
async function drawAllRoundsAtOnce(count: number) {
  const { vendor, live, rounds } = await fixtureFor(count);
  const { client, counters, waitersSeen } = lockContentionClient({ vendorId: vendor.id, liveId: live.id }, { kind: "first", waiters: count - 1 });
  vi.spyOn(dbModule, "getDb").mockReturnValue(client as unknown as ReturnType<typeof getDb>);

  const results = await Promise.all(rounds.map((run) => draw(run.id)));

  expect(waitersSeen()).toBe(count - 1);
  expect(results).toEqual(rounds.map((run) => expect.objectContaining({ status: "success", runId: run.id })));

  vi.restoreAllMocks();
  await expectCommittedDraws({ vendorId: vendor.id, liveId: live.id }, rounds, new Set(rounds.map((run) => run.id)));
  return counters.transactions;
}

/** Splits results into the drawn rounds and the busy ones; anything else fails. */
function partitionResults(rounds: Array<{ id: string }>, results: Awaited<ReturnType<typeof draw>>[]) {
  const drawn = new Set<string>();
  const busy: string[] = [];
  results.forEach((result, index) => {
    const runId = rounds[index]!.id;
    if (result.status === "success") {
      expect(result).toEqual(expect.objectContaining({ runId }));
      drawn.add(runId);
    } else {
      expect(result).toEqual({ status: "error", message: BUSY_MESSAGE });
      busy.push(runId);
    }
  });
  return { drawn, busy };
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

describe("four or more rounds of one live drawn at once (A16-05, PostgreSQL)", () => {
  /**
   * Worst case, forced: every holder waits until all other unfinished draws
   * are queued. Each of the three generations of attempts commits one draw
   * and aborts every other one, so exactly three rounds succeed, the rest
   * answer the busy message after their third attempt, and the attempts are
   * count + (count - 1) + (count - 2).
   */
  async function drawWorstCase(count: number, viewerCount = count) {
    const { vendor, live, rounds } = await fixtureFor(count, viewerCount);
    const scope = { vendorId: vendor.id, liveId: live.id };
    let unfinished = count;
    const { client, counters } = lockContentionClient(scope, { kind: "every", othersUnfinished: () => unfinished - 1 });
    vi.spyOn(dbModule, "getDb").mockReturnValue(client as unknown as ReturnType<typeof getDb>);

    const results = await Promise.all(rounds.map((run) => draw(run.id).finally(() => { unfinished -= 1; })));

    vi.restoreAllMocks();
    const { drawn, busy } = partitionResults(rounds, results);
    expect(drawn.size).toBe(3);
    expect(busy).toHaveLength(count - 3);
    expect(counters.transactions).toBe(count + (count - 1) + (count - 2));
    // Each busy round was reported once, as a conflict (not an unexpected error).
    expect(monitoring.captureOperationalError.mock.calls.map((call) => call[1])).toEqual(
      busy.map(() => ({ source: "live_lucky_draw", operation: "draw", status: "conflict" })),
    );
    await expectCommittedDraws(scope, rounds, drawn);
    return { scope, rounds, drawn, busy };
  }

  it("draws three of four rounds and answers the busy message for the fourth, with nothing half-written", async () => {
    await drawWorstCase(4);
  });

  it("draws three of six rounds, answers busy for three, and pressing again never draws more winners than viewers", async () => {
    // Four viewers for six rounds: at most four rounds can ever have a winner.
    const { scope, rounds, drawn, busy } = await drawWorstCase(6, 4);

    // The merchant presses the busy rounds again, one at a time.
    const again = [];
    for (const runId of busy) again.push(await draw(runId));
    expect(again.filter((result) => result.status === "success")).toHaveLength(1);
    expect(again.filter((result) => result.status === "error" && result.message === ALL_WON_MESSAGE)).toHaveLength(2);
    again.forEach((result, index) => { if (result.status === "success") drawn.add(busy[index]!); });
    expect(drawn.size).toBe(4);
    await expectCommittedDraws(scope, rounds, drawn);
  });

  it("with real timing, six rounds at once: each round is drawn or busy, and at least three are drawn", async () => {
    const { vendor, live, rounds } = await fixtureFor(6);
    const scope = { vendorId: vendor.id, liveId: live.id };
    // Only the first holder pauses, so the retries race as in production.
    const { client, counters, waitersSeen } = lockContentionClient(scope, { kind: "first", waiters: 5 });
    vi.spyOn(dbModule, "getDb").mockReturnValue(client as unknown as ReturnType<typeof getDb>);

    const results = await Promise.all(rounds.map((run) => draw(run.id)));

    vi.restoreAllMocks();
    expect(waitersSeen()).toBe(5);
    const { drawn } = partitionResults(rounds, results);
    expect(drawn.size).toBeGreaterThanOrEqual(3);
    // Never more than three attempts per round.
    expect(counters.transactions).toBeLessThanOrEqual(6 * 3);
    await expectCommittedDraws(scope, rounds, drawn);
  });
});

describe("a draw queued behind a long holder (A16-05, PostgreSQL)", () => {
  it("gives up its lock wait after lock_timeout with the busy message, while the holder still holds the lock", async () => {
    const { vendor, live, rounds } = await fixtureFor(1);
    const scope = { vendorId: vendor.id, liveId: live.id };
    const db = getDb();
    const key = `live-lucky-draw:${vendor.id}:${live.id}`;
    // Another session holds the draw lock (as a slow draw would) until the
    // queued draw has answered; bounded so a hang fails instead of blocking.
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => { lockHeld = resolve; });
    let drawSettled = false;
    let waitersWhileHeld = -1;
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      lockHeld();
      const deadline = Date.now() + 15_000;
      while (!drawSettled) {
        if (Date.now() > deadline) throw new Error("the queued draw did not give up its lock wait");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      waitersWhileHeld = await drawLockWaiters(db, vendor.id, live.id);
    }, { timeout: 20_000 });
    await held;
    const answer = draw(rounds[0]!.id).finally(() => { drawSettled = true; });
    await holder;

    // The draw answered while the other session still held the lock, and no
    // longer waits for it.
    expect(waitersWhileHeld).toBe(0);
    expect(await answer).toEqual({ status: "error", message: BUSY_MESSAGE });
    // Ended by PostgreSQL's lock_timeout, not by Prisma's transaction timeout (P2028).
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
      expect.objectContaining({ meta: expect.objectContaining({ code: "55P03" }) }),
      { source: "live_lucky_draw", operation: "draw", status: "lock_timeout" },
    );
    await expectCommittedDraws(scope, rounds, new Set());

    // Once the lock is free, pressing again draws the round.
    expect(await draw(rounds[0]!.id)).toEqual(expect.objectContaining({ status: "success", runId: rounds[0]!.id }));
    await expectCommittedDraws(scope, rounds, new Set([rounds[0]!.id]));
  });

  /**
   * A16-05 review NIT-2: lock_timeout also bounds the row locks of the writes.
   * Another session holds a row the draw writes FOR UPDATE (as a claim or a
   * stale window would) until the draw has answered. With the entries locked,
   * the draw has already written the run's winner when it waits, so the
   * check also proves that write was rolled back. An ORM write surfaces the
   * timeout without a SQLSTATE (matched on its message), so this also guards
   * against a Prisma upgrade turning it into an error page.
   */
  it.each([
    ["the run (first write)", "LiveInteractionRun", "id"],
    ["the entries (second write, after the run was written)", "LiveInteractionResponse", "runId"],
  ] as const)("gives up waiting on a row lock of %s after lock_timeout with the busy message and rolls everything back", async (_label, table, column) => {
    const { vendor, live, rounds } = await fixtureFor(1);
    const scope = { vendorId: vendor.id, liveId: live.id };
    const runId = rounds[0]!.id;
    const db = getDb();
    let rowsLocked!: () => void;
    const locked = new Promise<void>((resolve) => { rowsLocked = resolve; });
    let drawSettled = false;
    const holder = db.$transaction(async (tx) => {
      // Fixed identifiers from the list above; the value is bound.
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM "${table}" WHERE "${column}" = $1 FOR UPDATE`,
        runId,
      );
      expect(rows.length).toBeGreaterThan(0);
      rowsLocked();
      const deadline = Date.now() + 15_000;
      while (!drawSettled) {
        if (Date.now() > deadline) throw new Error("the draw did not give up its row-lock wait");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }, { timeout: 20_000 });
    await locked;
    const answer = draw(runId).finally(() => { drawSettled = true; });
    await holder;

    // The draw answered while the other session still held the rows.
    expect(await answer).toEqual({ status: "error", message: BUSY_MESSAGE });
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
    expect(monitoring.captureOperationalError.mock.calls[0]?.[1]).toEqual({ source: "live_lucky_draw", operation: "draw", status: "lock_timeout" });
    // Nothing of the attempt stayed: no winner on the run, no claim code, no audit.
    await expectCommittedDraws(scope, rounds, new Set());

    expect(await draw(runId)).toEqual(expect.objectContaining({ status: "success", runId }));
    await expectCommittedDraws(scope, rounds, new Set([runId]));
  });
});


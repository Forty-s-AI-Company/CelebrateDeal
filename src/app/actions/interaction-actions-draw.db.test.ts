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
 * A10-03 review NIT-4: two rounds of the same live drawn at the same moment.
 * Both draws read the live's earlier winners inside a Serializable
 * transaction, so PostgreSQL aborts one of them (P2034). The action re-runs
 * the aborted draw, which then sees the other round's winner and excludes it.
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

async function liveWithTwoRounds() {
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
  const rounds = [await round("Round A"), await round("Round B")];
  // The same two viewers entered both rounds.
  const viewers = [`viewer-a-${suffix}`, `viewer-b-${suffix}`];
  for (const run of rounds) {
    await db.liveInteractionResponse.createMany({
      data: viewers.map((participantHash) => ({ vendorId: vendor.id, liveId: live.id, runId: run.id, participantHash, eventType: "lucky_draw", value: "entry" })),
    });
  }
  return { vendor, live, rounds };
}

/**
 * A client whose first two reads of the earlier winners wait for each other,
 * so both transactions have read before either writes: PostgreSQL must abort
 * one of them. Counts the transactions it opens.
 */
function barrierClient() {
  const db = getDb();
  let arrivals = 0;
  let release!: () => void;
  const bothArrived = new Promise<void>((resolve) => { release = resolve; });
  const counters = { transactions: 0 };
  const extended = db.$extends({
    query: {
      liveInteractionRun: {
        async findMany({ args, query }) {
          const result = await query(args);
          if (arrivals < 2) {
            arrivals += 1;
            if (arrivals === 2) release();
            // Never hang the suite if the other draw does not get here.
            await Promise.race([bothArrived, new Promise((resolve) => setTimeout(resolve, 5_000))]);
          }
          return result;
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
  return { client, counters, arrivals: () => arrivals };
}

function drawForm(runId: string) {
  const form = new FormData();
  form.set("runId", runId);
  return form;
}

describe("drawing two rounds of one live at the same moment (A10-03 review NIT-4, PostgreSQL)", () => {
  it("retries the round PostgreSQL aborted, so both rounds succeed with different winners", async () => {
    const { vendor, live, rounds } = await liveWithTwoRounds();
    runtime.vendorId = vendor.id;
    runtime.userId = `synthetic-user-${randomUUID()}`;
    const { client, counters, arrivals } = barrierClient();
    vi.spyOn(dbModule, "getDb").mockReturnValue(client as unknown as ReturnType<typeof getDb>);

    const results = await Promise.all(rounds.map((run) => drawLiveInteractionWinnerAction({ status: "idle", message: "" }, drawForm(run.id))));

    expect(arrivals()).toBe(2);
    expect(results).toEqual(rounds.map((run) => expect.objectContaining({ status: "success", runId: run.id })));
    // Two first attempts, at least one of them aborted and run again.
    expect(counters.transactions).toBeGreaterThanOrEqual(3);

    vi.restoreAllMocks();
    const drawn = await getDb().liveInteractionRun.findMany({ where: { vendorId: vendor.id, liveId: live.id }, select: { id: true, winnerResponseId: true } });
    expect(drawn.every((run) => run.winnerResponseId !== null)).toBe(true);
    const winners = await getDb().liveInteractionResponse.findMany({
      where: { vendorId: vendor.id, id: { in: drawn.map((run) => run.winnerResponseId!) } },
      select: { runId: true, participantHash: true, claimTokenHash: true },
    });
    expect(winners).toHaveLength(2);
    // Each round's winner is one of its own entries, and nobody won twice.
    expect(new Set(winners.map((winner) => winner.runId))).toEqual(new Set(rounds.map((run) => run.id)));
    expect(new Set(winners.map((winner) => winner.participantHash)).size).toBe(2);
    expect(winners.every((winner) => winner.claimTokenHash !== null)).toBe(true);
    // Only the committed attempts left a claim code and an audit entry.
    expect(await getDb().liveInteractionResponse.count({ where: { vendorId: vendor.id, claimTokenHash: { not: null } } })).toBe(2);
    expect(await getDb().auditLog.count({ where: { vendorId: vendor.id, action: "live_interaction_winner_drawn" } })).toBe(2);
  });
});

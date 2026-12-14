import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { resolveEvergreenViewerSession } from "@/lib/evergreen-viewer-session";
import { OPERATIONAL_ERROR_ALERT_INTERVAL_MS, resetOperationalErrorThrottleForTests } from "@/lib/operational-error-throttle";

const monitoring = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", async (original) => ({
  ...await original<typeof import("@/lib/monitoring")>(),
  captureOperationalError: monitoring.captureOperationalError,
}));

import {
  admitLiveViewer,
  hasActiveLiveViewerSession,
  hashLiveViewerToken,
  liveAdmissionRetryDelayMs,
  liveAdmissionSeatLockKey,
  liveAdmissionSeatQueueCountForTests,
  liveAdmissionSeatQueueWaitersForTests,
  LIVE_ADMISSION_MAX_ATTEMPTS,
  LIVE_ADMISSION_SEAT_LEASE_MS,
  LIVE_ADMISSION_SEAT_LOCK_TIMEOUT,
  LIVE_ADMISSION_SEAT_MAX_WAIT_MS,
  LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS,
  LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS,
  LIVE_ADMISSION_SEAT_TIMEOUT_MS,
  LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS,
  LIVE_VIEWER_SESSION_TTL_MS,
  liveViewerSessionCookieName,
  liveViewerTokenFromRequest,
  releaseLiveViewer,
} from "@/lib/live-quota-admission";

const tx = {
  live: { findFirst: vi.fn(), updateMany: vi.fn() },
  paymentMethodReference: { findFirst: vi.fn(), findMany: vi.fn() },
  vendor: { findUnique: async () => ({ betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] }) },
  vendorUsageLimit: { findUnique: vi.fn() },
  streamUsageLedgerEntry: { aggregate: vi.fn() },
  streamUsageMonthlyCounter: { findUnique: vi.fn() },
  liveViewerSession: { findUnique: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  $executeRaw: vi.fn(),
};
const deleteMany = vi.fn();
/** The Live as reconcileLiveRuntimeState reads it (outside admission). */
const reconcileLive = { findFirst: vi.fn() };
/** hasActiveLiveViewerSession's own lookup (it selects no `id`). */
const activeSessionLookup = vi.fn();
/**
 * A14-08: a first entry reads its entitlements through the plain client,
 * outside its seat transaction; a renewal still reads them in its
 * transaction. Both reach the same entitlement mocks (`tx.*`), and the
 * admission's Live read (the one selecting `quotaPolicy`) reaches
 * `tx.live.findFirst` either way, while reconciliation's reaches `reconcileLive`.
 */
const db = {
  live: {
    findFirst: vi.fn((args: { select?: Record<string, unknown> }) => (
      args.select && "quotaPolicy" in args.select ? tx.live.findFirst(args) : reconcileLive.findFirst(args)
    )),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
  liveViewerSession: {
    // A15-04 (NIT-A): a first entry reads its own row (selecting `id`)
    // through the plain client; it reaches the same `tx` mock as the re-read
    // under the seat lock. hasActiveLiveViewerSession reaches its own lookup.
    findUnique: vi.fn((args: { select?: Record<string, unknown> }) => (
      args.select && "id" in args.select ? tx.liveViewerSession.findUnique(args) : activeSessionLookup(args)
    )),
    deleteMany,
  },
  paymentMethodReference: tx.paymentMethodReference,
  vendor: tx.vendor,
  vendorUsageLimit: tx.vendorUsageLimit,
  streamUsageLedgerEntry: tx.streamUsageLedgerEntry,
  streamUsageMonthlyCounter: tx.streamUsageMonthlyCounter,
  // Set per test by the fixed-session cases below.
  get formSubmission() { return (tx as { formSubmission?: unknown }).formSubmission; },
  get liveSession() { return (tx as { liveSession?: unknown }).liveSession; },
} as unknown as PrismaClient;

const now = new Date("2026-08-07T06:00:00.000Z");

/** The raw-query error PostgreSQL's lock_timeout (55P03) surfaces as. */
const lockTimeout = () => new Prisma.PrismaClientKnownRequestError("canceling statement due to lock timeout", { code: "P2010", clientVersion: "test", meta: { code: "55P03" } });

describe("live admission retry backoff", () => {
  it("bounds Serializable retry delays", () => {
    expect(liveAdmissionRetryDelayMs(1, 0)).toBe(20);
    expect(liveAdmissionRetryDelayMs(2, 20)).toBe(60);
    expect(liveAdmissionRetryDelayMs(-100, -100)).toBe(20);
    expect(liveAdmissionRetryDelayMs(100, 100)).toBe(60);
    expect(liveAdmissionRetryDelayMs(Number.NaN, Number.POSITIVE_INFINITY)).toBe(20);
  });
});

const runtimeReadyContent = {
  streamMode: "live",
  scheduledAt: new Date("2026-08-07T05:59:00.000Z"),
  status: "live",
  startedAt: new Date("2026-08-07T05:59:00.000Z"),
  endedAt: null,
  replayAvailableUntil: null,
  replayEnabled: true,
  video: { vendorId: "vendor-1", durationSec: null, sourceType: "url", status: "ready", cloudflareReadyToStream: false, cloudflareLiveInputUid: null, liveInputStatus: null },
  form: { vendorId: "vendor-1", isActive: true, fields: [
    { key: "name", label: "姓名", type: "text", required: true },
    { key: "email", label: "Email", type: "email", required: true },
  ] },
  messageTemplate: { vendorId: "vendor-1", channel: "email", trigger: "registration_confirmed", isActive: true, subject: "報名成功", body: "{{name}} {{unsubscribe_url}}" },
  interactionScript: null,
  products: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  resetOperationalErrorThrottleForTests();
  reconcileLive.findFirst.mockResolvedValue({
    id: "live-1",
    vendorId: "vendor-1",
    ...runtimeReadyContent,
  });
  (db.live.updateMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 0 });
  tx.live.findFirst.mockResolvedValue({
    id: "live-1",
    vendorId: "vendor-1",
    quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 },
    ...runtimeReadyContent,
  });
  tx.paymentMethodReference.findFirst.mockResolvedValue({
    status: "verified",
    verifiedAt: new Date("2026-08-01T00:00:00.000Z"),
    expiresAt: null,
  });
  tx.paymentMethodReference.findMany.mockResolvedValue([]);
  tx.vendorUsageLimit.findUnique.mockResolvedValue({ creditsLimit: 1000, creditsUsed: 100 });
  tx.streamUsageLedgerEntry.aggregate.mockResolvedValue({ _sum: { watchSeconds: 0 } });
  tx.streamUsageMonthlyCounter.findUnique.mockResolvedValue(null);
  tx.liveViewerSession.findUnique.mockResolvedValue(null);
  tx.liveViewerSession.count.mockResolvedValue(0);
  tx.liveViewerSession.create.mockResolvedValue({ id: "session-1" });
  tx.liveViewerSession.update.mockResolvedValue({ id: "session-1" });
  tx.liveViewerSession.updateMany.mockResolvedValue({ count: 1 });
  tx.live.updateMany.mockResolvedValue({ count: 1 });
  tx.$executeRaw.mockResolvedValue(1);
  activeSessionLookup.mockResolvedValue({
    vendorId: "vendor-1",
    liveId: "live-1",
    expiresAt: new Date("2026-08-07T06:01:00.000Z"),
  });
  deleteMany.mockResolvedValue({ count: 1 });
});

describe("live quota admission", () => {
  it("creates a short-lived opaque session without persisting the raw token", async () => {
    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now });

    expect(result.reused).toBe(false);
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.expiresAt).toEqual(new Date(now.getTime() + LIVE_VIEWER_SESSION_TTL_MS));
    expect(tx.liveViewerSession.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        liveId: "live-1",
        tokenHash: hashLiveViewerToken(result.token),
        expiresAt: result.expiresAt,
      }),
    }));
    expect(JSON.stringify(tx.liveViewerSession.create.mock.calls)).not.toContain(result.token);
  });

  it("refreshes an existing same-live session without consuming another slot", async () => {
    const token = "A".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + 30_000) });

    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now });

    expect(result).toMatchObject({ token, reused: true });
    // A14-08: the renewal's conditional update, still holding its seat at the decision time.
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledWith({
      where: {
        id: "session-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        tokenHash: hashLiveViewerToken(token),
        expiresAt: { gt: new Date(now.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS) },
      },
      data: { lastSeenAt: now, expiresAt: result.expiresAt },
    });
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    // A seat it already holds needs no seat lock.
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("takes the seat lock when that conditional update finds its row no longer holding a seat (A14-08)", async () => {
    const token = "H".repeat(43);
    tx.liveViewerSession.findUnique
      .mockResolvedValueOnce({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + 30_000) })
      .mockResolvedValueOnce({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() - 1) });
    tx.liveViewerSession.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    tx.liveViewerSession.count.mockResolvedValue(1);

    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now });

    expect(result).toMatchObject({ token, reused: true, sessionId: "session-1" });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(tx.liveViewerSession.count).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", liveId: "live-1", expiresAt: { gt: now }, tokenHash: { not: hashLiveViewerToken(token) } },
    });
    expect(tx.liveViewerSession.updateMany).toHaveBeenLastCalledWith({
      where: { id: "session-1", vendorId: "vendor-1", liveId: "live-1", tokenHash: hashLiveViewerToken(token) },
      data: { lastSeenAt: now, expiresAt: result.expiresAt },
    });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("creates a new session when its own row was released while it waited for the seat lock (A14-08)", async () => {
    const token = "D".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() - 1) });
    tx.liveViewerSession.updateMany.mockResolvedValue({ count: 0 });

    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now });

    expect(result.reused).toBe(false);
    expect(result.token).not.toBe(token);
    expect(tx.liveViewerSession.create).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.update).not.toHaveBeenCalled();
  });

  it("looks up its own row without a transaction, and opens only the seat transaction when there is no row holding a seat (A15-04 NIT-A)", async () => {
    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    const token = "N".repeat(43);
    // A released cookie, or one of another Live: no row of this Live.
    tx.liveViewerSession.findUnique.mockResolvedValueOnce(null);

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now })).resolves.toMatchObject({ reused: false });
    expect(transaction).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.findUnique.mock.invocationCallOrder[0]!).toBeLessThan(transaction.mock.invocationCallOrder[0]!);
    // A token without a row is not read again under the lock.
    expect(tx.liveViewerSession.findUnique).toHaveBeenCalledOnce();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);

    // Its own row that expired: still only the seat transaction, where it is read again under the lock.
    vi.clearAllMocks();
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() - 1) });
    tx.liveViewerSession.count.mockResolvedValue(1);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now }))
      .resolves.toMatchObject({ token, reused: true, sessionId: "session-1" });
    expect(transaction).toHaveBeenCalledOnce();
    expect(tx.liveViewerSession.findUnique).toHaveBeenCalledTimes(2);
    expect(tx.$executeRaw.mock.invocationCallOrder[1]!).toBeLessThan(tx.liveViewerSession.findUnique.mock.invocationCallOrder[1]!);
  });

  it("extends a row still holding its seat in a transaction of its own, at a time read inside it (A15-04 NIT-A, review NIT-1)", async () => {
    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    const token = "K".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + 30_000) });
    const clock = vi.fn(() => now);

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now, clock }))
      .resolves.toMatchObject({ token, reused: true, sessionId: "session-1" });

    expect(transaction).toHaveBeenCalledOnce();
    expect(transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: "ReadCommitted", maxWait: LIVE_ADMISSION_SEAT_MAX_WAIT_MS, timeout: LIVE_ADMISSION_SEAT_TIMEOUT_MS });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    const opened = transaction.mock.invocationCallOrder[0]!;
    expect(tx.liveViewerSession.findUnique.mock.invocationCallOrder[0]!).toBeLessThan(opened);
    // The time behind the update is read after the connection was granted, so
    // "time read → commit" stays within the transaction timeout.
    const decided = clock.mock.invocationCallOrder.at(-1)!;
    expect(decided).toBeGreaterThan(opened);
    expect(decided).toBeLessThan(tx.liveViewerSession.updateMany.mock.invocationCallOrder[0]!);
  });

  it("needs a free seat for its own session that ends within the safety margin, not counting itself (review m-1)", async () => {
    const token = "M".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({
      id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS),
    });

    tx.liveViewerSession.count.mockResolvedValue(1);
    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now });

    expect(result).toMatchObject({ token, reused: true, sessionId: "session-1" });
    expect(tx.liveViewerSession.count).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", liveId: "live-1", expiresAt: { gt: now }, tokenHash: { not: hashLiveViewerToken(token) } },
    });
    tx.liveViewerSession.count.mockResolvedValue(2);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now }))
      .rejects.toMatchObject({ code: "viewer_limit_reached" });
  });

  it("decides the seat at a time read again inside the transaction, not at the request's start (review m-1)", async () => {
    const token = "C".repeat(43);
    // Alive when the request started, but ended before the decision.
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + 30_000) });
    const decidedAt = new Date(now.getTime() + 40_000);
    tx.liveViewerSession.count.mockResolvedValue(2);

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now, clock: () => decidedAt }))
      .rejects.toMatchObject({ code: "viewer_limit_reached" });
    expect(tx.liveViewerSession.update).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.updateMany).not.toHaveBeenCalled();

    // A clock behind the request's start never moves the decision earlier.
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + 3_000) });
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now, clock: () => new Date(now.getTime() - 60_000) }))
      .rejects.toMatchObject({ code: "viewer_limit_reached" });
  });

  it("revives its own expired session only when a seat is free, keeping the token (A12-05)", async () => {
    const token = "E".repeat(43);
    tx.liveViewerSession.findUnique.mockResolvedValue({ id: "session-1", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() - 1) });

    tx.liveViewerSession.count.mockResolvedValue(2);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now }))
      .rejects.toMatchObject({ code: "viewer_limit_reached" });
    expect(tx.liveViewerSession.update).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.updateMany).not.toHaveBeenCalled();

    tx.liveViewerSession.count.mockResolvedValue(1);
    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token, now });
    expect(result).toMatchObject({ token, reused: true, sessionId: "session-1" });
    // A14-08: revived under the seat lock, bound to its own id, vendor/live and token.
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledWith({
      where: { id: "session-1", vendorId: "vendor-1", liveId: "live-1", tokenHash: hashLiveViewerToken(token) },
      data: { lastSeenAt: now, expiresAt: result.expiresAt },
    });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("fails closed when all concurrent viewer slots are active", async () => {
    tx.liveViewerSession.count.mockResolvedValue(2);

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "viewer_limit_reached" });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("fails closed when server-owned credits are below the live threshold", async () => {
    tx.vendorUsageLimit.findUnique.mockResolvedValue({ creditsLimit: 1000, creditsUsed: 950 });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "credits_below_threshold" });
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
  });

  it("fails closed when the included stream-minute quota is exhausted", async () => {
    tx.vendorUsageLimit.findUnique.mockResolvedValue({
      creditsLimit: 1000,
      creditsUsed: 100,
      streamMinutesLimit: 60,
      streamMinutesUsed: 0,
      resetAt: new Date("2026-09-01T00:00:00.000Z"),
    });
    tx.streamUsageLedgerEntry.aggregate.mockResolvedValue({ _sum: { watchSeconds: 3600 } });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "stream_minutes_exhausted" });
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
  });

  it("reads the vendor-month counter row instead of scanning the ledger once it exists", async () => {
    tx.vendorUsageLimit.findUnique.mockResolvedValue({
      creditsLimit: 1000,
      creditsUsed: 100,
      streamMinutesLimit: 60,
      streamMinutesUsed: 0,
      resetAt: new Date("2026-09-01T00:00:00.000Z"),
    });
    tx.streamUsageMonthlyCounter.findUnique.mockResolvedValue({ watchSeconds: 3600 });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "stream_minutes_exhausted" });
    expect(tx.streamUsageMonthlyCounter.findUnique).toHaveBeenCalledWith({
      where: { vendorId_monthKey: { vendorId: "vendor-1", monthKey: "2026-08" } },
      select: { watchSeconds: true },
    });
    expect(tx.streamUsageLedgerEntry.aggregate).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
  });

  it("fails closed before creating a viewer session when a configured quota lacks payment ownership", async () => {
    tx.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      ...runtimeReadyContent,
      quotaPolicy: {
        quotaPayerScope: "MEMBER",
        usageAttributionMode: "CUSTOM",
        customAllocations: [{ teamId: "team-1", membershipId: "member-1", bps: 10_000 }],
      },
    });
    tx.paymentMethodReference.findMany.mockResolvedValue([]);

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "payment_method_required" });
    expect(tx.paymentMethodReference.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ membershipId: { in: ["member-1"] } }),
    }));
    expect(tx.vendorUsageLimit.findUnique).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("fails closed before quota work when a published sales live has stale runtime resources", async () => {
    tx.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      products: [{ vendorId: "vendor-1", product: { vendorId: "vendor-1", isActive: true, fulfillmentTypeConfirmed: true } }],
      form: { vendorId: "vendor-1", isActive: false, fields: [] },
      messageTemplate: { vendorId: "vendor-1", channel: "email", trigger: "registration_confirmed", isActive: true, subject: "報名", body: "內容" },
      interactionScript: { vendorId: "vendor-1", status: "published" },
    });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "live_not_found" });

    expect(tx.vendorUsageLimit.findUnique).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it.each([
    ["waiting", {
      streamMode: "vod", status: "scheduled", scheduledAt: new Date("2026-08-07T06:01:00.000Z"), startedAt: null,
      video: { ...runtimeReadyContent.video, durationSec: 600 },
    }],
    ["unknown mode", { streamMode: "preview" }],
    ["invalid VOD duration", {
      streamMode: "vod", status: "scheduled", scheduledAt: new Date("2026-08-07T05:59:00.000Z"), startedAt: null,
      video: { ...runtimeReadyContent.video, durationSec: 0 },
    }],
    ["replay deadline at now", {
      streamMode: "vod", status: "scheduled", scheduledAt: new Date("2026-08-07T05:59:00.000Z"), startedAt: null,
      video: { ...runtimeReadyContent.video, durationSec: 60 },
      replayAvailableUntil: now,
    }],
  ])("rejects %s before quota work", async (_label, runtime) => {
    tx.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      ...runtime,
    });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "live_not_found" });
    expect(tx.vendorUsageLimit.findUnique).not.toHaveBeenCalled();
  });

  it("re-reads the canonical runtime inside admission without writing reconciliation in the transaction", async () => {
    const vod = {
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      streamMode: "vod",
      status: "scheduled",
      scheduledAt: new Date("2026-08-07T06:00:00.000Z"),
      startedAt: null,
      video: { ...runtimeReadyContent.video, durationSec: 60 },
    };
    tx.live.findFirst.mockResolvedValue(vod);

    await expect(admitLiveViewer(db, {
      vendorId: "vendor-1",
      liveId: "live-1",
      now: new Date("2026-08-07T06:00:00.000Z"),
    })).resolves.toMatchObject({ reused: false });
    expect(tx.live.updateMany).not.toHaveBeenCalled();

    tx.live.findFirst.mockResolvedValue({ ...vod, status: "live" });
    await expect(admitLiveViewer(db, {
      vendorId: "vendor-1",
      liveId: "live-1",
      now: new Date("2026-08-07T06:01:00.000Z"),
    })).resolves.toMatchObject({ reused: false });
    expect(tx.live.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["replay disabled", { replayEnabled: false, replayAvailableUntil: null }],
    ["replay deadline expired", { replayEnabled: true, replayAvailableUntil: now }],
  ])("durably reconciles a completed VOD before failing closed for %s", async (_label, replay) => {
    const completionAt = new Date("2026-08-07T06:00:00.000Z");
    const completed = {
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      streamMode: "vod",
      status: "live",
      scheduledAt: new Date("2026-08-07T05:59:00.000Z"),
      startedAt: null,
      ...replay,
      video: { ...runtimeReadyContent.video, id: "video-1", durationSec: 60 },
    };
    reconcileLive.findFirst.mockResolvedValue(completed);
    (db.live.updateMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 1 });
    tx.live.findFirst.mockResolvedValue({ ...completed, status: "ended", endedAt: completionAt });

    await expect(admitLiveViewer(db, {
      vendorId: "vendor-1",
      liveId: "live-1",
      now,
    })).rejects.toMatchObject({ code: "live_not_found" });
    expect(db.live.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "ended", endedAt: completionAt },
    }));
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    expect(tx.vendorUsageLimit.findUnique).not.toHaveBeenCalled();
  });

  it("retries a full Serializable admission once after P2034", async () => {
    (db.$transaction as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ code: "P2034" });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .resolves.toMatchObject({ reused: false });

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.live.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.liveViewerSession.create).toHaveBeenCalledTimes(1);
  });

  it("maps five P2034 transaction failures to admission_busy (A12-05: was three)", async () => {
    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    for (let attempt = 0; attempt < LIVE_ADMISSION_MAX_ATTEMPTS; attempt += 1) transaction.mockRejectedValueOnce({ code: "P2034" });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "admission_busy" });

    expect(LIVE_ADMISSION_MAX_ATTEMPTS).toBe(5);
    expect(db.$transaction).toHaveBeenCalledTimes(5);
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("admits on the fifth attempt after four conflicts and retries a deadlock too", async () => {
    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    transaction
      .mockRejectedValueOnce({ code: "P2034" })
      .mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("deadlock detected", { code: "P2010", clientVersion: "test", meta: { code: "40P01" } }))
      .mockRejectedValueOnce({ code: "P2034" })
      .mockRejectedValueOnce({ code: "P2034" });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .resolves.toMatchObject({ reused: false });
    expect(db.$transaction).toHaveBeenCalledTimes(5);
    expect(tx.liveViewerSession.create).toHaveBeenCalledOnce();
  });

  it("runs a first entry Read Committed under the Live's seat lock and a renewal Read Committed (A14-08)", async () => {
    await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now });
    await admitLiveViewer(db, {
      vendorId: "vendor-1", liveId: "live-1", token: "A".repeat(43), renewal: { viewerSessionId: "session-1" }, now,
    });

    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    // Review NIT-1: both with an explicit timeout below the seat safety margin.
    expect(transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 4_000 });
    expect(transaction.mock.calls[1]?.[1]).toEqual({ isolationLevel: "ReadCommitted", maxWait: 2_000, timeout: 4_000 });
    expect(LIVE_ADMISSION_SEAT_TIMEOUT_MS).toBeLessThan(LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS);
    // lock_timeout first, in its own statement; then the lock keyed by this vendor and Live.
    const statements = tx.$executeRaw.mock.calls.map(([strings, ...values]) => ({ sql: (strings as string[]).join("?"), values }));
    expect(statements).toEqual([
      { sql: "SELECT pg_catalog.set_config('lock_timeout', ?, true)", values: ["2000ms"] },
      { sql: "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", values: [liveAdmissionSeatLockKey("vendor-1", "live-1")] },
    ]);
    expect(LIVE_ADMISSION_SEAT_LOCK_TIMEOUT).toBe("2000ms");
    expect(liveAdmissionSeatLockKey("vendor-1", "live-1")).toBe("live-admission-seat:vendor-1:live-1");
    // The count runs only after the lock was granted.
    expect(tx.$executeRaw.mock.invocationCallOrder[1]!).toBeLessThan(tx.liveViewerSession.count.mock.invocationCallOrder[0]!);
  });

  it("reads every entitlement of a first entry before its seat transaction opens (A14-08)", async () => {
    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now });

    const opened = transaction.mock.invocationCallOrder[0]!;
    expect(tx.live.findFirst.mock.invocationCallOrder[0]!).toBeLessThan(opened);
    expect(tx.vendorUsageLimit.findUnique.mock.invocationCallOrder[0]!).toBeLessThan(opened);

    // A refusal never opens the seat transaction.
    transaction.mockClear();
    tx.vendorUsageLimit.findUnique.mockResolvedValue({ entitlementStatus: "revoked", creditsLimit: 0, creditsUsed: 0 });
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).rejects.toMatchObject({ code: "subscription_refunded" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("maps the seat lock statement's lock_timeout (55P03) to admission_busy, reported throttled, without retrying it (A14-08)", async () => {
    tx.$executeRaw.mockResolvedValueOnce(1).mockRejectedValueOnce(lockTimeout());

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "admission_busy" });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    // Review MINOR-2: a fixed reason and labels only, never an id.
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
      expect.objectContaining({ name: "LiveAdmissionSeatBusyError", code: "LOCK_TIMEOUT" }),
      { source: "live_admission", operation: "seat_lock", status: "busy", reason: "LOCK_TIMEOUT" },
    );

    // The next one within the throttle window is answered the same but not reported again.
    tx.$executeRaw.mockResolvedValueOnce(1).mockRejectedValueOnce(lockTimeout());
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toMatchObject({ code: "admission_busy" });
    expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
  });

  it("keeps a cancel (57014) of the lock wait, or a 55P03 of any other statement, an unexpected error (review MINOR-1)", async () => {
    const cancelled = new Prisma.PrismaClientKnownRequestError("canceling statement due to user request", { code: "P2010", clientVersion: "test", meta: { code: "57014" } });
    tx.$executeRaw.mockResolvedValueOnce(1).mockRejectedValueOnce(cancelled);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).rejects.toBe(cancelled);

    const countTimedOut = lockTimeout();
    tx.liveViewerSession.count.mockRejectedValueOnce(countTimedOut);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).rejects.toBe(countTimedOut);

    const statementTimeout = new Prisma.PrismaClientKnownRequestError("canceling statement due to statement timeout", { code: "P2010", clientVersion: "test", meta: { code: "57014" } });
    tx.vendorUsageLimit.findUnique.mockRejectedValueOnce(statementTimeout);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).rejects.toBe(statementTimeout);
    expect(monitoring.captureOperationalError).not.toHaveBeenCalled();
  });

  it("does not retry an unknown transaction error", async () => {
    const error = new Error("unexpected transaction failure");
    (db.$transaction as ReturnType<typeof vi.fn>).mockRejectedValueOnce(error);

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now }))
      .rejects.toBe(error);

    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("allows an active live input from its startedAt", async () => {
    const startedAt = new Date("2026-08-07T06:00:00.000Z");
    tx.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      streamMode: "live",
      status: "live",
      startedAt,
    });

    await expect(admitLiveViewer(db, {
      vendorId: "vendor-1",
      liveId: "live-1",
      now: startedAt,
    })).resolves.toMatchObject({ reused: false });
  });

  it("does not reconcile a replayable Live Input inside quota admission", async () => {
    const startedAt = new Date("2026-08-07T05:59:00.000Z");
    const endedAt = new Date("2026-08-07T06:00:00.000Z");
    tx.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      quotaPolicy: null,
      ...runtimeReadyContent,
      streamMode: "live",
      status: "live",
      startedAt,
      endedAt,
    });

    await expect(admitLiveViewer(db, {
      vendorId: "vendor-1",
      liveId: "live-1",
      now,
    })).resolves.toMatchObject({ reused: false });
    expect(tx.live.updateMany).not.toHaveBeenCalled();
  });

  it("releases only the matching opaque session hash", async () => {
    const token = "B".repeat(43);

    await expect(releaseLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token })).resolves.toBe(1);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", liveId: "live-1", tokenHash: hashLiveViewerToken(token) },
    });
  });

  it("accepts only an unexpired session bound to the exact vendor and live", async () => {
    await expect(hasActiveLiveViewerSession(db, {
      vendorId: "vendor-1",
      liveId: "live-1",
      token: "A".repeat(43),
      now,
    })).resolves.toBe(true);

    const lookup = activeSessionLookup;
    expect(db.liveViewerSession.findUnique).toHaveBeenCalledWith({
      where: { tokenHash: hashLiveViewerToken("A".repeat(43)) },
      select: { vendorId: true, liveId: true, expiresAt: true },
    });

    lookup.mockResolvedValue({
      vendorId: "vendor-2",
      liveId: "live-1",
      expiresAt: new Date("2026-08-07T06:01:00.000Z"),
    });
    await expect(hasActiveLiveViewerSession(db, {
      vendorId: "vendor-1", liveId: "live-1", token: "A".repeat(43), now,
    })).resolves.toBe(false);

    lookup.mockResolvedValue({
      vendorId: "vendor-1",
      liveId: "live-1",
      expiresAt: new Date("2026-08-07T05:59:59.000Z"),
    });
    await expect(hasActiveLiveViewerSession(db, {
      vendorId: "vendor-1", liveId: "live-1", token: "A".repeat(43), now,
    })).resolves.toBe(false);
  });
});

it("rejects refunded permission before creating viewer sessions even with unlimited zero quotas", async () => {
  tx.vendorUsageLimit.findUnique.mockResolvedValue({ entitlementStatus: "revoked", streamMinutesLimit: 0, creditsLimit: 0, creditsUsed: 0 });
  await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).rejects.toMatchObject({ code: "subscription_refunded" });
  expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
});

describe("per-Live in-memory queue in front of the seat lock (A14-08 review MAJOR-1)", () => {
  /** Lets every pending promise and mocked query settle (setImmediate is never faked here). */
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  /** The next seat lock statement waits until the returned function is called. */
  function holdNextSeatLock() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    tx.$executeRaw.mockImplementationOnce(async () => 1).mockImplementationOnce(async () => {
      await held;
      return 1;
    });
    return release;
  }
  const entry = () => admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now });
  const transaction = db.$transaction as ReturnType<typeof vi.fn>;
  const plainTransaction = transaction.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;

  /** Counts seat transactions in flight (opened, not yet ended), and the most at once. */
  function trackSeatTransactions() {
    const seen = { inFlight: 0, most: 0 };
    transaction.mockImplementation(async (...args: unknown[]) => {
      seen.inFlight += 1;
      seen.most = Math.max(seen.most, seen.inFlight);
      try {
        return await plainTransaction(...args);
      } finally {
        seen.inFlight -= 1;
      }
    });
    return seen;
  }

  afterEach(() => {
    vi.useRealTimers();
    transaction.mockImplementation(plainTransaction);
  });

  it("lets one first entry of a Live at a time open its seat transaction; the next waits in memory, then runs", async () => {
    const release = holdNextSeatLock();
    const first = entry();
    await settle();
    const second = entry();
    await settle();

    // The second read its entitlements but holds no transaction (no connection) while it waits.
    expect(tx.live.findFirst).toHaveBeenCalledTimes(2);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(liveAdmissionSeatQueueCountForTests()).toBe(1);

    release();
    await expect(first).resolves.toMatchObject({ reused: false });
    await expect(second).resolves.toMatchObject({ reused: false });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    // In order: the second's lock statement comes after the first's session was created.
    expect(tx.liveViewerSession.create.mock.invocationCallOrder[0]!).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[3]!);
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
  });

  it("never queues a viewer whose own row still holds its seat", async () => {
    const release = holdNextSeatLock();
    const first = entry();
    await settle();
    tx.liveViewerSession.findUnique.mockResolvedValueOnce({ id: "session-9", vendorId: "vendor-1", liveId: "live-1", expiresAt: new Date(now.getTime() + 60_000) });

    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", token: "S".repeat(43), now }))
      .resolves.toMatchObject({ reused: true, sessionId: "session-9" });

    release();
    await first;
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
  });

  it("answers admission_busy after waiting in memory for the queue limit, reported throttled, and frees the queue", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const release = holdNextSeatLock();
    const first = entry();
    await settle();
    const second = entry();
    const secondResult = second.catch((error: unknown) => error);
    await settle();

    await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS);
    await expect(secondResult).resolves.toMatchObject({ code: "admission_busy" });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "QUEUE_TIMEOUT" }),
      { source: "live_admission", operation: "seat_lock", status: "busy", reason: "QUEUE_TIMEOUT" },
    );
    // It never opened a seat transaction.
    expect(db.$transaction).toHaveBeenCalledTimes(1);

    release();
    await expect(first).resolves.toMatchObject({ reused: false });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
  });

  it("refuses at once beyond the queue's size, and still serves everyone already waiting", async () => {
    const release = holdNextSeatLock();
    const first = entry();
    await settle();
    const waiting = Array.from({ length: LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS }, entry);
    await settle();

    await expect(entry()).rejects.toMatchObject({ code: "admission_busy" });
    expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "QUEUE_FULL" }),
      expect.objectContaining({ reason: "QUEUE_FULL" }),
    );

    release();
    await first;
    const served = await Promise.all(waiting);
    expect(served).toHaveLength(LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS);
    expect(tx.liveViewerSession.create).toHaveBeenCalledTimes(LIVE_ADMISSION_SEAT_QUEUE_MAX_WAITERS + 1);
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
  });

  it("frees the queue when the entry at the lock is refused or fails", async () => {
    tx.liveViewerSession.count.mockResolvedValueOnce(2);
    await expect(entry()).rejects.toMatchObject({ code: "viewer_limit_reached" });
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);

    tx.liveViewerSession.create.mockRejectedValueOnce(new Error("synthetic insert failure"));
    await expect(entry()).rejects.toThrow("synthetic insert failure");
    expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
  });

  describe("lease of the turn at the head of the queue (A15-04, A14-08 recheck MINOR-A)", () => {
    it("is longer than a healthy seat transaction can take: its connection wait plus its whole timeout", () => {
      expect(LIVE_ADMISSION_SEAT_LEASE_MS).toBeGreaterThan(LIVE_ADMISSION_SEAT_MAX_WAIT_MS + LIVE_ADMISSION_SEAT_TIMEOUT_MS);
      // Still short next to a TCP timeout of minutes.
      expect(LIVE_ADMISSION_SEAT_LEASE_MS).toBe(7_000);
    });

    it("hands the turn on when a stuck head outlives its lease, exactly once, so later entries of its Live are served", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const seen = trackSeatTransactions();
      // The head took the seat lock and never comes back (a half-open socket).
      const releaseStuck = holdNextSeatLock();
      const stuck = entry();
      await settle();
      await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_LEASE_MS - LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS / 2);
      expect(monitoring.captureOperationalError).not.toHaveBeenCalled();
      const releaseSecond = holdNextSeatLock();
      const second = entry();
      await settle();
      expect(transaction).toHaveBeenCalledTimes(1);

      // The lease runs out before the second's queue wait: it starts while the head still runs.
      await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS / 2);
      await settle();
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(seen.inFlight).toBe(2);
      // Both seat transactions still ask the Live's advisory lock first: the database decides the seat.
      const lockStatements = tx.$executeRaw.mock.calls.filter(([strings]) => (strings as string[]).join("?").includes("pg_advisory_xact_lock"));
      expect(lockStatements).toHaveLength(2);
      expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
      expect(monitoring.captureOperationalError).toHaveBeenCalledWith(
        // Review NIT-2: never named or worded like a busy seat.
        expect.objectContaining({
          name: "LiveAdmissionSeatTurnStalledError",
          code: "LEASE_EXPIRED",
          message: expect.not.stringMatching(/busy/iu),
        }),
        { source: "live_admission", operation: "seat_queue", status: "stalled", reason: "LEASE_EXPIRED" },
      );

      // A third queues behind the second.
      const third = entry();
      await settle();
      // The stuck head ends late: its turn was already handed on, so it hands over nothing more.
      releaseStuck();
      await expect(stuck).resolves.toMatchObject({ reused: false });
      await settle();
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(1);

      releaseSecond();
      await expect(second).resolves.toMatchObject({ reused: false });
      await expect(third).resolves.toMatchObject({ reused: false });
      expect(transaction).toHaveBeenCalledTimes(3);
      // One expired lease here: the stuck head and the one after it (each expiry adds one).
      expect(seen.most).toBe(2);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("adds one more running turn per expired lease while turn after turn stalls, each still asking the Live's lock first (review NIT-1)", async () => {
      // Review NIT-5: Date too, so the report throttle (Date.now) sees the leases' real spacing.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const stalledReport = [
        expect.objectContaining({ name: "LiveAdmissionSeatTurnStalledError", code: "LEASE_EXPIRED" }),
        { source: "live_admission", operation: "seat_queue", status: "stalled", reason: "LEASE_EXPIRED" },
      ];
      const lockStatements = () => tx.$executeRaw.mock.calls.filter(([strings]) => (strings as string[]).join("?").includes("pg_advisory_xact_lock"));
      const seen = trackSeatTransactions();
      // A half-open path: every seat transaction of this Live hangs on its lock statement.
      const releases = [holdNextSeatLock()];
      const running = [entry()];
      await settle();
      for (let stalled = 1; stalled <= 3; stalled += 1) {
        // The next one queues shortly before the current turn's lease runs out (within its own queue wait).
        await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_LEASE_MS - LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS / 2);
        releases.push(holdNextSeatLock());
        running.push(entry());
        await settle();
        expect(seen.inFlight).toBe(stalled);
        await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_QUEUE_WAIT_MS / 2);
        await settle();
        expect(seen.inFlight).toBe(stalled + 1);
        // Each running turn has asked for the Live's lock and is still waiting for it: none has
        // counted or written a seat (the lock comes first).
        expect(lockStatements()).toHaveLength(stalled + 1);
        expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
        expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
        if (stalled === 2) {
          // Two expiries one lease (7 s) apart, inside the throttle window: reported once.
          expect(LIVE_ADMISSION_SEAT_LEASE_MS).toBeLessThan(OPERATIONAL_ERROR_ALERT_INTERVAL_MS);
          expect(monitoring.captureOperationalError).toHaveBeenCalledOnce();
          expect(monitoring.captureOperationalError).toHaveBeenCalledWith(...stalledReport);
        }
      }
      // The third expiry comes two leases (14 s) after the first report: reported again, with the one held back.
      expect(monitoring.captureOperationalError).toHaveBeenCalledTimes(2);
      expect(monitoring.captureOperationalError).toHaveBeenLastCalledWith(stalledReport[0], { ...stalledReport[1], suppressedEvents: 1 });
      // Not "two at most": one running turn more per expired lease (the pool bounds it in production).
      expect(seen.most).toBe(4);
      expect(transaction).toHaveBeenCalledTimes(4);

      for (const release of releases) release();
      await expect(Promise.all(running)).resolves.toHaveLength(4);
      await settle();
      // Every one counted only after its lock statement.
      expect(tx.liveViewerSession.count).toHaveBeenCalledTimes(4);
      const lockOrder = tx.$executeRaw.mock.calls.flatMap(([strings], index) => (
        (strings as string[]).join("?").includes("pg_advisory_xact_lock") ? [tx.$executeRaw.mock.invocationCallOrder[index]!] : []
      ));
      expect(lockOrder).toHaveLength(4);
      expect(Math.max(...lockOrder)).toBeLessThan(Math.min(...tx.liveViewerSession.count.mock.invocationCallOrder));
      expect(seen.inFlight).toBe(0);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("frees the queue when a stuck head with nobody behind it outlives its lease, without touching a later queue", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const releaseStuck = holdNextSeatLock();
      const stuck = entry();
      await settle();
      await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_LEASE_MS);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);

      // A new entry of the Live starts at once, in a queue of its own.
      const releaseNext = holdNextSeatLock();
      const next = entry();
      await settle();
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(1);
      const queued = entry();
      await settle();

      // The stuck head's late end neither removes that queue nor starts the one waiting in it.
      releaseStuck();
      await stuck;
      await settle();
      expect(liveAdmissionSeatQueueCountForTests()).toBe(1);
      expect(transaction).toHaveBeenCalledTimes(2);

      releaseNext();
      await next;
      await queued;
      expect(transaction).toHaveBeenCalledTimes(3);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
    });

    it("is cleared when turns end normally: each hands over once and only one seat transaction runs at a time", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const seen = trackSeatTransactions();
      const release = holdNextSeatLock();
      const first = entry();
      await settle();
      const waiting = [entry(), entry(), entry()];
      await settle();

      release();
      await first;
      await Promise.all(waiting);
      expect(transaction).toHaveBeenCalledTimes(4);
      expect(seen.most).toBe(1);
      // No lease (nor queue wait) left behind to fire later.
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(LIVE_ADMISSION_SEAT_LEASE_MS * 2);
      expect(monitoring.captureOperationalError).not.toHaveBeenCalled();
      expect(transaction).toHaveBeenCalledTimes(4);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
    });

    it("never keeps the instance alive with its timer (unref'd)", async () => {
      const realSetTimeout = globalThis.setTimeout;
      const timers: Array<{ delay: unknown; timer: ReturnType<typeof setTimeout> }> = [];
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay?: number) => {
        const timer = realSetTimeout(handler, delay);
        timers.push({ delay, timer });
        return timer;
      }) as unknown as typeof setTimeout);
      const release = holdNextSeatLock();
      const first = entry();
      try {
        await settle();
        const lease = timers.find(({ delay }) => delay === LIVE_ADMISSION_SEAT_LEASE_MS);
        expect(lease).toBeDefined();
        expect(lease!.timer.hasRef()).toBe(false);
      } finally {
        release();
        await first;
        spy.mockRestore();
      }
    });
  });

  describe("a client that left while waiting (A15-04, A14-08 recheck NIT-B)", () => {
    it("leaves the queue at once when its signal aborts, never opening a seat transaction, unreported", async () => {
      const release = holdNextSeatLock();
      const first = entry();
      await settle();
      const controller = new AbortController();
      const leaving = admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now, signal: controller.signal }).catch((error: unknown) => error);
      const behind = entry();
      await settle();
      expect(liveAdmissionSeatQueueWaitersForTests()).toBe(2);

      controller.abort();
      // Removed from the queue as the signal aborts, not when its wait would have run out.
      expect(liveAdmissionSeatQueueWaitersForTests()).toBe(1);
      await expect(leaving).resolves.toMatchObject({ code: "admission_busy" });
      expect(monitoring.captureOperationalError).not.toHaveBeenCalled();

      release();
      await first;
      await expect(behind).resolves.toMatchObject({ reused: false });
      // Only the first and the one behind the leaver took a seat.
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(tx.liveViewerSession.create).toHaveBeenCalledTimes(2);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
    });

    it("never queues one whose client already left, and passes on a turn that comes after its client left", async () => {
      await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now, signal: AbortSignal.abort() }))
        .rejects.toMatchObject({ code: "admission_busy" });
      expect(transaction).not.toHaveBeenCalled();
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);

      // Aborted between being handed the turn and running (no abort event reaches it any more).
      let aborted = false;
      const signal = { get aborted() { return aborted; }, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as AbortSignal;
      const release = holdNextSeatLock();
      const first = entry();
      await settle();
      const late = admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now, signal }).catch((error: unknown) => error);
      const behind = entry();
      await settle();
      aborted = true;
      release();
      await first;
      await expect(late).resolves.toMatchObject({ code: "admission_busy" });
      await expect(behind).resolves.toMatchObject({ reused: false });
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(liveAdmissionSeatQueueCountForTests()).toBe(0);
    });
  });
});

describe("renewal with a verified pass (A12-05)", () => {
  const token = "R".repeat(43);
  const renewalInput = { vendorId: "vendor-1", liveId: "live-1", token, renewal: { viewerSessionId: "session-7" }, now };

  it("extends only its own unexpired row of this vendor, live and token, without counting capacity", async () => {
    const result = await admitLiveViewer(db, renewalInput);

    expect(result).toMatchObject({ token, reused: true, sessionId: "session-7", runtimeState: "playing" });
    expect(result.expiresAt).toEqual(new Date(now.getTime() + LIVE_VIEWER_SESSION_TTL_MS));
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledWith({
      where: {
        id: "session-7",
        vendorId: "vendor-1",
        liveId: "live-1",
        tokenHash: hashLiveViewerToken(token),
        // Review m-1: still more than the safety margin from its end.
        expiresAt: { gt: new Date(now.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS) },
      },
      data: { lastSeenAt: now, expiresAt: result.expiresAt },
    });
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.update).not.toHaveBeenCalled();
  });

  it("never creates a session when its own row is gone, expired or another one's", async () => {
    tx.liveViewerSession.updateMany.mockResolvedValue({ count: 0 });

    await expect(admitLiveViewer(db, renewalInput)).rejects.toMatchObject({ code: "renewal_session_missing" });
    await expect(admitLiveViewer(db, { ...renewalInput, token: "not-a-token" })).rejects.toMatchObject({ code: "renewal_session_missing" });
    expect(tx.liveViewerSession.count).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("checks the row against a time read again right before the update (review m-1)", async () => {
    const decidedAt = new Date(now.getTime() + 2_500);
    const result = await admitLiveViewer(db, { ...renewalInput, clock: () => decidedAt });

    expect(result.expiresAt).toEqual(new Date(decidedAt.getTime() + LIVE_VIEWER_SESSION_TTL_MS));
    expect(tx.liveViewerSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ expiresAt: { gt: new Date(decidedAt.getTime() + LIVE_VIEWER_SEAT_SAFETY_MARGIN_MS) } }),
      data: { lastSeenAt: decidedAt, expiresAt: result.expiresAt },
    }));
  });

  it("re-checks every entitlement before extending the row", async () => {
    tx.vendorUsageLimit.findUnique.mockResolvedValueOnce({ entitlementStatus: "revoked", creditsLimit: 0, creditsUsed: 0 });
    await expect(admitLiveViewer(db, renewalInput)).rejects.toMatchObject({ code: "subscription_refunded" });

    tx.vendorUsageLimit.findUnique.mockResolvedValueOnce({ creditsLimit: 1000, creditsUsed: 950 });
    await expect(admitLiveViewer(db, renewalInput)).rejects.toMatchObject({ code: "credits_below_threshold" });

    tx.live.findFirst.mockResolvedValueOnce(null);
    await expect(admitLiveViewer(db, renewalInput)).rejects.toMatchObject({ code: "live_not_found" });

    expect(tx.liveViewerSession.updateMany).not.toHaveBeenCalled();
  });

  it("retries a renewal conflict and maps an exhausted one to admission_busy", async () => {
    const transaction = db.$transaction as ReturnType<typeof vi.fn>;
    transaction.mockRejectedValueOnce({ code: "P2034" });
    await expect(admitLiveViewer(db, renewalInput)).resolves.toMatchObject({ sessionId: "session-7" });

    for (let attempt = 0; attempt < LIVE_ADMISSION_MAX_ATTEMPTS; attempt += 1) transaction.mockRejectedValueOnce({ code: "P2034" });
    await expect(admitLiveViewer(db, renewalInput)).rejects.toMatchObject({ code: "admission_busy" });
  });
});

describe("evergreen live admission", () => {
  // scheduledAt + duration lies long in the past: the shared lifecycle alone
  // would say "ended", so admission must follow the visitor's own session.
  const evergreenLive = {
    id: "live-1",
    vendorId: "vendor-1",
    ...runtimeReadyContent,
    streamMode: "vod",
    status: "scheduled",
    scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
    startedAt: null,
    replayEnabled: false,
    isEvergreen: true,
    evergreenScheduleMode: "just_in_time",
    evergreenIntervalMinutes: 15,
    evergreenDailyTimes: [],
    evergreenSessionStartAt: null,
    vendor: { timezone: "Asia/Taipei" },
    video: { ...runtimeReadyContent.video, durationSec: 1_800 },
  };

  function sessionToken(enteredAt: Date) {
    vi.stubEnv("CSRF_SECRET", "synthetic-evergreen-admission-root-secret-0123");
    return resolveEvergreenViewerSession({ live: evergreenLive, vendorTimezone: "Asia/Taipei", token: null, intent: "claim", now: enteredAt })!.issuedToken;
  }

  beforeEach(() => {
    vi.stubEnv("CSRF_SECRET", "synthetic-evergreen-admission-root-secret-0123");
    reconcileLive.findFirst.mockResolvedValue(evergreenLive);
    tx.live.findFirst.mockResolvedValue({ ...evergreenLive, quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("admits nobody without a signed session and never marks the evergreen live ended", async () => {
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).rejects.toMatchObject({ code: "live_not_found" });
    expect(db.live.updateMany).not.toHaveBeenCalled();
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("keeps a visitor whose session has not started in the waiting room", async () => {
    // Entered at 06:00:00 exactly → next cohort 06:15, still 15 minutes away.
    const evergreenToken = sessionToken(now);
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", evergreenToken, now })).rejects.toMatchObject({ code: "live_not_found" });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });

  it("admits a visitor inside their own session with the usual quota checks", async () => {
    // Entered 05:44 → cohort 05:45; at 06:00 the session is 15 minutes in.
    const evergreenToken = sessionToken(new Date("2026-08-07T05:44:00.000Z"));
    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", evergreenToken, now });
    expect(result.reused).toBe(false);
    expect(tx.liveViewerSession.count).toHaveBeenCalled();
    expect(tx.liveViewerSession.create).toHaveBeenCalledOnce();
  });

  it("refuses a session cookie issued for another live", async () => {
    const evergreenToken = sessionToken(new Date("2026-08-07T05:44:00.000Z"));
    reconcileLive.findFirst.mockResolvedValue({ ...evergreenLive, id: "live-2" });
    tx.live.findFirst.mockResolvedValue({ ...evergreenLive, id: "live-2", quotaPolicy: null });
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-2", evergreenToken, now })).rejects.toMatchObject({ code: "live_not_found" });
    expect(tx.liveViewerSession.create).not.toHaveBeenCalled();
  });
});

describe("the admitted fixed session (Q-11 viewer_watch_progress, review MINOR-C)", () => {
  const fixedLive = {
    id: "live-1",
    vendorId: "vendor-1",
    ...runtimeReadyContent,
    streamMode: "vod",
    status: "scheduled",
    scheduledAt: new Date("2026-08-01T00:00:00.000Z"),
    startedAt: null,
    sessionMode: "fixed_sessions",
    sessionRegistrationCutoffMinutes: 0,
    sessionReplayWindowHours: null,
    vendor: { timezone: "Asia/Taipei" },
    video: { ...runtimeReadyContent.video, durationSec: 1_800 },
  };
  const fixedTx = tx as typeof tx & { formSubmission?: { findFirst: ReturnType<typeof vi.fn> }; liveSession?: { findMany: ReturnType<typeof vi.fn> } };

  beforeEach(() => {
    fixedTx.formSubmission = { findFirst: vi.fn().mockResolvedValue(null) };
    // The public schedule: one session that started 5 minutes ago (playing, 30-minute video).
    fixedTx.liveSession = { findMany: vi.fn().mockResolvedValue([{ id: "fixed-session-1", startAt: new Date(now.getTime() - 5 * 60_000), capacity: null, registeredCount: 1, status: "open" }]) };
    reconcileLive.findFirst.mockResolvedValue(fixedLive);
    tx.live.findFirst.mockResolvedValue({ ...fixedLive, quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 } });
  });

  afterEach(() => {
    delete fixedTx.formSubmission;
    delete fixedTx.liveSession;
  });

  it("returns the id of the fixed session the viewer was admitted to, playing", async () => {
    const result = await admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now });
    expect(result).toMatchObject({ runtimeState: "playing", fixedSessionId: "fixed-session-1" });
    expect(fixedTx.liveSession!.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", liveId: "live-1" }) }));
  });

  it("returns null for every other kind of Live", async () => {
    // The default fixture: a real live stream that is live.
    reconcileLive.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", ...runtimeReadyContent });
    tx.live.findFirst.mockResolvedValue({ id: "live-1", vendorId: "vendor-1", quotaPolicy: { version: 1, affiliateMode: "enabled", maxConcurrentViewers: 2, stopWhenCreditsBelow: 100 }, ...runtimeReadyContent });
    await expect(admitLiveViewer(db, { vendorId: "vendor-1", liveId: "live-1", now })).resolves.toMatchObject({ runtimeState: "playing", fixedSessionId: null });
    expect(fixedTx.liveSession!.findMany).not.toHaveBeenCalled();
  });
});

describe("per-Live admission cookie (A7-06, A10-03)", () => {
  const tokenOne = "A".repeat(43);
  const tokenTwo = "B".repeat(43);
  const legacy = "C".repeat(43);
  /** The pre-A7-06 cookie every Live shared; no code writes it since #799. */
  const LEGACY_SHARED_COOKIE = "celebratedeal_live_viewer";
  const requestWith = (cookie: string) => new Request("https://app.example.test/api/x", { headers: { cookie } });

  it("names a different cookie for every Live, none equal to the old shared cookie", () => {
    expect(liveViewerSessionCookieName("live-1")).not.toBe(liveViewerSessionCookieName("live-2"));
    expect(liveViewerSessionCookieName("live-1")).not.toBe(LEGACY_SHARED_COOKIE);
    expect(liveViewerSessionCookieName("live-1")).toMatch(/^celebratedeal_live_viewer_[0-9a-f]{24}$/u);
  });

  it("reads each Live's own token when two Lives are open in one browser", () => {
    const request = requestWith(`${liveViewerSessionCookieName("live-1")}=${tokenOne}; ${liveViewerSessionCookieName("live-2")}=${tokenTwo}`);
    expect(liveViewerTokenFromRequest(request, "live-1")).toBe(tokenOne);
    expect(liveViewerTokenFromRequest(request, "live-2")).toBe(tokenTwo);
    expect(liveViewerTokenFromRequest(request, "live-3")).toBeNull();
  });

  it("no longer reads the old shared cookie (A10-03)", () => {
    expect(liveViewerTokenFromRequest(requestWith(`${LEGACY_SHARED_COOKIE}=${legacy}`), "live-1")).toBeNull();
    const both = requestWith(`${LEGACY_SHARED_COOKIE}=${legacy}; ${liveViewerSessionCookieName("live-1")}=${tokenOne}`);
    expect(liveViewerTokenFromRequest(both, "live-1")).toBe(tokenOne);
    expect(liveViewerTokenFromRequest(both, "live-2")).toBeNull();
  });

  it("ignores a malformed per-Live cookie without falling back to the old shared one", () => {
    const request = requestWith(`${liveViewerSessionCookieName("live-1")}=short; ${LEGACY_SHARED_COOKIE}=${legacy}`);
    expect(liveViewerTokenFromRequest(request, "live-1")).toBeNull();
    expect(liveViewerTokenFromRequest(requestWith(`${liveViewerSessionCookieName("live-1")}=short`), "live-1")).toBeNull();
  });

  it("never takes another Live's cookie for this Live", () => {
    expect(liveViewerTokenFromRequest(requestWith(`${liveViewerSessionCookieName("live-2")}=${tokenTwo}`), "live-1")).toBeNull();
  });
});

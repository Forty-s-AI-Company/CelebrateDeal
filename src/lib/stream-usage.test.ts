import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  liveFindFirst: vi.fn(),
  entryFindUnique: vi.fn(),
  entryCreate: vi.fn(),
  ledgerAggregate: vi.fn(),
  streamUsageAllocationGroupBy: vi.fn(),
  usageLimitFindUnique: vi.fn(),
  alertUpsert: vi.fn(),
  alertUpdateMany: vi.fn(),
  transaction: vi.fn(),
  resolveTeamFunnelAttribution: vi.fn(),
  reserveVendorStreamSeconds: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    live: { findFirst: mocks.liveFindFirst },
    $transaction: mocks.transaction,
    streamUsageLedgerEntry: {
      findUnique: mocks.entryFindUnique,
      create: mocks.entryCreate,
      aggregate: mocks.ledgerAggregate,
      groupBy: mocks.streamUsageAllocationGroupBy,
    },
    streamUsageAllocationEntry: { groupBy: mocks.streamUsageAllocationGroupBy },
    vendorUsageLimit: { findUnique: mocks.usageLimitFindUnique },
    streamOperationsAlert: { upsert: mocks.alertUpsert, updateMany: mocks.alertUpdateMany },
  }),
}));
vi.mock("@/lib/team-funnel-attribution", () => ({
  resolveTeamFunnelAttribution: mocks.resolveTeamFunnelAttribution,
}));
vi.mock("@/lib/stream-usage-counter", () => ({
  reserveVendorStreamSeconds: mocks.reserveVendorStreamSeconds,
}));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

import {
  recordStreamUsageLedgerEntry,
  streamUsageRetryDelayMs,
  STREAM_USAGE_MAX_ATTEMPTS,
  StreamUsageValidationError,
} from "@/lib/stream-usage";

const capturedAt = new Date("2026-07-15T12:34:56.000Z");
const directInput = {
  vendorId: "vendor-1",
  liveId: "live-1",
  eventId: "00000000-0000-4000-8000-000000000001",
  watchSeconds: 45,
  capturedAt,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.liveFindFirst.mockResolvedValue({ id: "live-1", teamId: null, seminarOwnerMembershipId: null, quotaPolicy: null });
  mocks.entryFindUnique.mockResolvedValue(null);
  mocks.entryCreate.mockResolvedValue({ id: "usage-1", source: "DIRECT_PLAYBACK" });
  mocks.ledgerAggregate.mockResolvedValue({ _sum: { watchSeconds: 0 } });
  mocks.streamUsageAllocationGroupBy.mockResolvedValue([]);
  mocks.usageLimitFindUnique.mockResolvedValue(null);
  mocks.alertUpsert.mockResolvedValue({ id: "alert-1" });
  mocks.alertUpdateMany.mockResolvedValue({ count: 0 });
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    streamUsageLedgerEntry: {
      findUnique: mocks.entryFindUnique,
      create: mocks.entryCreate,
      aggregate: mocks.ledgerAggregate,
      groupBy: mocks.streamUsageAllocationGroupBy,
    },
    streamUsageAllocationEntry: { groupBy: mocks.streamUsageAllocationGroupBy },
    vendorUsageLimit: { findUnique: mocks.usageLimitFindUnique },
    streamOperationsAlert: { upsert: mocks.alertUpsert, updateMany: mocks.alertUpdateMany },
  }));
  mocks.resolveTeamFunnelAttribution.mockResolvedValue(null);
  mocks.reserveVendorStreamSeconds.mockImplementation(async (_tx: unknown, input: { seconds: number }) => ({
    admitted: true,
    previousSeconds: 0,
    totalSeconds: input.seconds,
  }));
});

describe("recordStreamUsageLedgerEntry", () => {
  it("rejects refunded permission even when zero means unlimited, before any ledger write", async () => {
    mocks.usageLimitFindUnique.mockResolvedValue({ entitlementStatus: "revoked", streamMinutesLimit: 0 });
    await expect(recordStreamUsageLedgerEntry(directInput)).rejects.toMatchObject({ name: "StreamQuotaExceededError" });
    expect(mocks.entryCreate).not.toHaveBeenCalled();
  });
  it("rejects invalid event identity and duration before database access", async () => {
    await expect(recordStreamUsageLedgerEntry({ ...directInput, eventId: "not-an-uuid" })).rejects.toMatchObject({
      code: "invalid_event",
    });
    await expect(recordStreamUsageLedgerEntry({ ...directInput, watchSeconds: 61 })).rejects.toMatchObject({
      code: "invalid_duration",
    });
    expect(mocks.liveFindFirst).not.toHaveBeenCalled();
  });

  it("rejects a heartbeat that would exceed the included stream-minute quota", async () => {
    mocks.usageLimitFindUnique.mockResolvedValueOnce({
      streamMinutesLimit: 1,
      streamMinutesUsed: 0,
      resetAt: new Date("2026-08-01T00:00:00.000Z"),
    });
    mocks.reserveVendorStreamSeconds.mockResolvedValueOnce({ admitted: false });

    await expect(recordStreamUsageLedgerEntry({ ...directInput, watchSeconds: 45 }))
      .rejects.toMatchObject({ code: "stream_minutes_exhausted", name: "StreamQuotaExceededError" });

    expect(mocks.reserveVendorStreamSeconds).toHaveBeenCalledWith(expect.anything(), {
      vendorId: "vendor-1",
      monthKey: "2026-07",
      seconds: 45,
      limitSeconds: 60,
      floorSeconds: 0,
      seedExcludingEventId: directInput.eventId,
    });
    // A13-07: without scoped quotas the ledger row is written first in the
    // same transaction; the refused reservation throws, which rolls it back
    // (stream-usage-counter.db.test.ts checks the rollback on PostgreSQL).
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.entryCreate).toHaveBeenCalledTimes(1);
  });

  it("takes the vendor-month counter lock last when no member or page quota applies (A13-07)", async () => {
    await recordStreamUsageLedgerEntry(directInput);

    const [createOrder] = mocks.entryCreate.mock.invocationCallOrder;
    const [reserveOrder] = mocks.reserveVendorStreamSeconds.mock.invocationCallOrder;
    expect(createOrder).toBeLessThan(reserveOrder!);
  });

  it("reads the Live, a replay and the plan limits before the write transaction, at once (A13-07)", async () => {
    const pending: Array<() => void> = [];
    const deferred = <T,>(value: T) => new Promise<T>((resolve) => pending.push(() => resolve(value)));
    mocks.liveFindFirst.mockImplementationOnce(() => deferred({ id: "live-1", teamId: null, seminarOwnerMembershipId: null, quotaPolicy: null }));
    mocks.entryFindUnique.mockImplementationOnce(() => deferred(null));
    mocks.usageLimitFindUnique.mockImplementationOnce(() => deferred(null));

    const recorded = recordStreamUsageLedgerEntry(directInput);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(mocks.transaction).not.toHaveBeenCalled();
    pending.forEach((resolve) => resolve());

    await expect(recorded).resolves.toMatchObject({ duplicate: false });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("keeps an unexpired legacy minute counter as the reservation floor and counts unlimited vendors", async () => {
    mocks.usageLimitFindUnique.mockResolvedValueOnce({
      streamMinutesLimit: 10,
      streamMinutesUsed: 3,
      resetAt: new Date("2026-08-01T00:00:00.000Z"),
    });
    await recordStreamUsageLedgerEntry(directInput);
    expect(mocks.reserveVendorStreamSeconds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      limitSeconds: 600,
      floorSeconds: 180,
    }));

    mocks.usageLimitFindUnique.mockResolvedValueOnce(null);
    await recordStreamUsageLedgerEntry({ ...directInput, eventId: "00000000-0000-4000-8000-000000000002" });
    expect(mocks.reserveVendorStreamSeconds).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      limitSeconds: null,
      floorSeconds: 0,
    }));
    expect(mocks.alertUpsert).not.toHaveBeenCalled();
  });

  it("opens one persistent warning after a successful heartbeat reaches 80% of a finite vendor quota", async () => {
    mocks.usageLimitFindUnique.mockResolvedValueOnce({
      streamMinutesLimit: 10,
      streamMinutesUsed: 0,
      resetAt: new Date("2026-08-01T00:00:00.000Z"),
    });
    mocks.reserveVendorStreamSeconds.mockResolvedValueOnce({ admitted: true, previousSeconds: 435, totalSeconds: 480 });

    await recordStreamUsageLedgerEntry(directInput);

    expect(mocks.alertUpsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupKey: "stream-quota-warning:vendor-1:2026-07" },
      create: expect.objectContaining({
        type: "QUOTA_WARNING",
        severity: "WARNING",
        message: "串流分鐘用量已達方案額度 80%，請留意剩餘可用時數。",
        metadata: { usedSeconds: 480, limitSeconds: 600 },
      }),
    }));
    expect(mocks.alertUpdateMany).not.toHaveBeenCalled();
  });

  it("opens exhausted and resolves a prior warning when a successful heartbeat reaches the quota", async () => {
    mocks.usageLimitFindUnique.mockResolvedValueOnce({
      streamMinutesLimit: 2,
      streamMinutesUsed: 0,
      resetAt: new Date("2026-08-01T00:00:00.000Z"),
    });
    mocks.reserveVendorStreamSeconds.mockResolvedValueOnce({ admitted: true, previousSeconds: 75, totalSeconds: 120 });

    await recordStreamUsageLedgerEntry(directInput);

    expect(mocks.alertUpsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupKey: "stream-quota-exhausted:vendor-1:2026-07" },
      create: expect.objectContaining({
        type: "QUOTA_EXHAUSTED",
        severity: "CRITICAL",
        message: "串流分鐘方案額度已用盡，新的播放心跳將依額度規則拒絕。",
        metadata: { usedSeconds: 120, limitSeconds: 120 },
      }),
    }));
    expect(mocks.alertUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { dedupKey: "stream-quota-warning:vendor-1:2026-07", status: { in: ["OPEN", "ACKNOWLEDGED"] } },
      data: expect.objectContaining({ status: "RESOLVED" }),
    }));
  });

  it("rejects a heartbeat that crosses a configured member allocation quota", async () => {
    mocks.liveFindFirst.mockResolvedValueOnce({
      id: "live-1",
      teamId: "team-1",
      seminarOwnerMembershipId: "owner-1",
      quotaPolicy: {
        usageAttributionMode: "PROMOTER",
        memberQuotas: [{ teamId: "team-1", membershipId: "member-1", includedMinutes: 1 }],
      },
    });
    mocks.resolveTeamFunnelAttribution.mockResolvedValueOnce({
      sourcePageId: "page-1",
      teamId: "team-1",
      templateVersionId: "version-1",
      promoterMembershipId: "member-1",
      contentOwnerMembershipId: "owner-1",
    });
    mocks.streamUsageAllocationGroupBy.mockResolvedValueOnce([{
      recipientTeamId: "team-1",
      recipientMembershipId: "member-1",
      _sum: { allocatedWatchSeconds: 30 },
    }]);

    await expect(recordStreamUsageLedgerEntry({ ...directInput, sourcePageSlug: "partner-page", watchSeconds: 31 }))
      .rejects.toMatchObject({ code: "stream_minutes_exhausted" });
    // A scoped quota keeps the order reserve, check, write: the counter lock serializes the check.
    expect(mocks.reserveVendorStreamSeconds).toHaveBeenCalledTimes(1);
    expect(mocks.entryCreate).not.toHaveBeenCalled();
  });

  it("rejects a heartbeat that crosses a configured page quota", async () => {
    mocks.liveFindFirst.mockResolvedValueOnce({
      id: "live-1",
      teamId: "team-1",
      seminarOwnerMembershipId: "owner-1",
      quotaPolicy: {
        usageAttributionMode: "PROMOTER",
        pageQuotas: [{ pageId: "page-1", includedMinutes: 1 }],
      },
    });
    mocks.resolveTeamFunnelAttribution.mockResolvedValueOnce({
      sourcePageId: "page-1",
      teamId: "team-1",
      templateVersionId: "version-1",
      promoterMembershipId: "member-1",
      contentOwnerMembershipId: "owner-1",
    });
    mocks.ledgerAggregate.mockResolvedValueOnce({ _sum: { watchSeconds: 30 } });

    await expect(recordStreamUsageLedgerEntry({ ...directInput, sourcePageSlug: "partner-page", watchSeconds: 31 }))
      .rejects.toMatchObject({ code: "stream_minutes_exhausted" });
    // A scoped quota keeps the order reserve, check, write: the counter lock serializes the check.
    expect(mocks.reserveVendorStreamSeconds).toHaveBeenCalledTimes(1);
    expect(mocks.entryCreate).not.toHaveBeenCalled();
  });

  it("stores direct playback with a server-captured month and no visitor identity", async () => {
    await expect(recordStreamUsageLedgerEntry(directInput)).resolves.toEqual({
      duplicate: false,
      entryId: "usage-1",
      source: "DIRECT_PLAYBACK",
    });

    expect(mocks.entryCreate).toHaveBeenCalledWith({
      data: {
        vendorId: "vendor-1",
        liveId: "live-1",
        sourcePageId: null,
        teamId: null,
        templateVersionId: null,
        promoterMembershipId: null,
        contentOwnerMembershipId: null,
        eventId: directInput.eventId,
        monthKey: "2026-07",
        watchSeconds: 45,
        source: "DIRECT_PLAYBACK",
        policyVersion: 2,
        attributionMode: "PROMOTER",
        capturedAt,
        allocations: {
          create: [{
            liveId: "live-1",
            monthKey: "2026-07",
            recipientKey: "UNATTRIBUTED",
            recipientType: "UNATTRIBUTED",
            recipientTeamId: null,
            recipientMembershipId: null,
            allocationBps: 10_000,
            allocatedWatchSeconds: 45,
            policyVersion: 2,
            attributionMode: "PROMOTER",
          }],
        },
      },
      select: { id: true, source: true },
    });
  });

  it("persists the immutable Team Funnel attribution snapshot", async () => {
    mocks.resolveTeamFunnelAttribution.mockResolvedValueOnce({
      sourcePageId: "page-1",
      teamId: "team-1",
      templateVersionId: "version-1",
      promoterMembershipId: "promoter-1",
      contentOwnerMembershipId: "owner-1",
    });

    await recordStreamUsageLedgerEntry({ ...directInput, sourcePageSlug: "Partner-Page" });

    expect(mocks.resolveTeamFunnelAttribution).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      liveId: "live-1",
      sourcePageSlug: "partner-page",
      referral: null,
      now: capturedAt,
    });
    expect(mocks.entryCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        source: "TEAM_FUNNEL_PAGE",
        sourcePageId: "page-1",
        teamId: "team-1",
        templateVersionId: "version-1",
        promoterMembershipId: "promoter-1",
        contentOwnerMembershipId: "owner-1",
        policyVersion: 2,
        attributionMode: "PROMOTER",
        allocations: {
          create: [expect.objectContaining({
            recipientKey: "MEMBERSHIP:team-1:promoter-1",
            recipientMembershipId: "promoter-1",
            allocationBps: 10_000,
            allocatedWatchSeconds: 45,
          })],
        },
      }),
    }));
  });

  it("persists a dedicated Live share attribution without requiring a source-page slug", async () => {
    mocks.resolveTeamFunnelAttribution.mockResolvedValueOnce({
      sourcePageId: "page-a",
      teamId: "team-1",
      templateVersionId: "version-a",
      promoterMembershipId: "member-b",
      contentOwnerMembershipId: "member-a",
    });

    await recordStreamUsageLedgerEntry({ ...directInput, liveShareCode: "tls1.share-code" });

    expect(mocks.resolveTeamFunnelAttribution).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      liveId: "live-1",
      sourcePageSlug: null,
      liveShareCode: "tls1.share-code",
      referral: null,
      now: capturedAt,
    });
    expect(mocks.entryCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        source: "TEAM_FUNNEL_LIVE_SHARE",
        promoterMembershipId: "member-b",
        contentOwnerMembershipId: "member-a",
      }),
    }));
  });

  it("replays the same immutable event and rejects payload drift", async () => {
    mocks.entryFindUnique.mockResolvedValueOnce({
      id: "usage-1",
      vendorId: "vendor-1",
      liveId: "live-1",
      sourcePageId: null,
      teamId: null,
      templateVersionId: null,
      promoterMembershipId: null,
      contentOwnerMembershipId: null,
      eventId: directInput.eventId,
      monthKey: "2026-07",
      watchSeconds: 45,
      source: "DIRECT_PLAYBACK",
      policyVersion: 2,
      attributionMode: "PROMOTER",
    });

    await expect(recordStreamUsageLedgerEntry(directInput)).resolves.toEqual({
      duplicate: true,
      entryId: "usage-1",
      source: "DIRECT_PLAYBACK",
    });
    expect(mocks.entryCreate).not.toHaveBeenCalled();
    // A13-07: a replay is answered from the read, without a write transaction.
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.reserveVendorStreamSeconds).not.toHaveBeenCalled();
    expect(mocks.alertUpsert).not.toHaveBeenCalled();
    expect(mocks.alertUpdateMany).not.toHaveBeenCalled();

    mocks.entryFindUnique.mockResolvedValueOnce({
      id: "usage-1",
      vendorId: "vendor-1",
      liveId: "live-1",
      sourcePageId: null,
      teamId: null,
      templateVersionId: null,
      promoterMembershipId: null,
      contentOwnerMembershipId: null,
      eventId: directInput.eventId,
      monthKey: "2026-07",
      watchSeconds: 30,
      source: "DIRECT_PLAYBACK",
      policyVersion: 2,
      attributionMode: "PROMOTER",
    });

    await expect(recordStreamUsageLedgerEntry(directInput)).rejects.toMatchObject({
      code: "event_conflict",
    });
  });

  it("fails closed when a source page is not currently attributable", async () => {
    mocks.resolveTeamFunnelAttribution.mockResolvedValueOnce(null);

    await expect(recordStreamUsageLedgerEntry({ ...directInput, sourcePageSlug: "missing-page" }))
      .rejects.toBeInstanceOf(StreamUsageValidationError);
    await expect(recordStreamUsageLedgerEntry({ ...directInput, sourcePageSlug: "missing-page" }))
      .rejects.toMatchObject({ code: "source_page_not_found" });
    expect(mocks.entryCreate).not.toHaveBeenCalled();
  });

  it("treats a concurrent unique insert with the same immutable payload as a duplicate", async () => {
    mocks.transaction.mockRejectedValueOnce({ code: "P2002" });
    mocks.entryFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "usage-concurrent",
      vendorId: "vendor-1",
      liveId: "live-1",
      sourcePageId: null,
      teamId: null,
      templateVersionId: null,
      promoterMembershipId: null,
      contentOwnerMembershipId: null,
      eventId: directInput.eventId,
      monthKey: "2026-07",
      watchSeconds: 45,
      source: "DIRECT_PLAYBACK",
      policyVersion: 2,
      attributionMode: "PROMOTER",
    });

    await expect(recordStreamUsageLedgerEntry(directInput)).resolves.toEqual({
      duplicate: true,
      entryId: "usage-concurrent",
      source: "DIRECT_PLAYBACK",
    });
  });

  it("runs in explicit READ COMMITTED with bounded lock-wait limits", async () => {
    await recordStreamUsageLedgerEntry(directInput);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 10_000 });
  });

  it("maps a transaction start or lock-wait timeout (P2028) to retryable usage_busy without retrying", async () => {
    mocks.transaction.mockRejectedValueOnce({ code: "P2028" });
    await expect(recordStreamUsageLedgerEntry(directInput)).rejects.toMatchObject({ code: "usage_busy" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("writes quota alerts only when a heartbeat crosses the 80% or 100% threshold", async () => {
    const limit = { streamMinutesLimit: 10, streamMinutesUsed: 0, resetAt: new Date("2026-08-01T00:00:00.000Z") };
    mocks.usageLimitFindUnique.mockResolvedValue(limit);
    mocks.reserveVendorStreamSeconds.mockResolvedValueOnce({ admitted: true, previousSeconds: 490, totalSeconds: 535 });
    await recordStreamUsageLedgerEntry(directInput);
    expect(mocks.alertUpsert).not.toHaveBeenCalled();

    mocks.reserveVendorStreamSeconds.mockResolvedValueOnce({ admitted: true, previousSeconds: 555, totalSeconds: 600 });
    await recordStreamUsageLedgerEntry({ ...directInput, eventId: "00000000-0000-4000-8000-000000000009" });
    expect(mocks.alertUpsert).toHaveBeenCalledOnce();
    expect(mocks.alertUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { dedupKey: "stream-quota-exhausted:vendor-1:2026-07" } }));
  });

  it("retries a write conflict or deadlock instead of reporting quota exhaustion", async () => {
    mocks.transaction
      .mockRejectedValueOnce({ code: "P2034" })
      .mockRejectedValueOnce({ code: "P2010", meta: { code: "40P01" } });

    await expect(recordStreamUsageLedgerEntry(directInput)).resolves.toEqual({
      duplicate: false,
      entryId: "usage-1",
      source: "DIRECT_PLAYBACK",
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(3);
  });

  it("reports a persistent conflict as retryable usage_busy, never stream_minutes_exhausted", async () => {
    mocks.transaction.mockRejectedValue({ code: "P2034" });

    const error = await recordStreamUsageLedgerEntry(directInput).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StreamUsageValidationError);
    expect(error).toMatchObject({ code: "usage_busy" });
    expect(mocks.transaction).toHaveBeenCalledTimes(STREAM_USAGE_MAX_ATTEMPTS);
    expect(mocks.entryCreate).not.toHaveBeenCalled();
  });

  it("does not retry an unrelated raw-query failure", async () => {
    mocks.transaction.mockRejectedValueOnce({ code: "P2010", meta: { code: "23514" } });
    await expect(recordStreamUsageLedgerEntry(directInput)).rejects.toMatchObject({ code: "P2010" });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("bounds the conflict retry backoff", () => {
    expect(streamUsageRetryDelayMs(1, 0)).toBe(15);
    expect(streamUsageRetryDelayMs(2, 25)).toBe(55);
    expect(streamUsageRetryDelayMs(99, 999)).toBe(55);
    expect(streamUsageRetryDelayMs(Number.NaN, -1)).toBe(15);
  });

  it("rejects a concurrent unique insert when the winning payload drifted", async () => {
    mocks.transaction.mockRejectedValueOnce({ code: "P2002" });
    mocks.entryFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "usage-concurrent",
      vendorId: "vendor-1",
      liveId: "live-1",
      sourcePageId: null,
      teamId: null,
      templateVersionId: null,
      promoterMembershipId: null,
      contentOwnerMembershipId: null,
      eventId: directInput.eventId,
      monthKey: "2026-07",
      watchSeconds: 30,
      source: "DIRECT_PLAYBACK",
      policyVersion: 2,
      attributionMode: "PROMOTER",
    });

    await expect(recordStreamUsageLedgerEntry(directInput)).rejects.toMatchObject({
      code: "event_conflict",
    });
  });
});

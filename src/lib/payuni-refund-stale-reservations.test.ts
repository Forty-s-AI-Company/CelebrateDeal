import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import { alertStalePayUniRefundReservations } from "@/lib/payuni-refund-stale-reservations";

const NOW = new Date("2026-12-08T12:00:00.000Z");

function fakeDb(ids: string[], recordedEventIds: string[] = []) {
  const mocksDb = {
    refundRecord: { findMany: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))) },
    webhookEvent: { findMany: vi.fn().mockResolvedValue(recordedEventIds.map((eventId) => ({ eventId }))) },
  };
  return { mocksDb, db: mocksDb as never };
}

beforeEach(() => {
  mocks.captureOperationalError.mockReset();
});

describe("alertStalePayUniRefundReservations (A8-03 recheck r-2)", () => {
  it("reads only pending request reservations aged 30 to 45 minutes, bounded", async () => {
    const { mocksDb, db } = fakeDb([]);

    await expect(alertStalePayUniRefundReservations({ db, now: NOW })).resolves.toEqual({ alerted: 0 });

    expect(mocksDb.refundRecord.findMany).toHaveBeenCalledWith({
      where: {
        status: "pending",
        providerEventId: { startsWith: "request:" },
        createdAt: { gte: new Date("2026-12-08T11:15:00.000Z"), lt: new Date("2026-12-08T11:30:00.000Z") },
      },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: { id: true },
    });
    expect(mocksDb.webhookEvent.findMany).not.toHaveBeenCalled();
    expect(mocks.captureOperationalError).not.toHaveBeenCalled();
  });

  it("skips reservations already on the A8 queue and never throws when the alert transport fails", async () => {
    const { db } = fakeDb(["clstale00000000000000001", "clstale00000000000000002"], ["manual:refund-completion:clstale00000000000000002"]);
    mocks.captureOperationalError.mockImplementation(() => { throw new Error("synthetic alert outage"); });

    await expect(alertStalePayUniRefundReservations({ db, now: NOW })).resolves.toEqual({ alerted: 0 });

    expect(mocks.captureOperationalError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), expect.objectContaining({
      refundRecordId: "clstale00000000000000001",
      status: "result_unknown",
    }), expect.anything());
  });
});

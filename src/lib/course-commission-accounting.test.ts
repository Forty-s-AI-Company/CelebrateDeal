import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendCourseCommissionLedgerEntry,
  appendCourseDisputeLedgerEntry,
  buildCourseCommissionLedgerDeduplicationKey,
  courseCommissionLedgerBalance,
} from "@/lib/course-commission-accounting";

const PAID_AT = new Date("2026-08-07T00:00:00.000Z");

function ledgerClient({ lockedMonths = [], paymentMonth = null }: { lockedMonths?: string[]; paymentMonth?: string | null } = {}) {
  const rows: Array<Record<string, unknown>> = [];
  return {
    rows,
    settlement: { findMany: async () => lockedMonths.map((monthKey) => ({ monthKey })) },
    courseCommissionAllocation: { findUniqueOrThrow: async () => ({ paymentTransaction: { occurredAt: PAID_AT, settlementMonthKey: paymentMonth } }) },
    courseCommissionLedgerEntry: {
      aggregate: async ({ where }: { where: { vendorId: string; courseCommissionAllocationId: string } }) => ({
        _sum: {
          amountCents: rows
            .filter((row) => row.vendorId === where.vendorId && row.courseCommissionAllocationId === where.courseCommissionAllocationId)
            .reduce((sum, row) => sum + Number(row.amountCents), 0),
        },
      }),
      findUnique: async ({ where }: { where: { vendorId_deduplicationKey: { vendorId: string; deduplicationKey: string } } }) => rows.find(
        (row) => row.vendorId === where.vendorId_deduplicationKey.vendorId && row.deduplicationKey === where.vendorId_deduplicationKey.deduplicationKey,
      ) ?? null,
      findMany: async ({ where }: { where: { vendorId: string; courseCommissionAllocationId: string; disputeCaseId: string } }) => rows.filter(
        (row) => row.vendorId === where.vendorId
          && row.courseCommissionAllocationId === where.courseCommissionAllocationId
          && row.disputeCaseId === where.disputeCaseId,
      ),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `ledger-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      },
    },
  };
}

describe("course commission accounting ledger", () => {
  it("uses an allocation-scoped, hashed idempotency key", () => {
    expect(buildCourseCommissionLedgerDeduplicationKey({
      allocationId: "allocation-a",
      entryType: "accrual",
      providerName: "DEMO",
      eventIdentity: "event-a",
    })).toMatch(/^course-commission-ledger:v1\|sha256:[a-f0-9]{64}$/);
  });

  it("deduplicates an accrual and rejects an inconsistent retry", async () => {
    const client = ledgerClient();
    const input = {
      vendorId: "vendor-a",
      courseCommissionAllocationId: "allocation-a",
      entryType: "accrual" as const,
      providerName: "demo",
      eventIdentity: "event-paid-a",
      amountCents: 8_000,
      occurredAt: new Date("2026-08-07T00:00:00.000Z"),
    };
    const first = await appendCourseCommissionLedgerEntry(client as never, input);
    const retry = await appendCourseCommissionLedgerEntry(client as never, input);
    expect(retry).toEqual(first);
    await expect(appendCourseCommissionLedgerEntry(client as never, { ...input, amountCents: 7_000 })).rejects.toThrow(/不可變身分/);
    await expect(courseCommissionLedgerBalance(client as never, "vendor-a", "allocation-a")).resolves.toBe(8_000);
  });

  it("requires an opened dispute before a loss can reverse the balance", async () => {
    const client = ledgerClient();
    await appendCourseCommissionLedgerEntry(client as never, {
      vendorId: "vendor-a",
      courseCommissionAllocationId: "allocation-a",
      entryType: "accrual",
      providerName: "demo",
      eventIdentity: "event-paid-a",
      amountCents: 8_000,
      occurredAt: new Date("2026-08-07T00:00:00.000Z"),
    });
    await expect(appendCourseDisputeLedgerEntry(client as never, {
      vendorId: "vendor-a",
      courseCommissionAllocationId: "allocation-a",
      entryType: "dispute_lost",
      providerName: "demo",
      eventIdentity: "event-dispute-lost-a",
      disputeCaseId: "case-a",
      occurredAt: new Date("2026-08-07T00:00:00.000Z"),
    })).rejects.toThrow(/opened/);
    await appendCourseDisputeLedgerEntry(client as never, {
      vendorId: "vendor-a",
      courseCommissionAllocationId: "allocation-a",
      entryType: "dispute_opened",
      providerName: "demo",
      eventIdentity: "event-dispute-opened-a",
      disputeCaseId: "case-a",
      occurredAt: new Date("2026-08-07T00:00:00.000Z"),
    });
    await appendCourseDisputeLedgerEntry(client as never, {
      vendorId: "vendor-a",
      courseCommissionAllocationId: "allocation-a",
      entryType: "dispute_lost",
      providerName: "demo",
      eventIdentity: "event-dispute-lost-a",
      disputeCaseId: "case-a",
      occurredAt: new Date("2026-08-07T00:00:00.000Z"),
    });
    await expect(courseCommissionLedgerBalance(client as never, "vendor-a", "allocation-a")).resolves.toBe(0);
  });

  const accrual = { vendorId: "vendor-a", courseCommissionAllocationId: "allocation-a", entryType: "accrual" as const, providerName: "demo", eventIdentity: "paid", amountCents: 8_000, occurredAt: PAID_AT };
  const disputeOf = (entryType: "dispute_opened" | "dispute_lost") => ({
    vendorId: "vendor-a", courseCommissionAllocationId: "allocation-a", entryType, providerName: "demo", eventIdentity: entryType, disputeCaseId: "case-a", occurredAt: PAID_AT,
  });

  describe("settlement month (A22-06)", () => {
    afterEach(() => { vi.useRealTimers(); });

    it.each([
      ["the payment's own month", {}, null],
      ["the month a late payment is settled in", { paymentMonth: "2026-09", lockedMonths: ["2026-08"] }, null],
      ["the next open month when the payment's month is locked", { lockedMonths: ["2026-08", "2026-09"] }, "2026-10"],
    ])("books an accrual into %s", async (_label, options, settlementMonthKey) => {
      const client = ledgerClient(options);
      await appendCourseCommissionLedgerEntry(client as never, accrual);
      expect(client.rows[0]).toMatchObject({ settlementMonthKey });
    });

    it("books a reversal into the first open month of the server clock, and a refund into the month of its record", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-02T00:00:00.000Z") });
      const client = ledgerClient({ lockedMonths: ["2026-10"] });
      await appendCourseCommissionLedgerEntry(client as never, accrual);
      await appendCourseCommissionLedgerEntry(client as never, { ...accrual, entryType: "refund", eventIdentity: "refund", amountCents: -1_000, settlementMonthKey: "2026-12" });
      await appendCourseDisputeLedgerEntry(client as never, disputeOf("dispute_opened"));
      await appendCourseDisputeLedgerEntry(client as never, disputeOf("dispute_lost"));
      expect(client.rows.slice(1).map((row) => [row.entryType, row.amountCents, row.settlementMonthKey])).toEqual([
        ["refund", -1_000, "2026-12"], ["dispute_opened", 0, null], ["dispute_lost", -7_000, "2026-11"],
      ]);
    });
  });

  it("still records a lost dispute when nothing is left to reverse (A22-06)", async () => {
    const client = ledgerClient();
    await appendCourseDisputeLedgerEntry(client as never, disputeOf("dispute_opened"));
    await expect(appendCourseDisputeLedgerEntry(client as never, disputeOf("dispute_lost"))).resolves.toMatchObject({ amountCents: 0 });
  });
});

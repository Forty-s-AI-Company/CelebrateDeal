import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  auditLogFindMany: vi.fn(),
  queryRaw: vi.fn(),
  payoutBatchUpdate: vi.fn(),
  requireFinanceAdmin: vi.fn(),
  writeAuditLog: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: (url: string): never => { throw new Error(`redirect:${url}`); } }));
vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    $transaction: (run: (tx: unknown) => unknown) => run({
      $queryRaw: mocks.queryRaw,
      payoutBatch: { findUnique: mocks.findUnique, update: mocks.payoutBatchUpdate },
      auditLog: { findMany: mocks.auditLogFindMany },
    }),
  }),
}));
vi.mock("@/lib/audit", () => ({
  auditSnapshot: (value: unknown) => value,
  writeAuditLogInTransaction: (_tx: unknown, input: unknown) => mocks.writeAuditLog(input),
}));

import { planPayoutTransfer } from "@/lib/payout-transfer-file";
import { GET } from "./route";

const batch = {
  id: "batch-1",
  batchNumber: "PAYOUT-2026-07-001",
  items: [{
    id: "item-1",
    vendorId: "vendor-current",
    vendor: { name: "示範商家" },
    settlement: { monthKey: "2026-07" },
    bankCodeDisplay: "812",
    bankAccountDisplayNumber: "12345678901234",
    bankAccountDisplayName: "王小明",
    bankAccountEncrypted: null,
    payoutAmountCents: 12345,
    status: "retrying",
    outcomeReference: null,
    retryCount: 1,
    retriedAt: new Date("2026-07-03T00:00:00.000Z"),
    createdAt: new Date("2026-07-01T00:00:00.000Z"),
  }],
};
const seen = planPayoutTransfer(batch.id, batch.items, []).version;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ member: { id: "finance-1", role: "finance_admin" }, user: { id: "finance-1", mfaFactor: { id: "factor-finance-1" } }, session: { get mfaVerifiedAt() { return new Date(); } } });
  mocks.findUnique.mockResolvedValue(batch);
  mocks.auditLogFindMany.mockResolvedValue([]);
});

describe("/admin/billing/payouts/[id]/csv route", () => {
  it("authorizes and audits a finance-admin CSV download without exposing it to caches", async () => {
    const response = await GET(new Request(`https://app.example.test/admin/billing/payouts/batch-1/csv?seen=${seen}`), {
      params: Promise.resolve({ id: batch.id }),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const csv = new TextDecoder().decode(bytes);

    expect(mocks.requireFinanceAdmin).toHaveBeenCalledOnce();
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { id: batch.id },
      include: { items: { where: { status: { in: ["pending", "retrying"] } }, include: { vendor: true, settlement: true }, orderBy: { createdAt: "asc" } } },
    });
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="PAYOUT-2026-07-001.csv"');
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("pragma")).toBe("no-cache");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(csv).toBe(
      '"批次編號","商家","月結月份","銀行代碼","銀行帳號","戶名","出款金額","狀態","出款 reference"\n"PAYOUT-2026-07-001","示範商家","2026-07","812","12345678901234","王小明","123.45","retrying",""',
    );
    // The batch is locked before the earlier downloads are read.
    expect(mocks.queryRaw.mock.calls[0]![0].join("?")).toContain("FOR UPDATE");
    expect(mocks.queryRaw).toHaveBeenCalledBefore(mocks.auditLogFindMany);
    expect(mocks.payoutBatchUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).toHaveBeenCalledWith({
      actorId: "finance-1",
      actorLabel: "finance_admin",
      action: "download_payout_csv",
      targetType: "PayoutBatch",
      targetId: "batch-1",
      after: { batchNumber: "PAYOUT-2026-07-001", scope: "needed", itemCount: 1, items: [{ id: "item-1", attempt: 1 }], totalAmountCents: BigInt(12345), repeatConfirmed: false, repeatedItemIds: [] },
    });
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls, (_key, value) => (typeof value === "bigint" ? value.toString() : value))).not.toContain("12345678901234");
  });

  it("sanitizes a persisted batch number before using it as a download filename", async () => {
    mocks.findUnique.mockResolvedValue({ ...batch, batchNumber: "PAYOUT\r\nunsafe/name" });

    const response = await GET(new Request(`https://app.example.test/admin/billing/payouts/batch-1/csv?seen=${seen}`), {
      params: Promise.resolve({ id: batch.id }),
    });

    expect(response.headers.get("content-disposition")).toBe('attachment; filename="PAYOUT__unsafe_name.csv"');
  });

  it("returns to the batch page without a file or an audit row when nothing is left to transfer (A21-04)", async () => {
    mocks.findUnique.mockResolvedValue({ ...batch, items: [] });

    await expect(GET(new Request(`https://app.example.test/admin/billing/payouts/batch-1/csv?seen=${seen}`), {
      params: Promise.resolve({ id: batch.id }),
    })).rejects.toThrow(/^redirect:\/admin\/billing\/payouts\?error=nothing_to_transfer&batch=batch-1$/u);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("gives no empty file when every waiting item is already in an earlier file (A21-04)", async () => {
    const download = { id: "audit-1", actorId: "finance-2", createdAt: new Date("2026-07-04T00:00:00.000Z"), after: { items: [{ id: "item-1", attempt: 1 }] } };
    mocks.auditLogFindMany.mockResolvedValue([download]);
    // The operator's page already shows that download: there is nothing new to pay.
    const current = planPayoutTransfer(batch.id, batch.items, [download]);
    expect(current.needed).toEqual([]);

    await expect(GET(new Request(`https://app.example.test/admin/billing/payouts/batch-1/csv?seen=${current.version}`), {
      params: Promise.resolve({ id: batch.id }),
    })).rejects.toThrow(/^redirect:\/admin\/billing\/payouts\?error=already_downloaded&batch=batch-1$/u);
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });

  it("does not query or mutate a batch when finance-admin authorization is denied", async () => {
    const denied = new Error("Forbidden");
    mocks.requireFinanceAdmin.mockRejectedValue(denied);

    await expect(GET(new Request(`https://app.example.test/admin/billing/payouts/batch-1/csv?seen=${seen}`), {
      params: Promise.resolve({ id: batch.id }),
    })).rejects.toThrow(denied);

    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.payoutBatchUpdate).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
  });
});

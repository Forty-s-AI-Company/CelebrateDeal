import { randomUUID } from "node:crypto";
import type { AffiliateCommissionStatus } from "@prisma/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  ADMIN_COMMISSION_PAGE_SIZE,
  adminAffiliateCommissionsHref,
  adminVoidEventIdentity,
  canVoidAdminCommission,
  findVoidedCommission,
  listAdminAffiliateCommissions,
  listTransferredClosures,
  parseAdminCommissionFilters,
} from "@/lib/admin-affiliate-commissions";
import { appendCommissionLedgerEntry, appendDisputeLedgerEntry, commissionLedgerPayableState } from "@/lib/affiliate-commission-accounting";
import { getDb } from "@/lib/db";

// The list is platform-wide and the append-only ledger keeps this file's rows
// in the disposable database, so every assertion narrows by the run token.
const db = getDb();
const token = `ac${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const base = new Date("2026-06-01T00:00:00.000Z").getTime();
const COUNT = 120;
const ORDER = { sourceType: "webhook", orderAmountCents: 10_000, commissionBaseAmountCents: 10_000, netReferenceAmountCents: 10_000, commissionRateBps: 1_000 };

async function shop(label: string) {
  const vendor = await db.vendor.create({ data: { name: `${label} ${token}`, slug: `${label}-${token}`, email: `${label}-${token}@example.test` } });
  const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: `Partner-${label} ${token}`, code: `${label}-${token}`.toUpperCase(), commissionRateBps: 1000 } });
  return { vendor, affiliate };
}
type Shop = Awaited<ReturnType<typeof shop>>;

async function commission(at: Shop, label: string, data: { status?: AffiliateCommissionStatus; monthKey?: string; referralCode?: string; ledger?: number[]; createdAt?: Date } = {}) {
  const orderNumber = `AC-${label}-${token}`.toUpperCase();
  await db.paymentTransaction.create({ data: { vendorId: at.vendor.id, providerName: "demo", orderNumber, currency: "TWD", status: "paid", grossAmountCents: 10_000, netAmountCents: 10_000 } });
  const created = await db.affiliateCommission.create({ data: {
    vendorId: at.vendor.id, affiliateId: at.affiliate.id, monthKey: data.monthKey ?? "2026-05", deduplicationKey: `${label}-${token}`, orderNumber,
    referralCode: data.referralCode ?? at.affiliate.code, ...ORDER, commissionAmountCents: 1_000, status: data.status ?? "pending", createdAt: data.createdAt ?? new Date(base),
  } });
  for (const [index, amountCents] of (data.ledger ?? []).entries()) {
    await appendCommissionLedgerEntry(db, {
      vendorId: at.vendor.id, affiliateCommissionId: created.id, entryType: amountCents > 0 ? "accrual" : "refund", providerName: "synthetic",
      eventIdentity: `${label}-${index}-${token}`, amountCents, occurredAt: new Date(base),
    });
  }
  return created;
}

let big: Shop, small: Shop;
beforeAll(async () => {
  big = await shop("Big");
  small = await shop("50%_off");
  await db.affiliateCommission.createMany({ data: Array.from({ length: COUNT }, (_, index) => ({
    id: `${token}-${String(index).padStart(3, "0")}`, vendorId: big.vendor.id, affiliateId: big.affiliate.id, monthKey: index < 10 ? "2026-04" : "2026-06",
    deduplicationKey: `bulk-${index}-${token}`, referralCode: big.affiliate.code, ...ORDER, commissionAmountCents: 100 + index, status: index % 2 ? "approved" as const : "pending" as const,
    // Three rows share each moment, so the id has to break the tie across pages.
    createdAt: new Date(base + Math.floor(index / 3) * 60_000),
  })) });
});

const list = (raw: Parameters<typeof parseAdminCommissionFilters>[0]) => listAdminAffiliateCommissions(db, parseAdminCommissionFilters(raw));
const listedIds = async (raw: Parameters<typeof parseAdminCommissionFilters>[0]) => (await list(raw)).rows.map((row) => row.id);

describe("platform finance commission list (PostgreSQL)", () => {
  it("reaches every commission exactly once by paging, newest first, and clamps a page past the end", async () => {
    const seen: string[] = [];
    for (let page = 1; page <= 3; page += 1) {
      const result = await list({ q: `Big ${token}`, page: String(page) });
      expect(result).toMatchObject({ total: COUNT, page, pageCount: 3, truncated: false });
      expect(result.rows).toHaveLength(page < 3 ? ADMIN_COMMISSION_PAGE_SIZE : COUNT - 2 * ADMIN_COMMISSION_PAGE_SIZE);
      seen.push(...result.rows.map((row) => row.id));
    }
    expect(seen).toEqual(Array.from({ length: COUNT }, (_, offset) => `${token}-${String(COUNT - 1 - offset).padStart(3, "0")}`));
    const past = await list({ q: `Big ${token}`, page: "400" });
    expect(past.page).toBe(3);
    expect(past.rows).toHaveLength(COUNT - 2 * ADMIN_COMMISSION_PAGE_SIZE);
  });

  it("reads each row's remaining balance from its own ledger in one query for the page", async () => {
    const refunded = await commission(small, "refunded", { status: "locked", ledger: [1_000, -300, -200], createdAt: new Date(base + 3_000) });
    const zero = await commission(small, "zero", { status: "paid", ledger: [1_000, -1_000], createdAt: new Date(base + 2_000) });
    const unknown = await commission(small, "unknown", { status: "locked", createdAt: new Date(base + 1_000) });
    const spy = vi.fn((query: Parameters<typeof db.$queryRaw>[0]) => db.$queryRaw(query as never));
    const { rows } = await listAdminAffiliateCommissions({ $queryRaw: spy } as never, parseAdminCommissionFilters({ q: small.vendor.slug }));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(rows).toEqual([
      { id: refunded.id, vendorName: small.vendor.name, affiliateName: small.affiliate.name, code: small.affiliate.code, orderNumber: refunded.orderNumber, monthKey: "2026-05", commissionAmountCents: 1_000, balanceCents: 500, status: "locked", hasOpenDispute: false, createdAt: new Date(base + 3_000) },
      expect.objectContaining({ id: zero.id, status: "paid", balanceCents: 0 }),
      expect.objectContaining({ id: unknown.id, balanceCents: null }),
    ]);
    expect(rows.map(canVoidAdminCommission)).toEqual([true, false, true]);
  });

  it("marks an unresolved chargeback exactly like the void action does", async () => {
    const at = await shop("Dispute");
    const row = await commission(at, "disputed", { status: "locked", ledger: [1_000] });
    const dispute = (entryType: "dispute_opened" | "dispute_released" | "dispute_lost", disputeCaseId: string, providerName = "payuni") => appendDisputeLedgerEntry(db, {
      vendorId: at.vendor.id, affiliateCommissionId: row.id, entryType, disputeCaseId, providerName, eventIdentity: `${entryType}-${providerName}-${disputeCaseId}-${token}`, occurredAt: new Date(base),
    });
    const expectOpen = async (open: boolean) => {
      const [listed] = (await list({ q: at.vendor.slug })).rows;
      expect(listed!.hasOpenDispute).toBe(open);
      expect(canVoidAdminCommission(listed!)).toBe(!open);
      expect((await commissionLedgerPayableState(db, at.vendor.id, row.id)).hasOpenDispute).toBe(open);
    };
    await expectOpen(false);
    await dispute("dispute_opened", "case-1");
    await expectOpen(true);
    // Another case, and the same case id at another provider, are separate.
    await dispute("dispute_opened", "case-2");
    await dispute("dispute_opened", "case-1", "demo");
    await dispute("dispute_released", "case-1");
    await expectOpen(true);
    await dispute("dispute_released", "case-2");
    await expectOpen(true);
    await dispute("dispute_released", "case-1", "demo");
    await expectOpen(false);
  });

  it("names a voided commission only when its status and its admin reversal match the result", async () => {
    const at = await shop("Named");
    const pending = await commission(at, "named-pending");
    const reverse = (id: string) => appendCommissionLedgerEntry(db, {
      vendorId: at.vendor.id, affiliateCommissionId: id, entryType: "reversal", providerName: "admin", eventIdentity: adminVoidEventIdentity(id), amountCents: -1_000, occurredAt: new Date(base),
    });
    const done = await commission(at, "named-void", { status: "void", ledger: [1_000] });
    await reverse(done.id);
    const empty = await commission(at, "named-empty", { status: "void" });
    const reversed = await commission(at, "named-reversed", { status: "paid", ledger: [1_000] });
    await reverse(reversed.id);
    // Paid normally, and paid then refunded by the provider: neither was reversed by the platform.
    const paid = await commission(at, "named-paid", { status: "paid", ledger: [1_000] });
    const refunded = await commission(at, "named-refunded", { status: "paid", ledger: [1_000, -1_000] });
    const named = { vendorName: at.vendor.name, affiliateName: at.affiliate.name, monthKey: "2026-05" };
    expect(await findVoidedCommission(db, done.id, "voided")).toEqual(named);
    expect(await findVoidedCommission(db, empty.id, "voided_without_entry")).toEqual(named);
    expect(await findVoidedCommission(db, reversed.id, "reversed")).toEqual(named);
    expect(await findVoidedCommission(db, done.id, "voided_without_entry")).toBeNull();
    expect(await findVoidedCommission(db, empty.id, "voided")).toBeNull();
    expect(await findVoidedCommission(db, paid.id, "reversed")).toBeNull();
    expect(await findVoidedCommission(db, refunded.id, "reversed")).toBeNull();
    expect(await findVoidedCommission(db, pending.id, "voided")).toBeNull();
    expect(await findVoidedCommission(db, done.id, "reversed")).toBeNull();
    expect(await findVoidedCommission(db, `missing-${token}`, "voided")).toBeNull();
    // Malformed ids are no commission, not a database error.
    for (const id of ["", "\u0000", `${done.id}\u0000`, `${done.id}\n`, "a".repeat(65), "' OR 1=1"]) expect(await findVoidedCommission(db, id, "voided")).toBeNull();
  });

  it("finds a commission by vendor, by affiliate, by current or recorded code, and by exact order number", async () => {
    const shopC = await shop("Lookup");
    const found = await commission(shopC, "lookup", { referralCode: `OLD-${token}` });
    for (const raw of [
      { q: `lookup ${token}` }, { q: shopC.vendor.slug, by: "vendor" },
      { q: shopC.affiliate.name.toLowerCase(), by: "affiliate" }, { q: shopC.affiliate.code, by: "affiliate" }, { q: `old-${token}`, by: "affiliate" },
      { q: found.orderNumber!, by: "order" }, { q: found.orderNumber!.toLowerCase(), by: "order" },
    ]) expect(await listedIds(raw), JSON.stringify(raw)).toEqual([found.id]);
    // Each search only looks at its own field; a partial order number is not a match.
    expect(await listedIds({ q: found.orderNumber!, by: "vendor" })).toEqual([]);
    expect(await listedIds({ q: found.orderNumber!.slice(0, -1), by: "order" })).toEqual([]);
  });

  it("does not mix up two vendors that use the same order number", async () => {
    const [one, two] = [await shop("SameA"), await shop("SameB")];
    const first = await commission(one, "same", {});
    await db.affiliateCommission.create({ data: { vendorId: two.vendor.id, affiliateId: two.affiliate.id, monthKey: "2026-05", deduplicationKey: `same-b-${token}`, orderNumber: first.orderNumber, ...ORDER, commissionAmountCents: 5 } });
    // Only the vendor that the payment belongs to is returned.
    expect(await listedIds({ q: first.orderNumber!, by: "order" })).toEqual([first.id]);
  });

  it("filters by month and status together with the search", async () => {
    const q = `Big ${token}`;
    expect((await list({ q, month: "2026-04" })).total).toBe(10);
    expect((await list({ q, status: "approved" })).total).toBe(COUNT / 2);
    expect(await list({ q, month: "2026-04", status: "approved" })).toMatchObject({ total: 5, rows: expect.arrayContaining([expect.objectContaining({ status: "approved", monthKey: "2026-04" })]) });
    expect(await list({ q, status: "void" })).toEqual({ rows: [], total: 0, page: 1, pageCount: 1, truncated: false });
  });

  it("treats %, _ and backslash as ordinary characters, and quotes as data", async () => {
    expect((await list({ q: `50%_off ${token}` })).total).toBeGreaterThan(0);
    for (const by of ["vendor", "affiliate", "order"]) for (const q of [`%${token}`, `${token}_`, `${token}\\`, `${token}' OR '1'='1`]) expect((await list({ q, by })).total).toBe(0);
  });
});

describe("payouts closed after the merchant reported a transfer (PostgreSQL)", () => {
  it("lists only closures answered 已經轉帳", async () => {
    const at = await shop("Closed");
    const payout = async (monthKey: string, exportedTransfer: string | null, reason: string) => {
      const created = await db.affiliatePayout.create({ data: { vendorId: at.vendor.id, affiliateId: at.affiliate.id, monthKey, status: "void", outcomeReason: reason } });
      await db.auditLog.create({ data: { vendorId: at.vendor.id, action: "mark_affiliate_payout_void", targetType: "AffiliatePayout", targetId: created.id, after: { status: "void", ...(exportedTransfer ? { exportedTransfer } : {}) } } });
      return created;
    };
    await payout("2026-01", "transferred", "8/1 匯款");
    await payout("2026-02", "not_transferred", "沒有匯款");
    // The same words typed by a merchant for an ordinary void are not an answer.
    await payout("2026-03", null, "試算匯出後佣金全數沖回，商家回報已經轉帳：");

    const { rows, total } = await listTransferredClosures(db);
    expect(total).toBeGreaterThanOrEqual(1);
    expect(rows.filter((row) => row.vendorName === at.vendor.name)).toEqual([
      expect.objectContaining({ affiliateName: at.affiliate.name, monthKey: "2026-01", outcomeReason: "8/1 匯款", exportedNetCents: null }),
    ]);
  });
});

describe("commission list URL", () => {
  it("bounds every filter and falls back to no filter", () => {
    const none = { query: "", field: "vendor", month: "", status: "", page: 1 };
    expect(parseAdminCommissionFilters(undefined)).toEqual(none);
    expect(parseAdminCommissionFilters({ q: " ", by: "email", month: "2026-13", status: "constructor", page: "2e1" })).toEqual(none);
    expect(parseAdminCommissionFilters({ q: ["a\u0000b", "x"], by: "order", month: "2026-12", status: "paid", page: "9999" })).toEqual({ query: "a b", field: "order", month: "2026-12", status: "paid", page: 500 });
    expect(parseAdminCommissionFilters({ q: `${"x".repeat(99)}\u{1f600}` }).query).toBe("x".repeat(99));
  });

  it("round-trips through the URL", () => {
    const filters = { query: "a&b", field: "affiliate", month: "2026-12", status: "locked", page: 4 } as const;
    const url = new URL(adminAffiliateCommissionsHref(filters), "https://app.invalid");
    expect(parseAdminCommissionFilters(Object.fromEntries(url.searchParams))).toEqual(filters);
    expect(adminAffiliateCommissionsHref()).toBe("/admin/billing/affiliate-commissions");
  });
});

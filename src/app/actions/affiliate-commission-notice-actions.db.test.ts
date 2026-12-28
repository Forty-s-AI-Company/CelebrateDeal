import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireVendorFinance: vi.fn() }));

vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers()), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string): never => { throw new Error(`redirect:${path}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn() }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: vi.fn(async () => ({ member: { id: "synthetic-finance", role: "platform_admin" } })) }));
vi.mock("@/lib/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/auth")>()), requireVendorFinance: mocks.requireVendorFinance }));

import { dismissAffiliateCommissionVoidNoticeAction } from "@/app/actions/affiliate-commission-notice-actions";
import { voidAffiliateCommissionAction } from "@/app/actions/affiliate-actions";
import { appendCommissionLedgerEntry } from "@/lib/affiliate-commission-accounting";
import { COMMISSION_VOID_NOTICE_DISMISSED_ACTION, countCommissionVoidNotices, listCommissionVoidNotices } from "@/lib/affiliate-commission-void-notices";
import { getDb } from "@/lib/db";

// A22-05 on PostgreSQL: the notice comes from the real platform void, and
// closing it goes through the real action. Ledger rows are append-only, so the
// synthetic tenants stay in this disposable database.

const db = getDb();

beforeEach(() => { mocks.requireVendorFinance.mockReset(); });
afterAll(async () => { await db.$disconnect(); });

async function tenant() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic", slug: `void-notice-${key}`, email: `void-notice-${key}@example.test` } });
  const affiliate = await db.affiliate.create({ data: { vendorId: vendor.id, name: "小明", code: `VN-${key}`.toUpperCase(), commissionRateBps: 1000 } });
  const signIn = () => mocks.requireVendorFinance.mockResolvedValue({ vendor, member: { id: `member-${key}`, role: "accountant" } });
  const commission = async (status: "paid" | "locked" | "approved", amountCents = 50_000) => {
    const id = randomUUID();
    const row = await db.affiliateCommission.create({
      data: {
        vendorId: vendor.id, affiliateId: affiliate.id, monthKey: "2099-05", sourceType: "webhook", sourceId: id, deduplicationKey: `void-notice-${id}`,
        referralCode: affiliate.code, orderNumber: `ORDER-${id}`, orderAmountCents: amountCents * 10, commissionBaseAmountCents: amountCents * 10, netReferenceAmountCents: amountCents * 10,
        commissionRateBps: 1000, commissionAmountCents: amountCents, status,
      },
    });
    await appendCommissionLedgerEntry(db, {
      vendorId: vendor.id, affiliateCommissionId: row.id, entryType: "accrual", providerName: "synthetic", eventIdentity: `paid-${id}`, amountCents, occurredAt: new Date(),
    });
    return row;
  };
  return { vendor, affiliate, signIn, commission };
}

async function submit(action: (form: FormData) => Promise<unknown>, fields: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  const error = await action(form).then(() => null, (reason: unknown) => reason);
  if (!(error instanceof Error) || !error.message.startsWith("redirect:")) throw error ?? new Error("no redirect");
  return error.message.slice("redirect:".length);
}

const voidCommission = (id: string) => submit(voidAffiliateCommissionAction, { id, reason: "synthetic internal reason" });
const dismiss = (commissionId: string) => submit(dismissAffiliateCommissionVoidNoticeAction, { commissionId });
const dismissals = (vendorId: string) => db.auditLog.findMany({ where: { vendorId, action: COMMISSION_VOID_NOTICE_DISMISSED_ACTION } });

describe("notice for a commission voided after the merchant paid it (A22-05)", () => {
  it("announces a paid commission only, once, with what was taken back", async () => {
    const t = await tenant();
    const [paid, locked, approved, normal] = [await t.commission("paid"), await t.commission("locked"), await t.commission("approved"), await t.commission("paid")];
    await appendCommissionLedgerEntry(db, {
      vendorId: t.vendor.id, affiliateCommissionId: paid.id, entryType: "refund", providerName: "synthetic", eventIdentity: `refund-${paid.id}`, amountCents: -20_000, occurredAt: new Date(),
    });
    expect(await countCommissionVoidNotices(db, t.vendor.id)).toBe(0);

    expect(await voidCommission(paid.id)).toContain("result=reversed");
    expect(await voidCommission(locked.id)).toContain("result=voided");
    expect(await voidCommission(approved.id)).toContain("result=voided");
    expect(await voidCommission(paid.id)).toContain("error=already_reversed");

    const notices = await listCommissionVoidNotices(db, t.vendor.id);
    expect(notices).toEqual([{ commissionId: paid.id, affiliateName: "小明", orderNumber: paid.orderNumber, amountCents: 30_000 }]);
    expect(notices.map((notice) => notice.commissionId)).not.toContain(normal.id);
    expect(await countCommissionVoidNotices(db, t.vendor.id)).toBe(1);
  });

  it("stays closed after 知道了, and leaves the vendor's other notice open", async () => {
    const t = await tenant();
    const [first, second] = [await t.commission("paid"), await t.commission("paid")];
    await voidCommission(first.id);
    await voidCommission(second.id);
    t.signIn();

    expect(await dismiss(first.id)).toBe("/affiliates/commissions");
    expect((await listCommissionVoidNotices(db, t.vendor.id)).map((notice) => notice.commissionId)).toEqual([second.id]);
    expect(await countCommissionVoidNotices(db, t.vendor.id)).toBe(1);

    // Sent again, and sent twice at once: still one record each.
    await dismiss(first.id);
    await Promise.all([dismiss(second.id), dismiss(second.id)]);
    expect(await listCommissionVoidNotices(db, t.vendor.id)).toEqual([]);
    expect((await dismissals(t.vendor.id)).map((row) => row.targetId).sort()).toEqual([first.id, second.id].sort());
    // Closing a notice changes no money.
    expect(await db.affiliateCommission.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: "paid", commissionAmountCents: 50_000 });
  });

  it("is neither visible to nor closable by another vendor", async () => {
    const [owner, other] = [await tenant(), await tenant()];
    const commission = await owner.commission("paid");
    await voidCommission(commission.id);
    expect(await listCommissionVoidNotices(db, other.vendor.id)).toEqual([]);

    other.signIn();
    expect(await dismiss(commission.id)).toBe(await dismiss("missing-commission"));
    expect(await dismissals(other.vendor.id)).toEqual([]);
    expect(await countCommissionVoidNotices(db, owner.vendor.id)).toBe(1);
  });

  it("writes nothing for a commission without a notice, and nothing for a role the finance guard refuses", async () => {
    const t = await tenant();
    const [normal, voided] = [await t.commission("paid"), await t.commission("paid")];
    await voidCommission(voided.id);
    t.signIn();
    await dismiss(normal.id);
    mocks.requireVendorFinance.mockImplementation(() => { throw new Error("redirect:/dashboard?error=insufficient_role"); });
    expect(await dismiss(voided.id)).toBe("/dashboard?error=insufficient_role");
    expect(await dismissals(t.vendor.id)).toEqual([]);
    expect(await countCommissionVoidNotices(db, t.vendor.id)).toBe(1);
  });
});

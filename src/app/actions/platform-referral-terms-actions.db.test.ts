import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ assertServerActionSecurity: vi.fn(), requireFinanceAdminStepUp: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.assertServerActionSecurity }));
vi.mock("@/lib/finance-step-up", () => ({ requireFinanceAdminStepUp: mocks.requireFinanceAdminStepUp }));

import { endPlatformReferralTermsAction, setPlatformReferralTermsAction } from "@/app/actions/platform-referral-terms-actions";
import { listPlatformReferrers, PLATFORM_REFERRER_PAGE_SIZE } from "@/lib/admin-platform-referrers";
import { getDb } from "@/lib/db";
import { getOrCreateSelfServePlatformReferralCode } from "@/lib/platform-referral-self-serve";
import { createPayingReferredVendors, deleteReferralFixtures } from "@/test/platform-referral-fixtures";

// A21-10: the finance actions for agreed rates and the list they work from,
// on PostgreSQL. Month rules are in src/lib/platform-referral-tier.db.test.ts.
const db = getDb();
const ids = { userIds: [] as string[], vendorIds: [] as string[], planIds: [] as string[] };
const termsIds: string[] = [];

beforeEach(() => {
  mocks.assertServerActionSecurity.mockReset().mockResolvedValue(undefined);
  mocks.requireFinanceAdminStepUp.mockReset().mockResolvedValue({ member: { id: "synthetic-finance", role: "platform_admin" } });
});
afterEach(async () => {
  await db.auditLog.deleteMany({ where: { targetId: { in: termsIds.splice(0) } } });
  await deleteReferralFixtures(db, ids);
});

async function createReferrer(label: string, selfServe = true) {
  const key = randomUUID();
  const user = await db.user.create({ data: { name: `${label} ${key}`, email: `terms-${key}@example.test`, passwordHash: "synthetic" } });
  ids.userIds.push(user.id);
  if (selfServe) await getOrCreateSelfServePlatformReferralCode(db, { userId: user.id });
  return { ...user, key };
}

async function run(action: (form: FormData) => Promise<unknown>, fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const error = await action(form).then(() => null, (reason: unknown) => reason);
  if (!(error instanceof Error) || !error.message.startsWith("redirect:")) throw error ?? new Error("no redirect");
  return error.message.replace("redirect:/admin/billing/platform-referrers", "");
}

const terms = (ownerUserId: string) => db.platformReferralNegotiatedTerms.findMany({ where: { ownerUserId }, orderBy: { createdAt: "asc" } });
const audits = (targetId: string) => db.auditLog.findMany({ where: { targetId }, orderBy: { createdAt: "asc" } });
const setForm = (ownerUserId: string, overrides: Record<string, string> = {}) => ({
  ownerUserId, expectedTermsId: "", discountPercent: "12", commissionPercent: "35", reason: "合成約定", ...overrides,
});

describe("agreed rates of a referrer (PostgreSQL)", () => {
  it("sets, changes and ends them, each with its audit record", async () => {
    const referrer = await createReferrer("Terms");
    expect(await run(setPlatformReferralTermsAction, setForm(referrer.id, { listQuery: "Terms", listPage: "2" }))).toBe("?status=terms_set&q=Terms&page=2");
    expect(mocks.requireFinanceAdminStepUp).toHaveBeenCalledWith("/admin/billing/platform-referrers?q=Terms&page=2");
    const [first] = await terms(referrer.id);
    termsIds.push(first!.id);
    expect(first).toMatchObject({ activeOwnerUserId: referrer.id, discountBps: 1_200, commissionRateBps: 3_500, reason: "合成約定", createdById: "synthetic-finance", endedAt: null });
    expect(await audits(first!.id)).toEqual([expect.objectContaining({
      action: "set_platform_referral_terms", vendorId: null, actorId: "synthetic-finance", actorLabel: "platform_admin", targetType: "PlatformReferralNegotiatedTerms", before: null,
      after: expect.objectContaining({ ownerUserId: referrer.id, discountBps: 1_200, commissionRateBps: 3_500, reason: "合成約定" }),
    })]);

    expect(await run(setPlatformReferralTermsAction, setForm(referrer.id, { expectedTermsId: first!.id, discountPercent: "0", commissionPercent: "1", reason: "改約" }))).toBe("?status=terms_set");
    const [ended, second] = await terms(referrer.id);
    termsIds.push(second!.id);
    expect(ended).toMatchObject({ activeOwnerUserId: null, endedById: "synthetic-finance", endReason: "改約" });
    expect(second).toMatchObject({ activeOwnerUserId: referrer.id, discountBps: 0, commissionRateBps: 100 });
    expect((await audits(second!.id))[0]).toMatchObject({ before: expect.objectContaining({ id: first!.id, discountBps: 1_200 }) });

    expect(await run(endPlatformReferralTermsAction, { ownerUserId: referrer.id, expectedTermsId: second!.id, reason: "合作結束" })).toBe("?status=terms_ended");
    expect((await terms(referrer.id)).map((row) => row.activeOwnerUserId)).toEqual([null, null]);
    expect((await audits(second!.id))[1]).toMatchObject({ action: "end_platform_referral_terms", after: expect.objectContaining({ endReason: "合作結束" }) });
  });

  it.each([
    [{ discountPercent: "16" }, "invalid_discount"],
    [{ discountPercent: "-1" }, "invalid_discount"],
    [{ discountPercent: "5.5" }, "invalid_discount"],
    [{ discountPercent: "" }, "invalid_discount"],
    [{ commissionPercent: "36" }, "invalid_rate"],
    [{ commissionPercent: "0" }, "invalid_rate"],
    [{ commissionPercent: "2e1" }, "invalid_rate"],
    [{ reason: "   " }, "invalid_reason"],
    [{ reason: "字".repeat(501) }, "invalid_reason"],
    [{ ownerUserId: "" }, "not_referrer"],
    [{ expectedTermsId: "someone-elses-terms" }, "conflict"],
  ])("refuses %j and writes nothing", async (overrides, code) => {
    const referrer = await createReferrer("Refused");
    expect(await run(setPlatformReferralTermsAction, setForm(referrer.id, overrides as Record<string, string>))).toBe(`?error=${code}`);
    expect(await terms(referrer.id)).toEqual([]);
  });

  it("refuses a user without a self-serve code, and ending another referrer's agreement", async () => {
    const outsider = await createReferrer("Outsider", false);
    expect(await run(setPlatformReferralTermsAction, setForm(outsider.id))).toBe("?error=not_referrer");

    const [first, second] = [await createReferrer("First"), await createReferrer("Second")];
    await run(setPlatformReferralTermsAction, setForm(first.id));
    await run(setPlatformReferralTermsAction, setForm(second.id));
    const [[ofFirst], [ofSecond]] = [await terms(first.id), await terms(second.id)];
    termsIds.push(ofFirst!.id, ofSecond!.id);
    expect(await run(endPlatformReferralTermsAction, { ownerUserId: first.id, expectedTermsId: ofSecond!.id, reason: "錯誤對象" })).toBe("?error=conflict");
    expect((await terms(first.id))[0]!.endedAt).toBeNull();
    expect((await terms(second.id))[0]!.endedAt).toBeNull();
  });

  it("keeps one agreement when two administrators save at the same moment", async () => {
    const referrer = await createReferrer("Race");
    const results = await Promise.all([
      run(setPlatformReferralTermsAction, setForm(referrer.id, { discountPercent: "3" })),
      run(setPlatformReferralTermsAction, setForm(referrer.id, { discountPercent: "4" })),
    ]);
    expect(results.sort()).toEqual(["?error=conflict", "?status=terms_set"]);
    const rows = await terms(referrer.id);
    termsIds.push(...rows.map((row) => row.id));
    expect(rows).toHaveLength(1);
    expect(await audits(rows[0]!.id)).toHaveLength(1);
  });

  it("stops before reading anything when CSRF or recent MFA is refused", async () => {
    const referrer = await createReferrer("Guard");
    mocks.assertServerActionSecurity.mockRejectedValueOnce(new Error("csrf"));
    await expect(run(setPlatformReferralTermsAction, setForm(referrer.id))).rejects.toThrow("csrf");
    mocks.requireFinanceAdminStepUp.mockRejectedValueOnce(new Error("mfa"));
    await expect(run(setPlatformReferralTermsAction, setForm(referrer.id))).rejects.toThrow("mfa");
    expect(await terms(referrer.id)).toEqual([]);
  });
});

describe("the platform's list of referrers (PostgreSQL)", () => {
  it("shows level, paying merchants, total commission and agreed rates, and finds them by name, email or code", async () => {
    const label = `List${randomUUID().slice(0, 8)}`;
    const now = new Date();
    const top = await createReferrer(label);
    const agreed = await createReferrer(label);
    const adminOnly = await createReferrer(label, false);
    await createReferrer("Unlisted", false);
    const adminCode = await db.platformReferralCode.create({ data: { ownerUserId: adminOnly.id, code: `ADM${randomUUID()}`, commissionRateBps: 1_000 } });
    const plan = await db.billingPlan.create({ data: { code: `list-${randomUUID()}`, name: "List plan", monthlyPriceCents: 100_000 } });
    ids.planIds.push(plan.id);
    const firstPaidAt = new Date(now.getTime() - 60 * 86_400_000);
    const vendors = await createPayingReferredVendors(db, { ownerUserId: top.id, count: 11, firstPaidAt, planId: plan.id });
    ids.vendorIds.push(...vendors.map((row) => row.vendorId));
    await db.platformReferralCommissionLedgerEntry.create({
      data: { platformReferralCommissionId: vendors[0]!.commissionId, entryType: "refund", amountCents: -5_000, providerName: "demo", eventIdentity: `r-${label}`, deduplicationKey: `r-${label}`, occurredAt: now },
    });
    await run(setPlatformReferralTermsAction, setForm(agreed.id));
    termsIds.push((await terms(agreed.id))[0]!.id);

    const list = await listPlatformReferrers(db, { query: label, page: 9 }, now);
    expect(list).toMatchObject({ total: 3, page: 1, pageCount: 1 });
    expect(PLATFORM_REFERRER_PAGE_SIZE).toBe(50);
    expect(list.rows.map((row) => row.ownerUserId)).toEqual([agreed.id, top.id, adminOnly.id]);
    expect(list.rows[0]).toMatchObject({
      terms: { discountBps: 1_200, commissionRateBps: 3_500, reason: "合成約定" },
      level: { negotiated: true, discountBps: 1_200, commissionRateBps: 2_000, nextMonthCommissionRateBps: 3_500 }, commissionCents: 0,
    });
    expect(list.rows[1]).toMatchObject({ payingVendorCount: 11, commissionCents: 215_000, level: { tier: "advanced", commissionRateBps: 2_200, discountBps: 800, negotiated: false }, terms: null });
    expect(list.rows[2]).toMatchObject({ level: null, terms: null, codes: [{ code: adminCode.code, selfServe: false, isActive: true }] });
    // Reading the list stores no level.
    expect(await db.platformReferralMonthlyTier.count({ where: { ownerUserId: { in: [top.id, agreed.id] } } })).toBe(0);

    for (const query of [adminOnly.email.toUpperCase(), adminCode.code]) {
      expect((await listPlatformReferrers(db, { query, page: 1 }, now)).rows.map((row) => row.ownerUserId)).toEqual([adminOnly.id]);
    }
    expect((await listPlatformReferrers(db, { query: `${label}%_`, page: 1 }, now)).total).toBe(0);
  });
});

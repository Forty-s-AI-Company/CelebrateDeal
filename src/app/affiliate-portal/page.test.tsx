import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  listAffiliatePortalAccess: vi.fn(),
  listPartnerCourseAccounts: vi.fn(),
  readCourseEarningsCardTotals: vi.fn(),
  notFound: vi.fn(() => { throw new Error("not-found"); }),
}));

vi.mock("@/lib/auth", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/affiliate-portal", () => ({ listAffiliatePortalAccess: mocks.listAffiliatePortalAccess }));
vi.mock("@/lib/course-earnings-access", () => ({
  listPartnerCourseAccounts: mocks.listPartnerCourseAccounts,
  readCourseEarningsCardTotals: mocks.readCourseEarningsCardTotals,
}));
vi.mock("@/lib/csrf", () => ({ CSRF_FIELD_NAME: "csrf", getCsrfToken: vi.fn(async () => "csrf-token") }));
vi.mock("@/app/actions/auth-security-actions", () => ({ logoutAction: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import AffiliatePortalIndex from "./page";

const NO_ACCESS = "尚未取得入口授權，請聯絡商家管理員。";
const LEDGER_INTRO = "查看已獲授權的推廣夥伴帳本與分享連結。";
const totals = { pendingConfirmationCents: 30_000, payableCents: 60_000, accumulatingCents: 20_000, disputeHeldCents: 0, paidByMerchantCents: 0, paidCents: 60_000, lifetimeCents: 170_000 };
const account = { vendorId: "vendor-1", vendorSlug: "synthetic-classroom", vendorName: "合成教室", vendorMemberId: "member-1" };
const ledger = { vendorSlug: "synthetic-classroom", vendorName: "合成教室", affiliateId: "affiliate-1", affiliateName: "合成夥伴" };

const render = async () => renderToStaticMarkup(await AffiliatePortalIndex({ searchParams: Promise.resolve({}) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAuth.mockResolvedValue({ user: { id: "user-1" }, vendor: null, member: null, partnerPortalOnly: true });
  mocks.listAffiliatePortalAccess.mockResolvedValue({ entries: [], nextCursor: null });
  mocks.listPartnerCourseAccounts.mockResolvedValue([]);
  mocks.readCourseEarningsCardTotals.mockResolvedValue(totals);
});

describe("/affiliate-portal (A23)", () => {
  it("does not tell a student with course earnings that they have no access", async () => {
    mocks.listPartnerCourseAccounts.mockResolvedValue([account]);
    const html = await render();
    expect(mocks.listAffiliatePortalAccess).toHaveBeenCalledWith({}, { userId: "user-1" }, undefined);
    expect(mocks.listPartnerCourseAccounts).toHaveBeenCalledWith({}, { userId: "user-1" });
    expect(html).toContain("課程分潤累積");
    expect(html).toContain('href="/affiliate-portal/course-earnings/synthetic-classroom"');
    expect(html).not.toContain(NO_ACCESS);
    expect(html).not.toContain(LEDGER_INTRO);
  });

  it("says there is no access only when there is nothing at all", async () => {
    const html = await render();
    expect(html).toContain(NO_ACCESS);
    expect(html).not.toContain("課程分潤累積");
  });

  it("lists the authorized ledgers next to the course earnings", async () => {
    mocks.listPartnerCourseAccounts.mockResolvedValue([account]);
    mocks.listAffiliatePortalAccess.mockResolvedValue({ entries: [ledger], nextCursor: null });
    const html = await render();
    expect(html).toContain("課程分潤累積");
    expect(html).toContain(LEDGER_INTRO);
    expect(html).toContain('href="/affiliate-portal/synthetic-classroom/affiliate-1"');
    expect(html).not.toContain(NO_ACCESS);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorContext: vi.fn(),
  redirect: vi.fn(),
  dbCalls: 0,
}));

vi.mock("@/lib/auth", () => ({ requireVendorContext: mocks.requireVendorContext }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/db", () => ({
  getDb: () => {
    mocks.dbCalls += 1;
    return {};
  },
}));
vi.mock("./dashboard-kpis", () => ({
  default: (props: { vendorId: string; showCommission?: boolean }) => <section data-test="kpis" data-vendor={props.vendorId} data-commission={String(props.showCommission)} />,
  DashboardSecondaryMetrics: (props: { vendorId: string; showCommission?: boolean }) => <section data-test="secondary" data-vendor={props.vendorId} data-commission={String(props.showCommission)} />,
}));
vi.mock("./dashboard-commission-void-notice", () => ({ default: (props: { vendorId: string }) => <p data-test="void-notice" data-vendor={props.vendorId} /> }));
vi.mock("./dashboard-course-earnings", () => ({
  DashboardCourseEarnings: (props: { vendorId: string; vendorMemberId: string; role: string }) => <section data-test="course-earnings" data-vendor={props.vendorId} data-member={props.vendorMemberId} data-role={props.role} />,
}));
vi.mock("./dashboard-details-client", () => ({ default: () => <div data-test="details" /> }));
// The async server components are covered in dashboard-onboarding.test.tsx; here only the page's wiring.
vi.mock("./dashboard-onboarding", () => ({
  CreateLiveButton: () => <span data-test="create-live">建立直播</span>,
  DashboardPrimaryAction: (props: { vendorId: string; memberRole: string | null }) => <span data-test="primary" data-vendor={props.vendorId} data-role={props.memberRole} data-href="/forms/new">繼續：啟用報名表單</span>,
  DashboardOnboardingCard: (props: { when: string }) => <section data-test={"card-" + props.when} />,
}));

import DashboardPage from "./page";

const vendor = {
  id: "vendor-dashboard",
  supportEmail: "support@example.test",
  tracking: { googleTagManagerId: "GTM-SYNTHETIC", facebookPixelId: null, tiktokPixelId: null },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbCalls = 0;
  mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member: { role: "owner", status: "active" } }, vendor });
});

describe("/dashboard route shell", () => {
  it("renders the title and action without waiting for dashboard data queries", async () => {
    const html = renderToStaticMarkup(await DashboardPage({}));

    expect(mocks.requireVendorContext).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.dbCalls).toBe(0);
    expect(html).toContain("營運總覽");
    expect(html).toContain('data-dashboard-region="kpis"');
    expect(html).toContain('data-dashboard-region="details"');
    expect(html).toContain('data-test="primary"');
  });

  it("hands the header action and both card slots the tenant-scoped inputs the sidebar uses", async () => {
    const html = renderToStaticMarkup(await DashboardPage({}));
    expect(html).toContain('data-test="primary" data-vendor="vendor-dashboard" data-role="owner"');
    expect(html).toContain("繼續：啟用報名表單");
  });

  it("puts the unfinished 上線導引 above the key figures and the finished one after the details", async () => {
    const html = renderToStaticMarkup(await DashboardPage({}));
    const incomplete = html.indexOf('data-test="card-incomplete"');
    const kpis = html.indexOf('data-dashboard-region="kpis"');
    const details = html.indexOf('data-dashboard-region="details"');
    const complete = html.indexOf('data-test="card-complete"');
    expect(incomplete).toBeGreaterThan(-1);
    expect(incomplete).toBeLessThan(kpis);
    expect(kpis).toBeLessThan(details);
    expect(details).toBeLessThan(complete);
  });

  it("puts the smaller 其他指標 after the details, scoped to the same vendor", async () => {
    const html = renderToStaticMarkup(await DashboardPage({}));
    const details = html.indexOf('data-dashboard-region="details"');
    const secondary = html.indexOf('data-test="secondary" data-vendor="vendor-dashboard"');
    expect(secondary).toBeGreaterThan(details);
    expect(secondary).toBeLessThan(html.indexOf('data-test="card-complete"'));
    // Only the KPI and details scopes carry data-dashboard-scope (browser probes count exactly two).
    expect(html).not.toContain("data-dashboard-scope=\"secondary");
  });

  it("asks for the member's own course shares only while the courses module is open", async () => {
    const member = { id: "member-student", role: "admin", status: "active" };
    mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member }, vendor });
    expect(renderToStaticMarkup(await DashboardPage({}))).not.toContain('data-test="course-earnings"');

    mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member }, vendor: { ...vendor, betaFeatureGrants: ["courses"] } });
    const html = renderToStaticMarkup(await DashboardPage({}));
    expect(html).toContain('data-test="course-earnings" data-vendor="vendor-dashboard" data-member="member-student" data-role="admin"');
    expect(html.indexOf('data-test="course-earnings"')).toBeLessThan(html.indexOf('data-dashboard-region="kpis"'));
    expect(mocks.dbCalls).toBe(0);
  });

  it("redirects support before creating any dashboard read model", async () => {
    mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member: { role: "support" } }, vendor });
    mocks.redirect.mockImplementation((path: string) => { throw new Error(`redirect:${path}`); });

    await expect(DashboardPage({})).rejects.toThrow("redirect:/support-cases");
    expect(mocks.redirect).toHaveBeenCalledWith("/support-cases");
    expect(mocks.dbCalls).toBe(0);
  });

  // Review m-4: same role list as requireVendorFinance (/affiliates/commissions).
  it.each([
    ["owner", true],
    ["admin", true],
    ["accountant", true],
    ["member", false],
    ["viewer", false],
    ["manager", false],
  ] as const)("shows the commission tile to %s: %s", async (role, expected) => {
    mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member: { role, status: "active" } }, vendor });
    const html = renderToStaticMarkup(await DashboardPage({}));
    expect(html).toContain(`data-test="kpis" data-vendor="vendor-dashboard" data-commission="${expected}"`);
    // The secondary figures share the KPI read, so they must get the same flag (one cached load).
    expect(html).toContain(`data-test="secondary" data-vendor="vendor-dashboard" data-commission="${expected}"`);
    // A22-05: the voided-commission line links to the finance page, so it follows the same roles.
    expect(html.includes('data-test="void-notice" data-vendor="vendor-dashboard"')).toBe(expected);
  });

  it("does not show commissions to a finance role whose membership is not active", async () => {
    mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member: { role: "accountant", status: "invited" } }, vendor });
    const html = renderToStaticMarkup(await DashboardPage({}));
    expect(html).toContain('data-test="kpis" data-vendor="vendor-dashboard" data-commission="false"');
  });

  it("does not expose manager-only action to a viewer", async () => {
    mocks.requireVendorContext.mockResolvedValue({ auth: { user: { id: "user-dashboard" }, member: { role: "viewer" } }, vendor: { ...vendor, tracking: null } });

    const html = renderToStaticMarkup(await DashboardPage({}));

    expect(html).not.toContain('data-test="create-live"');
    expect(html).not.toContain('data-test="primary"');
  });
});

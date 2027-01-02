import { createElement, type ReactNode } from "react";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ logoutAction: vi.fn() }));
const formStatuses = vi.hoisted(() => ({
  cursor: 0,
  values: [] as Array<{ pending: boolean; data: FormData | null; action: null; method: null }>,
}));
vi.mock("@/app/actions/auth-security-actions", () => ({ logoutAction: mocks.logoutAction }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/actions/sales-workspace-actions", () => ({ controlOnboardingGuideAction: vi.fn() }));

vi.mock("@/components/csrf-field", () => ({
  CsrfField: () => createElement("input", { type: "hidden", name: "csrfToken", value: "synthetic-csrf-token" }),
}));
vi.mock("react-dom", async (importOriginal) => {
  const reactDom = await importOriginal<typeof import("react-dom")>();
  return {
    ...reactDom,
    useFormStatus: () => formStatuses.values[formStatuses.cursor++] ?? {
      pending: false,
      data: null,
      action: null,
      method: null,
    },
  };
});

import { navigationForRole } from "./app-shell";
import { isGroupExpandedByDefault, settingsGroups, settingsHubForRole } from "@/lib/app-navigation";
import type { VendorFeatureModule } from "@/lib/vendor-feature-toggles";
import { AppShell } from "./app-shell";

function linksFor(role: string | null, isPlatformAdmin = false, enabledModules?: readonly VendorFeatureModule[]) {
  return navigationForRole(role, isPlatformAdmin, enabledModules).flatMap((group) => group.items.map((item) => item.href));
}

function hubLinksFor(role: string | null, isPlatformAdmin = false, enabledModules?: readonly VendorFeatureModule[]) {
  return settingsHubForRole(role, isPlatformAdmin, enabledModules).flatMap((group) => group.items.map((item) => item.href));
}

function renderShell({ memberRole, isPlatformAdmin = false, vendorName = "測試商家", hasPartnerPortal, primaryFlow }: { memberRole: string | null; isPlatformAdmin?: boolean; vendorName?: string; hasPartnerPortal?: boolean; primaryFlow?: "live" | "consultation" }) {
  formStatuses.cursor = 0;
  const project = primaryFlow ? { projects: [{ id: "project-1", name: "測試專案", status: "draft", primaryFlow }], selectedProjectId: "project-1", selectProject: vi.fn() } : {};
  const props = { memberRole, isPlatformAdmin, vendorName, ...project, ...(hasPartnerPortal === undefined ? {} : { hasPartnerPortal }) } as Parameters<typeof AppShell>[0];
  return renderToStaticMarkup(createElement(AppShell, props, createElement("p", null, "shell content") as ReactNode));
}

beforeEach(() => {
  formStatuses.cursor = 0;
  formStatuses.values = [];
});

describe("AppShell role navigation", () => {
  it("exposes LINE only to the owner allowed by the existing settings page", () => {
    expect(hubLinksFor("owner")).toContain("/settings/line");
    for (const role of ["admin", "accountant", "support", "member", null]) {
      expect(hubLinksFor(role)).not.toContain("/settings/line");
    }
    expect(hubLinksFor(null, true)).not.toContain("/settings/line");
    expect(renderShell({ memberRole: "owner" })).not.toContain('href="/settings/line"');
  });

  it("makes partner pages discoverable with the funnel feature", () => {
    for (const role of ["owner", "admin", "accountant"]) {
      expect(linksFor(role, false, ["funnel_builder"])).toContain("/partner-pages");
      expect(linksFor(role, false, [])).not.toContain("/partner-pages");
    }
    expect(linksFor("support")).not.toContain("/partner-pages");
    expect(renderShell({ memberRole: "owner" })).toContain('href="/partner-pages"');
  });

  it("links every supported role to an existing page rather than a missing settings route", () => {
    const links = new Set(["owner", "admin", "accountant", "support"].flatMap((role) => linksFor(role).concat(hubLinksFor(role)))
      .concat(linksFor(null, true)));
    expect(links.has("/settings/commissions")).toBe(false);
    for (const href of links) {
      const route = href.replace(/^\//, "");
      expect(["src/app", "src/app/(app)"].some((root) =>
        existsSync(path.join(process.cwd(), root, route, "page.tsx"))), href).toBe(true);
    }
  });
  it("keeps accountant navigation tenant-scoped and read-oriented", () => {
    const links = linksFor("accountant");
    const hub = hubLinksFor("accountant");

    expect(links).toContain("/settings");
    expect(hub).toContain("/billing/invoices");
    expect(hub).toContain("/billing/payment-methods");
    expect(hub).toContain("/affiliates/commissions");
    expect(hub).toContain("/billing/course-payouts");
    expect(hub).toContain("/settings/security");
    expect(links).toContain("/team-performance");
    expect(links).not.toContain("/forms");
    expect(links).not.toContain("/landing-pages");
    expect(hub).not.toContain("/settings/brand");
    expect(hub).not.toContain("/onboarding");
    expect(links).not.toContain("/admin/billing/dashboard");
  });

  it("exposes canonical orders only to merchant managers", () => {
    expect(linksFor("owner", false)).toContain("/orders");
    expect(linksFor("admin", false)).toContain("/orders");
    expect(linksFor("owner", false)).toContain("/support-cases");
    expect(linksFor("admin", false)).toContain("/support-cases");
    expect(linksFor("accountant", false)).not.toContain("/orders");
    expect(linksFor("accountant", false)).not.toContain("/support-cases");
  });

  it("gives support only its case queue and personal security settings", () => {
    expect(linksFor("support")).toEqual(["/support-cases", "/settings"]);
    expect(hubLinksFor("support")).toEqual(["/settings/security"]);
  });

  it("defaults unknown member roles to no navigation", () => {
    expect(linksFor("legacy_role")).toEqual([]);
    expect(linksFor(null)).toEqual([]);
  });

  it("lists for a member only the pages that role can already open (A23)", () => {
    expect(linksFor("member")).toEqual(["/dashboard", "/team-templates", "/partner-pages", "/team-performance", "/settings/security"]);
    // Disabled modules drop their pages, as for every other role.
    expect(linksFor("member", false, [])).toEqual(["/dashboard", "/settings/security"]);
    // The settings hub redirects this role, so it is neither listed nor linked.
    expect(settingsHubForRole("member")).toEqual([]);
    const html = renderShell({ memberRole: "member" });
    expect(html).toContain('href="/settings/security"');
    expect(html).toContain('href="/partner-pages"');
    expect(html).not.toContain('href="/settings"');
    expect(html).not.toContain('href="/billing');
  });

  it.each(["owner", "admin"])("shows operational tools to a vendor %s without platform routes", (role) => {
    const links = linksFor(role);

    expect(links).toContain("/forms");
    expect(links).toContain("/landing-pages");
    expect(links).toContain("/settings");
    expect(links).not.toContain("/settings/brand");
    expect(hubLinksFor(role)).toEqual(expect.arrayContaining(["/onboarding", "/settings/brand", "/settings/automations", "/settings/security"]));
    expect(links).not.toContain("/admin/billing/dashboard");
  });

  it("filters feature-owned navigation while keeping the module settings entry", () => {
    const links = linksFor("owner", false, ["funnel_builder"]);

    expect(links).toContain("/forms");
    expect(links).toContain("/landing-pages");
    expect(linksFor("owner", false, ["live_webinar"])).not.toContain("/landing-pages");
    expect(links).toContain("/settings");
    expect(hubLinksFor("owner", false, ["funnel_builder"])).toContain("/settings/features");
    expect(links).not.toContain("/lives");
    expect(links).not.toContain("/affiliates");
    expect(hubLinksFor("owner", false, ["funnel_builder"])).not.toContain("/billing/payouts");
  });

  it("shows the email sequences entry only to managers of a vendor with the email_sequences grant (F-3)", () => {
    for (const role of ["owner", "admin"]) {
      const withGrant = navigationForRole(role, false, ["funnel_builder", "email_sequences"]).flatMap((group) => group.items.map((item) => item.href));
      expect(withGrant).toContain("/messages/sequences");
      expect(linksFor(role, false, ["funnel_builder"])).not.toContain("/messages/sequences");
    }
    for (const role of ["accountant", "support", "member", null]) {
      expect(navigationForRole(role, false, ["email_sequences"]).flatMap((group) => group.items.map((item) => item.href))).not.toContain("/messages/sequences");
    }
    const group = navigationForRole("owner", false, ["email_sequences"]).find((entry) => entry.items.some((item) => item.href === "/messages/sequences"));
    expect(group?.label).toBe("互動與行銷");
  });

  it("hides every finance route from a non-finance member", () => {
    const links = linksFor("member");

    expect(links).not.toContain("/billing/usage");
    expect(links).not.toContain("/billing/payment-methods");
    expect(links).not.toContain("/billing/plans");
    expect(links).not.toContain("/billing/invoices");
    expect(links).not.toContain("/billing/settlements");
    expect(links).not.toContain("/billing/payouts");
    expect(links).not.toContain("/affiliates/commissions");
    expect(links).not.toContain("/billing/course-payouts");
  });

  it("shows platform operations and voluntary MFA setup to a platform administrator", () => {
    const links = linksFor(null, true);

    expect(links).toEqual([
      "/admin/billing/dashboard",
      "/admin/billing/refunds",
      "/admin/billing/stream-reconciliation",
      "/admin/billing/webhooks",
      "/admin/support-cases",
      "/admin/vendor-features",
      "/admin/merchant-invitations",
      "/admin/account-holds",
      "/admin/audit-logs",
      "/admin/cloudflare/videos",
      "/mfa/setup",
    ]);
  });

  it("server-renders the owner shell with accessible desktop/mobile navigation and safe logout forms", () => {
    const html = renderShell({ memberRole: "owner", vendorName: "星光商務" });

    expect(html).toContain("星光商務");
    expect(html).toContain("shell content");
    expect(html).toContain('href="#main-content"');
    expect(html).toContain('<main id="main-content" tabindex="-1"');
    expect(html).toContain('aria-label="主要導覽"');
    expect(html).toContain('aria-label="行動版主要導覽"');
    expect(html).toContain('href="/forms"');
    expect(html).toContain('href="/support-cases"');
    // Settings and billing pages collapse into the 設定 hub entry (sidebar, account menu, mobile).
    expect(html).toContain('href="/settings"');
    expect(html).toContain('href="/settings/security"');
    for (const href of ["/onboarding", "/settings/brand", "/settings/line", "/billing/invoices", "/affiliates/commissions", "/billing/course-payouts"]) {
      expect(html).not.toContain(`href="${href}"`);
    }
    expect(html).not.toContain("帳務與方案");
    expect(html).not.toContain("系統設定");
    expect(html).toContain("客服與付款協助");
    expect(html).toContain("服務條款與政策");
    expect(html).toContain('href="/policies"');
    expect(html).toContain('href="/support"');
    expect(html).toContain('class="mb-3 text-xs font-semibold text-slate-600"');
    expect(html).not.toContain('href="/admin/billing/dashboard"');
    expect((html.match(/name="csrfToken"/g) ?? [])).toHaveLength(2);
    expect((html.match(/>登出<\/button>/g) ?? [])).toHaveLength(2);
  });

  it.each([
    [true, false],
    [false, true],
  ])("keeps logout pending feedback scoped to one responsive form", (desktopPending, mobilePending) => {
    formStatuses.values = [
      { pending: desktopPending, data: null, action: null, method: null },
      { pending: mobilePending, data: null, action: null, method: null },
    ];

    const html = renderShell({ memberRole: "owner" });

    expect((html.match(/登出中…/g) ?? [])).toHaveLength(1);
    expect((html.match(/aria-busy="true"/g) ?? [])).toHaveLength(1);
    expect((html.match(/aria-busy="false"/g) ?? [])).toHaveLength(1);
    expect((html.match(/data-loading-indicator="true"/g) ?? [])).toHaveLength(1);
    expect((html.match(/正在結束目前登入並登出/g) ?? [])).toHaveLength(1);
    // Only the logout buttons count; the palette triggers are disabled until hydration.
    const buttons = html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const logoutButtons = buttons.filter((button) => button.includes("登出"));
    expect(logoutButtons).toHaveLength(2);
    expect(logoutButtons.filter((button) => / disabled=""/.test(button))).toHaveLength(1);
  });

  it("server-renders the command palette triggers disabled until hydration", () => {
    const html = renderShell({ memberRole: "owner" });
    const buttons = html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const triggers = buttons.filter((button) => button.includes('aria-haspopup="dialog"') && button.includes("搜尋頁面"));

    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) expect(trigger).toMatch(/ disabled=""/);
  });

  it("server-renders platform-admin operations without vendor or affiliate navigation", () => {
    const html = renderShell({ memberRole: null, isPlatformAdmin: true, vendorName: "平台管理" });

    expect(html).toContain("平台管理");
    expect(html).toContain("shell content");
    expect(html).toContain('href="/admin/billing/dashboard"');
    expect(html).toContain('href="/admin/billing/stream-reconciliation"');
    expect(html).toContain('href="/admin/billing/webhooks"');
    expect(html).toContain('href="/admin/cloudflare/videos"');
    expect(html).toContain('href="/admin/support-cases"');
    expect(html).not.toContain('href="/forms"');
    expect(html).not.toContain('href="/settings/brand"');
    expect(html).not.toContain('href="/affiliates/commissions"');
    expect(html).toContain('<main id="main-content" tabindex="-1"');
    expect(html).toContain('aria-label="主要導覽"');
    expect(html).toContain('aria-label="行動版主要導覽"');
  });

  it("routes support logos to support cases without exposing manager or finance navigation", () => {
    const html = renderShell({ memberRole: "support" });

    expect((html.match(/href="\/support-cases"/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(html).toContain('href="/settings/security"');
    expect(html).not.toContain('href="/dashboard"');
    expect(html).not.toContain('href="/orders"');
    expect(html).not.toContain('href="/billing/invoices"');
  });
});

describe("AppShell partner portal entry", () => {
  const portalLinks = (role: string | null, hasPartnerPortal: boolean, isPlatformAdmin = false) =>
    navigationForRole(role, isPlatformAdmin, undefined, { hasPartnerPortal }).flatMap((group) => group.items.map((item) => item.href));

  it("gives a partner nothing but the partner portal", () => {
    expect(portalLinks("partner", false)).toEqual(["/affiliate-portal"]);
    expect(portalLinks("partner", true)).toEqual(["/affiliate-portal"]);
    const html = renderShell({ memberRole: "partner" });
    expect(html).toContain('href="/affiliate-portal"');
    for (const href of ["/dashboard", "/support-cases", "/settings/security", "/orders", "/affiliates", "/billing/usage", "/partner-pages"]) {
      expect(html).not.toContain(`href="${href}"`);
    }
    expect(html).toContain("夥伴");
  });

  it.each(["owner", "admin", "accountant", "support"])("adds the portal for a %s only with a valid grant", (role) => {
    expect(portalLinks(role, false)).not.toContain("/affiliate-portal");
    expect(portalLinks(role, true)).toContain("/affiliate-portal");
    expect(renderShell({ memberRole: role })).not.toContain('href="/affiliate-portal"');
    expect(renderShell({ memberRole: role, hasPartnerPortal: false })).not.toContain('href="/affiliate-portal"');
    expect(renderShell({ memberRole: role, hasPartnerPortal: true })).toContain('href="/affiliate-portal"');
  });

  it("keeps support's queue and adds only the portal next to it", () => {
    expect(portalLinks("support", true)).toEqual(["/support-cases", "/settings", "/affiliate-portal"]);
  });

  it("adds only the portal for a legacy role with a grant, and nothing without a member or for the platform administrator", () => {
    // Legacy roles keep their (empty) back-office navigation; the grant adds just the portal.
    expect(portalLinks("legacy_role", false)).toEqual([]);
    expect(portalLinks("legacy_role", true)).toEqual(["/affiliate-portal"]);
    // A member keeps its own pages and gets the portal after them.
    expect(portalLinks("member", true)).toEqual(["/dashboard", "/team-templates", "/partner-pages", "/team-performance", "/settings/security", "/affiliate-portal"]);
    expect(portalLinks(null, true)).toEqual([]);
    expect(portalLinks(null, true, true)).not.toContain("/affiliate-portal");
  });
});

it("keeps every merchant navigation label aligned with its destination title", () => {
  const labels = navigationForRole("owner").flatMap((group) => group.items.map((item) => ({ href: item.href, label: item.label })));
  const componentTitles: Record<string, string> = { "/team-performance": "src/components/team-performance-dashboard.tsx" };
  for (const { href, label } of labels) {
    const filename = componentTitles[href] ?? `src/app/(app)${href}/page.tsx`;
    const source = readFileSync(path.join(process.cwd(), filename), "utf8");
    const titles = [...source.matchAll(/<PageHeader\b[^>]*?title="([^"]+)"/g)];
    expect(titles, `${href}: expected one literal PageHeader title`).toHaveLength(1);
    const title = titles[0][1];
    expect(title, href).toBe(label);
  }
  expect(labels).toMatchSnapshot();
});

describe("settings hub role and feature filtering", () => {
  const hubGroups = (role: string | null, isPlatformAdmin = false, modules?: readonly VendorFeatureModule[]) =>
    Object.fromEntries(settingsHubForRole(role, isPlatformAdmin, modules).map((group) => [group.label, group.items.map((item) => item.href)]));
  const allHubLinks = settingsGroups.flatMap((group) => group.items.map((item) => item.href));

  it("shows the owner every settings and billing page", () => {
    expect(hubLinksFor("owner")).toEqual(allHubLinks);
    expect(Object.keys(hubGroups("owner"))).toEqual(["帳號與安全", "工作區", "系統設定", "帳務與方案"]);
  });

  it("hides only the owner-only LINE page from an admin", () => {
    expect(hubLinksFor("admin")).toEqual(allHubLinks.filter((href) => href !== "/settings/line"));
  });

  it("gives an accountant billing pages and personal security, nothing else", () => {
    const groups = hubGroups("accountant");
    expect(Object.keys(groups)).toEqual(["帳號與安全", "帳務與方案"]);
    expect(groups["帳號與安全"]).toEqual(["/settings/security"]);
    expect(groups["帳務與方案"]).toHaveLength(9);
  });

  it("gives support only personal security", () => {
    expect(hubGroups("support")).toEqual({ "帳號與安全": ["/settings/security"] });
  });

  it("gives partners, platform administrators and unknown roles an empty hub", () => {
    expect(settingsHubForRole("partner")).toEqual([]);
    expect(settingsHubForRole("partner", false, ["billing"])).toEqual([]);
    expect(settingsHubForRole(null, true)).toEqual([]);
    expect(settingsHubForRole("owner", true)).toEqual([]);
    expect(settingsHubForRole("member")).toEqual([]);
    expect(settingsHubForRole(null)).toEqual([]);
  });

  it("drops pages whose module is disabled", () => {
    const withoutAny = hubLinksFor("owner", false, []);
    for (const href of ["/billing/usage", "/billing/payment-methods", "/billing/plans", "/billing/invoices", "/billing/settlements", "/billing/payouts", "/affiliates/commissions", "/billing/course-payouts"]) {
      expect(withoutAny, href).not.toContain(href);
    }
    // Pages without a feature gate stay available.
    expect(withoutAny).toEqual(expect.arrayContaining(["/billing/electronic-invoices", "/settings/security", "/settings/brand", "/onboarding", "/settings/features"]));

    const affiliateOnly = hubLinksFor("accountant", false, ["affiliate_program"]);
    expect(affiliateOnly).toContain("/affiliates/commissions");
    expect(affiliateOnly).not.toContain("/billing/course-payouts");
    expect(hubLinksFor("accountant", false, ["tax_remuneration"])).toEqual(expect.arrayContaining(["/billing/payouts", "/billing/course-payouts"]));
  });

  it("keeps an ungated billing page when every module is disabled", () => {
    expect(hubGroups("accountant", false, [])["帳務與方案"]).toEqual(["/billing/electronic-invoices"]);
  });

  it("only offers the sidebar entry when the hub has a page to show", () => {
    expect(linksFor("owner")).toContain("/settings");
    expect(linksFor("member")).not.toContain("/settings");
    expect(linksFor(null, true)).not.toContain("/settings");
    expect(navigationForRole("partner")).toEqual([expect.objectContaining({ label: "夥伴專區", items: [expect.objectContaining({ label: "夥伴入口" })] })]);
  });

  it("keeps every hub label aligned with its destination title", () => {
    for (const { href, label } of settingsGroups.flatMap((group) => group.items)) {
      const source = readFileSync(path.join(process.cwd(), `src/app/(app)${href}/page.tsx`), "utf8");
      const titles = [...source.matchAll(/<PageHeader\b[^>]*?\btitle="([^"]+)"/g)].map((match) => match[1]);
      expect(titles, href).toContain(label);
    }
  });

  it("describes every hub page", () => {
    for (const item of settingsGroups.flatMap((group) => group.items)) expect(item.description?.length, item.href).toBeGreaterThan(0);
  });
});

describe("sidebar group defaults by sales project flow", () => {
  const groupExpanded = (html: string, label: string) => {
    const match = html.match(new RegExp(`<button[^>]*aria-expanded="(true|false)"[^>]*>${label}<`, "u"));
    expect(match, `${label} group header`).not.toBeNull();
    return match![1] === "true";
  };
  const defaults = (html: string) => Object.fromEntries(["銷講中心", "成交管理", "互動與行銷", "夥伴成長"].map((label) => [label, groupExpanded(html, label)]));

  it("keeps the core groups open and collapses the secondary partner group without a project", () => {
    expect(defaults(renderShell({ memberRole: "owner" }))).toEqual({ 銷講中心: true, 成交管理: true, 互動與行銷: true, 夥伴成長: false });
  });

  it("collapses only the partner group for a live project", () => {
    expect(defaults(renderShell({ memberRole: "owner", primaryFlow: "live" }))).toEqual({ 銷講中心: true, 成交管理: true, 互動與行銷: true, 夥伴成長: false });
  });

  it("collapses live-only groups for a consultation project", () => {
    expect(defaults(renderShell({ memberRole: "owner", primaryFlow: "consultation" }))).toEqual({ 銷講中心: false, 成交管理: true, 互動與行銷: false, 夥伴成長: false });
  });

  it("only collapses: every permitted entry is still rendered for a consultation project", () => {
    const collapsed = renderShell({ memberRole: "owner", primaryFlow: "consultation" });
    const expanded = renderShell({ memberRole: "owner" });
    for (const href of linksFor("owner")) {
      expect(collapsed, href).toContain(`href="${href}"`);
      expect(expanded, href).toContain(`href="${href}"`);
    }
  });

  it("resolves the default per group flows", () => {
    expect(isGroupExpandedByDefault({}, "consultation")).toBe(true);
    expect(isGroupExpandedByDefault({ flows: ["live"] }, null)).toBe(true);
    expect(isGroupExpandedByDefault({ flows: ["live"] }, "live")).toBe(true);
    expect(isGroupExpandedByDefault({ flows: ["live"] }, "consultation")).toBe(false);
    expect(isGroupExpandedByDefault({ flows: [] }, null)).toBe(false);
    expect(isGroupExpandedByDefault({ flows: [] }, "live")).toBe(false);
  });
});

describe("navigation naming and icons", () => {
  const allGroups = [
    ...navigationForRole("owner", false, undefined, { hasPartnerPortal: true }),
    ...navigationForRole(null, true),
    ...settingsHubForRole("owner"),
  ];
  const allItems = allGroups.flatMap((group) => group.items);

  it("never gives a group the same name as one of its entries when the group shows a header", () => {
    for (const group of allGroups) {
      if (group.items.length < 2) continue;
      expect(group.items.map((item) => item.label), group.label).not.toContain(group.label);
    }
    expect(navigationForRole("owner").map((group) => group.label)).toEqual(["總覽與專案", "銷講中心", "成交管理", "互動與行銷", "夥伴成長", "系統管理"]);
  });

  it("gives every distinct page its own icon and every page a distinct label", () => {
    const byHref = new Map(allItems.map((item) => [item.href, item]));
    const items = [...byHref.values()];
    const duplicateIcons = items.filter((item, index) => items.findIndex((other) => other.icon === item.icon) !== index).map((item) => `${item.href} ${item.label}`);
    expect(duplicateIcons).toEqual([]);
    const labels = items.map((item) => item.label);
    expect(labels.filter((label, index) => labels.indexOf(label) !== index)).toEqual([]);
  });
});

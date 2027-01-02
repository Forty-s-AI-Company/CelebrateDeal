import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../../src/lib/password";
import { seedBetaAgreementForLogin } from "./helpers/beta-agreement";

const db = new PrismaClient();
const password = "Wp88SyntheticPassword!";
const workspaceRoot = process.cwd();

// This is deliberately a guard-family matrix rather than another collection
// of one-route runners. Every protected page must declare one of these shared
// guards; the browser cases below exercise each resulting authorization
// contract with synthetic users only.
const guardFamilies = {
  vendorContext: ["requireVendorContext(", "requireVendor("],
  vendorManagerMember: ["requireVendorManagerMember("],
  vendorSupportMember: ["requireVendorSupportMember("],
  vendorOwner: ["requireVendorOwner("],
  vendorManager: ["requireVendorManager(", "requireVendorManagerContext("],
  vendorFinance: ["requireVendorFinance(", "requireVendorOwnerFinance("],
  authenticated: ["requireAuth("],
  platformFinance: ["requireFinanceAdmin("],
} as const;

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(120_000);

function pageFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) return pageFiles(entryPath);
    return entry.isFile() && entry.name === "page.tsx" ? [entryPath] : [];
  });
}

function guardFor(source: string) {
  // Some pages compose `requireAuth` with a stricter vendor guard. Classify
  // those by the strictest guard so one route is counted once, not twice.
  const priority = ["platformFinance", "vendorFinance", "vendorOwner", "vendorSupportMember", "vendorManagerMember", "vendorManager", "vendorContext", "authenticated"] as const;
  const matching = priority.filter((family) => guardFamilies[family].some((call) => source.includes(call)));

  expect(matching, "每一個受保護 page 必須明確使用一個共同 authorization guard").not.toHaveLength(0);
  return matching[0];
}

const VENDOR_HOME = /\/dashboard$/;
const PLATFORM_ADMIN_MFA_SETUP = "/mfa/setup?next=%2Fadmin%2Fbilling%2Fdashboard";

async function login(page: Page, email: string, expectedUrl: RegExp | string) {
  await page.goto("/login");
  await seedBetaAgreementForLogin(db, email);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("密碼").fill(password);
  await page.getByRole("button", { name: "登入" }).click();
  // Synthetic accounts start without an enrolled factor. Vendor roles reach
  // their home page; a platform administrator is sent to MFA setup because the
  // finance back office requires an enrolled factor.
  await expect(page).toHaveURL(expectedUrl);
}

async function signedInPage(browser: Browser, email: string, expectedUrl: RegExp | string = VENDOR_HOME) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await login(page, email, expectedUrl);
  return { context, page };
}

test("WP-88 verifies every guarded page belongs to a browser-proven direct-URL guard family", async ({ browser }) => {
  const protectedRoots = [
    path.join(workspaceRoot, "src", "app", "(app)"),
    path.join(workspaceRoot, "src", "app", "admin"),
  ];
  const sourceFiles = protectedRoots.flatMap(pageFiles);
  const familyCounts = Object.fromEntries(Object.keys(guardFamilies).map((family) => [family, 0])) as Record<string, number>;

  for (const sourceFile of sourceFiles) {
    familyCounts[guardFor(readFileSync(sourceFile, "utf8"))] += 1;
  }

  // These counts are intentionally exact. A new protected page must update
  // this matrix, so it cannot silently evade direct-URL review.
  expect(sourceFiles).toHaveLength(111);
  expect(familyCounts).toEqual({
    vendorContext: 10,
    vendorManagerMember: 3,
    vendorSupportMember: 2,
    vendorOwner: 2,
    vendorManager: 62,
    vendorFinance: 12,
    authenticated: 1,
    platformFinance: 19,
  });
  // 平台推薦「推薦朋友」：任何後台角色都能進（只看自己的推薦碼與成績），所以是 vendorContext。
  const referralsPage = path.join(workspaceRoot, "src", "app", "(app)", "referrals", "page.tsx");
  expect(sourceFiles).toContain(referralsPage);
  expect(guardFor(readFileSync(referralsPage, "utf8"))).toBe("vendorContext");
  // A22-07: a member's own course shares, open to every back-office role.
  const courseEarningsPage = path.join(workspaceRoot, "src", "app", "(app)", "course-earnings", "page.tsx");
  expect(sourceFiles).toContain(courseEarningsPage);
  expect(guardFor(readFileSync(courseEarningsPage, "utf8"))).toBe("vendorContext");
  const courseCommunityPage=path.join(workspaceRoot,"src","app","(app)","products","[id]","community","page.tsx");
  expect(sourceFiles).toContain(courseCommunityPage);
  expect(guardFor(readFileSync(courseCommunityPage,"utf8"))).toBe("vendorManager");
  // 一頁式網站範本庫：與 /landing-pages 相同，只限 owner／admin（support、accountant、partner 被拒）。
  const landingPageTemplatesPage = path.join(workspaceRoot, "src", "app", "(app)", "landing-pages", "templates", "page.tsx");
  expect(sourceFiles).toContain(landingPageTemplatesPage);
  expect(guardFor(readFileSync(landingPageTemplatesPage, "utf8"))).toBe("vendorManager");
  // F-3 Email 追銷序列（list、new、edit）：owner／admin 才能管理，與訊息模板相同；另受 email_sequences 開關。
  for (const segments of [["page.tsx"], ["new", "page.tsx"], ["[id]", "edit", "page.tsx"]]) {
    const sequencePage = path.join(workspaceRoot, "src", "app", "(app)", "messages", "sequences", ...segments);
    expect(sourceFiles).toContain(sequencePage);
    expect(guardFor(readFileSync(sequencePage, "utf8"))).toBe("vendorManager");
    expect(readFileSync(sequencePage, "utf8")).toContain('requireFeatureOrNotFound(vendor, "email_sequences")');
  }
  // F-4: 自動化設定改為 owner／admin（與漏斗內的自動化、訊息模板一致），不再是 owner 限定。
  // 其中自訂 LINE 推播動作只限 owner（2026-11-14），由頁面內與 Server Action 判斷，守門函式不變。
  const automationsPage = path.join(workspaceRoot, "src", "app", "(app)", "settings", "automations", "page.tsx");
  expect(sourceFiles).toContain(automationsPage);
  expect(guardFor(readFileSync(automationsPage, "utf8"))).toBe("vendorManagerMember");
  // 設定 hub: any signed-in back-office member; the page itself filters links by role and feature.
  const settingsHubPage = path.join(workspaceRoot, "src", "app", "(app)", "settings", "page.tsx");
  expect(sourceFiles).toContain(settingsHubPage);
  expect(guardFor(readFileSync(settingsHubPage, "utf8"))).toBe("vendorContext");
  // F-001: closed-beta grants are platform-admin only.
  const vendorFeaturesPage = path.join(workspaceRoot, "src", "app", "admin", "vendor-features", "page.tsx");
  expect(sourceFiles).toContain(vendorFeaturesPage);
  expect(guardFor(readFileSync(vendorFeaturesPage, "utf8"))).toBe("platformFinance");
  // A20-07: the platform-wide affiliate commission list is platform-admin only.
  const affiliateCommissionsPage = path.join(workspaceRoot, "src", "app", "admin", "billing", "affiliate-commissions", "page.tsx");
  expect(sourceFiles).toContain(affiliateCommissionsPage);
  expect(guardFor(readFileSync(affiliateCommissionsPage, "utf8"))).toBe("platformFinance");
  // A21-10: every referrer's level, commission total and agreed rates are platform-admin only.
  const platformReferrersPage = path.join(workspaceRoot, "src", "app", "admin", "billing", "platform-referrers", "page.tsx");
  expect(sourceFiles).toContain(platformReferrersPage);
  expect(guardFor(readFileSync(platformReferrersPage, "utf8"))).toBe("platformFinance");
  // Closed-beta merchant invitations are platform-admin only.
  const merchantInvitationsPage = path.join(workspaceRoot, "src", "app", "admin", "merchant-invitations", "page.tsx");
  expect(sourceFiles).toContain(merchantInvitationsPage);
  expect(guardFor(readFileSync(merchantInvitationsPage, "utf8"))).toBe("platformFinance");
  // Accounts a login email change revert put on security hold: platform support only.
  const accountHoldsPage = path.join(workspaceRoot, "src", "app", "admin", "account-holds", "page.tsx");
  expect(sourceFiles).toContain(accountHoldsPage);
  expect(guardFor(readFileSync(accountHoldsPage, "utf8"))).toBe("platformFinance");
  // A6: cross-vendor refund search and the pending-refund list are platform finance only.
  const refundSearchPage = path.join(workspaceRoot, "src", "app", "admin", "billing", "refunds", "page.tsx");
  expect(sourceFiles).toContain(refundSearchPage);
  expect(guardFor(readFileSync(refundSearchPage, "utf8"))).toBe("platformFinance");

  // Follow-up review MINOR-1: the sign-out confirmation pages stay outside the
  // protected roots on purpose. Everyone who can still sign out (unverified MFA,
  // enrolment, beta agreement, suspended vendor, learners) must reach them, so
  // they use no guard and read no account or tenant data, only whether this
  // browser still holds a session cookie.
  for (const confirmPage of [
    path.join(workspaceRoot, "src", "app", "logout", "page.tsx"),
    path.join(workspaceRoot, "src", "app", "portal", "[vendorSlug]", "logout", "page.tsx"),
  ]) {
    expect(sourceFiles).not.toContain(confirmPage);
    expect(readFileSync(confirmPage, "utf8")).not.toMatch(/getDb\(|getCurrentAuth\(|requireStudentPortalSession\(|getCurrentStudentPortalSession\(/u);
  }

  const suffix = randomUUID().replace(/-/g, "");
  const vendor = await db.vendor.create({
    data: {
      betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], enabledFeatureModules: ["funnel_builder", "live_webinar", "affiliate_program", "tax_remuneration", "analytics_advanced", "consultation_booking"],
      name: `WP88 Guard Matrix ${suffix}`,
      slug: `wp88-guard-${suffix}`,
      email: `wp88-vendor-${suffix}@celebratedeal.test`,
      primaryColor: "#2563eb",
      ctaColor: "#f97316",
      tracking: { create: {} },
    },
  });
  const [owner, admin, accountant, member, platformAdmin] = await Promise.all([
    db.user.create({ data: { email: `wp88-owner-${suffix}@celebratedeal.test`, name: "WP88 Owner", passwordHash: hashPassword(password), status: "active", memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } } } }),
    db.user.create({ data: { email: `wp88-admin-${suffix}@celebratedeal.test`, name: "WP88 Admin", passwordHash: hashPassword(password), status: "active", memberships: { create: { vendorId: vendor.id, role: "admin", status: "active" } } } }),
    db.user.create({ data: { email: `wp88-accountant-${suffix}@celebratedeal.test`, name: "WP88 Accountant", passwordHash: hashPassword(password), status: "active", memberships: { create: { vendorId: vendor.id, role: "accountant", status: "active" } } } }),
    db.user.create({ data: { email: `wp88-member-${suffix}@celebratedeal.test`, name: "WP88 Member", passwordHash: hashPassword(password), status: "active", memberships: { create: { vendorId: vendor.id, role: "member", status: "active" } } } }),
    db.user.create({ data: { email: `wp88-platform-${suffix}@celebratedeal.test`, name: "WP88 Platform Admin", passwordHash: hashPassword(password), platformRole: "platform_admin", status: "active" } }),
  ]);
  const contexts: BrowserContext[] = [];

  const enableSyntheticMfa = async (userId: string) => {
    // The guard only requires an enrolled factor and a verified local session.
    // This marker is synthetic and is never decrypted, logged, or sent out.
    await db.userMfaFactor.create({ data: { userId, secretEncrypted: "wp88-test-only-guard-marker" } });
    await db.userSession.updateMany({ where: { userId, revokedAt: null }, data: { mfaVerifiedAt: new Date() } });
  };

  try {
    const anonymous = await browser.newContext();
    contexts.push(anonymous);
    const anonymousPage = await anonymous.newPage();
    for (const protectedPath of ["/dashboard", "/settings", "/products/new", "/billing/usage", "/team-templates", "/admin/billing/dashboard", "/admin/billing/refunds", "/admin/billing/affiliate-commissions", "/admin/billing/platform-referrers", "/admin/account-holds", "/admin/audit-logs"]) {
      await anonymousPage.goto(protectedPath);
      await expect(anonymousPage).toHaveURL(/\/login(?:\?|$)/);
      await expect(anonymousPage.getByRole("button", { name: "登入" })).toBeVisible();
    }

    // Without a session the sign-out confirmation offers no sign-out, only the way back in.
    const logoutConfirmResponse = await anonymousPage.goto("/logout");
    expect(logoutConfirmResponse?.status()).toBe(200);
    await expect(anonymousPage.getByRole("heading", { name: "你已經登出了" })).toBeVisible();
    await expect(anonymousPage.getByRole("button", { name: "登出", exact: true })).toHaveCount(0);

    const publicResponse = await anonymousPage.goto("/login");
    expect(publicResponse?.status()).toBe(200);
    await expect(anonymousPage.getByRole("button", { name: "登入" })).toBeVisible();

    const ownerSession = await signedInPage(browser, owner.email);
    contexts.push(ownerSession.context);
    await enableSyntheticMfa(owner.id);
    await ownerSession.page.goto("/dashboard");
    await expect(ownerSession.page.getByRole("heading", { name: "營運總覽" })).toBeVisible();
    // A signed-in member reaching the confirmation (a stale sign-out) gets one fresh sign-out button.
    await ownerSession.page.goto("/logout");
    await expect(ownerSession.page.getByRole("heading", { name: "確認登出" })).toBeVisible();
    await expect(ownerSession.page.getByRole("button", { name: "登出", exact: true })).toHaveCount(1);
    await ownerSession.page.goto("/team-templates");
    await expect(ownerSession.page.getByRole("heading", { name: "團隊模板", exact: true })).toBeVisible();
    await ownerSession.page.goto("/billing/usage");
    await expect(ownerSession.page).toHaveURL(/\/billing\/usage$/);
    await expect(ownerSession.page.getByRole("heading", { name: "用量與扣點" })).toBeVisible();

    // 設定 hub: grouped links filtered by role and feature, keyboard reachable, with a back link on sub-pages.
    await ownerSession.page.goto("/settings");
    await expect(ownerSession.page).toHaveURL(/\/settings$/);
    await expect(ownerSession.page.getByRole("heading", { name: "設定", level: 1, exact: true })).toBeVisible();
    for (const group of ["帳號與安全", "工作區", "系統設定", "帳務與方案"]) {
      await expect(ownerSession.page.getByRole("heading", { name: group, level: 2, exact: true })).toBeVisible();
    }
    // :visible: the mobile copy of the 上線任務 panel (hidden at this width, but inside main) links to /settings/brand too;
    // the hub should offer exactly one link a person can see or tab to.
    for (const href of ["/settings/security", "/settings/brand", "/settings/line", "/billing/usage", "/affiliates/commissions"]) {
      await expect(ownerSession.page.locator(`main a[href="${href}"]:visible`)).toHaveCount(1);
    }
    await ownerSession.page.locator('main a[href="/settings/security"]').focus();
    await ownerSession.page.keyboard.press("Tab");
    await expect(ownerSession.page.locator("main a:focus")).toHaveAttribute("href", "/settings/brand");
    await ownerSession.page.goto("/settings/brand");
    await ownerSession.page.getByRole("link", { name: "返回設定" }).click();
    await expect(ownerSession.page).toHaveURL(/\/settings$/);

    const adminSession = await signedInPage(browser, admin.email);
    await adminSession.page.goto("/settings");
    await expect(adminSession.page.getByRole("heading", { name: "設定", level: 1, exact: true })).toBeVisible();
    await expect(adminSession.page.locator('main a[href="/settings/brand"]:visible')).toHaveCount(1);
    await expect(adminSession.page.locator('main a[href="/settings/automations"]:visible')).toHaveCount(1);
    await expect(adminSession.page.locator('main a[href="/settings/line"]')).toHaveCount(0);
    contexts.push(adminSession.context);
    await adminSession.page.goto("/products/new");
    await expect(adminSession.page).toHaveURL(/\/products\/new$/);
    await expect(adminSession.page.getByRole("heading", { name: "新增商品" })).toBeVisible();
    await adminSession.page.goto("/settings/automations");
    await expect(adminSession.page).toHaveURL(/\/settings\/automations$/);
    await expect(adminSession.page.getByRole("heading", { name: "自動化", level: 1, exact: true })).toBeVisible();
    // Owner decision 2026-11-14: an admin manages automations but cannot set up a custom LINE push.
    await expect(adminSession.page.getByText("LINE 推播僅限擁有者設定。", { exact: true }).first()).toBeVisible();
    await expect(adminSession.page.locator('input[name="actionLine"]')).toHaveCount(0);
    await ownerSession.page.goto("/settings/automations");
    await expect(ownerSession.page.getByRole("heading", { name: "自動化", level: 1, exact: true })).toBeVisible();
    await expect(ownerSession.page.locator('input[name="actionLine"]')).toHaveCount(1);

    const accountantSession = await signedInPage(browser, accountant.email);
    contexts.push(accountantSession.context);
    await accountantSession.page.goto("/products/new");
    await expect(accountantSession.page).toHaveURL(/\/dashboard\?error=insufficient_role$/);
    await expect(accountantSession.page.getByRole("heading", { name: "新增商品" })).toHaveCount(0);

    await accountantSession.page.goto("/settings");
    await expect(accountantSession.page.getByRole("heading", { name: "設定", level: 1, exact: true })).toBeVisible();
    await expect(accountantSession.page.locator('main a[href="/billing/invoices"]')).toHaveCount(1);
    await expect(accountantSession.page.locator('main a[href="/settings/security"]')).toHaveCount(1);
    for (const hidden of ["/settings/brand", "/settings/team", "/settings/line", "/settings/automations", "/onboarding"]) {
      await expect(accountantSession.page.locator(`main a[href="${hidden}"]`)).toHaveCount(0);
    }
    await accountantSession.page.goto("/settings/automations");
    await expect(accountantSession.page).toHaveURL(/\/dashboard\?error=insufficient_role$/);
    await expect(accountantSession.page.getByRole("heading", { name: "自動化", level: 1, exact: true })).toHaveCount(0);

    const memberSession = await signedInPage(browser, member.email);
    contexts.push(memberSession.context);
    await memberSession.page.goto("/settings");
    await expect(memberSession.page).toHaveURL(/\/dashboard\?error=insufficient_role$/);
    await memberSession.page.goto("/billing/usage");
    await expect(memberSession.page).toHaveURL(/\/dashboard\?error=insufficient_role$/);
    await expect(memberSession.page.getByRole("heading", { name: "用量與扣點" })).toHaveCount(0);

    const platformSession = await signedInPage(browser, platformAdmin.email, PLATFORM_ADMIN_MFA_SETUP);
    contexts.push(platformSession.context);
    await expect(platformSession.page.getByRole("heading", { name: "財務總覽" })).toHaveCount(0);
    await enableSyntheticMfa(platformAdmin.id);
    const platformResponse = await platformSession.page.goto("/admin/billing/dashboard");
    await expect(platformSession.page).toHaveURL(/\/admin\/billing\/dashboard$/);
    expect(platformResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "財務總覽" })).toBeVisible();
    const invitationsResponse = await platformSession.page.goto("/admin/merchant-invitations");
    await expect(platformSession.page).toHaveURL(/\/admin\/merchant-invitations$/);
    expect(invitationsResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "商家邀請", exact: true })).toBeVisible();
    const holdsResponse = await platformSession.page.goto("/admin/account-holds");
    await expect(platformSession.page).toHaveURL(/\/admin\/account-holds$/);
    expect(holdsResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "帳號安全暫停", exact: true })).toBeVisible();
    const refundsResponse = await platformSession.page.goto("/admin/billing/refunds");
    await expect(platformSession.page).toHaveURL(/\/admin\/billing\/refunds$/);
    expect(refundsResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "退款搜尋", exact: true })).toBeVisible();
    const commissionsResponse = await platformSession.page.goto("/admin/billing/affiliate-commissions");
    await expect(platformSession.page).toHaveURL(/\/admin\/billing\/affiliate-commissions$/);
    expect(commissionsResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "聯盟佣金查詢", exact: true })).toBeVisible();
    const referrersResponse = await platformSession.page.goto("/admin/billing/platform-referrers");
    await expect(platformSession.page).toHaveURL(/\/admin\/billing\/platform-referrers$/);
    expect(referrersResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "平台推薦人", exact: true })).toBeVisible();
    // WO-D5: the MFA verification above is recent, so the audit log search opens.
    const auditLogsResponse = await platformSession.page.goto("/admin/audit-logs");
    await expect(platformSession.page).toHaveURL(/\/admin\/audit-logs$/);
    expect(auditLogsResponse?.status()).toBe(200);
    await expect(platformSession.page.getByRole("heading", { name: "稽核紀錄查詢", exact: true })).toBeVisible();

    await ownerSession.page.goto("/admin/billing/dashboard");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "財務總覽" })).toHaveCount(0);
    await ownerSession.page.goto("/admin/merchant-invitations");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "商家邀請", exact: true })).toHaveCount(0);
    await ownerSession.page.goto("/admin/account-holds");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "帳號安全暫停", exact: true })).toHaveCount(0);
    await ownerSession.page.goto("/admin/billing/refunds");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "退款搜尋", exact: true })).toHaveCount(0);
    await ownerSession.page.goto("/admin/billing/affiliate-commissions");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "聯盟佣金查詢", exact: true })).toHaveCount(0);
    await ownerSession.page.goto("/admin/billing/platform-referrers");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "平台推薦人", exact: true })).toHaveCount(0);
    await ownerSession.page.goto("/admin/audit-logs");
    await expect(ownerSession.page).toHaveURL(/\/dashboard$/);
    await expect(ownerSession.page.getByRole("heading", { name: "稽核紀錄查詢", exact: true })).toHaveCount(0);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await db.vendor.deleteMany({ where: { id: vendor.id } });
    await db.user.deleteMany({ where: { id: { in: [owner.id, admin.id, accountant.id, member.id, platformAdmin.id] } } });
    await db.$disconnect();
  }
});

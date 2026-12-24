import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireFinanceAdmin: vi.fn(), findMany: vi.fn(), heldGroupBy: vi.fn(), queryRaw: vi.fn(),
  subscriptions: vi.fn(), limits: vi.fn(), counters: vi.fn(), ledger: vi.fn(), withoutPlan: vi.fn(), betaPlan: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ requireFinanceAdmin: mocks.requireFinanceAdmin }));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  vendor: { findMany: mocks.findMany, count: mocks.withoutPlan }, commerceEntitlement: { groupBy: mocks.heldGroupBy }, $queryRaw: mocks.queryRaw,
  vendorSubscription: { findMany: mocks.subscriptions }, vendorUsageLimit: { findMany: mocks.limits }, billingPlan: { findUnique: mocks.betaPlan },
  streamUsageMonthlyCounter: { findMany: mocks.counters }, streamUsageLedgerEntry: { groupBy: mocks.ledger },
}) }));
vi.mock("@/app/actions/vendor-beta-feature-actions", () => ({ updateVendorBetaFeatureGrantsAction: vi.fn() }));
vi.mock("@/app/actions/vendor-suspension-actions", () => ({ suspendVendorAction: vi.fn(), resumeVendorAction: vi.fn(), releaseHeldEntitlementsAction: vi.fn() }));
vi.mock("@/app/actions/beta-plan-actions", () => ({ applyBetaPlanAction: vi.fn(), endBetaPlanAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

import AdminVendorFeaturesPage from "./page";

const SAVED = "已儲存，商家下次載入頁面即生效。";

async function render(searchParams: Record<string, string>) {
  return renderToStaticMarkup(await AdminVendorFeaturesPage({ searchParams: Promise.resolve(searchParams) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireFinanceAdmin.mockResolvedValue({ user: { id: "admin-1" } });
  mocks.heldGroupBy.mockResolvedValue([]);
  mocks.queryRaw.mockReset();
  for (const read of [mocks.subscriptions, mocks.limits, mocks.counters, mocks.ledger]) read.mockReset().mockResolvedValue([]);
  mocks.withoutPlan.mockReset().mockResolvedValue(2);
  mocks.betaPlan.mockReset().mockResolvedValue(null);
  mocks.findMany.mockResolvedValue([
    { id: "vendor-1", name: "商家甲", slug: "a", betaFeatureGrants: [] },
    { id: "vendor-2", name: "商家乙", slug: "b", betaFeatureGrants: ["billing"] },
  ]);
});

describe("/admin/vendor-features route", () => {
  it("gives every card an anchor id and a submit button with pending copy", async () => {
    const html = await render({});
    expect(html).toContain('id="vendor-vendor-1"');
    expect(html).toContain('id="vendor-vendor-2"');
    expect(html).toContain("儲存設定");
    expect(html).not.toContain(SAVED);
  });

  it("offers the email_sequences grant (F-3) per vendor and shows it checked only where granted", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "vendor-1", name: "商家甲", slug: "a", betaFeatureGrants: [] },
      { id: "vendor-2", name: "商家乙", slug: "b", betaFeatureGrants: ["email_sequences"] },
    ]);
    const html = await render({});
    expect(html.split("Email 追銷序列").length - 1).toBe(2);
    const checked = [...html.matchAll(/<input[^>]*value="email_sequences"[^>]*>/gu)].map((match) => match[0]);
    expect(checked).toHaveLength(2);
    expect(checked.filter((input) => input.includes("checked"))).toHaveLength(1);
  });

  it("submits through FormSubmitButton with pending copy", () => {
    const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
    expect(source).toContain("<FormSubmitButton");
    expect(source).toContain('pendingChildren="儲存中…"');
    expect(source).toContain('pendingMessage="正在儲存，請勿重複送出。"');
  });

  it("shows the saved message inside the saved vendor's card only", async () => {
    const html = await render({ saved: "1", vendor: "vendor-2" });
    expect(html.split(SAVED).length - 1).toBe(1);
    const card = html.slice(html.indexOf('id="vendor-vendor-2"'));
    expect(card).toContain(SAVED);
    expect(html.slice(html.indexOf('id="vendor-vendor-1"'), html.indexOf('id="vendor-vendor-2"'))).not.toContain(SAVED);
    expect(html).toContain('data-feedback="saved"');
  });

  it("shows a conflict inside the card with error styling", async () => {
    const html = await render({ error: "conflict", vendor: "vendor-1" });
    expect(html).toContain('data-feedback="error"');
    expect(html).toContain("設定在你送出前已被其他人更新");
  });

  it("falls back to the page header when the vendor is missing or unknown", async () => {
    for (const params of [{ saved: "1" }, { saved: "1", vendor: "ghost" }] as Array<Record<string, string>>) {
      const html = await render(params);
      expect(html.split(SAVED).length - 1).toBe(1);
      expect(html).not.toContain("data-feedback");
      expect(html).not.toContain("ghost");
    }
    expect(await render({ error: "not_found" })).toContain("找不到這個商家");
  });

  it("offers suspension per vendor and shows a suspended vendor's state with a resume control (F-036)", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "vendor-1", name: "商家甲", slug: "a", betaFeatureGrants: [], suspendedAt: null, suspendedReason: null },
      { id: "vendor-2", name: "商家乙", slug: "b", betaFeatureGrants: [], suspendedAt: new Date("2026-11-03T01:00:00.000Z"), suspendedReason: "合成：違規" },
    ]);
    const html = await render({});
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ suspendedAt: true, suspendedReason: true }) }));
    const first = html.slice(html.indexOf('id="vendor-suspension-vendor-1"'), html.indexOf('id="vendor-vendor-2"'));
    expect(first).toContain("凍結商家");
    expect(first).toContain('name="reason"');
    const second = html.slice(html.indexOf('id="vendor-suspension-vendor-2"'));
    expect(second).toContain("解除凍結");
    expect(second).toContain("合成：違規");
    expect(html).toContain("已凍結");
    // The step-up notice is rendered for the operation.
    expect(html).toContain("凍結或解除凍結商家");
  });

  it("offers a release retry only for an active vendor that still has held paid access", async () => {
    mocks.heldGroupBy.mockResolvedValue([{ vendorId: "vendor-2", _count: { _all: 3 } }]);
    const html = await render({});
    expect(html).not.toContain('id="vendor-release-vendor-1"');
    expect(html).toContain('id="vendor-release-vendor-2"');
    expect(html).toContain("有 3 筆已付款但尚未開通的權限");
  });

  it("shows signup to first publish and onboarding completion per vendor, with an all-vendor summary from the tracking start (A7-08)", async () => {
    const since = new Date("2026-12-09T04:00:00.000Z");
    const signup = new Date("2026-12-10T00:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    mocks.queryRaw.mockImplementation(async (query: { sql: string }) => query.sql.includes("_prisma_migrations")
      ? [{ finished_at: since }]
      : [{ tracked: 240, untracked: 7, published: 120, medianToFirstPublishMs: 2.5 * day, onboarded: 60, medianToOnboardingCompletedMs: 3 * 60 * 60 * 1000 }]);
    mocks.findMany.mockResolvedValue([
      { id: "vendor-1", name: "商家甲", slug: "a", betaFeatureGrants: [], createdAt: signup, firstPublishedAt: new Date(signup.getTime() + 2.5 * day), onboardingCompletedAt: new Date(signup.getTime() + 3 * 60 * 60 * 1000) },
      { id: "vendor-2", name: "商家乙", slug: "b", betaFeatureGrants: [], createdAt: new Date("2026-11-01T00:00:00.000Z"), firstPublishedAt: null, onboardingCompletedAt: null },
    ]);
    const html = await render({});
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ createdAt: true, firstPublishedAt: true, onboardingCompletedAt: true }) }));
    // The counts come from the aggregate over every vendor, not from the 2 listed rows.
    expect(html).toContain("起註冊的 240 家商家）");
    expect(html).toContain("已首次發布 120 家；從註冊到首次發布的中位數：2.5 天");
    expect(html).toContain("已完成上線導引 60 家；從註冊到完成的中位數：3 小時");
    expect(html).toContain("另有 7 家在紀錄開始前註冊，不列入上面的統計。");
    const first = html.slice(html.indexOf('id="vendor-vendor-1"'), html.indexOf('id="vendor-vendor-2"'));
    expect(first).toContain("（註冊後 2.5 天）");
    expect(first).toContain("（註冊後 3 小時）");
    expect(first).not.toContain("不列入統計");
    const second = html.slice(html.indexOf('id="vendor-vendor-2"'));
    expect(second).toContain("（紀錄開始前註冊，不列入統計）");
    expect(second).toContain("首次發布：尚未發布");
    expect(second).toContain("上線導引完成：尚未完成");
  });

  it("still lists the vendors when the summary cannot be loaded", async () => {
    mocks.queryRaw.mockRejectedValue(new Error("synthetic aggregate failure"));
    const html = await render({});
    expect(html).not.toContain("上線成效");
    expect(html).toContain('id="vendor-vendor-1"');
  });

  it("shows a suspension result inside the focused vendor's card without the beta-module feedback", async () => {
    const html = await render({ suspension: "suspended", vendor: "vendor-1" });
    expect(html).toContain("已凍結商家");
    expect(html).not.toContain("data-feedback");
    expect(await render({ suspensionError: "reason_required" })).toContain("請填寫凍結原因");
  });
});

function planCard(html: string, vendorId: string) {
  const start = html.indexOf(`id="vendor-plan-${vendorId}"`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

const BETA = { name: "封測方案（Growth 額度）", code: "beta-growth" };
const nextMonth = () => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));

describe("/admin/vendor-features plan and live minutes (A21-05)", () => {
  it("says plainly that a vendor without a plan is unlimited, and how many vendors have none", async () => {
    mocks.withoutPlan.mockResolvedValue(140);
    mocks.counters.mockResolvedValue([{ vendorId: "vendor-1", watchSeconds: 61 }]);
    const html = await render({});
    expect(html).toContain("全部商家中有 140 家還沒有方案");
    const card = planCard(html, "vendor-1");
    expect(card).toContain("沒有方案，直播分鐘不設上限。本月已用 2 分鐘。");
    expect(card).toContain("套用封測方案（每月 90,000 分鐘）");
    expect(card).not.toContain("結束封測方案");
    mocks.withoutPlan.mockResolvedValue(0);
    expect(await render({})).toContain("全部商家都已經有方案");
  });

  it("shows the plan, the enforced limit and this month's use, with only the matching control", async () => {
    mocks.subscriptions.mockResolvedValue([
      { vendorId: "vendor-1", plan: BETA },
      { vendorId: "vendor-2", plan: { name: "Growth", code: "growth" } },
    ]);
    mocks.limits.mockResolvedValue([
      { vendorId: "vendor-1", entitlementStatus: "active", streamMinutesLimit: 90_000, streamMinutesUsed: 0, resetAt: nextMonth() },
      { vendorId: "vendor-2", entitlementStatus: "active", streamMinutesLimit: 90_000, streamMinutesUsed: 0, resetAt: nextMonth() },
    ]);
    mocks.counters.mockResolvedValue([{ vendorId: "vendor-1", watchSeconds: 1_234 * 60 }, { vendorId: "vendor-2", watchSeconds: 90_000 * 60 }]);
    const html = await render({});
    const beta = planCard(html, "vendor-1");
    expect(beta).toContain("封測方案（Growth 額度）");
    expect(beta).toContain("90,000 分鐘");
    expect(beta).toContain("1,234 分鐘");
    expect(beta).toContain("結束後直播分鐘不設上限");
    expect(beta).toMatch(/<textarea[^>]*name="reason"[^>]*required/u);
    expect(beta).not.toContain("套用封測方案（");
    // A paying vendor: neither control, and its exhausted limit is stated.
    const paid = planCard(html, "vendor-2");
    expect(paid).toContain("本月分鐘已用完，直播目前停止播放。");
    expect(paid).not.toContain("<form");
  });

  it("does not call a refunded vendor unlimited, and warns when applying would stop playback at once", async () => {
    mocks.limits.mockResolvedValue([{ vendorId: "vendor-1", entitlementStatus: "revoked", streamMinutesLimit: 90_000, streamMinutesUsed: 0, resetAt: nextMonth() }]);
    mocks.counters.mockResolvedValue([{ vendorId: "vendor-2", watchSeconds: 95_000 * 60 }]);
    const html = await render({});
    expect(planCard(html, "vendor-1")).toContain("方案付款已全額退款，直播目前停止播放。");
    expect(planCard(html, "vendor-1")).not.toContain("沒有方案，直播分鐘不設上限");
    expect(planCard(html, "vendor-2")).toContain("本月已用 95,000 分鐘，套用後直播會立即暫停播放。");
  });

  it("ignores counted minutes whose period already ended, like the playback check does", async () => {
    mocks.limits.mockResolvedValue([
      { vendorId: "vendor-1", entitlementStatus: "active", streamMinutesLimit: 0, streamMinutesUsed: 700, resetAt: new Date("2026-01-01T00:00:00.000Z") },
      { vendorId: "vendor-2", entitlementStatus: "active", streamMinutesLimit: 0, streamMinutesUsed: 700, resetAt: nextMonth() },
    ]);
    mocks.ledger.mockResolvedValue([{ vendorId: "vendor-1", _sum: { watchSeconds: 120 } }]);
    const html = await render({});
    expect(planCard(html, "vendor-1")).toContain("本月已用 2 分鐘");
    expect(planCard(html, "vendor-2")).toContain("本月已用 700 分鐘");
  });

  it("shows the result on the vendor's own card, never an unknown code", async () => {
    const applied = await render({ plan: "applied", vendor: "vendor-2" });
    expect(applied.split("已套用封測方案").length - 1).toBe(1);
    expect(planCard(applied, "vendor-2")).toContain("已套用封測方案");
    // The page jumps to this card, so the card itself says whose it is.
    expect(planCard(applied, "vendor-2")).toMatch(/<h3[^>]*>[^<]+(<!-- -->)?：方案與直播分鐘<\/h3>/u);
    expect(await render({ plan: "already_applied", vendor: "vendor-1" })).toContain("沒有重複建立");
    expect(planCard(await render({ planError: "other_plan_active", vendor: "vendor-1" }), "vendor-1")).toContain('role="alert"');
    expect(await render({ planError: "reason_required" })).toContain("請填寫結束原因");
    const unknown = await render({ planError: "toString", plan: "" });
    expect(unknown).toContain("資料格式不正確");
    expect(unknown).not.toContain("toString");
  });

  it("asks before both actions, naming the vendor, the minutes and what happens", () => {
    const source = readFileSync(new URL("./vendor-plan-card.tsx", import.meta.url), "utf8");
    expect(source).toContain("confirmMessage={`要替「${vendor.name}」套用封測方案嗎？\\n${consequence}封測方案不收費。`}");
    expect(source).toContain("超過後直播會暫停播放");
    expect(source).toContain("confirmMessage={`要結束「${vendor.name}」的封測方案嗎？\\n結束後直播分鐘不設上限");
  });
});

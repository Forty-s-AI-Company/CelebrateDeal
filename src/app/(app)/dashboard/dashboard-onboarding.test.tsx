import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ load: vi.fn(), capture: vi.fn() }));
vi.mock("@/lib/merchant-onboarding-data", () => ({ getOnboardingChecklist: mocks.load }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.capture }));

import {
  buildOnboardingChecklist,
  merchantOnboardingProgress,
  type MerchantOnboardingSignals,
} from "@/lib/merchant-onboarding";
import { DashboardOnboardingCard, DashboardPrimaryAction, type DashboardOnboardingProps } from "./dashboard-onboarding";

const completeSignals: MerchantOnboardingSignals = {
  supportEmailConfigured: true,
  verifiedVendorPaymentMethodCount: 1,
  sellableProductCount: 1,
  activeFormCount: 1,
  activeInteractionRoleCount: 1,
  publishedInteractionScriptCount: 1,
  registrationEmailTemplateCount: 1,
  sellableLiveCount: 1,
  readyVideoCount: 1,
  trackingConfigured: true,
};
const incomplete = buildOnboardingChecklist(merchantOnboardingProgress({ ...completeSignals, activeFormCount: 0 }));
const complete = buildOnboardingChecklist(merchantOnboardingProgress(completeSignals));

const props: DashboardOnboardingProps = {
  vendorId: "vendor-synthetic",
  userId: "user-synthetic",
  memberRole: "owner",
  supportEmailConfigured: true,
  trackingConfigured: false,
  cardBindingRequired: true,
  onboardingCompletionRecorded: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue(incomplete);
});

describe("DashboardPrimaryAction", () => {
  it("is 「繼續：下一步」 to the next step while onboarding is unfinished, with 建立直播 as the secondary button", async () => {
    const html = renderToStaticMarkup(await DashboardPrimaryAction(props));
    expect(html).toContain("繼續：");
    expect(html).toContain("繼續：啟用報名表單");
    expect(html).toContain('href="/forms/new"');
    expect(html).toContain('href="/lives/new"');
    expect(html.indexOf("繼續：")).toBeLessThan(html.indexOf("建立直播"));
    // Exactly one solid main button; 建立直播 is secondary and the conversion colour is not used here.
    expect(html.match(/bg-primary text-white/g)).toHaveLength(1);
    expect(html).toContain("border border-border bg-white");
    expect(html).not.toContain("bg-cta");
    // Same label and link /onboarding uses for its main button.
    expect(incomplete.nextStep).toMatchObject({ href: "/forms/new", actionLabel: "啟用報名表單" });
    // Scoped to this vendor and member, with the same arguments the sidebar uses.
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith("vendor-synthetic", "user-synthetic", true, false, true, false);
  });

  it("goes back to 建立直播 once onboarding is complete", async () => {
    mocks.load.mockResolvedValue(complete);
    const html = renderToStaticMarkup(await DashboardPrimaryAction(props));
    expect(html).toContain("建立直播");
    expect(html).not.toContain("繼續：");
    expect(html).toContain("bg-primary text-white");
    expect(html).not.toContain("bg-cta");
  });

  it.each(["manager", "accountant", "member", null])("stays 建立直播 and reads no onboarding data for role %s", async (role) => {
    const html = renderToStaticMarkup(await DashboardPrimaryAction({ ...props, memberRole: role }));
    expect(html).toContain('href="/lives/new"');
    expect(html).not.toContain("繼續：");
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("falls back to 建立直播 and reports the error when the list cannot load", async () => {
    mocks.load.mockRejectedValue(new Error("db down"));
    const html = renderToStaticMarkup(await DashboardPrimaryAction(props));
    expect(html).toContain("建立直播");
    expect(html).not.toContain("繼續：");
    expect(mocks.capture).toHaveBeenCalledOnce();
  });
});

describe("DashboardOnboardingCard", () => {
  it("shows the unfinished list in the first-screen slot with the same count as /onboarding", async () => {
    const html = renderToStaticMarkup(await DashboardOnboardingCard({ ...props, when: "incomplete" }));
    expect(html).toContain("上線導引");
    expect(html).toContain(`${incomplete.completedSteps} / ${incomplete.totalSteps} 已完成`);
    expect(html).toContain('href="/onboarding"');
    for (const step of incomplete.steps) expect(html).toContain(step.title);
    expect(renderToStaticMarkup(await DashboardOnboardingCard({ ...props, when: "complete" }))).toBe("");
  });

  it("collapses the list on mobile with CSS only (unchecked toggle, list hidden below md) and keeps it open on desktop", async () => {
    const html = renderToStaticMarkup(await DashboardOnboardingCard({ ...props, when: "incomplete" }));
    expect(html).toMatch(/<input id="dashboard-onboarding-toggle" type="checkbox" class="[^"]*md:hidden"/);
    expect(html).not.toMatch(/ checked[ =>/]/);
    expect(html).toMatch(/class="[^"]*\bhidden\b[^"]*group-has-\[:checked\]\/onb:block md:mt-0 md:block"/);
    expect(html).toContain('for="dashboard-onboarding-toggle"');
  });

  it("moves to the end-of-page slot once complete, never both", async () => {
    mocks.load.mockResolvedValue(complete);
    const html = renderToStaticMarkup(await DashboardOnboardingCard({ ...props, when: "complete" }));
    expect(html).toContain(`${complete.totalSteps} / ${complete.totalSteps} 已完成`);
    expect(renderToStaticMarkup(await DashboardOnboardingCard({ ...props, when: "incomplete" }))).toBe("");
  });

  it("counts only applicable steps, like /onboarding", async () => {
    const closed = buildOnboardingChecklist(merchantOnboardingProgress({ ...completeSignals, activeFormCount: 0, platformPaymentRequired: false }));
    mocks.load.mockResolvedValue(closed);
    const html = renderToStaticMarkup(await DashboardOnboardingCard({ ...props, when: "incomplete" }));
    expect(html).toContain("2 / 4 已完成");
    expect(html).not.toContain("平台服務付款驗證");
  });

  it.each(["manager", "accountant", "member", null])("shows nothing to role %s", async (role) => {
    expect(renderToStaticMarkup(await DashboardOnboardingCard({ ...props, memberRole: role, when: "incomplete" }))).toBe("");
    expect(mocks.load).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ count: vi.fn(), list: vi.fn(), usage: vi.fn(), payment: vi.fn(), preference: vi.fn(), project: vi.fn() }));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  live: { count: mocks.count, findMany: mocks.list }, product: { count: mocks.count },
  affiliate: { findMany: mocks.list }, vendorUsageLimit: { findUnique: mocks.usage },
  interactionScript: { count: mocks.count }, interactionRole: { count: mocks.count },
  paymentMethodReference: { count: mocks.payment }, registrationForm: { findMany: mocks.list, count: mocks.count },
  messageTemplate: { findMany: mocks.list }, video: { count: mocks.count },
  userOnboardingPreference: { findUnique: mocks.preference }, salesProject: { findFirst: mocks.project },
  onboardingTaskState: { findMany: mocks.list }, salesProjectProduct: { count: mocks.count }, consultationEvent: { findMany: mocks.list },
}) }));

import { getDb } from "@/lib/db";
import { onboardingChecklistItems } from "@/lib/merchant-onboarding";
import { findSelectedOnboardingProject, loadOnboardingChecklist } from "@/lib/merchant-onboarding-data";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.count.mockResolvedValue(1);mocks.list.mockResolvedValue([]);mocks.usage.mockResolvedValue(null);mocks.preference.mockResolvedValue(null);
  vi.useFakeTimers({ toFake: ["Date"] });vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
});
afterEach(() => { vi.useRealTimers(); });

const vendorId = "wp02-synthetic-vendor";
const userId = "wp02-synthetic-user";
const base = { vendorId, supportEmailConfigured: true, trackingConfigured: false, cardBindingRequired: true };

/** The loader the dashboard card and primary action share with /onboarding and the sidebar. */
async function load() {
  const db = getDb();
  return loadOnboardingChecklist(db, { ...base, selectedProject: await findSelectedOnboardingProject(db, vendorId, userId) });
}

describe("dashboard platform-payment verification query", () => {
  it.each([0, 1])("uses the unchanged publication validity predicate for persisted count %i", async count => {
    mocks.payment.mockResolvedValue(count);
    const now = new Date("2026-10-16T12:00:00.000Z");
    const checklist = await load();
    expect(mocks.payment).toHaveBeenCalledExactlyOnceWith({ where: {
      vendorId, scopeType: "VENDOR", membershipId: null, status: "verified",
      verifiedAt: { not: null, lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    } });
    expect(onboardingChecklistItems(checklist).find(item => item.href === "/billing/payment-methods")?.status === "completed").toBe(count > 0);
  });
});

describe("dashboard onboarding source", () => {
  it("lists the unified onboarding steps in /onboarding order", async () => {
    mocks.payment.mockResolvedValue(0);
    const checklist = await load();
    expect(onboardingChecklistItems(checklist).map((item) => item.title)).toEqual(["商店與客服資料", "平台服務付款驗證", "建立可販售商品", "完成報名流程", "準備第一場可販售直播"]);
    expect(mocks.preference).toHaveBeenCalledWith({ where: { userId_vendorId: { userId, vendorId } }, select: { selectedProjectId: true } });
  });

  it("adds the selected project's publish step only for a project of this vendor", async () => {
    mocks.payment.mockResolvedValue(1);
    mocks.preference.mockResolvedValue({ selectedProjectId: "project-own" });
    mocks.project.mockResolvedValue({ id: "project-own", name: "春季講座", primaryFlow: "live", publishedAt: null });
    const checklist = await load();
    expect(mocks.project).toHaveBeenCalledWith({ where: { id: "project-own", vendorId, status: { not: "archived" } }, select: { id: true, name: true, primaryFlow: true, publishedAt: true } });
    expect(onboardingChecklistItems(checklist).at(-1)).toMatchObject({ title: "發布專案「春季講座」", href: "/projects/project-own", status: "not_started" });
    // One payment read serves both the merchant step and the project gate.
    expect(mocks.payment).toHaveBeenCalledOnce();

    mocks.project.mockResolvedValue(null);
    expect(onboardingChecklistItems(await load())).toHaveLength(5);
  });
});

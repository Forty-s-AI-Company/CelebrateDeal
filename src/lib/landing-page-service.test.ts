import { beforeEach, describe, expect, it, vi } from "vitest";
import { publiclyOpenableProjectLiveWhere } from "@/lib/project-publish-readiness";

const mocks = vi.hoisted(() => ({
  manager: vi.fn(), editableScope: vi.fn(), salesScope: vi.fn(),
  create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(),
  versionCreate: vi.fn(), versionCount: vi.fn(), versionFindFirst: vi.fn(), formFindMany: vi.fn(), liveFindFirst: vi.fn(),
  transaction: vi.fn(), validateCommerce: vi.fn(), listCommerce: vi.fn(), publicCommerce: vi.fn(),
  visitCount: vi.fn(), submissionCount: vi.fn(),
}));

const database = {
  landingPage: { create: mocks.create, findFirst: mocks.findFirst, findMany: mocks.findMany, updateMany: mocks.updateMany, deleteMany: mocks.deleteMany },
  landingPageVersion: { create: mocks.versionCreate, count: mocks.versionCount, findFirst: mocks.versionFindFirst },
  funnelVisit: { count: mocks.visitCount },
  funnelSubmission: { count: mocks.submissionCount },
  registrationForm: { findMany: mocks.formFindMany, findFirst: vi.fn(), count: vi.fn(), create: vi.fn() },
  live: { findFirst: mocks.liveFindFirst, findMany: vi.fn(), count: vi.fn() },
  consultationEvent: { findMany: vi.fn() },
  product: { findMany: vi.fn() },
  salesProject: { findFirst: vi.fn(), updateMany: vi.fn() },
  salesProjectProduct: { count: vi.fn() },
  paymentMethodReference: { count: vi.fn(), findFirst: vi.fn() },
  vendorSubscription: { findFirst: vi.fn() },
  // The vendor's founding account (same email as the vendor) is verified unless a test says otherwise.
  vendor: { findUnique: vi.fn(async () => ({ email: "owner@example.test", betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"] })) },
  user: { findFirst: vi.fn(async () => ({ id: "user-1", email: "owner@example.test", emailVerifiedAt: new Date("2026-09-01T00:00:00.000Z") })) },
  vendorMember: { findFirst: vi.fn() },
  $executeRaw: vi.fn(),
};

vi.mock("next/navigation", () => ({ redirect: (path: string): never => { throw new Error(`redirect:${path}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(), assertServerActionOrigin: vi.fn() }));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.manager }));
vi.mock("@/lib/sales-project-scope", () => ({ requireEditableSalesProjectScope: mocks.editableScope, getSalesProjectScope: mocks.salesScope }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ ...database, $transaction: mocks.transaction }) }));
vi.mock("@/lib/funnel-commerce-service", () => ({ listFunnelCommerceProducts: mocks.listCommerce, publicFunnelCommerceViews: mocks.publicCommerce, validateFunnelCommerceBindings: mocks.validateCommerce }));

import {
  checkLandingPagePublishable, createLandingPage, deleteLandingPage, duplicateLandingPage, LandingPageConflictError, LandingPageInputError,
  LandingPageNotFoundError, getLandingPageForEditor, getLandingPagePublicationStatus, loadPublicLandingPage, publishLandingPage, rollbackLandingPage, saveLandingPageDraft, saveLandingPageStepMetadata,
} from "./landing-page-service";
import { publishSalesProjectAction } from "@/app/actions/sales-workspace-actions";
import { createFunnelFlow } from "./funnel-flow";
import { createFunnelStepPages } from "./funnel-step-pages";
import { createGoalFunnelStepPages } from "./funnel-goal-step-pages";
import { defaultFunnelOperations } from "./funnel-operations";
import { applyFunnelTemplateChange } from "./funnel-template-transaction";
import type { PageDocument } from "./funnel-page-document";
import { createLandingPageContent } from "./landing-page-content";
import { convertParsedLegacyLandingPage } from "./legacy-landing-page-converter";
import { isIndependentlyPublishedFunnel, publicFunnelProjectGateWhere } from "./public-landing-page-eligibility";

const now = new Date("2026-09-13T00:00:00.000Z");
const document = { schemaVersion: 1, data: { root: {}, content: [] } };
const page = (overrides: Record<string, unknown> = {}) => ({
  id: "page-1", vendorId: "vendor-1", projectId: "project-1", name: "秋季活動", slug: "fall-launch",
  draftContent: document, draftFormId: null, draftLiveId: null, operations: null, status: "draft", publishedVersionId: null,
  revision: 2, publishedAt: null, updatedAt: now, project: { status: "published", publishedAt: now }, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.manager.mockResolvedValue({ auth: { user: { id: "user-1" } }, vendor: { betaFeatureGrants: ["courses", "billing", "funnel_binding", "consultation_booking", "browser_live", "danmaku"], id: "vendor-1" } });
  mocks.editableScope.mockResolvedValue({ projectId: "project-1", projectName: "秋季專案", isAggregate: false, isLegacyWorkspace: false });
  mocks.salesScope.mockResolvedValue({ projectId: "project-1", projectName: "秋季專案", isAggregate: false, isLegacyWorkspace: false });
  mocks.formFindMany.mockResolvedValue([]); mocks.liveFindFirst.mockResolvedValue(null); database.live.findMany.mockResolvedValue([]);
  mocks.findFirst.mockResolvedValue(page()); mocks.findMany.mockResolvedValue([]); mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.create.mockResolvedValue(page({ id: "page-new" })); mocks.deleteMany.mockResolvedValue({ count: 1 });
  mocks.visitCount.mockResolvedValue(0); mocks.submissionCount.mockResolvedValue(0);
  mocks.versionCount.mockResolvedValue(0); mocks.versionCreate.mockResolvedValue({ id: "version-1", version: 1, content: document, formId: null, liveId: null, createdAt: now });
  mocks.versionFindFirst.mockResolvedValue(null); mocks.validateCommerce.mockResolvedValue(undefined); mocks.listCommerce.mockResolvedValue([]); mocks.publicCommerce.mockResolvedValue([]);
  mocks.transaction.mockImplementation(async (callback: (value: typeof database) => Promise<unknown>) => callback(database));
});

describe("landing page scoped mutations", () => {
  it("拒絕目前專案以外的表單綁定", async () => {
    mocks.formFindMany.mockResolvedValueOnce([]);
    await expect(createLandingPage({ name: "秋季活動", slug: "fall-launch", formId: "foreign-form", content: document })).rejects.toBeInstanceOf(LandingPageInputError);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("使用 tenant/project/revision CAS 儲存草稿", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", content: document })).rejects.toBeInstanceOf(LandingPageConflictError);
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", revision: 2 } }));
  });

  describe("registration button actions are validated like legacy registration actions", () => {
    const withRegistration = (formId: string) => {
      const converted = convertParsedLegacyLandingPage(createLandingPageContent("webinar", formId), { id: "page-1", forms: [{ id: formId, slug: "signup", name: "報名" }] });
      if (!converted.ok) throw new Error(converted.reason);
      return JSON.parse(JSON.stringify(converted.document)) as PageDocument;
    };
    const activeForm = { id: "form-1", slug: "signup", name: "報名表", fields: [], submitLabel: "送出", successMessage: "完成" };

    it("rejects saving a button bound to another vendor's or project's form", async () => {
      mocks.formFindMany.mockResolvedValueOnce([]);
      await expect(saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", content: withRegistration("foreign-form") })).rejects.toBeInstanceOf(LandingPageInputError);
      expect(mocks.formFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1", projectId: "project-1", isActive: true, id: { in: ["foreign-form"] } } }));
      expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("blocks publishing while a bound form is deactivated, and publishes once it is active", async () => {
      mocks.findFirst.mockResolvedValue(page({ draftContent: withRegistration("form-1") }));
      mocks.formFindMany.mockResolvedValueOnce([]);
      await expect(publishLandingPage("page-1", 2)).rejects.toBeInstanceOf(LandingPageInputError);
      expect(mocks.formFindMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", projectId: "project-1", isActive: true, id: { in: ["form-1"] } }) }));
      expect(mocks.versionCreate).not.toHaveBeenCalled();
      mocks.formFindMany.mockResolvedValueOnce([activeForm]);
      await expect(publishLandingPage("page-1", 2)).resolves.toMatchObject({ id: "page-1", revision: 3, version: 1 });
      expect(mocks.versionCreate).toHaveBeenCalledOnce();
    });

    it("makes the public page unavailable when a bound form is gone, and otherwise serves the form's current slug", async () => {
      const published = () => [page({ status: "published", publishedVersionId: "version-1", publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content: withRegistration("form-1"), formId: null, liveId: null, live: null } })];
      mocks.findMany.mockResolvedValueOnce(published());
      mocks.formFindMany.mockResolvedValueOnce([]);
      const reasons: string[] = [];
      await expect(loadPublicLandingPage("fall-launch", (reason) => reasons.push(reason))).resolves.toBeNull();
      expect(reasons).toEqual(["form_unavailable"]);
      expect(mocks.formFindMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: { in: ["form-1"] }, vendorId: "vendor-1", projectId: "project-1", isActive: true } }));

      mocks.findMany.mockResolvedValueOnce(published());
      mocks.formFindMany.mockResolvedValueOnce([{ ...activeForm, slug: "renamed-signup" }]);
      const result = await loadPublicLandingPage("fall-launch");
      expect(result?.context).toMatchObject({ pageId: "page-1", forms: [{ id: "form-1", slug: "renamed-signup", name: "報名表" }] });
    });
  });

  it("舊版草稿在編輯器轉換後，以既有儲存流程存成 PageDocument，且表單與直播仍走同租戶驗證", async () => {
    const forms = [{ id: "form-1", slug: "fall-signup", name: "秋季報名" }];
    const live = { id: "live-1", slug: "fall-live", title: "秋季直播", status: "scheduled" as const, formId: "form-1", scheduledAt: now.toISOString() };
    const converted = convertParsedLegacyLandingPage(createLandingPageContent("webinar", "form-1"), { id: "page-1", forms, live });
    if (!converted.ok) throw new Error(converted.reason);
    // The stored draft is still the legacy document (see page()).
    mocks.findFirst.mockResolvedValueOnce(page({ draftFormId: "form-1", draftLiveId: "live-1" }));
    mocks.formFindMany.mockResolvedValueOnce([{ id: "form-1", slug: "fall-signup", name: "秋季報名", fields: [], submitLabel: "送出", successMessage: "完成" }]);
    mocks.liveFindFirst.mockResolvedValueOnce({ id: "live-1", slug: "fall-live", title: "秋季直播", status: "scheduled", scheduledAt: now, formId: "form-1", replayEnabled: false, replayAvailableUntil: null, videoId: null, video: null });
    await expect(saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", formId: "form-1", liveId: "live-1", content: JSON.parse(JSON.stringify(converted.document)) })).resolves.toEqual({ id: "page-1", revision: 3 });
    expect(mocks.formFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", projectId: "project-1", id: { in: ["form-1"] } }) }));
    expect(mocks.liveFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "live-1", vendorId: "vendor-1", projectId: "project-1" }) }));
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", revision: 2 },
      data: expect.objectContaining({ draftContent: converted.document, draftFormId: "form-1", draftLiveId: "live-1", revision: { increment: 1 } }),
    });
  });

  it("發布 immutable snapshot，並以版本唯一鍵處理競爭", async () => {
    await expect(publishLandingPage("page-1", 2)).resolves.toEqual({ id: "page-1", revision: 3, version: 1, formId: null });
    expect(mocks.versionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: document }) }));
    mocks.transaction.mockRejectedValueOnce({ code: "P2002" });
    await expect(publishLandingPage("page-1", 2)).rejects.toBeInstanceOf(LandingPageConflictError);
  });

  it("發布檢查是純讀：不開交易、不取鎖、不建立版本、不更新頁面，也不回報新的 revision", async () => {
    await expect(checkLandingPagePublishable("page-1", 2)).resolves.toEqual({ id: "page-1", revision: 2 });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(database.$executeRaw).not.toHaveBeenCalled();
    expect(mocks.versionCreate).not.toHaveBeenCalled();
    expect(mocks.versionCount).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", archivedAt: null } }));
    // The real publish still takes the vendor lock inside its transaction and re-validates.
    await expect(publishLandingPage("page-1", 2)).resolves.toMatchObject({ revision: 3, version: 1 });
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(database.$executeRaw).toHaveBeenCalledOnce();
  });

  it("發布檢查：直播提醒查詢失敗時仍通過檢查", async () => {
    const flow = createFunnelStepPages(createFunnelFlow({ id: "flow_notice", name: "名單", goal: "audience", domain: "synthetic" })!)!;
    const first = flow.flow.steps.find((step) => !step.isSystem)!;
    const content = applyFunnelTemplateChange(flow.pages[first.id] as PageDocument, { templateId: "audience" }).document;
    mocks.findFirst.mockResolvedValue(page({ draftContent: content, draftFormId: "form-1" }));
    mocks.formFindMany.mockResolvedValue([{ id: "form-1", slug: "signup", name: "報名表", fields: [], submitLabel: "送出", successMessage: "完成" }]);
    database.live.findMany.mockRejectedValueOnce(new Error("synthetic lookup failure"));
    await expect(checkLandingPagePublishable("page-1", 2)).resolves.toEqual({ id: "page-1", revision: 2 });
    expect(database.live.findMany).toHaveBeenCalledOnce();
  });

  it("發布檢查與發布一樣拒絕：revision 衝突、商品綁定與跨租戶頁面", async () => {
    await expect(checkLandingPagePublishable("page-1", 1)).rejects.toBeInstanceOf(LandingPageConflictError);
    mocks.validateCommerce.mockRejectedValueOnce(new Error("funnel_commerce_product_unavailable"));
    await expect(checkLandingPagePublishable("page-1", 2)).rejects.toThrow("landing_page_commerce_invalid");
    mocks.findFirst.mockResolvedValueOnce(null);
    await expect(checkLandingPagePublishable("foreign-page", 2)).rejects.toBeInstanceOf(LandingPageNotFoundError);
    expect(mocks.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: "foreign-page", vendorId: "vendor-1", projectId: "project-1", archivedAt: null } }));
    expect(mocks.versionCreate).not.toHaveBeenCalled();
  });

  it("回復版本時仍限制在目前專案", async () => {
    mocks.versionFindFirst.mockResolvedValueOnce(null);
    await expect(rollbackLandingPage("page-1", 1, 2)).rejects.toBeInstanceOf(LandingPageNotFoundError);
    expect(mocks.versionFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { pageId: "page-1", vendorId: "vendor-1", version: 1, page: { is: { projectId: "project-1" } } } }));
  });

  it("從未發布且無流量的草稿：先 detach published pointer，再以 revision CAS 刪除", async () => {
    await expect(deleteLandingPage("page-1", 2)).resolves.toEqual({ id: "page-1", archived: false });
    expect(mocks.visitCount).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", pageId: "page-1" } });
    expect(mocks.submissionCount).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", pageId: "page-1" } });
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", revision: 2, archivedAt: null }, data: { publishedVersionId: null, revision: { increment: 1 } } });
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", revision: 3, archivedAt: null } });
  });

  it.each([
    ["曾發布（有 publishedAt）", () => mocks.findFirst.mockResolvedValue(page({ publishedAt: now }))],
    ["有歷史版本", () => mocks.versionCount.mockResolvedValue(1)],
    ["有造訪紀錄", () => mocks.visitCount.mockResolvedValue(3)],
    ["有名單來源紀錄", () => mocks.submissionCount.mockResolvedValue(1)],
  ])("%s的 Funnel 改為封存，不刪除", async (_label, arrange) => {
    arrange();
    await expect(deleteLandingPage("page-1", 2)).resolves.toEqual({ id: "page-1", archived: true });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", revision: 2, archivedAt: null },
      data: expect.objectContaining({ archivedAt: expect.any(Date), status: "draft", publishedVersionId: null, revision: { increment: 1 } }),
    });
  });

  it("已發布頁面封存時一併下架", async () => {
    mocks.findFirst.mockResolvedValue(page({ status: "published", publishedVersionId: "version-1", publishedAt: now }));
    await expect(deleteLandingPage("page-1", 2)).resolves.toEqual({ id: "page-1", archived: true });
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "draft", publishedVersionId: null, unpublishedAt: expect.any(Date) }),
    }));
  });

  it("刪除時 revision 不符即視為衝突", async () => {
    await expect(deleteLandingPage("page-1", 5)).rejects.toBeInstanceOf(LandingPageConflictError);
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("Step metadata 只套用 bounded mutation，拒絕畫布替換", async () => {
    const flow = createFunnelFlow({ id: "flow_1", name: "名單 Funnel", goal: "audience", domain: "audience" })!;
    const state = createFunnelStepPages(flow)!;
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: state }));
    await expect(saveLandingPageStepMetadata({ id: "page-1", revision: 2, mutation: { type: "rename", stepId: "opt_in", name: "新版名單頁" } })).resolves.toEqual({ id: "page-1", revision: 3 });
    await expect(saveLandingPageStepMetadata({ id: "page-1", revision: 2, mutation: { type: "replace_canvas", content: {} } as never })).rejects.toBeInstanceOf(LandingPageInputError);
  });

  it("duplicate avoids a globally occupied slug without reading another project's content", async () => {
    mocks.findFirst.mockResolvedValueOnce(page()).mockResolvedValueOnce({ id: "other-project-page" }).mockResolvedValueOnce(null);
    await duplicateLandingPage("page-1");
    expect(mocks.findFirst).toHaveBeenCalledWith({ where: { slug: "fall-launch-copy" }, select: { id: true } });
    expect(mocks.findFirst).toHaveBeenCalledWith({ where: { slug: "fall-launch-copy-2" }, select: { id: true } });
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ vendorId: "vendor-1", projectId: "project-1", slug: "fall-launch-copy-2" }) }));
  });

  it("editor loader 僅回傳目前 vendor/project 的頁面與資源", async () => {
    const scheduledAt = new Date("2026-09-20T10:00:00.000Z");
    mocks.findFirst.mockResolvedValueOnce(page({ draftFormId: "form-1", draftLiveId: "live-1", versions: [] }));
    mocks.formFindMany.mockResolvedValueOnce([{ id: "form-1", slug: "signup", name: "報名表", fields: [], submitLabel: "送出", successMessage: "收到" }]);
    database.live.findMany.mockResolvedValueOnce([{ id: "live-1", slug: "launch", title: "直播", status: "scheduled", scheduledAt, formId: "form-1", videoId: null, video: null }]);
    mocks.listCommerce.mockResolvedValueOnce([{ id: "product-1", name: "商品", priceCents: 100, currency: "TWD", fulfillmentType: "digital" }]);

    const result = await getLandingPageForEditor("page-1");

    expect(result.page.liveId).toBe("live-1");
    expect(result.forms).toEqual([{ id: "form-1", slug: "signup", name: "報名表" }]);
    expect(result.lives[0]).toMatchObject({ id: "live-1", formId: "form-1", status: "scheduled" });
    expect(result.commerceProducts).toHaveLength(1);
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", archivedAt: null } }));
    expect(database.live.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", projectId: "project-1" }) }));
  });

  it("公開 slug 在跨專案不唯一時 fail closed", async () => {
    mocks.findMany.mockResolvedValueOnce([page({ id: "page-a" }), page({ id: "page-b" })]);

    await expect(loadPublicLandingPage("fall-launch")).resolves.toBeNull();
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 2,
      where: expect.objectContaining({ slug: "fall-launch", status: "published" }),
    }));
  });

  it("公開 Funnel loader 只組合已發布且同租戶的內容", async () => {
    const flow = createFunnelFlow({ id: "flow_public", name: "公開名單", goal: "audience", domain: "audience" })!;
    const content = createFunnelStepPages(flow)!;
    mocks.findMany.mockResolvedValueOnce([page({ status: "published", publishedVersionId: "version-1", publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: null, liveId: null, live: null } })]);

    const result = await loadPublicLandingPage(" FALL-LAUNCH ");

    expect(result).toMatchObject({ id: "page-1", slug: "fall-launch", publishedAt: now, content });
    expect(result?.context).toEqual({ pageId: "page-1", forms: [] });
    expect(mocks.publicCommerce).toHaveBeenCalledWith({ vendorId: "vendor-1", projectId: "project-1" }, content, "fall-launch");
  });

  it("公開 Funnel loader 對 snapshot、內容與表單邊界 fail closed", async () => {
    const published = (version: Record<string, unknown>) => page({ status: "published", publishedVersionId: "version-1", publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content: createFunnelStepPages(createFunnelFlow({ id: "flow_public", name: "公開名單", goal: "audience", domain: "audience" })!)!, formId: null, liveId: null, live: null, ...version } });
    mocks.findMany.mockResolvedValueOnce([page({ status: "published", publishedVersionId: "version-1", publishedAt: now, publishedVersion: null })]);
    await expect(loadPublicLandingPage("fall-launch")).resolves.toBeNull();
    mocks.findMany.mockResolvedValueOnce([published({ content: { invalid: true } })]);
    await expect(loadPublicLandingPage("fall-launch")).resolves.toBeNull();
    mocks.findMany.mockResolvedValueOnce([published({ vendorId: "other-vendor" })]);
    await expect(loadPublicLandingPage("fall-launch")).resolves.toBeNull();
    mocks.findMany.mockResolvedValueOnce([published({ formId: "form-1" })]);
    mocks.formFindMany.mockResolvedValueOnce([]);
    await expect(loadPublicLandingPage("fall-launch")).resolves.toBeNull();
    await expect(loadPublicLandingPage("not a valid slug")).resolves.toBeNull();
  });

  it("公開 loader 投影同專案的有效表單", async () => {
    const flow = createFunnelFlow({ id: "flow_form", name: "公開報名", goal: "audience", domain: "audience" })!;
    const content = createFunnelStepPages(flow)!;
    mocks.findMany.mockResolvedValueOnce([page({ status: "published", publishedVersionId: "version-1", publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: "form-1", liveId: null, live: null } })]);
    mocks.formFindMany.mockResolvedValueOnce([{ id: "form-1", slug: "signup", name: "報名表", fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }], submitLabel: "", successMessage: "" }]);

    const result = await loadPublicLandingPage("fall-launch");

    expect(result?.submissionForm).toMatchObject({ id: "form-1", submitLabel: "送出報名", successMessage: "已收到報名，請留意確認信。" });
    expect(result?.context.forms).toEqual([{ id: "form-1", slug: "signup", name: "報名表" }]);
  });

  it("公開 loader 拒絕已綁定但不存在的直播", async () => {
    const flow = createFunnelFlow({ id: "flow_live", name: "公開直播", goal: "audience", domain: "audience" })!;
    const content = createFunnelStepPages(flow)!;
    mocks.findMany.mockResolvedValueOnce([page({ status: "published", publishedVersionId: "version-1", publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: "form-1", liveId: "live-1", live: null } })]);
    mocks.formFindMany.mockResolvedValueOnce([{ id: "form-1", slug: "signup", name: "報名表", fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }], submitLabel: "送出", successMessage: "收到" }]);

    await expect(loadPublicLandingPage("fall-launch")).resolves.toBeNull();
  });
});

describe("merchant publication diagnosis", () => {
  beforeEach(() => {
    database.salesProject.findFirst.mockResolvedValue({ status: "draft", publishedAt: null, primaryFlow: "live" });
    database.salesProjectProduct.count.mockResolvedValue(0);
    database.registrationForm.count.mockResolvedValue(0);
    database.live.count.mockResolvedValue(0);
    database.consultationEvent.findMany.mockResolvedValue([]);
    database.paymentMethodReference.count.mockResolvedValue(0);
  });

  it("lists missing requirements without relaxing the verified payment predicate", async () => {
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.available).toBe(false);
    expect(result.message).toContain("專案尚未發布，公開網址目前無法開啟");
    expect(result.projectHref).toBe("/projects/project-1");
    expect(result.missing.map((item) => item.href)).toEqual(["/products", "/forms", "/billing/payment-methods", "/lives"]);
    expect(database.paymentMethodReference.count).toHaveBeenCalledWith({ where: {
      vendorId: "vendor-1", scopeType: "VENDOR", membershipId: null, status: "verified",
      verifiedAt: { not: null, lte: expect.any(Date) }, OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
    } });
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", archivedAt: null } }));
    expect(database.salesProject.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "project-1", vendorId: "vendor-1" } }));
  });

  it("still requires explicit project publication when no prerequisite is missing", async () => {
    database.salesProjectProduct.count.mockResolvedValue(1); database.registrationForm.count.mockResolvedValue(1);
    database.live.count.mockResolvedValue(1); database.paymentMethodReference.count.mockResolvedValue(1);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result).toMatchObject({ available: false, missing: [] });
    expect(result.message).toContain("發布條件已齊備");
    expect(database.salesProject.updateMany).not.toHaveBeenCalled();
  });

  it("reports consultation availability separately", async () => {
    database.salesProject.findFirst.mockResolvedValue({ status: "draft", publishedAt: null, primaryFlow: "consultation" });
    database.consultationEvent.findMany.mockResolvedValue([{ weeklySchedule: [] }]);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.missing.map((item) => item.label)).toContain("尚未設定可預約時間");
    expect(result.missing.map((item) => item.href)).not.toContain("/lives");
  });

  it("does not diagnose a page outside the selected merchant project", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    await expect(getLandingPagePublicationStatus("foreign-page")).rejects.toBeInstanceOf(LandingPageNotFoundError);
    expect(database.salesProject.findFirst).not.toHaveBeenCalled();
    await expect(getLandingPagePublicationStatus("../bad id")).rejects.toBeInstanceOf(LandingPageNotFoundError);
  });

  it("reports an unpublished Funnel separately from its published project", async () => {
    database.salesProject.findFirst.mockResolvedValue({ status: "published", publishedAt: now, primaryFlow: "live" });
    await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: false, message: "一頁式網站尚未發布，公開網址目前無法開啟。" });
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("uses the public resolver's reason when a published version is broken", async () => {
    database.salesProject.findFirst.mockResolvedValue({ status: "published", publishedAt: now, primaryFlow: "live" });
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published" }));
    mocks.findMany.mockResolvedValueOnce([page({ publishedAt: now, publishedVersion: null })]);
    await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: false, message: "一頁式網站發布版本不存在或不一致，請重新發布。" });
  });

  it("names a disabled registration form as the public 404 reason", async () => {
    database.salesProject.findFirst.mockResolvedValue({ status: "published", publishedAt: now, primaryFlow: "live" });
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published" }));
    mocks.findMany.mockResolvedValueOnce([page({ publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content: document, formId: "form-disabled", liveId: null, live: null } })]);
    mocks.formFindMany.mockResolvedValueOnce([]);
    await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: false, message: "已發布版本的報名表不存在、已停用或不屬於此專案。" });
  });

  it("reports broken multi-step operations instead of claiming the public page is available", async () => {
    database.salesProject.findFirst.mockResolvedValue({ status: "published", publishedAt: now, primaryFlow: "live" });
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published", operations: { invalid: true } }));
    const content = createFunnelStepPages(createFunnelFlow({ id: "flow_diagnosis", name: "合成名單", goal: "audience", domain: "audience" })!)!;
    mocks.findMany.mockResolvedValueOnce([page({ publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: null, liveId: null } })]);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.available).toBe(false);
    expect(result.message).toContain("A/B 或截止設定無效");
    expect(result.missing[0]?.href).toBe("/landing-pages/page-1/operations");
  });

  it("reports an available page when project, Funnel and resources are all public", async () => {
    database.salesProject.findFirst.mockResolvedValue({ status: "published", publishedAt: now, primaryFlow: "live" });
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published" }));
    const content = createFunnelStepPages(createFunnelFlow({ id: "flow_available", name: "合成名單", goal: "audience", domain: "audience" })!)!;
    mocks.findMany.mockResolvedValueOnce([page({ publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: null, liveId: null } })]);
    await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: true, message: "專案與一頁式網站均已發布，公開頁目前可開啟。" });
  });

  describe("published Funnel availability", () => {
    const funnelContent = () => createFunnelStepPages(createFunnelFlow({ id: "flow_warn", name: "合成名單", goal: "audience", domain: "audience" })!)!;
    function publishedWith(content: ReturnType<typeof funnelContent>, operations: unknown) {
      database.salesProject.findFirst.mockResolvedValue({ status: "published", publishedAt: now, primaryFlow: "live" });
      mocks.findFirst.mockResolvedValue(page({ status: "published", operations }));
      mocks.findMany.mockResolvedValue([page({ publishedAt: now, publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: null, liveId: null } })]);
    }

    it("stays available with a warning when a report references a stale step the runtime ignores", async () => {
      publishedWith(funnelContent(), { ...defaultFunnelOperations(), reports: { stats: { stepId: "ghost_step", days: 30 }, leads: { stepId: "", days: 30 }, sales: { stepId: "", days: 30 } } });
      const result = await getLandingPagePublicationStatus("page-1");
      expect(result.available).toBe(true);
      expect(result.warnings?.map((item) => item.href)).toEqual(["/landing-pages/page-1/operations"]);
    });

    it("reports a version with a step missing its page as invalid content, as the public loader 404s it", async () => {
      const content = funnelContent();
      const later = content.flow.steps.filter((step) => !step.isSystem)[1]!;
      const pages = { ...content.pages };
      delete pages[later.id];
      publishedWith({ ...content, pages }, null);
      await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: false, message: "已發布版本的頁面內容格式無效，請修復後重新發布。" });
    });

    it("is available without warnings for a healthy Funnel", async () => {
      publishedWith(funnelContent(), null);
      const result = await getLandingPagePublicationStatus("page-1");
      expect(result).toMatchObject({ available: true, missing: [] });
      expect(result.warnings).toBeUndefined();
    });

    it("is deterministically unavailable when one A/B arm of the entry step would 404", async () => {
      const content = funnelContent();
      const control = content.flow.steps.find((step) => !step.isSystem)!;
      // A variant that points at the system step makes only that arm unavailable at runtime.
      const system = content.flow.steps.find((step) => step.isSystem)!;
      publishedWith(content, { ...defaultFunnelOperations(), experiment: { id: "exp-1", status: "running", controlStepId: control.id, variantStepId: system.id, controlWeight: 50, variantWeight: 50, winner: null } });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: false, message: expect.stringContaining("A/B 各組") });
      }
    });
  });

  it.each(["live", "consultation"])("keeps diagnosis query predicates identical to the real %s publication action", async (primaryFlow) => {
    database.salesProject.findFirst.mockResolvedValue({ id: "project-1", status: "draft", publishedAt: null, primaryFlow });
    const data = new FormData(); data.set("projectId", "project-1");
    await expect(publishSalesProjectAction(data)).rejects.toThrow("redirect:/projects/project-1?error=not_ready");
    await getLandingPagePublicationStatus("page-1");
    // Compares the queries both real entry points issue, so a future gate change raises a drift alarm here.
    const normalized = (value: unknown): unknown => value instanceof Date ? "current-time"
      : Array.isArray(value) ? value.map(normalized)
        : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalized(child)])) : value;
    // Both entry points go through loadProjectPublishReadiness, so each issues the same ordered query
    // sequence once: the first half of every mock's calls is the action, the second half the diagnosis.
    for (const fn of [database.salesProjectProduct.count, database.registrationForm.count, database.live.count, database.consultationEvent.findMany, database.paymentMethodReference.count]) {
      const calls = fn.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.length % 2).toBe(0);
      const half = calls.length / 2;
      for (let index = 0; index < half; index += 1) expect(normalized(calls[half + index]?.[0])).toEqual(normalized(calls[index]?.[0]));
    }
    // The live predicate is the shared helper's, bound to this vendor and project.
    for (const call of database.live.count.mock.calls) {
      expect(normalized(call[0])).toEqual(normalized({ where: publiclyOpenableProjectLiveWhere("vendor-1", "project-1", new Date()) }));
    }
    expect(database.salesProject.updateMany).not.toHaveBeenCalled();
  });
});

describe("independent audience Funnel publication (owner decision 2026-10-24)", () => {
  const draftProject = { status: "draft", publishedAt: null };
  const leadFields = [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }];
  const leadForm = (id: string, fields: unknown = leadFields) => ({ id, slug: "lead", name: "名單", fields, submitLabel: "送出", successMessage: "收到" });
  function funnelWithLeadForm(goal: "audience" | "sell" = "audience") {
    const state = createFunnelStepPages(createFunnelFlow({ id: "flow_lead", name: "名單網站", goal, domain: "lead" })!)!;
    const first = state.flow.steps.find((step) => !step.isSystem)!;
    const applied = applyFunnelTemplateChange(state.pages[first.id] as PageDocument, { templateId: "audience" });
    expect(applied.ok).toBe(true);
    return { ...state, pages: { ...state.pages, [first.id]: applied.document } };
  }
  /** A sell Funnel whose merchant-declared goal was changed to audience. */
  function relabelledSellFunnel() {
    const sell = funnelWithLeadForm("sell");
    return { ...sell, flow: { ...sell.flow, goal: "audience" as const } };
  }
  const surveyNode = { schemaVersion: 1 as const, id: "survey_pref", type: "survey" as const, props: { name: "preference", question: "偏好時段", options: ["上午", "下午"], required: true }, style: {}, overrides: {}, visible: true, actions: [], attributes: {} };
  /** Adds a survey next to the lead form, or replaces the form when `surveyOnly`. */
  function withSurvey(content: ReturnType<typeof funnelWithLeadForm>, surveyOnly = false) {
    const first = content.flow.steps.find((step) => !step.isSystem)!;
    const document = structuredClone(content.pages[first.id]!);
    const columns = document.root[0]!.children![0]!.children![0]!;
    columns.children = [...(columns.children ?? []).filter((node) => !surveyOnly || node.type !== "form"), surveyNode];
    return { ...content, pages: { ...content.pages, [first.id]: document } };
  }
  const candidate = (content: unknown, version: Record<string, unknown> = {}, project: unknown = draftProject) => page({
    status: "published", publishedVersionId: "version-1", publishedAt: now, project,
    publishedVersion: { id: "version-1", vendorId: "vendor-1", pageId: "page-1", content, formId: null, liveId: null, live: null, ...version },
  });

  beforeEach(() => {
    database.salesProject.findFirst.mockResolvedValue({ status: "draft", publishedAt: null, primaryFlow: "live" });
    database.registrationForm.create.mockResolvedValue({ id: "form-lead" });
    database.registrationForm.findFirst.mockResolvedValue(null);
  });

  it("serves an audience Funnel of an unpublished project, without a purchase surface", async () => {
    const content = funnelWithLeadForm();
    mocks.findMany.mockResolvedValueOnce([candidate(content, { formId: "form-1" })]);
    mocks.formFindMany.mockResolvedValueOnce([leadForm("form-1")]);
    const result = await loadPublicLandingPage("fall-launch");
    expect(result).toMatchObject({ id: "page-1", submissionForm: { id: "form-1" } });
    expect(mocks.publicCommerce).not.toHaveBeenCalled();
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      slug: "fall-launch", status: "published", publishedVersionId: { not: null }, archivedAt: null, ...publicFunnelProjectGateWhere(),
    } }));
    // Forms stay bound to the page's own tenant and project.
    expect(mocks.formFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["form-1"] }, vendorId: "vendor-1", projectId: "project-1", isActive: true } }));
  });

  it.each(["sell", "webinar", "custom"] as const)("keeps a %s Funnel of an unpublished project closed even if the SQL gate were bypassed", async (goal) => {
    const content = goal === "sell" ? funnelWithLeadForm("sell") : createFunnelStepPages(createFunnelFlow({ id: "flow_gate", name: "合成", goal, domain: "gate" })!)!;
    mocks.findMany.mockResolvedValueOnce([candidate(content)]);
    const reasons: string[] = [];
    await expect(loadPublicLandingPage("fall-launch", (reason) => reasons.push(reason))).resolves.toBeNull();
    expect(reasons).toEqual(["invalid_content"]);
  });

  it("keeps a sell Funnel relabelled as audience closed in an unpublished project", async () => {
    const relabelled = relabelledSellFunnel();
    expect(isIndependentlyPublishedFunnel(relabelled)).toBe(false);
    mocks.findMany.mockResolvedValueOnce([candidate(relabelled)]);
    const reasons: string[] = [];
    await expect(loadPublicLandingPage("fall-launch", (reason) => reasons.push(reason))).resolves.toBeNull();
    expect(reasons).toEqual(["invalid_content"]);
  });

  it("keeps an audience Funnel of an archived project closed", async () => {
    mocks.findMany.mockResolvedValueOnce([candidate(funnelWithLeadForm(), {}, { status: "archived", publishedAt: null })]);
    const reasons: string[] = [];
    await expect(loadPublicLandingPage("fall-launch", (reason) => reasons.push(reason))).resolves.toBeNull();
    expect(reasons).toEqual(["invalid_content"]);
  });

  it("keeps a live off an audience Funnel until the live's project is published", async () => {
    mocks.findMany.mockResolvedValueOnce([candidate(funnelWithLeadForm(), { formId: "form-1", liveId: "live-1", live: { id: "live-1", slug: "launch", title: "直播", status: "scheduled", scheduledAt: now, formId: "form-1", vendorId: "vendor-1", projectId: "project-1", replayEnabled: false, replayAvailableUntil: null, videoId: null, video: null } })]);
    mocks.formFindMany.mockResolvedValueOnce([leadForm("form-1")]);
    const reasons: string[] = [];
    await expect(loadPublicLandingPage("fall-launch", (reason) => reasons.push(reason))).resolves.toBeNull();
    expect(reasons).toEqual(["live_requires_published_project"]);
  });

  it("publishes an audience Funnel without requiring project prerequisites and binds a server-owned lead form", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), project: draftProject }));
    mocks.formFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([leadForm("form-lead")]);
    await expect(publishLandingPage("page-1", 2)).resolves.toEqual({ id: "page-1", revision: 3, version: 1, formId: "form-lead" });
    // The project is read only to decide whether this publish takes an independent slot ...
    expect(database.salesProject.findFirst).toHaveBeenCalledWith({ where: { id: "project-1", vendorId: "vendor-1" }, select: { status: true, publishedAt: true } });
    // ... never for the project's publication prerequisites (priced product, verified payment method).
    expect(database.salesProjectProduct.count).not.toHaveBeenCalled();
    expect(database.paymentMethodReference.count).not.toHaveBeenCalled();
    // The vendor lock is the transaction's first statement, in an explicit READ COMMITTED transaction.
    expect(database.$executeRaw).toHaveBeenCalledOnce();
    expect(database.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.findFirst.mock.invocationCallOrder[0]!);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "ReadCommitted" });
    // The auto-created form is looked up by this page's own slug inside the tenant and project.
    expect(mocks.formFindMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: { vendorId: "vendor-1", projectId: "project-1", OR: [{ slug: "lead-auto-page-1" }, { slug: { startsWith: "lead-auto-page-1-" } }] } }));
    expect(database.registrationForm.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ vendorId: "vendor-1", projectId: "project-1", name: "秋季活動｜名單表單（自動建立）", headline: "秋季活動", submitLabel: "開始了解", fields: leadFields, slug: "lead-auto-page-1" }),
      select: { id: true },
    });
    expect(mocks.formFindMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { vendorId: "vendor-1", projectId: "project-1", isActive: true, id: { in: ["form-lead"] } } }));
    expect(mocks.versionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ vendorId: "vendor-1", formId: "form-lead", liveId: null }) }));
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "page-1", vendorId: "vendor-1", projectId: "project-1", revision: 2 },
      data: expect.objectContaining({ status: "published", draftFormId: "form-lead", revision: { increment: 1 } }),
    });
  });

  it("reuses this page's active auto-created form and never recreates a deactivated one", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() }));
    mocks.formFindMany.mockResolvedValueOnce([{ id: "form-auto", isActive: true }]).mockResolvedValueOnce([leadForm("form-auto")]);
    await expect(publishLandingPage("page-1", 2)).resolves.toMatchObject({ formId: "form-auto" });
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() }));
    mocks.formFindMany.mockResolvedValueOnce([{ id: "form-auto", isActive: false }]);
    await expect(publishLandingPage("page-1", 2)).resolves.toMatchObject({ formId: null });
    expect(database.registrationForm.create).not.toHaveBeenCalled();
  });

  it("uses a suffixed slug when another tenant holds this page's auto slug, and asks for a retry on a race", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() }));
    mocks.formFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([leadForm("form-lead")]);
    database.registrationForm.findFirst.mockResolvedValueOnce({ id: "foreign-form" });
    await publishLandingPage("page-1", 2);
    expect(database.registrationForm.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ slug: expect.stringMatching(/^lead-auto-page-1-[0-9a-f]{12}$/u) }) }));

    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() }));
    mocks.formFindMany.mockResolvedValueOnce([]);
    database.registrationForm.create.mockRejectedValueOnce({ code: "P2002" });
    await expect(publishLandingPage("page-1", 2)).rejects.toThrow("landing_page_lead_form_retry");
  });

  it("adds survey answer fields to the auto-created form so a survey-only page can collect leads", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: withSurvey(funnelWithLeadForm(), true) }));
    mocks.formFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([leadForm("form-lead")]);
    await publishLandingPage("page-1", 2);
    expect(database.registrationForm.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      fields: [...leadFields, { key: "preference", label: "偏好時段", type: "text", required: true }],
      submitLabel: "送出",
    }) }));
  });

  it("refuses to publish a live-bound audience Funnel before its project is published", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), draftLiveId: "live-1", draftFormId: "form-1" }));
    await expect(publishLandingPage("page-1", 2)).rejects.toThrow("landing_page_audience_live_requires_project");
    expect(database.salesProject.findFirst).toHaveBeenCalledWith({ where: { id: "project-1", vendorId: "vendor-1" }, select: { status: true, publishedAt: true } });
    expect(mocks.versionCreate).not.toHaveBeenCalled();
  });

  it("never replaces an existing form binding and never creates forms for other goals", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), draftFormId: "form-1" }));
    mocks.formFindMany.mockResolvedValueOnce([leadForm("form-1")]);
    await publishLandingPage("page-1", 2);
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm("sell") }));
    await publishLandingPage("page-1", 2);
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: relabelledSellFunnel() }));
    await publishLandingPage("page-1", 2);
    expect(database.registrationForm.create).not.toHaveBeenCalled();
    expect(mocks.versionCreate.mock.calls.map(([call]) => call.data.formId)).toEqual(["form-1", null, null]);
    expect(mocks.updateMany.mock.calls.map(([call]) => call.data.draftFormId)).toEqual([undefined, undefined, undefined]);
  });

  it("keeps this page's auto-created form when an editor saves without a form", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), draftFormId: "form-auto" }));
    database.registrationForm.findFirst.mockResolvedValueOnce({ id: "form-auto" });
    mocks.formFindMany.mockResolvedValueOnce([leadForm("form-auto")]);
    await saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", formId: "", content: funnelWithLeadForm() });
    expect(database.registrationForm.findFirst).toHaveBeenCalledWith({ where: { id: "form-auto", isActive: true, vendorId: "vendor-1", projectId: "project-1", OR: [{ slug: "lead-auto-page-1" }, { slug: { startsWith: "lead-auto-page-1-" } }] }, select: { id: true } });
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ draftFormId: "form-auto" }) }));

    // A merchant-chosen form is not protected: clearing it clears it.
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), draftFormId: "form-manual" }));
    database.registrationForm.findFirst.mockResolvedValueOnce(null);
    await saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", formId: "", content: funnelWithLeadForm() });
    expect(mocks.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ draftFormId: null }) }));
  });

  it("refuses a whole-document save that adds a sales step to an audience Funnel, but keeps saved ones", async () => {
    const audience = funnelWithLeadForm();
    const withSale = createFunnelStepPages({ ...audience.flow, steps: [{ ...audience.flow.steps[0]!, id: "sale", path: "sale", type: "sales_page" }, ...audience.flow.steps] })!;
    const content = { ...withSale, pages: { ...withSale.pages, ...audience.pages } };
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: audience }));
    await expect(saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", content })).rejects.toThrow("landing_page_step_type_not_allowed");
    expect(mocks.updateMany).not.toHaveBeenCalled();
    await expect(createLandingPage({ name: "秋季活動", slug: "fall-launch", content })).rejects.toThrow("landing_page_step_type_not_allowed");
    expect(mocks.create).not.toHaveBeenCalled();

    // A document that already has the step keeps saving (and keeps needing a published project).
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: content }));
    await expect(saveLandingPageDraft({ id: "page-1", revision: 2, name: "秋季活動", slug: "fall-launch", content })).resolves.toEqual({ id: "page-1", revision: 3 });
  });

  it("reports an unpublished audience Funnel without project prerequisites", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() }));
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result).toEqual({ available: false, message: "一頁式網站尚未發布，公開網址目前無法開啟。名單型網站發布後即可開啟，不需要先發布專案（免費帳號可同時獨立發布 3 個名單型網站，目前已使用 0 個）。", projectHref: "/projects/project-1", missing: [] });
    expect(database.salesProjectProduct.count).not.toHaveBeenCalled();
    expect(database.paymentMethodReference.count).not.toHaveBeenCalled();
  });

  it("states the live restriction for an unpublished live-bound audience Funnel", async () => {
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), draftLiveId: "live-1" }));
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result).toMatchObject({ available: false, missing: [] });
    expect(result.message).toContain("直播要等所屬專案發布後才能公開");
    expect(result.message).not.toContain("發布後即可開啟");
  });

  it("reports an archived project and a relabelled sell Funnel without promising an open URL", async () => {
    database.salesProject.findFirst.mockResolvedValueOnce({ status: "archived", publishedAt: null, primaryFlow: "live" });
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() }));
    await expect(getLandingPagePublicationStatus("page-1")).resolves.toMatchObject({ available: false, message: "所屬專案已封存，公開網址目前無法開啟。" });

    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: relabelledSellFunnel() }));
    database.salesProjectProduct.count.mockResolvedValue(0); database.registrationForm.count.mockResolvedValue(0);
    database.live.count.mockResolvedValue(0); database.consultationEvent.findMany.mockResolvedValue([]); database.paymentMethodReference.count.mockResolvedValue(0);
    const relabelled = await getLandingPagePublicationStatus("page-1");
    // Names the offending steps instead of a generic sentence.
    expect(relabelled.message).toContain("這個名單網站需要所屬專案發布後才能公開，因為步驟『訂單表單』屬於銷售流程；步驟『感謝頁』屬於銷售流程。");
    expect(relabelled.missing.length).toBeGreaterThan(0);
  });

  it("names the page whose payment surface keeps an audience Funnel behind its project", async () => {
    const content = funnelWithLeadForm();
    const withCommerce = { ...content, pages: { ...content.pages, opt_in: { ...content.pages.opt_in!, commerce: { schemaVersion: 1 as const, productId: "product-1", formMode: "single" as const } } } };
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: withCommerce }));
    database.salesProjectProduct.count.mockResolvedValue(0); database.registrationForm.count.mockResolvedValue(0);
    database.live.count.mockResolvedValue(0); database.consultationEvent.findMany.mockResolvedValue([]); database.paymentMethodReference.count.mockResolvedValue(0);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.message).toContain("因為頁面『名單頁』含商品結帳設定。若要不發布專案就直接公開，請移除這些步驟或元件後重新發布。");
  });

  it("explains the independent publication limit before the merchant publishes, with ways to lift it", async () => {
    const published = (id: string) => ({ id, publishedVersion: { content: funnelWithLeadForm(), liveId: null } });
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() })).mockResolvedValueOnce(null);
    mocks.findMany.mockResolvedValueOnce([published("page-a"), published("page-b"), published("page-c")]);
    database.paymentMethodReference.findFirst.mockResolvedValueOnce(null);
    database.vendorSubscription.findFirst.mockResolvedValueOnce(null);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.available).toBe(false);
    expect(result.message).toContain("免費帳號最多可同時有 3 個不需發布專案就公開的名單型網站，目前已有 3 個，所以這個網站現在無法發布。");
    expect(result.missing).toEqual([
      { label: "發布所屬專案（專案內的網站不計入上限）", href: "/projects/project-1" },
      { label: "新增並驗證商家付款方式", href: "/billing/payment-methods" },
      { label: "升級付費方案", href: "/billing/plans" },
    ]);
    // Every count is bound to the authenticated vendor.
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", id: { not: "page-1" } }) }));
    expect(database.vendorSubscription.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", status: "active" }) }));
  });

  it("does not count audience pages whose payment surface keeps them closed, and gives an exact count", async () => {
    const content = funnelWithLeadForm();
    const closed = { ...content, pages: { ...content.pages, opt_in: { ...content.pages.opt_in!, commerce: { schemaVersion: 1 as const, productId: "product-1", formMode: "single" as const } } } };
    const batch = (prefix: string, count: number, body: unknown) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${String(index).padStart(3, "0")}`, publishedVersion: { content: body } }));
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: content })).mockResolvedValueOnce(null);
    mocks.findMany.mockResolvedValueOnce(batch("closed", 25, closed)).mockResolvedValueOnce([...batch("more", 5, closed), ...batch("open", 2, content)]);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.message).toContain("目前已使用 2 個");
    // The scan walks the candidates in id order, batch after batch.
    expect(mocks.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: expect.objectContaining({ id: { not: "page-1", gt: "closed-024" } }), orderBy: { id: "asc" } }));
  });

  it("fails closed without a count when the scan bound is reached", async () => {
    const content = funnelWithLeadForm();
    const closed = { ...content, pages: { ...content.pages, opt_in: { ...content.pages.opt_in!, commerce: { schemaVersion: 1 as const, productId: "product-1", formMode: "single" as const } } } };
    let next = 0;
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: content })).mockResolvedValueOnce(null);
    mocks.findMany.mockImplementation(async () => Array.from({ length: 25 }, () => ({ id: `closed-${String(next++).padStart(4, "0")}`, publishedVersion: { content: closed } })));
    const result = await getLandingPagePublicationStatus("page-1");
    expect(mocks.findMany).toHaveBeenCalledTimes(20);
    expect(result.available).toBe(false);
    expect(result.message).toContain("目前已達上限，所以這個網站現在無法發布");
    expect(result.message).not.toMatch(/目前已有 \d+ 個/u);
  });

  it("refuses a new independent publish while the platform kill switch is on, and lets an already public page republish", async () => {
    vi.stubEnv("INDEPENDENT_AUDIENCE_PUBLISH_DISABLED", "1");
    try {
      // A paid vendor is refused too: the switch is platform-wide.
      database.vendorSubscription.findFirst.mockResolvedValue({ id: "subscription-1" });
      mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() })).mockResolvedValueOnce(null);
      await expect(publishLandingPage("page-1", 2)).rejects.toThrow("landing_page_independent_publish_disabled");
      expect(mocks.versionCreate).not.toHaveBeenCalled();

      mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() })).mockResolvedValueOnce(null);
      const status = await getLandingPagePublicationStatus("page-1");
      expect(status).toMatchObject({ available: false, missing: [{ label: "發布所屬專案", href: "/projects/project-1" }] });
      expect(status.message).toContain("平台目前暫停「不需發布專案就公開」的名單型網站新發布");

      const live = { id: "page-1", publishedVersion: { content: funnelWithLeadForm() } };
      mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm(), status: "published" })).mockResolvedValueOnce(live);
      mocks.formFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([leadForm("form-lead")]);
      await expect(publishLandingPage("page-1", 2)).resolves.toMatchObject({ version: 1 });
    } finally {
      vi.unstubAllEnvs();
      database.vendorSubscription.findFirst.mockReset();
    }
  });

  it("refuses an independent publish past the limit inside the publish transaction", async () => {
    const published = (id: string) => ({ id, publishedVersion: { content: funnelWithLeadForm(), liveId: null } });
    mocks.findFirst.mockResolvedValueOnce(page({ draftContent: funnelWithLeadForm() })).mockResolvedValueOnce(null);
    mocks.findMany.mockResolvedValueOnce([published("page-a"), published("page-b"), published("page-c")]);
    await expect(publishLandingPage("page-1", 2)).rejects.toThrow("landing_page_independent_publish_limit");
    expect(database.$executeRaw).toHaveBeenCalledOnce();
    expect(mocks.versionCreate).not.toHaveBeenCalled();
    expect(database.registrationForm.create).not.toHaveBeenCalled();
  });

  it("reports a published audience Funnel of an unpublished project as open", async () => {
    const content = funnelWithLeadForm();
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published", publishedVersion: { content } }));
    mocks.findMany.mockResolvedValueOnce([candidate(content, { formId: "form-1" })]);
    mocks.formFindMany.mockResolvedValueOnce([leadForm("form-1")]);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result).toEqual({ available: true, message: "一頁式網站已發布，公開頁目前可開啟。", projectHref: "/projects/project-1", missing: [] });
    expect(database.salesProjectProduct.count).not.toHaveBeenCalled();
  });

  it("warns when a published audience lead form has no bound registration form", async () => {
    const content = funnelWithLeadForm();
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published", publishedVersion: { content } }));
    mocks.findMany.mockResolvedValueOnce([candidate(content)]);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.available).toBe(true);
    expect(result.warnings?.map((warning) => warning.href)).toEqual(["/forms"]);
  });

  it("warns when a survey question is missing from the bound form", async () => {
    const content = withSurvey(funnelWithLeadForm());
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published", publishedVersion: { content } }));
    mocks.findMany.mockResolvedValueOnce([candidate(content, { formId: "form-1" })]);
    mocks.formFindMany.mockResolvedValueOnce([leadForm("form-1")]);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.warnings?.map((warning) => warning.label)).toEqual(["頁面上的問卷題目不在目前的名單表單欄位裡，訪客無法作答；請到報名管理為表單加入對應欄位。"]);
  });

  it.each(["sell", "webinar"] as const)("keeps the project gate message for a published %s Funnel", async (goal) => {
    const content = goal === "sell" ? funnelWithLeadForm("sell") : createFunnelStepPages(createFunnelFlow({ id: "flow_gate", name: "合成", goal, domain: "gate" })!)!;
    mocks.findFirst.mockResolvedValueOnce(page({ status: "published", publishedVersion: { content } }));
    database.salesProjectProduct.count.mockResolvedValue(0); database.registrationForm.count.mockResolvedValue(0);
    database.live.count.mockResolvedValue(0); database.consultationEvent.findMany.mockResolvedValue([]); database.paymentMethodReference.count.mockResolvedValue(0);
    const result = await getLandingPagePublicationStatus("page-1");
    expect(result.available).toBe(false);
    expect(result.message).toMatch(/^專案尚未發布，公開網址目前無法開啟/u);
    expect(result.missing.length).toBeGreaterThan(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});

describe("webinar Funnel fixed-date requirement follows the shared evergreen rule", () => {
  const form = { id: "form-1", slug: "signup", name: "報名", fields: [
    { key: "name", label: "姓名", type: "text", required: true },
    { key: "email", label: "Email", type: "email", required: true },
  ], submitLabel: "送出", successMessage: "完成" };
  const live = (overrides: Record<string, unknown> = {}) => ({
    id: "live-1", slug: "webinar-live", title: "Webinar", status: "scheduled", scheduledAt: now, formId: "form-1",
    replayEnabled: false, replayAvailableUntil: null, videoId: "video-1",
    video: { id: "video-1", vendorId: "vendor-1", title: "合成影片", sourceType: "url", status: "ready", cloudflareReadyToStream: false, cloudflareLiveInputUid: null, liveInputStatus: null, durationSec: 1_800 },
    isEvergreen: true, streamMode: "vod", evergreenScheduleMode: "just_in_time", evergreenIntervalMinutes: 15, evergreenDailyTimes: [], evergreenSessionStartAt: null,
    ...overrides,
  });
  // A goal-generated webinar Funnel has its three steps but no fixed start/end dates.
  const undatedWebinar = () => {
    const content = createGoalFunnelStepPages({ id: "flow_webinar", name: "Webinar", goal: "webinar", domain: "webinar" })!;
    expect(content.flow.webinar?.startsAt ?? null).toBeNull();
    return content;
  };

  beforeEach(() => {
    mocks.findFirst.mockResolvedValue(page({ draftContent: undatedWebinar(), draftFormId: "form-1", draftLiveId: "live-1" }));
    mocks.formFindMany.mockResolvedValue([form]);
  });

  it("publishes an evergreen-bound webinar Funnel without fixed dates", async () => {
    mocks.liveFindFirst.mockResolvedValue(live());
    await expect(publishLandingPage("page-1", 2)).resolves.toMatchObject({ id: "page-1", version: 1 });
    expect(mocks.liveFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ isEvergreen: true, evergreenScheduleMode: true, video: { select: expect.objectContaining({ durationSec: true }) } }),
    }));
  });

  it.each([
    ["a regular live", { isEvergreen: false }],
    ["an evergreen flag on a real-time broadcast", { streamMode: "live" }],
    ["an evergreen flag without a known video duration", { video: { ...live().video, durationSec: null } }],
    ["an evergreen flag with an unusable daily schedule", { evergreenScheduleMode: "recurring_daily", evergreenDailyTimes: [] }],
  ])("still requires fixed dates for %s", async (_label, overrides) => {
    mocks.liveFindFirst.mockResolvedValue(live(overrides));
    await expect(publishLandingPage("page-1", 2)).rejects.toThrow("landing_page_webinar_schedule_required");
    expect(mocks.versionCreate).not.toHaveBeenCalled();
  });
});

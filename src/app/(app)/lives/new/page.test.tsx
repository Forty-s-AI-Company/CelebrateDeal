import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  projectFindFirst: vi.fn(),
  projectFindMany: vi.fn(),
  requireVendorManager: vi.fn(),
  prefFindUnique: vi.fn(),
  getCsrfToken: vi.fn(),
  videoFindMany: vi.fn(),
  productFindMany: vi.fn(),
  registrationFormFindMany: vi.fn(),
  messageTemplateFindMany: vi.fn(),
  interactionScriptFindMany: vi.fn(),
  affiliateFindMany: vi.fn(),
  teamMembershipFindMany: vi.fn(),
  partnerFunnelPageFindMany: vi.fn(),
  automationRuleFindMany: vi.fn(),
  liveStudioDraftFindFirst: vi.fn(),
  liveStudioDraftFindMany: vi.fn(),
  liveStepperForm: vi.fn(() => null),
}));

vi.mock("@/lib/auth", () => ({
  requireVendorManager: mocks.requireVendorManager,
  requireVendorManagerContext: async () => ({ auth: { user: { id: "user-1" } }, vendor: await mocks.requireVendorManager() }),
}));
vi.mock("@/lib/csrf", () => ({
  getCsrfToken: mocks.getCsrfToken,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    salesProject: { findFirst: mocks.projectFindFirst, findMany: mocks.projectFindMany },
    userOnboardingPreference: { findUnique: mocks.prefFindUnique },
    video: { findMany: mocks.videoFindMany },
    product: { findMany: mocks.productFindMany },
    registrationForm: { findMany: mocks.registrationFormFindMany },
    messageTemplate: { findMany: mocks.messageTemplateFindMany },
    interactionScript: { findMany: mocks.interactionScriptFindMany },
    affiliate: { findMany: mocks.affiliateFindMany },
    teamMembership: { findMany: mocks.teamMembershipFindMany },
    partnerFunnelPage: { findMany: mocks.partnerFunnelPageFindMany },
    automationRule: { findMany: mocks.automationRuleFindMany },
    liveStudioDraft: {
      findFirst: mocks.liveStudioDraftFindFirst,
      findMany: mocks.liveStudioDraftFindMany,
    },
  }),
}));
vi.mock("@/components/live-stepper-form", () => ({
  LiveStepperForm: mocks.liveStepperForm,
}));

import NewLivePage from "./page";
import { liveReadyVideoWhere } from "@/lib/live-video-readiness";
import {
  LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
  REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
} from "@/lib/message-template";
import { emptyLiveStudioDraft } from "@/lib/live-studio-draft";

function trackQuery<T>(tracker: { active: number; max: number }, result: T) {
  return async () => {
    tracker.active += 1;
    tracker.max = Math.max(tracker.max, tracker.active);
    await Promise.resolve();
    tracker.active -= 1;
    return result;
  };
}

describe("NewLivePage data minimization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectFindFirst.mockResolvedValue(null);
    mocks.projectFindMany.mockResolvedValue([]);
    mocks.prefFindUnique.mockResolvedValue(null);
    mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });
    mocks.getCsrfToken.mockResolvedValue("csrf-token");
    mocks.liveStudioDraftFindFirst.mockResolvedValue(null);
    mocks.liveStudioDraftFindMany.mockResolvedValue([]);
    for (const mock of [
      mocks.videoFindMany,
      mocks.productFindMany,
      mocks.registrationFormFindMany,
      mocks.messageTemplateFindMany,
      mocks.interactionScriptFindMany,
      mocks.affiliateFindMany,
      mocks.teamMembershipFindMany,
      mocks.partnerFunnelPageFindMany,
      mocks.automationRuleFindMany,
    ]) {
      mock.mockResolvedValue([]);
    }
  });

  it("passes the vendor's follow-up trio, read only for the session vendor (WO-B5)", async () => {
    mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei", betaFeatureGrants: ["automation_form_no_show"] });
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));
    expect(mocks.automationRuleFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", OR: [{ id: { in: expect.any(Array) } }, { trigger: "payment_paid" }] },
      select: { id: true, isActive: true, trigger: true, _count: { select: { steps: true } } },
    });
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      followupTrio: [
        { kind: "no_show", status: "not_created", available: true, missingFeatures: [] },
        { kind: "watched_not_bought", status: "not_created", available: false, missingFeatures: ["觀看進度追蹤", "延遲寄送"], stepMissing: false },
        { kind: "purchased", status: "not_created", available: true, missingFeatures: [], otherPaymentRules: 0 },
      ],
    }), undefined);
  });

  it("passes a validated tenant project from the query into the create form", async () => {
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1" });
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ projectId: "project-1" }) }));
    expect(mocks.projectFindFirst).toHaveBeenCalledWith({ where: { id: "project-1", vendorId: "vendor-1", status: { not: "archived" } }, select: { id: true } });
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1" }), undefined);
  });

  it("does not render a form for an unavailable project", async () => {
    await expect(NewLivePage({ searchParams: Promise.resolve({ projectId: "foreign-project" }) })).rejects.toThrow("404");
    expect(mocks.liveStepperForm).not.toHaveBeenCalled();
  });

  it("recovers project context from the saved draft without a project query", async () => {
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1" });
    mocks.liveStudioDraftFindFirst.mockResolvedValue({ id: "draft-1", revision: 2, payload: { ...emptyLiveStudioDraft(), projectId: "project-1" }, updatedAt: new Date("2026-10-04T00:00:00Z") });
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1" }) }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1" }), undefined);
  });

  it("rejects a project query that conflicts with the saved draft scope", async () => {
    mocks.liveStudioDraftFindFirst.mockResolvedValue({ id: "draft-1", revision: 2, payload: { ...emptyLiveStudioDraft(), projectId: "project-1" }, updatedAt: new Date("2026-10-04T00:00:00Z") });
    await expect(NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1", projectId: "project-2" }) })).rejects.toThrow("404");
    expect(mocks.projectFindFirst).not.toHaveBeenCalled();
  });

  it("rejects a projectId param when the resumed draft has no project", async () => {
    mocks.liveStudioDraftFindFirst.mockResolvedValue({ id: "draft-1", revision: 2, payload: { ...emptyLiveStudioDraft() }, updatedAt: new Date("2026-10-04T00:00:00Z") });
    await expect(NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1", projectId: "project-1" }) })).rejects.toThrow("404");
    expect(mocks.projectFindFirst).not.toHaveBeenCalled();
    expect(mocks.liveStepperForm).not.toHaveBeenCalled();
  });

  it("resumes a draft whose projectId param equals the draft project, without reading the preference or showing the overview notice", async () => {
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1", name: "原型食物" });
    mocks.liveStudioDraftFindFirst.mockResolvedValue({ id: "draft-1", revision: 2, payload: { ...emptyLiveStudioDraft(), projectId: "project-1" }, updatedAt: new Date("2026-10-04T00:00:00Z") });
    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1", projectId: "project-1" }) }));
    expect(mocks.prefFindUnique).not.toHaveBeenCalled();
    expect(html).not.toContain("全部專案總覽");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1" }), undefined);
  });

  it("resuming an unscoped draft without a param does not read the preference or show the overview notice", async () => {
    mocks.liveStudioDraftFindFirst.mockResolvedValue({ id: "draft-1", revision: 2, payload: { ...emptyLiveStudioDraft() }, updatedAt: new Date("2026-10-04T00:00:00Z") });
    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1" }) }));
    expect(mocks.prefFindUnique).not.toHaveBeenCalled();
    expect(html).not.toContain("全部專案總覽");
    expect(html).not.toContain("將建立於專案");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: null }), undefined);
  });

  it("tells the merchant which project a new live will be created in", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: "project-1", selectedProject: { id: "project-1", name: "原型食物", status: "active" } });
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1" });
    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("將建立於專案：原型食物");
  });

  it("defaults a new live to the scoped workspace project when no projectId is given", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: "project-1", selectedProject: { id: "project-1", name: "原型食物", status: "active" } });
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1" });
    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));
    expect(mocks.prefFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId_vendorId: { userId: "user-1", vendorId: "vendor-1" } } }));
    expect(mocks.projectFindFirst).toHaveBeenCalledWith({ where: { id: "project-1", vendorId: "vendor-1", status: { not: "archived" } }, select: { id: true } });
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1" }), undefined);
    expect(html).not.toContain("全部專案總覽");
  });

  it("leaves the project to be picked in the studio in the aggregate overview, without the old unattached notice", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: null, selectedProject: null });
    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));
    expect(mocks.projectFindFirst).not.toHaveBeenCalled();
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: null }), undefined);
    expect(html).not.toContain("不會歸屬任何專案");
  });

  it("offers the vendor's own non-archived projects to the form drawer when no project is in scope", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: null, selectedProject: null });
    mocks.projectFindMany.mockResolvedValue([{ id: "project-1", name: "原型食物" }]);
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));
    expect(mocks.projectFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1", status: { not: "archived" } } }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: null, projectChoices: [{ id: "project-1", name: "原型食物" }] }), undefined);
  });

  it("does not offer project choices when a project is already in scope", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: "project-1", selectedProject: { id: "project-1", name: "原型食物", status: "active" } });
    mocks.projectFindFirst.mockResolvedValue({ id: "project-1" });
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));
    expect(mocks.projectFindMany).not.toHaveBeenCalled();
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", projectChoices: undefined }), undefined);
  });

  it("rejects a scoped default that is not owned by the current vendor", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: "foreign-project", selectedProject: { id: "foreign-project", name: "他人", status: "active" } });
    mocks.projectFindFirst.mockResolvedValue(null);
    await expect(NewLivePage({ searchParams: Promise.resolve({}) })).rejects.toThrow("404");
    expect(mocks.projectFindFirst).toHaveBeenCalledWith({ where: { id: "foreign-project", vendorId: "vendor-1", status: { not: "archived" } }, select: { id: true } });
    expect(mocks.liveStepperForm).not.toHaveBeenCalled();
  });

  it("looks up the name of an explicit projectId inside the current vendor and shows it", async () => {
    mocks.projectFindFirst.mockImplementation(async ({ select }: { select: { id?: boolean; name?: boolean } }) => (select.name ? { name: "春季檔期" } : { id: "project-2" }));
    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ projectId: "project-2" }) }));
    expect(mocks.projectFindFirst).toHaveBeenCalledWith({ where: { id: "project-2", vendorId: "vendor-1", status: { not: "archived" } }, select: { name: true } });
    expect(html).toContain("將建立於專案：春季檔期");
  });

  it("lets an explicit projectId override the scoped default without reading the preference", async () => {
    mocks.projectFindFirst.mockResolvedValue({ id: "project-2" });
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ projectId: "project-2" }) }));
    expect(mocks.prefFindUnique).not.toHaveBeenCalled();
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-2" }), undefined);
  });

  it("only serializes the video identifier, title, source type and length into the client form", async () => {
    mocks.videoFindMany.mockResolvedValueOnce([
      { id: "loop-1", title: "等候", sourceType: "url", durationSec: 60, videoUrl: "https://video.example.test/loop.mp4" },
      { id: "loop-stream", title: "Stream 網址", sourceType: "url", durationSec: 60, videoUrl: "https://videodelivery.net/a1b2c3d4e5f60718293a4b5c6d7e8f90/manifest/video.m3u8" },
      { id: "loop-hls", title: "自架 HLS", sourceType: "url", durationSec: 60, videoUrl: "https://video.example.test/loop.m3u8" },
    ]);
    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));

    expect(mocks.videoFindMany).toHaveBeenCalledExactlyOnceWith({
      where: liveReadyVideoWhere("vendor-1"),
      select: { id: true, title: true, sourceType: true, durationSec: true, videoUrl: true },
      orderBy: { createdAt: "desc" },
    });
    // The URL is read only to flag a self-reported Stream URL (review m-A); it never reaches the client form.
    const formProps = (mocks.liveStepperForm.mock.calls.at(-1) as unknown as [{ videos: unknown[] }])[0];
    expect(formProps.videos).toEqual([
      { id: "loop-1", title: "等候", sourceType: "url", durationSec: 60, selfReportedUrlRefused: false },
      { id: "loop-stream", title: "Stream 網址", sourceType: "url", durationSec: 60, selfReportedUrlRefused: true },
      { id: "loop-hls", title: "自架 HLS", sourceType: "url", durationSec: 60, selfReportedUrlRefused: true },
    ]);
    expect(JSON.stringify(formProps.videos)).not.toContain("videoUrl");
    expect(mocks.messageTemplateFindMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        vendorId: "vendor-1",
        OR: [
          REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
          LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
          { channel: "email", trigger: "post_live_followup", isActive: true },
        ],
      },
      select: { id: true, name: true, channel: true, trigger: true, subject: true, body: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.productFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", isActive: true, fulfillmentTypeConfirmed: true },
      select: { id: true, name: true, inventory: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.registrationFormFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", isActive: true },
      select: { id: true, name: true, fields: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.interactionScriptFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", status: "published" },
      select: { id: true, name: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.affiliateFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", isActive: true },
      select: { id: true, name: true, code: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.teamMembershipFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", status: "ACTIVE", leftAt: null },
      select: {
        id: true,
        teamId: true,
        team: { select: { name: true } },
        vendorMember: { select: { user: { select: { name: true } } } },
      },
      orderBy: [{ teamId: "asc" }, { createdAt: "asc" }],
    });
  });

  it("passes only tenant-scoped member and page labels to the visual Stream editor", async () => {
    mocks.teamMembershipFindMany.mockResolvedValue([{
      id: "member-1",
      teamId: "team-1",
      team: { name: "北區團隊" },
      vendorMember: { user: { name: "王小明" } },
    }]);
    mocks.partnerFunnelPageFindMany.mockResolvedValue([{ id: "page-1", slug: "summer", headline: "夏日推廣頁" }]);

    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));

    expect(mocks.partnerFunnelPageFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1" },
      select: { id: true, slug: true, headline: true },
      orderBy: { updatedAt: "desc" },
    });
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      timeZone: "Asia/Taipei",
      streamMembers: [{ id: "member-1", teamId: "team-1", label: "北區團隊 · 王小明" }],
      streamPages: [{ id: "page-1", label: "夏日推廣頁 · /summer" }],
    }), undefined);
  });

  it("offers only structurally valid forms and message templates to publish readiness", async () => {
    mocks.registrationFormFindMany.mockResolvedValue([
      {
        id: "form-ready",
        name: "有效表單",
        fields: [
          { key: "name", label: "姓名", type: "text", required: true },
          { key: "email", label: "Email", type: "email", required: true },
        ],
      },
      { id: "form-broken", name: "缺欄位表單", fields: [] },
    ]);
    mocks.messageTemplateFindMany.mockResolvedValue([
      { id: "template-ready", name: "可寄送", channel: "email", trigger: "registration_confirmed", subject: "報名成功", body: "{{name}} {{unsubscribe_url}}" },
      { id: "template-broken", name: "變數錯誤", channel: "email", trigger: "registration_confirmed", subject: "報名成功", body: "{{unsupported}}" },
    ]);

    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      forms: [{ id: "form-ready", name: "有效表單" }],
      templates: [{ id: "template-ready", name: "可寄送", channel: "email", trigger: "registration_confirmed" }],
    }), undefined);
  });

  it("keeps create-live reads at one in-flight query", async () => {
    const tracker = { active: 0, max: 0 };
    mocks.videoFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.productFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.registrationFormFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.messageTemplateFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.interactionScriptFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.affiliateFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.teamMembershipFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.partnerFunnelPageFindMany.mockImplementation(trackQuery(tracker, []));
    mocks.getCsrfToken.mockImplementation(trackQuery(tracker, "csrf-token"));
    mocks.liveStudioDraftFindFirst.mockImplementation(trackQuery(tracker, null));
    mocks.liveStudioDraftFindMany.mockImplementation(trackQuery(tracker, []));

    await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1" }) });

    expect(tracker.max).toBe(1);
  });

  it("restores only a current-vendor, unconsumed create draft", async () => {
    mocks.liveStudioDraftFindFirst.mockResolvedValue({
      id: "draft-1",
      revision: 4,
      payload: { title: "可復原直播" },
      updatedAt: new Date("2026-08-08T01:00:00.000Z"),
    });

    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-1" }) }));

    expect(mocks.liveStudioDraftFindFirst).toHaveBeenCalledWith({
      where: {
        id: "draft-1",
        vendorId: "vendor-1",
        liveId: null,
        consumedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      select: { id: true, revision: true, payload: true, updatedAt: true },
    });
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialDraft: expect.objectContaining({
        id: "draft-1",
        revision: 4,
        payload: expect.objectContaining({ flowVersion: 3, activeStep: 0, title: "可復原直播" }),
        // The stored row is a partial legacy payload, so the studio re-saves it before publishing.
        storedPayloadOutdated: true,
      }),
    }), undefined);
  });

  it("resumes an eight-step v2 create draft on the 通知 step", async () => {
    mocks.liveStudioDraftFindFirst.mockResolvedValue({
      id: "draft-v2",
      revision: 6,
      payload: { ...emptyLiveStudioDraft(), flowVersion: 2, title: "八步草稿", activeStep: 5 },
      updatedAt: new Date("2026-08-08T01:00:00.000Z"),
    });

    renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-v2" }) }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialDraft: expect.objectContaining({
        id: "draft-v2",
        revision: 6,
        payload: expect.objectContaining({ flowVersion: 3, activeStep: 2, title: "八步草稿" }),
        storedPayloadOutdated: true,
      }),
    }), undefined);
  });

  it("does not flag a stored v3 create draft for a re-save", async () => {
    mocks.liveStudioDraftFindFirst.mockResolvedValue({
      id: "draft-v3",
      revision: 2,
      payload: { ...emptyLiveStudioDraft(), title: "四步草稿", activeStep: 1 },
      updatedAt: new Date("2026-08-08T01:00:00.000Z"),
    });

    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({ draft: "draft-v3" }) }));

    expect(html).toContain("4 個步驟（內容、成交、通知、發布）");
    const initialDraft = (mocks.liveStepperForm.mock.calls.at(-1) as unknown as [{ initialDraft?: unknown }] | undefined)?.[0].initialDraft;
    expect(initialDraft).toMatchObject({ id: "draft-v3", payload: { flowVersion: 3, activeStep: 1 } });
    expect(initialDraft).not.toHaveProperty("storedPayloadOutdated");
  });

  it("offers tenant-scoped unconsumed drafts when the merchant returns without a draft URL", async () => {
    mocks.liveStudioDraftFindMany.mockResolvedValue([
      {
        id: "draft-latest",
        payload: { ...emptyLiveStudioDraft(), title: "週五新品直播", activeStep: 3 },
        updatedAt: new Date("2026-08-08T01:00:00.000Z"),
      },
      {
        id: "draft-earlier",
        payload: { title: "會員回饋場", activeStep: 1 },
        updatedAt: new Date("2026-08-07T01:00:00.000Z"),
      },
    ]);

    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));

    expect(mocks.liveStudioDraftFindMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        liveId: null,
        consumedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      select: { id: true, payload: true, updatedAt: true },
      orderBy: { updatedAt: "desc" },
      take: 3,
    });
    expect(html).toContain("找到未完成的直播草稿");
    expect(html).toContain("週五新品直播");
    // A v3 row at its last step, and a five-step legacy row at its products step (→ v2 step 2 → 成交).
    expect(html).toContain("第 4 步：發布");
    expect(html).toContain("第 2 步：成交");
    expect(html).toContain("/lives/new?draft=draft-latest");
    expect(html).toContain("會員回饋場");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ initialDraft: undefined }), undefined);
  });

  it("renders resumable draft timestamps in the current merchant timezone", async () => {
    mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1", timezone: "America/New_York" });
    mocks.liveStudioDraftFindMany.mockResolvedValue([{
      id: "draft-timezone",
      payload: { title: "時區草稿", activeStep: 0 },
      updatedAt: new Date("2026-08-08T01:00:00.000Z"),
    }]);

    const html = renderToStaticMarkup(await NewLivePage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain("2026/8/7");
    expect(html).toContain("21:00:00");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ timeZone: "America/New_York" }), undefined);
  });

  it("does not load an unavailable draft and explains how to recover", async () => {
    mocks.liveStudioDraftFindMany.mockResolvedValue([{
      id: "draft-current",
      payload: { title: "仍可續作", activeStep: 2 },
      updatedAt: new Date("2026-08-08T01:00:00.000Z"),
    }]);

    const html = renderToStaticMarkup(await NewLivePage({
      searchParams: Promise.resolve({ draft: "draft-expired" }),
    }));

    expect(html).toContain("指定的直播草稿已失效、已完成或不屬於目前商店");
    expect(html).toContain("仍可續作");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ initialDraft: undefined }), undefined);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManager: vi.fn(),
  requireVendorManagerContext: vi.fn(),
  getSalesProjectScope: vi.fn(),
  getCsrfToken: vi.fn(),
  liveFindFirst: vi.fn(),
  videoFindMany: vi.fn(),
  productFindMany: vi.fn(),
  formFindMany: vi.fn(),
  templateFindMany: vi.fn(),
  scriptFindMany: vi.fn(),
  affiliateFindMany: vi.fn(),
  teamMembershipFindMany: vi.fn(),
  partnerFunnelPageFindMany: vi.fn(),
  automationRuleFindMany: vi.fn(),
  draftFindFirst: vi.fn(),
  liveStepperForm: vi.fn(() => null),
  notFound: vi.fn(() => { throw new Error("NOT_FOUND"); }),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: mocks.requireVendorManager,
  requireVendorManagerContext: mocks.requireVendorManagerContext,
}));
vi.mock("@/lib/sales-project-scope", () => ({ getSalesProjectScope: mocks.getSalesProjectScope }));
vi.mock("@/lib/csrf", () => ({ getCsrfToken: mocks.getCsrfToken }));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    live: { findFirst: mocks.liveFindFirst },
    video: { findMany: mocks.videoFindMany },
    product: { findMany: mocks.productFindMany },
    registrationForm: { findMany: mocks.formFindMany },
    messageTemplate: { findMany: mocks.templateFindMany },
    interactionScript: { findMany: mocks.scriptFindMany },
    affiliate: { findMany: mocks.affiliateFindMany },
    teamMembership: { findMany: mocks.teamMembershipFindMany },
    partnerFunnelPage: { findMany: mocks.partnerFunnelPageFindMany },
    automationRule: { findMany: mocks.automationRuleFindMany },
    liveStudioDraft: { findFirst: mocks.draftFindFirst },
    liveInteractionRun: { count: async () => 0 },
  }),
}));
vi.mock("@/lib/live-quota-policy", () => ({
  parseLiveQuotaPolicy: () => ({
    affiliateMode: "enabled",
    defaultAffiliateCode: null,
    maxConcurrentViewers: 500,
    stopWhenCreditsBelow: 300,
    quotaPayerScope: "VENDOR",
    usageAttributionMode: "PROMOTER",
    splitOwnerBps: 3000,
    splitPromoterBps: 7000,
    customAllocations: [],
    memberQuotas: [],
    pageQuotas: [],
  }),
}));
vi.mock("@/components/live-stepper-form", () => ({ LiveStepperForm: mocks.liveStepperForm }));

import EditLivePage from "./page";
import {
  LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
  REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
} from "@/lib/message-template";
import { emptyLiveStudioDraft } from "@/lib/live-studio-draft";

const live = {
  id: "live-1",
  vendorId: "vendor-1",
  title: "測試直播",
  slug: "test-live",
  scheduledAt: new Date("2026-08-08T01:00:00.000Z"),
  status: "scheduled",
  streamMode: "vod",
  videoId: null,
  formId: null,
  messageTemplateId: null,
  liveReminderTemplateId: null,
  liveReminderOffsetMinutes: 60,
  interactionScriptId: "draft-script",
  description: null,
  heroImageUrl: null,
  heroImageAssetId: null,
  accentCopy: null,
  cloudflareLiveInputUid: null,
  replayEnabled: true,
  replayAvailableUntil: new Date("2026-08-09T01:00:00.000Z"),
  quotaPolicy: null,
  products: [],
  notificationRules: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1", timezone: "Asia/Taipei" });
  mocks.requireVendorManagerContext.mockResolvedValue({
    auth: { user: { id: "user-1" } },
    vendor: { id: "vendor-1", timezone: "Asia/Taipei" },
  });
  mocks.getSalesProjectScope.mockResolvedValue({ projectId: null });
  mocks.getCsrfToken.mockResolvedValue("csrf-token");
  mocks.liveFindFirst.mockResolvedValue(live);
  mocks.videoFindMany.mockResolvedValue([]);
  mocks.productFindMany.mockResolvedValue([]);
  mocks.formFindMany.mockResolvedValue([]);
  mocks.templateFindMany.mockResolvedValue([]);
  mocks.scriptFindMany.mockResolvedValue([{ id: "published-script", name: "已發布腳本", status: "published" }]);
  mocks.affiliateFindMany.mockResolvedValue([]);
  mocks.teamMembershipFindMany.mockResolvedValue([]);
  mocks.partnerFunnelPageFindMany.mockResolvedValue([]);
  mocks.automationRuleFindMany.mockResolvedValue([]);
  mocks.draftFindFirst.mockResolvedValue(null);
});

describe("EditLivePage unified Live Studio", () => {
  it("offers only published scripts and maps the existing live into the canonical eight-step draft", async () => {
    const html = renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.scriptFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", status: "published" },
      select: { id: true, name: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.templateFindMany).toHaveBeenCalledWith({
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
      select: { id: true, name: true, inventory: true, checkoutUrl: true },
      orderBy: { createdAt: "desc" },
    });
    expect(mocks.formFindMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", isActive: true },
      select: { id: true, name: true, fields: true },
      orderBy: { createdAt: "desc" },
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain("目前綁定的互動腳本不是已發布版本");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      liveId: "live-1",
      currentStatus: "scheduled",
      initialValues: expect.objectContaining({
        title: "測試直播",
        scheduledAt: "2026-08-08T09:00",
        interactionScriptId: "",
        replayEnabled: true,
        replayAvailableUntil: "2026-08-09T09:00",
        flowVersion: 3,
        activeStep: 0,
      }),
      timeZone: "Asia/Taipei",
    }), undefined);
  });

  it("lists the scoped project's forms and hands the studio the live's own project so a form created in its drawer stays listed", async () => {
    mocks.getSalesProjectScope.mockResolvedValue({ projectId: "project-1" });
    mocks.liveFindFirst.mockResolvedValue({ ...live, projectId: "project-1" });
    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.formFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", isActive: true, projectId: "project-1" },
    }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ liveId: "live-1", projectId: "project-1" }), undefined);
  });

  it("gives the studio the live's own project, not the workspace scope, in the all-projects overview", async () => {
    mocks.getSalesProjectScope.mockResolvedValue({ projectId: null, isAggregate: true });
    mocks.liveFindFirst.mockResolvedValue({ ...live, projectId: "project-of-live" });
    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ liveId: "live-1", projectId: "project-of-live" }), undefined);
    expect((mocks.liveStepperForm.mock.calls as unknown[][])[0]![0]).not.toHaveProperty("projectChoices");
  });

  it("keeps a different workspace project out of the way: the live's project wins", async () => {
    mocks.getSalesProjectScope.mockResolvedValue({ projectId: "project-scope" });
    mocks.liveFindFirst.mockResolvedValue({ ...live, projectId: "project-of-live" });
    renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-of-live" }), undefined);
  });

  it("passes no project for a legacy live that has none", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, projectId: null });
    renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ liveId: "live-1", projectId: null }), undefined);
  });

  it("tells the studio when the live's own project is archived", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, projectId: "project-of-live", salesProject: { status: "archived" } });
    renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-of-live", projectArchived: true }), undefined);
    mocks.liveStepperForm.mockClear();
    mocks.liveFindFirst.mockResolvedValue({ ...live, projectId: "project-of-live", salesProject: { status: "published" } });
    renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({ projectArchived: false }), undefined);
  });

  it("formats the same UTC instant using another merchant timezone", async () => {
    mocks.requireVendorManagerContext.mockResolvedValue({
      auth: { user: { id: "user-1" } },
      vendor: { id: "vendor-1", timezone: "America/New_York" },
    });

    const tree = await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    });
    renderToStaticMarkup(tree);

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      timeZone: "America/New_York",
      initialValues: expect.objectContaining({
        scheduledAt: "2026-08-07T21:00",
        replayAvailableUntil: "2026-08-08T21:00",
      }),
    }), undefined);
  });

  it("maps a null replay deadline to an empty Studio value", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, replayAvailableUntil: null });

    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialValues: expect.objectContaining({ replayAvailableUntil: "" }),
    }), undefined);
  });

  it("warns and removes unavailable sales resources from the next saved draft", async () => {
    mocks.liveFindFirst.mockResolvedValue({
      ...live,
      interactionScriptId: null,
      videoId: "video-unready",
      formId: "form-broken",
      products: [{ productId: "product-inactive" }],
    });
    mocks.formFindMany.mockResolvedValue([{
      id: "form-broken",
      name: "缺欄位表單",
      fields: [],
    }]);

    const html = renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(html).toContain("影片或即時直播 已無法播放");
    expect(html).toContain("商品已停用或尚未確認履約類型");
    expect(html).toContain("報名表已停用或缺少必要姓名／Email 欄位");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialValues: expect.objectContaining({
        videoId: "",
        formId: "",
        productIds: [],
      }),
    }), undefined);
  });

  it("keeps a ready pre-recorded 開播前等候影片 and drops one that can no longer loop", async () => {
    const lastInitialValues = () => (mocks.liveStepperForm.mock.calls.at(-1) as unknown as [{ initialValues: Record<string, unknown> }])[0].initialValues;
    mocks.videoFindMany.mockResolvedValue([
      { id: "loop-1", title: "等候循環", sourceType: "url", durationSec: 24, videoUrl: "https://video.example.test/loop.mp4" },
      // #736 m-1: a self-reported URL that is not a direct video file.
      { id: "hls-url", title: "自架 HLS", sourceType: "url", durationSec: 24, videoUrl: "https://video.example.test/loop.m3u8" },
      { id: "obs-input", title: "OBS", sourceType: "cloudflare_live", durationSec: 0 },
      { id: "long-1", title: "完整講座", sourceType: "url", durationSec: 3_600 },
      // A self-reported 60 s whose URL is a Cloudflare Stream manifest of any length (review m-A).
      { id: "stream-url", title: "Stream 網址", sourceType: "url", durationSec: 60, videoUrl: "https://videodelivery.net/a1b2c3d4e5f60718293a4b5c6d7e8f90/manifest/video.m3u8" },
    ]);
    mocks.liveFindFirst.mockResolvedValue({ ...live, interactionScriptId: null, waitingVideoId: "loop-1" });
    let html = renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
    expect(html).not.toContain("開播前等候影片已無法播放");
    expect(lastInitialValues()).toMatchObject({ waitingVideoId: "loop-1" });

    for (const [waitingVideoId, videoId] of [["obs-input", null], ["archived-or-foreign", null], ["long-1", null], ["stream-url", null], ["hls-url", null], ["loop-1", "loop-1"]]) {
      mocks.liveFindFirst.mockResolvedValue({ ...live, interactionScriptId: null, waitingVideoId, videoId });
      html = renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
      expect(html).toContain("開播前等候影片已無法播放");
      expect(lastInitialValues()).not.toHaveProperty("waitingVideoId");
    }

    // Without one, the draft has no key at all, so earlier saved drafts still compare equal.
    mocks.liveFindFirst.mockResolvedValue({ ...live, interactionScriptId: null, waitingVideoId: null });
    html = renderToStaticMarkup(await EditLivePage({ params: Promise.resolve({ id: "live-1" }), searchParams: Promise.resolve({}) }));
    expect(html).not.toContain("開播前等候影片");
    expect(lastInitialValues()).not.toHaveProperty("waitingVideoId");
  });

  it("warns and unbinds a live reminder template that is no longer available", async () => {
    mocks.liveFindFirst.mockResolvedValue({
      ...live,
      interactionScriptId: null,
      liveReminderTemplateId: "disabled-reminder",
    });

    const html = renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(html).toContain("目前綁定的開播提醒模板已停用");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialValues: expect.objectContaining({ liveReminderTemplateId: "" }),
    }), undefined);
  });

  it("announces durable reminder reconciliation after an edited schedule is accepted", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, interactionScriptId: null });

    const html = renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({ notice: "reminders_reconciling" }),
    }));

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("正在分批更新已驗證報名者的開播提醒");
  });

  it("hydrates existing rules in stable order and warns when a rule template is unavailable", async () => {
    mocks.liveFindFirst.mockResolvedValue({
      ...live,
      interactionScriptId: null,
      notificationRules: [{
        id: "rule-post-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        messageTemplateId: "missing-followup",
        trigger: "post_live_followup",
        offsetMinutes: 15,
        sortOrder: 0,
        isActive: true,
      }],
    });

    const html = renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(html).toContain("目前有通知規則綁定到已停用、已刪除或類型不符的 Email 模板");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialValues: expect.objectContaining({
        notificationRules: [{
          id: "rule-post-1",
          messageTemplateId: "missing-followup",
          trigger: "post_live_followup",
          offsetMinutes: 15,
          sortOrder: 0,
          isActive: true,
        }],
      }),
    }), undefined);
  });

  it("warns and unbinds a notification template that cannot send registration email", async () => {
    mocks.liveFindFirst.mockResolvedValue({ ...live, interactionScriptId: null, messageTemplateId: "legacy-sms" });

    const html = renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(html).toContain("目前綁定的通知模板不是啟用中的");
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialValues: expect.objectContaining({ messageTemplateId: "" }),
    }), undefined);
  });

  it("loads the current optimistic edit revision without creating a second writer", async () => {
    mocks.draftFindFirst.mockResolvedValue({
      id: "draft-live-1",
      revision: 7,
      payload: {
        ...emptyLiveStudioDraft(),
        title: "草稿中的標題",
        scheduledAt: "2026-08-09T10:00",
        replayEnabled: false,
        replayAvailableUntil: "",
      },
      updatedAt: new Date("2026-08-08T02:00:00.000Z"),
    });

    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.draftFindFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", liveId: "live-1", consumedAt: null, expiresAt: { gt: expect.any(Date) } },
      select: { id: true, revision: true, payload: true, updatedAt: true },
    });
    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialDraft: expect.objectContaining({
        id: "draft-live-1",
        revision: 7,
        payload: expect.objectContaining({ scheduledAt: "2026-08-09T10:00", replayAvailableUntil: "" }),
      }),
    }), undefined);
    // A stored v3 row is exactly what the publish claim compares: no re-save needed.
    expect((mocks.liveStepperForm.mock.calls.at(-1) as unknown as [{ initialDraft?: unknown }] | undefined)?.[0].initialDraft).not.toHaveProperty("storedPayloadOutdated");
  });

  it("resumes an eight-step v2 edit draft on the matching four-step step and flags it for a re-save", async () => {
    mocks.draftFindFirst.mockResolvedValue({
      id: "draft-live-v2",
      revision: 3,
      payload: { ...emptyLiveStudioDraft(), flowVersion: 2, title: "八步草稿", activeStep: 5 },
      updatedAt: new Date("2026-08-08T02:00:00.000Z"),
    });

    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialDraft: expect.objectContaining({
        id: "draft-live-v2",
        revision: 3,
        payload: expect.objectContaining({ flowVersion: 3, activeStep: 2, title: "八步草稿" }),
        storedPayloadOutdated: true,
      }),
    }), undefined);
  });

  it("falls back to the Live's values for an unreadable draft row and flags it for a re-save", async () => {
    mocks.draftFindFirst.mockResolvedValue({
      id: "draft-live-broken",
      revision: 2,
      payload: { flowVersion: 3, activeStep: 9 },
      updatedAt: new Date("2026-08-08T02:00:00.000Z"),
    });

    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      initialDraft: expect.objectContaining({
        id: "draft-live-broken",
        payload: expect.objectContaining({ title: "測試直播", flowVersion: 3, activeStep: 0 }),
        storedPayloadOutdated: true,
      }),
    }), undefined);
  });

  it("provides tenant-scoped Stream allocation choices without serializing member email", async () => {
    mocks.teamMembershipFindMany.mockResolvedValue([{
      id: "member-1",
      teamId: "team-1",
      team: { name: "北區團隊" },
      vendorMember: { user: { name: "王小明" } },
    }]);
    mocks.partnerFunnelPageFindMany.mockResolvedValue([{ id: "page-1", slug: "summer", headline: "夏日推廣頁" }]);

    renderToStaticMarkup(await EditLivePage({
      params: Promise.resolve({ id: "live-1" }),
      searchParams: Promise.resolve({}),
    }));

    expect(mocks.liveStepperForm).toHaveBeenCalledWith(expect.objectContaining({
      streamMembers: [{ id: "member-1", teamId: "team-1", label: "北區團隊 · 王小明" }],
      streamPages: [{ id: "page-1", label: "夏日推廣頁 · /summer" }],
    }), undefined);
  });
});

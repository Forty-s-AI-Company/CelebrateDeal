import { notFound } from "next/navigation";
import { LiveStepperForm } from "@/components/live-stepper-form";
import { LiveChatModeration } from "@/components/live-chat-moderation";
import { LiveProductPushPanel } from "@/components/live-product-push-panel";
import { LiveInteractionStudio } from "@/components/live-interaction-studio";
import { loadLiveChatModeration } from "@/lib/live-chat-moderation";
import { EvergreenWebinarSettings, type EvergreenWebinarSettingsValue } from "@/components/evergreen-webinar-settings";
import { ButtonLink, PageHeader } from "@/components/ui";
import { requireVendorManagerContext } from "@/lib/auth";
import { isFeatureEnabled } from "@/lib/feature-gates";
import { getCsrfToken } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { loadFollowupTrioState } from "@/lib/automation-followup-trio";
import { LiveStudioDraftPayloadSchema, parseStoredLiveStudioDraft, type LiveStudioDraftPayload } from "@/lib/live-studio-draft";
import { LIVE_STUDIO_FIRST_STEP_INDEX, liveStudioStepSummary } from "@/lib/live-studio-steps";
import { parseLiveQuotaPolicy } from "@/lib/live-quota-policy";
import { liveReadyVideoWhere } from "@/lib/live-video-readiness";
import { isWaitingVideoOption, toLiveVideoOption } from "@/lib/live-waiting-video";
import { formatZonedDateTimeLocal } from "@/lib/zoned-date-time";
import { fixedSessionDraftRows } from "@/lib/live-fixed-sessions";
import {
  hasUsableMessageTemplateContent,
  LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
  REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
} from "@/lib/message-template";
import { parseRegistrationFormFields } from "@/lib/registration-form-fields";
import { getSalesProjectScope } from "@/lib/sales-project-scope";

// The evergreen settings Server Action re-materializes reminders with `after()`
// (reminder reconciliation job + notification rules, bounded batches), so this
// page gets the long limit, like the other batch work.
export const maxDuration = 300;

type LiveEditorFormCandidate ={ id: string; name: string; fields: unknown };
type LiveEditorTemplateCandidate = {
  id: string;
  name: string;
  channel: string;
  trigger: string;
  subject: string | null;
  body: string;
};

type EvergreenLiveCandidate = {
  isEvergreen?: boolean;
  evergreenScheduleMode?: string;
  evergreenIntervalMinutes?: number;
  evergreenDailyTimes?: string[];
  evergreenSessionStartAt?: Date | null;
  evergreenPitchAtSeconds?: number | null;
  evergreenConsultationAtSeconds?: number | null;
  evergreenPreviewEnabled?: boolean;
  evergreenPreviewRate?: number;
};

function selectedProjectResources(projectId: string | null) {
  if (!projectId) return { liveAndForm: {}, products: {} };
  return {
    liveAndForm: { projectId },
    products: { salesProjectLinks: { some: { projectId } } },
  };
}

function prepareEvergreenSettings(
  live: EvergreenLiveCandidate,
  timeZone: string,
): EvergreenWebinarSettingsValue {
  const evergreenScheduleMode = ["just_in_time", "recurring_daily", "on_demand"].includes(live.evergreenScheduleMode ?? "")
    ? live.evergreenScheduleMode as EvergreenWebinarSettingsValue["evergreenScheduleMode"]
    : "just_in_time";
  const evergreenIntervalMinutes = [5, 15, 30].includes(live.evergreenIntervalMinutes ?? 15)
    ? live.evergreenIntervalMinutes as EvergreenWebinarSettingsValue["evergreenIntervalMinutes"]
    : 15;
  const evergreenPreviewRate = [0.5, 1, 1.25, 1.5, 2].includes(live.evergreenPreviewRate ?? 1)
    ? live.evergreenPreviewRate as EvergreenWebinarSettingsValue["evergreenPreviewRate"]
    : 1;
  return {
    isEvergreen: live.isEvergreen ?? false,
    evergreenScheduleMode,
    evergreenIntervalMinutes,
    evergreenDailyTimes: live.evergreenDailyTimes ?? [],
    evergreenSessionStartAt: live.evergreenSessionStartAt
      ? formatZonedDateTimeLocal(live.evergreenSessionStartAt, timeZone)
      : "",
    evergreenPitchAtSeconds: live.evergreenPitchAtSeconds ?? null,
    evergreenConsultationAtSeconds: live.evergreenConsultationAtSeconds ?? null,
    evergreenPreviewEnabled: live.evergreenPreviewEnabled ?? false,
    evergreenPreviewRate,
  };
}

/** 指定場次 draft fields (only for a fixed-session Live) and per-session registration counts. */
function prepareFixedSessionStudio(
  live: {
    sessionMode: string;
    sessionRegistrationCutoffMinutes: number;
    sessionReplayWindowHours: number | null;
    sessions?: Array<{ startAt: Date; capacity: number | null; registeredCount: number; status: string }>;
  },
  timeZone: string,
) {
  const sessions = live.sessions ?? [];
  const payloadFields = live.sessionMode === "fixed_sessions"
    ? {
        sessionMode: "fixed_sessions" as const,
        fixedSessions: fixedSessionDraftRows(sessions, timeZone),
        sessionRegistrationCutoffMinutes: String(live.sessionRegistrationCutoffMinutes),
        sessionReplayWindowHours: live.sessionReplayWindowHours === null ? "" : String(live.sessionReplayWindowHours),
      }
    : {};
  const summaries = sessions.map((session) => ({
    startAt: formatZonedDateTimeLocal(session.startAt, timeZone),
    registeredCount: session.registeredCount,
    status: session.status,
  }));
  return { payloadFields, summaries };
}

function prepareLiveEditorResources(input: {
  live: { videoId: string | null; formId: string | null; products: Array<{ productId: string }> };
  videos: Array<{ id: string; title: string }>;
  products: Array<{ id: string; name: string; inventory: number }>;
  formCandidates: LiveEditorFormCandidate[];
  templateCandidates: LiveEditorTemplateCandidate[];
}) {
  const forms = input.formCandidates
    .filter((form) => parseRegistrationFormFields(form.fields).success)
    .map(({ id, name }) => ({ id, name }));
  const templates = input.templateCandidates
    .filter(hasUsableMessageTemplateContent)
    .map(({ id, name, channel, trigger }) => ({ id, name, channel, trigger }));
  const hasUnavailableVideo = Boolean(
    input.live.videoId && !input.videos.some((video) => video.id === input.live.videoId),
  );
  const availableProductIds = new Set(input.products.map((product) => product.id));
  const hasUnavailableProduct = input.live.products.some((product) => !availableProductIds.has(product.productId));
  const hasUnavailableForm = Boolean(
    input.live.formId && !forms.some((form) => form.id === input.live.formId),
  );
  return {
    forms,
    templates,
    hasUnavailableVideo,
    hasUnavailableProduct,
    hasUnavailableForm,
    productIds: input.live.products.map((product) => product.productId).filter((productId) => availableProductIds.has(productId)),
    videoId: hasUnavailableVideo ? "" : (input.live.videoId ?? ""),
    formId: hasUnavailableForm ? "" : (input.live.formId ?? ""),
  };
}

/**
 * 開播前等候影片: kept only while it is still a ready VOD of this vendor;
 * otherwise saving unbinds it. The draft carries the key only when one is set.
 */
function prepareWaitingVideoForEditor(
  live: { waitingVideoId: string | null; videoId: string | null },
  videos: Array<{ id: string; sourceType: string; durationSec: number; selfReportedUrlRefused: boolean }>,
): { unavailable: boolean; payloadFields: { waitingVideoId?: string } } {
  const waitingVideoId = live.waitingVideoId;
  if (!waitingVideoId) return { unavailable: false, payloadFields: {} };
  const available = waitingVideoId !== live.videoId
    && videos.some((video) => video.id === waitingVideoId && isWaitingVideoOption(video));
  return available
    ? { unavailable: false, payloadFields: { waitingVideoId } }
    : { unavailable: true, payloadFields: {} };
}

function LiveResourceWarnings({
  hasUnavailableScript,
  hasUnavailableVideo,
  hasUnavailableWaitingVideo = false,
  hasUnavailableProduct,
  hasUnavailableForm,
  hasUnavailableTemplate,
  hasUnavailableReminderTemplate,
  hasUnavailableNotificationRuleTemplate,
}: {
  hasUnavailableScript: boolean;
  hasUnavailableVideo: boolean;
  hasUnavailableWaitingVideo?: boolean;
  hasUnavailableProduct: boolean;
  hasUnavailableForm: boolean;
  hasUnavailableTemplate: boolean;
  hasUnavailableReminderTemplate: boolean;
  hasUnavailableNotificationRuleTemplate: boolean;
}) {
  return (
    <>
      {hasUnavailableScript ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前綁定的互動腳本不是已發布版本，公開頁已停止載入；本次儲存會解除綁定，請改選已發布腳本。</p> : null}
      {hasUnavailableVideo ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前綁定的影片或即時直播 已無法播放；本次儲存會解除綁定，公開前請重新選擇可用媒體。</p> : null}
      {hasUnavailableWaitingVideo ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前設定的開播前等候影片已無法播放；本次儲存會移除，開播前只顯示封面。</p> : null}
      {hasUnavailableProduct ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前有商品已停用或尚未確認履約類型；本次儲存會解除這些商品，請確認直播銷售清單。</p> : null}
      {hasUnavailableForm ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前綁定的報名表已停用或缺少必要姓名／Email 欄位；本次儲存會解除綁定。</p> : null}
      {hasUnavailableTemplate ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前綁定的通知模板不是啟用中的「報名成功 Email」，因此不會寄送；本次儲存會解除綁定，請改選可用模板。</p> : null}
      {hasUnavailableReminderTemplate ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前綁定的開播提醒模板已停用或不再有效；本次儲存會解除綁定，請改選啟用中的「開播提醒 Email」。</p> : null}
      {hasUnavailableNotificationRuleTemplate ? <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">目前有通知規則綁定到已停用、已刪除或類型不符的 Email 模板；請刪除該規則或重新選擇模板後再儲存。</p> : null}
    </>
  );
}

/**
 * The saved edit draft in the current flow version. An older (e.g. eight-step)
 * or unreadable row falls back to the Live's values where needed and is
 * flagged so the studio saves it again before a publish claim compares it.
 */
function resumedEditDraft(
  savedDraft: { id: string; revision: number; payload: unknown; updatedAt: Date },
  basePayload: LiveStudioDraftPayload,
) {
  const savedPayload = parseStoredLiveStudioDraft(savedDraft.payload);
  return {
    id: savedDraft.id,
    revision: savedDraft.revision,
    payload: savedPayload ? savedPayload.payload : basePayload,
    updatedAt: savedDraft.updatedAt.toISOString(),
    ...(!savedPayload || savedPayload.outdated ? { storedPayloadOutdated: true } : {}),
  };
}

/** Which saved selections point at a script or template the editor can no longer offer. */
function unavailableEditorSelections(
  live: { interactionScriptId: string | null; messageTemplateId: string | null; liveReminderTemplateId: string | null },
  scripts: ReadonlyArray<{ id: string }>,
  templates: ReadonlyArray<{ id: string; trigger: string }>,
  notificationRules: ReadonlyArray<{ trigger: string; messageTemplateId: string }>,
) {
  const isMissingTemplate = (id: string | null) => Boolean(id && !templates.some((template) => template.id === id));
  return {
    hasUnavailableScript: Boolean(
      live.interactionScriptId && !scripts.some((script) => script.id === live.interactionScriptId),
    ),
    hasUnavailableTemplate: isMissingTemplate(live.messageTemplateId),
    hasUnavailableReminderTemplate: isMissingTemplate(live.liveReminderTemplateId),
    hasUnavailableNotificationRuleTemplate: notificationRules.some((rule) => {
      const template = templates.find((candidate) => candidate.id === rule.messageTemplateId);
      const expectedTrigger = rule.trigger === "post_live_followup" ? "post_live_followup" : "live_reminder";
      return !template || template.trigger !== expectedTrigger;
    }),
  };
}

export default async function EditLivePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; field?: string; notice?: string }>;
}) {
  const { auth, vendor } = await requireVendorManagerContext();
  const scope = await getSalesProjectScope(auth.user.id, vendor.id);
  const resourceScope = selectedProjectResources(scope.projectId);
  const { id } = await params;
  const { error, field: invalidField, notice } = await searchParams;
  const db = getDb();
  const [live, videoRows, products, formCandidates, templateCandidates, scripts, affiliates, streamMemberships, streamQuotaPages, csrfToken, savedDraft] = await Promise.all([
    db.live.findFirst({
      where: { id, vendorId: vendor.id, ...resourceScope.liveAndForm },
      include: {
        // The studio's selection order is the order viewers see (the public live
        // page sorts by sortOrder, then id); saving pins the first one again.
        products: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
        notificationRules: { orderBy: [{ trigger: "asc" }, { sortOrder: "asc" }, { id: "asc" }] },
        sessions: { orderBy: [{ startAt: "asc" }, { id: "asc" }], select: { startAt: true, capacity: true, registeredCount: true, status: true } },
        salesProject: { select: { status: true } },
      },
    }),
    db.video.findMany({
      where: liveReadyVideoWhere(vendor.id),
      select: { id: true, title: true, sourceType: true, durationSec: true, videoUrl: true },
      orderBy: { createdAt: "desc" },
    }),
    db.product.findMany({
      where: {
        vendorId: vendor.id,
        isActive: true,
        fulfillmentTypeConfirmed: true,
        ...resourceScope.products,
      },
      select: { id: true, name: true, inventory: true, checkoutUrl: true },
      orderBy: { createdAt: "desc" },
    }),
    db.registrationForm.findMany({
      where: { vendorId: vendor.id, isActive: true, ...resourceScope.liveAndForm },
      select: { id: true, name: true, fields: true },
      orderBy: { createdAt: "desc" },
    }),
    db.messageTemplate.findMany({
      where: {
        vendorId: vendor.id,
        OR: [
          REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
          LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
          { channel: "email", trigger: "post_live_followup", isActive: true },
        ],
      },
      select: { id: true, name: true, channel: true, trigger: true, subject: true, body: true },
      orderBy: { createdAt: "desc" },
    }),
    db.interactionScript.findMany({
      where: { vendorId: vendor.id, status: "published" },
      select: { id: true, name: true },
      orderBy: { createdAt: "desc" },
    }),
    db.affiliate.findMany({
      where: { vendorId: vendor.id, isActive: true },
      select: { id: true, name: true, code: true },
      orderBy: { createdAt: "desc" },
    }),
    db.teamMembership.findMany({
      where: { vendorId: vendor.id, status: "ACTIVE", leftAt: null },
      select: {
        id: true,
        teamId: true,
        team: { select: { name: true } },
        vendorMember: { select: { user: { select: { name: true } } } },
      },
      orderBy: [{ teamId: "asc" }, { createdAt: "asc" }],
    }),
    db.partnerFunnelPage.findMany({
      where: { vendorId: vendor.id },
      select: { id: true, slug: true, headline: true },
      orderBy: { updatedAt: "desc" },
    }),
    getCsrfToken(),
    db.liveStudioDraft.findFirst({
      where: { vendorId: vendor.id, liveId: id, consumedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, revision: true, payload: true, updatedAt: true },
    }),
  ]);
  if (!live) notFound();
  // The URL stays on the server: the studio only learns whether a self-reported URL is refused (not a direct file, or on Stream).
  const videos = videoRows.map(toLiveVideoOption);

  // Keep the edit surface tolerant while a shared worktree's generated Prisma
  // client catches up with the accompanying schema migration.
  const evergreenSettings = prepareEvergreenSettings(live as typeof live & EvergreenLiveCandidate, vendor.timezone);

  const preparedResources = prepareLiveEditorResources({ live, videos, products, formCandidates, templateCandidates });
  const { forms, templates } = preparedResources;
  const notificationRules = live.notificationRules ?? [];
  const quotaPolicy = parseLiveQuotaPolicy(live.quotaPolicy);
  const {
    hasUnavailableScript,
    hasUnavailableTemplate,
    hasUnavailableReminderTemplate,
    hasUnavailableNotificationRuleTemplate,
  } = unavailableEditorSelections(live, scripts, templates, notificationRules);
  const fixedSessionStudio = prepareFixedSessionStudio(live, vendor.timezone);
  const waitingVideo = prepareWaitingVideoForEditor(live, videos);
  const hasUnavailableWaitingVideo = waitingVideo.unavailable;
  const basePayload = LiveStudioDraftPayloadSchema.parse({
    title: live.title,
    slug: live.slug,
    scheduledAt: formatZonedDateTimeLocal(live.scheduledAt, vendor.timezone),
    description: live.description ?? "",
    productIds: preparedResources.productIds,
    accentCopy: live.accentCopy ?? "",
    formId: preparedResources.formId,
    messageTemplateId: hasUnavailableTemplate ? "" : (live.messageTemplateId ?? ""),
    liveReminderTemplateId: hasUnavailableReminderTemplate ? "" : (live.liveReminderTemplateId ?? ""),
    liveReminderOffsetMinutes: String(live.liveReminderOffsetMinutes),
    notificationRules: notificationRules.map((rule) => ({
      id: rule.id,
      trigger: rule.trigger,
      messageTemplateId: rule.messageTemplateId,
      offsetMinutes: rule.offsetMinutes,
      sortOrder: rule.sortOrder,
      isActive: rule.isActive,
    })),
    streamMode: live.streamMode === "live" ? "live" : "vod",
    videoId: preparedResources.videoId,
    heroImageUrl: live.heroImageUrl ?? "",
    heroImageAssetId: live.heroImageAssetId ?? "",
    ...waitingVideo.payloadFields,
    interactionScriptId: hasUnavailableScript ? "" : (live.interactionScriptId ?? ""),
    affiliateMode: quotaPolicy.affiliateMode,
    defaultAffiliateCode: quotaPolicy.defaultAffiliateCode ?? "",
    maxConcurrentViewers: String(quotaPolicy.maxConcurrentViewers),
    stopWhenCreditsBelow: String(quotaPolicy.stopWhenCreditsBelow),
    usageAttributionMode: quotaPolicy.usageAttributionMode,
    quotaPayerScope: quotaPolicy.quotaPayerScope,
    splitOwnerBps: String(quotaPolicy.splitOwnerBps),
    splitPromoterBps: String(quotaPolicy.splitPromoterBps),
    customAllocations: JSON.stringify(quotaPolicy.customAllocations),
    memberQuotas: JSON.stringify(quotaPolicy.memberQuotas),
    pageQuotas: JSON.stringify(quotaPolicy.pageQuotas),
    replayEnabled: live.replayEnabled,
    replayAvailableUntil: live.replayAvailableUntil
      ? formatZonedDateTimeLocal(live.replayAvailableUntil, vendor.timezone)
      : "",
    ...fixedSessionStudio.payloadFields,
    activeStep: LIVE_STUDIO_FIRST_STEP_INDEX,
  });
  const fixedSessionSummaries = fixedSessionStudio.summaries;
  const initialDraft = savedDraft ? resumedEditDraft(savedDraft, basePayload) : undefined;
  const activeDrawRuns = live.status === "live"
    ? await db.liveInteractionRun.findMany({
        where: { vendorId: vendor.id, liveId: live.id, eventType: "lucky_draw", winnerResponseId: null },
        orderBy: { startsAt: "desc" },
        take: 5,
        select: { id: true, title: true, _count: { select: { responses: true } } },
      })
    : [];
  const activePollRuns = live.status === "live"
    ? await db.liveInteractionRun.findMany({
        where: { vendorId: vendor.id, liveId: live.id, eventType: "poll", status: "active", endsAt: { gt: new Date() } },
        orderBy: { startsAt: "desc" },
        take: 10,
        select: { id: true, title: true, _count: { select: { responses: true } } },
      })
    : [];
  const scheduledInteractionCount = await db.liveInteractionRun.count({
    where: { vendorId: vendor.id, liveId: live.id, status: "active", startsAt: { gt: new Date() } },
  });
  const claimableDrawRuns = live.status === "live"
    ? await db.liveInteractionRun.findMany({
        where: { vendorId: vendor.id, liveId: live.id, eventType: "lucky_draw", winnerResponseId: { not: null } },
        orderBy: { startsAt: "desc" },
        take: 20,
        select: { id: true, title: true, winnerResponseId: true },
      })
    : [];
  const unclaimedWinnerIds = claimableDrawRuns.length === 0
    ? new Set<string>()
    : new Set((await db.liveInteractionResponse.findMany({
        where: {
          vendorId: vendor.id,
          id: { in: claimableDrawRuns.flatMap((run) => run.winnerResponseId ? [run.winnerResponseId] : []) },
          claimTokenHash: { not: null },
          winnerClaimedAt: null,
        },
        select: { id: true },
      })).map((response) => response.id));
  const liveQuestions = live.status === "live" ? await db.liveQuestion.findMany({
    where: { vendorId: vendor.id, liveId: live.id },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { id: true, body: true, displayName: true, status: true, createdAt: true },
  }) : [];
  const chatModeration = await loadLiveChatModeration(db, { vendorId: vendor.id, liveId: live.id });

  return (
    <>
      <PageHeader
        title="編輯直播間"
        description={`用同一套 ${liveStudioStepSummary()}調整內容；草稿與公開狀態分開儲存。`}
        action={isFeatureEnabled(vendor, "email_sequences") ? (
          // F-3: the sequences of this Live (closed beta, only with the grant).
          <ButtonLink href={`/messages/sequences?liveId=${encodeURIComponent(live.id)}`} tone="secondary">報名後追銷序列</ButtonLink>
        ) : undefined}
      />
      {notice === "reminders_reconciling" ? (
        <p role="status" aria-live="polite" className="mb-4 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-950">
          直播設定已儲存。系統正在分批更新已驗證報名者的開播提醒，寄送紀錄會保留最新排程與被取代版本。
        </p>
      ) : null}
      {notice === "reminders_cancelled" ? (
        <p role="status" aria-live="polite" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          直播設定已儲存。既有尚未寄送的開播提醒正在安全取消，不會沿用舊時間或舊模板。
        </p>
      ) : null}
      <LiveResourceWarnings
        hasUnavailableScript={hasUnavailableScript}
        hasUnavailableVideo={preparedResources.hasUnavailableVideo}
        hasUnavailableWaitingVideo={hasUnavailableWaitingVideo}
        hasUnavailableProduct={preparedResources.hasUnavailableProduct}
        hasUnavailableForm={preparedResources.hasUnavailableForm}
        hasUnavailableTemplate={hasUnavailableTemplate}
        hasUnavailableReminderTemplate={hasUnavailableReminderTemplate}
        hasUnavailableNotificationRuleTemplate={hasUnavailableNotificationRuleTemplate}
      />
      <EvergreenWebinarSettings
        liveId={live.id}
        csrfToken={csrfToken}
        error={error}
        notice={notice}
        value={evergreenSettings}
      />
      <LiveProductPushPanel liveId={live.id} mode="settings" />
      {chatModeration && chatModeration.phase !== "draft" ? <LiveChatModeration liveId={live.id} csrfToken={csrfToken} initialPhase={chatModeration.phase} initialMessages={chatModeration.messages} /> : null}
      <LiveInteractionStudio
        liveId={live.id}
        csrfToken={csrfToken}
        products={products}
        initialDrawRuns={activeDrawRuns.map((run) => ({ id: run.id, title: run.title, responseCount: run._count.responses }))}
        initialPollRuns={activePollRuns.map((run) => ({ id: run.id, title: run.title, responseCount: run._count.responses }))}
        initialClaimRuns={claimableDrawRuns
          .filter((run) => run.winnerResponseId && unclaimedWinnerIds.has(run.winnerResponseId))
          .map((run) => ({ id: run.id, title: run.title }))}
        hasScheduledInteractions={scheduledInteractionCount > 0}
        danmakuEnabled={isFeatureEnabled(vendor, "danmaku")}
        initialQuestions={liveQuestions.map((question) => ({ ...question, createdAt: question.createdAt.toISOString() }))}
      />
      <LiveStepperForm
        videos={videos}
        products={products}
        forms={forms}
        templates={templates}
        scripts={scripts}
        affiliates={affiliates}
        streamMembers={streamMemberships.map((membership) => ({
          id: membership.id,
          teamId: membership.teamId,
          label: `${membership.team.name} · ${membership.vendorMember.user.name || "未命名成員"}`,
        }))}
        streamPages={streamQuotaPages.map((page) => ({ id: page.id, label: `${page.headline || "未命名推廣頁"} · /${page.slug}` }))}
        csrfToken={csrfToken}
        error={error}
        invalidField={invalidField}
        initialDraft={initialDraft}
        initialValues={basePayload}
        liveId={live.id}
        // A form created in the studio's drawer joins this live's own project, never the
        // workspace scope (the server reads the live's project again). A legacy live
        // without a project keeps creating unbound forms, with a notice in the drawer.
        projectId={live.projectId}
        projectArchived={live.salesProject?.status === "archived"}
        currentStatus={live.status}
        timeZone={vendor.timezone}
        followupTrio={await loadFollowupTrioState(db, vendor)}
        fixedSessionSummaries={fixedSessionSummaries}
      />
    </>
  );
}

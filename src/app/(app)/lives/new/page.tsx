import Link from "next/link";
import { notFound } from "next/navigation";
import { resolveSalesProjectBinding, SalesProjectBindingError } from "@/lib/sales-project-binding";
import { LiveStepperForm } from "@/components/live-stepper-form";
import { PageHeader } from "@/components/ui";
import { requireVendorManagerContext } from "@/lib/auth";
import { ProjectBoundNotice, ProjectUnboundNotice } from "@/components/project-unbound-notice";
import { listSelectableSalesProjects, resolveBoundProjectName, resolveDefaultProjectCandidate } from "@/lib/sales-project-scope";
import { getCsrfToken } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { loadFollowupTrioState } from "@/lib/automation-followup-trio";
import { LiveStudioDraftPayloadSchema, parseStoredLiveStudioDraft } from "@/lib/live-studio-draft";
import { liveStudioStepAt, liveStudioStepSummary } from "@/lib/live-studio-steps";
import { liveReadyVideoWhere } from "@/lib/live-video-readiness";
import { toLiveVideoOption } from "@/lib/live-waiting-video";
import {
  hasUsableMessageTemplateContent,
  LIVE_REMINDER_EMAIL_TEMPLATE_WHERE,
  REGISTRATION_CONFIRMATION_EMAIL_TEMPLATE_WHERE,
} from "@/lib/message-template";
import { parseRegistrationFormFields } from "@/lib/registration-form-fields";

type ResumableLiveDraft = {
  id: string;
  title: string;
  activeStep: number;
  updatedAt: Date;
};

function LiveDraftResumeNotice({ drafts, timeZone }: { drafts: ResumableLiveDraft[]; timeZone: string }) {
  if (drafts.length === 0) return null;

  return (
    <section aria-labelledby="live-draft-resume-title" className="mb-5 rounded-xl border border-blue-200 bg-blue-50 p-4">
      <h2 id="live-draft-resume-title" className="font-semibold text-slate-950">找到未完成的直播草稿</h2>
      <p className="mt-1 text-sm text-slate-700">可從上次儲存的位置繼續，或直接使用下方表單建立新的空白直播。</p>
      <ul className="mt-3 grid gap-2">
        {drafts.map((draft) => (
          <li key={draft.id} className="flex flex-col gap-3 rounded-lg border border-blue-100 bg-white p-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-semibold text-slate-950">{draft.title || "未命名直播"}</p>
              <p className="mt-1 text-xs text-slate-600">
                第 {draft.activeStep + 1} 步：{liveStudioStepAt(draft.activeStep).label} · 上次儲存於{" "}
                <time dateTime={draft.updatedAt.toISOString()}>
                  {draft.updatedAt.toLocaleString("zh-TW", { timeZone, hour12: false })}
                </time>
              </p>
            </div>
            <Link
              href={`/lives/new?draft=${encodeURIComponent(draft.id)}`}
              className="inline-flex min-h-10 shrink-0 items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark"
            >
              繼續這份草稿
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function NewLivePage({ searchParams }: { searchParams: Promise<{ error?: string; field?: string; draft?: string; projectId?: string }> }) {
  const { auth, vendor } = await requireVendorManagerContext();
  const { error, field: invalidField, draft, projectId: requestedProjectId } = await searchParams;
  const requestedDraftId = typeof draft === "string" && /^[a-z0-9_-]{1,128}$/iu.test(draft) ? draft : "";
  const db = getDb();
  const draftLookupAt = new Date();
  // The URL stays on the server: the studio only learns whether a self-reported URL is refused (not a direct file, or on Stream).
  const videos = (await db.video.findMany({
    where: liveReadyVideoWhere(vendor.id),
    select: { id: true, title: true, sourceType: true, durationSec: true, videoUrl: true },
    orderBy: { createdAt: "desc" },
  })).map(toLiveVideoOption);
  const products = await db.product.findMany({
    where: { vendorId: vendor.id, isActive: true, fulfillmentTypeConfirmed: true },
    select: { id: true, name: true, inventory: true },
    orderBy: { createdAt: "desc" },
  });
  const formCandidates = await db.registrationForm.findMany({
    where: { vendorId: vendor.id, isActive: true },
    select: { id: true, name: true, fields: true },
    orderBy: { createdAt: "desc" },
  });
  const templateCandidates = await db.messageTemplate.findMany({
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
  });
  const scripts = await db.interactionScript.findMany({
    where: { vendorId: vendor.id, status: "published" },
    select: { id: true, name: true },
    orderBy: { createdAt: "desc" },
  });
  const affiliates = await db.affiliate.findMany({
    where: { vendorId: vendor.id, isActive: true },
    select: { id: true, name: true, code: true },
    orderBy: { createdAt: "desc" },
  });
  const streamMemberships = await db.teamMembership.findMany({
    where: { vendorId: vendor.id, status: "ACTIVE", leftAt: null },
    select: {
      id: true,
      teamId: true,
      team: { select: { name: true } },
      vendorMember: { select: { user: { select: { name: true } } } },
    },
    orderBy: [{ teamId: "asc" }, { createdAt: "asc" }],
  });
  const streamQuotaPages = await db.partnerFunnelPage.findMany({
    where: { vendorId: vendor.id },
    select: { id: true, slug: true, headline: true },
    orderBy: { updatedAt: "desc" },
  });
  const csrfToken = await getCsrfToken();
  const savedDraft = requestedDraftId
    ? await db.liveStudioDraft.findFirst({
        where: {
          id: requestedDraftId,
          vendorId: vendor.id,
          liveId: null,
          consumedAt: null,
          expiresAt: { gt: draftLookupAt },
        },
        select: { id: true, revision: true, payload: true, updatedAt: true },
      })
    : null;
  const resumableDraftRecords = await db.liveStudioDraft.findMany({
    where: {
      vendorId: vendor.id,
      liveId: null,
      consumedAt: null,
      expiresAt: { gt: draftLookupAt },
    },
    select: { id: true, payload: true, updatedAt: true },
    orderBy: { updatedAt: "desc" },
    take: 3,
  });
  const forms = formCandidates
    .filter((form) => parseRegistrationFormFields(form.fields).success)
    .map(({ id, name }) => ({ id, name }));
  const templates = templateCandidates
    .filter(hasUsableMessageTemplateContent)
    .map(({ id, name, channel, trigger }) => ({ id, name, channel, trigger }));
  const parsedDraft = savedDraft ? parseStoredLiveStudioDraft(savedDraft.payload) : null;
  const initialDraft = savedDraft && parsedDraft
    ? {
        id: savedDraft.id,
        revision: savedDraft.revision,
        payload: parsedDraft.payload,
        updatedAt: savedDraft.updatedAt.toISOString(),
        ...(parsedDraft.outdated ? { storedPayloadOutdated: true } : {}),
      }
    : undefined;
  // A resumed draft keeps its original scope: a projectId param must equal the draft's
  // (a draft without a project counts as a mismatch), otherwise the URL is rejected.
  const draftProjectId = initialDraft?.payload.projectId ?? null;
  if (initialDraft && requestedProjectId && draftProjectId !== requestedProjectId) notFound();
  // A resumed draft keeps its own scope; a fresh one defaults to the current workspace project.
  const defaultProject = initialDraft
    ? { candidate: draftProjectId, scopeProjectName: null, isAggregate: false }
    : await resolveDefaultProjectCandidate(auth.user.id, vendor.id, requestedProjectId);
  let projectId: string | null;
  try {
    projectId = await resolveSalesProjectBinding(db, vendor.id, defaultProject.candidate);
  } catch (bindingError) {
    if (bindingError instanceof SalesProjectBindingError) notFound();
    throw bindingError;
  }
  const projectName = await resolveBoundProjectName(vendor.id, projectId, defaultProject.scopeProjectName);
  const resumableDrafts = resumableDraftRecords.flatMap((record): ResumableLiveDraft[] => {
    const parsed = LiveStudioDraftPayloadSchema.safeParse(record.payload);
    return parsed.success
      ? [{ id: record.id, title: parsed.data.title, activeStep: parsed.data.activeStep, updatedAt: record.updatedAt }]
      : [];
  });

  return (
    <>
      <PageHeader title="建立直播間" description={`用 ${liveStudioStepSummary()}完成設定；每次變更都會建立可復原、具版本保護的伺服器草稿。`} />
      <ProjectBoundNotice name={projectName} />
      {!projectId && defaultProject.isAggregate ? <ProjectUnboundNotice resource="直播" /> : null}
      {draft && !initialDraft ? (
        <p role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
          指定的直播草稿已失效、已完成或不屬於目前商店。系統沒有載入任何內容，你可以改選下方仍有效的草稿。
        </p>
      ) : null}
      {!initialDraft ? <LiveDraftResumeNotice drafts={resumableDrafts} timeZone={vendor.timezone} /> : null}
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
        projectId={projectId}
        projectChoices={projectId ? undefined : await listSelectableSalesProjects(vendor.id)}
        csrfToken={csrfToken}
        error={error}
        invalidField={invalidField}
        initialDraft={initialDraft}
        timeZone={vendor.timezone}
        followupTrio={await loadFollowupTrioState(db, vendor)}
      />
    </>
  );
}

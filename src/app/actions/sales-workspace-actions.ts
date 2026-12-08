"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireVendorManagerContext } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { isCardBindingRequired } from "@/lib/feature-gates";
import { loadProjectPublishReadiness } from "@/lib/project-publish-readiness";
import { parseSalesWorkspaceQuestionnaire, projectOnboardingTasks, recommendSalesWorkspaceMode, SalesProjectCreateSchema, WORKSPACE_ONBOARDING_TASKS, type SalesWorkspaceMode, type SalesWorkspaceQuestionnaire } from "@/lib/sales-workspace";
import { assertServerActionOrigin, assertServerActionSecurity } from "@/lib/csrf";
import { ONBOARDING_HOME_PATH } from "@/lib/onboarding-entry";
import { recordVendorFirstPublishedSafely } from "@/lib/vendor-activation-milestones";

function nextQuestionnaireStep(answers: SalesWorkspaceQuestionnaire) {
  if (!answers.sellingApproach) return 0;
  if (!answers.productType) return 1;
  if (!answers.requiredFeatures?.length) return 2;
  if (!answers.progressStage) return 3;
  return 4;
}

export async function saveOnboardingAnswerAction(answers: SalesWorkspaceQuestionnaire) {
  await assertServerActionOrigin();
  const { auth, vendor } = await requireVendorManagerContext();
  const parsed = parseSalesWorkspaceQuestionnaire(answers);
  await getDb().userOnboardingPreference.upsert({
    where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } },
    create: { userId: auth.user.id, vendorId: vendor.id, taskPanelCollapsed: false, questionnaireAnswers: parsed, questionnaireStep: nextQuestionnaireStep(parsed) },
    update: { questionnaireAnswers: parsed, questionnaireStep: nextQuestionnaireStep(parsed) },
  });
}

type WorkspaceTx = Parameters<Parameters<ReturnType<typeof getDb>["$transaction"]>[0]>[0];

/**
 * Makes sure the vendor has the workspace task rows and at least one sales
 * project. Shared by finishing and skipping the questionnaire. The vendor row
 * is locked (FOR NO KEY UPDATE, so foreign-key inserts elsewhere are not blocked) first so two concurrent calls (a double click) cannot
 * both see an empty project list and create two projects; the count and the
 * insert then run inside the same transaction and every write carries vendorId.
 */
async function ensureDefaultSalesProject(tx: WorkspaceTx, input: { userId: string; vendorId: string; mode: SalesWorkspaceMode }) {
  const { userId, vendorId, mode } = input;
  await tx.$queryRaw`SELECT "id" FROM "Vendor" WHERE "id" = ${vendorId} FOR NO KEY UPDATE`;
  // Inside the lock, so two first-time calls cannot both try to insert the preference row.
  await tx.userOnboardingPreference.upsert({
    where: { userId_vendorId: { userId, vendorId } },
    create: { userId, vendorId, taskPanelCollapsed: false },
    update: {},
  });
  await tx.onboardingTaskState.createMany({ data: WORKSPACE_ONBOARDING_TASKS.map((task) => ({ vendorId, scopeKey: "workspace", taskKey: task.key, status: "not_started" })), skipDuplicates: true });
  const projectCount = await tx.salesProject.count({ where: { vendorId } });
  if (projectCount !== 0) return null;
  const flow = mode === "consulting" ? "consultation" : "live";
  const project = await tx.salesProject.create({ data: { vendorId, name: mode === "consulting" ? "我的諮詢專案" : "我的第一個銷售專案", slug: "first-sales-project", mode, primaryFlow: flow, onboardingEnabled: true } });
  await tx.userOnboardingPreference.upsert({
    where: { userId_vendorId: { userId, vendorId } },
    create: { userId, vendorId, taskPanelCollapsed: false, selectedProjectId: project.id },
    update: { selectedProjectId: project.id },
  });
  await tx.onboardingTaskState.createMany({ data: projectOnboardingTasks(flow).map((task) => ({ vendorId, projectId: project.id, scopeKey: project.id, taskKey: task.key, status: "not_started" })), skipDuplicates: true });
  return project;
}

/**
 * 「稍後再填」: the questionnaire stays unfinished (questionnaireDoneAt and
 * guideDismissedAt are left alone, so /welcome still opens and the guide stays
 * visible), but the vendor still gets a default live project.
 */
export async function skipPersonalizedOnboardingAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  await getDb().$transaction(async (tx) => {
    await ensureDefaultSalesProject(tx, { userId: auth.user.id, vendorId: vendor.id, mode: "live_course" });
  });
  revalidatePath("/", "layout");
  redirect(ONBOARDING_HOME_PATH);
}

export async function completePersonalizedOnboardingAction() {
  await assertServerActionOrigin();
  const { auth, vendor } = await requireVendorManagerContext();
  const preference = await getDb().userOnboardingPreference.findUnique({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } } });
  const answers = parseSalesWorkspaceQuestionnaire(preference?.questionnaireAnswers ?? {});
  if (nextQuestionnaireStep(answers) !== 4) redirect("/welcome?error=incomplete");
  const mode = recommendSalesWorkspaceMode(answers);
  await getDb().$transaction(async (tx) => {
    await tx.userOnboardingPreference.update({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } }, data: { questionnaireStep: 4, questionnaireDoneAt: new Date(), recommendedMode: mode, selectedMode: mode, guideDismissedAt: null } });
    await ensureDefaultSalesProject(tx, { userId: auth.user.id, vendorId: vendor.id, mode });
  });
  // The questionnaire's next step is the unified 上線任務 list (no separate interstitial).
  redirect(ONBOARDING_HOME_PATH);
}

export async function selectSalesProjectAction(projectId: string | null) {
  await assertServerActionOrigin();
  const { auth, vendor } = await requireVendorManagerContext();
  if (projectId) {
    const exists = await getDb().salesProject.count({ where: { id: projectId, vendorId: vendor.id, status: { not: "archived" } } });
    if (exists !== 1) throw new Error("project_not_found");
  }
  await getDb().userOnboardingPreference.upsert({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } }, create: { userId: auth.user.id, vendorId: vendor.id, taskPanelCollapsed: false, selectedProjectId: projectId }, update: { selectedProjectId: projectId } });
  revalidatePath("/", "layout");
}

export async function persistTaskPanelCollapsedAction(collapsed: boolean) {
  await assertServerActionOrigin();
  const { auth, vendor } = await requireVendorManagerContext();
  await getDb().userOnboardingPreference.upsert({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } }, create: { userId: auth.user.id, vendorId: vendor.id, taskPanelCollapsed: collapsed }, update: { taskPanelCollapsed: collapsed } });
}

export async function createSalesProjectAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  const existingPublished = await getDb().salesProject.count({ where: { vendorId: vendor.id, status: "published" } });
  const parsed = SalesProjectCreateSchema.parse({
    name: formData.get("name"), slug: formData.get("slug"), mode: formData.get("mode"), primaryFlow: formData.get("primaryFlow"),
    onboardingEnabled: formData.get("creationPath") === "guided" || existingPublished === 0,
  });
  const project = await getDb().$transaction(async (tx) => {
    const created = await tx.salesProject.create({ data: { ...parsed, vendorId: vendor.id } });
    await tx.userOnboardingPreference.upsert({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } }, create: { userId: auth.user.id, vendorId: vendor.id, taskPanelCollapsed: false, selectedProjectId: created.id }, update: { selectedProjectId: created.id } });
    if (parsed.onboardingEnabled) await tx.onboardingTaskState.createMany({ data: projectOnboardingTasks(parsed.primaryFlow).map((task) => ({ vendorId: vendor.id, projectId: created.id, scopeKey: created.id, taskKey: task.key, status: "not_started" })) });
    return created;
  });
  // The current App Router layout may survive the redirect; invalidate it so
  // the Sidebar immediately reflects the newly selected project.
  revalidatePath("/", "layout");
  redirect(parsed.onboardingEnabled ? ONBOARDING_HOME_PATH : `/projects/${project.id}`);
}

/**
 * Publishes only when the selected project has a real sellable flow.
 *
 * Independent audience publication (src/lib/independent-publish-limit.ts):
 * pages of a published project do not count toward the vendor's free
 * independent-publish limit. Today this action is the only writer of
 * `SalesProject.status`, so no path moves a project back out of "published"
 * (or out of "archived"). Any future "unpublish project" or "unarchive
 * project" feature must apply that limit (and the kill switch) to the
 * project's published audience pages, or move the excess pages back to draft,
 * because they would otherwise become independently public without passing
 * the publish-time check.
 */
export async function publishSalesProjectAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { vendor } = await requireVendorManagerContext();
  const projectId = String(formData.get("projectId") ?? "").trim();
  if (!projectId || projectId.length > 191) throw new Error("project_not_found");
  const db = getDb();
  const project = await db.salesProject.findFirst({
    where: { id: projectId, vendorId: vendor.id, status: { not: "archived" } },
    select: { id: true, primaryFlow: true },
  });
  if (!project) throw new Error("project_not_found");
  const now = new Date();
  // Same source as the onboarding guide and the landing page status.
  const readiness = await loadProjectPublishReadiness(db, { vendorId: vendor.id, project, cardBindingRequired: isCardBindingRequired(vendor), now });
  if (!readiness.ready) {
    // Only whitelisted item codes go into the URL; the page maps them back to text.
    const missing = readiness.missing.map((item) => item.code).join(",");
    redirect(`/projects/${encodeURIComponent(projectId)}?error=not_ready${missing ? `&missing=${missing}` : ""}`);
  }
  const published = await db.salesProject.updateMany({ where: { id: projectId, vendorId: vendor.id, status: { not: "archived" } }, data: { status: "published", publishedAt: now } });
  // Activation milestone, after the publish is written; it never fails the publish.
  if (published.count === 1) await recordVendorFirstPublishedSafely(db, vendor.id, now);
  revalidatePath("/", "layout");
  revalidatePath(`/projects/${projectId}`);
  redirect(`/projects/${encodeURIComponent(projectId)}?published=1`);
}

export async function controlOnboardingGuideAction(control: "hide" | "remind" | "stop" | "restart") {
  await assertServerActionOrigin();
  const { auth, vendor } = await requireVendorManagerContext();
  const now = new Date();
  const data = control === "hide" ? { taskPanelHiddenUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000) }
    : control === "remind" ? { taskPanelHiddenUntil: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) }
      : control === "stop" ? { guideDismissedAt: now, taskPanelCollapsed: true }
        : { guideDismissedAt: null, taskPanelHiddenUntil: null, taskPanelCollapsed: false };
  await getDb().userOnboardingPreference.upsert({ where: { userId_vendorId: { userId: auth.user.id, vendorId: vendor.id } }, create: { userId: auth.user.id, vendorId: vendor.id, taskPanelCollapsed: false, ...data }, update: data });
  revalidatePath("/", "layout");
}

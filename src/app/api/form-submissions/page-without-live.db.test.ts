import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";

/**
 * A21-08: a one-page site published without a live only collects leads, even
 * when the same registration form is also used by a public live. The server
 * re-reads the published page; nothing in the request is trusted. All data is
 * synthetic.
 */
const mocks = vi.hoisted(() => ({ manager: vi.fn(), scope: vi.fn() }));

vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.manager }));
vi.mock("@/lib/sales-project-scope", () => ({
  requireEditableSalesProjectScope: mocks.scope,
  getSalesProjectScope: mocks.scope,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));

import { createFunnelFlow } from "@/lib/funnel-flow";
import { createFunnelStepPages } from "@/lib/funnel-step-pages";
import { applyFunnelTemplateChange } from "@/lib/funnel-template-transaction";
import type { PageDocument } from "@/lib/funnel-page-document";
import { checkLandingPagePublishable, publishLandingPage } from "@/lib/landing-page-service";
import { readRegistrationRetryDraft } from "@/lib/registration-form-retry";
import { recordPublicFunnelVisit, resolvePublicFunnelRuntime } from "@/lib/funnel-runtime";
import { POST } from "@/app/api/form-submissions/route";

const ORIGIN = "https://app.example.test";
const vendorIds: string[] = [];
const userIds: string[] = [];

async function seedTenant(label: string) {
  const db = getDb();
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `Synthetic ${label}`, slug: `a2108-${label}-${suffix}`, email: `a2108-${suffix}@example.test` } });
  vendorIds.push(vendor.id);
  const user = await db.user.create({ data: {
    name: "Synthetic manager", email: `a2108-${suffix}@example.test`, passwordHash: "synthetic-only", emailVerifiedAt: new Date(),
    memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } },
  } });
  userIds.push(user.id);
  const project = await db.salesProject.create({ data: { vendorId: vendor.id, name: "Synthetic", slug: `a2108-p-${suffix}`, mode: "live_course", primaryFlow: "live", status: "published", publishedAt: new Date() } });
  const tenant = { vendorId: vendor.id, userId: user.id, projectId: project.id };
  const form = await seedForm(tenant);
  return { ...tenant, form };
}

type Tenant = Awaited<ReturnType<typeof seedTenant>>;

function seedForm(tenant: { vendorId: string; projectId: string }) {
  const id = randomUUID();
  return getDb().registrationForm.create({ data: {
    vendorId: tenant.vendorId, projectId: tenant.projectId, name: "Synthetic form", slug: `a2108-f-${id}`, headline: "Synthetic",
    fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }],
  } });
}

function seedLive(tenant: Tenant, formId = tenant.form.id) {
  return getDb().live.create({ data: { vendorId: tenant.vendorId, projectId: tenant.projectId, formId, title: "Synthetic live", slug: `a2108-l-${randomUUID()}`, scheduledAt: new Date(Date.now() + 86_400_000), status: "scheduled" } });
}

function multiPageContent() {
  const state = createFunnelStepPages(createFunnelFlow({ id: "flow_a2108", name: "合成名單網站", goal: "audience", domain: "synthetic" })!)!;
  const first = state.flow.steps.find((step) => !step.isSystem)!;
  const applied = applyFunnelTemplateChange(state.pages[first.id] as PageDocument, { templateId: "audience" });
  return { content: { ...state, pages: { ...state.pages, [first.id]: applied.document } }, firstStepId: first.id };
}

const singlePageContent = () => {
  const { content, firstStepId } = multiPageContent();
  return content.pages[firstStepId] as PageDocument;
};

function createDraft(tenant: Tenant, content: unknown, input: { formId?: string; liveId?: string } = {}) {
  return getDb().landingPage.create({ data: {
    vendorId: tenant.vendorId, projectId: tenant.projectId, name: "合成名單網站", slug: `a2108-${randomUUID()}`,
    draftContent: content as Prisma.InputJsonValue, draftFormId: input.formId ?? tenant.form.id, draftLiveId: input.liveId ?? null,
  } });
}

async function publish(tenant: Tenant, content: unknown = singlePageContent(), input: { formId?: string; liveId?: string } = {}) {
  mocks.manager.mockResolvedValue({ auth: { user: { id: tenant.userId } }, vendor: { id: tenant.vendorId } });
  mocks.scope.mockResolvedValue({ projectId: tenant.projectId, projectName: "Synthetic", isAggregate: false, isLegacyWorkspace: false });
  const page = await createDraft(tenant, content, input);
  await publishLandingPage(page.id, page.revision);
  return page.id;
}

type Submit = { formId: string; landingPageId?: string; funnelStepId?: string; visitorId?: string; email?: string };

function submit(input: Submit) {
  return POST(new Request(`${ORIGIN}/api/form-submissions`, {
    method: "POST",
    headers: {
      "content-type": "application/json", origin: ORIGIN, "x-celebratedeal-client": "web",
      ...(input.visitorId ? { cookie: `celebratedeal_funnel_visitor=${input.visitorId}` } : {}),
    },
    body: JSON.stringify({
      formId: input.formId,
      ...(input.landingPageId ? { landingPageId: input.landingPageId } : {}),
      ...(input.funnelStepId ? { funnelStepId: input.funnelStepId } : {}),
      liveId: null,
      payload: { name: "合成訪客", email: input.email ?? `lead-${randomUUID()}@example.test` },
    }),
  }));
}

async function visit(pageId: string, stepId: string) {
  const visitorId = `synthetic-visitor-${randomUUID()}`;
  const runtime = await resolvePublicFunnelRuntime({ pageId, requestedStepId: stepId, visitorId });
  if (runtime?.decision.status === "render") {
    await recordPublicFunnelVisit({ pageId, vendorId: runtime.page.vendorId, stepId: runtime.decision.renderedStepId, logicalStepId: runtime.decision.requestedStepId, visitorId, experiment: null });
  }
  return visitorId;
}

async function expectSessionRequired(response: Response) {
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error: "Live session selection required" });
}

const stored = (formId: string) => getDb().formSubmission.findMany({ where: { formId }, select: { id: true, liveId: true, source: true } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CSRF_SECRET", "a2108-db-test-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
});

afterEach(async () => {
  const db = getDb();
  const ids = vendorIds.splice(0);
  await db.funnelSubmission.deleteMany({ where: { vendorId: { in: ids } } });
  await db.funnelVisit.deleteMany({ where: { vendorId: { in: ids } } });
  await db.landingPage.updateMany({ where: { vendorId: { in: ids } }, data: { status: "draft", publishedVersionId: null } });
  await db.landingPage.deleteMany({ where: { vendorId: { in: ids } } });
  await db.live.deleteMany({ where: { vendorId: { in: ids } } });
  await db.vendor.deleteMany({ where: { id: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: userIds.splice(0) } } });
  vi.unstubAllEnvs();
});

describe("a page published without a live, whose form is also used by a live (PostgreSQL)", () => {
  it.each([["before", true], ["after", false]])("stores a form lead when the live was bound %s the page was published", async (_label, liveFirst) => {
    const tenant = await seedTenant("single");
    if (liveFirst) await seedLive(tenant);
    const pageId = await publish(tenant);
    if (!liveFirst) await seedLive(tenant);

    const response = await submit({ formId: tenant.form.id, landingPageId: pageId });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, verificationRequired: true });
    expect(await stored(tenant.form.id)).toEqual([expect.objectContaining({ liveId: null, source: "form" })]);
    expect(await getDb().emailDelivery.count({ where: { vendorId: tenant.vendorId, trigger: "form_submission_verification" } })).toBe(1);
  });

  it("converges a repeated registration and dispatches form_registered once", async () => {
    const tenant = await seedTenant("repeat");
    const pageId = await publish(tenant);
    await seedLive(tenant);
    const rule = await getDb().automationRule.create({ data: { vendorId: tenant.vendorId, name: "Synthetic", trigger: "form_registered", condition: { type: "always" }, actions: [{ type: "add_customer_tag", tag: "a2108" }] } });
    const email = `repeat-${randomUUID()}@example.test`;

    expect((await submit({ formId: tenant.form.id, landingPageId: pageId, email })).status).toBe(200);
    expect((await submit({ formId: tenant.form.id, landingPageId: pageId, email })).status).toBe(200);
    expect(await stored(tenant.form.id)).toHaveLength(1);
    expect(await getDb().automationExecutionLog.count({ where: { ruleId: rule.id } })).toBe(1);
  });

  it("accepts a native form post and redirects back to the page", async () => {
    const tenant = await seedTenant("native");
    const pageId = await publish(tenant);
    await seedLive(tenant);
    const page = await getDb().landingPage.findUniqueOrThrow({ where: { id: pageId }, select: { slug: true } });
    const response = await POST(new Request(`${ORIGIN}/api/form-submissions`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ formId: tenant.form.id, landingPageId: pageId, funnelStepId: "", liveId: "", name: "合成訪客", email: `native-${randomUUID()}@example.test`, __registrationReturnPath: `/lp/${page.slug}`, redirectTo: `/lp/${page.slug}` }),
    }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/lp/${page.slug}?submitted=verification_required`);
    expect(await stored(tenant.form.id)).toEqual([expect.objectContaining({ liveId: null, source: "form" })]);
  });

  it("accepts the multi-page site's step and keeps funnel provenance", async () => {
    const tenant = await seedTenant("multi");
    const { content, firstStepId } = multiPageContent();
    const pageId = await publish(tenant, content);
    await seedLive(tenant);
    const visitorId = await visit(pageId, firstStepId);

    const response = await submit({ formId: tenant.form.id, landingPageId: pageId, funnelStepId: firstStepId, visitorId });
    expect(response.status).toBe(200);
    const [row] = await stored(tenant.form.id);
    expect(row).toMatchObject({ liveId: null, source: "form" });
    expect(await getDb().funnelSubmission.count({ where: { submissionId: row.id, pageId } })).toBe(1);
  });

  it("still requires a session without a confirmable page", async () => {
    const tenant = await seedTenant("refuse");
    const other = await seedTenant("other");
    const otherPageId = await publish(other);
    const live = await seedLive(tenant);
    const otherForm = await seedForm(tenant);
    const draft = await createDraft(tenant, singlePageContent());
    const unpublished = await publish(tenant);
    await getDb().landingPage.update({ where: { id: unpublished }, data: { status: "draft" } });
    const archived = await publish(tenant);
    await getDb().landingPage.update({ where: { id: archived }, data: { status: "draft", publishedVersionId: null, archivedAt: new Date() } });
    const withLive = await publish(tenant, singlePageContent(), { liveId: live.id });
    const withOtherForm = await publish(tenant, singlePageContent(), { formId: otherForm.id });
    const { content, firstStepId } = multiPageContent();
    const multi = await publish(tenant, content);
    const formId = tenant.form.id;

    // The `/form/[slug]` post names no page.
    await expectSessionRequired(await submit({ formId }));
    for (const landingPageId of ["does-not-exist", otherPageId, draft.id, unpublished, archived, withLive, withOtherForm, multi]) {
      await expectSessionRequired(await submit({ formId, landingPageId }));
    }
    // A step the server cannot verify (no visit), and a step of a page that has a live.
    await expectSessionRequired(await submit({ formId, landingPageId: multi, funnelStepId: firstStepId }));
    await expectSessionRequired(await submit({ formId, landingPageId: withLive, funnelStepId: firstStepId, visitorId: await visit(withLive, firstStepId) }));
    expect(await stored(formId)).toEqual([]);
  });

  it("tells a native retry to choose a live, and keeps that reason for the form", async () => {
    const tenant = await seedTenant("retry");
    await seedLive(tenant);
    const sourcePath = `/form/${tenant.form.slug}`;
    const response = await POST(new Request(`${ORIGIN}/api/form-submissions`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ formId: tenant.form.id, name: "合成訪客", email: `retry-${randomUUID()}@example.test`, __registrationReturnPath: sourcePath }),
    }));
    expect(response.headers.get("location")).toBe(`${ORIGIN}${sourcePath}?registrationRetry=400`);
    const capability = response.cookies.get("__Host-celebratedeal_registration_retry")!.value;
    await expect(readRegistrationRetryDraft(getDb(), { capability, formId: tenant.form.id, sourcePath })).resolves.toMatchObject({ status: 400, reason: "session_required" });
  });

  it("warns in the publish check, without refusing, only when the form is used by a public live", async () => {
    const tenant = await seedTenant("notice");
    const other = await seedTenant("notice-other");
    await seedLive(other);
    mocks.manager.mockResolvedValue({ auth: { user: { id: tenant.userId } }, vendor: { id: tenant.vendorId } });
    mocks.scope.mockResolvedValue({ projectId: tenant.projectId, projectName: "Synthetic", isAggregate: false, isLegacyWorkspace: false });
    const page = await createDraft(tenant, singlePageContent());
    await expect(checkLandingPagePublishable(page.id, page.revision)).resolves.toEqual({ id: page.id, revision: page.revision });

    const live = await seedLive(tenant);
    const checked = await checkLandingPagePublishable(page.id, page.revision);
    expect(checked.liveFormNotice).toBe("這張報名表也用在直播「Synthetic live」。這個頁面沒有選擇直播，報名的人不會收到那場直播的觀看連結。");
    const { content } = multiPageContent();
    const multi = await createDraft(tenant, content);
    await seedLive(tenant);
    expect((await checkLandingPagePublishable(multi.id, multi.revision)).liveFormNotice).toContain("「Synthetic live」等 2 場直播");

    const bound = await createDraft(tenant, singlePageContent(), { liveId: live.id });
    expect((await checkLandingPagePublishable(bound.id, bound.revision)).liveFormNotice).toBeUndefined();
    const withoutForm = await createDraft(tenant, { ...singlePageContent(), root: [], popups: [] });
    expect((await checkLandingPagePublishable(withoutForm.id, withoutForm.revision)).liveFormNotice).toBeUndefined();
  });

  it("keeps asking the hosted form for a live even when it names such a page", async () => {
    const tenant = await seedTenant("hosted");
    const pageId = await publish(tenant);
    await seedLive(tenant);
    const email = `hosted-${randomUUID()}@example.test`;
    const entry = { __registrationEntry: "hosted_form" };
    await expectSessionRequired(await POST(new Request(`${ORIGIN}/api/form-submissions`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "x-celebratedeal-client": "web" },
      body: JSON.stringify({ formId: tenant.form.id, landingPageId: pageId, liveId: null, payload: { name: "合成訪客", email }, ...entry }),
    })));
    const native = await POST(new Request(`${ORIGIN}/api/form-submissions`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ formId: tenant.form.id, landingPageId: pageId, name: "合成訪客", email, __registrationReturnPath: `/form/${tenant.form.slug}`, ...entry }),
    }));
    expect(native.headers.get("location")).toContain("registrationRetry=400");
    expect(await stored(tenant.form.id)).toEqual([]);
    // A page opened before this change posts no mark and is unaffected.
    expect((await submit({ formId: tenant.form.id, landingPageId: pageId, email })).status).toBe(200);
  });

  it("does not label another native refusal as a missing live", async () => {
    const tenant = await seedTenant("answers");
    await seedLive(tenant);
    const sourcePath = `/form/${tenant.form.slug}`;
    const response = await POST(new Request(`${ORIGIN}/api/form-submissions`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ formId: tenant.form.id, name: "合成訪客", email: "not-an-email", __registrationReturnPath: sourcePath }),
    }));
    const capability = response.cookies.get("__Host-celebratedeal_registration_retry")!.value;
    const draft = await readRegistrationRetryDraft(getDb(), { capability, formId: tenant.form.id, sourcePath });
    expect(draft).toMatchObject({ status: 400 });
    expect(draft).not.toHaveProperty("reason");
  });

  it("does not warn about an expired live that the form hides", async () => {
    const tenant = await seedTenant("expired");
    mocks.manager.mockResolvedValue({ auth: { user: { id: tenant.userId } }, vendor: { id: tenant.vendorId } });
    mocks.scope.mockResolvedValue({ projectId: tenant.projectId, projectName: "Synthetic", isAggregate: false, isLegacyWorkspace: false });
    const live = await seedLive(tenant);
    await getDb().live.update({ where: { id: live.id }, data: { scheduledAt: new Date(Date.now() - 86_400_000) } });
    const page = await createDraft(tenant, singlePageContent());
    await getDb().registrationForm.update({ where: { id: tenant.form.id }, data: { hideExpiredSessions: true } });
    expect((await checkLandingPagePublishable(page.id, page.revision)).liveFormNotice).toBeUndefined();
    await getDb().registrationForm.update({ where: { id: tenant.form.id }, data: { hideExpiredSessions: false } });
    expect((await checkLandingPagePublishable(page.id, page.revision)).liveFormNotice).toContain("Synthetic live");
  });

  it("does not open a page of a suspended vendor", async () => {
    const tenant = await seedTenant("suspended");
    const pageId = await publish(tenant);
    await seedLive(tenant);
    await getDb().vendor.update({ where: { id: tenant.vendorId }, data: { suspendedAt: new Date(), suspendedReason: "合成" } });
    expect((await submit({ formId: tenant.form.id, landingPageId: pageId })).status).toBe(404);
  });
});

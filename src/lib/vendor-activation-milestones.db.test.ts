import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";

/**
 * A7-08 activation milestones on real PostgreSQL: the first publish is
 * recorded once (project publish, independent audience page, project-less
 * live), never overwritten or cleared, never written to another vendor, and
 * the migration's backfill only takes the earliest project publish time.
 * Only the session, CSRF and navigation boundaries are synthetic.
 */
const mocks = vi.hoisted(() => ({ manager: vi.fn(), scope: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (target: string): never => { throw new Error(`redirect:${target}`); } }));
vi.mock("@/lib/csrf", () => ({ assertServerActionOrigin: vi.fn(), assertServerActionSecurity: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.manager }));
vi.mock("@/lib/sales-project-scope", () => ({ requireEditableSalesProjectScope: mocks.scope, getSalesProjectScope: mocks.scope }));

import { publishSalesProjectAction } from "@/app/actions/sales-workspace-actions";
import { createFunnelFlow } from "@/lib/funnel-flow";
import { createFunnelStepPages } from "@/lib/funnel-step-pages";
import { applyFunnelTemplateChange } from "@/lib/funnel-template-transaction";
import type { PageDocument } from "@/lib/funnel-page-document";
import { publishLandingPage, unpublishLandingPage } from "@/lib/landing-page-service";
import { recordLivePublicationSafely, recordVendorFirstPublished, recordVendorOnboardingCompleted } from "@/lib/vendor-activation-milestones";

const db = getDb();
const vendorIds: string[] = [];
const userIds: string[] = [];
type Tenant = { vendorId: string; userId: string; projectId: string; formId: string };

async function createTenant(label: string): Promise<Tenant> {
  const suffix = randomUUID();
  const email = `a708-${label}-${suffix}@example.test`;
  const vendor = await db.vendor.create({ data: { name: `Synthetic A7-08 ${label}`, slug: `a708-${label}-${suffix}`, email, passwordHash: "synthetic-only" } });
  vendorIds.push(vendor.id);
  // Verified founding owner: independent audience publication requires it.
  const user = await db.user.create({ data: {
    name: `Synthetic owner ${label}`, email, passwordHash: "synthetic-only", emailVerifiedAt: new Date(),
    memberships: { create: { vendorId: vendor.id, role: "owner", status: "active" } },
  } });
  userIds.push(user.id);
  const project = await db.salesProject.create({ data: { vendorId: vendor.id, name: `專案 ${label}`, slug: `a708-${suffix}`, mode: "live_course", primaryFlow: "live" } });
  const product = await db.product.create({ data: { vendorId: vendor.id, name: "合成商品", slug: `a708-product-${suffix}`, priceCents: 1000, isActive: true } });
  await db.salesProjectProduct.create({ data: { vendorId: vendor.id, projectId: project.id, productId: product.id } });
  const form = await db.registrationForm.create({ data: { vendorId: vendor.id, projectId: project.id, name: "報名表", slug: `a708-form-${suffix}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] } });
  return { vendorId: vendor.id, userId: user.id, projectId: project.id, formId: form.id };
}

async function addLive(tenant: Tenant, options: { status: string; projectId?: string | null }) {
  const video = await db.video.create({ data: { vendorId: tenant.vendorId, title: "合成影片", videoUrl: "https://media.example.test/a708.mp4", durationSec: 600, status: "ready", sourceType: "url" } });
  return db.live.create({ data: {
    vendorId: tenant.vendorId, projectId: options.projectId === undefined ? tenant.projectId : options.projectId,
    title: "合成直播", slug: `a708-live-${randomUUID()}`, scheduledAt: new Date(Date.now() + 86_400_000), status: options.status, formId: tenant.formId, videoId: video.id,
  } });
}

function actAs(tenant: Tenant, vendor: unknown = { id: tenant.vendorId }) {
  mocks.manager.mockResolvedValue({ auth: { user: { id: tenant.userId } }, vendor });
  mocks.scope.mockResolvedValue({ projectId: tenant.projectId, projectName: "合成專案", isAggregate: false, isLegacyWorkspace: false });
}

async function publishProject(tenant: Tenant) {
  actAs(tenant, await db.vendor.findUniqueOrThrow({ where: { id: tenant.vendorId } }));
  const data = new FormData();
  data.set("projectId", tenant.projectId);
  return publishSalesProjectAction(data).then(() => "no-redirect", (error: unknown) => (error as Error).message);
}

function audienceContent() {
  const state = createFunnelStepPages(createFunnelFlow({ id: "flow_audience", name: "合成名單網站", goal: "audience", domain: "synthetic" })!)!;
  const first = state.flow.steps.find((step) => !step.isSystem)!;
  const applied = applyFunnelTemplateChange(state.pages[first.id] as PageDocument, { templateId: "audience" });
  return { ...state, pages: { ...state.pages, [first.id]: applied.document } };
}

async function publishAudiencePage(tenant: Tenant) {
  actAs(tenant);
  const page = await db.landingPage.create({ data: {
    vendorId: tenant.vendorId, projectId: tenant.projectId, name: "合成名單網站", slug: `a708-aud-${randomUUID()}`, draftContent: audienceContent() as unknown as Prisma.InputJsonValue,
  } });
  const published = await publishLandingPage(page.id, page.revision);
  return { pageId: page.id, revision: published.revision };
}

const milestones = (vendorId: string) => db.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { firstPublishedAt: true, onboardingCompletedAt: true } });

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(async () => {
  await db.funnelSubmission.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.funnelVisit.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.landingPage.updateMany({ where: { vendorId: { in: vendorIds } }, data: { status: "draft", publishedVersionId: null } });
  await db.landingPage.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.live.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.video.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("project publish records the first publish once (PostgreSQL)", () => {
  it("writes the project's publish time on the first publish and keeps it on a republish", async () => {
    const a = await createTenant("project-a");
    const b = await createTenant("project-b");
    await addLive(a, { status: "scheduled" });
    await expect(milestones(a.vendorId)).resolves.toEqual({ firstPublishedAt: null, onboardingCompletedAt: null });

    await expect(publishProject(a)).resolves.toBe(`redirect:/projects/${a.projectId}?published=1`);
    const first = await db.salesProject.findUniqueOrThrow({ where: { id: a.projectId }, select: { publishedAt: true } });
    expect(first.publishedAt).toBeInstanceOf(Date);
    await expect(milestones(a.vendorId)).resolves.toEqual({ firstPublishedAt: first.publishedAt, onboardingCompletedAt: null });

    // Unpublishing (no action exists today; simulated) and publishing again moves the project time, never the vendor's.
    await db.salesProject.update({ where: { id: a.projectId }, data: { status: "draft" } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(publishProject(a)).resolves.toBe(`redirect:/projects/${a.projectId}?published=1`);
    const second = await db.salesProject.findUniqueOrThrow({ where: { id: a.projectId }, select: { publishedAt: true } });
    expect(second.publishedAt!.getTime()).toBeGreaterThan(first.publishedAt!.getTime());
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: first.publishedAt });

    // The other vendor is never touched.
    await expect(milestones(b.vendorId)).resolves.toEqual({ firstPublishedAt: null, onboardingCompletedAt: null });
  });

  it("writes nothing when the publish is refused", async () => {
    const tenant = await createTenant("project-refused");
    await expect(publishProject(tenant)).resolves.toBe(`redirect:/projects/${tenant.projectId}?error=not_ready&missing=live`);
    await expect(milestones(tenant.vendorId)).resolves.toMatchObject({ firstPublishedAt: null });
  });
});

describe("independent audience page publish (PostgreSQL)", () => {
  it("records the first publish, and neither unpublishing nor a later publish changes it", async () => {
    const a = await createTenant("audience-a");
    const b = await createTenant("audience-b");
    const { pageId, revision } = await publishAudiencePage(a);
    const page = await db.landingPage.findUniqueOrThrow({ where: { id: pageId }, select: { publishedAt: true } });
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: page.publishedAt });

    actAs(a);
    await unpublishLandingPage(pageId, revision);
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: page.publishedAt });

    await publishAudiencePage(a);
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: page.publishedAt });
    await expect(milestones(b.vendorId)).resolves.toMatchObject({ firstPublishedAt: null });
  });
});

describe("live publication (PostgreSQL)", () => {
  it("records a scheduled live without a project, and only for the live's own vendor", async () => {
    const a = await createTenant("live-a");
    const b = await createTenant("live-b");
    const live = await addLive(a, { status: "scheduled", projectId: null });
    const at = new Date("2026-12-01T00:00:00.000Z");
    // Vendor B handing over vendor A's live id finds nothing and writes nothing.
    await expect(recordLivePublicationSafely(db, { vendorId: b.vendorId, liveId: live.id, at })).resolves.toBe(false);
    await expect(milestones(b.vendorId)).resolves.toMatchObject({ firstPublishedAt: null });
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: null });
    await expect(recordLivePublicationSafely(db, { vendorId: a.vendorId, liveId: live.id, at })).resolves.toBe(true);
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: at });
    await expect(recordLivePublicationSafely(db, { vendorId: a.vendorId, liveId: live.id, at: new Date() })).resolves.toBe(false);
    await expect(milestones(a.vendorId)).resolves.toMatchObject({ firstPublishedAt: at });
  });

  it("does not count a draft live or a live whose project is unpublished", async () => {
    const tenant = await createTenant("live-gated");
    const draft = await addLive(tenant, { status: "draft", projectId: null });
    const gated = await addLive(tenant, { status: "scheduled" });
    await expect(recordLivePublicationSafely(db, { vendorId: tenant.vendorId, liveId: draft.id, at: new Date() })).resolves.toBe(false);
    await expect(recordLivePublicationSafely(db, { vendorId: tenant.vendorId, liveId: gated.id, at: new Date() })).resolves.toBe(false);
    await expect(milestones(tenant.vendorId)).resolves.toMatchObject({ firstPublishedAt: null });
  });
});

describe("conditional writes", () => {
  it("set each milestone once and only on the given vendor", async () => {
    const a = await createTenant("direct-a");
    const b = await createTenant("direct-b");
    const first = new Date("2026-11-01T00:00:00.000Z");
    await expect(recordVendorFirstPublished(db, a.vendorId, first)).resolves.toBe(true);
    await expect(recordVendorFirstPublished(db, a.vendorId, new Date())).resolves.toBe(false);
    await expect(recordVendorOnboardingCompleted(db, a.vendorId, first)).resolves.toBe(true);
    await expect(recordVendorOnboardingCompleted(db, a.vendorId, new Date())).resolves.toBe(false);
    await expect(milestones(a.vendorId)).resolves.toEqual({ firstPublishedAt: first, onboardingCompletedAt: first });
    await expect(milestones(b.vendorId)).resolves.toEqual({ firstPublishedAt: null, onboardingCompletedAt: null });
  });
});

describe("migration backfill", () => {
  const migration = readFileSync(path.join(process.cwd(), "prisma/migrations/20261208120000_vendor_activation_milestones/migration.sql"), "utf8");
  const backfill = migration.slice(migration.indexOf("UPDATE \"Vendor\""));

  it("is forward-only: two nullable columns and one conditional UPDATE, nothing dropped", () => {
    expect(migration).toMatch(/ADD COLUMN "firstPublishedAt" TIMESTAMP\(3\),\s*ADD COLUMN "onboardingCompletedAt" TIMESTAMP\(3\);/u);
    expect(migration).not.toMatch(/\b(DROP|DELETE|TRUNCATE|DEFAULT)\b|SET NOT NULL|TIMESTAMP\(3\) NOT NULL/u);
    expect(backfill).toContain("v.\"firstPublishedAt\" IS NULL");
    expect(backfill).not.toContain("onboardingCompletedAt");
  });

  it("takes the earliest project publish time, keeps existing values and leaves vendors without one NULL", async () => {
    const earliest = await createTenant("backfill-earliest");
    const kept = await createTenant("backfill-kept");
    const none = await createTenant("backfill-none");
    const t1 = new Date("2026-10-01T00:00:00.000Z");
    const t2 = new Date("2026-10-05T00:00:00.000Z");
    await db.salesProject.update({ where: { id: earliest.projectId }, data: { status: "published", publishedAt: t2 } });
    await db.salesProject.create({ data: { vendorId: earliest.vendorId, name: "封存專案", slug: `a708-archived-${randomUUID()}`, mode: "live_course", primaryFlow: "live", status: "archived", publishedAt: t1 } });
    await db.salesProject.update({ where: { id: kept.projectId }, data: { status: "published", publishedAt: t1 } });
    await db.vendor.update({ where: { id: kept.vendorId }, data: { firstPublishedAt: t2 } });

    await db.$executeRawUnsafe(backfill);

    await expect(milestones(earliest.vendorId)).resolves.toEqual({ firstPublishedAt: t1, onboardingCompletedAt: null });
    await expect(milestones(kept.vendorId)).resolves.toEqual({ firstPublishedAt: t2, onboardingCompletedAt: null });
    await expect(milestones(none.vendorId)).resolves.toEqual({ firstPublishedAt: null, onboardingCompletedAt: null });
  });
});

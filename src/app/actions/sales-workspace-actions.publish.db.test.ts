import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import { loadOnboardingChecklist } from "@/lib/merchant-onboarding-data";
import { loadProjectPublishReadiness, loadProjectShareLinks } from "@/lib/project-publish-readiness";

// A1-b: the publish gate on real PostgreSQL. Only the session, CSRF and
// navigation boundaries are synthetic.
const runtime = vi.hoisted(() => ({ vendor: null as unknown }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string): never => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/csrf", () => ({ assertServerActionOrigin: vi.fn(), assertServerActionSecurity: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: vi.fn(async () => ({ auth: { user: { id: "synthetic-user" } }, vendor: runtime.vendor })) }));

import { publishSalesProjectAction } from "./sales-workspace-actions";

const db = getDb();
const suffix = randomUUID().slice(0, 12);
type Tenant = { vendorId: string; projectId: string; formId: string };
const vendorIds: string[] = [];
let a: Tenant;
let b: Tenant;

async function createTenant(key: string): Promise<Tenant> {
  const vendor = await db.vendor.create({ data: { name: `Synthetic ${key}`, slug: `a1b-${key}-${suffix}`, email: `a1b-${key}-${suffix}@example.test`, passwordHash: "synthetic-only" } });
  vendorIds.push(vendor.id);
  const project = await db.salesProject.create({ data: { vendorId: vendor.id, name: `專案 ${key}`, slug: `a1b-${key}-${suffix}`, mode: "live_course", primaryFlow: "live" } });
  const product = await db.product.create({ data: { vendorId: vendor.id, name: "合成商品", slug: `a1b-product-${key}-${suffix}`, priceCents: 1000, isActive: true } });
  await db.salesProjectProduct.create({ data: { vendorId: vendor.id, projectId: project.id, productId: product.id } });
  const form = await db.registrationForm.create({ data: { vendorId: vendor.id, projectId: project.id, name: `報名表 ${key}`, slug: `a1b-form-${key}-${suffix}`, headline: "報名", fields: [{ key: "email", label: "Email", type: "email", required: true }] } });
  return { vendorId: vendor.id, projectId: project.id, formId: form.id };
}

async function addLive(tenant: Tenant, key: string, options: { status: string; video?: "ready" | "processing" | "none"; replayEnabled?: boolean; replayAvailableUntil?: Date }) {
  const videoKind = options.video ?? "ready";
  const video = videoKind === "none" ? null : await db.video.create({ data: { vendorId: tenant.vendorId, title: `影片 ${key}`, videoUrl: "https://media.example.test/a1b.mp4", durationSec: 600, status: videoKind === "ready" ? "ready" : "processing", sourceType: "url" } });
  return db.live.create({ data: { vendorId: tenant.vendorId, projectId: tenant.projectId, title: `直播 ${key}`, slug: `a1b-live-${key}-${suffix}`, scheduledAt: new Date(Date.now() + 86_400_000), status: options.status, formId: tenant.formId, videoId: video?.id ?? null, replayEnabled: options.replayEnabled ?? true, replayAvailableUntil: options.replayAvailableUntil ?? null } });
}

function form(projectId: string) {
  const data = new FormData();
  data.set("projectId", projectId);
  return data;
}
async function publish(tenant: Tenant, projectId = tenant.projectId) {
  runtime.vendor = await db.vendor.findUniqueOrThrow({ where: { id: tenant.vendorId } });
  return publishSalesProjectAction(form(projectId)).then(() => "no-redirect", (error: unknown) => (error as Error).message);
}
const status = (tenant: Tenant) => db.salesProject.findUniqueOrThrow({ where: { id: tenant.projectId }, select: { status: true, publishedAt: true } });

beforeAll(async () => {
  a = await createTenant("a");
  b = await createTenant("b");
});
beforeEach(async () => {
  await db.live.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.salesProject.updateMany({ where: { vendorId: { in: vendorIds } }, data: { status: "draft", publishedAt: null } });
});
afterAll(async () => {
  await db.live.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.video.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
});

describe("publishSalesProjectAction live readiness (real PostgreSQL)", () => {
  it("rejects a project whose only live is a draft without video and names the live item", async () => {
    await addLive(a, "draft", { status: "draft", video: "none" });
    await expect(publish(a)).resolves.toBe(`redirect:/projects/${a.projectId}?error=not_ready&missing=live`);
    await expect(status(a)).resolves.toEqual({ status: "draft", publishedAt: null });
  });

  it.each([
    ["a draft live with a ready video", { status: "draft", video: "ready" }],
    ["a scheduled live whose video is still processing", { status: "scheduled", video: "processing" }],
    ["a scheduled live without a video", { status: "scheduled", video: "none" }],
    ["an ended live with replay switched off", { status: "ended", replayEnabled: false }],
    ["an ended live whose replay has expired", { status: "ended", replayAvailableUntil: new Date(Date.now() - 60_000) }],
  ] as const)("does not count %s", async (_name, options) => {
    await addLive(a, "x", options);
    await expect(publish(a)).resolves.toBe(`redirect:/projects/${a.projectId}?error=not_ready&missing=live`);
    await expect(status(a)).resolves.toMatchObject({ status: "draft" });
  });

  it.each([
    ["scheduled", { status: "scheduled" }],
    ["live", { status: "live" }],
    ["ended with a valid replay", { status: "ended", replayEnabled: true, replayAvailableUntil: new Date(Date.now() + 86_400_000) }],
  ] as const)("publishes when a %s live has a ready video", async (_name, options) => {
    await addLive(a, "ok", options);
    await expect(publish(a)).resolves.toBe(`redirect:/projects/${a.projectId}?published=1`);
    await expect(status(a)).resolves.toMatchObject({ status: "published" });
  });

  it("lists only the redirect whitelist codes: no free text reaches the URL", async () => {
    await db.registrationForm.update({ where: { id: a.formId }, data: { isActive: false } });
    try {
      const outcome = await publish(a);
      expect(outcome).toBe(`redirect:/projects/${a.projectId}?error=not_ready&missing=form,live`);
    } finally {
      await db.registrationForm.update({ where: { id: a.formId }, data: { isActive: true } });
    }
  });
});

describe("tenant isolation", () => {
  it("answers project_not_found for another vendor's project and leaves it untouched", async () => {
    await addLive(a, "own", { status: "scheduled" });
    await expect(publish(b, a.projectId)).resolves.toBe("project_not_found");
    await expect(status(a)).resolves.toEqual({ status: "draft", publishedAt: null });
  });

  it("does not count or list another vendor's lives, even when handed that vendor's project id", async () => {
    await addLive(a, "a-live", { status: "scheduled" });
    const foreign = await loadProjectPublishReadiness(db, { vendorId: b.vendorId, project: { id: a.projectId, primaryFlow: "live" }, cardBindingRequired: false });
    expect(foreign.signals.hasLiveSession).toBe(false);
    expect(foreign.signals.hasFunnelTemplate).toBe(false);
    expect(foreign.ready).toBe(false);
    await expect(loadProjectShareLinks(db, { vendorId: b.vendorId, projectId: a.projectId })).resolves.toEqual([]);
    const own = await loadProjectShareLinks(db, { vendorId: a.vendorId, projectId: a.projectId });
    expect(own.map((link) => link.path)).toEqual([`/live/a1b-live-a-live-${suffix}`, `/form/a1b-form-a-${suffix}`]);
    const other = await loadProjectShareLinks(db, { vendorId: b.vendorId, projectId: b.projectId });
    expect(other.map((link) => link.path).join()).not.toContain("a-live");
  });
});

describe("one readiness source", () => {
  it.each([
    ["no live", async (): Promise<void> => undefined, false],
    ["draft live", async (): Promise<void> => { await addLive(a, "d", { status: "draft" }); }, false],
    ["scheduled live", async (): Promise<void> => { await addLive(a, "s", { status: "scheduled" }); }, true],
  ] as const)("gives the onboarding guide and the publish gate the same answer for %s", async (_name, arrange, expected) => {
    await arrange();
    const readiness = await loadProjectPublishReadiness(db, { vendorId: a.vendorId, project: { id: a.projectId, primaryFlow: "live" }, cardBindingRequired: false });
    expect(readiness.signals.hasLiveSession).toBe(expected);
    const checklist = await loadOnboardingChecklist(db, {
      vendorId: a.vendorId, supportEmailConfigured: true, trackingConfigured: false, cardBindingRequired: false,
      selectedProject: { id: a.projectId, name: "專案 a", primaryFlow: "live", publishedAt: null },
    });
    const liveRequirement = checklist.steps.find((item) => item.key === "project")?.requirements.find((requirement) => requirement.label === "設定直播場次");
    expect(liveRequirement?.done).toBe(expected);
  });

  it("reports the payment item when a card is required and none is verified", async () => {
    const readiness = await loadProjectPublishReadiness(db, { vendorId: a.vendorId, project: { id: a.projectId, primaryFlow: "live" }, cardBindingRequired: true });
    expect(readiness.missing.map((item) => item.code)).toEqual(["payment", "live"]);
  });
});

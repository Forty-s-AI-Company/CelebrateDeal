import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";

// WO-B3: 「稍後再填」on real PostgreSQL. Only the session, CSRF and navigation
// boundaries are synthetic.
const runtime = vi.hoisted(() => ({ vendor: null as unknown, userId: "" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string): never => { throw new Error(`redirect:${path}`); } }));
vi.mock("@/lib/csrf", () => ({ assertServerActionOrigin: vi.fn(), assertServerActionSecurity: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: vi.fn(async () => ({ auth: { user: { id: runtime.userId } }, vendor: runtime.vendor })) }));

import { skipPersonalizedOnboardingAction } from "./sales-workspace-actions";

const db = getDb();
const suffix = randomUUID().slice(0, 12);
type Tenant = { vendorId: string; userId: string };
const tenants: Tenant[] = [];

async function createTenant(key: string): Promise<Tenant> {
  const vendor = await db.vendor.create({ data: { name: `Synthetic ${key}`, slug: `b3-${key}-${suffix}`, email: `b3-${key}-${suffix}@example.test`, passwordHash: "synthetic-only" } });
  const user = await db.user.create({ data: { email: `b3-user-${key}-${suffix}@example.test`, name: `User ${key}`, passwordHash: "synthetic-only" } });
  const tenant = { vendorId: vendor.id, userId: user.id };
  tenants.push(tenant);
  return tenant;
}

// The mocked session is module state, so concurrent calls for one tenant share it.
async function skip(tenant: Tenant) {
  runtime.vendor = await db.vendor.findUniqueOrThrow({ where: { id: tenant.vendorId } });
  runtime.userId = tenant.userId;
  return skipPersonalizedOnboardingAction(new FormData()).then(() => "no-redirect", (error: unknown) => (error as Error).message);
}
const projects = (tenant: Tenant) => db.salesProject.findMany({ where: { vendorId: tenant.vendorId } });
const preference = (tenant: Tenant) => db.userOnboardingPreference.findUniqueOrThrow({ where: { userId_vendorId: { userId: tenant.userId, vendorId: tenant.vendorId } } });

afterAll(async () => {
  const vendorIds = tenants.map((tenant) => tenant.vendorId);
  await db.userOnboardingPreference.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.onboardingTaskState.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.salesProject.deleteMany({ where: { vendorId: { in: vendorIds } } });
  await db.vendor.deleteMany({ where: { id: { in: vendorIds } } });
  await db.user.deleteMany({ where: { id: { in: tenants.map((tenant) => tenant.userId) } } });
  await db.$disconnect();
});

describe("skipPersonalizedOnboardingAction (稍後再填)", () => {
  let a: Tenant;
  let b: Tenant;
  let c: Tenant;
  let d: Tenant;
  beforeAll(async () => {
    a = await createTenant("a");
    b = await createTenant("b");
    c = await createTenant("c");
    d = await createTenant("d");
  });

  it("creates one default live project, keeps the guide and the questionnaire open, and goes to /onboarding", async () => {
    expect(await skip(a)).toBe("redirect:/onboarding");
    const [project] = await projects(a);
    expect(await projects(a)).toHaveLength(1);
    expect(project).toMatchObject({ name: "我的第一個銷售專案", primaryFlow: "live", mode: "live_course", onboardingEnabled: true });
    const pref = await preference(a);
    expect(pref.guideDismissedAt).toBeNull();
    expect(pref.questionnaireDoneAt).toBeNull();
    expect(pref.selectedProjectId).toBe(project.id);
    expect(await db.onboardingTaskState.count({ where: { vendorId: a.vendorId, scopeKey: "workspace" } })).toBeGreaterThan(0);
    expect(await db.onboardingTaskState.count({ where: { vendorId: a.vendorId, projectId: project.id } })).toBeGreaterThan(0);
  });

  it("does not create another project when called again", async () => {
    expect(await skip(a)).toBe("redirect:/onboarding");
    expect(await projects(a)).toHaveLength(1);
  });

  it("creates exactly one project when called concurrently", async () => {
    runtime.vendor = await db.vendor.findUniqueOrThrow({ where: { id: b.vendorId } });
    runtime.userId = b.userId;
    const results = await Promise.all(Array.from({ length: 6 }, () => skipPersonalizedOnboardingAction(new FormData()).then(() => "no-redirect", (error: unknown) => (error as Error).message)));
    expect(results.every((result) => result === "redirect:/onboarding")).toBe(true);
    expect(await projects(b)).toHaveLength(1);
    expect(await db.onboardingTaskState.count({ where: { vendorId: b.vendorId, scopeKey: "workspace", taskKey: "workspace_profile" } })).toBe(1);
  });

  it("leaves other vendors untouched", async () => {
    expect(await projects(d)).toHaveLength(0);
    expect(await db.userOnboardingPreference.count({ where: { vendorId: d.vendorId } })).toBe(0);
    expect(await db.onboardingTaskState.count({ where: { vendorId: d.vendorId } })).toBe(0);
  });

  it("does not add a project when the vendor already has one, and keeps an existing dismissal and answers", async () => {
    const existing = await db.salesProject.create({ data: { vendorId: c.vendorId, name: "既有專案", slug: "existing", mode: "consulting", primaryFlow: "consultation" } });
    const dismissed = new Date("2026-01-01T00:00:00.000Z");
    await db.userOnboardingPreference.create({ data: { userId: c.userId, vendorId: c.vendorId, guideDismissedAt: dismissed, questionnaireStep: 2, questionnaireAnswers: { sellingApproach: "live" } } });
    expect(await skip(c)).toBe("redirect:/onboarding");
    expect(await projects(c)).toEqual([expect.objectContaining({ id: existing.id })]);
    const pref = await preference(c);
    expect(pref.guideDismissedAt?.toISOString()).toBe(dismissed.toISOString());
    expect(pref.questionnaireStep).toBe(2);
    expect(pref.questionnaireAnswers).toEqual({ sellingApproach: "live" });
    expect(pref.selectedProjectId).toBeNull();
  });
});

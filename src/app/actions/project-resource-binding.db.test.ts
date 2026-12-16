import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ vendorId: "", database: null as unknown }));
vi.mock("@/lib/db", () => ({ getDb: () => runtime.database }));
vi.mock("@/lib/auth", () => ({
  requireVendorManager: async () => ({ id: runtime.vendorId, timezone: "Asia/Taipei" }),
  // The live save resolves its audit actor (the signed-in manager) before its transaction.
  requireVendorManagerContext: async () => ({ auth: { user: { id: "synthetic-user" }, member: { role: "owner" } }, vendor: { id: runtime.vendorId, timezone: "Asia/Taipei" } }),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));

vi.mock("@/lib/line-live-started", () => ({ dispatchLiveStartedLineNotificationsSafely: vi.fn() }));
vi.mock("@/lib/live-notification-delivery", () => ({ materializeLiveNotificationRules: vi.fn(), supersedeLiveNotificationDeliveriesForLifecycle: vi.fn() }));

import { upsertLiveAction } from "@/app/actions";
import { liveStudioDraftFromFormData } from "@/lib/live-studio-draft-client";
import { LIVE_STUDIO_LAST_STEP_INDEX } from "@/lib/live-studio-steps";
import { mutateProduct } from "@/lib/product-save";
import { loadPublicRegistrationForm } from "@/lib/public-registration-form";
import { upsertFormBuilderAction } from "./form-actions";
import { initialProductActionState } from "@/lib/product-action-state";

// Actual PostgreSQL writes; only request/session boundaries are synthetic.
const db = new PrismaClient();
const vendors: string[] = [];
async function owner() {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic binding", slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  return vendor.id;
}
async function project(vendorId: string, archived = false) {
  return db.salesProject.create({ data: { vendorId, name: "Synthetic project", slug: randomUUID(), mode: "live_course", primaryFlow: "live", status: archived ? "archived" : "draft" } });
}
function productForm(projectId: string) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ projectId, name: "Synthetic product", slug: randomUUID(), price: "12", inventory: "12", currency: "TWD", fulfillmentType: "physical" })) data.set(key, value);
  return data;
}
function registrationForm(projectId: string) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ projectId, name: "Synthetic form", slug: randomUUID(), headline: "Register", description: "Synthetic", submitLabel: "Submit", successMessage: "Saved", isActive: "on", fields: JSON.stringify([{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }]) })) data.set(key, value);
  return data;
}
beforeEach(async () => { runtime.database = db; runtime.vendorId = await owner(); });
afterEach(async () => { runtime.database = db; await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } }); });
afterAll(async () => db.$disconnect());

describe("project resource binding PostgreSQL transactions", () => {
  it("persists the product and tenant-qualified project link together", async () => {
    const selected = await project(runtime.vendorId);
    const result = await mutateProduct(runtime.vendorId, initialProductActionState, productForm(selected.id));
    expect(result.ok).toBe(true);
    const links = await db.salesProjectProduct.findMany({ where: { vendorId: runtime.vendorId }, include: { product: true } });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ projectId: selected.id, vendorId: runtime.vendorId, product: { vendorId: runtime.vendorId } });
  });

  it("rolls back the inserted product when the later project link fails", async () => {
    const selected = await project(runtime.vendorId);
    // Inject failure after the real product INSERT within the actual transaction.
    runtime.database = db.$extends({ query: { salesProjectProduct: { async create() { throw new Error("synthetic link failure"); } } } });
    await expect(mutateProduct(runtime.vendorId, initialProductActionState, productForm(selected.id))).rejects.toThrow("synthetic link failure");
    expect(await db.product.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
    expect(await db.salesProjectProduct.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it.each(["foreign", "archived"])("rejects %s projects without persisting either resource", async (kind) => {
    const selected = await project(kind === "foreign" ? await owner() : runtime.vendorId, kind === "archived");
    expect((await mutateProduct(runtime.vendorId, initialProductActionState, productForm(selected.id))).ok).toBe(false);
    expect((await upsertFormBuilderAction({ status: "idle", message: "" }, registrationForm(selected.id))).status).toBe("error");
    expect(await db.product.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
    expect(await db.registrationForm.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
    expect(await db.salesProjectProduct.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it("refuses a new builder form without a project and writes nothing when the vendor has a project", async () => {
    await project(runtime.vendorId);
    const result = await upsertFormBuilderAction({ status: "idle", message: "" }, registrationForm(""));
    expect(result).toMatchObject({ status: "error", message: "請先選擇報名表所屬的專案，未儲存本次變更。" });
    expect(await db.registrationForm.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it("an archived project does not count: a vendor with only archived projects still creates an unbound form", async () => {
    await project(runtime.vendorId, true);
    const data = registrationForm("");
    await expect(upsertFormBuilderAction({ status: "idle", message: "" }, data)).rejects.toThrow("redirect:/forms");
    expect(await db.registrationForm.findMany({ where: { vendorId: runtime.vendorId }, select: { projectId: true } })).toEqual([{ projectId: null }]);
    expect(await loadPublicRegistrationForm(String(data.get("slug")))).not.toBeNull();
  });

  it("only another vendor's projects do not make this vendor pick one", async () => {
    await project(await owner());
    await expect(upsertFormBuilderAction({ status: "idle", message: "" }, registrationForm(""))).rejects.toThrow("redirect:/forms");
    expect(await db.registrationForm.count({ where: { vendorId: runtime.vendorId, projectId: null } })).toBe(1);
  });

  it("keeps a builder form unreadable publicly until its project is published", async () => {
    const selected = await project(runtime.vendorId);
    const data = registrationForm(selected.id);
    await expect(upsertFormBuilderAction({ status: "idle", message: "" }, data)).rejects.toThrow("redirect:/forms");
    const slug = String(data.get("slug"));
    expect(await loadPublicRegistrationForm(slug)).toBeNull();
    await db.salesProject.update({ where: { id: selected.id }, data: { status: "published", publishedAt: new Date() } });
    expect(await loadPublicRegistrationForm(slug)).not.toBeNull();
  });

  it("persists the form relation to the validated current tenant project", async () => {
    const selected = await project(runtime.vendorId);
    await expect(upsertFormBuilderAction({ status: "idle", message: "" }, registrationForm(selected.id))).rejects.toThrow("redirect:/forms");
    expect(await db.registrationForm.findMany({ where: { vendorId: runtime.vendorId }, select: { projectId: true } })).toEqual([{ projectId: selected.id }]);
  });
});

async function liveDraft(projectId?: string, extra: Record<string, string> = {}, liveId?: string) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ title: "Synthetic live", slug: randomUUID(), scheduledAt: "2026-12-01T12:00", streamMode: "vod", affiliateMode: "disabled", maxConcurrentViewers: "500", stopWhenCreditsBelow: "300", usageAttributionMode: "PROMOTER", quotaPayerScope: "VENDOR", splitOwnerBps: "3000", splitPromoterBps: "7000", status: "draft", ...(projectId ? { projectId } : {}), ...extra })) data.set(key, value);
  const saved = await db.liveStudioDraft.create({ data: { vendorId: runtime.vendorId, ...(liveId ? { liveId } : {}), updatedByMemberId: "synthetic-member", payload: liveStudioDraftFromFormData(data, LIVE_STUDIO_LAST_STEP_INDEX), expiresAt: new Date(Date.now() + 60_000) } });
  data.set("liveDraftId", saved.id); data.set("liveDraftRevision", String(saved.revision));
  return { data, id: saved.id };
}

describe("live project binding PostgreSQL draft atomicity", () => {
  it("creates one project live and consumes its matching draft exactly once", async () => {
    const selected = await project(runtime.vendorId);
    const draft = await liveDraft(selected.id);
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    expect(await db.live.count({ where: { vendorId: runtime.vendorId, projectId: selected.id } })).toBe(1);
    expect((await db.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).not.toBeNull();
    await expect(upsertLiveAction(draft.data)).rejects.toThrow("error=draft_conflict");
    expect(await db.live.count({ where: { vendorId: runtime.vendorId } })).toBe(1);
  });

  it("rolls back draft consumption when live creation fails after the claim", async () => {
    const selected = await project(runtime.vendorId);
    const draft = await liveDraft(selected.id);
    runtime.database = db.$extends({ query: { live: { async create() { throw new Error("synthetic live failure"); } } } });
    await expect(upsertLiveAction(draft.data)).rejects.toThrow("synthetic live failure");
    expect((await db.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).toBeNull();
    expect(await db.live.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it.each(["foreign", "archived"])("rejects %s project without consuming the saved draft", async (kind) => {
    const selected = await project(kind === "foreign" ? await owner() : runtime.vendorId, kind === "archived");
    const draft = await liveDraft(selected.id);
    await expect(upsertLiveAction(draft.data)).rejects.toThrow("error=invalid_reference");
    expect((await db.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).toBeNull();
    expect(await db.live.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it("rejects forged project context that differs from the saved payload", async () => {
    const selected = await project(runtime.vendorId);
    const another = await project(runtime.vendorId);
    const draft = await liveDraft(selected.id);
    draft.data.set("projectId", another.id);
    await expect(upsertLiveAction(draft.data)).rejects.toThrow("error=draft_conflict");
    expect((await db.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).toBeNull();
    expect(await db.live.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it("requires a project for a new live once the vendor has one, and writes nothing", async () => {
    await project(runtime.vendorId);
    const draft = await liveDraft();
    await expect(upsertLiveAction(draft.data)).rejects.toThrow("error=project_required");
    expect((await db.liveStudioDraft.findUniqueOrThrow({ where: { id: draft.id } })).consumedAt).toBeNull();
    expect(await db.live.count({ where: { vendorId: runtime.vendorId } })).toBe(0);
  });

  it("rejects a form from another project than the live's, and accepts one from the same project", async () => {
    const liveProject = await project(runtime.vendorId);
    const otherProject = await project(runtime.vendorId);
    const registration = (projectId: string) => db.registrationForm.create({ data: { vendorId: runtime.vendorId, projectId, name: "Synthetic form", slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }], submitLabel: "Submit", successMessage: "Saved" } });
    const foreignForm = await registration(otherProject.id);
    const mismatched = await liveDraft(liveProject.id, { formId: foreignForm.id });
    await expect(upsertLiveAction(mismatched.data)).rejects.toThrow("error=form_project_mismatch");
    expect((await db.liveStudioDraft.findUniqueOrThrow({ where: { id: mismatched.id } })).consumedAt).toBeNull();
    expect(await db.live.count({ where: { vendorId: runtime.vendorId } })).toBe(0);

    const sameForm = await registration(liveProject.id);
    const matched = await liveDraft(liveProject.id, { formId: sameForm.id });
    await expect(upsertLiveAction(matched.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    expect(await db.live.count({ where: { vendorId: runtime.vendorId, projectId: liveProject.id, formId: sameForm.id } })).toBe(1);
  });

  it("also rejects switching an existing live to a form of another project", async () => {
    const liveProject = await project(runtime.vendorId);
    const otherProject = await project(runtime.vendorId);
    const existing = await db.live.create({ data: { vendorId: runtime.vendorId, projectId: liveProject.id, title: "Existing", slug: randomUUID(), scheduledAt: new Date("2026-12-01T12:00:00Z"), status: "draft" } });
    const foreignForm = await db.registrationForm.create({ data: { vendorId: runtime.vendorId, projectId: otherProject.id, name: "Other project form", slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }], submitLabel: "Submit", successMessage: "Saved" } });
    const draft = await liveDraft(undefined, { formId: foreignForm.id, id: existing.id }, existing.id);
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(`error=form_project_mismatch`);
    expect((await db.live.findUniqueOrThrow({ where: { id: existing.id } })).formId).toBeNull();
  });

  it("lets an existing live whose form already sits in another project be saved when the form is unchanged", async () => {
    const liveProject = await project(runtime.vendorId);
    const otherProject = await project(runtime.vendorId);
    const oldForm = await db.registrationForm.create({ data: { vendorId: runtime.vendorId, projectId: otherProject.id, name: "Old form", slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "Name", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }], submitLabel: "Submit", successMessage: "Saved" } });
    const existing = await db.live.create({ data: { vendorId: runtime.vendorId, projectId: liveProject.id, formId: oldForm.id, title: "Existing", slug: randomUUID(), scheduledAt: new Date("2026-12-01T12:00:00Z"), status: "draft" } });
    const draft = await liveDraft(undefined, { formId: oldForm.id, id: existing.id, title: "Only the title changed" }, existing.id);
    await expect(upsertLiveAction(draft.data)).rejects.toThrow("redirect:");
    const saved = await db.live.findUniqueOrThrow({ where: { id: existing.id } });
    expect(saved).toMatchObject({ title: "Only the title changed", formId: oldForm.id, projectId: liveProject.id });
  });

  it("still consumes legacy drafts without a project field", async () => {
    const draft = await liveDraft();
    await expect(upsertLiveAction(draft.data)).rejects.toThrow(/redirect:\/lives\/[^/]+\/preview/u);
    expect(await db.live.count({ where: { vendorId: runtime.vendorId, projectId: null } })).toBe(1);
  });
});

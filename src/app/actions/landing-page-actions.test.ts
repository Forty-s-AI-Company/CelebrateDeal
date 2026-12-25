import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrf: vi.fn(),
  create: vi.fn(),
  delete: vi.fn(),
  save: vi.fn(),
  saveSteps: vi.fn(),
  publish: vi.fn(),
  check: vi.fn(),
  publication: vi.fn(),
  unpublish: vi.fn(),
  duplicate: vi.fn(),
  rollback: vi.fn(),
  revalidatePath: vi.fn(),
}));

const errorTypes = vi.hoisted(() => ({
  Conflict: class Conflict extends Error {},
  Input: class Input extends Error {},
  Missing: class Missing extends Error {},
  Scope: class Scope extends Error {},
}));

vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: mocks.csrf }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/landing-page-service", () => ({
  createLandingPage: mocks.create,
  deleteLandingPage: mocks.delete,
  saveLandingPageDraft: mocks.save,
  saveLandingPageStepMetadata: mocks.saveSteps,
  publishLandingPage: mocks.publish,
  checkLandingPagePublishable: mocks.check,
  getLandingPagePublicationStatus: mocks.publication,
  unpublishLandingPage: mocks.unpublish,
  duplicateLandingPage: mocks.duplicate,
  rollbackLandingPage: mocks.rollback,
  LandingPageConflictError: errorTypes.Conflict,
  LandingPageInputError: errorTypes.Input,
  LandingPageNotFoundError: errorTypes.Missing,
  LandingPageScopeError: errorTypes.Scope,
}));

import { landingPageAction } from "./landing-page-actions";

function form(values: Record<string, string>) {
  const data = new FormData();
  data.set("_csrf", "synthetic");
  Object.entries(values).forEach(([key, value]) => data.set(key, value));
  return data;
}

const content = JSON.stringify({ schemaVersion: 1, data: { root: {}, content: [] } });
const idle = { status: "error" as const, message: "" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.csrf.mockResolvedValue(undefined);
  mocks.publication.mockResolvedValue({ available: false, message: "專案尚未發布，公開網址目前無法開啟。", projectHref: "/projects/project-1", missing: [{ label: "尚無有效且已驗證的商家付款方式", href: "/billing/payment-methods" }] });
  mocks.create.mockResolvedValue({ id: "page-1", revision: 1 });
  mocks.delete.mockResolvedValue({ id: "page-1", archived: false });
  mocks.save.mockResolvedValue({ id: "page-1", revision: 2 });
  mocks.saveSteps.mockResolvedValue({ id: "page-1", revision: 3 });
  mocks.publish.mockResolvedValue({ id: "page-1", revision: 3, version: 1 });
  mocks.check.mockResolvedValue({ id: "page-1", revision: 2 });
  mocks.unpublish.mockResolvedValue({ id: "page-1", revision: 4 });
  mocks.duplicate.mockResolvedValue({ id: "page-copy", revision: 1 });
  mocks.rollback.mockResolvedValue({ id: "page-1", revision: 5 });
});

describe("landingPageAction", () => {
  it("checks CSRF before parsing or calling a page service", async () => {
    mocks.csrf.mockRejectedValueOnce(new Error("Invalid CSRF token."));

    await expect(landingPageAction(idle, form({ operation: "create", content }))).resolves.toMatchObject({ status: "error" });

    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("passes only the declared draft fields to the create service", async () => {
    const result = await landingPageAction(idle, form({
      operation: "create", name: "秋季說明會", slug: "fall-launch", formId: "form-1", liveId: "live-1", content,
    }));

    expect(mocks.create).toHaveBeenCalledWith({
      name: "秋季說明會", slug: "fall-launch", formId: "form-1", liveId: "live-1", content: JSON.parse(content),
    });
    expect(result).toEqual(expect.objectContaining({ status: "success", id: "page-1", revision: 1 }));
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/landing-pages");
  });

  it("requires a positive revision for draft updates", async () => {
    const result = await landingPageAction(idle, form({ operation: "save", id: "page-1", revision: "0", content }));

    expect(result).toMatchObject({ status: "error", message: expect.stringContaining("版本資訊") });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("驗證並轉交 bounded Step metadata command", async () => {
    const mutation = { type: "rename", stepId: "opt_in", name: "新版名單頁" };
    const result = await landingPageAction(idle, form({ operation: "save_steps", id: "page-1", revision: "2", mutation: JSON.stringify(mutation) }));
    expect(mocks.saveSteps).toHaveBeenCalledWith({ id: "page-1", revision: 2, mutation });
    expect(result).toMatchObject({ status: "success", revision: 3 });
  });

  it("拒絕未宣告的 Step metadata command", async () => {
    const result = await landingPageAction(idle, form({ operation: "save_steps", id: "page-1", revision: "2", mutation: JSON.stringify({ type: "replace_canvas", content: {} }) }));
    expect(result).toMatchObject({ status: "error" });
    expect(mocks.saveSteps).not.toHaveBeenCalled();
  });

  it("maps a compare-and-swap conflict to recoverable feedback", async () => {
    mocks.publish.mockRejectedValueOnce(new errorTypes.Conflict());

    const result = await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));

    expect(result).toMatchObject({ status: "error", message: expect.stringContaining("較新的版本") });
  });

  it("does not parse a draft body for publication and forwards the expected revision", async () => {
    await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2", content: "not-json" }));

    expect(mocks.publish).toHaveBeenCalledWith("page-1", 2);
  });

  it("刪除前要求 revision，並只轉交受 scope 保護的識別資料", async () => {
    const result = await landingPageAction(idle, form({ operation: "delete", id: "page-1", revision: "2" }));
    expect(mocks.delete).toHaveBeenCalledWith("page-1", 2);
    expect(result).toMatchObject({ status: "success", id: "page-1", message: expect.stringContaining("已刪除") });
  });

  it("曾發布或有流量時回報已封存，而不是已刪除", async () => {
    mocks.delete.mockResolvedValueOnce({ id: "page-1", archived: true });
    const result = await landingPageAction(idle, form({ operation: "delete", id: "page-1", revision: "2" }));
    expect(result).toMatchObject({ status: "success", id: "page-1", message: expect.stringContaining("已改為封存") });
    expect(result.message).not.toContain("已刪除");
  });
});

describe("dual publication feedback", () => {
  it("returns the project blocker and links after publishing a Funnel version", async () => {
    const result = await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));
    expect(result.status).toBe("success");
    expect(result.revision).toBe(3);
    expect(result.message).toContain("一頁式網站版本 v1 已儲存為發布版本");
    expect(result.message).toContain("專案尚未發布，公開網址目前無法開啟");
    expect(result.publication?.missing[0]?.href).toBe("/billing/payment-methods");
    expect(mocks.publication).toHaveBeenCalledWith("page-1");
  });

  it("does not turn a committed publication into failure when diagnosis is unavailable", async () => {
    mocks.publication.mockRejectedValueOnce(new Error("synthetic-read-failure"));
    const result = await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));
    expect(result.status).toBe("success");
    expect(result.revision).toBe(3);
    expect(result.message).toContain("尚無法確認公開網址狀態");
    expect(result.message).not.toContain("synthetic-read-failure");
    expect(result.publication).toMatchObject({ available: false, missing: [], projectHref: "/projects" });
  });

  it("returns a fresh diagnosis immediately after unpublish", async () => {
    mocks.publication.mockResolvedValueOnce({ available: false, message: "一頁式網站尚未發布，公開網址目前無法開啟。", projectHref: "/projects/project-1", missing: [] });
    const result = await landingPageAction(idle, form({ operation: "unpublish", id: "page-1", revision: "3" }));
    expect(result.publication?.available).toBe(false);
    expect(result.publication?.message).toContain("一頁式網站尚未發布");
  });

  it("explains the independent publication limit and attaches the scoped diagnosis with its links", async () => {
    mocks.publish.mockRejectedValueOnce(new errorTypes.Input("landing_page_independent_publish_limit"));
    const diagnosis = { available: false, message: "一頁式網站尚未發布。免費帳號最多可同時有 3 個…", projectHref: "/projects/project-1", missing: [{ label: "升級付費方案", href: "/billing/plans" }] };
    mocks.publication.mockResolvedValueOnce(diagnosis);
    const result = await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));
    expect(result).toEqual({
      status: "error",
      code: "landing_page_independent_publish_limit",
      message: "免費帳號最多可同時有 3 個不需發布專案就公開的名單型網站，目前已達上限，所以這個網站現在無法發布。發布所屬專案（專案內的網站不計入上限）、新增已驗證的付款方式或升級付費方案即可解除限制；也可以先取消發布其他名單型網站。",
      publication: diagnosis,
    });
    expect(mocks.publication).toHaveBeenCalledWith("page-1");
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("explains the platform kill switch and attaches the scoped diagnosis", async () => {
    mocks.publish.mockRejectedValueOnce(new errorTypes.Input("landing_page_independent_publish_disabled"));
    const diagnosis = { available: false, message: "一頁式網站尚未發布。平台目前暫停…", projectHref: "/projects/project-1", missing: [{ label: "發布所屬專案", href: "/projects/project-1" }] };
    mocks.publication.mockResolvedValueOnce(diagnosis);
    const result = await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));
    expect(result.status).toBe("error");
    expect(result.message).toContain("平台目前暫停「不需發布專案就公開」的名單型網站新發布");
    expect(result.message).toContain("已經公開的網站不受影響");
    expect(result.publication).toEqual(diagnosis);
  });

  it("explains a sales step added to an audience Funnel", async () => {
    mocks.save.mockRejectedValueOnce(new errorTypes.Input("landing_page_step_type_not_allowed"));
    const result = await landingPageAction(idle, form({ operation: "save", id: "page-1", revision: "2", name: "頁面", slug: "page", content: "{}" }));
    expect(result.message).toContain("建立名單網站只能新增名單或資訊步驟");
    expect(result.message).toContain("名單感謝頁");
  });

  it("does not diagnose when the publication write itself failed", async () => {
    mocks.publish.mockRejectedValueOnce(new errorTypes.Conflict());
    await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));
    expect(mocks.publication).not.toHaveBeenCalled();
  });
});

describe("editor publish check", () => {
  it("runs the rolled-back publish check, returns the scoped diagnosis and revalidates nothing", async () => {
    const result = await landingPageAction(idle, form({ operation: "check_publish", id: "page-1", revision: "2", content: "ignored" }));
    expect(mocks.check).toHaveBeenCalledWith("page-1", 2);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "success", id: "page-1", message: "發布檢查通過，可以發布。", publication: { available: false } });
    expect(result.revision).toBeUndefined();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("passes the publish check's live-form note through to the editor", async () => {
    mocks.check.mockResolvedValueOnce({ id: "page-1", revision: 2, liveFormNotice: "合成提醒" });
    const result = await landingPageAction(idle, form({ operation: "check_publish", id: "page-1", revision: "2" }));
    expect(result).toMatchObject({ status: "success", liveFormNotice: "合成提醒" });
  });

  it("returns the refusal with its reason code and the diagnosis, like a refused publish", async () => {
    mocks.check.mockRejectedValueOnce(new errorTypes.Input("landing_page_commerce_invalid"));
    const result = await landingPageAction(idle, form({ operation: "check_publish", id: "page-1", revision: "2" }));
    expect(result).toMatchObject({ status: "error", code: "landing_page_commerce_invalid", message: expect.stringContaining("已綁定的商品必須屬於目前銷售專案") });
    expect(result.publication).toBeDefined();
    mocks.check.mockRejectedValueOnce(new errorTypes.Conflict());
    const conflict = await landingPageAction(idle, form({ operation: "check_publish", id: "page-1", revision: "2" }));
    expect(conflict).toMatchObject({ status: "error", message: expect.stringContaining("較新的版本") });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("requires the page id and revision before checking", async () => {
    const result = await landingPageAction(idle, form({ operation: "check_publish", id: "page-1" }));
    expect(result.status).toBe("error");
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("returns the new version number after publishing", async () => {
    const result = await landingPageAction(idle, form({ operation: "publish", id: "page-1", revision: "2" }));
    expect(result).toMatchObject({ status: "success", version: 1, revision: 3 });
  });
});

describe("live and form binding errors", () => {
  it("explains a registration button that does not use the bound live's form", async () => {
    mocks.save.mockRejectedValueOnce(new errorTypes.Input("landing_page_live_form_mismatch"));
    const result = await landingPageAction({ status: "success", message: "" }, form({ operation: "save", id: "page-1", revision: "2", name: "頁面", slug: "page", content: "{}" }));
    expect(result).toEqual({ status: "error", code: "landing_page_live_form_mismatch", message: "這個頁面已綁定活動場次，所有報名按鈕都必須使用該場次的報名表。請把按鈕改成該場次的報名表，或在頁面設定改選場次後再試。" });
    mocks.publish.mockRejectedValueOnce(new errorTypes.Input("landing_page_live_form_mismatch"));
    expect((await landingPageAction({ status: "success", message: "" }, form({ operation: "publish", id: "page-1", revision: "2" }))).message).toContain("所有報名按鈕都必須使用該場次的報名表");
  });
});
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  manager: vi.fn(), projectFind: vi.fn(), liveFind: vi.fn(), pageFind: vi.fn(), formFind: vi.fn(),
}));
vi.mock("next/navigation", () => ({ notFound: (): never => { throw new Error("not-found"); } }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: mocks.manager }));
vi.mock("@/lib/app-url", () => ({ getCanonicalAppUrl: () => "https://app.example.test" }));
vi.mock("@/app/actions/sales-workspace-actions", () => ({ publishSalesProjectAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/db", () => ({ getDb: () => ({
  salesProject: { findFirst: mocks.projectFind },
  live: { findMany: mocks.liveFind },
  landingPage: { findMany: mocks.pageFind },
  registrationForm: { findMany: mocks.formFind },
}) }));

import ProjectPage from "./page";

const vendor = { id: "vendor-a", name: "合成商家" };
const counts = { products: 1, customers: 0, forms: 1, lives: 1, consultations: 0, orders: 0 };
async function render(status: "draft" | "published", query: { error?: string; published?: string; missing?: string }) {
  mocks.projectFind.mockResolvedValue({ id: "project-a", name: "春季講座", status, _count: counts });
  return renderToStaticMarkup(await ProjectPage({ params: Promise.resolve({ id: "project-a" }), searchParams: Promise.resolve(query) }));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.manager.mockResolvedValue({ vendor });
  mocks.liveFind.mockResolvedValue([]);
  mocks.pageFind.mockResolvedValue([]);
  mocks.formFind.mockResolvedValue([]);
});

describe("project publish page", () => {
  it("lists the missing items with a link to fix each, from whitelisted codes only", async () => {
    const html = await render("draft", { error: "not_ready", missing: "live,<script>alert(1)</script>,form" });
    expect(html).toContain("還不能發布");
    expect(html).toContain("專案內還沒有觀眾打得開的直播");
    expect(html).toContain("尚未建立啟用的報名表");
    expect(html).toContain('href="/lives"');
    expect(html).toContain('href="/forms"');
    expect(html).not.toContain("alert(1)");
  });

  it("falls back to the general sentence when the codes are not recognised", async () => {
    const html = await render("draft", { error: "not_ready", missing: "任意文字" });
    expect(html).toContain("發布前請完成有效價格商品");
  });

  it("shows full copyable URLs after publishing, bound to this vendor and project", async () => {
    mocks.liveFind.mockResolvedValue([{ title: "開幕直播", slug: "opening" }]);
    mocks.formFind.mockResolvedValue([{ name: "報名表", slug: "signup" }]);
    const html = await render("published", { published: "1" });
    expect(html).toContain("https://app.example.test/live/opening");
    expect(html).toContain("https://app.example.test/form/signup");
    expect(html).toContain("複製網址");
    expect(mocks.projectFind).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "project-a", vendorId: "vendor-a" } }));
    for (const query of [mocks.liveFind, mocks.pageFind, mocks.formFind]) {
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-a", projectId: "project-a" }) }));
    }
  });

  it("does not promise a share link when no public page exists", async () => {
    const html = await render("published", { published: "1" });
    expect(html).toContain("目前沒有可分享的公開頁");
    expect(html).not.toContain("可以取得分享連結");
  });

  it("returns not found for a project the vendor does not own", async () => {
    mocks.projectFind.mockResolvedValue(null);
    await expect(ProjectPage({ params: Promise.resolve({ id: "project-b" }), searchParams: Promise.resolve({}) })).rejects.toThrow("not-found");
    expect(mocks.liveFind).not.toHaveBeenCalled();
  });
});

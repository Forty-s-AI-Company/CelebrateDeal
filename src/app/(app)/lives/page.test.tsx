import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireVendorManager: vi.fn(), prefFindUnique: vi.fn(), liveFindMany: vi.fn(), liveCount: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a> }));
vi.mock("@/lib/auth", () => ({ requireVendorManagerContext: async () => ({ auth: { user: { id: "user-1" } }, vendor: await mocks.requireVendorManager() }) }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ userOnboardingPreference: { findUnique: mocks.prefFindUnique }, live: { findMany: mocks.liveFindMany, count: mocks.liveCount } }) }));

import LivesPage from "./page";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1" });
  mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: "project-1", selectedProject: { id: "project-1", name: "原型食物", status: "active" } });
  mocks.liveFindMany.mockResolvedValue([]);
  mocks.liveCount.mockResolvedValue(0);
});

const project = { selectedProjectId: "project-1", selectedProject: { id: "project-1", name: "原型食物", status: "active" } };
const liveRow = { id: "live-1", title: "合成直播", slug: "synthetic", scheduledAt: new Date("2026-12-10T12:00:00.000Z"), status: "scheduled", video: null, form: null, products: [] };

describe("/lives route", () => {
  it("scopes the list to the current vendor and the selected project", async () => {
    await LivesPage();
    expect(mocks.liveFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1", projectId: "project-1" } }));
    expect(mocks.prefFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { userId_vendorId: { userId: "user-1", vendorId: "vendor-1" } } }));
  });

  it("counts lives outside the project inside the same vendor, unattached ones included", async () => {
    await LivesPage();
    expect(mocks.liveCount).toHaveBeenCalledWith({ where: { vendorId: "vendor-1", OR: [{ projectId: null }, { projectId: { not: "project-1" } }] } });
  });

  it("tells the merchant which project is shown and how many lives are elsewhere", async () => {
    mocks.liveFindMany.mockResolvedValue([liveRow]);
    mocks.liveCount.mockResolvedValue(3);
    const html = renderToStaticMarkup(await LivesPage());
    expect(html).toContain("目前資料範圍：");
    expect(html).toContain("目前只顯示「原型食物」的直播。");
    expect(html).toContain("另有 3 場直播在其他專案，切換到「全部專案總覽」即可查看。");
    expect(html).toContain('href="/lives/live-1/edit"');
  });

  it("omits the other-projects sentence when nothing is elsewhere", async () => {
    mocks.liveFindMany.mockResolvedValue([liveRow]);
    const html = renderToStaticMarkup(await LivesPage());
    expect(html).toContain("目前只顯示「原型食物」的直播。");
    expect(html).not.toContain("另有");
  });

  it("explains an empty project when other projects still hold lives", async () => {
    mocks.liveCount.mockResolvedValue(2);
    const html = renderToStaticMarkup(await LivesPage());
    expect(html).toContain("這個專案還沒有直播間");
    expect(html).toContain("「原型食物」目前沒有直播。用步驟精靈建立第一場直播");
    expect(html.split("另有 2 場直播在其他專案").length - 1).toBe(1);
    expect(html).toContain("目前只顯示「原型食物」的直播。另有 2 場直播在其他專案，切換到「全部專案總覽」即可查看。");
  });

  it("an empty project with nothing elsewhere shows no other-projects sentence", async () => {
    const html = renderToStaticMarkup(await LivesPage());
    expect(html).toContain("這個專案還沒有直播間");
    expect(html).not.toContain("另有");
  });

  it("lists every live in the all-projects overview without a project filter", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: null, selectedProject: null });
    mocks.liveFindMany.mockResolvedValue([liveRow]);
    const html = renderToStaticMarkup(await LivesPage());
    expect(mocks.liveFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1" } }));
    expect(mocks.liveCount).not.toHaveBeenCalled();
    expect(html).toContain("全部專案總覽");
    expect(html).not.toContain("目前只顯示");
  });

  it("keeps the vendor-wide list for legacy accounts without a project preference", async () => {
    mocks.prefFindUnique.mockResolvedValue(null);
    mocks.liveFindMany.mockResolvedValue([liveRow]);
    const html = renderToStaticMarkup(await LivesPage());
    expect(mocks.liveFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1" } }));
    expect(mocks.liveCount).not.toHaveBeenCalled();
    expect(html).not.toContain("目前只顯示");
  });

  it("treats an archived selected project as the all-projects overview", async () => {
    mocks.prefFindUnique.mockResolvedValue({ selectedProjectId: "project-1", selectedProject: { ...project.selectedProject, status: "archived" } });
    await LivesPage();
    expect(mocks.liveFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1" } }));
  });

  it("links to a project-agnostic create page so a stale tab cannot bind or 404 the new live", async () => {
    const html = renderToStaticMarkup(await LivesPage());
    expect(html).toContain('href="/lives/new"');
    expect(html).not.toContain("projectId");
  });
});

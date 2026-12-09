import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManager: vi.fn(),
  findMany: vi.fn(),
  liveFindMany: vi.fn(),
  formFindMany: vi.fn(),
  retryFindMany: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));
vi.mock("lucide-react", () => ({ Plus: () => <span>plus</span>, Film: () => <span>film</span>, Archive: () => <span>archive</span>, RotateCcw: () => <span>restore</span>, Trash2: () => <span>trash</span> }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));
vi.mock("@/lib/auth", () => ({ requireVendorManager: mocks.requireVendorManager }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ video: { findMany: mocks.findMany }, live: { findMany: mocks.liveFindMany }, registrationForm: { findMany: mocks.formFindMany }, videoDeletionRetry: { findMany: mocks.retryFindMany } }) }));
vi.mock("@/components/ui", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  ButtonLink: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
  Card: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  EmptyState: ({ title, description, action }: { title: string; description: string; action?: ReactNode }) => <div data-testid="empty-state"><h2>{title}</h2><p>{description}</p>{action}</div>,
  PageHeader: ({ title, description, action }: { title: string; description: string; action?: ReactNode }) => <header><h1>{title}</h1><p>{description}</p>{action}</header>,
}));

import VideosPage from "./page";

const videos = [{
  id: "video-1",
  title: "夏季研討會",
  description: "介紹夏季方案",
  videoUrl: "https://provider.example.test/private/video.m3u8",
  sourceType: "cloudflare_stream",
  durationSec: 92,
  status: "ready",
  _count: { lives: 1, registrationFormPromoVideos: 0 },
}, {
  id: "video-2",
  title: "處理中的影片",
  description: null,
  videoUrl: "https://cdn.example.test/private/processing.m3u8",
  sourceType: "url",
  durationSec: 0,
  status: "processing",
  _count: { lives: 0, registrationFormPromoVideos: 1 },
}];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1" });
  mocks.findMany.mockResolvedValue(videos);
  mocks.liveFindMany.mockResolvedValue([]);
  mocks.formFindMany.mockResolvedValue([]);
  mocks.retryFindMany.mockResolvedValue([]);
});

describe("/videos route", () => {
  it("uses the tenant-scoped search contract and renders safe actions", async () => {
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({ q: "  研討會  ", status: "ready" }) }));
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        OR: [
          { title: { contains: "研討會", mode: "insensitive" } },
          { description: { contains: "研討會", mode: "insensitive" } },
        ],
        status: "ready",
      },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { _count: { select: { lives: true, registrationFormPromoVideos: true } } },
    });
    expect(html).toContain("夏季研討會");
    expect(html).toContain("尚無縮圖");
    expect(html).toContain("可播放");
    expect(html).toContain("01:32");
    expect(html).toContain('href="/videos/video-1/edit"');
    expect(html).toContain('href="/videos/video-1/preview"');
    expect(html).not.toContain("provider.example.test");
  });

  it("takes the first query value, trims and caps q, and ignores forged status", async () => {
    const longQuery = `${"x".repeat(140)}  `;
    await VideosPage({ searchParams: Promise.resolve({ q: [longQuery, "ignored"], status: ["deleted", "ready"] }) });
    expect(mocks.findMany.mock.calls[0][0].where).toEqual({
      vendorId: "vendor-1",
      status: { not: "deleted" },
      OR: [
        { title: { contains: "x".repeat(128), mode: "insensitive" } },
        { description: { contains: "x".repeat(128), mode: "insensitive" } },
      ],
    });
  });

  it("uses the bounded default query when no filters are present", async () => {
    mocks.findMany.mockResolvedValue([]);
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({}) }));
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", status: { not: "deleted" } },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { _count: { select: { lives: true, registrationFormPromoVideos: true } } },
    });
    expect(html).toContain("還沒有影片");
    expect(html).toContain("/videos/new");
    expect(html).not.toContain("找不到符合條件的影片");
  });

  it("offers permanent deletion only on archived videos and lists what still references them (A8-09)", async () => {
    mocks.findMany.mockResolvedValue([
      { ...videos[0], id: "video-archived", title: "舊影片", status: "archived" },
      { ...videos[1], id: "video-ready", title: "上線中影片", status: "ready" },
    ]);
    mocks.liveFindMany.mockResolvedValueOnce([{ id: "live-1", title: "夏季直播", videoId: "video-archived" }]).mockResolvedValue([]);
    mocks.formFindMany.mockResolvedValue([]);
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("永久刪除");
    expect(html).toContain("直播：夏季直播");
    expect(html).not.toContain('<form action="" class="mt-2 grid gap-2" aria-label="永久刪除上線中影片"');
    // 一次批次查詢，不是每支影片各查一次，且綁 vendorId。
    expect(mocks.liveFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.liveFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1", videoId: { in: ["video-archived"] } } }));
    expect(mocks.formFindMany).toHaveBeenCalledTimes(1);
  });

  it("tells the merchant whether automatic deletion retries are still running or have stopped (A9-06)", async () => {
    mocks.findMany.mockResolvedValue([
      { ...videos[0], id: "video-retrying", title: "重試中影片", status: "deleting" },
      { ...videos[1], id: "video-stopped", title: "已停止影片", status: "deleting" },
    ]);
    mocks.retryFindMany.mockResolvedValue([{ videoId: "video-stopped" }]);
    mocks.liveFindMany.mockResolvedValue([]);
    mocks.formFindMany.mockResolvedValue([]);
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("系統會自動重試");
    expect(html).toContain("已停止自動重試");
    expect(html.match(/已停止自動重試/g)).toHaveLength(1);
    expect(html).toContain("這部影片自動刪除失敗，已停止自動重試。請按「重試永久刪除」，或聯絡我們。");
    // 只查目前商家、只查刪除中的影片。
    expect(mocks.retryFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ vendorId: "vendor-1", videoId: { in: ["video-retrying", "video-stopped"] } }) }));
  });

  it("explains that a deletion is already being handled when the lease is held (A9-06)", async () => {
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({ error: "video_delete_in_progress" }) }));
    expect(html).toContain("系統正在處理這支影片的刪除");
  });

  it("uses a neutral message when the video was already deleted (A9-06, NIT-C)", async () => {
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({ notice: "video_already_deleted" }) }));
    expect(html).toContain("這支影片已經永久刪除");
    expect(html).not.toContain("沒有刪除影片服務上的任何檔案");
  });

  it("shows a plain message after a failed Cloudflare deletion (A8-09)", async () => {
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({ error: "video_delete_provider_failed" }) }));
    expect(html).toContain("影片服務暫時沒有回應");
  });

  it("distinguishes a filtered empty result and offers clear filters", async () => {
    mocks.findMany.mockResolvedValue([]);
    const html = renderToStaticMarkup(await VideosPage({ searchParams: Promise.resolve({ q: "不存在" }) }));
    expect(html).toContain("找不到符合條件的影片");
    expect(html).not.toContain("還沒有影片");
    expect(html).toContain('href="/videos"');
    expect(html).toContain("清除篩選");
  });
});

import { generateKeyPairSync } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireVendorManager: vi.fn(),
  findFirst: vi.fn(),
  loadCounts: vi.fn(),
  notFound: vi.fn(() => { throw new Error("NOT_FOUND"); }),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({ requireVendorManager: mocks.requireVendorManager }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ live: { findFirst: mocks.findFirst } }) }));
vi.mock("@/lib/live-overview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/live-overview")>()),
  loadLiveOverviewCounts: mocks.loadCounts,
}));
vi.mock("@/components/evergreen-preview-player", () => ({
  EvergreenPreviewPlayer: ({ videoUrl }: { videoUrl: string }) => <div data-testid="evergreen-preview" data-src={videoUrl} />,
}));
vi.mock("@/components/ui", () => ({
  ButtonLink: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
  Card: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  Badge: ({ children }: { children: React.ReactNode }) => <span data-testid="badge">{children}</span>,
  PageHeader: ({ title, description, action }: { title: string; description?: string; action?: React.ReactNode }) => <header><h1>{title}</h1><p>{description}</p>{action}</header>,
}));

import LivePreviewPage from "./page";

const uid = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const streamUrl = `https://videodelivery.net/${uid}/manifest/video.m3u8`;

function liveRecord(videoOverrides: Record<string, unknown> = {}, liveOverrides: Record<string, unknown> = {}) {
  return {
    id: "live-1",
    vendorId: "vendor-1",
    status: "scheduled",
    replayEnabled: false,
    evergreenScheduleMode: "recurring_daily",
    slug: "launch",
    title: "新品發表",
    description: "說明",
    isEvergreen: true,
    evergreenPreviewEnabled: true,
    evergreenPreviewRate: 1,
    presenterLayout: null,
    heroImageUrl: null,
    streamMode: "vod",
    cloudflareLiveInputUid: null,
    liveReminderOffsetMinutes: 10,
    products: [],
    salesProject: null,
    form: null,
    messageTemplate: null,
    liveReminderTemplate: null,
    interactionScript: null,
    video: {
      vendorId: "vendor-1",
      title: "主影片",
      durationSec: 600,
      sourceType: "cloudflare_stream",
      status: "ready",
      cloudflareReadyToStream: true,
      videoUrl: streamUrl,
      cloudflareStreamUid: uid,
      cloudflarePlaybackId: uid,
      cloudflareLiveInputUid: null,
      liveInputStatus: null,
      ...videoOverrides,
    },
    ...liveOverrides,
  };
}

const publishedAt = new Date("2026-12-01T00:00:00Z");
function projectRecord(published: boolean) {
  return { id: "project-1", name: "春季專案", status: published ? "published" : "draft", publishedAt: published ? publishedAt : null };
}
const validFields = [
  { key: "name", label: "姓名", type: "text", required: true },
  { key: "email", label: "Email", type: "email", required: true },
];
function formRecord(salesProject: ReturnType<typeof projectRecord> | null = null, fields: unknown = validFields) {
  return { vendorId: "vendor-1", isActive: true, name: "報名表", slug: "launch-form", projectId: salesProject?.id ?? null, salesProject, fields };
}
const readyTemplate = { vendorId: "vendor-1", name: "報名成功", channel: "email", trigger: "registration_confirmed", isActive: true, subject: "你好", body: "已報名" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireVendorManager.mockResolvedValue({ id: "vendor-1" });
  mocks.loadCounts.mockResolvedValue({ registrations: 12, verifiedRegistrations: 9, views: 34, paidOrders: 3 });
  // Synthetic key generated per run; never a real Cloudflare signing key.
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubEnv("CLOUDFLARE_STREAM_SIGNING_KEY_ID", "0123456789abcdef0123456789abcdef");
  vi.stubEnv("CLOUDFLARE_STREAM_SIGNING_KEY_PEM", generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ format: "pem", type: "pkcs1" }).toString());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function render() {
  return renderToStaticMarkup(await LivePreviewPage({ params: Promise.resolve({ id: "live-1" }) }));
}

/**
 * The preview player's token URL carries a signature made with the signing key
 * generated for each run, so its base64url text is random and can spell a short
 * word such as "VOD", "UID" or "CTA" by chance (a flaky CI failure). It is not page
 * text: it is checked on its own (exactly one signed URL, never the raw video uid),
 * and the word checks run on the page with only that URL replaced.
 */
function withoutPlayerTokenUrl(rendered: string) {
  const urls = [...rendered.matchAll(/data-src="(https:\/\/videodelivery\.net\/[\w-]+\.[\w-]+\.[\w-]+\/manifest\/video\.m3u8)"/g)].map((match) => match[1]!);
  expect(urls).toHaveLength(1);
  const tokenUrl = urls[0]!;
  expect(tokenUrl).not.toContain(uid);
  const html = rendered.replace(tokenUrl, "TOKEN-URL");
  expect(html.match(/TOKEN-URL/g)).toHaveLength(1);
  return { tokenUrl, html };
}

describe("live overview page (WO-B4)", () => {
  it("loads the live in the vendor scope and previews its own Cloudflare video through a token URL", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord());
    const html = await render();

    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "live-1", vendorId: "vendor-1" } }));
    expect(html).toMatch(/data-src="https:\/\/videodelivery\.net\/[\w-]+\.[\w-]+\.[\w-]+\/manifest\/video\.m3u8"/);
    expect(html).not.toContain(uid);
  });

  it("shows no player for a bound video owned by another vendor", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord({ vendorId: "vendor-2" }));
    const html = await render();
    expect(html).not.toContain('data-testid="evergreen-preview"');
  });

  it("leaves a merchant-entered url video unsigned", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord({ sourceType: "url", cloudflareStreamUid: null, cloudflarePlaybackId: null }));
    const html = await render();
    expect(html).toContain(`data-src="${streamUrl}"`);
  });

  it("renders the overview heading, the live title and the sections", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord());
    const html = await render();
    expect(html).toContain("<h1>活動總覽</h1>");
    expect(html).not.toContain("直播預覽");
    for (const heading of ["目前狀態", "公開連結", "還差什麼", "數字", "綁定內容"]) expect(html).toContain(heading);
    expect(html).toContain("新品發表");
  });

  describe("status matrix", () => {
    it("draft: draft wording, publish button, disabled public page button", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "draft" }));
      const html = await render();
      expect(html).toContain("草稿");
      expect(html).toContain("觀眾還打不開這場直播");
      expect(html).toContain("繼續編輯");
      expect(html).toContain('href="/lives/live-1/edit"');
      expect(html).toContain("前往發布");
      expect(html).not.toContain('href="/live/launch"');
      expect(html).toMatch(/<button[^>]*disabled[^>]*>開啟公開頁<\/button>/);
    });

    it("scheduled with an unpublished project: warns the registration page is closed and links to the project", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "scheduled", form: formRecord(projectRecord(false)) }));
      const html = await render();
      expect(html).toContain("報名頁尚未公開：專案還沒發布");
      expect(html).toContain("春季專案");
      expect(html).toContain('href="/projects/project-1"');
      expect(html).toContain("前往發布");
      expect(html).not.toContain("已公開，等待開播");
      expect(html).toContain('href="/live/launch"');
    });

    it("scheduled with a published project: public wording, no project warning, no publish button", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "scheduled", form: formRecord(projectRecord(true)) }));
      const html = await render();
      expect(html).toContain("已排程（已公開，等待開播）");
      expect(html).not.toContain("報名頁尚未公開");
      expect(html).not.toContain("前往發布");
      expect(html).toContain("繼續編輯");
      expect(html).toContain('href="/live/launch"');
      expect(html).toContain("開啟公開頁");
    });

    it("a project marked published without a publish time still counts as unpublished", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "scheduled", form: formRecord({ ...projectRecord(true), publishedAt: null }) }));
      const html = await render();
      expect(html).toContain("報名頁尚未公開：專案還沒發布");
    });

    it("scheduled without a bound project is not blocked by project publishing", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "scheduled" }));
      const html = await render();
      expect(html).toContain("已排程（已公開，等待開播）");
      expect(html).not.toContain("報名頁尚未公開");
    });

    it("live: live wording with an enabled public page button and no publish button", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "live" }));
      const html = await render();
      expect(html).toContain("直播中");
      expect(html).not.toContain("前往發布");
      expect(html).toContain('href="/live/launch"');
    });

    it("ended: public page is closed without replay and stays open with replay", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "ended", replayEnabled: false }));
      const closed = await render();
      expect(closed).toContain("已結束");
      expect(closed).toContain("沒有開放回放，觀眾打不開");
      expect(closed).not.toContain('href="/live/launch"');
      expect(closed).toMatch(/<button[^>]*disabled[^>]*>開啟公開頁<\/button>/);

      mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "ended", replayEnabled: true }));
      const open = await render();
      expect(open).toContain("目前開放回放");
      expect(open).toContain('href="/live/launch"');
    });
  });

  describe("what is still missing", () => {
    it("lists every missing item with a link to the editor", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({ sourceType: "url", status: "failed" }, { status: "draft" }));
      const html = await render();
      expect(html).toContain("準備可播放的影片或即時直播");
      expect(html).toContain("綁定有效的報名表單");
      expect(html).toContain("啟用報名成功 Email");
      expect(html).toContain("選擇影片");
      expect(html).not.toContain("已準備好");
    });

    it("shows the ready message when the required items are done", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({ sourceType: "url", status: "ready" }, { status: "draft", form: formRecord(), messageTemplate: readyTemplate }));
      const html = await render();
      expect(html).toContain("已準備好");
      expect(html).not.toContain("發布前還要補齊");
    });

    it("treats an invalid registration form as missing", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord({ sourceType: "url", status: "ready" }, { status: "draft", form: formRecord(null, []), messageTemplate: readyTemplate }));
      const html = await render();
      expect(html).toContain("綁定有效的報名表單");
      expect(html).not.toContain("已準備好");
    });

    it("lists a missing product and the recommended script only when the live sells products", async () => {
      const product = { vendorId: "vendor-1", product: { vendorId: "vendor-1", name: "課程", isActive: false, fulfillmentTypeConfirmed: true } };
      mocks.findFirst.mockResolvedValue(liveRecord({ sourceType: "url", status: "ready" }, { status: "draft", form: formRecord(), messageTemplate: readyTemplate, products: [product] }));
      const html = await render();
      expect(html).toContain("綁定可販售的商品");
      expect(html).toContain("發布互動腳本（建議，不擋發布）");

      mocks.findFirst.mockResolvedValue(liveRecord({ sourceType: "url", status: "ready" }, { status: "draft", form: formRecord(), messageTemplate: readyTemplate }));
      const contentOnly = await render();
      expect(contentOnly).not.toContain("綁定可販售的商品");
      expect(contentOnly).not.toContain("發布互動腳本");
    });
  });

  describe("numbers", () => {
    it("shows the four numbers with their definitions and the paid-order wording", async () => {
      mocks.findFirst.mockResolvedValue(liveRecord());
      const html = await render();
      expect(mocks.loadCounts).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-1", liveId: "live-1" });
      for (const label of ["報名數", "已驗證報名數", "觀看人次", "已付款訂單數"]) expect(html).toContain(label);
      for (const value of [">12<", ">9<", ">34<", ">3<"]) expect(html).toContain(value);
      expect(html).toContain("不含直接開啟結帳頁的訂單");
      expect(html).toContain("怎麼算");
      expect(html).toContain("直播來源已付款訂單怎麼算");
    });
  });

  it("shows the full public URL with a copy button, plus the registration page link when a form is bound", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord({}, { form: formRecord() }));
    const html = await render();
    expect(html).toContain("https://app.example.test/live/launch");
    expect(html).toContain("https://app.example.test/form/launch-form");
    expect(html.match(/複製連結/g)?.length).toBe(2);
  });

  it("keeps engineering fields out of the default view", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord({ cloudflareLiveInputUid: "LIVE-INPUT-UID" }, { cloudflareLiveInputUid: "LIVE-INPUT-UID" }));
    const { tokenUrl, html } = withoutPlayerTokenUrl(await render());
    expect(tokenUrl).not.toContain("LIVE-INPUT-UID");
    for (const forbidden of ["Cloudflare", "VOD", "UID", "串流模式", "預錄影片", "公開 1×", "evergreenScheduleMode", "recurring_daily", "LIVE-INPUT-UID"]) {
      expect(html).not.toContain(forbidden);
    }
    expect(html).toContain("每日固定場次");
  });

  it("keeps banned jargon and low-contrast slate text out of the page", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord({}, { status: "draft" }));
    const { html } = withoutPlayerTokenUrl(await render());
    for (const banned of ["CTA", "Stream", "Webinar", "Funnel", "Studio", "Pixel", "onboarding", "stepper", "Step "]) {
      expect(html).not.toContain(banned);
    }
    expect(html).not.toMatch(/text-slate-[345]00/);
  });

  it("keeps the product timing warning when a product appears after the video ends", async () => {
    mocks.findFirst.mockResolvedValue(liveRecord({ durationSec: 60 }, {
      interactionScript: { vendorId: "vendor-1", name: "腳本", status: "published", events: [{ id: "e1", eventType: "product_spotlight", triggerSec: 120, title: "商品" }] },
    }));
    const html = await render();
    expect(html).toContain("商品出現時間超過影片長度");
  });

  it("returns notFound when the live belongs to another vendor", async () => {
    mocks.requireVendorManager.mockResolvedValue({ id: "vendor-2" });
    mocks.findFirst.mockResolvedValue(null);
    await expect(render()).rejects.toThrow("NOT_FOUND");
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "live-1", vendorId: "vendor-2" } }));
    expect(mocks.loadCounts).toHaveBeenCalledWith(expect.anything(), { vendorId: "vendor-2", liveId: "live-1" });
  });
});

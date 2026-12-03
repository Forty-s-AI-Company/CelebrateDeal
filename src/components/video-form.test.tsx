import { renderToStaticMarkup } from "react-dom/server";
import type { Video } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/webinar-resource-actions", () => ({ upsertVideoAction: vi.fn() }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => null }));

import { VideoForm } from "./video-form";

function video(overrides: Partial<Video> = {}): Video {
  return {
    id: "test-fixture-video-1",
    vendorId: "test-fixture-vendor-1",
    title: "測試影片",
    description: null,
    sourceType: "cloudflare_stream",
    videoUrl: "https://media.example.test/provider-playback.m3u8",
    thumbnailUrl: null,
    thumbnailAssetId: null,
    durationSec: 60,
    status: "processing",
    cloudflareStreamUid: "test-fixture-provider-uid",
    cloudflareLiveInputUid: null,
    cloudflarePlaybackId: "test-fixture-provider-playback-id",
    cloudflareReadyToStream: false,
    liveStreamKey: null,
    liveInputStatus: null,
    estimatedMinutes: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("VideoForm", () => {
  it("renders provider metadata as status only without writable provider fields", () => {
    const markup = renderToStaticMarkup(<VideoForm video={video()} />);

    expect(markup).toContain("Cloudflare 播放來源");
    expect(markup).toContain("影片服務狀態：processing");
    expect(markup).not.toContain('name="sourceType"');
    expect(markup).not.toContain('name="videoUrl"');
    expect(markup).not.toContain('name="cloudflareStreamUid"');
    expect(markup).not.toContain('name="cloudflareLiveInputUid"');
    expect(markup).not.toContain('name="cloudflarePlaybackId"');
    expect(markup).not.toContain('name="cloudflareReadyToStream"');
    expect(markup).not.toContain('name="liveInputStatus"');
    expect(markup).toContain('name="durationSec"');
    expect(markup).toContain('name="estimatedMinutes"');
    const durationInputStart = markup.lastIndexOf("<input", markup.indexOf('name="durationSec"'));
    const durationInputEnd = markup.indexOf(">", durationInputStart);
    const estimatedMinutesInputStart = markup.lastIndexOf("<input", markup.indexOf('name="estimatedMinutes"'));
    const estimatedMinutesInputEnd = markup.indexOf(">", estimatedMinutesInputStart);
    expect(markup.slice(durationInputStart, durationInputEnd + 1)).toMatch(/readonly/i);
    expect(markup.slice(estimatedMinutesInputStart, estimatedMinutesInputEnd + 1)).toMatch(/readonly/i);
  });

  it("does not show a missing-live-stream hint for ordinary videos, and shows a platform-assisted note for live inputs", () => {
    const ordinary = renderToStaticMarkup(<VideoForm video={video()} />);
    expect(ordinary).not.toContain("尚未建立即時直播");
    expect(ordinary).not.toContain("Stream Key");

    const live = renderToStaticMarkup(<VideoForm video={video({ sourceType: "cloudflare_live" })} />);
    expect(live).toContain("即時直播目前由平台協助開通");
    expect(live).not.toContain("尚未建立即時直播");
  });

  it("keeps URL and archive controls for an external URL video", () => {
    const markup = renderToStaticMarkup(
      <VideoForm video={video({ sourceType: "url", status: "ready" })} />,
    );

    expect(markup).toContain('name="videoUrl"');
    expect(markup).toContain('name="status"');
    expect(markup).not.toContain('value="processing"');
    expect(markup).not.toContain('name="cloudflareStreamUid"');
  });

  it("keeps the thumbnail URL fallback explicitly opt-in inside advanced settings", () => {
    const markup = renderToStaticMarkup(
      <VideoForm video={video({ thumbnailUrl: "https://media.example.test/thumbnail.webp" })} />,
    );

    expect(markup).toContain("進階：使用既有圖片 URL");
    expect(markup).toContain('name="thumbnailUrl"');
    expect(markup).toContain('type="url"');
  });
});

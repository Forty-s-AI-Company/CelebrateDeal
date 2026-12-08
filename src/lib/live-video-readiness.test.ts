import { describe, expect, it } from "vitest";
import { isExistingLiveVideoReady, isLiveVideoReady, liveReadyVideoWhere, type LiveVideoReadiness } from "./live-video-readiness";

const base: LiveVideoReadiness = {
  sourceType: "cloudflare_stream",
  status: "processing",
  cloudflareReadyToStream: false,
  cloudflareLiveInputUid: null,
  liveInputStatus: null,
};

describe("live video readiness", () => {
  it("rejects a provisioned or failed Stream upload until the provider confirms readiness", () => {
    expect(isLiveVideoReady(base)).toBe(false);
    expect(isLiveVideoReady({ ...base, status: "ready" })).toBe(false);
    expect(isLiveVideoReady({ ...base, status: "ready", cloudflareReadyToStream: true })).toBe(true);
  });

  it("accepts only ready external URLs and server-created Live Inputs", () => {
    expect(isLiveVideoReady({ ...base, sourceType: "url", status: "ready" })).toBe(true);
    expect(isLiveVideoReady({ ...base, sourceType: "url", status: "archived" })).toBe(false);
    expect(isLiveVideoReady({
      ...base,
      sourceType: "cloudflare_live",
      cloudflareLiveInputUid: "live-input-1",
      liveInputStatus: "created",
    })).toBe(true);
  });

  it("accepts only ready browser broadcasts and exposes them to new bindings", () => {
    expect(isLiveVideoReady({ ...base, sourceType: "browser_live", status: "ready" })).toBe(true);
    expect(isExistingLiveVideoReady({ ...base, sourceType: "browser_live", status: "ready" })).toBe(true);
    expect(isLiveVideoReady({ ...base, sourceType: "browser_live", status: "processing" })).toBe(false);
    expect(liveReadyVideoWhere("vendor-1")).toMatchObject({
      OR: expect.arrayContaining([{ sourceType: "browser_live", status: "ready" }]),
    });
  });

  it("never offers a video in the permanent-deletion flow to new bindings (A8-09)", () => {
    for (const status of ["deleting", "deleted"]) {
      expect(isLiveVideoReady({ ...base, sourceType: "cloudflare_stream", status, cloudflareReadyToStream: true })).toBe(false);
      expect(isLiveVideoReady({ ...base, sourceType: "cloudflare_live", status, cloudflareLiveInputUid: "input-1", liveInputStatus: "created" })).toBe(false);
      expect(isExistingLiveVideoReady({ ...base, sourceType: "cloudflare_stream", status, cloudflareReadyToStream: true })).toBe(false);
      expect(isExistingLiveVideoReady({ ...base, sourceType: "cloudflare_live", status, cloudflareLiveInputUid: "input-1", liveInputStatus: "created" })).toBe(false);
    }
    expect(liveReadyVideoWhere("vendor-1")).toMatchObject({
      OR: expect.arrayContaining([expect.objectContaining({ sourceType: "cloudflare_live", status: { notIn: ["archived", "deleting", "deleted"] } })]),
    });
  });

  it("builds the same current-vendor fail-closed query used by forms and actions", () => {
    expect(liveReadyVideoWhere("vendor-1", "video-1")).toMatchObject({
      id: "video-1",
      vendorId: "vendor-1",
      OR: expect.arrayContaining([
        { sourceType: "cloudflare_stream", status: "ready", cloudflareReadyToStream: true },
      ]),
    });
  });

  it("keeps an already referenced archived video playable without allowing new bindings", () => {
    const archivedStream = { ...base, status: "archived", cloudflareReadyToStream: true };
    expect(isLiveVideoReady(archivedStream)).toBe(false);
    expect(isExistingLiveVideoReady(archivedStream)).toBe(true);
    expect(isExistingLiveVideoReady({ ...base, sourceType: "url", status: "archived" })).toBe(true);
  });
});

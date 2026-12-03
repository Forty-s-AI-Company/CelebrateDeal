import { describe, expect, it } from "vitest";
import { evaluateProjectPublishItems, parseProjectPublishMissingCodes, publiclyOpenableProjectLiveWhere } from "@/lib/project-publish-readiness";
import { canPublishSalesProject, type ProjectTaskSignals } from "@/lib/sales-workspace";

const ready: ProjectTaskSignals = {
  exists: true, hasLinkedProduct: true, hasPricedProduct: true, hasFunnelTemplate: true, hasLiveSession: true,
  hasConsultationService: true, hasAvailability: true, hasPaymentMethod: true, hasPreviewableFlow: true, isPublished: false,
};

describe("parseProjectPublishMissingCodes", () => {
  it("keeps only whitelisted codes, once each, in a fixed order", () => {
    expect(parseProjectPublishMissingCodes("live,form,live,<script>,payment")).toEqual(["form", "payment", "live"]);
  });
  it("ignores free text, arrays beyond the first value and oversized input", () => {
    expect(parseProjectPublishMissingCodes("尚未建立直播")).toEqual([]);
    expect(parseProjectPublishMissingCodes(undefined)).toEqual([]);
    expect(parseProjectPublishMissingCodes(["live", "form"])).toEqual(["live"]);
    expect(parseProjectPublishMissingCodes("live,".repeat(100))).toEqual([]);
  });
});

describe("evaluateProjectPublishItems", () => {
  it("lists only the live item for a live project and flags a missing live", () => {
    const items = evaluateProjectPublishItems("live", { ...ready, hasLiveSession: false });
    expect(items.map((item) => item.code)).toEqual(["product", "form", "payment", "live"]);
    expect(items.filter((item) => !item.ready).map((item) => item.code)).toEqual(["live"]);
    expect(items.at(-1)?.href).toBe("/lives");
  });
  it("lists consultation and availability for a consultation project", () => {
    const items = evaluateProjectPublishItems("consultation", { ...ready, hasConsultationService: false, hasAvailability: false });
    expect(items.map((item) => item.code)).toEqual(["product", "form", "payment", "consultation", "availability"]);
  });
  it.each([
    ["live", { hasLiveSession: false }], ["live", { hasFunnelTemplate: false }], ["live", { hasPaymentMethod: false }], ["live", { hasPricedProduct: false }],
    ["consultation", { hasAvailability: false }], ["consultation", { hasConsultationService: false }], ["consultation", {}],
  ] as const)("agrees with canPublishSalesProject for %s %j", (flow, patch) => {
    const signals = { ...ready, ...patch };
    expect(evaluateProjectPublishItems(flow, signals).every((item) => item.ready)).toBe(canPublishSalesProject(flow, signals));
  });
});

describe("publiclyOpenableProjectLiveWhere", () => {
  it("binds vendor and project and requires a ready video", () => {
    const where = publiclyOpenableProjectLiveWhere("vendor-1", "project-1", new Date("2026-12-01T00:00:00Z"));
    expect(where).toMatchObject({ vendorId: "vendor-1", projectId: "project-1", video: { is: { vendorId: "vendor-1" } } });
    expect(JSON.stringify(where.OR)).not.toContain("draft");
  });
});

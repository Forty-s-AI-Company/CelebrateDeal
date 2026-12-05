import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyLiveStudioDraft } from "./live-studio-draft";
import { LiveStudioDraftClientError, liveInvalidFieldName, liveStudioDraftFromFormData, saveLiveStudioDraft } from "./live-studio-draft-client";
import { LIVE_STUDIO_LAST_STEP_INDEX } from "./live-studio-steps";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("serializeLiveStudioDraft", () => {
  it("preserves project context without changing legacy draft payloads", () => {
    const base: Array<[string, string]> = [["streamMode", "vod"], ["affiliateMode", "enabled"], ["usageAttributionMode", "PROMOTER"], ["quotaPayerScope", "VENDOR"]];
    expect(liveStudioDraftFromFormData(formData([...base, ["projectId", "project-1"]]), 0).projectId).toBe("project-1");
    expect(liveStudioDraftFromFormData(formData(base), 0)).not.toHaveProperty("projectId");
    expect(() => liveStudioDraftFromFormData(formData([...base, ["projectId", "../foreign"]]), 0)).toThrow();
  });

  it("serializes only the bounded product-facing fields", () => {
    const form = formData([
      ["studioPreset", "COMMERCE"],
      ["title", "新品直播"],
      ["slug", "new-products"],
      ["productIds", "product-1"],
      ["productIds", "product-2"],
      ["messageTemplateId", "registration-template-1"],
      ["liveReminderTemplateId", "reminder-template-1"],
      ["liveReminderOffsetMinutes", "30"],
      ["notificationRules", JSON.stringify([{
        id: "rule-1",
        trigger: "before_live",
        messageTemplateId: "reminder-template-1",
        offsetMinutes: 60,
        sortOrder: 0,
        isActive: true,
      }])],
      ["streamMode", "vod"],
      ["affiliateMode", "enabled"],
      ["maxConcurrentViewers", "500"],
      ["stopWhenCreditsBelow", "300"],
      ["usageAttributionMode", "PROMOTER"],
      ["quotaPayerScope", "VENDOR"],
      ["splitOwnerBps", "3000"],
      ["splitPromoterBps", "7000"],
      ["replayEnabled", "on"],
      ["replayAvailableUntil", "2026-08-21T20:00"],
      ["cloudflareLiveInputUid", "forged-provider-uid"],
    ]);

    const draft = liveStudioDraftFromFormData(form, LIVE_STUDIO_LAST_STEP_INDEX);

    expect(draft).toMatchObject({
      studioPreset: "COMMERCE",
      title: "新品直播",
      productIds: ["product-1", "product-2"],
      messageTemplateId: "registration-template-1",
      liveReminderTemplateId: "reminder-template-1",
      liveReminderOffsetMinutes: "30",
      notificationRules: [expect.objectContaining({ id: "rule-1", trigger: "before_live", offsetMinutes: 60 })],
      replayEnabled: true,
      replayAvailableUntil: "2026-08-21T20:00",
      flowVersion: 3,
      activeStep: 3,
    });
    expect(draft).not.toHaveProperty("cloudflareLiveInputUid");
  });

  it("keeps CUSTOM for legacy forms that predate the purpose starter", () => {
    const draft = liveStudioDraftFromFormData(formData([
      ["streamMode", "vod"],
      ["affiliateMode", "enabled"],
      ["maxConcurrentViewers", "500"],
      ["stopWhenCreditsBelow", "300"],
      ["usageAttributionMode", "PROMOTER"],
      ["quotaPayerScope", "VENDOR"],
      ["splitOwnerBps", "3000"],
      ["splitPromoterBps", "7000"],
    ]), 0);

    expect(draft.studioPreset).toBe("CUSTOM");
  });

  it("keeps the safe reminder default when a legacy form has no offset", () => {
    const draft = liveStudioDraftFromFormData(formData([
      ["title", "舊版草稿"],
      ["streamMode", "vod"],
      ["affiliateMode", "enabled"],
      ["maxConcurrentViewers", "500"],
      ["stopWhenCreditsBelow", "300"],
      ["usageAttributionMode", "PROMOTER"],
      ["quotaPayerScope", "VENDOR"],
      ["splitOwnerBps", "3000"],
      ["splitPromoterBps", "7000"],
    ]), 1);

    expect(draft.liveReminderTemplateId).toBe("");
    expect(draft.liveReminderOffsetMinutes).toBe("60");
    expect(draft.notificationRules).toEqual([]);
    expect(draft.replayAvailableUntil).toBe("");
  });

  it("clears the submitted replay deadline when replay is disabled", () => {
    const draft = liveStudioDraftFromFormData(formData([
      ["streamMode", "vod"],
      ["affiliateMode", "enabled"],
      ["maxConcurrentViewers", "500"],
      ["stopWhenCreditsBelow", "300"],
      ["usageAttributionMode", "PROMOTER"],
      ["quotaPayerScope", "VENDOR"],
      ["splitOwnerBps", "3000"],
      ["splitPromoterBps", "7000"],
      ["replayAvailableUntil", "2026-08-21T20:00"],
    ]), 0);

    expect(draft.replayEnabled).toBe(false);
    expect(draft.replayAvailableUntil).toBe("");
  });
});

describe("saveLiveStudioDraft", () => {
  it("sends a CSRF-bound same-origin optimistic revision and validates the response", async () => {
    const payload = { ...emptyLiveStudioDraft(), replayAvailableUntil: "2026-08-21T20:00" };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "draft-1",
      revision: 2,
      payload,
      updatedAt: "2026-08-08T01:00:00.000Z",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(saveLiveStudioDraft({ csrfToken: "csrf-test", draftId: "draft-1", liveId: "live-1", revision: 1, payload })).resolves.toMatchObject({ id: "draft-1", revision: 2 });
    expect(fetchMock).toHaveBeenCalledWith("/api/live-studio/drafts", expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      headers: expect.objectContaining({ "x-csrf-token": "csrf-test", "x-celebratedeal-client": "web" }),
    }));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      draftId: "draft-1",
      liveId: "live-1",
      revision: 1,
      payload: { flowVersion: 3, activeStep: 0, replayAvailableUntil: "2026-08-21T20:00" },
    });
  });

  it("lets a page-hide flush outlive the page only when the body fits the keepalive budget", async () => {
    const respond = (payload: unknown) => new Response(JSON.stringify({
      id: "draft-1",
      revision: 2,
      payload,
      updatedAt: "2026-08-08T01:00:00.000Z",
    }), { status: 200, headers: { "content-type": "application/json" } });
    const small = emptyLiveStudioDraft();
    const large = { ...emptyLiveStudioDraft(), customAllocations: "x".repeat(20_000), memberQuotas: "y".repeat(20_000), pageQuotas: "z".repeat(20_000), description: "長".repeat(5_000) };
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => respond(small))
      .mockImplementationOnce(async () => respond(large))
      .mockImplementationOnce(async () => respond(small));
    vi.stubGlobal("fetch", fetchMock);

    await saveLiveStudioDraft({ csrfToken: "csrf-test", draftId: "draft-1", liveId: "", revision: 1, payload: small, keepalive: true });
    await saveLiveStudioDraft({ csrfToken: "csrf-test", draftId: "draft-1", liveId: "", revision: 1, payload: large, keepalive: true });
    await saveLiveStudioDraft({ csrfToken: "csrf-test", draftId: "draft-1", liveId: "", revision: 1, payload: small });

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ keepalive: true });
    expect(fetchMock.mock.calls[1]?.[1]).not.toHaveProperty("keepalive");
    expect(fetchMock.mock.calls[2]?.[1]).not.toHaveProperty("keepalive");
  });

  it("surfaces optimistic conflicts without leaking arbitrary response details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: "DRAFT_CONFLICT" }, detail: "database-secret" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })));

    await expect(saveLiveStudioDraft({ csrfToken: "csrf-test", draftId: "draft-1", liveId: "", revision: 1, payload: emptyLiveStudioDraft() })).rejects.toEqual(expect.objectContaining({ code: "draft_conflict" }));
  });

  it("rejects malformed success envelopes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "draft-1", revision: 0, payload: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })));

    await expect(saveLiveStudioDraft({ csrfToken: "csrf-test", draftId: "", liveId: "", revision: null, payload: emptyLiveStudioDraft() })).rejects.toBeInstanceOf(LiveStudioDraftClientError);
  });
});

function formData(entries: Array<[string, string]>) {
  const form = new FormData();
  for (const [name, value] of entries) form.append(name, value);
  return form;
}

describe("liveStudioDraftFromFormData 常青自動場", () => {
  const base: Array<[string, string]> = [["streamMode", "vod"], ["affiliateMode", "enabled"], ["usageAttributionMode", "PROMOTER"], ["quotaPayerScope", "VENDOR"]];

  it("omits the key while the switch is off, even if its leftover controls were submitted", () => {
    expect(liveStudioDraftFromFormData(formData(base), 0)).not.toHaveProperty("evergreen");
    expect(liveStudioDraftFromFormData(formData([...base, ["evergreenScheduleMode", "on_demand"]]), 0)).not.toHaveProperty("evergreen");
  });

  it("serializes only the schedule once the switch is on, dropping blank times", () => {
    const draft = liveStudioDraftFromFormData(formData([
      ...base,
      ["isEvergreen", "on"],
      ["evergreenScheduleMode", "recurring_daily"],
      ["evergreenIntervalMinutes", "30"],
      ["evergreenDailyTimes", "10:00"],
      ["evergreenDailyTimes", ""],
      ["evergreenDailyTimes", "20:00"],
      ["evergreenPreviewEnabled", "on"],
      ["evergreenPitchAtSeconds", "90"],
    ]), 0);
    expect(draft.evergreen).toEqual({ scheduleMode: "recurring_daily", intervalMinutes: 30, dailyTimes: ["10:00", "20:00"] });
  });

  it("falls back to the defaults for a missing control and rejects a forged mode", () => {
    expect(liveStudioDraftFromFormData(formData([...base, ["isEvergreen", "on"]]), 0).evergreen)
      .toEqual({ scheduleMode: "just_in_time", intervalMinutes: 15, dailyTimes: [] });
    expect(() => liveStudioDraftFromFormData(formData([...base, ["isEvergreen", "on"], ["evergreenScheduleMode", "forged"]]), 0)).toThrow();
  });
});

describe("liveInvalidFieldName (F-117)", () => {
  it("returns the first failing control name from a zod error", () => {
    const form = new FormData();
    form.set("title", "x".repeat(500));
    let caught: unknown;
    try { liveStudioDraftFromFormData(form, LIVE_STUDIO_LAST_STEP_INDEX); } catch (error) { caught = error; }
    expect(caught).toBeDefined();
    expect(liveInvalidFieldName(caught)).toMatch(/^[A-Za-z][A-Za-z0-9]*$/u);
  });
  it("ignores non-zod errors and unsafe names", () => {
    expect(liveInvalidFieldName(new Error("boom"))).toBeNull();
    expect(liveInvalidFieldName({ issues: [{ path: ["a&b=1"] }] })).toBeNull();
    expect(liveInvalidFieldName({ issues: [{ path: ["slug", 0] }] })).toBe("slug");
  });
});

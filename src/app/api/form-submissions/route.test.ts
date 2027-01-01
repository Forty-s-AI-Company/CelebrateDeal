import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = {
  registrationForm: { findUnique: vi.fn() },
  landingPage: { findFirst: vi.fn() },
  live: { findFirst: vi.fn(), findMany: vi.fn() },
  blacklist: { findFirst: vi.fn() },
  formSubmission: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn() },
  analyticsEvent: { create: vi.fn() },
  affiliateClick: { create: vi.fn(async () => ({ id: "click-entry" })), findFirst: vi.fn(), updateMany: vi.fn() },
  teamClickAttribution: { upsert: vi.fn() },
  affiliate: { findFirst: vi.fn() },
  partnerLiveShare: { findFirst: vi.fn() },
  partnerFunnelPage: { findFirst: vi.fn() },
  teamMembership: { findFirst: vi.fn(async () => ({ affiliate: { id: "affiliate-b", code: "B-CODE" } })), findMany: vi.fn() },
  teamMembershipRelationship: { findMany: vi.fn() },
  teamLeadAttribution: { findFirst: vi.fn(), upsert: vi.fn() },
  emailDelivery: { create: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(async () => []), updateMany: vi.fn(), findFirst: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "prior-verification" })) },
  // The verification enqueue runs in a transaction under a per-mailbox advisory lock (A7-02).
  $executeRaw: vi.fn(async () => 0),
  $transaction: vi.fn(async (run: (tx: unknown) => unknown) => run(db)),
  funnelSubmission: { findFirst: vi.fn(async (): Promise<{ pageId: string } | null> => null) },
  emailSuppression: { findUnique: vi.fn() },
  automationRule: { findMany: vi.fn(async () => []) },
};

vi.mock("@/lib/db", () => ({ getDb: () => db }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
const retryStorage = vi.hoisted(() => ({ save: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/registration-form-retry", async (original) => ({
  ...await original<typeof import("@/lib/registration-form-retry")>(),
  saveRegistrationRetryDraft: retryStorage.save,
  deleteRegistrationRetryDraft: retryStorage.remove,
}));
const immediateEmail = vi.hoisted(() => ({ schedule: vi.fn(), ensureVerification: vi.fn() }));
vi.mock("@/lib/email-delivery-immediate", async (original) => ({
  ...await original<typeof import("@/lib/email-delivery-immediate")>(),
  scheduleImmediateEmailDispatch: immediateEmail.schedule,
}));
// Pass-through spy: the real enqueue runs unless a test overrides one call.
vi.mock("@/lib/email-delivery", async (original) => {
  const actual = await original<typeof import("@/lib/email-delivery")>();
  immediateEmail.ensureVerification.mockImplementation(actual.ensureFormSubmissionVerificationDelivery);
  return { ...actual, ensureFormSubmissionVerificationDelivery: immediateEmail.ensureVerification };
});

import { NextResponse } from "next/server";
import { checkRateLimit } from "@/lib/rate-limit";
import { POST } from "@/app/api/form-submissions/route";
import { revealEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import { encodeAttributionCookie } from "@/lib/team-funnel-attribution";

function pendingSubmission(id = "submission-1", values: Record<string, unknown> = {}) {
  return {
    id,
    name: "Lead",
    email: "lead@example.test",
    liveId: "live-a",
    verificationStatus: "UNVERIFIED",
    verificationVersion: 1,
    verificationExpiresAt: new Date(Date.now() + 60 * 60 * 1_000),
    ...values,
  };
}

function nativeFormRequest(redirectTo: string) {
  const body = new URLSearchParams({
    formId: "form-1",
    name: "Test User",
    email: "test@example.test",
    redirectTo,
  });
  return new Request("https://app.example.test/api/form-submissions", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://app.example.test",
    },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.landingPage.findFirst.mockResolvedValue(null);
  vi.stubEnv("CSRF_SECRET", "form-submission-email-test-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  db.registrationForm.findUnique.mockResolvedValue({
    id: "form-1",
    vendorId: "vendor-1",
    isActive: true,
    hideExpiredSessions: true,
    maxVisibleSessions: 1,
    vendor: {
      name: "測試商家",
      senderName: "測試寄件人",
      supportEmail: "support@example.test",
      contactUrl: "https://example.test/contact",
    },
    fields: [
      { key: "name", label: "姓名", type: "text", required: true },
      { key: "email", label: "Email", type: "email", required: true },
      { key: "phone", label: "手機", type: "tel", required: false },
    ],
  });
  db.blacklist.findFirst.mockResolvedValue(null);
  db.formSubmission.findFirst.mockResolvedValue(null);
  db.formSubmission.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => pendingSubmission(String(data.id ?? "submission-1"), {
    name: data.name,
    email: data.email,
    liveId: data.liveId,
    verificationStatus: data.verificationStatus,
    verificationVersion: data.verificationVersion,
    verificationExpiresAt: data.verificationExpiresAt,
  }));
  db.formSubmission.findUnique.mockResolvedValue(null);
  db.formSubmission.findUniqueOrThrow.mockResolvedValue(pendingSubmission());
  db.formSubmission.updateMany.mockResolvedValue({ count: 1 });
  db.analyticsEvent.create.mockResolvedValue({ id: "event-1" });
  db.affiliateClick.findFirst.mockResolvedValue(null);
  db.affiliateClick.updateMany.mockResolvedValue({ count: 0 });
  db.affiliate.findFirst.mockResolvedValue({ id: "affiliate-b" });
  db.partnerLiveShare.findFirst.mockResolvedValue(null);
  db.partnerFunnelPage.findFirst.mockResolvedValue(null);
  db.live.findFirst.mockResolvedValue({
    id: "live-a",
    title: "測試直播",
    formId: "form-1",
    seminarOwnerMembershipId: "member-a",
    vendor: { name: "測試商家" },
    messageTemplate: null,
  });
  db.live.findMany.mockResolvedValue([]);
  db.teamMembership.findMany.mockResolvedValue([]);
  db.teamMembershipRelationship.findMany.mockResolvedValue([]);
  db.teamLeadAttribution.upsert.mockResolvedValue({ id: "attribution-1" });
  db.emailSuppression.findUnique.mockResolvedValue(null);
  db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: data.id, status: data.status }));
  db.emailDelivery.findUnique.mockResolvedValue(null);
});

afterEach(() => vi.unstubAllEnvs());

describe("team lead attribution", () => {
  function jsonRequest(payload: Record<string, unknown>, url = "https://app.example.test/api/form-submissions") {
    return new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.example.test", referer: "https://app.example.test/p/b-page", "x-celebratedeal-client": "web" },
      body: JSON.stringify(payload),
    });
  }

  it.each([true, false])("stores only a same-vendor published marketing page hint: %s", async (available) => {
    db.landingPage.findFirst.mockResolvedValueOnce(available ? { id: "page-1" } : null);
    const response = await POST(jsonRequest({ formId: "form-1", liveId: "live-a", landingPageId: "page-1", payload: { name: "Lead", email: "lead@example.test" } }));
    expect(response.status).toBe(200);
    expect(db.landingPage.findFirst).toHaveBeenCalledWith({
      where: { id: "page-1", vendorId: "vendor-1", status: "published", publishedAt: { not: null }, publishedVersionId: { not: null }, archivedAt: null },
      select: { id: true },
    });
    const data = db.formSubmission.create.mock.calls[0]?.[0]?.data;
    if (available) expect(data.attribution).toEqual({ landingPageId: "page-1", evidence: "client_reported" });
    else expect(data).not.toHaveProperty("attribution");
    expect(db.teamLeadAttribution.upsert).not.toHaveBeenCalled();
  });

  describe("UTM link parameters (client reported)", () => {
    const lead = { name: "Lead", email: "lead@example.test" };
    async function submit(extra: Record<string, unknown>) {
      db.formSubmission.create.mockClear();
      const response = await POST(jsonRequest({ formId: "form-1", liveId: "live-a", payload: lead, ...extra }));
      expect(response.status).toBe(200);
      return db.formSubmission.create.mock.calls[0]?.[0]?.data;
    }

    it("stores whitelisted UTM values next to the page hint", async () => {
      db.landingPage.findFirst.mockResolvedValueOnce({ id: "page-1" });
      const data = await submit({ landingPageId: "page-1", utm: { source: " line ", medium: "social", campaign: "autumn", term: "webinar", content: "hero" } });
      expect(data.attribution).toEqual({ landingPageId: "page-1", evidence: "client_reported", utm: { source: "line", medium: "social", campaign: "autumn", term: "webinar", content: "hero" } });
    });

    it("stores UTM without a landing page and omits empty keys", async () => {
      const data = await submit({ utm: { source: "newsletter", medium: "   ", campaign: "" } });
      expect(data.attribution).toEqual({ evidence: "client_reported", utm: { source: "newsletter" } });
    });

    it("drops unknown keys, non-string values and any other client attribution keys", async () => {
      const data = await submit({ attribution: { landingPageId: "forged", evidence: "server_verified" }, utm: { source: "x", gclid: "abc", medium: 5, campaign: { a: 1 }, term: ["t"], content: null } });
      expect(data.attribution).toEqual({ evidence: "client_reported", utm: { source: "x" } });
    });

    it("strips control and bidirectional characters, truncates to 100 and keeps HTML as inert text", async () => {
      const data = await submit({ utm: { source: "‮ev\u0000il​\n⁦x", campaign: "a".repeat(250), content: "<script>alert(1)</script>" } });
      expect(data.attribution.utm).toEqual({ source: "evilx", campaign: "a".repeat(100), content: "<script>alert(1)</script>" });
    });

    it.each([undefined, {}, { source: "" }, { gclid: "x" }, "source=x", ["a"], null, 7])("does not write attribution when there is no usable UTM: %j", async (utm) => {
      const data = await submit(utm === undefined ? {} : { utm });
      expect(data).not.toHaveProperty("attribution");
    });
  });

  it("keeps A's webinar/form but assigns B-promoted lead using server-resolved lineage", async () => {
    db.partnerFunnelPage.findFirst.mockResolvedValue({
      id: "page-b", teamId: "team-1", templateVersionId: "version-a", promoterMembershipId: "member-b", contentOwnerMembershipId: "member-a",
      sharing: { accessMode: "PUBLIC", isEnabled: true, expiresAt: null },
    });
    db.teamMembership.findMany.mockResolvedValue([{ id: "member-a", affiliateId: "affiliate-a" }, { id: "member-b", affiliateId: "affiliate-b" }]);
    db.teamMembershipRelationship.findMany.mockResolvedValue([{ uplineMembershipId: "member-a", downlineMembershipId: "member-b" }]);

    const response = await POST(jsonRequest({
      formId: "form-1", liveId: "live-a", referralCode: "b-code",
      payload: { name: "Lead", email: "lead@example.test" }, ownerId: "attacker",
    }));

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ formId: "form-1", liveId: "live-a" }) }));
    expect(db.teamLeadAttribution.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ promoterMembershipId: "member-b", contentOwnerMembershipId: "member-a", seminarOwnerMembershipId: "member-a", pageId: "page-b" }),
    }));
    // A22-04: the registration is the browser's newest entry, recorded for the same downline.
    expect(db.affiliateClick.create).toHaveBeenCalledWith({ data: expect.objectContaining({ vendorId: "vendor-1", liveId: "live-a", affiliateId: "affiliate-b", referralCode: "B-CODE" }) });
    expect(db.formSubmission.updateMany).toHaveBeenCalledWith({
      where: { id: expect.stringMatching(/^formsub_/u), affiliateClickId: null, form: { vendorId: "vendor-1" } }, data: { affiliateClickId: "click-entry" },
    });
    expect(response.headers.getSetCookie().join("\n")).toContain("celebratedeal_attribution=ta1.");
  });

  it("makes a repeated registration idempotent", async () => {
    db.formSubmission.findFirst.mockResolvedValue(pendingSubmission("submission-existing"));
    db.partnerFunnelPage.findFirst.mockResolvedValue({
      id: "page-b",
      teamId: "team-1",
      templateVersionId: "version-a",
      promoterMembershipId: "member-b",
      contentOwnerMembershipId: "member-a",
      sharing: { accessMode: "PUBLIC", isEnabled: true, expiresAt: null },
    });
    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-a",
      referralCode: "b-code",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    await expect(response.json()).resolves.toEqual({ ok: true, verificationRequired: true });
    expect(response.headers.getSetCookie().join("\n")).toContain("celebratedeal_form_submission=submission-existing");
    expect(response.headers.getSetCookie().join("\n")).not.toContain("celebratedeal_form_submission_line_binding");
    expect(db.formSubmission.create).not.toHaveBeenCalled();
    expect(db.teamLeadAttribution.upsert).not.toHaveBeenCalled();
  });

  it("normalizes email identity and keeps an unverified submission out of canonical analytics", async () => {
    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-a",
      payload: { name: "Lead", email: " Lead@Example.Test " },
    }));

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "lead@example.test",
        answers: expect.objectContaining({ email: "lead@example.test" }),
      }),
      select: expect.objectContaining({ id: true, verificationStatus: true }),
    });
    expect(db.analyticsEvent.create).not.toHaveBeenCalled();
    expect(JSON.stringify(db.analyticsEvent.create.mock.calls)).not.toContain("lead@example.test");
  });

  it("requires a selected live id when the public form has visible sessions, regardless of maxVisibleSessions", async () => {
    db.live.findMany.mockResolvedValue([
      { status: "live", scheduledAt: new Date(Date.now() + 60 * 60 * 1_000) },
      { status: "scheduled", scheduledAt: new Date(Date.now() + 2 * 60 * 60 * 1_000) },
    ]);

    const response = await POST(jsonRequest({
      formId: "form-1",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Live session selection required" });
    expect(db.formSubmission.create).not.toHaveBeenCalled();
    expect(db.live.findMany).toHaveBeenCalledWith({
      where: {
        formId: "form-1",
        vendorId: "vendor-1",
        OR: [
          { status: { in: ["scheduled", "live"] } },
          { status: "ended", replayEnabled: true },
        ],
      },
      select: { scheduledAt: true, status: true },
    });
  });

  it("keeps ordinary registration when the public form has no visible sessions", async () => {
    db.live.findMany.mockResolvedValue([]);

    const response = await POST(jsonRequest({
      formId: "form-1",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ liveId: null, source: "form" }),
    }));
  });

  it("does not require a live id for a stale scheduled session hidden by the form", async () => {
    db.live.findMany.mockResolvedValue([
      { status: "scheduled", scheduledAt: new Date(Date.now() - 60 * 60 * 1_000) },
    ]);

    const response = await POST(jsonRequest({
      formId: "form-1",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ liveId: null, source: "form" }),
    }));
  });

  it.each([
    ["forged", null],
    ["expired replay", null],
    ["cross-tenant", null],
  ])("continues rejecting a %s direct live id through the existing lifecycle and tenant gate", async (_label, live) => {
    db.live.findFirst.mockResolvedValue(live);

    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-forged",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Live not found" });
    expect(db.formSubmission.create).not.toHaveBeenCalled();
    expect(db.live.findMany).not.toHaveBeenCalled();
  });

  it("queues one encrypted ownership-verification Email before confirmation", async () => {
    db.live.findFirst.mockResolvedValue({
      id: "live-a",
      title: "新品直播",
      quotaPolicy: null,
      vendor: { name: "測試商家" },
      messageTemplate: {
        id: "template-1",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "registration_confirmed",
        subject: "{{name}} 報名成功",
        body: "{{live_title}}\n{{unsubscribe_url}}",
        isActive: true,
      },
    });

    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-a",
      vendorId: "attacker-vendor",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(200);
    const create = db.emailDelivery.create.mock.calls[0]?.[0];
    expect(create.data).toMatchObject({
      vendorId: "vendor-1",
      sourceFormSubmissionId: expect.stringMatching(/^formsub_[a-f0-9]{32}$/),
      sourceLiveId: "live-a",
      sourceTemplateId: "system_form_submission_verification_v1",
      trigger: "form_submission_verification",
      recipientMaskedEmail: "l***@example.test",
      status: "queued",
    });
    expect(revealEmailDeliveryPayload(create.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: create.data.id,
    }).brand).toEqual({
      version: 1,
      senderName: "測試寄件人",
      replyTo: "support@example.test",
      contactUrl: "https://example.test/contact",
    });
    expect(db.registrationForm.findUnique).toHaveBeenCalledWith({
      where: { id: "form-1" },
      include: {
        vendor: { select: { name: true, senderName: true, supportEmail: true, contactUrl: true, timezone: true, suspendedAt: true } },
      },
    });
    expect(JSON.stringify(create)).not.toContain("lead@example.test");
    expect(JSON.stringify(create)).not.toContain("Lead 報名成功");
    expect(JSON.stringify(create)).not.toContain("測試寄件人");
    expect(JSON.stringify(create)).not.toContain("support@example.test");
    // The verification link is handed to the post-response hook, once, by its persisted id.
    // (The automation step also calls the scheduler, with no emails here.)
    expect(immediateEmail.schedule.mock.calls.flatMap(([ids]) => ids).filter(Boolean)).toEqual([create.data.id]);
  });

  it("dispatches the still-queued verification email again for a repeated registration", async () => {
    db.formSubmission.findFirst.mockResolvedValue(pendingSubmission("submission-existing"));
    immediateEmail.ensureVerification.mockResolvedValueOnce({ status: "duplicate", deliveryId: "email_existing_verification", deliveryStatus: "queued" });

    const response = await POST(jsonRequest({ formId: "form-1", liveId: "live-a", payload: { name: "Lead", email: "lead@example.test" } }));

    expect(response.status).toBe(200);
    expect(immediateEmail.schedule.mock.calls.flatMap(([ids]) => ids).filter(Boolean)).toEqual(["email_existing_verification"]);
  });

  it("keeps the 503 retry contract for a verification result it does not know, and dispatches nothing", async () => {
    immediateEmail.ensureVerification.mockResolvedValueOnce({ status: "suppressed", deliveryId: "email_suppressed_verification" });

    const response = await POST(jsonRequest({ formId: "form-1", liveId: "live-a", payload: { name: "Lead", email: "lead@example.test" } }));

    expect(response.status).toBe(503);
    expect(immediateEmail.schedule.mock.calls.flatMap(([ids]) => ids).filter(Boolean)).toEqual([]);
  });

  it("answers a registration whose verification e-mail the per-mailbox cap held back like any other, and dispatches nothing (A7-02)", async () => {
    immediateEmail.ensureVerification.mockResolvedValueOnce({ status: "recipient_limited", deliveryId: "email_held_back_verification" });

    const response = await POST(jsonRequest({ formId: "form-1", liveId: "live-a", payload: { name: "Lead", email: "lead@example.test" } }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, verificationRequired: true });
    expect(db.formSubmission.create).toHaveBeenCalledTimes(1);
    expect(immediateEmail.schedule.mock.calls.flatMap(([ids]) => ids).filter(Boolean)).toEqual([]);
  });

  it.each([
    ["JSON", (formId: string) => jsonRequest({ formId, liveId: "live-a", payload: { name: "Bot", email: "bot@example.test" }, __registration_note: "https://spam.example.test" })],
    ["native", (formId: string) => new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://app.example.test" },
      body: new URLSearchParams({ formId, liveId: "live-a", name: "Bot", email: "bot@example.test", redirectTo: "/form/summer", __registration_note: "spam" }),
    })],
  ])("answers a filled honeypot (%s) as a success without writing, e-mailing or dispatching anything (A7-02)", async (kind, request) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await POST(request("form-1"));

    // Review m-3: one count line per hit, with ids and the time only.
    const lines = info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("registration_honeypot_hit_v1"));
    expect(lines).toHaveLength(1);
    expect(Object.keys(JSON.parse(lines[0]!)).sort()).toEqual(["at", "event", "formId", "vendorId"]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ vendorId: "vendor-1", formId: "form-1" });
    expect(lines[0]).not.toMatch(/bot@example\.test|spam|Bot/u);
    info.mockRestore();

    if (kind === "JSON") {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, verificationRequired: true });
    } else {
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("https://app.example.test/form/summer?submitted=verification_required");
    }
    expect(db.formSubmission.create).not.toHaveBeenCalled();
    expect(db.formSubmission.findFirst).not.toHaveBeenCalled();
    expect(db.blacklist.findFirst).not.toHaveBeenCalled();
    expect(immediateEmail.ensureVerification).not.toHaveBeenCalled();
    expect(db.teamLeadAttribution.upsert).not.toHaveBeenCalled();
    expect(immediateEmail.schedule).not.toHaveBeenCalled();
    expect(retryStorage.save).not.toHaveBeenCalled();
  });

  it("still validates a honeypot submission like any other: a bad email is a 400 (A7-02)", async () => {
    const response = await POST(jsonRequest({ formId: "form-1", payload: { name: "Bot", email: "not-an-email" }, __registration_note: "x" }));
    expect(response.status).toBe(400);
  });

  it("does not dispatch anything when enqueueing the verification email fails", async () => {
    immediateEmail.ensureVerification.mockRejectedValueOnce(new Error("synthetic enqueue failure"));

    const response = await POST(jsonRequest({ formId: "form-1", liveId: "live-a", payload: { name: "Lead", email: "lead@example.test" } }));

    expect(response.status).toBe(503);
    expect(immediateEmail.schedule.mock.calls.flatMap(([ids]) => ids).filter(Boolean)).toEqual([]);
  });

  it("uses the same normalized email and phone values for blacklist checks and persistence", async () => {
    const response = await POST(jsonRequest({
      formId: "form-1",
      payload: {
        name: "Lead",
        email: " Blocked@Example.Test ",
        phone: " +886 (912) 345-678 ",
      },
    }));

    expect(response.status).toBe(200);
    expect(db.blacklist.findFirst).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        isActive: true,
        OR: [
          { identifierType: "email", identifier: "blocked@example.test" },
          { identifierType: "phone", identifier: "+886912345678" },
        ],
      },
    });
    expect(db.formSubmission.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "blocked@example.test",
        phone: "+886912345678",
        answers: expect.objectContaining({
          email: "blocked@example.test",
          phone: "+886912345678",
        }),
      }),
      select: expect.objectContaining({ id: true, verificationStatus: true }),
    });
  });

  it("rejects unconfigured answers and overlong contact data before persistence", async () => {
    for (const payload of [
      { name: "Lead", email: "lead@example.test", token: "sensitive-token" },
      { name: "Lead", email: "not-an-email" },
      { name: "x".repeat(161), email: "lead@example.test" },
      { name: "Lead", email: "lead@example.test", phone: "1".repeat(41) },
    ]) {
      const response = await POST(jsonRequest({ formId: "form-1", payload }));
      expect(response.status).toBe(400);
    }

    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("enforces visual-builder field types at the server boundary", async () => {
    db.registrationForm.findUnique.mockResolvedValue({
      id: "form-1",
      vendorId: "vendor-1",
      isActive: true,
      vendor: { name: "測試商家" },
      fields: [
        { key: "name", label: "姓名", type: "text", required: true },
        { key: "email", label: "Email", type: "email", required: true },
        { key: "website", label: "網站", type: "url", required: true },
        { key: "guests", label: "人數", type: "number", required: true },
      ],
    });

    for (const payload of [
      { name: "Lead", email: "lead@example.test", website: "javascript:alert(1)", guests: "2" },
      { name: "Lead", email: "lead@example.test", website: "https://example.test", guests: "not-a-number" },
    ]) {
      const response = await POST(jsonRequest({ formId: "form-1", payload }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Invalid form answers" });
    }

    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("stores normalized custom field answers after type validation", async () => {
    db.registrationForm.findUnique.mockResolvedValue({
      id: "form-1",
      vendorId: "vendor-1",
      isActive: true,
      vendor: { name: "測試商家" },
      fields: [
        { key: "name", label: "姓名", type: "text", required: true },
        { key: "email", label: "Email", type: "email", required: true },
        { key: "website", label: "網站", type: "url", required: true },
        { key: "guests", label: "人數", type: "number", required: true },
      ],
    });

    const response = await POST(jsonRequest({
      formId: "form-1",
      payload: { name: " Lead ", email: " Lead@Example.Test ", website: " https://example.test/path ", guests: " 2.5 " },
    }));

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        answers: {
          name: "Lead",
          email: "lead@example.test",
          website: "https://example.test/path",
          guests: "2.5",
        },
      }),
      select: expect.objectContaining({ id: true, verificationStatus: true }),
    });
  });

  it("turns a concurrent deterministic-ID conflict into an idempotent success", async () => {
    db.formSubmission.create.mockRejectedValue({ code: "P2002" });
    db.formSubmission.findUnique.mockResolvedValue(pendingSubmission("formsub-concurrent"));

    const response = await POST(jsonRequest({
      formId: "form-1",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    await expect(response.json()).resolves.toEqual({ ok: true, verificationRequired: true });
    expect(db.formSubmission.findUnique).toHaveBeenCalledWith({
      where: { id: expect.stringMatching(/^formsub_[a-f0-9]{32}$/) },
      select: expect.objectContaining({ id: true, verificationStatus: true }),
    });
    expect(db.teamLeadAttribution.upsert).not.toHaveBeenCalled();
  });

  it("stores the created registration ID in a short-lived HttpOnly cookie", async () => {
    const response = await POST(jsonRequest({ formId: "form-1", payload: { name: "Lead", email: "lead@example.test" } }));

    const cookies = response.headers.getSetCookie().join("\n");
    expect(cookies).toMatch(/celebratedeal_form_submission=formsub_[a-f0-9]{32}/u);
    expect(cookies).toMatch(/celebratedeal_form_submission_line_binding=fsl1\.formsub_[a-f0-9]{32}\./u);
    expect(cookies).toContain("HttpOnly");
    expect(cookies).toContain("Secure");
    expect(cookies).toContain("SameSite=lax");
    expect(cookies).toContain("Max-Age=1800");
  });

  it("does not attribute a forged cross-tenant page", async () => {
    db.partnerFunnelPage.findFirst.mockResolvedValue(null);
    await POST(jsonRequest({
      formId: "form-1", liveId: "live-a", referralCode: "b-code",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(db.teamLeadAttribution.upsert).not.toHaveBeenCalled();
  });

  it("records a lead only when the opaque Live share resolves to the exact vendor and live", async () => {
    const shareCode = `tls1.${"a".repeat(43)}`;
    db.partnerLiveShare.findFirst.mockResolvedValue({
      vendorId: "vendor-1",
      teamId: "team-1",
      liveId: "live-a",
      sourcePageId: "page-a",
      promoterMembershipId: "member-b",
      expiresAt: null,
      isEnabled: true,
      sourcePage: {
        teamId: "team-1",
        liveId: "live-a",
        templateVersionId: "version-a",
        promoterMembershipId: "member-a",
        contentOwnerMembershipId: "member-a",
      },
      live: {
        teamId: "team-1",
        seminarOwnerMembershipId: "member-a",
        status: "live",
        replayEnabled: false,
      },
    });
    db.teamMembership.findMany.mockResolvedValue([
      {
        id: "member-a",
        vendorId: "vendor-1",
        teamId: "team-1",
        vendorMemberId: "vendor-member-a",
        status: "ACTIVE",
        leftAt: null,
        affiliate: null,
        vendorMember: { userId: "user-a", status: "active", deactivatedAt: null },
      },
      {
        id: "member-b",
        vendorId: "vendor-1",
        teamId: "team-1",
        vendorMemberId: "vendor-member-b",
        status: "ACTIVE",
        leftAt: null,
        affiliate: { code: "B-CODE", isActive: true },
        vendorMember: { userId: "user-b", status: "active", deactivatedAt: null },
      },
    ]);
    db.teamMembershipRelationship.findMany.mockResolvedValue([{
      teamId: "team-1",
      uplineMembershipId: "member-a",
      downlineMembershipId: "member-b",
      effectiveAt: new Date("2026-01-01T00:00:00.000Z"),
      endedAt: null,
    }]);

    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-a",
      shareCode,
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(200);
    expect(db.partnerLiveShare.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        vendorId: "vendor-1",
        liveId: "live-a",
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    }));
    expect(db.teamLeadAttribution.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        pageId: "page-a",
        promoterMembershipId: "member-b",
        contentOwnerMembershipId: "member-a",
        seminarOwnerMembershipId: "member-a",
        referralCode: "B-CODE",
      }),
    }));
  });

  it.each([
    ["missing or cross-live", null],
    ["disabled", { isEnabled: false, expiresAt: null }],
    ["expired", { isEnabled: true, expiresAt: new Date("2000-01-01T00:00:00.000Z") }],
  ])("rejects a %s Live share before creating or deduplicating a submission", async (_label, state) => {
    const shareCode = `tls1.${"b".repeat(43)}`;
    db.formSubmission.findFirst.mockResolvedValue({ id: "submission-existing" });
    db.partnerLiveShare.findFirst.mockResolvedValue(state ? {
      vendorId: "vendor-1",
      teamId: "team-1",
      liveId: "live-a",
      sourcePageId: "page-a",
      promoterMembershipId: "member-b",
      ...state,
      sourcePage: {
        teamId: "team-1",
        liveId: "live-a",
        templateVersionId: "version-a",
        promoterMembershipId: "member-a",
        contentOwnerMembershipId: "member-a",
      },
      live: { teamId: "team-1", seminarOwnerMembershipId: "member-a", status: "live", replayEnabled: false },
    } : null);

    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-a",
      shareCode,
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Live share unavailable" });
    expect(db.formSubmission.create).not.toHaveBeenCalled();
    expect(db.teamLeadAttribution.upsert).not.toHaveBeenCalled();
  });

  it("does not resolve or convert legacy attribution when the live policy disables it", async () => {
    db.live.findFirst.mockResolvedValue({
      id: "live-a",
      title: "測試直播",
      formId: "form-1",
      seminarOwnerMembershipId: "member-a",
      quotaPolicy: { affiliateMode: "disabled" },
      vendor: { name: "測試商家" },
      messageTemplate: null,
    });

    const response = await POST(jsonRequest({
      formId: "form-1",
      liveId: "live-a",
      referralCode: "b-code",
      payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(200);
    expect(db.affiliate.findFirst).not.toHaveBeenCalled();
    expect(db.affiliateClick.updateMany).not.toHaveBeenCalled();
  });

  it("stores only the server-validated click and defers conversion until Email verification", async () => {
    db.affiliateClick.findFirst.mockResolvedValue({ referralCode: "B-CODE", affiliateId: "affiliate-b" });
    const attributionCookie = encodeAttributionCookie({
      clickId: "click-target",
      visitorId: "visitor-target-1234567890",
      issuedAt: Date.now(),
    });
    const request = new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example.test",
        referer: "https://app.example.test/live/public-live",
        cookie: `celebratedeal_attribution=${attributionCookie}; celebratedeal_visitor=visitor-target-1234567890`,
        "x-celebratedeal-client": "web",
      },
      body: JSON.stringify({
        formId: "form-1",
        liveId: "live-a",
        payload: { name: "Lead", email: "lead@example.test" },
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ affiliateClickId: "click-target", verificationStatus: "UNVERIFIED" }),
    }));
    expect(db.affiliateClick.updateMany).not.toHaveBeenCalled();
  });

  it("ignores a signed attribution cookie replayed by a different visitor", async () => {
    db.affiliateClick.findFirst.mockResolvedValue({ referralCode: "B-CODE", affiliateId: "affiliate-b" });
    const attributionCookie = encodeAttributionCookie({
      clickId: "click-target",
      visitorId: "visitor-target-1234567890",
      issuedAt: Date.now(),
    });
    const request = new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example.test",
        referer: "https://app.example.test/live/public-live",
        cookie: `celebratedeal_attribution=${attributionCookie}; celebratedeal_visitor=different-visitor-1234567890`,
        "x-celebratedeal-client": "web",
      },
      body: JSON.stringify({
        formId: "form-1",
        liveId: "live-a",
        payload: { name: "Lead", email: "lead@example.test" },
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
    expect(db.formSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ affiliateClickId: null }),
    }));
  });

  it("does not bind an unrelated attribution cookie when an explicit referral wins", async () => {
    const attributionCookie = encodeAttributionCookie({
      clickId: "foreign-click",
      visitorId: "foreign-visitor-1234567890",
      issuedAt: Date.now(),
    });
    const request = new Request("https://app.example.test/api/form-submissions?ref=b-code", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example.test",
        referer: "https://app.example.test/live/public-live?ref=b-code",
        cookie: `celebratedeal_attribution=${attributionCookie}`,
        "x-celebratedeal-client": "web",
      },
      body: JSON.stringify({
        formId: "form-1",
        liveId: "live-a",
        payload: { name: "Lead", email: "lead@example.test" },
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(db.formSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ affiliateClickId: null }),
    }));
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
  });

  it("answers a suspended vendor's form like an unknown form and stores nothing (F-036)", async () => {
    const form = await db.registrationForm.findUnique();
    db.registrationForm.findUnique.mockResolvedValue({ ...form, vendor: { ...form.vendor, suspendedAt: new Date("2026-11-03T00:00:00.000Z") } });

    const response = await POST(jsonRequest({ formId: "form-1", payload: { name: "Lead", email: "lead@example.test" } }));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Form not found" });
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("rejects a webinar that is not bound to the submitted form", async () => {
    db.live.findFirst.mockResolvedValue(null);

    const response = await POST(jsonRequest({
      formId: "form-1", liveId: "live-a", payload: { name: "Lead", email: "lead@example.test" },
    }));

    expect(response.status).toBe(404);
    expect(db.live.findFirst).toHaveBeenCalledWith({
      where: {
        id: "live-a",
        vendorId: "vendor-1",
        formId: "form-1",
        OR: [
          { status: { in: ["scheduled", "live"] } },
          { status: "ended", replayEnabled: true },
        ],
      },
      select: {
        id: true,
        slug: true,
        title: true,
        quotaPolicy: true,
        sessionMode: true,
        sessionRegistrationCutoffMinutes: true,
        sessionReplayWindowHours: true,
        vendor: { select: { name: true } },
        messageTemplate: {
          select: {
            id: true,
            vendorId: true,
            channel: true,
            trigger: true,
            subject: true,
            body: true,
            isActive: true,
          },
        },
      },
    });
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });
});

describe("native form submission redirects", () => {
  it("rejects native submissions without an Origin before reading or writing form data", async () => {
    const body = new URLSearchParams({
      formId: "form-1",
      name: "Lead",
      email: "lead@example.test",
    });
    const response = await POST(new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    }));

    // Native posts never end on raw JSON; without a verified Origin no field is kept.
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/registration-error");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(db.registrationForm.findUnique).not.toHaveBeenCalled();
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("keeps a root-relative redirect on the request origin", async () => {
    const response = await POST(nativeFormRequest("/forms/summer?source=landing"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "https://app.example.test/forms/summer?source=landing&submitted=verification_required",
    );
  });

  it.each(["//attacker.example.test/collect", "/\\attacker.example.test/collect"])(
    "does not redirect a cross-origin relative-looking value (%s)",
    async (redirectTo) => {
      const response = await POST(nativeFormRequest(redirectTo));

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      await expect(response.json()).resolves.toEqual({ ok: true, verificationRequired: true });
    },
  );

  it("rejects an oversized native body without querying or writing form data", async () => {
    const body = new URLSearchParams({
      formId: "form-1",
      name: "x".repeat(70 * 1024),
      email: "lead@example.test",
    });
    const response = await POST(new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://app.example.test",
      },
      body,
    }));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/registration-error");
    expect(db.registrationForm.findUnique).not.toHaveBeenCalled();
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });
});

describe("native registration retry (WP-05)", () => {
  const retryCapability = "R".repeat(43);
  function nativeRetryRequest(fields: Record<string, string>, headers: Record<string, string> = {}) {
    return new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://app.example.test", ...headers },
      body: new URLSearchParams({ formId: "form-1", __registrationReturnPath: "/form/summer", redirectTo: "/form/summer", ...fields }),
    });
  }
  beforeEach(() => {
    retryStorage.save.mockResolvedValue(retryCapability);
    retryStorage.remove.mockResolvedValue(true);
  });

  it.each(["oversized", "malformed"])("bounds native body failure: %s", async (kind) => {
    const response = await POST(new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: { origin: "https://app.example.test", "content-type": kind === "oversized" ? "application/x-www-form-urlencoded" : "multipart/form-data; boundary=synthetic" },
      body: kind === "oversized" ? "name=" + "x".repeat(1_000_001) : "malformed multipart",
    }));
    expect(response.status).toBe(303);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe("https://app.example.test/registration-error");
    expect(db.registrationForm.findUnique).not.toHaveBeenCalled();
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("preserves the server rate-limit delay on the native error redirect", async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce(NextResponse.json({ error: "Too many requests" }, { status: 429, headers: { "Retry-After": "30" } }));
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/form/summer?registrationRetry=429");
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("returns a native validation error to the source page with an opaque draft cookie and no PII in the URL", async () => {
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "not-an-email" }));
    expect(response.status).toBe(303);
    const location = response.headers.get("location")!;
    expect(location).toBe("https://app.example.test/form/summer?registrationRetry=400");
    expect(location).not.toContain("not-an-email");
    expect(response.cookies.get("__Host-celebratedeal_registration_retry")).toMatchObject({ value: retryCapability, httpOnly: true, secure: true, sameSite: "strict", path: "/" });
    expect(retryStorage.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      vendorId: "vendor-1", formId: "form-1", sourcePath: "/form/summer", status: 400,
      answers: { name: "Lead", email: "not-an-email" },
    }));
    expect(db.formSubmission.create).not.toHaveBeenCalled();
  });

  it("turns an unexpected native failure into a safe 503 retry instead of throwing", async () => {
    db.blacklist.findFirst.mockRejectedValueOnce(new Error("synthetic storage outage"));
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/form/summer?registrationRetry=503");
  });

  it("keeps the JSON client error contract unchanged", async () => {
    const response = await POST(new Request("https://app.example.test/api/form-submissions", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.example.test", "x-celebratedeal-client": "web" },
      body: JSON.stringify({ formId: "form-1", payload: { name: "Lead", email: "not-an-email" } }),
    }));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(retryStorage.save).not.toHaveBeenCalled();
  });

  it("clears the draft and issues an uncacheable success result after a native success", async () => {
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }, { cookie: `__Host-celebratedeal_registration_retry=${retryCapability}` }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/form/summer?submitted=verification_required");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(retryStorage.remove).toHaveBeenCalledWith(expect.anything(), retryCapability);
    expect(response.cookies.get("__Host-celebratedeal_registration_retry")?.value).toBe("");
    expect(response.cookies.get("__Host-celebratedeal_registration_result")?.value).toMatch(/^v1\./);
    expect(retryStorage.save).not.toHaveBeenCalled();
  });

  it("keeps a CJK slug: retry draft and success receipt use one canonical path", async () => {
    const cjk = "/form/夏季-新品-live";
    const failed = await POST(nativeRetryRequest({ name: "Lead", email: "not-an-email", __registrationReturnPath: cjk, redirectTo: cjk }));
    expect(failed.headers.get("location")).toBe("https://app.example.test/form/%E5%A4%8F%E5%AD%A3-%E6%96%B0%E5%93%81-live?registrationRetry=400");
    expect(retryStorage.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sourcePath: cjk }));

    const success = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test", __registrationReturnPath: cjk, redirectTo: cjk }));
    expect(success.headers.get("location")).toBe("https://app.example.test/form/%E5%A4%8F%E5%AD%A3-%E6%96%B0%E5%93%81-live?submitted=verification_required");
    const receipt = success.cookies.get("__Host-celebratedeal_registration_result")?.value;
    expect(receipt).toBeDefined();
    const { verifyRegistrationResult } = await import("@/lib/registration-submission-receipt");
    expect(verifyRegistrationResult(receipt, "form-1", cjk)).toBe(true);
    expect(verifyRegistrationResult(receipt, "form-1", "/form/%E5%A4%8F%E5%AD%A3-%E6%96%B0%E5%93%81-live")).toBe(true);
  });

  it("rate-limits a native POST before reading a large body", async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce(NextResponse.json({ error: "Too many requests" }, { status: 429, headers: { "Retry-After": "12" } }));
    const response = await POST(nativeRetryRequest({ name: "x".repeat(20 * 1024), email: "lead@example.test" }));
    expect(vi.mocked(checkRateLimit).mock.calls[0][1]).toBe("form-submissions");
    // Over the throttled read allowance: nothing is parsed or kept.
    expect(response.headers.get("location")).toBe("https://app.example.test/registration-error");
    expect(response.headers.get("Retry-After")).toBe("12");
    expect(db.registrationForm.findUnique).not.toHaveBeenCalled();
    expect(retryStorage.save).not.toHaveBeenCalled();
  });

  it("rejects an untrusted Origin before reading the body or consuming the rate limit", async () => {
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }, { origin: "https://attacker.example.test" }));
    expect(response.headers.get("location")).toBe("https://app.example.test/registration-error");
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(db.registrationForm.findUnique).not.toHaveBeenCalled();
  });

  it("rejects a declared oversized native body before rate limiting or reading", async () => {
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }, { "content-length": "1000001" }));
    expect(response.headers.get("location")).toBe("https://app.example.test/registration-error");
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  it("treats the native Content-Type case-insensitively and applies the rate limit once", async () => {
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }, { "content-type": "Application/X-WWW-Form-Urlencoded" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.example.test/form/summer?submitted=verification_required");
    expect(vi.mocked(checkRateLimit).mock.calls.filter(([, key]) => key === "form-submissions")).toHaveLength(1);
  });

  it("dispatches form_registered with the stored funnel only when the earlier attempt never queued its verification", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce(pendingSubmission("existing-after-503"));
    db.emailDelivery.findFirst.mockResolvedValueOnce(null);
    db.funnelSubmission.findFirst.mockResolvedValueOnce({ pageId: "stored-funnel-a" });
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }));
    expect(response.status).toBe(303);
    expect(db.formSubmission.create).not.toHaveBeenCalled();
    expect(db.emailDelivery.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { vendorId: "vendor-1", sourceFormSubmissionId: "existing-after-503", trigger: "form_submission_verification" } }));
    // Scoped by the registration's own stored funnel, never the current request.
    expect(db.automationRule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      vendorId: "vendor-1", trigger: "form_registered", OR: [{ funnelPageId: null }, { funnelPageId: "stored-funnel-a" }],
    }) }));
    expect(response.headers.get("set-cookie") ?? "").not.toContain("line_binding");
  });

  it("dispatches nothing for an ordinary duplicate whose verification was already queued", async () => {
    db.formSubmission.findFirst.mockResolvedValueOnce(pendingSubmission("completed-earlier"));
    const response = await POST(nativeRetryRequest({ name: "Lead", email: "lead@example.test" }));
    expect(response.status).toBe(303);
    expect(db.automationRule.findMany).not.toHaveBeenCalled();
    expect(db.funnelSubmission.findFirst).not.toHaveBeenCalled();
  });
});


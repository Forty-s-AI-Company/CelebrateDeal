import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendTransactionalEmail: vi.fn(),
  writeAuditLog: vi.fn(),
  captureOperationalError: vi.fn(),
  materializeLiveNotificationsForSubmission: vi.fn(),
  db: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    emailDelivery: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    emailSuppression: { findUnique: vi.fn() },
    studentPortalAccessToken: { findFirst: vi.fn() },
    blacklist: { findFirst: vi.fn() },
    liveReminderReconciliationJob: { findFirst: vi.fn() },
    liveNotificationRule: { count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    live: { findFirst: vi.fn() },
    formSubmission: { count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    // F-036: dispatch reads the delivery vendor's suspension before claiming.
    vendor: { findUnique: vi.fn() },
    // A22-02: marketing mail reads the vendor's plan; without one there is no monthly limit.
    vendorSubscription: { findFirst: vi.fn(async () => null) },
  },
}));

vi.mock("@/lib/db", () => ({ getDb: () => mocks.db }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: mocks.writeAuditLog }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));
vi.mock("@/lib/live-notification-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/live-notification-delivery")>()),
  materializeLiveNotificationsForSubmission: mocks.materializeLiveNotificationsForSubmission,
}));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendTransactionalEmail: mocks.sendTransactionalEmail,
}));

import { TransactionalEmailError } from "@/lib/email";
import { protectEmailDeliveryPayload, revealEmailDeliveryPayload } from "@/lib/email-delivery-pii";
import {
  dispatchEmailDelivery,
  ensureFormSubmissionVerificationDelivery,
  ensureLiveReminderDelivery,
  ensurePostLiveFollowupDelivery,
  ensureRegistrationConfirmationDelivery,
  processDueEmailDeliveries,
  processDuePostLiveFollowups,
} from "./email-delivery";

const input = {
  vendorId: "vendor-1",
  vendorName: "測試商家",
  liveId: "live-1",
  liveSlug: "new-product-live",
  liveTitle: "新品直播",
  formSubmissionId: "submission-1",
  recipientName: "王小明",
  recipientEmail: "lead@example.test",
  liveScheduledAt: new Date("2026-08-08T04:00:00.000Z"),
  emailBrand: {
    senderName: "測試品牌",
    supportEmail: "support@example.test",
    contactUrl: "https://example.test/contact",
  },
  template: {
    id: "template-1",
    vendorId: "vendor-1",
    channel: "email",
    trigger: "registration_confirmed",
    subject: "{{name}}，你已報名 {{live_title}}",
    body: "{{vendor_name}} 已收到報名。\n直播入口：{{live_url}}\n退訂：{{unsubscribe_url}}",
    isActive: true,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CSRF_SECRET", "g7-07-email-delivery-test-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  mocks.db.emailSuppression.findUnique.mockResolvedValue(null);
  mocks.db.vendor.findUnique.mockResolvedValue({ suspendedAt: null });
  mocks.db.blacklist.findFirst.mockResolvedValue(null);
  mocks.db.liveNotificationRule.count.mockResolvedValue(0);
  mocks.db.formSubmission.count.mockResolvedValue(0);
  mocks.db.emailDelivery.findFirst.mockResolvedValue(null);
  mocks.db.emailDelivery.updateMany.mockResolvedValue({ count: 1 });
  mocks.db.$transaction.mockImplementation(async (callback: (db: typeof mocks.db) => unknown) => callback(mocks.db));
  // A7-02: the verification enqueue takes a per-mailbox advisory lock and reads the cap.
  mocks.db.$executeRaw.mockResolvedValue(1);
  mocks.db.emailDelivery.findMany.mockResolvedValue([]);
  mocks.writeAuditLog.mockResolvedValue(undefined);
  mocks.materializeLiveNotificationsForSubmission.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function candidate(overrides: Record<string, unknown> = {}) {
  const id = "delivery-1";
  return {
    id,
    vendorId: "vendor-1",
    sourceTemplateId: "template-1",
    sourceLiveId: "live-1",
    sourceFormSubmissionId: "submission-1",
    trigger: "registration_confirmed",
    ...protectEmailDeliveryPayload({
      recipientEmail: "lead@example.test",
      subject: "你已報名新品直播",
      body: "報名成功",
      brand: input.emailBrand,
    }, { vendorId: "vendor-1", deliveryId: id }),
    idempotencyKey: "registration-confirmed/delivery-1",
    status: "queued",
    attemptCount: 0,
    maxAttempts: 5,
    nextAttemptAt: new Date("2026-08-08T00:00:00.000Z"),
    claimedAt: null,
    sentAt: null,
    failedAt: null,
    providerMessageId: null,
    lastErrorCode: null,
    createdAt: new Date("2026-08-08T00:00:00.000Z"),
    updatedAt: new Date("2026-08-08T00:00:00.000Z"),
    ...overrides,
  };
}

function countUnsubscribeUrls(body: string) {
  return body.match(/https:\/\/app\.example\.test\/unsubscribe\?token=eu1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu)?.length ?? 0;
}

describe("email delivery outbox", () => {
  it("queues one encrypted immutable registration snapshot with an unsubscribe URL", async () => {
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
    }));

    const result = await ensureRegistrationConfirmationDelivery(input);
    expect(result).toMatchObject({ status: "queued", deliveryId: expect.stringMatching(/^email_/u) });
    expect(mocks.materializeLiveNotificationsForSubmission).toHaveBeenCalledWith({
      vendorId: "vendor-1",
      liveId: "live-1",
      submissionId: "submission-1",
    });
    const create = mocks.db.emailDelivery.create.mock.calls[0]?.[0];
    expect(create.data).toMatchObject({
      vendorId: "vendor-1",
      sourceTemplateId: "template-1",
      sourceFormSubmissionId: "submission-1",
      status: "queued",
      recipientMaskedEmail: "l***@example.test",
      idempotencyKey: expect.stringMatching(/^registration-confirmed\/email_/u),
    });
    const payload = revealEmailDeliveryPayload(create.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: create.data.id,
    });
    expect(payload).toMatchObject({
      recipientEmail: "lead@example.test",
      subject: "王小明，你已報名 新品直播",
      body: expect.stringContaining("https://app.example.test/unsubscribe?token=eu1."),
      brand: {
        version: 1,
        senderName: "測試品牌",
        replyTo: "support@example.test",
        contactUrl: "https://example.test/contact",
      },
    });
    expect(countUnsubscribeUrls(payload.body)).toBe(1);
    expect(payload.body).toContain("https://app.example.test/live/new-product-live");
    expect(JSON.stringify(create)).not.toContain("lead@example.test");
    expect(JSON.stringify(create)).not.toContain("王小明");
    expect(JSON.stringify(create)).not.toContain("測試品牌");
    expect(JSON.stringify(create)).not.toContain("support@example.test");
    expect(JSON.stringify(create)).not.toContain("https://example.test/contact");
  });

  it("queues an encrypted, idempotent form-submission verification delivery without serializing recipient PII or the token", async () => {
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
    }));
    const verificationInput = {
      vendorId: "vendor-1",
      vendorName: "測試商家",
      liveId: "live-1",
      formSubmissionId: "formsub_0123456789abcdef0123456789abcdef",
      recipientName: "王小明",
      recipientEmail: "lead@example.test",
      verificationVersion: 1,
      verificationExpiresAt: new Date("2026-08-11T00:00:00.000Z"),
      emailBrand: input.emailBrand,
    };

    await expect(ensureFormSubmissionVerificationDelivery(verificationInput)).resolves.toMatchObject({
      status: "queued",
      deliveryId: expect.stringMatching(/^email_[a-f0-9]{32}$/u),
    });

    const create = mocks.db.emailDelivery.create.mock.calls[0]?.[0];
    expect(create.data).toMatchObject({
      vendorId: "vendor-1",
      sourceTemplateId: "system_form_submission_verification_v1",
      sourceLiveId: "live-1",
      sourceFormSubmissionId: verificationInput.formSubmissionId,
      trigger: "form_submission_verification",
      status: "queued",
      idempotencyKey: expect.stringMatching(/^form-submission-verification\/email_[a-f0-9]{32}$/u),
    });
    const payload = revealEmailDeliveryPayload(create.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: create.data.id,
    });
    const token = payload.body.match(/token=(fsv1\.[^\s]+)/u)?.[1];
    expect(payload).toMatchObject({
      recipientEmail: "lead@example.test",
      subject: "請確認 測試商家 的報名 Email",
      body: expect.stringContaining("https://app.example.test/verify-registration?token=fsv1."),
      brand: expect.objectContaining({
        version: 1,
        senderName: "測試品牌",
        replyTo: "support@example.test",
      }),
    });
    expect(token).toMatch(/^fsv1\.[^.]+\.[^.]+\.[^.]+\.[^.]+$/u);
    const serializedCreate = JSON.stringify(create);
    expect(serializedCreate).not.toContain("lead@example.test");
    expect(serializedCreate).not.toContain("王小明");
    expect(serializedCreate).not.toContain(token!);
  });

  it("adds exactly one unsubscribe URL to queued lifecycle payloads when templates omit the variable", async () => {
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));

    const templateWithoutUnsubscribe = (id: string, trigger: string, body: string) => ({
      ...input.template,
      id,
      trigger,
      body,
    });

    await expect(ensureRegistrationConfirmationDelivery({
      ...input,
      template: templateWithoutUnsubscribe("registration-without-unsubscribe", "registration_confirmed", "報名內容"),
    })).resolves.toMatchObject({ status: "queued" });
    const registrationCreate = mocks.db.emailDelivery.create.mock.calls[0]?.[0];
    expect(registrationCreate.data.status).toBe("queued");
    const registrationPayload = revealEmailDeliveryPayload(registrationCreate.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: registrationCreate.data.id,
    });
    expect(countUnsubscribeUrls(registrationPayload.body)).toBe(1);
    expect(registrationPayload.body).toContain("直播入口：https://app.example.test/live/new-product-live");

    const reminderNow = new Date("2026-08-08T00:00:00.000Z");
    await expect(ensureLiveReminderDelivery({
      ...input,
      liveScheduledAt: new Date("2026-08-08T01:00:00.000Z"),
      reminderOffsetMinutes: 60,
      template: templateWithoutUnsubscribe("reminder-without-unsubscribe", "live_reminder", "提醒內容"),
    }, reminderNow)).resolves.toMatchObject({ status: "scheduled" });
    const reminderCreate = mocks.db.emailDelivery.create.mock.calls[1]?.[0];
    expect(reminderCreate.data.status).toBe("queued");
    const reminderPayload = revealEmailDeliveryPayload(reminderCreate.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: reminderCreate.data.id,
    });
    expect(countUnsubscribeUrls(reminderPayload.body)).toBe(1);

    await expect(ensurePostLiveFollowupDelivery({
      ...input,
      template: templateWithoutUnsubscribe("followup-without-unsubscribe", "post_live_followup", "課後內容"),
      rule: {
        id: "rule-without-unsubscribe",
        vendorId: "vendor-1",
        liveId: "live-1",
        trigger: "post_live_followup",
        offsetMinutes: 30,
        isActive: true,
      },
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    }, new Date("2026-08-08T06:00:00.000Z"))).resolves.toMatchObject({ status: "queued" });
    const followupCreate = mocks.db.emailDelivery.create.mock.calls[2]?.[0];
    expect(followupCreate.data.status).toBe("queued");
    const followupPayload = revealEmailDeliveryPayload(followupCreate.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: followupCreate.data.id,
    });
    expect(countUnsubscribeUrls(followupPayload.body)).toBe(1);
  });

  it("schedules an encrypted reminder and gives changed template or title content a new delivery identity", async () => {
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));
    const now = new Date("2026-08-08T00:00:00.000Z");
    const reminderInput = {
      ...input,
      reminderOffsetMinutes: 60,
      template: {
        ...input.template,
        id: "reminder-template-1",
        trigger: "live_reminder",
        subject: "{{live_title}} 將在 {{live_start_at}} 開播",
        body: "{{name}}，{{vendor_name}} 即將開播。\n{{unsubscribe_url}}",
      },
    };

    await expect(ensureLiveReminderDelivery(reminderInput, now)).resolves.toMatchObject({
      status: "scheduled",
      deliveryId: expect.stringMatching(/^email_[a-f0-9]{32}$/u),
      nextAttemptAt: new Date("2026-08-08T03:00:00.000Z"),
    });
    await expect(ensureLiveReminderDelivery({
      ...reminderInput,
      template: {
        ...reminderInput.template,
        body: "{{name}}，直播內容已更新。\n{{unsubscribe_url}}",
      },
    }, now)).resolves.toMatchObject({
      status: "scheduled",
      deliveryId: expect.stringMatching(/^email_[a-f0-9]{32}$/u),
    });
    await expect(ensureLiveReminderDelivery({
      ...reminderInput,
      liveTitle: "新品直播第二場",
    }, now)).resolves.toMatchObject({
      status: "scheduled",
      deliveryId: expect.stringMatching(/^email_[a-f0-9]{32}$/u),
    });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        sourceLiveId: "live-1",
        sourceFormSubmissionId: "submission-1",
        trigger: "live_reminder",
      }),
      data: expect.objectContaining({ status: "superseded", nextAttemptAt: null }),
    }));
    const create = mocks.db.emailDelivery.create.mock.calls[0]?.[0];
    const revisedCreate = mocks.db.emailDelivery.create.mock.calls[1]?.[0];
    const renamedCreate = mocks.db.emailDelivery.create.mock.calls[2]?.[0];
    expect(revisedCreate.data.id).not.toBe(create.data.id);
    expect(renamedCreate.data.id).not.toBe(create.data.id);
    expect(renamedCreate.data.id).not.toBe(revisedCreate.data.id);
    expect(create.data).toMatchObject({
      trigger: "live_reminder",
      sourceTemplateId: "reminder-template-1",
      nextAttemptAt: new Date("2026-08-08T03:00:00.000Z"),
      idempotencyKey: expect.stringMatching(/^live-reminder\/email_/u),
    });
    const payload = revealEmailDeliveryPayload(create.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: create.data.id,
    });
    expect(payload.subject).toContain("新品直播");
    expect(payload.subject).not.toContain("{{live_start_at}}");
    expect(payload.brand).toEqual({
      version: 1,
      senderName: "測試品牌",
      replyTo: "support@example.test",
      contactUrl: "https://example.test/contact",
    });
    expect(JSON.stringify(create)).not.toContain("lead@example.test");
  });

  it("reactivates the current unsent reminder when configuration returns from B to A", async () => {
    const now = new Date("2026-08-08T00:00:00.000Z");
    const updatedAt = new Date("2026-08-08T00:10:00.000Z");
    mocks.db.emailDelivery.create.mockRejectedValue(Object.assign(new Error("duplicate reminder"), { code: "P2002" }));
    mocks.db.emailDelivery.findUnique.mockResolvedValue({
      id: "email_reverted_a",
      status: "superseded",
      nextAttemptAt: null,
      updatedAt,
    });

    await expect(ensureLiveReminderDelivery({
      ...input,
      reminderOffsetMinutes: 60,
      template: {
        ...input.template,
        id: "reminder-template-1",
        trigger: "live_reminder",
      },
    }, now)).resolves.toMatchObject({
      status: "reactivated",
      deliveryId: "email_reverted_a",
      nextAttemptAt: new Date("2026-08-08T03:00:00.000Z"),
    });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: expect.stringMatching(/^email_[a-f0-9]{32}$/u),
        // #670 second review NIT: the compare-and-set is bound to the vendor too.
        vendorId: "vendor-1",
        status: "superseded",
        updatedAt,
      },
      data: {
        // A2-13: the reactivated row carries the content rendered now, not the stored snapshot.
        payloadEncryptedEnvelope: expect.stringMatching(/^v1\./u),
        recipientHash: expect.any(String),
        recipientMaskedEmail: "l***@example.test",
        status: "queued",
        nextAttemptAt: new Date("2026-08-08T03:00:00.000Z"),
        claimedAt: null,
        failedAt: null,
        lastErrorCode: null,
      },
    });
  });

  it("does not reactivate a reminder that has already been sent", async () => {
    const now = new Date("2026-08-08T00:00:00.000Z");
    mocks.db.emailDelivery.create.mockRejectedValue(Object.assign(new Error("duplicate reminder"), { code: "P2002" }));
    mocks.db.emailDelivery.findUnique.mockResolvedValue({
      id: "email_already_sent",
      status: "sent",
      nextAttemptAt: null,
      updatedAt: new Date("2026-08-08T00:10:00.000Z"),
    });

    await expect(ensureLiveReminderDelivery({
      ...input,
      reminderOffsetMinutes: 60,
      template: {
        ...input.template,
        id: "reminder-template-1",
        trigger: "live_reminder",
      },
    }, now)).resolves.toMatchObject({
      status: "duplicate",
      deliveryStatus: "sent",
    });
    expect(mocks.db.emailDelivery.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: expect.any(String), status: "superseded" }),
    }));
  });

  it("does not create a reminder after its reconciliation job loses the current-config guard", async () => {
    const now = new Date("2026-08-08T00:00:00.000Z");
    mocks.db.liveReminderReconciliationJob.findFirst.mockResolvedValue(null);

    await expect(ensureLiveReminderDelivery({
      ...input,
      reminderOffsetMinutes: 60,
      template: {
        ...input.template,
        id: "reminder-template-1",
        trigger: "live_reminder",
      },
    }, now, {
      reconciliationGuard: { jobId: "job-a", configDigest: "digest-a" },
    })).resolves.toEqual({ status: "config_superseded" });
    expect(mocks.db.liveReminderReconciliationJob.findFirst).toHaveBeenCalledWith({
      where: {
        id: "job-a",
        vendorId: "vendor-1",
        liveId: "live-1",
        configDigest: "digest-a",
        lifecycle: "processing",
      },
      select: { id: true },
    });
    expect(mocks.db.emailDelivery.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.emailDelivery.create).not.toHaveBeenCalled();
  });

  it("does not schedule a reminder after the live start time", async () => {
    await expect(ensureLiveReminderDelivery({
      ...input,
      reminderOffsetMinutes: 60,
      template: { ...input.template, trigger: "live_reminder" },
    }, new Date("2026-08-08T04:00:00.000Z"))).resolves.toEqual({ status: "not_scheduled" });
    expect(mocks.db.emailDelivery.create).not.toHaveBeenCalled();
  });

  it("renders {{live_start_at}} from an evergreen override and keeps scheduledAt otherwise", async () => {
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: data.id, status: data.status }));
    const template = { ...input.template, subject: "{{live_title}} 開始時間：{{live_start_at}}" };

    await ensureRegistrationConfirmationDelivery({ ...input, template, liveStartAtText: "依你的觀看時段開始" });
    const evergreen = mocks.db.emailDelivery.create.mock.calls[0]?.[0].data;
    expect(revealEmailDeliveryPayload(evergreen.payloadEncryptedEnvelope, { vendorId: "vendor-1", deliveryId: evergreen.id }).subject)
      .toBe("新品直播 開始時間：依你的觀看時段開始");

    await ensureRegistrationConfirmationDelivery({ ...input, formSubmissionId: "submission-2", template });
    const regular = mocks.db.emailDelivery.create.mock.calls[1]?.[0].data;
    const regularSubject = revealEmailDeliveryPayload(regular.payloadEncryptedEnvelope, { vendorId: "vendor-1", deliveryId: regular.id }).subject;
    // 2026-08-08T04:00Z is 12:00 in Asia/Taipei: the non-evergreen behaviour is unchanged.
    expect(regularSubject).toContain("2026");
    expect(regularSubject).toContain("12:00");
    expect(regularSubject).not.toContain("依你的觀看時段開始");
  });

  it("does not schedule a fixed-time reminder for an active evergreen live", async () => {
    await expect(ensureLiveReminderDelivery({
      ...input,
      reminderOffsetMinutes: 60,
      evergreenActive: true,
      template: { ...input.template, trigger: "live_reminder" },
    }, new Date("2026-08-08T00:00:00.000Z"))).resolves.toEqual({ status: "not_scheduled" });
    expect(mocks.db.emailDelivery.create).not.toHaveBeenCalled();
    expect(mocks.db.emailDelivery.updateMany).not.toHaveBeenCalled();
  });

  it("queues one due post-live follow-up and supersedes only older revisions of the same rule", async () => {
    const template = {
      ...input.template,
      id: "followup-template-1",
      trigger: "post_live_followup",
      subject: "{{name}}，課後資料來了",
    };
    const rule = {
      id: "rule-1",
      vendorId: "vendor-1",
      liveId: "live-1",
      trigger: "post_live_followup",
      offsetMinutes: 30,
      isActive: true,
    };
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));

    await expect(ensurePostLiveFollowupDelivery({
      ...input,
      template,
      rule,
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    }, new Date("2026-08-08T06:00:00.000Z"))).resolves.toMatchObject({
      status: "queued",
      deliveryId: expect.stringMatching(/^email_[a-f0-9]{32}$/u),
    });
    const create = mocks.db.emailDelivery.create.mock.calls[0]?.[0];
    expect(create.data).toMatchObject({
      trigger: "post_live_followup",
      sourceLiveId: "live-1",
      sourceFormSubmissionId: "submission-1",
      idempotencyKey: expect.stringMatching(/^post-live-followup\/rule-1\/email_/u),
    });
    expect(revealEmailDeliveryPayload(create.data.payloadEncryptedEnvelope, {
      vendorId: "vendor-1",
      deliveryId: create.data.id,
    }).brand).toEqual({
      version: 1,
      senderName: "測試品牌",
      replyTo: "support@example.test",
      contactUrl: "https://example.test/contact",
    });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        vendorId: "vendor-1",
        idempotencyKey: { startsWith: "post-live-followup/rule-1/" },
      }),
      data: expect.objectContaining({ status: "superseded" }),
    }));
  });

  it("fails closed for unverified, cross-vendor, or not-yet-due post-live recipients", async () => {
    const base = {
      ...input,
      template: { ...input.template, trigger: "post_live_followup" },
      rule: {
        id: "rule-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        trigger: "post_live_followup",
        offsetMinutes: 30,
        isActive: true,
      },
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    };
    await expect(ensurePostLiveFollowupDelivery({ ...base, verificationStatus: "UNVERIFIED" }, new Date("2026-08-08T06:00:00.000Z")))
      .resolves.toEqual({ status: "not_configured" });
    await expect(ensurePostLiveFollowupDelivery({ ...base, rule: { ...base.rule, vendorId: "vendor-2" } }, new Date("2026-08-08T06:00:00.000Z")))
      .resolves.toEqual({ status: "not_configured" });
    await expect(ensurePostLiveFollowupDelivery(base, new Date("2026-08-08T05:20:00.000Z")))
      .resolves.toEqual({ status: "not_due" });
    // An address the send-time guard cannot normalize is never queued.
    await expect(ensurePostLiveFollowupDelivery({ ...base, recipientEmail: "not-an-email-address" }, new Date("2026-08-08T06:00:00.000Z")))
      .resolves.toEqual({ status: "not_configured" });
    expect(mocks.db.emailDelivery.create).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });

  it("records an active vendor email blacklist as a suppressed follow-up", async () => {
    mocks.db.blacklist.findFirst.mockResolvedValue({ id: "blacklist-1" });
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));
    await expect(ensurePostLiveFollowupDelivery({
      ...input,
      template: { ...input.template, trigger: "post_live_followup" },
      rule: {
        id: "rule-1", vendorId: "vendor-1", liveId: "live-1",
        trigger: "post_live_followup", offsetMinutes: 0, isActive: true,
      },
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    }, new Date("2026-08-08T06:00:00.000Z"))).resolves.toMatchObject({ status: "suppressed" });
    expect(mocks.db.blacklist.findFirst).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        identifierType: "email",
        identifier: "lead@example.test",
        isActive: true,
        unblockedAt: null,
      },
      select: { id: true },
    });
    expect(mocks.db.emailDelivery.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "suppressed",
        nextAttemptAt: null,
        lastErrorCode: "recipient_blacklisted",
      }),
    }));
  });

  it("never creates a second follow-up revision after that rule was sent", async () => {
    mocks.db.emailDelivery.findFirst.mockResolvedValue({ id: "already-sent" });
    await expect(ensurePostLiveFollowupDelivery({
      ...input,
      template: { ...input.template, trigger: "post_live_followup" },
      rule: {
        id: "rule-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        trigger: "post_live_followup",
        offsetMinutes: 0,
        isActive: true,
      },
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    }, new Date("2026-08-08T06:00:00.000Z"))).resolves.toMatchObject({
      status: "already_sent",
      deliveryId: "already-sent",
    });
    // A revision being handed to the provider right now counts as sent.
    expect(mocks.db.emailDelivery.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        idempotencyKey: { startsWith: "post-live-followup/rule-1/" },
        status: { in: ["sent", "delivered", "delivery_delayed", "bounced", "complained", "provider_failed", "provider_suppressed", "sending"] },
      }),
    }));
    expect(mocks.db.emailDelivery.create).not.toHaveBeenCalled();
  });

  describe("post-live follow-up revision that already exists", () => {
    const followupInput = () => ({
      ...input,
      template: { ...input.template, trigger: "post_live_followup" },
      rule: {
        id: "rule-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        trigger: "post_live_followup",
        offsetMinutes: 0,
        isActive: true,
      },
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    });
    const at = new Date("2026-08-08T06:00:00.000Z");
    const updatedAt = new Date("2026-08-08T05:59:00.000Z");
    const isReactivation = (call: unknown[]) => (call[0] as { where?: { status?: unknown } }).where?.status === "superseded";

    beforeEach(() => {
      mocks.db.emailDelivery.create.mockRejectedValue(Object.assign(new Error("duplicate follow-up"), { code: "P2002" }));
    });

    it("returns already_sent from the reactivation path when another revision of the rule was sent", async () => {
      mocks.db.emailDelivery.findFirst
        .mockResolvedValueOnce(null) // create path: nothing sent yet
        .mockResolvedValueOnce({ id: "email_existing", status: "superseded", nextAttemptAt: null, updatedAt })
        .mockResolvedValueOnce({ id: "older-sent" }); // reactivation path: a sibling was sent meanwhile

      await expect(ensurePostLiveFollowupDelivery(followupInput(), at)).resolves.toEqual({
        status: "already_sent",
        deliveryId: "older-sent",
        nextAttemptAt: null,
      });
      expect(mocks.db.emailDelivery.findFirst).toHaveBeenNthCalledWith(3, expect.objectContaining({
        where: expect.objectContaining({
          vendorId: "vendor-1",
          sourceLiveId: "live-1",
          sourceFormSubmissionId: "submission-1",
          trigger: "post_live_followup",
          idempotencyKey: { startsWith: "post-live-followup/rule-1/" },
          // A revision being handed to the provider right now counts as sent.
          status: { in: ["sent", "delivered", "delivery_delayed", "bounced", "complained", "provider_failed", "provider_suppressed", "sending"] },
        }),
      }));
      expect(mocks.db.emailDelivery.updateMany.mock.calls.some(isReactivation)).toBe(false);
    });

    it("reactivates a superseded revision with a fresh payload when nothing under the rule was sent", async () => {
      mocks.db.emailDelivery.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "email_existing", status: "superseded", nextAttemptAt: null, updatedAt })
        .mockResolvedValueOnce(null);

      await expect(ensurePostLiveFollowupDelivery(followupInput(), at)).resolves.toEqual({
        status: "reactivated",
        deliveryId: "email_existing",
        nextAttemptAt: at,
      });
      const reactivation = mocks.db.emailDelivery.updateMany.mock.calls.find(isReactivation)?.[0];
      expect(reactivation.where).toEqual({ id: "email_existing", vendorId: "vendor-1", status: "superseded", updatedAt });
      expect(reactivation.data).toMatchObject({
        status: "queued",
        attemptCount: 0,
        nextAttemptAt: at,
        claimedAt: null,
        failedAt: null,
        lastErrorCode: null,
        payloadEncryptedEnvelope: expect.any(String),
      });
    });

    it("returns a plain duplicate for an existing revision that is not superseded", async () => {
      mocks.db.emailDelivery.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "email_existing", status: "queued", nextAttemptAt: at, updatedAt });

      await expect(ensurePostLiveFollowupDelivery(followupInput(), at)).resolves.toEqual({
        status: "duplicate",
        deliveryId: "email_existing",
        deliveryStatus: "queued",
        nextAttemptAt: at,
      });
      expect(mocks.db.emailDelivery.updateMany.mock.calls.some(isReactivation)).toBe(false);
    });
  });

  it("scans only active rules and same-vendor verified registrations with bounded batches", async () => {
    const template = { ...input.template, id: "followup-template-1", trigger: "post_live_followup" };
    mocks.db.liveNotificationRule.findMany.mockResolvedValue([{
      id: "rule-1",
      vendorId: "vendor-1",
      liveId: "live-1",
      trigger: "post_live_followup",
      offsetMinutes: 0,
      isActive: true,
      updatedAt: new Date(0),
      messageTemplate: template,
      live: {
        id: "live-1",
        slug: "new-product-live",
        title: "新品直播",
        scheduledAt: new Date("2026-08-08T04:00:00.000Z"),
        endedAt: null,
        streamMode: "vod",
        video: { durationSec: 3_600 },
        vendor: { name: "測試商家" },
      },
    }]);
    mocks.db.liveNotificationRule.count.mockResolvedValue(21);
    mocks.db.formSubmission.count.mockResolvedValue(11);
    mocks.db.formSubmission.findMany.mockResolvedValue([{
      id: "submission-1",
      name: "王小明",
      email: "lead@example.test",
      verificationStatus: "VERIFIED",
    }]);
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));

    await expect(processDuePostLiveFollowups({
      now: new Date("2026-08-08T06:00:00.000Z"),
      ruleLimit: 5,
      recipientLimitPerRule: 10,
    })).resolves.toEqual([{ status: "queued" }]);
    expect(mocks.db.liveNotificationRule.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { trigger: "post_live_followup", isActive: true },
      skip: expect.any(Number),
      take: 5,
    }));
    expect(mocks.db.formSubmission.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        liveId: "live-1",
        verificationStatus: "VERIFIED",
        form: { vendorId: "vendor-1" },
      },
      skip: expect.any(Number),
      take: 10,
    }));
  });

  describe("a transient transaction conflict on one recipient", () => {
    function conflictError(kind: "P2034" | "40001" | "40P01") {
      return kind === "P2034"
        ? new Prisma.PrismaClientKnownRequestError("write conflict", { code: "P2034", clientVersion: "test" })
        : new Prisma.PrismaClientKnownRequestError("raw query failed", { code: "P2010", clientVersion: "test", meta: { code: kind } });
    }

    function arrangeTwoRecipients() {
      const template = { ...input.template, id: "followup-template-1", trigger: "post_live_followup" };
      mocks.db.liveNotificationRule.findMany.mockResolvedValue([{
        id: "rule-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        trigger: "post_live_followup",
        offsetMinutes: 0,
        isActive: true,
        updatedAt: new Date(0),
        messageTemplate: template,
        live: {
          id: "live-1",
          slug: "new-product-live",
          title: "新品直播",
          scheduledAt: new Date("2026-08-08T04:00:00.000Z"),
          endedAt: null,
          streamMode: "vod",
          video: { durationSec: 3_600 },
          vendor: { name: "測試商家" },
        },
      }]);
      mocks.db.liveNotificationRule.count.mockResolvedValue(1);
      mocks.db.formSubmission.count.mockResolvedValue(2);
      mocks.db.formSubmission.findMany.mockResolvedValue([
        { id: "submission-1", name: "王小明", email: "lead1@example.test", verificationStatus: "VERIFIED" },
        { id: "submission-2", name: "李小華", email: "lead2@example.test", verificationStatus: "VERIFIED" },
      ]);
      mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        id: data.id,
        status: data.status,
        nextAttemptAt: data.nextAttemptAt,
      }));
    }
    const runOptions = { now: new Date("2026-08-08T06:00:00.000Z"), ruleLimit: 5, recipientLimitPerRule: 10 };

    it.each(["P2034", "40001", "40P01"] as const)("retries %s and queues the follow-up once", async (kind) => {
      arrangeTwoRecipients();
      mocks.db.$transaction.mockRejectedValueOnce(conflictError(kind));
      await expect(processDuePostLiveFollowups(runOptions)).resolves.toEqual([{ status: "queued" }, { status: "queued" }]);
      // 3 transactions: the failed attempt, its retry, and the second recipient.
      expect(mocks.db.$transaction).toHaveBeenCalledTimes(3);
      expect(mocks.db.emailDelivery.create).toHaveBeenCalledTimes(2);
      const ids = mocks.db.emailDelivery.create.mock.calls.map(([args]) => (args as { data: { id: string } }).data.id);
      expect(new Set(ids).size).toBe(2);
      expect(mocks.captureOperationalError).not.toHaveBeenCalled();
    });

    it.each(["P2034", "40001", "40P01"] as const)("records %s as a conflict after the retries and goes on to the next recipient", async (kind) => {
      arrangeTwoRecipients();
      for (let attempt = 0; attempt < 3; attempt += 1) mocks.db.$transaction.mockRejectedValueOnce(conflictError(kind));
      await expect(processDuePostLiveFollowups(runOptions)).resolves.toEqual([{ status: "conflict" }, { status: "queued" }]);
      expect(mocks.db.emailDelivery.create).toHaveBeenCalledTimes(1);
      expect(mocks.captureOperationalError).toHaveBeenCalledTimes(1);
      expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
        source: "post_live_followup",
        operation: "ensure_delivery",
        status: "conflict",
      });
    });

    it("does not swallow an error that is not a transient conflict", async () => {
      arrangeTwoRecipients();
      mocks.db.$transaction.mockRejectedValueOnce(new Error("real bug"));
      await expect(processDuePostLiveFollowups(runOptions)).rejects.toThrow("real bug");
      expect(mocks.db.$transaction).toHaveBeenCalledTimes(1);
    });
  });

  it("records an already-suppressed recipient without scheduling provider work", async () => {
    mocks.db.emailSuppression.findUnique.mockResolvedValue({ id: "suppression-1", resubscribedAt: null });
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: data.id, status: data.status }));

    await expect(ensureRegistrationConfirmationDelivery(input)).resolves.toMatchObject({ status: "suppressed" });
    expect(mocks.db.emailDelivery.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "suppressed", nextAttemptAt: null, lastErrorCode: "recipient_suppressed" }),
    }));
  });

  it("claims and sends a due delivery with the same provider idempotency key", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate());
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "provider-message-1" });

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    expect(mocks.sendTransactionalEmail).toHaveBeenCalledWith({
      to: "lead@example.test",
      subject: "你已報名新品直播",
      text: "報名成功",
      html: "<p>報名成功</p>",
      idempotencyKey: "registration-confirmed/delivery-1",
      brand: {
        version: 1,
        senderName: "測試品牌",
        replyTo: "support@example.test",
        contactUrl: "https://example.test/contact",
      },
    });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "delivery-1", status: "sending", attemptCount: 1 },
      data: expect.objectContaining({ status: "sent", providerMessageId: "provider-message-1" }),
    }));
  });

  it("leaves a suspended vendor's delivery queued without claiming or sending (F-036)", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate());
    mocks.db.vendor.findUnique.mockResolvedValue({ suspendedAt: new Date("2026-11-03T00:00:00.000Z") });

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "vendor_suspended" });
    expect(mocks.db.vendor.findUnique).toHaveBeenCalledWith({ where: { id: "vendor-1" }, select: { suspendedAt: true } });
    expect(mocks.db.emailDelivery.updateMany).not.toHaveBeenCalled();
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("dispatches a legacy envelope without rebuilding brand data from the current vendor", async () => {
    const legacyPayload = protectEmailDeliveryPayload({
      recipientEmail: "lead@example.test",
      subject: "舊通知",
      body: "舊內容",
    }, { vendorId: "vendor-1", deliveryId: "delivery-1" });
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate(legacyPayload));
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "provider-legacy-1" });

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    const providerInput = mocks.sendTransactionalEmail.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(providerInput).toEqual({
      to: "lead@example.test",
      subject: "舊通知",
      text: "舊內容",
      html: "<p>舊內容</p>",
      idempotencyKey: "registration-confirmed/delivery-1",
    });
    expect(providerInput).not.toHaveProperty("brand");
  });

  it("keeps an unchanged current live reminder eligible for provider delivery", async () => {
    const now = new Date("2026-08-09T04:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const liveScheduledAt = new Date("2026-08-10T04:00:00.000Z");
    const reminderTemplate = {
      ...input.template,
      id: "reminder-template-1",
      trigger: "live_reminder",
      subject: "{{live_title}} 即將開始",
      body: "{{name}}，{{vendor_name}} 即將開播。\n{{unsubscribe_url}}",
    };
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));
    const scheduled = await ensureLiveReminderDelivery({
      ...input,
      liveScheduledAt,
      reminderOffsetMinutes: 1440,
      template: reminderTemplate,
    }, now);
    if (!("deliveryId" in scheduled)) throw new Error("Expected a scheduled reminder delivery");
    const createData = mocks.db.emailDelivery.create.mock.calls[0]?.[0].data;

    mocks.db.emailDelivery.updateMany.mockClear();
    mocks.db.emailDelivery.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ ...createData, status: "queued" }));
    mocks.db.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      slug: "new-product-live",
      title: "新品直播",
      status: "scheduled",
      scheduledAt: liveScheduledAt,
      liveReminderOffsetMinutes: 1440,
      liveReminderTemplate: reminderTemplate,
    });
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "provider-live-reminder-1" });

    if (!scheduled.deliveryId) throw new Error("Expected the reminder scheduler to return a delivery ID.");
    await expect(dispatchEmailDelivery(scheduled.deliveryId)).resolves.toEqual({ status: "sent" });
    expect(mocks.sendTransactionalEmail).toHaveBeenCalledTimes(1);
    expect(mocks.db.live.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "live-1", vendorId: "vendor-1" },
      select: expect.objectContaining({ title: true }),
    }));
  });

  it("supersedes a queued reminder once its live became an active evergreen webinar", async () => {
    const now = new Date("2026-08-09T04:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const liveScheduledAt = new Date("2026-08-10T04:00:00.000Z");
    const reminderTemplate = {
      ...input.template,
      id: "reminder-template-1",
      trigger: "live_reminder",
      subject: "{{live_title}} 即將開始",
      body: "{{name}}，{{vendor_name}} 即將開播。\n{{unsubscribe_url}}",
    };
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id, status: data.status, nextAttemptAt: data.nextAttemptAt,
    }));
    const scheduled = await ensureLiveReminderDelivery({ ...input, liveScheduledAt, reminderOffsetMinutes: 1440, template: reminderTemplate }, now);
    if (!("deliveryId" in scheduled) || !scheduled.deliveryId) throw new Error("Expected a scheduled reminder delivery");
    const createData = mocks.db.emailDelivery.create.mock.calls[0]?.[0].data;
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ ...createData, status: "queued" }));
    mocks.db.live.findFirst.mockResolvedValue({
      id: "live-1", vendorId: "vendor-1", slug: "new-product-live", title: "新品直播", status: "scheduled",
      scheduledAt: liveScheduledAt, liveReminderOffsetMinutes: 1440, liveReminderTemplate: reminderTemplate,
      isEvergreen: true, streamMode: "vod", evergreenScheduleMode: "just_in_time", evergreenIntervalMinutes: 15,
      evergreenDailyTimes: [], evergreenSessionStartAt: null, video: { durationSec: 1_800 },
    });

    await expect(dispatchEmailDelivery(scheduled.deliveryId)).resolves.toEqual({ status: "superseded" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(mocks.db.live.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ isEvergreen: true, evergreenScheduleMode: true, video: { select: { durationSec: true } } }),
    }));
  });

  it("supersedes a claimed reminder when the live configuration no longer matches before provider send", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({
      trigger: "live_reminder",
      idempotencyKey: "live-reminder/delivery-1",
    }));
    mocks.db.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      title: "新品直播",
      status: "scheduled",
      scheduledAt: new Date(Date.now() + 3_600_000),
      liveReminderOffsetMinutes: 60,
      liveReminderTemplate: {
        id: "template-1",
        vendorId: "vendor-1",
        channel: "email",
        trigger: "live_reminder",
        subject: "Changed reminder {{live_title}}",
        body: "Changed body {{unsubscribe_url}}",
        isActive: true,
      },
    });

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "superseded" });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith({
      where: { id: "delivery-1", status: "sending", attemptCount: 1 },
      data: {
        status: "superseded",
        nextAttemptAt: null,
        claimedAt: null,
        lastErrorCode: "config_superseded",
      },
    });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("supersedes a stale canonical before snapshot before provider send", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({
      trigger: "before_live",
      idempotencyKey: "live-notification/before-live/rule-1/delivery-1",
    }));
    mocks.db.live.findFirst.mockResolvedValue(null);
    mocks.db.liveNotificationRule.findFirst.mockResolvedValue(null);
    mocks.db.formSubmission.findFirst.mockResolvedValue(null);

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "superseded" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("supersedes a stale post-live snapshot before provider send", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({
      trigger: "post_live_followup",
      idempotencyKey: "post-live-followup/rule-1/delivery-1",
    }));
    mocks.db.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      title: "新品直播",
      scheduledAt: new Date("2026-08-08T04:00:00.000Z"),
      endedAt: null,
      streamMode: "vod",
      video: { durationSec: 3_600 },
      notificationRules: [{
        id: "rule-1",
        vendorId: "vendor-1",
        liveId: "live-1",
        trigger: "post_live_followup",
        offsetMinutes: 0,
        isActive: true,
        messageTemplate: {
          id: "template-1",
          vendorId: "vendor-1",
          channel: "email",
          trigger: "post_live_followup",
          subject: "已修改的課後主旨",
          body: "已修改的內容",
          isActive: true,
        },
      }],
    });
    mocks.db.formSubmission.findFirst.mockResolvedValue({ id: "submission-1", email: "lead@example.test" });

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "superseded" });
    expect(mocks.db.formSubmission.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "submission-1",
        liveId: "live-1",
        verificationStatus: "VERIFIED",
        form: { vendorId: "vendor-1" },
      }),
    }));
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("stops a current follow-up when the recipient is blacklisted after it was queued", async () => {
    const now = new Date("2026-08-08T06:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const template = {
      ...input.template,
      id: "followup-template-1",
      trigger: "post_live_followup",
      subject: "{{name}}，課後資料",
    };
    const rule = {
      id: "rule-1", vendorId: "vendor-1", liveId: "live-1",
      trigger: "post_live_followup", offsetMinutes: 0, isActive: true,
    };
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: data.id,
      status: data.status,
      nextAttemptAt: data.nextAttemptAt,
    }));
    const queued = await ensurePostLiveFollowupDelivery({
      ...input,
      template,
      rule,
      streamMode: "vod",
      endedAt: null,
      videoDurationSec: 3_600,
      verificationStatus: "VERIFIED",
    }, now);
    if (!("deliveryId" in queued) || !queued.deliveryId) throw new Error("Expected a queued follow-up");
    const createData = mocks.db.emailDelivery.create.mock.calls[0]?.[0].data;

    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ ...createData, status: "queued" }));
    mocks.db.live.findFirst.mockResolvedValue({
      id: "live-1",
      vendorId: "vendor-1",
      title: "新品直播",
      scheduledAt: input.liveScheduledAt,
      endedAt: null,
      streamMode: "vod",
      video: { durationSec: 3_600 },
      notificationRules: [{ ...rule, messageTemplate: template }],
    });
    mocks.db.formSubmission.findFirst.mockResolvedValue({ id: "submission-1", email: "lead@example.test" });
    mocks.db.blacklist.findFirst.mockResolvedValue({ id: "blacklist-1" });

    await expect(dispatchEmailDelivery(queued.deliveryId)).resolves.toEqual({ status: "superseded" });
    expect(mocks.db.blacklist.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ identifier: "lead@example.test", vendorId: "vendor-1" }),
    }));
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it.each(["valid", "expired", "new-version"])("keeps marketing opt-out separate from %s registration verification", async (state) => {
    mocks.db.emailSuppression.findUnique.mockResolvedValue({ resubscribedAt: null });
    mocks.db.emailDelivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => data);
    // A7-02: the enqueue now looks for an existing row first; none exists yet.
    mocks.db.emailDelivery.findUnique.mockResolvedValueOnce(null);
    const expiresAt = new Date(Date.now() + 60_000);
    const queued = await ensureFormSubmissionVerificationDelivery({
      ...input, verificationVersion: 1, verificationExpiresAt: expiresAt,
    });
    expect(queued.status).toBe("queued");
    const delivery = mocks.db.emailDelivery.create.mock.calls[0][0].data;
    expect(delivery).toMatchObject({ status: "queued", nextAttemptAt: expect.any(Date), lastErrorCode: null });
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ ...delivery }));
    mocks.db.formSubmission.findFirst.mockResolvedValue({
      id: input.formSubmissionId, verificationStatus: "UNVERIFIED",
      verificationVersion: state === "new-version" ? 2 : 1,
      verificationExpiresAt: state === "expired" ? new Date(Date.now() - 1_000) : expiresAt,
    });
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "synthetic-verification-message" });
    await expect(dispatchEmailDelivery(delivery.id)).resolves.toEqual({ status: state === "valid" ? "sent" : "superseded" });
    expect(mocks.sendTransactionalEmail).toHaveBeenCalledTimes(state === "valid" ? 1 : 0);
  });

  it("supersedes an expired verification delivery before decrypting or calling the provider", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({
      trigger: "form_submission_verification",
      id: "email_0123456789abcdef0123456789abcdef",
      sourceLiveId: null,
      sourceFormSubmissionId: "submission-1",
      idempotencyKey: "form-submission-verification/email_0123456789abcdef0123456789abcdef",
    }));
    mocks.db.formSubmission.findFirst.mockResolvedValue({
      id: "submission-1",
      verificationStatus: "UNVERIFIED",
      verificationVersion: 1,
      verificationExpiresAt: new Date(Date.now() - 1_000),
    });

    await expect(dispatchEmailDelivery("email_0123456789abcdef0123456789abcdef")).resolves.toEqual({ status: "superseded" });
    expect(mocks.db.formSubmission.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "submission-1", form: { vendorId: "vendor-1" } },
    }));
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "superseded", lastErrorCode: "verification_superseded" }),
    }));
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("retries a bounded network failure but exhausts a permanent provider rejection", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate());
    mocks.sendTransactionalEmail.mockRejectedValueOnce(new TransactionalEmailError("network"));
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "failed", errorCode: "network" });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "failed", nextAttemptAt: expect.any(Date), lastErrorCode: "network" }),
    }));

    vi.clearAllMocks();
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate());
    mocks.db.emailDelivery.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.emailSuppression.findUnique.mockResolvedValue(null);
    mocks.sendTransactionalEmail.mockRejectedValueOnce(new TransactionalEmailError("provider_rejected", 422));
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "exhausted", errorCode: "provider_rejected" });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "exhausted", nextAttemptAt: null, lastErrorCode: "provider_rejected" }),
    }));
  });

  it("rechecks suppression after claiming and never calls the provider", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate());
    mocks.db.emailSuppression.findUnique.mockResolvedValue({ resubscribedAt: null });

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "suppressed" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("keeps a sent delivery successful when audit persistence is unavailable", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate());
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "provider-message-1" });
    mocks.writeAuditLog.mockRejectedValue(new Error("audit unavailable"));

    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    expect(mocks.captureOperationalError).toHaveBeenCalledWith(expect.any(Error), {
      source: "email_delivery",
      operation: "audit",
      status: "sent",
    });
  });

  it("recovers a stale lease without retrying the same in-flight claim", async () => {
    mocks.db.emailDelivery.findMany
      .mockResolvedValueOnce([candidate({ status: "sending", attemptCount: 1, claimedAt: new Date(0) })])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await expect(processDueEmailDeliveries()).resolves.toEqual([{ deliveryId: "delivery-1", status: "recovered" }]);
    // F-3 sequence and F-4 delayed automation e-mails, and their stale leases, are left to processDueSequenceEmailDeliveries.
    const timeBound = { notIn: ["sequence_email", "automation_step"] };
    expect(mocks.db.emailDelivery.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: expect.objectContaining({ status: "sending", trigger: timeBound }) }));
    // WO-B10, A22-02: fresh due mail first, then the backlog of the daily and monthly limits, both of this pass's triggers.
    expect(mocks.db.emailDelivery.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { AND: [expect.objectContaining({ trigger: timeBound }), expect.objectContaining({ OR: expect.any(Array) })] } }));
    expect(mocks.db.emailDelivery.findMany).toHaveBeenNthCalledWith(3, expect.objectContaining({ where: { AND: [expect.objectContaining({ trigger: timeBound }), { OR: [{ lastErrorCode: { startsWith: "daily_limit_deferred" } }, { lastErrorCode: { startsWith: "monthly_limit_deferred" } }, { lastErrorCode: { startsWith: "monthly_limit_resumed" } }] }] } }));
    expect(mocks.db.emailDelivery.findMany).toHaveBeenCalledTimes(3);
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });
});


describe("automation e-mail send-time checks (F-4)", () => {
  const automation = () => candidate({ trigger: "automation", idempotencyKey: "automation-email:log-1:0" });
  it("suppresses a queued automation e-mail whose recipient this vendor has since blacklisted", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(automation());
    mocks.db.blacklist.findFirst.mockResolvedValue({ id: "blacklist-1" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "suppressed" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(mocks.db.blacklist.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", identifierType: "email", identifier: "lead@example.test", isActive: true, unblockedAt: null },
      select: { id: true },
    });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "suppressed", lastErrorCode: "recipient_blacklisted" }) }));
  });
  it("suppresses a queued automation e-mail to a recipient who unsubscribed, including by a merchant-list request", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(automation());
    mocks.db.emailSuppression.findUnique.mockResolvedValue({ resubscribedAt: null, reason: "recipient_request" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "suppressed" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "suppressed", lastErrorCode: "recipient_suppressed" }) }));
  });
  it("sends an automation e-mail to a recipient on neither list", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(automation());
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "synthetic-message" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    expect(mocks.db.blacklist.findFirst).toHaveBeenCalledOnce();
    expect(mocks.sendTransactionalEmail).toHaveBeenCalledOnce();
  });
});

describe("student portal login delivery", () => {
  const idempotencyKey = `student-portal:${"ab".repeat(32)}`;
  it("delivers an explicitly requested valid login despite marketing suppression", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ trigger: "student_portal_magic_link", idempotencyKey }));
    mocks.db.emailSuppression.findUnique.mockResolvedValue({ resubscribedAt: null });
    mocks.db.studentPortalAccessToken.findFirst.mockResolvedValue({ id: "portal-token-1" });
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "synthetic-message" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    expect(mocks.sendTransactionalEmail).toHaveBeenCalledOnce();
    expect(mocks.db.studentPortalAccessToken.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", tokenHash: Buffer.from("ab".repeat(32), "hex").toString("base64url"), purpose: "magic_link", consumedAt: null, issuedAt: { lte: expect.any(Date) }, expiresAt: { gt: expect.any(Date) } }, select: { id: true },
    });
  });
  it("still sends a link issued up to the clock skew ahead of the dispatching server, never one past expiry", async () => {
    const now = new Date("2026-11-17T08:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ trigger: "student_portal_magic_link", idempotencyKey }));
    mocks.db.studentPortalAccessToken.findFirst.mockResolvedValue({ id: "portal-token-1" });
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "synthetic-message" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    const where = mocks.db.studentPortalAccessToken.findFirst.mock.calls[0]?.[0]?.where as { issuedAt: { lte: Date }; expiresAt: { gt: Date } };
    // Expiry is checked against the send-time clock exactly; only the issue time gets the 60 s skew.
    expect(where.expiresAt.gt).toEqual(now);
    expect(where.issuedAt.lte).toEqual(new Date(now.getTime() + 60_000));
  });
  it("does not send an expired, consumed, foreign or missing portal capability", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ trigger: "student_portal_magic_link", idempotencyKey }));
    mocks.db.studentPortalAccessToken.findFirst.mockResolvedValue(null);
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "superseded" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastErrorCode: "verification_superseded" }) }));
  });
  it("suppresses a still-valid sign-in link whose recipient the vendor has since blacklisted", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ trigger: "student_portal_magic_link", idempotencyKey }));
    mocks.db.studentPortalAccessToken.findFirst.mockResolvedValue({ id: "portal-token-1" });
    mocks.db.blacklist.findFirst.mockResolvedValue({ id: "blacklist-1" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "suppressed" });
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(mocks.db.blacklist.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", identifierType: "email", identifier: "lead@example.test", isActive: true, unblockedAt: null },
      select: { id: true },
    });
    expect(mocks.db.emailDelivery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "suppressed", lastErrorCode: "recipient_blacklisted" }) }));
  });
  it("still sends a requested sign-in link to an address that is not blacklisted", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ trigger: "student_portal_magic_link", idempotencyKey }));
    mocks.db.studentPortalAccessToken.findFirst.mockResolvedValue({ id: "portal-token-1" });
    mocks.sendTransactionalEmail.mockResolvedValue({ id: "synthetic-message" });
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "sent" });
    expect(mocks.db.blacklist.findFirst).toHaveBeenCalledOnce();
    expect(mocks.sendTransactionalEmail).toHaveBeenCalledOnce();
  });
  it("rejects malformed portal identity before database lookup or provider send", async () => {
    mocks.db.emailDelivery.findUnique.mockResolvedValue(candidate({ trigger: "student_portal_magic_link", idempotencyKey: "student-portal:invalid" }));
    await expect(dispatchEmailDelivery("delivery-1")).resolves.toEqual({ status: "superseded" });
    expect(mocks.db.studentPortalAccessToken.findFirst).not.toHaveBeenCalled();
    expect(mocks.sendTransactionalEmail).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A synthetic provider: no e-mail ever leaves the test.
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendTransactionalEmail: provider.send,
}));

import { getDb } from "@/lib/db";
import { dispatchEmailDelivery, ensureFormSubmissionVerificationDelivery } from "@/lib/email-delivery";
import { createEmailRecipientHash, createPlatformRecipientHash } from "@/lib/email-delivery-pii";
import {
  REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT,
  REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
} from "@/lib/email-delivery-limits";
import { loadEmailDeliverySearchResult, releaseRecipientLimitedVerification } from "@/lib/email-delivery-operations";

/**
 * A7-02 review M-1 (C): a vendor's owner or admin resends, once, a
 * verification e-mail the per-mailbox cap held back. The session role and
 * CSRF are checked by the server action (its own unit test); this covers the
 * tenant binding, the once-only rule, the suppression list and the audit row.
 */
const createdVendorIds: string[] = [];
const auditTargets: string[] = [];
const HOUR = 60 * 60_000;

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "a7-02-release-disposable-db-secret-longer-than-32-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://a7-02.example.test");
  provider.send.mockReset();
  provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => ({ id: `synthetic-${input.idempotencyKey ?? "none"}` }));
});

afterEach(async () => {
  // The audit log keeps its rows when a vendor is deleted (SetNull): remove them first.
  await getDb().auditLog.deleteMany({ where: { targetId: { in: auditTargets.splice(0) } } });
  await getDb().vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
  vi.unstubAllEnvs();
});

function unique() {
  return `${Date.now()}${Math.random().toString(36).slice(2, 10)}`;
}

async function createVendor() {
  const suffix = unique();
  const vendor = await getDb().vendor.create({
    data: { name: `A7-02 Release ${suffix}`, slug: `a7-02-release-${suffix}`, email: `a7-02-release-${suffix}@example.test`, passwordHash: "disposable-test-only" },
  });
  createdVendorIds.push(vendor.id);
  return vendor;
}

function verification(vendor: { id: string; name: string }, submissionId: string, recipientEmail: string) {
  return {
    vendorId: vendor.id,
    vendorName: vendor.name,
    liveId: null,
    formSubmissionId: submissionId,
    recipientName: "Synthetic Lead",
    recipientEmail,
    verificationVersion: 1,
    verificationExpiresAt: new Date(Date.now() + 48 * HOUR),
  };
}

/** A pending registration whose verification e-mail the cap held back. */
async function heldBackVerification(options: { expired?: boolean } = {}) {
  const vendor = await createVendor();
  const mailbox = `held-${unique()}@example.test`;
  for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
    await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_fill_${unique()}`, mailbox));
  }
  const form = await getDb().registrationForm.create({ data: { vendorId: vendor.id, name: "Synthetic", slug: `a7-02-release-${unique()}`, headline: "Synthetic", fields: [] } });
  const submissionId = `formsub_release_${unique()}`;
  await getDb().formSubmission.create({
    data: {
      id: submissionId,
      formId: form.id,
      name: "Synthetic",
      email: mailbox,
      verificationStatus: "UNVERIFIED",
      verificationVersion: 1,
      verificationExpiresAt: new Date(Date.now() + (options.expired ? -HOUR : 48 * HOUR)),
    },
  });
  const held = await ensureFormSubmissionVerificationDelivery(verification(vendor, submissionId, mailbox));
  expect(held.status).toBe("recipient_limited");
  auditTargets.push(held.deliveryId);
  return { vendor, mailbox, deliveryId: held.deliveryId };
}

function release(vendorId: string, deliveryId: string, actorId = "member_owner") {
  return releaseRecipientLimitedVerification({ vendorId, deliveryId, actorId, actorLabel: "owner", ipAddress: "127.0.0.1", userAgent: "synthetic" });
}

describe("one-time resend of a held-back verification e-mail (A7-02 review M-1 C)", () => {
  it("offers it in the delivery log, queues it once with an audit row without the address, and the job sends it", async () => {
    const { vendor, mailbox, deliveryId } = await heldBackVerification();
    const before = await loadEmailDeliverySearchResult(vendor.id, { query: deliveryId, status: "ALL", trigger: "ALL", page: 1 });
    expect(before.items).toEqual([expect.objectContaining({ id: deliveryId, canRetry: false, canReleaseRecipientLimit: true })]);

    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "released" });
    const row = await getDb().emailDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
      select: { status: true, lastErrorCode: true, manualRetryCount: true, lastManualRetryAt: true, platformRecipientHash: true },
    });
    expect(row).toMatchObject({ status: "queued", lastErrorCode: null, manualRetryCount: 1, platformRecipientHash: createPlatformRecipientHash(mailbox) });
    expect(row.lastManualRetryAt).toBeInstanceOf(Date);

    const audit = await getDb().auditLog.findMany({ where: { targetId: deliveryId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      vendorId: vendor.id,
      actorId: "member_owner",
      action: "email_delivery_recipient_limit_released",
      targetType: "EmailDelivery",
      before: { status: "suppressed", errorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE },
    });
    const [local] = mailbox.split("@");
    expect(JSON.stringify(audit[0])).not.toContain(local);

    // Only once: the row no longer qualifies, by the log or by a second click.
    const after = await loadEmailDeliverySearchResult(vendor.id, { query: deliveryId, status: "ALL", trigger: "ALL", page: 1 });
    expect(after.items[0]).toMatchObject({ canReleaseRecipientLimit: false });
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "ineligible" });

    await expect(dispatchEmailDelivery(deliveryId)).resolves.toMatchObject({ status: "sent" });
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it("lets two concurrent clicks resend it once", async () => {
    const { vendor, deliveryId } = await heldBackVerification();
    const results = await Promise.all([release(vendor.id, deliveryId), release(vendor.id, deliveryId), release(vendor.id, deliveryId)]);
    expect(results.filter((result) => result.status === "released")).toHaveLength(1);
    expect(await getDb().auditLog.count({ where: { targetId: deliveryId, action: "email_delivery_recipient_limit_released" } })).toBe(1);
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { manualRetryCount: true } })).toEqual({ manualRetryCount: 1 });
  });

  it("never resends another vendor's row", async () => {
    const { deliveryId } = await heldBackVerification();
    const other = await createVendor();
    await expect(release(other.id, deliveryId)).resolves.toEqual({ status: "missing" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { status: true, manualRetryCount: true } }))
      .toEqual({ status: "suppressed", manualRetryCount: 0 });
    expect(await getDb().auditLog.count({ where: { targetId: deliveryId } })).toBe(0);
  });

  it.each(["bounce", "complaint"])("never resends to an address with a %s suppression, but an unsubscribe does not stop it", async (reason) => {
    const { vendor, mailbox, deliveryId } = await heldBackVerification();
    const suppression = await getDb().emailSuppression.create({
      data: { vendorId: vendor.id, recipientHash: createEmailRecipientHash(mailbox, vendor.id), recipientMaskedEmail: "h***@example.test", reason, source: "provider_webhook" },
    });
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "recipient_suppressed" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { status: true, manualRetryCount: true } }))
      .toEqual({ status: "suppressed", manualRetryCount: 0 });

    // A verification e-mail ignores a merchant-list unsubscribe (isSuppressionExempt).
    await getDb().emailSuppression.update({ where: { id: suppression.id }, data: { reason: "recipient_request" } });
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "released" });
  });

  it("stops a held-back e-mail whose registration link has expired instead of resending it", async () => {
    const { vendor, deliveryId } = await heldBackVerification({ expired: true });
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "stale" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { status: true, lastErrorCode: true } }))
      .toEqual({ status: "superseded", lastErrorCode: "verification_superseded" });
    expect(await getDb().auditLog.count({ where: { targetId: deliveryId, action: "email_delivery_retry_rejected_stale" } })).toBe(1);
  });

  it("never touches a row the cap did not hold back", async () => {
    const vendor = await createVendor();
    const queued = await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_plain_${unique()}`, `plain-${unique()}@example.test`));
    expect(queued.status).toBe("queued");
    await expect(release(vendor.id, queued.deliveryId)).resolves.toEqual({ status: "ineligible" });
  });
});

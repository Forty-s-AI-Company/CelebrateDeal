import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A synthetic provider: no e-mail ever leaves the test.
const provider = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendTransactionalEmail: provider.send,
}));

import { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";
import { dispatchEmailDelivery, ensureFormSubmissionVerificationDelivery } from "@/lib/email-delivery";
import { createEmailRecipientHash, createPlatformRecipientHash } from "@/lib/email-delivery-pii";
import {
  RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY,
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

/** A pending registration of `email` whose verification e-mail the cap holds back. */
async function heldRow(vendor: { id: string; name: string }, email: string, options: { expired?: boolean } = {}) {
  const form = await getDb().registrationForm.create({ data: { vendorId: vendor.id, name: "Synthetic", slug: `a7-02-release-${unique()}`, headline: "Synthetic", fields: [] } });
  const submissionId = `formsub_release_${unique()}`;
  await getDb().formSubmission.create({
    data: {
      id: submissionId,
      formId: form.id,
      name: "Synthetic",
      email,
      verificationStatus: "UNVERIFIED",
      verificationVersion: 1,
      verificationExpiresAt: new Date(Date.now() + (options.expired ? -HOUR : 48 * HOUR)),
    },
  });
  const held = await ensureFormSubmissionVerificationDelivery(verification(vendor, submissionId, email));
  expect(held.status).toBe("recipient_limited");
  auditTargets.push(held.deliveryId);
  return held.deliveryId;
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

function release(vendorId: string, deliveryId: string, actorId = "member_owner", now?: Date) {
  return releaseRecipientLimitedVerification({ vendorId, deliveryId, actorId, actorLabel: "owner", ipAddress: "127.0.0.1", userAgent: "synthetic", now });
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

  it("resends to one mailbox at most once a day per vendor, whatever spelling each row has (recheck R-1)", async () => {
    const { vendor, mailbox, deliveryId } = await heldBackVerification();
    // More registrations of the same mailbox with +tag spellings: each a new row the cap holds back.
    const tagged = [
      await heldRow(vendor, mailbox.replace("@", "+1@")),
      await heldRow(vendor, mailbox.replace("@", "+2@").toUpperCase()),
    ];
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "released" });
    for (const id of tagged) {
      await expect(release(vendor.id, id)).resolves.toEqual({ status: "recipient_release_limited" });
      expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id }, select: { status: true, manualRetryCount: true } }))
        .toEqual({ status: "suppressed", manualRetryCount: 0 });
    }
    expect(await getDb().auditLog.count({ where: { targetId: { in: tagged } } })).toBe(0);
    // A day after the resend the vendor may resend to that mailbox again.
    await expect(release(vendor.id, tagged[0]!, "member_owner", new Date(Date.now() + 24 * HOUR + 60_000)))
      .resolves.toEqual({ status: "released" });
  });

  it("caps a vendor's resends in any 24 hours, and another vendor keeps its own count (recheck R-1)", async () => {
    const { vendor, deliveryId } = await heldBackVerification();
    // The vendor already resent the daily total to other mailboxes (simulated
    // as resent rows: hash, manualRetryCount > 0, createdAt within the day).
    const resent = [];
    for (let index = 0; index < RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY; index += 1) {
      resent.push((await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_total_${unique()}`, `total-${index}-${unique()}@example.test`))).deliveryId);
    }
    await getDb().emailDelivery.updateMany({ where: { id: { in: resent } }, data: { manualRetryCount: 1 } });
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "vendor_release_limited" });
    expect(await getDb().emailDelivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { status: true } })).toEqual({ status: "suppressed" });

    // Another vendor's resends are counted separately.
    const other = await heldBackVerification();
    await expect(release(other.vendor.id, other.deliveryId)).resolves.toEqual({ status: "released" });
  });

  it("never lets concurrent resends to different mailboxes exceed the vendor's daily total (recheck2)", async () => {
    const vendor = await createVendor();
    const room = 2;
    // Earlier resends to other mailboxes leave room for two more today.
    const resent = [];
    for (let index = 0; index < RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY - room; index += 1) {
      resent.push((await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_race_prev_${unique()}`, `race-prev-${index}-${unique()}@example.test`))).deliveryId);
    }
    await getDb().emailDelivery.updateMany({ where: { id: { in: resent } }, data: { manualRetryCount: 1 } });
    // Five held-back e-mails, each to its own mailbox.
    const held = [];
    for (let mailboxIndex = 0; mailboxIndex < 5; mailboxIndex += 1) {
      const mailbox = `race-${mailboxIndex}-${unique()}@example.test`;
      for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
        await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_race_fill_${unique()}`, mailbox));
      }
      held.push(await heldRow(vendor, mailbox));
    }

    const results = await Promise.all(held.map((id) => release(vendor.id, id)));
    expect(results.filter((result) => result.status === "released")).toHaveLength(room);
    expect(results.filter((result) => result.status === "vendor_release_limited")).toHaveLength(held.length - room);
    expect(await getDb().emailDelivery.count({ where: { vendorId: vendor.id, manualRetryCount: { gt: 0 } } })).toBe(RECIPIENT_LIMIT_RELEASES_PER_VENDOR_DAILY);
  });

  it("lets each vendor resend once to the same mailbox (recheck R-1)", async () => {
    const { vendor, mailbox, deliveryId } = await heldBackVerification();
    const other = await createVendor();
    // The other vendor's first e-mail goes out (its daily guarantee); its second is held back.
    await expect(ensureFormSubmissionVerificationDelivery(verification(other, `formsub_other_${unique()}`, mailbox))).resolves.toMatchObject({ status: "queued" });
    const otherHeld = await heldRow(other, mailbox.replace("@", "+other@"));
    await expect(release(vendor.id, deliveryId)).resolves.toEqual({ status: "released" });
    await expect(release(other.id, otherHeld)).resolves.toEqual({ status: "released" });
  });

  it("reads a vendor's earlier resend to the mailbox through the partial index (recheck R-1)", async () => {
    const vendor = await createVendor();
    for (let index = 0; index < 30; index += 1) {
      await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_rplan_${unique()}`, `rplan-${index}-${unique()}@example.test`));
    }
    await getDb().$executeRawUnsafe(`ANALYZE "EmailDelivery"`);
    const hash = createPlatformRecipientHash(`rplan-target-${unique()}@example.test`);
    const plan = await getDb().$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      return tx.$queryRaw<Array<{ "QUERY PLAN": string }>>(Prisma.sql`
        EXPLAIN SELECT "id" FROM "EmailDelivery"
        WHERE "platformRecipientHash" = ${hash} AND "vendorId" = ${vendor.id} AND "manualRetryCount" > 0
          AND "createdAt" > ${new Date(Date.now() - 24 * HOUR)}
        LIMIT 1`);
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("EmailDelivery_platformRecipientHash_createdAt_idx");
  });

  it("never touches a row the cap did not hold back", async () => {
    const vendor = await createVendor();
    const queued = await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_plain_${unique()}`, `plain-${unique()}@example.test`));
    expect(queued.status).toBe("queued");
    await expect(release(vendor.id, queued.deliveryId)).resolves.toEqual({ status: "ineligible" });
  });
});

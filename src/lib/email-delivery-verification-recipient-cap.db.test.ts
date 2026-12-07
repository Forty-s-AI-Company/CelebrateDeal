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
import { createPlatformRecipientHash } from "@/lib/email-delivery-pii";
import {
  REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT,
  REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT,
  REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE,
} from "@/lib/email-delivery-limits";
import { describeEmailDeliveryReason } from "@/lib/email-delivery-error-reasons";

/**
 * A7-02 (SEC-09): registration verification e-mails per mailbox, across every
 * vendor. Each test uses its own synthetic mailbox, so tests (and other test
 * files) never share a count.
 */
const createdVendorIds: string[] = [];
const HOUR = 60 * 60_000;

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "a7-02-disposable-db-secret-longer-than-thirty-two-bytes");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://a7-02.example.test");
  provider.send.mockReset();
  provider.send.mockImplementation(async (input: { idempotencyKey?: string }) => ({ id: `synthetic-${input.idempotencyKey ?? "none"}` }));
});

afterEach(async () => {
  await getDb().vendor.deleteMany({ where: { id: { in: createdVendorIds.splice(0) } } });
  vi.unstubAllEnvs();
});

function unique() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function createVendor() {
  const suffix = unique();
  const vendor = await getDb().vendor.create({
    data: { name: `A7-02 Vendor ${suffix}`, slug: `a7-02-${suffix}`, email: `a7-02-${suffix}@example.test`, passwordHash: "disposable-test-only" },
  });
  createdVendorIds.push(vendor.id);
  return vendor;
}

function verification(vendor: { id: string; name: string }, submissionId: string, recipientEmail: string, version = 1) {
  return {
    vendorId: vendor.id,
    vendorName: vendor.name,
    liveId: null,
    formSubmissionId: submissionId,
    recipientName: "Synthetic Lead",
    recipientEmail,
    verificationVersion: version,
    verificationExpiresAt: new Date(Date.now() + 48 * HOUR),
  };
}

describe("registration verification e-mails per mailbox (A7-02)", () => {
  it("queues the hourly limit across vendors, then records the next one as held back without the hash", async () => {
    const [a, b] = [await createVendor(), await createVendor()];
    const mailbox = `victim-${unique()}@example.test`;
    const now = new Date();
    const results = [];
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT + 1; index += 1) {
      // Alternate vendors and spell the address differently: one mailbox, one cap.
      const vendor = index % 2 === 0 ? a : b;
      const spelling = index % 3 === 0 ? mailbox.toUpperCase() : index % 3 === 1 ? mailbox.replace("@", `+tag${index}@`) : ` ${mailbox} `;
      results.push(await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_cap_${index}`, spelling), new Date(now.getTime() + index)));
    }
    expect(results.map((result) => result.status)).toEqual([
      ...Array(REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT).fill("queued"),
      "recipient_limited",
    ]);
    const rows = await getDb().emailDelivery.findMany({
      where: { vendorId: { in: [a.id, b.id] } },
      orderBy: { createdAt: "asc" },
      select: { status: true, lastErrorCode: true, nextAttemptAt: true, platformRecipientHash: true },
    });
    const hash = createPlatformRecipientHash(mailbox);
    expect(rows.slice(0, -1).every((row) => row.status === "queued" && row.platformRecipientHash === hash)).toBe(true);
    expect(rows.at(-1)).toEqual({ status: "suppressed", lastErrorCode: REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE, nextAttemptAt: null, platformRecipientHash: null });
    // The merchant's delivery log explains it.
    expect(describeEmailDeliveryReason(REGISTRATION_VERIFICATION_RECIPIENT_LIMIT_CODE)?.tone).toBe("warning");

    // A held-back row is never sent, by the post-response hook or the job.
    const held = await getDb().emailDelivery.findFirstOrThrow({ where: { vendorId: { in: [a.id, b.id] }, status: "suppressed" }, select: { id: true } });
    await expect(dispatchEmailDelivery(held.id)).resolves.toEqual({ status: "not_due" });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("treats Gmail dot and googlemail spellings as one mailbox, and other mailboxes separately", async () => {
    const vendor = await createVendor();
    const local = `victim${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
      await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_gmail_${index}`, `${local.slice(0, 3)}.${local.slice(3)}@gmail.com`));
    }
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, "formsub_gmail_same", `${local}@googlemail.com`))).resolves.toMatchObject({ status: "recipient_limited" });
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, "formsub_gmail_other", `${local}x@gmail.com`))).resolves.toMatchObject({ status: "queued" });
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, "formsub_other_domain", `${local}@example.test`))).resolves.toMatchObject({ status: "queued" });
  });

  it("holds the 21st e-mail of a rolling 24 hours even when each hour stayed under its limit", async () => {
    const vendor = await createVendor();
    const mailbox = `daily-${unique()}@example.test`;
    const start = Date.now() - 23 * HOUR;
    const statuses: string[] = [];
    // Four an hour (under the hourly limit), spread over five hours, then one more.
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT + 1; index += 1) {
      const at = new Date(Math.min(start + Math.floor(index / 4) * 4 * HOUR + index * 1_000, Date.now()));
      statuses.push((await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_daily_${index}`, mailbox), at)).status);
    }
    expect(statuses.slice(0, REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT).every((status) => status === "queued")).toBe(true);
    expect(statuses.at(-1)).toBe("recipient_limited");
    // Once the oldest e-mails are more than 24 hours old the mailbox has room again.
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, "formsub_daily_next_day", mailbox), new Date(start + 24 * HOUR + 60_000)))
      .resolves.toMatchObject({ status: "queued" });
  });

  it("sends a held-back e-mail when the registrant submits again under the cap, and counts it from then", async () => {
    const vendor = await createVendor();
    const mailbox = `retry-${unique()}@example.test`;
    const t0 = new Date(Date.now() - 3 * HOUR);
    // A real pending registration behind the held-back e-mail, so its send-time check passes.
    const form = await getDb().registrationForm.create({ data: { vendorId: vendor.id, name: "Synthetic", slug: `a7-02-${unique()}`, headline: "Synthetic", fields: [] } });
    const heldId = `formsub_retry_held_${unique().replace(/[^a-z0-9]/gu, "")}`;
    await getDb().formSubmission.create({
      data: { id: heldId, formId: form.id, name: "Synthetic", email: mailbox, verificationStatus: "UNVERIFIED", verificationVersion: 1, verificationExpiresAt: new Date(Date.now() + 48 * HOUR) },
    });
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
      await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_retry_${index}`, mailbox), new Date(t0.getTime() + index));
    }
    const held = await ensureFormSubmissionVerificationDelivery(verification(vendor, heldId, mailbox), new Date(t0.getTime() + 10));
    expect(held.status).toBe("recipient_limited");
    // Still over the cap: the same registration again changes nothing.
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, heldId, mailbox), new Date(t0.getTime() + 20)))
      .resolves.toMatchObject({ status: "duplicate", deliveryStatus: "suppressed" });

    const later = new Date(t0.getTime() + 2 * HOUR);
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, heldId, mailbox), later))
      .resolves.toEqual({ status: "queued", deliveryId: held.deliveryId });
    const row = await getDb().emailDelivery.findUniqueOrThrow({ where: { id: held.deliveryId }, select: { status: true, lastErrorCode: true, createdAt: true, platformRecipientHash: true } });
    expect(row).toEqual({ status: "queued", lastErrorCode: null, createdAt: later, platformRecipientHash: createPlatformRecipientHash(mailbox) });
    // A third request is an ordinary duplicate: one e-mail per registration version.
    await expect(ensureFormSubmissionVerificationDelivery(verification(vendor, heldId, mailbox), new Date(later.getTime() + 1)))
      .resolves.toMatchObject({ status: "duplicate", deliveryStatus: "queued" });
    // The released e-mail counts from its release: four more fit in that hour, not five.
    const after = [];
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
      after.push((await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_retry_after_${index}`, mailbox), new Date(later.getTime() + 100 + index))).status);
    }
    expect(after).toEqual([...Array(REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT - 1).fill("queued"), "recipient_limited"]);
    const released = await dispatchEmailDelivery(held.deliveryId);
    expect(released.status).toBe("sent");
  });

  it("never lets concurrent registrations of one mailbox exceed the hourly limit", async () => {
    // One vendor, so its once-a-day e-mail over the cap (review M-1 A) is not in play.
    const vendor = await createVendor();
    const mailbox = `burst-${unique()}@example.test`;
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => ensureFormSubmissionVerificationDelivery(
      verification(vendor, `formsub_burst_${index}`, mailbox),
    )));
    expect(results.filter((result) => result.status === "queued")).toHaveLength(REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT);
    expect(results.filter((result) => result.status === "recipient_limited")).toHaveLength(12 - REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT);
    expect(await getDb().emailDelivery.count({ where: { platformRecipientHash: createPlatformRecipientHash(mailbox) } })).toBe(REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT);
  });

  it("still queues each other vendor's first e-mail of the day over the cap, and counts it (review M-1 A)", async () => {
    const [a, b, c] = [await createVendor(), await createVendor(), await createVendor()];
    const mailbox = `guarantee-${unique()}@example.test`;
    const t0 = new Date(Date.now() - 2 * HOUR);
    const at = (offsetMs: number) => new Date(t0.getTime() + offsetMs);
    // Vendor a fills the hourly cap; its next one is held back.
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
      await ensureFormSubmissionVerificationDelivery(verification(a, `formsub_guarantee_a_${index}`, mailbox), at(index));
    }
    await expect(ensureFormSubmissionVerificationDelivery(verification(a, "formsub_guarantee_a_over", mailbox), at(10)))
      .resolves.toMatchObject({ status: "recipient_limited" });

    // Vendor b has sent none: its first goes out, its second is held back.
    await expect(ensureFormSubmissionVerificationDelivery(verification(b, "formsub_guarantee_b_1", mailbox.toUpperCase()), at(20)))
      .resolves.toMatchObject({ status: "queued" });
    await expect(ensureFormSubmissionVerificationDelivery(verification(b, "formsub_guarantee_b_2", mailbox), at(30)))
      .resolves.toMatchObject({ status: "recipient_limited" });
    // The same for vendor c.
    await expect(ensureFormSubmissionVerificationDelivery(verification(c, "formsub_guarantee_c_1", mailbox), at(40)))
      .resolves.toMatchObject({ status: "queued" });
    await expect(ensureFormSubmissionVerificationDelivery(verification(c, "formsub_guarantee_c_2", mailbox), at(50)))
      .resolves.toMatchObject({ status: "recipient_limited" });

    // The guaranteed e-mails count towards the cap: they carry the hash.
    const hash = createPlatformRecipientHash(mailbox);
    expect(await getDb().emailDelivery.count({ where: { platformRecipientHash: hash } })).toBe(REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT + 2);
    expect(await getDb().emailDelivery.count({ where: { vendorId: { in: [b.id, c.id] }, platformRecipientHash: hash, status: "queued" } })).toBe(2);

    // A day later the earlier e-mails no longer count.
    const nextDay = at(24 * HOUR + 30);
    await expect(ensureFormSubmissionVerificationDelivery(verification(b, "formsub_guarantee_b_next_day", mailbox), nextDay))
      .resolves.toMatchObject({ status: "queued" });
  });

  it("queues exactly one e-mail per vendor when several vendors race over a full cap (review M-1 A)", async () => {
    const [a, ...others] = [await createVendor(), await createVendor(), await createVendor(), await createVendor()];
    const mailbox = `guarantee-burst-${unique()}@example.test`;
    for (let index = 0; index < REGISTRATION_VERIFICATION_RECIPIENT_HOURLY_LIMIT; index += 1) {
      await ensureFormSubmissionVerificationDelivery(verification(a!, `formsub_gburst_a_${index}`, mailbox));
    }
    const results = await Promise.all(others.flatMap((vendor, vendorIndex) => Array.from({ length: 3 }, (_, index) => (
      ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_gburst_${vendorIndex}_${index}`, mailbox))
    ))));
    expect(results.filter((result) => result.status === "queued")).toHaveLength(others.length);
    for (const vendor of others) {
      expect(await getDb().emailDelivery.count({ where: { vendorId: vendor.id, status: "queued" } })).toBe(1);
    }
  });

  it("reads the cap through the partial index, not the whole table", async () => {
    const hash = createPlatformRecipientHash(`plan-${unique()}@example.test`);
    const plan = await getDb().$transaction(async (tx) => {
      // Rule out a sequential scan, so the planner has to show whether the
      // partial index can answer the cap's query at all (its predicate must be
      // implied by the query's equality condition).
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      return tx.$queryRaw<Array<{ "QUERY PLAN": string }>>(Prisma.sql`
        EXPLAIN SELECT "createdAt" FROM "EmailDelivery"
        WHERE "platformRecipientHash" = ${hash} AND "createdAt" > ${new Date(Date.now() - 24 * HOUR)}
        ORDER BY "createdAt" DESC LIMIT ${REGISTRATION_VERIFICATION_RECIPIENT_DAILY_LIMIT}`);
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("EmailDelivery_platformRecipientHash_createdAt_idx");
  });

  it("reads a vendor's guaranteed e-mail through the same partial index (review M-1 A)", async () => {
    const vendor = await createVendor();
    const hash = createPlatformRecipientHash(`plan-vendor-${unique()}@example.test`);
    // Other vendors' verification e-mails, so the vendor-only indexes are not
    // the obvious choice for a planner that sees real statistics.
    for (let index = 0; index < 30; index += 1) {
      await ensureFormSubmissionVerificationDelivery(verification(vendor, `formsub_plan_${index}`, `plan-other-${index}-${unique()}@example.test`));
    }
    await getDb().$executeRawUnsafe(`ANALYZE "EmailDelivery"`);
    const plan = await getDb().$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      return tx.$queryRaw<Array<{ "QUERY PLAN": string }>>(Prisma.sql`
        EXPLAIN SELECT "id" FROM "EmailDelivery"
        WHERE "platformRecipientHash" = ${hash} AND "vendorId" = ${vendor.id} AND "createdAt" > ${new Date(Date.now() - 24 * HOUR)}
        LIMIT 1`);
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("EmailDelivery_platformRecipientHash_createdAt_idx");
  });
});

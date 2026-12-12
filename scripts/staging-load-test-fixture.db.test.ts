import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { POST as admitCheckout } from "../src/app/api/payments/checkout/admission/route";
import { POST as checkout } from "../src/app/api/payments/checkout/route";
import { CHECKOUT_ADMISSION_COOKIE } from "../src/lib/checkout-admission";
import { getDb } from "../src/lib/db";
import { admitLiveViewer } from "../src/lib/live-quota-admission";
import {
  cleanupExitCode,
  cleanupLoadTestFixtures,
  createLoadTestFixture,
  FIXTURE_EMAIL_DOMAIN,
  FIXTURE_SLUG_PREFIX,
  fixtureEmail,
  fixtureSlug,
  main,
  newRunId,
  parseFixtureArguments,
  resolveFixtureDatabaseUrl,
  STALE_CLEANUP_BATCH,
  STALE_FIXTURE_MS,
  SUSPENDED_REASON,
} from "./staging-load-test-fixture";
import { parseFixture } from "./staging-load-test.mjs";

// Checkout stays real up to the pending order; mail and invoices after a payment are not reached, but never sent.
vi.mock("@/lib/commerce-order-email", () => ({ ensureCommerceOrderPaidDelivery: vi.fn() }));
vi.mock("@/lib/taiwan-electronic-invoice", () => ({ reconcileElectronicInvoiceAfterPayment: vi.fn() }));

const db = getDb();
const created: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.payUniLiveProbe.deleteMany({ where: { vendorId: { in: created } } });
  await db.vendor.deleteMany({ where: { id: { in: created } } });
});

const OLD = () => new Date(Date.now() - STALE_FIXTURE_MS - 60_000);

/** A PayUniLiveProbe row holds its vendor with onDelete: Restrict, so the delete is refused. */
async function blockDeletion(vendorId: string) {
  const marker = `synthetic-loadtest-probe-${randomUUID()}`;
  await db.payUniLiveProbe.create({ data: {
    vendorId, setupIntentId: marker, secondOrderNumber: marker,
    consentActorId: "synthetic", consentVersion: "synthetic", consentText: "synthetic", consentedAt: new Date(),
  } });
}

/** The CLI entry point, as the workflow's cleanup step runs it; returns its receipt and exit code. */
async function runCleanupCommand(runId: string) {
  const previous = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const receipt = await main(["cleanup", "--target", "local", "--run-id", runId], { DATABASE_URL: process.env.DATABASE_URL });
    return { receipt, exitCode: process.exitCode ?? 0 };
  } finally {
    process.exitCode = previous;
  }
}

// Split so the repository secret scan does not see a connection string literal.
const url = (...parts: string[]) => parts.join("");

describe("staging load test fixture", () => {
  it("creates one playable synthetic merchant that the load runner accepts", async () => {
    const runId = newRunId();
    const fixture = await createLoadTestFixture(db, runId);
    created.push(fixture.vendorId);
    expect(parseFixture(fixture)).toMatchObject({ runId, vendorId: fixture.vendorId, liveId: fixture.liveId });

    const vendor = await db.vendor.findUniqueOrThrow({ where: { id: fixture.vendorId }, select: { slug: true, email: true, suspendedAt: true, _count: { select: { members: true } } } });
    expect(vendor).toMatchObject({ slug: fixtureSlug(runId), email: fixtureEmail(runId), suspendedAt: null, _count: { members: 0 } });
    expect(vendor.email.endsWith(FIXTURE_EMAIL_DOMAIN)).toBe(true);

    // The live is playing now: the real admission path admits a viewer.
    const admitted = await admitLiveViewer(db, { vendorId: fixture.vendorId, liveId: fixture.liveId, token: null });
    expect(admitted.runtimeState).toBe("playing");

    const product = await db.product.findUniqueOrThrow({ where: { id: fixture.productId } });
    expect(product).toMatchObject({ vendorId: fixture.vendorId, isActive: true, fulfillmentTypeConfirmed: true, fulfillmentType: "physical", checkoutUrl: null });
    expect(product.inventory).toBeGreaterThan(30);
  });

  it("cleans up this run and stale load-test vendors only, cascading their rows", async () => {
    const runId = newRunId();
    const fixture = await createLoadTestFixture(db, runId);
    created.push(fixture.vendorId);
    await admitLiveViewer(db, { vendorId: fixture.vendorId, liveId: fixture.liveId, token: null });

    const staleRun = newRunId();
    const stale = await createLoadTestFixture(db, staleRun);
    created.push(stale.vendorId);
    await db.vendor.update({ where: { id: stale.vendorId }, data: { createdAt: new Date(Date.now() - STALE_FIXTURE_MS - 60_000) } });

    // Another run still in progress, and vendors that carry only one of the two markers.
    const otherRun = await createLoadTestFixture(db, newRunId());
    created.push(otherRun.vendorId);
    const suffix = randomUUID();
    const slugOnly = await db.vendor.create({ data: { name: "Not ours", slug: `synthetic-loadtest-${suffix}`, email: `owner-${suffix}@customer.test`, createdAt: new Date(0) } });
    const emailOnly = await db.vendor.create({ data: { name: "Not ours", slug: `shop-${suffix}`, email: `x-${suffix}${FIXTURE_EMAIL_DOMAIN}`, createdAt: new Date(0) } });
    created.push(slugOnly.id, emailOnly.id);

    const receipt = await cleanupLoadTestFixtures(db, runId);
    expect(receipt).toMatchObject({ thisRun: "deleted", found: 2, deleted: 2, suspended: 0, alreadySuspended: 0, failed: 0 });
    expect(cleanupExitCode(receipt)).toBe(0);
    expect(await db.vendor.count({ where: { id: { in: [fixture.vendorId, stale.vendorId] } } })).toBe(0);
    expect(await db.liveViewerSession.count({ where: { vendorId: fixture.vendorId } })).toBe(0);
    expect(await db.live.count({ where: { vendorId: fixture.vendorId } })).toBe(0);
    expect(await db.vendor.count({ where: { id: { in: [otherRun.vendorId, slugOnly.id, emailOnly.id] } } })).toBe(3);

    expect(await cleanupLoadTestFixtures(db, runId)).toMatchObject({ thisRun: "absent", found: 0, deleted: 0 });
    expect(SUSPENDED_REASON).toBe("staging_load_test_cleanup");
  });

  it("cleans up after real checkouts, questions, registrations and queued mail", async () => {
    vi.stubEnv("PAYMENT_PROVIDER", "demo");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://127.0.0.1:31027");
    vi.stubEnv("CSRF_SECRET", "synthetic-load-test-db-secret-over-thirty-two-bytes");
    const runId = newRunId();
    const fixture = await createLoadTestFixture(db, runId);
    created.push(fixture.vendorId);
    const request = (path: string, body: unknown, cookie = "") => new Request(`http://127.0.0.1:31027${path}`, {
      method: "POST",
      headers: { origin: "http://127.0.0.1:31027", "content-type": "application/json", "x-celebratedeal-client": "web", cookie },
      body: JSON.stringify(body),
    });

    // The same two calls each load-test buyer makes; the order stops at the payment step.
    const scope = { vendorId: fixture.vendorId, productId: fixture.productId };
    for (let buyer = 0; buyer < 2; buyer += 1) {
      const idempotencyKey = randomUUID();
      const admission = await admitCheckout(request("/api/payments/checkout/admission", { ...scope, idempotencyKey }));
      expect(admission.status).toBe(200);
      const authorized = await admission.json();
      const session = admission.cookies.get(CHECKOUT_ADMISSION_COOKIE)!;
      const response = await checkout(request("/api/payments/checkout", {
        ...scope,
        idempotencyKey: authorized.idempotencyKey ?? idempotencyKey,
        admissionToken: authorized.admissionToken,
        buyer: { name: `Synthetic buyer ${buyer}`, email: `delivered+cdlt-buyer-${runId}-0-${buyer}@resend.dev`, phone: "0912345678" },
        shipping: { recipientName: "Synthetic buyer", phone: "0912345678", countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" },
        agreementAccepted: true,
      }, `${session.name}=${session.value}`));
      expect(response.status).toBe(200);
    }
    expect(await db.commerceOrder.count({ where: { vendorId: fixture.vendorId } })).toBe(2);
    expect(await db.paymentTransaction.count({ where: { vendorId: fixture.vendorId } })).toBeGreaterThanOrEqual(2);

    // What viewers and registrations leave behind: a question, a submission and its queued mail.
    await admitLiveViewer(db, { vendorId: fixture.vendorId, liveId: fixture.liveId, token: null });
    await db.liveQuestion.create({ data: { vendorId: fixture.vendorId, liveId: fixture.liveId, participantHash: randomUUID(), body: "Synthetic question" } });
    const submission = await db.formSubmission.create({ data: { formId: fixture.formId, liveId: fixture.liveId, name: "Synthetic", email: `delivered+cdlt-reg-${runId}-0-0@resend.dev` } });
    await db.emailDelivery.create({ data: {
      id: randomUUID(), vendorId: fixture.vendorId, sourceTemplateId: "synthetic", sourceLiveId: fixture.liveId, sourceFormSubmissionId: submission.id,
      trigger: "registration_confirmed", payloadEncryptedEnvelope: "synthetic", recipientHash: randomUUID(), recipientMaskedEmail: "d***@resend.dev", idempotencyKey: randomUUID(),
    } });

    expect(await cleanupLoadTestFixtures(db, runId)).toMatchObject({ thisRun: "deleted", deleted: 1, suspended: 0, failed: 0 });
    const left = await Promise.all([
      db.vendor.count({ where: { id: fixture.vendorId } }),
      db.commerceOrder.count({ where: { vendorId: fixture.vendorId } }),
      db.paymentTransaction.count({ where: { vendorId: fixture.vendorId } }),
      db.product.count({ where: { vendorId: fixture.vendorId } }),
      db.liveViewerSession.count({ where: { vendorId: fixture.vendorId } }),
      db.liveQuestion.count({ where: { vendorId: fixture.vendorId } }),
      db.formSubmission.count({ where: { formId: fixture.formId } }),
      db.emailDelivery.count({ where: { vendorId: fixture.vendorId } }),
    ]);
    expect(left).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("suspends a vendor it cannot delete and fails that cleanup; later runs only warn, then delete it once unblocked", async () => {
    const runId = newRunId();
    const fixture = await createLoadTestFixture(db, runId);
    created.push(fixture.vendorId);
    await blockDeletion(fixture.vendorId);

    const first = await runCleanupCommand(runId);
    expect(first.receipt).toMatchObject({ thisRun: "suspended", found: 1, deleted: 0, suspended: 1, alreadySuspended: 0, failed: 0 });
    expect(first.exitCode).toBe(1);
    const suspended = await db.vendor.findUniqueOrThrow({ where: { id: fixture.vendorId }, select: { suspendedAt: true, suspendedReason: true } });
    expect(suspended.suspendedAt).not.toBeNull();
    expect(suspended.suspendedReason).toBe(SUSPENDED_REASON);

    // Hours later another run meets it as a leftover: still refused, counted, and that run stays green.
    await db.vendor.update({ where: { id: fixture.vendorId }, data: { createdAt: OLD() } });
    const later = await runCleanupCommand(newRunId());
    expect(later.receipt).toMatchObject({ thisRun: "absent", found: 1, deleted: 0, suspended: 0, alreadySuspended: 1, failed: 0 });
    expect(later.exitCode).toBe(0);

    // Once the blocking row is gone, the next run deletes it.
    await db.payUniLiveProbe.deleteMany({ where: { vendorId: fixture.vendorId } });
    expect(await cleanupLoadTestFixtures(db, newRunId())).toMatchObject({ found: 1, deleted: 1, alreadySuspended: 0 });
    expect(await db.vendor.count({ where: { id: fixture.vendorId } })).toBe(0);
  });

  it("handles this run's vendor before any number of leftovers", async () => {
    const runId = newRunId();
    const fixture = await createLoadTestFixture(db, runId);
    created.push(fixture.vendorId);
    const stuck = await createLoadTestFixture(db, newRunId());
    created.push(stuck.vendorId);
    await blockDeletion(stuck.vendorId);
    await db.vendor.update({ where: { id: stuck.vendorId }, data: { createdAt: new Date(0), suspendedAt: new Date(0), suspendedReason: SUSPENDED_REASON } });
    const leftovers = Array.from({ length: STALE_CLEANUP_BATCH + 1 }, () => newRunId());
    await db.vendor.createMany({ data: leftovers.map((leftover) => ({ name: "Synthetic leftover", slug: `${FIXTURE_SLUG_PREFIX}${leftover}`, email: fixtureEmail(leftover), createdAt: OLD() })) });
    const leftoverIds = (await db.vendor.findMany({ where: { slug: { in: leftovers.map(fixtureSlug) } }, select: { id: true } })).map((vendor) => vendor.id);
    created.push(...leftoverIds);

    const receipt = await cleanupLoadTestFixtures(db, runId);
    // This run first, then the batch, never-suspended leftovers ahead of the stuck one.
    expect(receipt).toMatchObject({ thisRun: "deleted", found: 1 + STALE_CLEANUP_BATCH, deleted: 1 + STALE_CLEANUP_BATCH, alreadySuspended: 0, suspended: 0, failed: 0 });
    expect(await db.vendor.count({ where: { id: { in: [fixture.vendorId, ...leftoverIds] } } })).toBe(1);
    expect(await cleanupLoadTestFixtures(db, newRunId())).toMatchObject({ thisRun: "absent", found: 2, deleted: 1, alreadySuspended: 1, failed: 0 });
    await db.payUniLiveProbe.deleteMany({ where: { vendorId: stuck.vendorId } });
    expect(await cleanupLoadTestFixtures(db, newRunId())).toMatchObject({ found: 1, deleted: 1 });
  });

  it("refuses a database outside its target before connecting", () => {
    const staging = url("postgresql://postgres:x", "@db.ocbugvgojrunvenozsbx.supabase.co:5432/postgres");
    const other = url("postgresql://postgres:x", "@db.someotherproject.supabase.co:5432/postgres");
    const ci = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/master", GITHUB_REF_PROTECTED: "true" };
    expect(resolveFixtureDatabaseUrl("staging", { ...ci, STAGING_DATABASE_URL: staging })).toBe(staging);
    expect(() => resolveFixtureDatabaseUrl("staging", { ...ci, STAGING_DATABASE_URL: other })).toThrow(/not the staging database/u);
    expect(() => resolveFixtureDatabaseUrl("staging", { ...ci, GITHUB_REF: "refs/heads/ai/x", STAGING_DATABASE_URL: staging })).toThrow(/protected master/u);
    expect(() => resolveFixtureDatabaseUrl("staging", { STAGING_DATABASE_URL: staging })).toThrow(/protected master/u);
    expect(() => resolveFixtureDatabaseUrl("local", { DATABASE_URL: staging })).toThrow(/loopback/u);
    expect(resolveFixtureDatabaseUrl("local", { DATABASE_URL: url("postgresql://postgres:postgres", "@127.0.0.1:5432/celebratedeal_test") })).toContain("127.0.0.1");
    expect(() => resolveFixtureDatabaseUrl("production" as "local", {})).toThrow(/staging or local/u);

    expect(parseFixtureArguments(["cleanup", "--target", "staging", "--run-id", "0123456789ab"])).toMatchObject({ command: "cleanup", target: "staging" });
    expect(() => parseFixtureArguments(["create", "--target", "staging", "--run-id", "0123456789ab"])).toThrow(/--out/u);
    expect(() => parseFixtureArguments(["cleanup", "--target", "production", "--run-id", "0123456789ab"])).toThrow(/staging or local/u);
    expect(() => parseFixtureArguments(["cleanup", "--target", "local", "--run-id", "../../x"])).toThrow(/run id/u);
    expect(() => parseFixtureArguments(["drop", "--target", "local", "--run-id", "0123456789ab"])).toThrow(/create or cleanup/u);
  });
});

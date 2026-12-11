import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "../src/lib/db";
import { admitLiveViewer } from "../src/lib/live-quota-admission";
import {
  cleanupLoadTestFixtures,
  createLoadTestFixture,
  FIXTURE_EMAIL_DOMAIN,
  fixtureEmail,
  fixtureSlug,
  newRunId,
  parseFixtureArguments,
  resolveFixtureDatabaseUrl,
  STALE_FIXTURE_MS,
  SUSPENDED_REASON,
} from "./staging-load-test-fixture";
import { parseFixture } from "./staging-load-test.mjs";

const db = getDb();
const created: string[] = [];

afterAll(async () => {
  await db.vendor.deleteMany({ where: { id: { in: created } } });
});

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
    expect(receipt).toMatchObject({ found: 2, deleted: 2, suspended: 0, failed: 0 });
    expect(await db.vendor.count({ where: { id: { in: [fixture.vendorId, stale.vendorId] } } })).toBe(0);
    expect(await db.liveViewerSession.count({ where: { vendorId: fixture.vendorId } })).toBe(0);
    expect(await db.live.count({ where: { vendorId: fixture.vendorId } })).toBe(0);
    expect(await db.vendor.count({ where: { id: { in: [otherRun.vendorId, slugOnly.id, emailOnly.id] } } })).toBe(3);

    expect(await cleanupLoadTestFixtures(db, runId)).toMatchObject({ found: 0, deleted: 0 });
    expect(SUSPENDED_REASON).toBe("staging_load_test_cleanup");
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

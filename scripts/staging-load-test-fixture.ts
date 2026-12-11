/**
 * A12-02 (R-14): the synthetic merchant the staging load test talks to.
 *
 *   create  --target staging|local --run-id <hex> --out <file.json>
 *   cleanup --target staging|local --run-id <hex>
 *
 * One run creates exactly one vendor (no user, no member, no payment
 * credential) with a VOD "live" that is playing now, its registration form and
 * confirmation template, and one physical product for checkout. Nothing is
 * uploaded anywhere: the video is a URL on example.test, so playback, usage
 * and admission never call Cloudflare.
 *
 * Every row is marked as ours: vendor slug `synthetic-loadtest-<run id>` and
 * e-mail `loadtest-<run id>@loadtest.example.test` (the staging inventory
 * flags both as synthetic). Cleanup only ever touches a vendor whose slug AND
 * e-mail match that pattern: this run's vendor, plus earlier load-test vendors
 * older than STALE_FIXTURE_MS that a cancelled run left behind. Deleting the
 * vendor cascades to its live, viewer sessions, usage ledger, questions,
 * submissions, orders and pending payment rows. If a delete is refused, the
 * vendor is suspended instead (public pages, checkout and mail jobs skip a
 * suspended vendor) and the receipt says so.
 *
 * Database guard, checked before any query:
 * - staging: STAGING_DATABASE_URL must be the staging Supabase project
 *   (isStagingDatabaseUrl) and the process must run in GitHub Actions on the
 *   protected master branch;
 * - local: DATABASE_URL must be a loopback celebratedeal_* test database.
 * The receipt holds the vendor, live, form and product ids (synthetic rows,
 * needed by the load runner) and counts. No e-mail, URL or secret is printed.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { isStagingDatabaseUrl } from "../src/lib/database-identity";
import { assertLocalTestDatabase } from "./local-database-safety";

export const FIXTURE_SCHEMA_VERSION = "celebratedeal-staging-load-test-fixture/v1";
export const FIXTURE_SLUG_PREFIX = "synthetic-loadtest-";
export const FIXTURE_EMAIL_DOMAIN = "@loadtest.example.test";
export const SUSPENDED_REASON = "staging_load_test_cleanup";
/** Earlier load-test vendors older than this are swept by cleanup (a cancelled run cannot clean itself). */
export const STALE_FIXTURE_MS = 2 * 60 * 60 * 1_000;
/** Stock for the checkout product: more than the 30-checkout cap, so no run sells out. */
export const FIXTURE_PRODUCT_INVENTORY = 200;
/** NT$100 in cents. Nobody pays: checkout stops at the payment form. */
export const FIXTURE_PRODUCT_PRICE_CENTS = 10_000;
/** The VOD is "playing" from 5 minutes ago until 3 hours from now. */
const VIDEO_DURATION_SEC = 3 * 60 * 60 + 5 * 60;

const RUN_ID = /^[a-f0-9]{12}$/u;

/** A configuration refusal; its message is fixed text and safe to print. */
export class FixtureConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureConfigError";
  }
}

export type FixtureTarget = "staging" | "local";
export type LoadTestFixture = {
  schemaVersion: typeof FIXTURE_SCHEMA_VERSION;
  runId: string;
  vendorId: string;
  liveId: string;
  liveSlug: string;
  formId: string;
  productId: string;
};

export function newRunId() {
  return randomBytes(6).toString("hex");
}

export function fixtureSlug(runId: string) {
  if (!RUN_ID.test(runId)) throw new FixtureConfigError("run id must be 12 lowercase hex characters");
  return `${FIXTURE_SLUG_PREFIX}${runId}`;
}

export function fixtureEmail(runId: string) {
  return `loadtest-${runId}${FIXTURE_EMAIL_DOMAIN}`;
}

type Environment = Record<string, string | undefined>;

/** The database URL this target may use, or an error naming only the failed check. */
export function resolveFixtureDatabaseUrl(target: FixtureTarget, env: Environment = process.env): string {
  if (target === "staging") {
    if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_REF !== "refs/heads/master" || env.GITHUB_REF_PROTECTED !== "true") {
      throw new FixtureConfigError("staging fixture runs only in GitHub Actions on the protected master branch");
    }
    if (!isStagingDatabaseUrl(env.STAGING_DATABASE_URL)) throw new FixtureConfigError("STAGING_DATABASE_URL is not the staging database");
    return env.STAGING_DATABASE_URL as string;
  }
  if (target === "local") {
    try {
      assertLocalTestDatabase("DATABASE_URL", env.DATABASE_URL);
    } catch {
      throw new FixtureConfigError("DATABASE_URL is not a loopback celebratedeal_* test database");
    }
    return env.DATABASE_URL as string;
  }
  throw new FixtureConfigError("target must be staging or local");
}

export async function createLoadTestFixture(db: PrismaClient, runId: string, now = new Date()): Promise<LoadTestFixture> {
  const slug = fixtureSlug(runId);
  return db.$transaction(async (tx) => {
    const vendor = await tx.vendor.create({
      data: {
        name: `Synthetic 壓力測試商家 ${runId}`,
        slug,
        email: fixtureEmail(runId),
        timezone: "Asia/Taipei",
        tracking: { create: {} },
      },
      select: { id: true },
    });
    const video = await tx.video.create({
      data: {
        vendorId: vendor.id,
        title: "Synthetic 壓力測試影片",
        sourceType: "url",
        videoUrl: `https://video.example.test/${slug}.mp4`,
        status: "ready",
        durationSec: VIDEO_DURATION_SEC,
      },
      select: { id: true },
    });
    const form = await tx.registrationForm.create({
      data: {
        vendorId: vendor.id,
        name: "Synthetic 壓力測試報名表",
        slug: `${slug}-form`,
        headline: "Synthetic 壓力測試報名",
        fields: [
          { key: "name", label: "姓名", type: "text", required: true },
          { key: "email", label: "Email", type: "email", required: true },
        ],
        isActive: true,
      },
      select: { id: true },
    });
    const template = await tx.messageTemplate.create({
      data: {
        vendorId: vendor.id,
        name: "Synthetic 壓力測試報名確認",
        channel: "email",
        trigger: "registration_confirmed",
        subject: "{{live_title}} 報名成功",
        body: "{{name}} {{unsubscribe_url}}",
        isActive: true,
      },
      select: { id: true },
    });
    const startedAt = new Date(now.getTime() - 5 * 60_000);
    const live = await tx.live.create({
      data: {
        vendorId: vendor.id,
        videoId: video.id,
        formId: form.id,
        messageTemplateId: template.id,
        title: "Synthetic 壓力測試直播",
        slug: `${slug}-live`,
        scheduledAt: startedAt,
        startedAt,
        status: "live",
        streamMode: "vod",
        replayEnabled: false,
      },
      select: { id: true, slug: true },
    });
    const product = await tx.product.create({
      data: {
        vendorId: vendor.id,
        name: "Synthetic 壓力測試商品",
        slug: `${slug}-product`,
        priceCents: FIXTURE_PRODUCT_PRICE_CENTS,
        inventory: FIXTURE_PRODUCT_INVENTORY,
        fulfillmentType: "physical",
        fulfillmentTypeConfirmed: true,
        isActive: true,
      },
      select: { id: true },
    });
    return {
      schemaVersion: FIXTURE_SCHEMA_VERSION,
      runId,
      vendorId: vendor.id,
      liveId: live.id,
      liveSlug: live.slug,
      formId: form.id,
      productId: product.id,
    };
  });
}

/** Only vendors carrying both markers: never a vendor matched by name or a looser pattern. */
function ownFixtureWhere(runId: string, staleBefore: Date) {
  return {
    email: { endsWith: FIXTURE_EMAIL_DOMAIN },
    OR: [
      { slug: fixtureSlug(runId), email: fixtureEmail(runId) },
      { slug: { startsWith: FIXTURE_SLUG_PREFIX }, createdAt: { lt: staleBefore } },
    ],
  };
}

export type CleanupReceipt = {
  schemaVersion: typeof FIXTURE_SCHEMA_VERSION;
  mode: "cleanup";
  found: number;
  deleted: number;
  suspended: number;
  failed: number;
};

export async function cleanupLoadTestFixtures(db: PrismaClient, runId: string, now = new Date()): Promise<CleanupReceipt> {
  fixtureSlug(runId);
  const candidates = await db.vendor.findMany({
    where: ownFixtureWhere(runId, new Date(now.getTime() - STALE_FIXTURE_MS)),
    select: { id: true, slug: true, email: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const receipt: CleanupReceipt = { schemaVersion: FIXTURE_SCHEMA_VERSION, mode: "cleanup", found: candidates.length, deleted: 0, suspended: 0, failed: 0 };
  for (const vendor of candidates) {
    // Re-check both markers in the statement itself.
    const where = { id: vendor.id, slug: { startsWith: FIXTURE_SLUG_PREFIX }, email: { endsWith: FIXTURE_EMAIL_DOMAIN } };
    try {
      const removed = await db.vendor.deleteMany({ where });
      if (removed.count === 1) {
        receipt.deleted += 1;
        continue;
      }
    } catch {
      // A restrictive foreign key refused the delete: fall through to suspension.
    }
    try {
      const suspended = await db.vendor.updateMany({ where: { ...where, suspendedAt: null }, data: { suspendedAt: now, suspendedReason: SUSPENDED_REASON } });
      if (suspended.count === 1) receipt.suspended += 1;
      else receipt.failed += 1;
    } catch {
      receipt.failed += 1;
    }
  }
  return receipt;
}

type CliOptions = { command: "create" | "cleanup"; target: FixtureTarget; runId: string; out: string | null };

export function parseFixtureArguments(argv: string[]): CliOptions {
  const [command, ...rest] = argv;
  if (command !== "create" && command !== "cleanup") throw new FixtureConfigError("command must be create or cleanup");
  const options: Partial<CliOptions> = { command, out: null };
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index];
    const value = rest[index + 1];
    if (value === undefined) throw new FixtureConfigError(`missing value for ${name}`);
    if (name === "--target") {
      if (value !== "staging" && value !== "local") throw new FixtureConfigError("--target must be staging or local");
      options.target = value;
    } else if (name === "--run-id") {
      fixtureSlug(value);
      options.runId = value;
    } else if (name === "--out") options.out = value;
    else throw new FixtureConfigError(`unknown argument ${name}`);
  }
  if (!options.target || !options.runId) throw new FixtureConfigError("--target and --run-id are required");
  if (command === "create" && !options.out) throw new FixtureConfigError("create needs --out");
  return options as CliOptions;
}

export async function main(argv = process.argv.slice(2), env: Environment = process.env) {
  const options = parseFixtureArguments(argv);
  const datasourceUrl = resolveFixtureDatabaseUrl(options.target, env);
  const db = new PrismaClient({ datasourceUrl });
  try {
    if (options.command === "create") {
      const fixture = await createLoadTestFixture(db, options.runId);
      writeFileSync(path.resolve(options.out as string), `${JSON.stringify(fixture, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      console.log(JSON.stringify({ schemaVersion: FIXTURE_SCHEMA_VERSION, mode: "create", target: options.target, created: 1 }));
      return fixture;
    }
    const receipt = await cleanupLoadTestFixtures(db, options.runId);
    console.log(JSON.stringify({ ...receipt, target: options.target }));
    if (receipt.failed > 0) process.exitCode = 1;
    return receipt;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    // Prisma messages can name the database host: only our own fixed refusals are printed.
    const detail = error instanceof FixtureConfigError ? error.message : error instanceof Error ? error.name : "unknown";
    console.error(`[staging-load-test-fixture] failed: ${detail}`);
    process.exitCode = 1;
  });
}

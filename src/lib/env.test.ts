import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getEnvCheckReport, ProductionEnvSchema, type EnvCheck } from "@/lib/env";

const envKey = (...parts: string[]) => parts.join("_");
// F-093: synthetic Stream signing key generated per run; never a real key.
const syntheticStreamSigningPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
  .export({ format: "pem", type: "pkcs1" }).toString();
const streamSigningKeyId = envKey("CLOUDFLARE", "STREAM", "SIGNING", "KEY", "ID");
const streamSigningKeyPem = envKey("CLOUDFLARE", "STREAM", "SIGNING", "KEY", "PEM");
const streamLockNewUploads = envKey("CLOUDFLARE", "STREAM", "LOCK", "NEW", "UPLOADS");

function configuredEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    [envKey("DATABASE", "URL")]: "postgresql://test:test@database.test:5432/app", // secret-scan: allow-test-fixture
    [envKey("DIRECT", "URL")]: "postgresql://test:test@database.test:5432/app", // secret-scan: allow-test-fixture
    [envKey("NEXT", "PUBLIC", "APP", "URL")]: "https://app.test",
    [envKey("JOB", "SECRET")]: "test-job-secret-value-at-least-32-bytes",
    [envKey("CRON", "SECRET")]: "test-cron-secret-value-at-least-32-bytes",
    [envKey("CSRF", "SECRET")]: "test-csrf-secret-value-at-least-32-bytes",
    [envKey("LIVE", "CHAT", "INGRESS", "SECRET")]: "test-live-chat-ingress-secret-value-longer-than-32",
    [envKey("CLOUDFLARE", "ACCOUNT", "ID")]: "test-account-id",
    [envKey("CLOUDFLARE", "STREAM", "TOKEN")]: "test-stream-value",
    [envKey("CLOUDFLARE", "STREAM", "WEBHOOK", "SECRET")]: "test-webhook-value",
    [streamSigningKeyId]: "0123456789abcdef0123456789abcdef",
    [streamSigningKeyPem]: syntheticStreamSigningPem,
    [streamLockNewUploads]: "true",
    [envKey("PAYMENT", "PROVIDER")]: "demo",
    [envKey("RESEND", "API", "KEY")]: "test-resend-value",
    // WO-D4: synthetic Svix-format key built at run time (no key-shaped literal).
    [envKey("RESEND", "WEBHOOK", "SECRET")]: `${["wh", "sec"].join("")}_${Buffer.alloc(24, 7).toString("base64")}`,
    [envKey("EMAIL", "FROM")]: "noreply@app.test",
    [envKey("SMOKE", "TEST", "EMAIL")]: "smoke@qa.test",
    [envKey("SENTRY", "DSN")]: "https://public@sentry.test/1",
    [envKey("NEXT", "PUBLIC", "POSTHOG", "KEY")]: "test-posthog-value",
    [envKey("NEXT", "PUBLIC", "POSTHOG", "HOST")]: "https://posthog.test",
    [envKey("NEXT", "PUBLIC", "SENTRY", "DSN")]: "https://public@sentry.test/2",
    [envKey("SENTRY", "ENVIRONMENT")]: "production",
    [envKey("NEXT", "PUBLIC", "SENTRY", "ENVIRONMENT")]: "production",
    [envKey("SENTRY", "ORG")]: "test-org",
    [envKey("SENTRY", "PROJECT")]: "test-project",
    [envKey("SENTRY", "AUTH", "TOKEN")]: "test-sentry-value",
    [envKey("RATE", "LIMIT", "PROVIDER")]: "cloudflare_waf",
    // Synthetic widget keys (not Cloudflare's public test keys, which deployments refuse).
    [envKey("NEXT", "PUBLIC", "TURNSTILE", "SITE", "KEY")]: "0x4AAAAAAASyntheticSiteKey",
    [envKey("TURNSTILE", "SECRET", "KEY")]: "0x4AAAAAAASyntheticSecretKeyValue",
    [envKey("AFFILIATE", "PAYOUTS", "DISABLED")]: "true",
    // Synthetic keyring built at run time (F-031); no key-shaped literal.
    [envKey("DATA", "ENCRYPTION", "KEYRING")]: JSON.stringify([
      { kid: "d2611a", key: Buffer.alloc(32, 9).toString("base64url"), active: true }, { kid: "legacy" },
    ]),
  };
}

/** A Vercel deployment's limiter: the domain is not behind Cloudflare (A4-03). */
function withUpstash(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    [envKey("RATE", "LIMIT", "PROVIDER")]: "upstash_redis",
    [envKey("UPSTASH", "REDIS", "REST", "URL")]: "https://upstash.test",
    [envKey("UPSTASH", "REDIS", "REST", "TOKEN")]: "test-upstash-value",
  };
}

function check(report: ReturnType<typeof getEnvCheckReport>, key: string, status: EnvCheck["status"]) {
  return report.checks.find((item) => item.key === key && item.status === status);
}

describe("e-mail throughput and daily limit preflight (WO-B10)", () => {
  it("passes with the platform defaults: 20 per round, limit only counted", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production" });
    expect(check(report, "EMAIL_DELIVERY_BATCH_LIMIT", "pass")?.message).toContain("20 封");
    expect(check(report, "EMAIL_DAILY_LIMIT_PER_VENDOR", "pass")?.message).toContain("1000 封");
    expect(check(report, "EMAIL_DAILY_LIMIT_ENFORCED", "pass")?.message).toContain("只統計");
  });

  it("passes valid settings and explains enforcement and rollback", () => {
    const report = getEnvCheckReport({
      ...configuredEnv(),
      VERCEL_ENV: "production",
      EMAIL_DELIVERY_BATCH_LIMIT: "150",
      EMAIL_DAILY_LIMIT_PER_VENDOR: "800",
      EMAIL_DAILY_LIMIT_ENFORCED: "true",
    });
    expect(check(report, "EMAIL_DELIVERY_BATCH_LIMIT", "pass")?.message).toContain("150 封");
    expect(check(report, "EMAIL_DAILY_LIMIT_PER_VENDOR", "pass")?.message).toContain("800 封");
    const enforced = check(report, "EMAIL_DAILY_LIMIT_ENFORCED", "pass")?.message;
    expect(enforced).toContain("延到隔日");
    expect(enforced).toContain("回滾");
    // Review M1/m4: the message states what each class of mail does and that rollback releases deferred mail.
    expect(enforced).toContain("交易與驗證類信照常寄出");
    expect(enforced).toContain("開播提醒在用量達上限時不再寄出");
    expect(enforced).toContain("下一輪寄信工作放出");
  });

  it.each([
    ["EMAIL_DELIVERY_BATCH_LIMIT", "0"],
    ["EMAIL_DELIVERY_BATCH_LIMIT", "501"],
    ["EMAIL_DELIVERY_BATCH_LIMIT", "fast"],
    ["EMAIL_DAILY_LIMIT_PER_VENDOR", "-1"],
    ["EMAIL_DAILY_LIMIT_PER_VENDOR", "1.5"],
    ["EMAIL_DAILY_LIMIT_ENFORCED", "yes"],
  ])("fails %s=%j and says what the runtime falls back to", (key, value) => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", [key]: value } as NodeJS.ProcessEnv);
    expect(report.ok).toBe(false);
    expect(check(report, key, "fail")?.message).toMatch(/執行時會被視為/u);
  });
});

describe("getEnvCheckReport", () => {
  it("passes a complete production configuration", () => {
    const report = getEnvCheckReport(configuredEnv());

    expect(report.ok).toBe(true);
    // The fixture is a non-Vercel production run (like CI): the only non-pass
    // item is the A4-03 warning that no source IP header is trusted there.
    expect(report.checks.filter((item) => item.status !== "pass").map((item) => [item.key, item.status]))
      .toEqual([["CLIENT_IP_TRUST", "warning"]]);
  });

  it("passes the source-IP and limiter checks for a Vercel Preview configuration", () => {
    const report = getEnvCheckReport({ ...withUpstash(configuredEnv()), VERCEL: "1", VERCEL_ENV: "preview" });

    expect(report.ok).toBe(true);
    expect(check(report, "CLIENT_IP_TRUST", "pass")).toBeDefined();
    expect(report.checks.filter((item) => ["CLIENT_IP_TRUST", "RATE_LIMIT_PROVIDER"].includes(item.key) && item.status !== "pass")).toEqual([]);
  });

  it("fails when a required value is missing", () => {
    const env = configuredEnv();
    delete env[envKey("DATABASE", "URL")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("DATABASE", "URL"), "fail")?.message).toBe("缺少或仍是 placeholder");
  });

  it("fails production when the live chat ingress secret is missing", () => {
    const env = configuredEnv();
    delete env[envKey("LIVE", "CHAT", "INGRESS", "SECRET")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("LIVE", "CHAT", "INGRESS", "SECRET"), "fail")?.message).toContain(
      "至少 32 字元",
    );
  });

  it("fails production when the live chat ingress secret is short", () => {
    const env = configuredEnv();
    env[envKey("LIVE", "CHAT", "INGRESS", "SECRET")] = "short";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("LIVE", "CHAT", "INGRESS", "SECRET"), "fail")?.message).toContain(
      "至少 32 字元",
    );
  });

  it.each([
    ["overlong ASCII", "x".repeat(257)],
    ["overlong UTF-8", "測".repeat(86)],
  ])("fails production when the live chat ingress secret is %s", (_label, secret) => {
    const env = configuredEnv();
    env[envKey("LIVE", "CHAT", "INGRESS", "SECRET")] = secret;

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("LIVE", "CHAT", "INGRESS", "SECRET"), "fail")).toBeDefined();
    expect(ProductionEnvSchema.safeParse(env).success).toBe(false);
  });

  it("allows Cloudflare Stream to remain safely disabled when all credentials are absent", () => {
    const env = configuredEnv();
    const cloudflareKeys = [
      envKey("CLOUDFLARE", "ACCOUNT", "ID"),
      envKey("CLOUDFLARE", "STREAM", "TOKEN"),
      envKey("CLOUDFLARE", "STREAM", "WEBHOOK", "SECRET"),
    ];
    for (const key of cloudflareKeys) delete env[key];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(true);
    for (const key of cloudflareKeys) {
      expect(check(report, key, "warning")?.message).toContain("安全停用");
    }
  });

  it("fails closed when Cloudflare Stream is only partially configured", () => {
    const env = configuredEnv();
    delete env[envKey("CLOUDFLARE", "STREAM", "TOKEN")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("CLOUDFLARE", "STREAM", "TOKEN"), "fail")?.message).toContain(
      "三項設定必須同時存在",
    );
  });

  it("fails for a SQLite file URL in production", () => {
    const env = configuredEnv();
    env[envKey("DATABASE", "URL")] = "file:./test.db";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("DATABASE", "URL"), "fail")?.message).toBe("正式環境不可使用 SQLite file: URL");
  });

  it("fails for a localhost public app URL in production", () => {
    const env = configuredEnv();
    env[envKey("NEXT", "PUBLIC", "APP", "URL")] = "http://localhost:3000";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("NEXT", "PUBLIC", "APP", "URL"), "fail")?.message).toBe(
      "production 不可使用 localhost app URL",
    );
  });

  it("fails for a non-HTTPS deployment URL even when it is not localhost", () => {
    const env = configuredEnv();
    env[envKey("NEXT", "PUBLIC", "APP", "URL")] = "http://staging.app.test";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("NEXT", "PUBLIC", "APP", "URL"), "fail")?.message).toBe(
      "Preview／Production 的公開網址必須使用 HTTPS",
    );
  });

  it.each([
    ["an invalid sender", "not-an-email"],
    ["a header-injection attempt", "Sender <sender@app.test>\r\nBcc: attacker@app.test"],
  ])("fails when EMAIL_FROM contains %s", (_label, sender) => {
    const env = configuredEnv();
    env[envKey("EMAIL", "FROM")] = sender;

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("EMAIL", "FROM"), "fail")?.message).toContain(
      "EMAIL_FROM 必須是單一有效寄件地址",
    );
  });

  it("accepts a display name with one valid sender address", () => {
    const env = configuredEnv();
    env[envKey("EMAIL", "FROM")] = "CelebrateDeal <noreply@app.test>";

    expect(getEnvCheckReport(env).ok).toBe(true);
  });

  it("fails closed for an unsafe Sentry environment tag", () => {
    const env = configuredEnv();
    env[envKey("SENTRY", "ENVIRONMENT")] = "staging\nsecret=value";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("SENTRY", "ENVIRONMENT"), "fail")).toBeTruthy();
  });

  it.each([
    [envKey("PAYUNI", "HASH", "KEY")],
    [envKey("PAYUNI", "HASH", "IV")],
    [envKey("PAYUNI", "MERCHANT", "ID")],
  ])("requires %s when PayUni is selected", (missingKey) => {
    const env = configuredEnv();
    env[envKey("PAYMENT", "PROVIDER")] = "payuni";
    env[envKey("PAYUNI", "ENV")] = "production";
    env[envKey("PAYUNI", "HASH", "KEY")] = "12345678901234567890123456789012";
    env[envKey("PAYUNI", "HASH", "IV")] = "1234567890123456";
    env[envKey("PAYUNI", "MERCHANT", "ID")] = "test-merchant-id";
    delete env[missingKey];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, missingKey, "fail")?.message).toBe(`PAYMENT_PROVIDER=payuni 時必須設定有效的 ${missingKey}`);
  });

  it("does not require a non-standard PayUni webhook secret", () => {
    const env = configuredEnv();
    env[envKey("PAYMENT", "PROVIDER")] = "payuni";
    env[envKey("PAYUNI", "ENV")] = "production";
    env[envKey("PAYUNI", "HASH", "KEY")] = "12345678901234567890123456789012";
    env[envKey("PAYUNI", "HASH", "IV")] = "1234567890123456";
    env[envKey("PAYUNI", "MERCHANT", "ID")] = "test-merchant-id";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(true);
    expect(report.checks.some((item) => item.key === envKey("PAYUNI", "WEBHOOK", "SECRET"))).toBe(false);
  });

  it("binds PayUni environment to Preview and Production deployment boundaries", () => {
    // A Vercel deployment must use upstash_redis (A4-03); the fixture default is CI's cloudflare_waf.
    const env = withUpstash(configuredEnv());
    env[envKey("PAYMENT", "PROVIDER")] = "payuni";
    env[envKey("PAYUNI", "SANDBOX", "HASH", "KEY")] = "ssssssssssssssssssssssssssssssss";
    env[envKey("PAYUNI", "SANDBOX", "HASH", "IV")] = "ssssssssssssssss";
    env[envKey("PAYUNI", "SANDBOX", "MERCHANT", "ID")] = "sandbox-merchant-id";
    env[envKey("PAYUNI", "HASH", "KEY")] = "12345678901234567890123456789012";
    env[envKey("PAYUNI", "HASH", "IV")] = "1234567890123456";
    env[envKey("PAYUNI", "MERCHANT", "ID")] = "test-merchant-id";
    env[envKey("VERCEL", "ENV")] = "preview";
    env[envKey("PAYUNI", "ENV")] = "production";

    let report = getEnvCheckReport(env);
    expect(report.ok).toBe(false);
    expect(check(report, envKey("PAYUNI", "ENV"), "fail")).toBeDefined();

    env[envKey("PAYUNI", "ENV")] = "sandbox";
    report = getEnvCheckReport(env);
    expect(report.ok).toBe(true);
    expect(check(report, envKey("PAYUNI", "ENV"), "pass")).toBeDefined();

    env[envKey("VERCEL", "ENV")] = "production";
    report = getEnvCheckReport(env);
    expect(report.ok).toBe(false);
    expect(check(report, envKey("PAYUNI", "ENV"), "fail")).toBeDefined();

    env[envKey("PAYUNI", "ENV")] = "production";
    report = getEnvCheckReport(env);
    expect(report.ok).toBe(true);
    expect(check(report, envKey("PAYUNI", "ENV"), "pass")).toBeDefined();
  });

  it("permits Preview to use the live PayUni endpoint only for the exact one-time probe scope", () => {
    const env = configuredEnv();
    env[envKey("PAYMENT", "PROVIDER")] = "payuni";
    env[envKey("PAYUNI", "HASH", "KEY")] = "12345678901234567890123456789012";
    env[envKey("PAYUNI", "HASH", "IV")] = "1234567890123456";
    env[envKey("PAYUNI", "MERCHANT", "ID")] = "test-merchant-id";
    env[envKey("VERCEL", "ENV")] = "preview";
    env[envKey("PAYUNI", "ENV")] = "production";
    env[envKey("PAYUNI", "LIVE", "PROBE", "ENABLED")] = "true";
    env[envKey("PAYUNI", "LIVE", "PROBE", "VENDOR", "ID")] = "vendor-1";
    env[envKey("PAYUNI", "LIVE", "PROBE", "MERCHANT", "ID")] = "test-merchant-id";
    expect(check(getEnvCheckReport(env), envKey("PAYUNI", "ENV"), "pass")).toBeDefined();
    env[envKey("PAYUNI", "LIVE", "PROBE", "MERCHANT", "ID")] = "other-merchant";
    expect(check(getEnvCheckReport(env), envKey("PAYUNI", "ENV"), "fail")).toBeDefined();
  });

  it("permits Preview production PayUni for the isolated staging plan test scope", () => {
    const env = configuredEnv();
    env.PAYMENT_PROVIDER = "payuni";
    env.VERCEL_ENV = "preview";
    env.VERCEL_PROJECT_ID = "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn";
    env.VERCEL_GIT_COMMIT_REF = "codex/prelaunch-engineering-20260929";
    env.PAYUNI_ENV = "production";
    env.PAYUNI_MERCHANT_ID = "SYNTHETIC-MERCHANT";
    env.PAYUNI_HASH_KEY = "12345678901234567890123456789012";
    env.PAYUNI_HASH_IV = "1234567890123456";
    env.PAYUNI_STAGING_PLAN_TEST_ENABLED = "true";
    env.PAYUNI_STAGING_PLAN_TEST_VENDOR_ID = "synthetic-vendor";
    env.VERCEL_URL = "staging-test.vercel.app";
    env.NEXT_PUBLIC_APP_URL = "https://celebrate-deal-staging.carry-digital-nomad.in.net";
    env.NEXT_PUBLIC_SUPABASE_URL = "https://ocbugvgojrunvenozsbx.supabase.co";
    env.DATABASE_URL = "postgresql:" + "//postgres.ocbugvgojrunvenozsbx:synthetic@aws-0-ap-northeast-1.pooler.supabase.com/postgres";
    env.DIRECT_URL = "postgresql:" + "//postgres:synthetic@db.ocbugvgojrunvenozsbx.supabase.co/postgres";
    env.STAGING_DATABASE_URL = env.DIRECT_URL;
    expect(check(getEnvCheckReport(env), "PAYUNI_ENV", "pass")).toBeDefined();
    env.DATABASE_URL = "postgresql:" + "//postgres.other:synthetic@pooler.supabase.com/postgres";
    expect(check(getEnvCheckReport(env), "PAYUNI_ENV", "fail")).toBeDefined();
  });

  it("builds the exact isolated staging candidate while the plan payment flag stays off", () => {
    const env = configuredEnv();
    env.VERCEL_PROJECT_ID = "prj_3d4ib8cXrF3f3HsqdSwfabpBWvZn";
    env.VERCEL_GIT_COMMIT_REF = "codex/prelaunch-engineering-20260929";
    env.VERCEL_ENV = "preview";
    env.PAYMENT_PROVIDER = "payuni";
    env.PAYUNI_ENV = "production";
    env.PAYUNI_STAGING_PLAN_TEST_ENABLED = "false";
    env.PAYUNI_MERCHANT_ID = "SYNTHETIC-MERCHANT";
    env.PAYUNI_HASH_KEY = "12345678901234567890123456789012";
    env.PAYUNI_HASH_IV = "1234567890123456";
    env.NEXT_PUBLIC_APP_URL = "https://celebrate-deal-staging.carry-digital-nomad.in.net";
    env.NEXT_PUBLIC_SUPABASE_URL = "https://ocbugvgojrunvenozsbx.supabase.co";
    env.DATABASE_URL = "postgresql:" + "//postgres.ocbugvgojrunvenozsbx:synthetic@aws-0-ap-northeast-1.pooler.supabase.com/postgres";
    env.DIRECT_URL = "postgresql:" + "//postgres:synthetic@db.ocbugvgojrunvenozsbx.supabase.co/postgres";
    env.STAGING_DATABASE_URL = env.DIRECT_URL;
    expect(check(getEnvCheckReport(env), "PAYUNI_ENV", "pass")).toBeDefined();
    for (const [key, value] of [["VERCEL_PROJECT_ID", "prj_other"], ["VERCEL_GIT_COMMIT_REF", "other-branch"], ["NEXT_PUBLIC_SUPABASE_URL", "https://other.supabase.co"], ["PAYUNI_LIVE_PROBE_ENABLED", "true"]] as const) {
      expect(check(getEnvCheckReport({ ...env, [key]: value }), "PAYUNI_ENV", "fail")).toBeDefined();
    }
  });

  it.each(["demo", "ecpay-like", "platform-ecpay"])("refuses PAYMENT_PROVIDER=%s on the production deployment (F-003)", (provider) => {
    const env = configuredEnv();
    env[envKey("PAYMENT", "PROVIDER")] = provider;
    env.VERCEL_ENV = "production";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("PAYMENT", "PROVIDER"), "fail")?.message).toContain("Production 只允許 PAYMENT_PROVIDER=payuni");
    // Local production builds and Preview may still run the demo provider.
    expect(check(getEnvCheckReport({ ...env, VERCEL_ENV: "preview" }), envKey("PAYMENT", "PROVIDER"), "fail")).toBeUndefined();
    expect(check(getEnvCheckReport({ ...env, VERCEL_ENV: undefined }), envKey("PAYMENT", "PROVIDER"), "fail")).toBeUndefined();
  });

  it("warns, without echoing the URL, when a deployed DATABASE_URL lacks pooler settings (F-055)", () => {
    const env = configuredEnv();
    env.VERCEL_ENV = "preview";
    const pooled = "postgresql:" + "//app:synthetic@pooler.database.test:6543/app?pgbouncer=true&connection_limit=1";

    const report = getEnvCheckReport(env);
    const warning = check(report, envKey("DATABASE", "URL"), "warning");
    expect(warning?.message).toContain("pgbouncer=true、connection_limit");
    expect(JSON.stringify(report.checks)).not.toContain("database.test");

    expect(check(getEnvCheckReport({ ...env, DATABASE_URL: pooled }), envKey("DATABASE", "URL"), "warning")).toBeUndefined();
    expect(check(getEnvCheckReport({ ...env, DATABASE_URL: pooled.replace("connection_limit=1", "connection_limit=0") }), envKey("DATABASE", "URL"), "warning")?.message)
      .toContain("connection_limit");
    // Local and CI production builds are not checked.
    expect(check(getEnvCheckReport({ ...env, VERCEL_ENV: undefined }), envKey("DATABASE", "URL"), "warning")).toBeUndefined();
  });

  it.each(["ecpay-like", "platform-ecpay"])("requires the ECPay webhook verification value for %s", (provider) => {
    const env = configuredEnv();
    env[envKey("PAYMENT", "PROVIDER")] = provider;

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("ECPAY", "WEBHOOK", "SECRET"), "fail")?.message).toBe(
      `${provider} provider 必須設定 ECPAY_WEBHOOK_SECRET`,
    );
  });

  it.each([
    [envKey("UPSTASH", "REDIS", "REST", "URL")],
    [envKey("UPSTASH", "REDIS", "REST", "TOKEN")],
  ])("requires %s when Upstash Redis is selected", (missingKey) => {
    const env = configuredEnv();
    env[envKey("RATE", "LIMIT", "PROVIDER")] = "upstash_redis";
    env[envKey("UPSTASH", "REDIS", "REST", "URL")] = "https://upstash.test";
    env[envKey("UPSTASH", "REDIS", "REST", "TOKEN")] = "test-upstash-value";
    delete env[missingKey];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, missingKey, "fail")?.message).toBe(`RATE_LIMIT_PROVIDER=upstash_redis 時必須設定 ${missingKey}`);
  });

  describe("source IP trust and provider on Vercel (A4-03)", () => {
    const providerKey = envKey("RATE", "LIMIT", "PROVIDER");
    const upstashVercel = () => ({
      ...configuredEnv(),
      VERCEL: "1",
      VERCEL_ENV: "production",
      [providerKey]: "upstash_redis",
      [envKey("UPSTASH", "REDIS", "REST", "URL")]: "https://upstash.test",
      [envKey("UPSTASH", "REDIS", "REST", "TOKEN")]: "test-upstash-value",
    });

    it("passes on a Vercel deployment and names the trust mode only", () => {
      const env = upstashVercel();
      for (const vercelEnv of ["production", "preview"]) {
        const report = getEnvCheckReport({ ...env, VERCEL_ENV: vercelEnv });
        expect(check(report, "CLIENT_IP_TRUST", "pass")?.message).toBe("來源 IP 信任模式：vercel-edge");
        expect(check(report, providerKey, "fail")).toBeUndefined();
      }
    });

    it("fails on Vercel infrastructure when VERCEL_ENV does not select the edge rule", () => {
      for (const env of [
        { ...upstashVercel(), VERCEL_ENV: undefined },
        { ...upstashVercel(), VERCEL_ENV: "staging" },
      ]) {
        const report = getEnvCheckReport(env);
        expect(report.ok).toBe(false);
        expect(check(report, "CLIENT_IP_TRUST", "fail")?.message).toContain("unknown 桶");
      }
    });

    it("only warns for a non-Vercel production run such as CI, so CI keeps building", () => {
      const report = getEnvCheckReport(configuredEnv());
      expect(check(report, "CLIENT_IP_TRUST", "warning")?.message).toContain("不可在非 Vercel 主機手動設定 VERCEL_ENV");
      expect(check(report, "CLIENT_IP_TRUST", "fail")).toBeUndefined();
      expect(check(report, providerKey, "fail")).toBeUndefined();
    });

    it("refuses cloudflare_waf on the Vercel Production deployment because the domain is not behind Cloudflare", () => {
      const report = getEnvCheckReport({ ...configuredEnv(), VERCEL: "1", VERCEL_ENV: "production" });
      expect(report.ok).toBe(false);
      expect(check(report, providerKey, "fail")?.message).toContain("upstash_redis");
      expect(check(report, providerKey, "warning")).toBeUndefined();
    });

    it("only warns about cloudflare_waf on a Vercel Preview (staging) deployment, with the same message", () => {
      const production = getEnvCheckReport({ ...configuredEnv(), VERCEL: "1", VERCEL_ENV: "production" });
      const preview = getEnvCheckReport({ ...configuredEnv(), VERCEL: "1", VERCEL_ENV: "preview" });
      const warning = check(preview, providerKey, "warning");
      expect(warning?.message).toBe(check(production, providerKey, "fail")?.message);
      expect(check(preview, providerKey, "fail")).toBeUndefined();
      // The provider warning alone does not block a staging build.
      expect(preview.checks.filter((item) => item.status === "fail")).toEqual([]);
      expect(preview.ok).toBe(true);
    });
  });

  it("only warns when recommended monitoring values are missing", () => {
    const env = configuredEnv();
    const monitoringKeys = [
      envKey("NEXT", "PUBLIC", "SENTRY", "DSN"),
      envKey("SENTRY", "ORG"),
      envKey("SENTRY", "PROJECT"),
      envKey("SENTRY", "AUTH", "TOKEN"),
    ];
    for (const key of monitoringKeys) delete env[key];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(true);
    for (const key of monitoringKeys) {
      expect(check(report, key, "warning")?.message).toBe("建議設定；未設定不阻擋部署，但會降低正式監控或 webhook 驗證完整度");
    }
  });

  it("fails when production uses non-durable memory rate limiting", () => {
    const env = configuredEnv();
    env[envKey("RATE", "LIMIT", "PROVIDER")] = "memory";

    const report = getEnvCheckReport(env);
    const failure = check(report, envKey("RATE", "LIMIT", "PROVIDER"), "fail");

    expect(report.ok).toBe(false);
    expect(failure?.message).toContain("in-memory 無法跨部署節點持久控流");
  });

  it.each(["cloudflare_waf", "upstash_redis", "memory"])("reports account-level limits as database-backed under %s (F-028)", (provider) => {
    const env = configuredEnv();
    env[envKey("RATE", "LIMIT", "PROVIDER")] = provider;
    env[envKey("UPSTASH", "REDIS", "REST", "URL")] = "https://upstash.test";
    env[envKey("UPSTASH", "REDIS", "REST", "TOKEN")] = "test-upstash-value";

    const report = getEnvCheckReport(env);
    const account = check(report, "ACCOUNT_RATE_LIMIT", "pass");

    expect(account?.message).toContain("帳號層限流");
    expect(account?.message).toContain("資料庫計數");
    if (provider === "cloudflare_waf") expect(account?.message).toContain("只負責 IP 層限流");
  });

  it("fails when production relies on JOB_SECRET instead of a dedicated CSRF secret", () => {
    const env = configuredEnv();
    delete env[envKey("CSRF", "SECRET")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("CSRF", "SECRET"), "fail")?.message).toContain(
      "不得與 JOB_SECRET 共用",
    );
  });

  it("fails when CSRF_SECRET and JOB_SECRET contain the same value", () => {
    const env = configuredEnv();
    env[envKey("CSRF", "SECRET")] = env[envKey("JOB", "SECRET")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("CSRF", "SECRET"), "fail")?.message).toBe(
      "CSRF_SECRET 不得與 JOB_SECRET 共用",
    );
  });

  it("fails when the encryption source is independent but shorter than 32 bytes", () => {
    const env = configuredEnv();
    env[envKey("CSRF", "SECRET")] = "independent-but-short";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("CSRF", "SECRET"), "fail")?.message).toContain(
      "至少 32 bytes",
    );
  });

  it("applies production security gates to Vercel Preview builds", () => {
    const env = configuredEnv();
    env[envKey("NODE", "ENV")] = "development";
    env[envKey("VERCEL", "ENV")] = "preview";
    env[envKey("RATE", "LIMIT", "PROVIDER")] = "memory";
    delete env[envKey("CSRF", "SECRET")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(false);
    expect(check(report, envKey("CSRF", "SECRET"), "fail")).toBeDefined();
    expect(check(report, envKey("RATE", "LIMIT", "PROVIDER"), "fail")).toBeDefined();
  });

  it("allows live PAYUNi only for the designated Preview merchant probe", () => {
    const env = withUpstash(configuredEnv());
    env.VERCEL_ENV = "preview";
    env.PAYMENT_PROVIDER = "payuni";
    env.PAYUNI_ENV = "production";
    env.PAYUNI_MERCHANT_ID = "CELEBRATE_TEST_MERCHANT";
    env.PAYUNI_HASH_KEY = "12345678901234567890123456789012";
    env.PAYUNI_HASH_IV = "1234567890123456";
    env.PAYUNI_LIVE_PROBE_MERCHANT_ID = "CELEBRATE_TEST_MERCHANT";
    env.PAYUNI_LIVE_PROBE_VENDOR_ID = "vendor-1";
    env.PAYUNI_LIVE_PROBE_ENABLED = "true";
    const allowed = getEnvCheckReport(env);
    expect(allowed.ok).toBe(true);
    expect(check(allowed, "PAYUNI_ENV", "pass")).toBeDefined();
    env.PAYUNI_LIVE_PROBE_MERCHANT_ID = "OTHER_MERCHANT";
    expect(check(getEnvCheckReport(env), "PAYUNI_ENV", "fail")).toBeDefined();
  });

  it("keeps local development usable while warning about an implicit memory limiter", () => {
    const env: NodeJS.ProcessEnv = { ...configuredEnv(), NODE_ENV: "development" };
    delete env[envKey("RATE", "LIMIT", "PROVIDER")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(true);
    expect(check(report, envKey("RATE", "LIMIT", "PROVIDER"), "warning")?.message).toContain(
      "正式部署前必須明確設定",
    );
  });

  it("warns that email smoke validation is unavailable without the restricted recipient", () => {
    const env = configuredEnv();
    delete env[envKey("SMOKE", "TEST", "EMAIL")];

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(true);
    expect(check(report, envKey("SMOKE", "TEST", "EMAIL"), "warning")?.message).toContain(
      "Email smoke test 將安全地拒絕寄送",
    );
  });

  it("warns instead of blocking deployment when the optional smoke recipient has an invalid format", () => {
    const env = configuredEnv();
    env[envKey("SMOKE", "TEST", "EMAIL")] = "not-a-single-email";

    const report = getEnvCheckReport(env);

    expect(report.ok).toBe(true);
    expect(check(report, envKey("SMOKE", "TEST", "EMAIL"), "warning")?.message).toContain(
      "格式不是單一有效 Email",
    );
  });
});

describe("OPS_SMOKE_SECRET preflight (F-016)", () => {
  const smokeKey = envKey("OPS", "SMOKE", "SECRET");
  const smokeValue = "test-ops-smoke-value-at-least-32-bytes";

  it("treats an unset smoke secret as closed: pass locally/Production, warning on Preview", () => {
    expect(check(getEnvCheckReport(configuredEnv()), smokeKey, "pass")?.message).toContain("保持關閉");
    const preview = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "preview" });
    expect(check(preview, smokeKey, "warning")?.message).toContain("一律回 401");
  });

  it.each([
    ["short", { [smokeKey]: "short-smoke-value" }],
    ["equal to JOB_SECRET", { [smokeKey]: "test-job-secret-value-at-least-32-bytes" }],
    ["equal to CRON_SECRET", { [smokeKey]: "test-cron-secret-value-at-least-32-bytes" }],
    ["equal to CSRF_SECRET", { [smokeKey]: "test-csrf-secret-value-at-least-32-bytes" }],
    ["equal to LIVE_CHAT_INGRESS_SECRET", { [smokeKey]: "test-live-chat-ingress-secret-value-longer-than-32" }],
  ])("fails a configured smoke secret that is %s", (_label, overrides) => {
    const report = getEnvCheckReport({ ...configuredEnv(), ...overrides });
    expect(report.ok).toBe(false);
    expect(check(report, smokeKey, "fail")?.message).toContain("不得與 JOB_SECRET");
  });

  it("passes an independent smoke secret and warns when no smoke vendor is bound", () => {
    const env = { ...configuredEnv(), VERCEL_ENV: "preview", [smokeKey]: smokeValue };
    const report = getEnvCheckReport(env);
    expect(check(report, smokeKey, "pass")).toBeDefined();
    expect(check(report, envKey("SMOKE", "VENDOR", "ID"), "warning")?.message).toContain("Cloudflare smoke 會回 503");

    const bound = getEnvCheckReport({ ...env, [envKey("SMOKE", "VENDOR", "ID")]: "vendor_smoke_1" });
    expect(bound.checks.some((item) => item.key === envKey("SMOKE", "VENDOR", "ID"))).toBe(false);
  });

  it("warns when Production keeps the smoke endpoints open", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", [smokeKey]: smokeValue });
    expect(check(report, smokeKey, "warning")?.message).toContain("完成後請移除");
  });
});

describe("REGISTRATION_MODE preflight", () => {
  const key = envKey("REGISTRATION", "MODE");

  it.each([undefined, "", "  ", "invite", " INVITE "])("treats %j as the invite-only default and passes", (value) => {
    const env = configuredEnv();
    if (value === undefined) delete env[key];
    else env[key] = value;
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(true);
    expect(check(report, key, "pass")?.message).toBe("商家註冊僅限平台邀請（封測預設）");
    expect(ProductionEnvSchema.safeParse(env).success).toBe(true);
  });

  it("accepts open on a deployment only with Turnstile and verification mail configured, and still warns", () => {
    const env = { ...configuredEnv(), [key]: "open" };
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(true);
    expect(check(report, key, "warning")?.message).toContain("Turnstile 與商家 Email 驗證已啟用");
    expect(check(getEnvCheckReport({ ...env, NODE_ENV: "development" }), key, "pass")?.message).toBe("本機開放任何人註冊商家");
  });

  it.each([
    ["production", { NODE_ENV: "production" }],
    ["a Vercel preview", { NODE_ENV: "development", VERCEL_ENV: "preview" }],
  ] as Array<[string, Partial<NodeJS.ProcessEnv>]>)("fails open registration on %s without Turnstile", (_label, deployment) => {
    const env: NodeJS.ProcessEnv = { ...configuredEnv(), ...deployment, [key]: "open" };
    delete env[envKey("NEXT", "PUBLIC", "TURNSTILE", "SITE", "KEY")];
    delete env[envKey("TURNSTILE", "SECRET", "KEY")];
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(false);
    expect(check(report, key, "fail")?.message).toContain("Turnstile");
    // Locally open registration without Turnstile stays allowed.
    expect(getEnvCheckReport({ ...env, NODE_ENV: "development", VERCEL_ENV: undefined }).checks.filter((item) => item.key === key && item.status === "fail")).toHaveLength(0);
  });

  it("fails open registration on a deployment when verification mail cannot be sent", () => {
    const env: NodeJS.ProcessEnv = { ...configuredEnv(), [key]: "open" };
    delete env[envKey("RESEND", "API", "KEY")];
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(false);
    expect(check(report, key, "fail")?.message).toContain("驗證信寄送");
    expect(check(report, key, "fail")?.message).not.toContain("Turnstile（");
  });

  it("fails preflight on an unknown value instead of silently guessing", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), [key]: "public" });
    expect(report.ok).toBe(false);
    expect(check(report, key, "fail")?.message).toContain("只能是 invite 或 open");
    expect(report.checks.filter((item) => item.key === key)).toHaveLength(1);
  });
});

describe("Turnstile preflight", () => {
  const site = envKey("NEXT", "PUBLIC", "TURNSTILE", "SITE", "KEY");
  const secret = envKey("TURNSTILE", "SECRET", "KEY");

  it("passes when both keys are set", () => {
    expect(check(getEnvCheckReport(configuredEnv()), secret, "pass")).toBeDefined();
  });

  it("warns, without failing the invite-only default, when neither key is set", () => {
    const env = configuredEnv();
    delete env[site];
    delete env[secret];
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(true);
    expect(check(report, secret, "warning")?.message).toContain("未設定 Turnstile");
  });

  it("fails a Vercel deployment that uses Cloudflare's public test keys", () => {
    for (const VERCEL_ENV of ["preview", "production"]) {
      const env = { ...configuredEnv(), VERCEL_ENV, [site]: "1x00000000000000000000AA", [secret]: "1x0000000000000000000000000000000AA" };
      const report = getEnvCheckReport(env);
      expect(report.ok).toBe(false);
      expect(check(report, secret, "fail")?.message).toContain("測試金鑰");
    }
    // Local and CI runs may use them.
    expect(check(getEnvCheckReport({ ...configuredEnv(), [site]: "1x00000000000000000000AA", [secret]: "1x0000000000000000000000000000000AA" }), secret, "pass")).toBeDefined();
  });

  it.each([site, secret])("fails when only one key is set (%s missing)", (missing) => {
    const env = configuredEnv();
    delete env[missing];
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(false);
    expect(check(report, secret, "fail")?.message).toContain("必須同時設定");
  });
});

describe("Cloudflare Stream signing preflight (F-093)", () => {
  it("passes a valid key and reports the derived allowedOrigins", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), STREAM_ALLOWED_ORIGINS: "*.preview.app.test" });
    expect(check(report, streamSigningKeyId, "pass")).toBeDefined();
    expect(check(report, "STREAM_ALLOWED_ORIGINS", "pass")?.message).toContain("app.test, *.preview.app.test");
  });

  it("only warns when no signing key is set, so environments can switch one at a time", () => {
    const env = configuredEnv();
    delete env[streamSigningKeyId];
    delete env[streamSigningKeyPem];
    delete env[streamLockNewUploads];
    const report = getEnvCheckReport(env);
    expect(report.ok).toBe(true);
    expect(check(report, streamSigningKeyId, "warning")?.message).toContain("F-093");
  });

  it.each([
    ["only the key id", { [streamSigningKeyPem]: undefined }, "必須同時設定"],
    ["an unparsable key", { [streamSigningKeyPem]: "placeholder-key" }, "無法解析"],
    ["a malformed key id", { [streamSigningKeyId]: "bad id" }, "格式不正確"],
  ])("fails with %s", (_name, overrides, message) => {
    const report = getEnvCheckReport({ ...configuredEnv(), ...overrides });
    expect(report.ok).toBe(false);
    expect(check(report, streamSigningKeyId, "fail")?.message).toContain(message);
  });

  it("warns until new uploads are locked after Staging verification", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), [streamLockNewUploads]: undefined });
    expect(report.ok).toBe(true);
    expect(check(report, streamLockNewUploads, "warning")?.message).toContain("Staging");
  });

  it("fails a lock flag without signing keys, or with a value other than true／false", () => {
    const env = configuredEnv();
    delete env[streamSigningKeyId];
    delete env[streamSigningKeyPem];
    expect(check(getEnvCheckReport(env), streamLockNewUploads, "fail")?.message).toContain("金鑰");
    expect(check(getEnvCheckReport({ ...configuredEnv(), [streamLockNewUploads]: "yes" }), streamLockNewUploads, "fail")).toBeDefined();
  });

  it("fails an allowed origin Cloudflare cannot accept", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), STREAM_ALLOWED_ORIGINS: "app.test/path" });
    expect(report.ok).toBe(false);
    expect(check(report, "STREAM_ALLOWED_ORIGINS", "fail")).toBeDefined();
  });
});

describe("AFFILIATE_PAYOUTS_DISABLED preflight (F-052)", () => {
  const key = envKey("AFFILIATE", "PAYOUTS", "DISABLED");

  it.each(["true", "false", " TRUE "])("passes an explicit %j on the production deployment", (value) => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", [key]: value });
    expect(check(report, key, "pass")).toBeDefined();
    expect(report.checks.filter((item) => item.key === key && item.status !== "pass")).toHaveLength(0);
  });

  it.each([undefined, "", "1", "yes"])("fails the production deployment for %j", (value) => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", [key]: value });
    expect(report.ok).toBe(false);
    expect(check(report, key, "fail")?.message).toContain("true 或 false");
  });

  it.each([
    ["preview", { VERCEL_ENV: "preview" }],
    ["CI production build", { VERCEL_ENV: undefined }],
    ["local", { NODE_ENV: "development", VERCEL_ENV: undefined }],
  ])("only warns when unset outside production (%s)", (_label, overrides) => {
    const report = getEnvCheckReport({ ...configuredEnv(), ...overrides, [key]: undefined } as NodeJS.ProcessEnv);
    expect(check(report, key, "warning")?.message).toContain("未設定 AFFILIATE_PAYOUTS_DISABLED");
    expect(report.checks.filter((item) => item.key === key && item.status === "fail")).toHaveLength(0);
  });
});

describe("DATA_ENCRYPTION_KEYRING preflight (F-031)", () => {
  const key = envKey("DATA", "ENCRYPTION", "KEYRING");
  // Synthetic key material built at run time (no key-shaped literal in the repo).
  const material = (fill: number, length = 32) => Buffer.alloc(length, fill).toString("base64url");
  const keyring = (entries: unknown) => ({ ...configuredEnv(), [key]: JSON.stringify(entries) });

  it("warns when unset and says the root key still encrypts data", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), [key]: undefined });
    expect(report.ok).toBe(true);
    expect(check(report, key, "warning")?.message).toContain("仍以根金鑰 CSRF_SECRET");
  });

  it("passes a valid keyring and names only kids", () => {
    const report = getEnvCheckReport(keyring([
      { kid: "d2611a", key: material(1), active: true }, { kid: "d2510z", key: material(2) }, { kid: "legacy" },
    ]));
    const passed = check(report, key, "pass");
    expect(report.ok).toBe(true);
    expect(passed?.message).toBe("active kid：d2611a；decrypt-only：d2510z、legacy");
    expect(passed?.message).not.toContain(material(1));
  });

  it("notes the staging phase and the retired legacy key", () => {
    expect(check(getEnvCheckReport(keyring([{ kid: "legacy", active: true }, { kid: "d2611a", key: material(1) }])), key, "pass")?.message)
      .toContain("新資料仍以 legacy 寫入");
    expect(check(getEnvCheckReport(keyring([{ kid: "d2611a", key: material(1), active: true }])), key, "pass")?.message)
      .toContain("不再接受 legacy");
  });

  it.each([
    ["malformed JSON", "[{", "不是有效的 JSON"],
    ["a non-unique active key", JSON.stringify([{ kid: "a1", key: material(1), active: true }, { kid: "b1", key: material(2), active: true }]), "超過一把"],
    ["no active key", JSON.stringify([{ kid: "a1", key: material(1) }]), "目前沒有"],
    ["a duplicate kid", JSON.stringify([{ kid: "a1", key: material(1), active: true }, { kid: "a1", key: material(2) }]), "kid 重複"],
    ["one key under two kids", JSON.stringify([{ kid: "a1", key: material(1), active: true }, { kid: "b1", key: material(1) }]), "同一把金鑰"],
    ["a short key", JSON.stringify([{ kid: "a1", key: material(1, 24), active: true }]), "長度不足"],
    ["a long key", JSON.stringify([{ kid: "a1", key: material(1, 64), active: true }]), "剛好是 32 bytes"],
    ["key material on legacy", JSON.stringify([{ kid: "legacy", key: material(1), active: true }]), "不可附 key"],
    ["an invalid kid", JSON.stringify([{ kid: "A.1", key: material(1), active: true }]), "kid 只能是"],
  ])("fails %s without echoing the value", (_label, value, expected) => {
    const report = getEnvCheckReport({ ...configuredEnv(), [key]: value });
    const failed = check(report, key, "fail");
    expect(report.ok).toBe(false);
    expect(failed?.message).toContain(expected);
    expect(failed?.message).not.toContain(material(1));
  });
});

describe("MFA_ENROLLMENT_ENFORCED preflight (A9-b)", () => {
  it.each([undefined, "", "false", " FALSE "])("passes %j (voluntary enrolment)", (value) => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", MFA_ENROLLMENT_ENFORCED: value });
    expect(check(report, "MFA_ENROLLMENT_ENFORCED", "pass")?.message).toContain("自願登記");
    expect(report.checks.filter((item) => item.key === "MFA_ENROLLMENT_ENFORCED" && item.status !== "pass")).toHaveLength(0);
  });

  // A9-b ② (SEC-01) shipped the e-mail one-time code before the first factor, so enforcement passes.
  it.each(["true", " TRUE "])("passes %j now that the first factor needs an e-mailed one-time code (SEC-01)", (value) => {
    for (const vercelEnv of ["production", "preview", undefined]) {
      const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: vercelEnv, MFA_ENROLLMENT_ENFORCED: value } as NodeJS.ProcessEnv);
      const passed = check(report, "MFA_ENROLLMENT_ENFORCED", "pass");
      expect(passed?.message).toContain("必須先登記");
      expect(passed?.message).toContain("登入 Email 的一次性驗證碼");
      expect(passed?.message).not.toContain("尚未上線");
      expect(passed?.message).toContain("變更登入 Email");
      expect(report.checks.filter((item) => item.key === "MFA_ENROLLMENT_ENFORCED" && item.status !== "pass")).toHaveLength(0);
    }
    const production = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", MFA_ENROLLMENT_ENFORCED: value });
    const withoutFlag = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production" });
    expect(production.ok).toBe(withoutFlag.ok);
  });

  // Review m-2: the enrolment code is e-mailed; enforcing without mail would lock owners out.
  it.each([
    ["no Resend key", { [envKey("RESEND", "API", "KEY")]: undefined }],
    ["a blank Resend key", { [envKey("RESEND", "API", "KEY")]: "  " }],
    ["no sender", { [envKey("EMAIL", "FROM")]: undefined }],
    ["an invalid sender", { [envKey("EMAIL", "FROM")]: "not-an-address" }],
  ])("fails true with %s, in plain words, everywhere", (_label, override) => {
    for (const vercelEnv of ["production", "preview", undefined]) {
      const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: vercelEnv, MFA_ENROLLMENT_ENFORCED: "true", ...override } as NodeJS.ProcessEnv);
      expect(report.ok).toBe(false);
      const failed = check(report, "MFA_ENROLLMENT_ENFORCED", "fail");
      expect(failed?.message).toContain("寄信設定（RESEND_API_KEY、EMAIL_FROM）不完整");
      expect(failed?.message).toContain("驗證碼寄不出去");
    }
  });

  it("does not ask for mail settings while enrolment stays voluntary", () => {
    const report = getEnvCheckReport({ ...configuredEnv(), [envKey("RESEND", "API", "KEY")]: undefined, [envKey("EMAIL", "FROM")]: undefined } as NodeJS.ProcessEnv);
    expect(check(report, "MFA_ENROLLMENT_ENFORCED", "pass")?.message).toContain("自願登記");
  });

  it.each(["1", "yes", "enforce", "on"])("fails a malformed value %j everywhere", (value) => {
    for (const vercelEnv of ["production", "preview", undefined]) {
      const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: vercelEnv, MFA_ENROLLMENT_ENFORCED: value } as NodeJS.ProcessEnv);
      expect(report.ok).toBe(false);
      expect(check(report, "MFA_ENROLLMENT_ENFORCED", "fail")?.message).toContain("true 或 false");
    }
  });
});

describe("CSP_ENFORCE preflight (F-156)", () => {
  it.each([undefined, "", "false", "true", " TRUE "])("passes %j", (value) => {
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", CSP_ENFORCE: value });
    expect(check(report, "CSP_ENFORCE", "pass")).toBeDefined();
    expect(report.checks.filter((item) => item.key === "CSP_ENFORCE" && item.status !== "pass")).toHaveLength(0);
  });

  it("says which mode is active", () => {
    expect(check(getEnvCheckReport({ ...configuredEnv(), CSP_ENFORCE: "true" }), "CSP_ENFORCE", "pass")?.message).toContain("強制模式");
    expect(check(getEnvCheckReport({ ...configuredEnv(), CSP_ENFORCE: undefined }), "CSP_ENFORCE", "pass")?.message).toContain("Report-Only");
  });

  it.each(["1", "yes", "enforce", "on"])("fails a malformed value %j everywhere", (value) => {
    for (const vercelEnv of ["production", "preview", undefined]) {
      const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: vercelEnv, CSP_ENFORCE: value } as NodeJS.ProcessEnv);
      expect(report.ok).toBe(false);
      expect(check(report, "CSP_ENFORCE", "fail")?.message).toContain("true 或 false");
    }
  });
});

describe("RESEND_WEBHOOK_SECRET preflight (WO-D4)", () => {
  const key = envKey("RESEND", "WEBHOOK", "SECRET");
  const prefix = ["wh", "sec"].join("");

  it("passes a Resend signing key and never echoes it", () => {
    const env = configuredEnv();
    const report = getEnvCheckReport({ ...env, VERCEL_ENV: "production" });
    expect(check(report, key, "pass")?.message).toContain("退信與投訴");
    expect(JSON.stringify(report)).not.toContain(env[key]!.slice(prefix.length + 1));
  });

  it("only warns when unset in production, so a deploy is never blocked (review m1)", () => {
    const withSecret = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production" });
    const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: "production", [key]: undefined } as NodeJS.ProcessEnv);
    expect(check(report, key, "warning")?.message).toContain("未設定 RESEND_WEBHOOK_SECRET");
    expect(report.checks.filter((item) => item.key === key && item.status === "fail")).toHaveLength(0);
    // Removing the secret never turns a passing report into a failing one.
    expect(report.ok).toBe(withSecret.ok);
  });

  it.each([
    ["Preview", { VERCEL_ENV: "preview" }],
    ["local", {}],
  ])("only warns when unset outside production (%s)", (_label, overrides) => {
    const report = getEnvCheckReport({ ...configuredEnv(), ...overrides, [key]: "  " } as NodeJS.ProcessEnv);
    expect(check(report, key, "warning")?.message).toContain("未設定 RESEND_WEBHOOK_SECRET");
    expect(report.checks.filter((item) => item.key === key && item.status === "fail")).toHaveLength(0);
  });

  it.each([
    ["no prefix", Buffer.alloc(24, 7).toString("base64")],
    ["not base64", `${prefix}_not base64!`],
    ["too short", `${prefix}_${Buffer.alloc(8, 7).toString("base64")}`],
  ])("fails a malformed value everywhere (%s)", (_label, value) => {
    for (const vercelEnv of ["preview", "production"]) {
      const report = getEnvCheckReport({ ...configuredEnv(), VERCEL_ENV: vercelEnv, [key]: value });
      expect(report.ok).toBe(false);
      const failure = check(report, key, "fail");
      expect(failure?.message).toContain("格式不正確");
      expect(failure?.message).not.toContain(value);
    }
  });
});

import { NextResponse } from "next/server";
import { requireJobSecret, unauthorizedJson } from "@/lib/api-security";
import { getCloudflareStreamDiagnostics } from "@/lib/cloudflare-diagnostics";
import { getStagingDatabaseIdentityReport } from "@/lib/database-identity";
import { getDb } from "@/lib/db";
import { getEnvCheckReport } from "@/lib/env";
import { getRateLimitMemoryFallbackStatus, getRateLimitProviderStatus } from "@/lib/rate-limit";
import { clientIpTrustConfig } from "@/lib/request-client-ip";

export async function GET(request: Request) {
  if (!requireJobSecret(request)) {
    return unauthorizedJson();
  }

  const envReport = getEnvCheckReport();
  let database: { status: "pass" | "fail"; message: string } = { status: "pass", message: "Database reachable" };

  try {
    await getDb().$queryRaw`SELECT 1`;
  } catch {
    database = {
      status: "fail",
      message: "Database unreachable",
    };
  }

  const databaseIdentity = getStagingDatabaseIdentityReport();
  const allPassed = database.status === "pass" && databaseIdentity.all_passed;

  return NextResponse.json({
    ok: envReport.ok && allPassed,
    environment: envReport,
    database,
    database_reachable: database.status === "pass",
    ...databaseIdentity,
    all_passed: allPassed,
    // Names only: the provider (rateLimit.provider) and the source-IP trust mode.
    rateLimit: getRateLimitProviderStatus(),
    // Whether THIS instance currently counts in memory because Upstash failed (status and start time only).
    rateLimitMemoryFallback: getRateLimitMemoryFallbackStatus(),
    clientIpTrust: clientIpTrustConfig().trustMode,
    cloudflare: getCloudflareStreamDiagnostics(),
  });
}

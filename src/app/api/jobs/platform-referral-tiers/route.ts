import { NextResponse } from "next/server";
import { requireCronSecret, requireJobSecret, unauthorizedJson } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import { ensurePlatformReferralMonths } from "@/lib/platform-referral-tier-job";

// A21-10: stores this month's level of the platform referrers who have none
// yet (src/lib/platform-referral-tier-job.ts). At most 200 referrers per run,
// a few short queries each; safe to repeat. A checkout or payment that comes
// first stores the same row, so a missed run changes no amount.
export const maxDuration = 60;

async function storeMonthlyLevels() {
  try {
    const summary = await ensurePlatformReferralMonths(getDb(), { now: new Date() });
    return NextResponse.json({ ok: true, ...summary }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    try {
      captureOperationalError(error, { source: "platform_referral_tiers_job", operation: "scan", status: "failed" });
    } catch {
      // The HTTP contract below stays fail-closed even when monitoring is unavailable.
    }
    return NextResponse.json(
      { ok: false, error: "platform_referral_tiers_failed" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/** Vercel Cron entry: Vercel sends GET with `Authorization: Bearer CRON_SECRET`. */
export async function GET(request: Request) {
  if (!requireCronSecret(request)) return unauthorizedJson();
  return storeMonthlyLevels();
}

/** Controlled job runner entry (Cloudflare Worker / GitHub Actions schedule or manual operations). */
export async function POST(request: Request) {
  if (!requireJobSecret(request)) return unauthorizedJson();
  return storeMonthlyLevels();
}

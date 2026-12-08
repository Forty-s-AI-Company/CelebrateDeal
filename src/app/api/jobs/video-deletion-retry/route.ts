import { NextResponse } from "next/server";
import { requireCronSecret, requireJobSecret, unauthorizedJson } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import { runVideoDeletionRetry } from "@/lib/video-deletion-retry";

// A9-06: retries permanent video deletions stuck in "deleting" (Cloudflare
// Stream failed or timed out). At most 20 videos per run, no new Cloudflare
// call after 40 s, per-video back-off and attempt cap; see
// src/lib/video-deletion-retry.ts. 60 s covers the budget plus one in-flight
// call and stays under the scheduler's 120 s wait (scripts/scheduled-jobs-runner.mjs).
export const maxDuration = 60;

async function retryStuckVideoDeletions() {
  try {
    const summary = await runVideoDeletionRetry({ db: getDb() });
    return NextResponse.json({ ok: true, ...summary }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    try {
      captureOperationalError(error, { source: "video_deletion_retry_job", operation: "scan", status: "failed" });
    } catch {
      // The HTTP contract below stays fail-closed even when monitoring is unavailable.
    }
    return NextResponse.json(
      { ok: false, error: "video_deletion_retry_failed" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/** Vercel Cron entry: Vercel sends GET with `Authorization: Bearer CRON_SECRET`. */
export async function GET(request: Request) {
  if (!requireCronSecret(request)) return unauthorizedJson();
  return retryStuckVideoDeletions();
}

/** Controlled job runner entry (Cloudflare Worker / GitHub Actions schedule or manual operations). */
export async function POST(request: Request) {
  if (!requireJobSecret(request)) return unauthorizedJson();
  return retryStuckVideoDeletions();
}

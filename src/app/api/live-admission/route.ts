import { NextResponse } from "next/server";
import { z } from "zod";
import { readJsonBody, requireSameOriginRequest } from "@/lib/api-security";
import { admitLiveViewer, LIVE_VIEWER_SESSION_TTL_MS, LiveQuotaAdmissionError, liveViewerCookieOptions, liveViewerSessionCookieName, liveViewerTokenFromRequest, releaseLiveViewer } from "@/lib/live-quota-admission";
import { getDb } from "@/lib/db";
import { evergreenSessionTokenFromRequest } from "@/lib/evergreen-viewer-session";
import { registrationSessionTokenFromRequest, sessionHintTokenFromRequest } from "@/lib/live-fixed-sessions-store";
import { recordAttendanceForAdmission } from "@/lib/live-registration-attendance";
import { createLiveViewerPass, LIVE_VIEWER_PASS_COOKIE, liveViewerPassCookieName, liveViewerPassCookieOptions } from "@/lib/live-viewer-pass";
import { checkRateLimit } from "@/lib/rate-limit";

const LiveAdmissionPayload = z.object({
  vendorId: z.string().min(1).max(128),
  liveId: z.string().min(1).max(128),
}).strict();

function errorResponse(error: LiveQuotaAdmissionError) {
  if (error.code === "live_not_found") {
    return NextResponse.json({ error: "Playback source not found" }, { status: 404 });
  }
  if (error.code === "admission_busy") {
    return NextResponse.json({ error: "Playback temporarily unavailable" }, { status: 503 });
  }
  return NextResponse.json({ error: "Playback temporarily unavailable" }, { status: 429 });
}

/** A refused or failed admission also ends read-poll access (R461-05). */
function withoutViewerPass(request: Request, response: NextResponse, liveId: string) {
  const expired = liveViewerPassCookieOptions(request, 0);
  response.cookies.set(liveViewerPassCookieName(liveId), "", expired);
  // A pass issued before the per-Live cookie rollout must not outlive a refusal either.
  response.cookies.set(LIVE_VIEWER_PASS_COOKIE, "", expired);
  return response;
}

async function readPayload(request: Request) {
  const parsed = LiveAdmissionPayload.safeParse(await readJsonBody(request));
  return parsed.success ? parsed.data : null;
}

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  const limited = await checkRateLimit(request, "live-admission", 120, 60_000);
  if (limited) return limited;

  const payload = await readPayload(request);
  if (!payload) return NextResponse.json({ error: "Invalid admission request" }, { status: 400 });

  try {
    const result = await admitLiveViewer(getDb(), {
      ...payload,
      token: liveViewerTokenFromRequest(request, payload.liveId),
      evergreenToken: evergreenSessionTokenFromRequest(request, payload.liveId),
      registrationToken: registrationSessionTokenFromRequest(request),
      // A2-10: a personal watch link's device follows its registration's own fixed session.
      sessionHintToken: sessionHintTokenFromRequest(request, payload.liveId),
    });
    // Q-11: a granted admission is the proof a registrant watched (form_no_show),
    // and while the viewer's own session plays (not the replay) each renewal
    // credits the registration's server-counted watch time
    // (viewer_watch_progress). Never throws and never changes this response.
    await recordAttendanceForAdmission({
      request,
      vendorId: payload.vendorId,
      liveId: payload.liveId,
      creditWatchTime: result.runtimeState === "playing",
      // A fixed-session Live credits only the registration whose own session is the one admitted.
      playingFixedSessionId: result.fixedSessionId,
    });
    const response = NextResponse.json({ ok: true });
    // Per-Live cookies (A7-06): another Live open in this browser keeps its own
    // token. The legacy shared cookies are left to expire on their own.
    response.cookies.set(liveViewerSessionCookieName(payload.liveId), result.token, liveViewerCookieOptions(request));
    // Renewed with every admission: read polls verify this signature instead
    // of reading the viewer session row (F-091).
    response.cookies.set(liveViewerPassCookieName(payload.liveId), createLiveViewerPass({
      vendorId: payload.vendorId,
      liveId: payload.liveId,
      viewerSessionId: result.sessionId,
      admissionToken: result.token,
      sessionExpiresAt: result.expiresAt,
    }), liveViewerPassCookieOptions(request, Math.ceil(LIVE_VIEWER_SESSION_TTL_MS / 1_000)));
    return response;
  } catch (error) {
    if (error instanceof LiveQuotaAdmissionError) return withoutViewerPass(request, errorResponse(error), payload.liveId);
    return withoutViewerPass(request, NextResponse.json({ error: "Unable to admit playback" }, { status: 500 }), payload.liveId);
  }
}

export async function DELETE(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;

  const payload = await readPayload(request);
  if (!payload) return NextResponse.json({ error: "Invalid admission request" }, { status: 400 });

  await releaseLiveViewer(getDb(), {
    ...payload,
    token: liveViewerTokenFromRequest(request, payload.liveId),
  });
  return withoutViewerPass(request, NextResponse.json({ ok: true }), payload.liveId);
}

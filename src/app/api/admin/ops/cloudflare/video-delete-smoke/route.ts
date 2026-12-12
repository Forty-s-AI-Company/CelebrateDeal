import { NextResponse } from "next/server";
import { readJsonBody, requireOpsSmokeSecret, unauthorizedJson } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { bindOpsSmokeVendor } from "@/lib/ops-smoke";
import { isStagingStreamSmokeRuntime, runStreamDeleteSmoke, StreamDeleteSmokeRequest } from "@/lib/stream-delete-smoke";

export const runtime = "nodejs";
// One app-path DELETE plus three bounded probes (each at most 10–15 s) against Cloudflare.
export const maxDuration = 60;

const noStore = { "Cache-Control": "private, no-store" };

/**
 * A13-02 staging-only: archive and permanently delete one video the Stream
 * delete smoke runner just created (A8-09 path), then probe the same uid.
 * Any deployment that is not the staging project (Production, other Previews,
 * local) answers 404 before authentication, reading the body or touching the database.
 */
export async function POST(request: Request) {
  if (!isStagingStreamSmokeRuntime()) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: noStore });
  }
  if (!requireOpsSmokeSecret(request)) return unauthorizedJson();

  const bound = bindOpsSmokeVendor(await readJsonBody(request));
  if (!bound.ok) return bound.response;
  const parsed = StreamDeleteSmokeRequest.safeParse(bound.payload);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid delete smoke request" }, { status: 400, headers: noStore });
  }

  try {
    const result = await runStreamDeleteSmoke({ db: getDb(), ...parsed.data });
    if (!result.ok) {
      // 404 is reserved for "not the staging deployment"; a missing or foreign video is a 409 with its reason.
      const status = result.reason === "not_configured" ? 503 : 409;
      return NextResponse.json({ ok: false, error: result.reason }, { status, headers: noStore });
    }
    return NextResponse.json(result, { headers: noStore });
  } catch {
    return NextResponse.json({ ok: false, error: "delete_smoke_failed" }, { status: 503, headers: noStore });
  }
}

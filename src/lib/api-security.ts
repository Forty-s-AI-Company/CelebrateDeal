import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { opsSmokeSecret } from "./ops-smoke-config";

export const CLIENT_REQUEST_HEADER = "x-celebratedeal-client";
export const CLIENT_REQUEST_HEADER_VALUE = "web";
export const MAX_JSON_BODY_BYTES = 64 * 1024;

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function bearerToken(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2) return null;

  const scheme = parts[0]!;
  const token = parts[1]!;
  return scheme.toLowerCase() === "bearer" && token ? token : null;
}

export function isAuthorizedBearer(request: Request, secret: string | undefined) {
  if (!secret) return false;
  const token = bearerToken(request);
  return Boolean(token && safeEqual(token, secret));
}

export function requireJobSecret(request: Request) {
  return isAuthorizedBearer(request, process.env.JOB_SECRET);
}

export function requireCronSecret(request: Request) {
  return isAuthorizedBearer(request, process.env.CRON_SECRET);
}

/** F-016: smoke endpoints use OPS_SMOKE_SECRET only; see ops-smoke-config. */
export function requireOpsSmokeSecret(request: Request) {
  return isAuthorizedBearer(request, opsSmokeSecret());
}

export function requireSharedSecretHeader(request: Request, headerName: string, secret: string | undefined) {
  if (!secret) return false;
  const incoming = request.headers.get(headerName);
  return Boolean(incoming && safeEqual(incoming, secret));
}

export function unauthorizedJson(message = "Unauthorized") {
  return NextResponse.json({ error: message }, { status: 401 });
}

function originFrom(value: string | null) {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function requestOrigin(request: Request) {
  return originFrom(request.headers.get("origin")) ?? originFrom(request.headers.get("referer"));
}

function allowedRequestOrigins(request: Request) {
  const origins = new Set<string>();
  const requestUrl = new URL(request.url);
  origins.add(requestUrl.origin);

  // Some local reverse proxies and loopback bridges build request.url from an
  // internal origin while preserving the browser-visible Host header. Treat
  // that actual Host as same-origin, but never trust forwarded host headers.
  const host = request.headers.get("host");
  if (host) {
    const protocol = host.includes("localhost") || host.startsWith("127.") ? "http" : "https";
    origins.add(`${protocol}://${host}`);
  }

  const configured = originFrom(process.env.NEXT_PUBLIC_APP_URL ?? null);
  if (configured) origins.add(configured);

  return origins;
}

/**
 * The browser's exact `Origin` header when it is one of the same origins
 * accepted by requireSameOriginRequest; otherwise null. Referer is never a
 * substitute here, so callers can safely redirect back to the returned origin.
 */
export function trustedRequestOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || originFrom(origin) !== origin) return null;
  return allowedRequestOrigins(request).has(origin) ? origin : null;
}

/**
 * WO-D1 review m1: a GET with side effects (a personal-data download plus an
 * audit row) must start on this site. The session cookie is SameSite=Lax, so
 * a cross-site link or redirect would otherwise carry it. Accepts only
 * `Sec-Fetch-Site: same-origin` or `none` (typed or bookmarked), and any
 * Origin or Referer that is present must be one of this app's origins.
 * Browsers that send none of these headers are let through.
 */
export function isSameSiteNavigation(request: Request) {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const allowed = allowedRequestOrigins(request);
  for (const header of ["origin", "referer"]) {
    const value = request.headers.get(header);
    if (value === null) continue;
    const origin = originFrom(value);
    if (!origin || !allowed.has(origin)) return false;
  }
  return true;
}

export function requireSameOriginRequest(request: Request, options: { requireClientHeader?: boolean } = {}) {
  const incomingOrigin = requestOrigin(request);
  if (options.requireClientHeader && request.headers.get(CLIENT_REQUEST_HEADER) !== CLIENT_REQUEST_HEADER_VALUE) {
    return NextResponse.json({ error: "Missing trusted client header" }, { status: 403 });
  }

  if (options.requireClientHeader && !incomingOrigin) {
    return NextResponse.json({ error: "Missing request origin" }, { status: 403 });
  }

  if (incomingOrigin && !allowedRequestOrigins(request).has(incomingOrigin)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }

  return null;
}

/**
 * 以固定記憶體上限讀取 JSON。任何空白、畸形或超過上限的內容都正規化為
 * 空物件，再由各 route 的 Zod schema 回傳一致的 400。
 */
async function readBoundedBody(request: Request, maxBytes: number) {
  const contentLength = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    return null;
  }

  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function readJsonBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const bytes = await readBoundedBody(request, maxBytes);
  if (!bytes) return {};
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

/**
 * 讀取需要保留原始內容的 webhook／安全回報，並沿用相同的固定記憶體上限。
 * `null` 代表內容超量或串流讀取失敗，呼叫端應直接拒絕，不能繼續驗證簽章。
 */
export async function readTextBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<string | null> {
  const bytes = await readBoundedBody(request, maxBytes);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

export async function readFormDataBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
) {
  const bytes = await readBoundedBody(request, maxBytes);
  if (!bytes) return null;
  try {
    return await new Response(bytes, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    return null;
  }
}

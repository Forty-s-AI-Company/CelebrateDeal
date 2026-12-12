import { z } from "zod";
import { getStreamPlaybackSecurity, type StreamPlaybackSecurity } from "@/lib/cloudflare-stream-signing-config";

const CloudflareVideoDetails = z.object({
  uid: z.string(),
  status: z.object({ state: z.string().optional() }).optional(),
  thumbnail: z.string().optional(),
  duration: z.number().optional(),
  readyToStream: z.boolean().optional(),
  playback: z.object({
    hls: z.string().optional(),
    dash: z.string().optional(),
  }).optional(),
});

const CLOUDFLARE_UPLOAD_HOSTS = new Set([
  "upload.videodelivery.net",
  "upload.cloudflarestream.com",
]);

const CloudflareUploadUrl = z.string().url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && CLOUDFLARE_UPLOAD_HOSTS.has(url.hostname.toLowerCase());
});

const CloudflareDirectUpload = z.object({
  uid: z.string().min(1),
  uploadURL: CloudflareUploadUrl,
});

const CloudflareResumableUpload = z.object({
  uid: z.string().trim().min(1).max(128),
  uploadURL: CloudflareUploadUrl,
});

const CloudflareLiveInput = z.object({
  uid: z.string().min(1),
  rtmps: z.object({
    url: z.string().optional(),
    streamKey: z.string().optional(),
  }).optional(),
  webRTC: z.object({ url: z.string().optional() }).optional(),
});

export type CloudflareStreamErrorCode =
  | "configuration"
  | "network"
  | "provider_rejected"
  | "invalid_response";

export class CloudflareStreamError extends Error {
  constructor(
    public readonly code: CloudflareStreamErrorCode,
    public readonly providerStatus: number | null = null,
  ) {
    super(`Cloudflare Stream request failed (${code}).`);
    this.name = "CloudflareStreamError";
  }
}

/** True when the account id and API token are both set (values are never read out). */
export function cloudflareStreamConfigured(env: Readonly<Record<string, string | undefined>> = process.env) {
  return Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_STREAM_TOKEN);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const STREAM_VIDEO_UID_PATTERN = /^[a-f0-9]{32}$/i;
/**
 * Cloudflare Stream 回報「影片不存在」的錯誤碼；上線前須在 staging 以已刪除的 uid 實測確認
 * （`staging-stream-delete-smoke.yml`，見 docs/operations/stream-video-delete-smoke-runbook.md）。
 */
const STREAM_VIDEO_NOT_FOUND_CODE = 10003;

function cloudflareEnv() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_STREAM_TOKEN;
  if (!accountId || !token) {
    throw new CloudflareStreamError("configuration");
  }
  return { accountId, token };
}

async function cloudflareRequest(
  path: string,
  init?: RequestInit,
  { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<unknown> {
  const { accountId, token } = cloudflareEnv();
  let response: Response;
  try {
    response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...init?.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CloudflareStreamError("network");
  }

  const json = await response.json().catch(() => null) as {
    success?: unknown;
    result?: unknown;
  } | null;
  if (!response.ok || !json || json.success === false) {
    throw new CloudflareStreamError("provider_rejected", response.status);
  }
  if (!("result" in json)) {
    throw new CloudflareStreamError("invalid_response", response.status);
  }
  return json.result;
}

export async function createDirectCreatorUpload(maxDurationSeconds = 60 * 60) {
  // F-093：簽章啟用時新影片一律 requireSignedURLs＋allowedOrigins；未啟用時請求內容不變。
  const security = getStreamPlaybackSecurity();
  const result = await cloudflareRequest("/stream/direct_upload", {
    method: "POST",
    body: JSON.stringify({ maxDurationSeconds, ...security }),
  });
  const parsed = CloudflareDirectUpload.safeParse(result);
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  return parsed.data;
}

function encodeTusMetadata(value: string) {
  return Buffer.from(value, "utf8").toString("base64");
}

/** tus 的 Cloudflare 擴充 metadata：`requiresignedurls` 不帶值，`allowedorigins` 為逗號分隔清單。 */
function tusSecurityMetadata(security: StreamPlaybackSecurity | null) {
  if (!security) return [];
  return [
    "requiresignedurls",
    ...(security.allowedOrigins.length > 0
      ? [`allowedorigins ${encodeTusMetadata(security.allowedOrigins.join(","))}`]
      : []),
  ];
}

export async function createResumableCreatorUpload(input: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  maxDurationSeconds: number;
}) {
  const { accountId, token } = cloudflareEnv();
  const security = getStreamPlaybackSecurity();
  let response: Response;
  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream?direct_user=true`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": String(input.sizeBytes),
          "Upload-Metadata": [
            `name ${encodeTusMetadata(input.fileName)}`,
            `filetype ${encodeTusMetadata(input.mimeType)}`,
            `maxDurationSeconds ${encodeTusMetadata(String(input.maxDurationSeconds))}`,
            ...tusSecurityMetadata(security),
          ].join(","),
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch {
    throw new CloudflareStreamError("network");
  }

  if (!response.ok) {
    throw new CloudflareStreamError("provider_rejected", response.status);
  }

  const parsed = CloudflareResumableUpload.safeParse({
    uid: response.headers.get("stream-media-id"),
    uploadURL: response.headers.get("location"),
  });
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", response.status);
  }
  return parsed.data;
}

/** `GET /stream/{uid}`; read-only. `timeoutMs` shortens the default 15 s cap for request-path callers. */
export async function getStreamVideoStatus(uid: string, options: { timeoutMs?: number } = {}) {
  const result = await cloudflareRequest(`/stream/${encodeURIComponent(uid)}`, undefined, options);
  const parsed = CloudflareVideoDetails.safeParse(result);
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  return parsed.data;
}

/**
 * `DELETE /stream/{uid}`：永久刪除 Stream 上的影片檔案（不可復原）。
 * 成功回覆可能沒有 JSON 內容，所以不走 `cloudflareRequest` 的 `result` 檢查；
 * 404 代表檔案已不存在，回傳 `not_found` 讓呼叫端視為已刪除。其他失敗一律丟出
 * `CloudflareStreamError`（逾時與網路錯誤為 `network`），呼叫端可重試。
 */
export async function deleteStreamVideo(
  uid: string,
  {
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    observe,
  }: {
    timeoutMs?: number;
    /**
     * A13-02：只給 staging 刪除 smoke 記錄 Cloudflare 實際回應的形狀（狀態碼、錯誤碼）。
     * 不影響判斷結果；observer 丟出的錯誤會被忽略。
     */
    observe?: (response: { status: number; bodyText: string }) => void;
  } = {},
): Promise<"deleted" | "not_found"> {
  const { accountId, token } = cloudflareEnv();
  // 真正的 Stream uid 是 32 位十六進位；其他格式不可能對應到檔案，不必送出請求。
  if (!STREAM_VIDEO_UID_PATTERN.test(uid)) return "not_found";
  let response: Response;
  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/${encodeURIComponent(uid)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch {
    throw new CloudflareStreamError("network");
  }
  const bodyText = await response.text().catch(() => "");
  try {
    observe?.({ status: response.status, bodyText });
  } catch {
    // 觀察只是記錄用，不能改變刪除結果。
  }
  return interpretStreamDeleteResponse(response.status, parseJsonOrNull(bodyText));
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * `DELETE /stream/{uid}` 回應的判斷規則（純函式，`deleteStreamVideo` 與 staging smoke 共用）。
 * 回傳 `deleted`／`not_found`，其他情況丟出 `CloudflareStreamError`。
 */
export function interpretStreamDeleteResponse(status: number, body: unknown): "deleted" | "not_found" {
  const record = body && typeof body === "object" && !Array.isArray(body)
    ? body as { success?: unknown; errors?: unknown }
    : null;
  if (status === 404) {
    // 帳號 ID 錯誤、路徑錯誤、閘道或代理也會回 404。只有回應本文明確帶著
    // 「影片不存在」的錯誤碼才算已刪除；空本文、非 JSON 或其他錯誤碼一律當失敗（可重試），
    // 寧可讓商家重試，也不要在檔案其實還在時把紀錄標成已刪除。
    const errors = Array.isArray(record?.errors) ? record.errors as Array<{ code?: unknown } | null> : [];
    if (errors.some((error) => error?.code === STREAM_VIDEO_NOT_FOUND_CODE)) return "not_found";
    throw new CloudflareStreamError("provider_rejected", 404);
  }
  if (status < 200 || status > 299) throw new CloudflareStreamError("provider_rejected", status);
  if (record && record.success === false) throw new CloudflareStreamError("provider_rejected", status);
  return "deleted";
}

export async function createLiveInput(name: string) {
  const security = getStreamPlaybackSecurity();
  const result = await cloudflareRequest("/stream/live_inputs", {
    method: "POST",
    body: JSON.stringify({
      meta: { name },
      recording: { mode: "automatic", ...security },
    }),
  });
  const parsed = CloudflareLiveInput.safeParse(result);
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  return parsed.data;
}

export async function getLiveInput(uid: string) {
  const result = await cloudflareRequest(`/stream/live_inputs/${encodeURIComponent(uid)}`);
  const parsed = CloudflareLiveInput.safeParse(result);
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  return parsed.data;
}

/** 批次 lock／unlock 送給既有影片與 live input 錄影的播放限制；unlock 一併清空 allowedOrigins。 */
export type StreamPlaybackSecurityUpdate =
  | StreamPlaybackSecurity
  | { requireSignedURLs: false; allowedOrigins: [] };

const CloudflareVideoPlaybackSettings = z.object({
  uid: z.string().min(1),
  requireSignedURLs: z.boolean().optional(),
  allowedOrigins: z.array(z.string()).optional(),
});

const CloudflareLiveInputSettings = z.object({
  uid: z.string().min(1),
  meta: z.record(z.string(), z.unknown()).optional(),
  defaultCreator: z.string().optional(),
  deleteRecordingAfterDays: z.number().optional(),
  recording: z.record(z.string(), z.unknown()).optional(),
});

/** 既有影片：`POST /stream/{uid}`，body 帶 `uid`、`requireSignedURLs` 與 `allowedOrigins`（unlock 時為空陣列）。 */
export async function updateStreamVideoPlaybackSecurity(uid: string, security: StreamPlaybackSecurityUpdate) {
  const result = await cloudflareRequest(`/stream/${encodeURIComponent(uid)}`, {
    method: "POST",
    body: JSON.stringify({ uid, ...security }),
  });
  const parsed = CloudflareVideoPlaybackSettings.safeParse(result);
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  return parsed.data;
}

/**
 * 既有 live input 的錄影設定：先 `GET` 取得目前設定，只覆寫 `recording` 中的
 * `requireSignedURLs`／`allowedOrigins`，其他欄位（`meta`、`defaultCreator`、
 * `deleteRecordingAfterDays`、錄影 `mode` 等）原樣帶回 `PUT`，避免 PUT 把未帶的欄位重設。
 */
export async function updateLiveInputRecordingSecurity(uid: string, security: StreamPlaybackSecurityUpdate) {
  const path = `/stream/live_inputs/${encodeURIComponent(uid)}`;
  const current = CloudflareLiveInputSettings.safeParse(await cloudflareRequest(path));
  if (!current.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  const { meta, defaultCreator, deleteRecordingAfterDays, recording } = current.data;
  const result = await cloudflareRequest(path, {
    method: "PUT",
    body: JSON.stringify({
      ...(meta !== undefined ? { meta } : {}),
      ...(defaultCreator !== undefined ? { defaultCreator } : {}),
      ...(deleteRecordingAfterDays !== undefined ? { deleteRecordingAfterDays } : {}),
      recording: { mode: "automatic", ...recording, ...security },
    }),
  });
  const parsed = CloudflareLiveInputSettings.safeParse(result);
  if (!parsed.success) {
    throw new CloudflareStreamError("invalid_response", 200);
  }
  return parsed.data;
}

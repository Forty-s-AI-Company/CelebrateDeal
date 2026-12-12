import { Prisma } from "@prisma/client";
import { z } from "zod";
import { auditSnapshot, writeAuditLog, writeAuditLogInTransaction } from "@/lib/audit";
import { CloudflareStreamError, deleteStreamVideo, interpretStreamDeleteResponse } from "@/lib/cloudflare-stream";
import { getStagingDatabaseIdentityReport, WP4_STAGING_BINDING } from "@/lib/database-identity";
import { archiveLoadedVideo, type VideoArchiveOutcome } from "@/lib/video-archive";
import { permanentlyDeleteVideo, streamUidUsedElsewhere, type VideoDeleteResult } from "@/lib/video-deletion";
import { recordManualDeletionFailure } from "@/lib/video-deletion-retry";
import { VIDEO_DELETED_STATUS, VIDEO_DELETING_STATUS } from "@/lib/video-deletion-status";

/**
 * A13-02：staging 專用的「影片永久刪除」smoke（A8-09 對真的 Cloudflare Stream 驗證）。
 *
 * 只處理 smoke runner 自己剛建立的影片：必須屬於部署設定的 `SMOKE_VENDOR_ID`、
 * 名稱是本 smoke 的合成前綴＋run id、建立不到 2 小時、而且資料庫裡的 Stream uid
 * 等於 runner 建立時記下的 uid。任何一項不符都不封存、不刪除、不呼叫 Cloudflare。
 *
 * 流程與商家按鈕相同：`archiveLoadedVideo`（封存）→ `permanentlyDeleteVideo`
 * （同一支刪除邏輯、同一個租約），失敗時一樣記錄自動重試。刪除完成後再對
 * **同一個 uid** 做三個探測：再刪一次、讀一次、以不存在的帳號 ID 刪一次，
 * 只回傳 HTTP 狀態、錯誤碼數字與程式的判斷結果；不回傳訊息、uid、網址或任何憑證。
 */
export const STREAM_DELETE_SMOKE_TITLE_PREFIX = "Staging Synthetic Delete Smoke ";
const SMOKE_TITLE = /^Staging Synthetic Delete Smoke [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const STREAM_UID = /^[a-f0-9]{32}$/u;
export const STREAM_DELETE_SMOKE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 10_000;
/** 格式正確但不可能存在的帳號 ID：驗證「帳號錯誤的 404」不會被當成已刪除。 */
const UNKNOWN_ACCOUNT_IDS = ["0".repeat(32), "f".repeat(32)] as const;
const AUDIT_ACTOR = "ops:stream_delete_smoke";

export const StreamDeleteSmokeRequest = z.object({
  vendorId: z.string().min(1),
  videoId: z.string().trim().min(1).max(128),
  expectedUid: z.string().regex(STREAM_UID),
}).strict();

type BodyKind = "json" | "empty" | "non_json";
type ResultKind = "absent" | "null" | "object" | "array" | "other";

/** Cloudflare 回應的安全摘要：只有狀態碼、本文種類、`success`、錯誤碼數字。 */
export type StreamResponseShape = {
  httpStatus: number;
  bodyKind: BodyKind;
  success: boolean | null;
  errorCodes: number[];
  resultKind: ResultKind;
};

export type StreamDeleteProbe = StreamResponseShape & {
  /** 用 `interpretStreamDeleteResponse` 判斷的結果；`error` 代表程式會當成失敗（可重試）。 */
  interpretedAs: "deleted" | "not_found" | "error";
};

export type StreamDeleteSmokeResult =
  | { ok: false; reason: "not_found" | "not_smoke_video" | "not_configured" }
  | {
    ok: true;
    archive: "archived" | "unchanged";
    deletion:
      | { outcome: "deleted"; provider: string; alreadyDeleted: boolean }
      | { outcome: "failed"; reason: string; providerCode: string | null; providerStatus: number | null };
    /** 本次呼叫中 `permanentlyDeleteVideo` 實際送出的 DELETE；先前已刪除時為 null。 */
    firstDelete: StreamDeleteProbe | null;
    db: { status: string; readyCleared: boolean; retryRowsCleared: boolean; uidRetained: boolean };
    probes: {
      repeatDelete: StreamDeleteProbe | { network: true };
      read: StreamResponseShape | { network: true };
      wrongAccountDelete: StreamDeleteProbe | { network: true };
    } | null;
    /** `shared_uid`：其他未刪除的影片列仍使用這個 uid，所以沒有送出任何探測。 */
    probesSkipped: "shared_uid" | null;
  };

type Db = Parameters<typeof permanentlyDeleteVideo>[0]["db"];

/**
 * 只有 staging 專案的部署可以跑這支 smoke：Preview、staging 的 Vercel 專案 ID、固定 staging 網址，
 * 且資料庫身分是 staging（與 WP4 staging 綁定相同）。任何 Production 或其他專案的 Preview 都不行。
 */
export function isStagingStreamSmokeRuntime(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env.VERCEL_ENV === "preview"
    && env.VERCEL_PROJECT_ID === WP4_STAGING_BINDING.projectId
    && env.NEXT_PUBLIC_APP_URL === WP4_STAGING_BINDING.appOrigin
    && getStagingDatabaseIdentityReport({ ...env }).all_passed;
}

export function summarizeStreamResponse(status: number, bodyText: string): StreamResponseShape {
  const trimmed = bodyText.trim();
  let body: unknown = undefined;
  let bodyKind: BodyKind = trimmed.length === 0 ? "empty" : "non_json";
  if (trimmed.length > 0) {
    try {
      body = JSON.parse(trimmed);
      bodyKind = "json";
    } catch {
      body = undefined;
    }
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const errors = Array.isArray(record?.errors) ? record.errors as unknown[] : [];
  const errorCodes = errors
    .map((error) => (error && typeof error === "object" ? (error as { code?: unknown }).code : undefined))
    .filter((code): code is number => Number.isInteger(code) && (code as number) >= 0 && (code as number) <= 99_999)
    .slice(0, 5);
  let resultKind: ResultKind = "absent";
  if (record && "result" in record) {
    const result = record.result;
    resultKind = result === null ? "null" : Array.isArray(result) ? "array" : typeof result === "object" ? "object" : "other";
  }
  return {
    httpStatus: status,
    bodyKind,
    success: typeof record?.success === "boolean" ? record.success : null,
    errorCodes,
    resultKind,
  };
}

function interpret(status: number, bodyText: string): StreamDeleteProbe["interpretedAs"] {
  let body: unknown = null;
  try { body = JSON.parse(bodyText); } catch { body = null; }
  try {
    return interpretStreamDeleteResponse(status, body);
  } catch {
    return "error";
  }
}

function probeFrom(status: number, bodyText: string): StreamDeleteProbe {
  return { ...summarizeStreamResponse(status, bodyText), interpretedAs: interpret(status, bodyText) };
}

async function rawStreamRequest(
  fetchImpl: typeof fetch,
  accountId: string,
  token: string,
  uid: string,
  method: "GET" | "DELETE",
) {
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/stream/${encodeURIComponent(uid)}`,
    { method, headers: { Authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
  );
  return { status: response.status, bodyText: await response.text().catch(() => "") };
}

/** 只動這次 runner 建立的影片：合成名稱、Stream 影片、uid 與建立時記下的一致、剛建立不久。 */
function isOwnSmokeVideo(
  video: { title: string; sourceType: string; cloudflareStreamUid: string | null; createdAt: Date },
  expectedUid: string,
  now: Date,
) {
  const age = now.getTime() - video.createdAt.getTime();
  return SMOKE_TITLE.test(video.title)
    && video.sourceType === "cloudflare_stream"
    && STREAM_UID.test(expectedUid)
    && video.cloudflareStreamUid === expectedUid
    && age <= STREAM_DELETE_SMOKE_MAX_AGE_MS
    && age >= -60_000;
}

function deletionSummary(result: VideoDeleteResult): Extract<StreamDeleteSmokeResult, { ok: true }>["deletion"] {
  if (result.ok) return { outcome: "deleted", provider: result.provider, alreadyDeleted: result.alreadyDeleted };
  const provider = result.reason === "provider_failed" ? result : null;
  return {
    outcome: "failed",
    reason: result.reason,
    providerCode: provider?.providerCode ?? null,
    providerStatus: provider?.providerStatus ?? null,
  };
}

export async function runStreamDeleteSmoke(input: {
  db: Db;
  vendorId: string;
  videoId: string;
  expectedUid: string;
  now?: Date;
  env?: Readonly<Record<string, string | undefined>>;
  /** 只給探測用（測試注入）；刪除本身走 `deleteStreamVideo` 與全域 fetch。 */
  fetchImpl?: typeof fetch;
  deleteFromStream?: typeof deleteStreamVideo;
}): Promise<StreamDeleteSmokeResult> {
  const { db, vendorId, videoId, expectedUid } = input;
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const fetchImpl = input.fetchImpl ?? fetch;
  const deleteFromStream = input.deleteFromStream ?? deleteStreamVideo;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_STREAM_TOKEN;
  if (!accountId || !token) return { ok: false, reason: "not_configured" };

  const video = await db.video.findFirst({
    where: { id: videoId, vendorId },
    select: { id: true, title: true, status: true, sourceType: true, cloudflareStreamUid: true, createdAt: true },
  });
  if (!video) return { ok: false, reason: "not_found" };
  if (!isOwnSmokeVideo(video, expectedUid, now)) return { ok: false, reason: "not_smoke_video" };
  const uid = expectedUid;

  // 1) 封存：鎖列後重跑完整守門，再用商家「封存」按鈕同一段邏輯。封存後上傳端點的替換寫不進來，uid 固定。
  const archived = await archiveOwnSmokeVideo(db, { vendorId, videoId, expectedUid, now });
  if (archived.kind === "refused") return { ok: false, reason: "not_smoke_video" };
  if (archived.kind === "updated") {
    await writeSmokeAudit(vendorId, videoId, "video_archived", { status: archived.previousStatus }, { status: archived.nextStatus });
  }

  // 2) 永久刪除：與商家「永久刪除」同一支函式（名稱確認、引用檢查、租約）。
  const firstDelete: { value: StreamDeleteProbe | null } = { value: null };
  const guard = { tripped: false };
  // 呼叫前記下原本有沒有重試紀錄：守門回退時只刪本次租約新建的那一列，不動既有的重試歷史。
  const hadRetryRow = (await db.videoDeletionRetry.count({ where: { vendorId, videoId } })) > 0;
  const before = await db.video.findFirst({ where: { id: videoId, vendorId }, select: { status: true } });
  const result: VideoDeleteResult = await permanentlyDeleteVideo({
    db,
    vendorId,
    videoId,
    confirmTitle: video.title,
    acquireLease: true,
    deleteFromStream: (streamUid) => {
      // 第二道防線：只對這次 runner 建立的 uid 送出刪除。
      if (streamUid !== uid) {
        guard.tripped = true;
        throw new CloudflareStreamError("configuration");
      }
      return deleteFromStream(streamUid, {
        observe: ({ status, bodyText }) => { firstDelete.value = probeFrom(status, bodyText); },
      });
    },
  });
  if (guard.tripped) {
    await revertGuardedDeletion(db, { vendorId, videoId, hadRetryRow });
    return { ok: false, reason: "not_smoke_video" };
  }
  await auditDeletion({ db, vendorId, videoId, before: before?.status ?? null, result });

  // 3) 資料庫狀態。
  const after = await db.video.findFirst({
    where: { id: videoId, vendorId },
    select: { status: true, cloudflareReadyToStream: true, cloudflareStreamUid: true },
  });
  const retryRows = await db.videoDeletionRetry.count({ where: { vendorId, videoId } });
  const dbState = {
    status: after?.status ?? "missing",
    readyCleared: after?.cloudflareReadyToStream === false,
    retryRowsCleared: retryRows === 0,
    uidRetained: after?.cloudflareStreamUid === uid,
  };

  // 4) 只有資料庫已標記刪除才探測同一個 uid（它已經不在 Cloudflare 上，或本來就該不在）。
  // 與 permanentlyDeleteVideo 相同：任何其他未刪除的列（任何商家）仍使用這個 uid 時，不送任何請求。
  let probes: Extract<StreamDeleteSmokeResult, { ok: true }>["probes"] = null;
  let probesSkipped: "shared_uid" | null = null;
  if (dbState.status === VIDEO_DELETED_STATUS
    && ((result.ok && result.provider === "shared") || await streamUidUsedElsewhere(db, videoId, uid))) {
    probesSkipped = "shared_uid";
  } else if (dbState.status === VIDEO_DELETED_STATUS) {
    // 再刪一次：走正式的 deleteStreamVideo，記錄 Cloudflare 對「已刪除 uid」的實際回應。
    const repeat: { value: StreamDeleteProbe | null } = { value: null };
    await deleteFromStream(uid, {
      timeoutMs: PROBE_TIMEOUT_MS,
      observe: ({ status, bodyText }) => { repeat.value = probeFrom(status, bodyText); },
    }).catch(() => undefined);
    const read = await rawStreamRequest(fetchImpl, accountId, token, uid, "GET")
      .then(({ status, bodyText }) => summarizeStreamResponse(status, bodyText))
      .catch(() => ({ network: true as const }));
    const wrongAccountId = UNKNOWN_ACCOUNT_IDS.find((candidate) => candidate !== accountId) ?? UNKNOWN_ACCOUNT_IDS[0];
    const wrongAccountDelete = await rawStreamRequest(fetchImpl, wrongAccountId, token, uid, "DELETE")
      .then(({ status, bodyText }) => probeFrom(status, bodyText))
      .catch(() => ({ network: true as const }));
    probes = { repeatDelete: repeat.value ?? { network: true as const }, read, wrongAccountDelete };
  }

  return {
    ok: true,
    archive: archived.kind === "updated" ? "archived" : "unchanged",
    deletion: deletionSummary(result),
    firstDelete: firstDelete.value,
    db: dbState,
    probes,
    probesSkipped,
  };
}

async function archiveOwnSmokeVideo(
  db: Db,
  input: { vendorId: string; videoId: string; expectedUid: string; now: Date },
): Promise<VideoArchiveOutcome | { kind: "refused" }> {
  const { vendorId, videoId, expectedUid, now } = input;
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "Video" WHERE "id" = ${videoId} AND "vendorId" = ${vendorId} FOR UPDATE
    `);
    if (locked.length === 0) return { kind: "refused" as const };
    const current = await tx.video.findFirst({
      where: { id: videoId, vendorId },
      select: { id: true, status: true, title: true, sourceType: true, cloudflareStreamUid: true, createdAt: true },
    });
    if (!current || !isOwnSmokeVideo(current, expectedUid, now)) return { kind: "refused" as const };
    return archiveLoadedVideo(tx, vendorId, current);
  });
}

/**
 * 第二道 uid 檢查擋下刪除時，把列從「刪除中」退回「已封存」（排程重試否則會刪掉別的 uid）。
 * 同一個交易內鎖列；只有狀態確實從 deleting 退回時才處理重試紀錄，而且只刪本次租約新建、
 * 沒有任何重試歷史且租約已釋放的那一列。原本就有的紀錄（attempts／exhaustedAt 等）一律保留。
 */
async function revertGuardedDeletion(db: Db, input: { vendorId: string; videoId: string; hadRetryRow: boolean }) {
  const { vendorId, videoId, hadRetryRow } = input;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`
      SELECT "id" FROM "Video" WHERE "id" = ${videoId} AND "vendorId" = ${vendorId} FOR UPDATE
    `);
    const reverted = await tx.video.updateMany({
      where: { id: videoId, vendorId, status: VIDEO_DELETING_STATUS },
      data: { status: "archived" },
    });
    if (reverted.count !== 1) return;
    let removedLeaseRow = false;
    if (!hadRetryRow) {
      const removed = await tx.videoDeletionRetry.deleteMany({
        where: { vendorId, videoId, attempts: 0, exhaustedAt: null, leaseUntil: null, lastErrorCode: null, lastAttemptAt: null },
      });
      removedLeaseRow = removed.count > 0;
    }
    await writeAuditLogInTransaction(tx, {
      vendorId,
      actorLabel: AUDIT_ACTOR,
      action: "video_delete_conflict",
      targetType: "Video",
      targetId: videoId,
      before: auditSnapshot({ status: VIDEO_DELETING_STATUS }),
      after: auditSnapshot({ status: "archived", reason: "smoke_uid_guard", removedLeaseRow }),
    });
  });
}

function writeSmokeAudit(vendorId: string, videoId: string, action: string, before: unknown, after: unknown) {
  return writeAuditLog({
    vendorId,
    actorLabel: AUDIT_ACTOR,
    action,
    targetType: "Video",
    targetId: videoId,
    before: before === null ? null : auditSnapshot(before),
    after: after === null ? null : auditSnapshot(after),
  });
}

/** 與商家「永久刪除」相同的失敗重試紀錄與稽核。 */
async function auditDeletion(input: { db: Db; vendorId: string; videoId: string; before: string | null; result: VideoDeleteResult }) {
  const { db, vendorId, videoId, before, result } = input;
  if (!result.ok && result.reason === "provider_failed") {
    await recordManualDeletionFailure(db, { vendorId, videoId, errorCode: result.providerCode });
    await writeSmokeAudit(vendorId, videoId, "video_delete_failed", { status: before },
      { status: VIDEO_DELETING_STATUS, errorCode: result.providerCode, providerStatus: result.providerStatus });
  } else if (!result.ok && result.reason === "state_conflict") {
    await writeSmokeAudit(vendorId, videoId, "video_delete_conflict", { status: before }, null);
  } else if (result.ok && !result.alreadyDeleted) {
    await writeSmokeAudit(vendorId, videoId, "video_deleted", { status: before }, { status: VIDEO_DELETED_STATUS, provider: result.provider });
  }
}

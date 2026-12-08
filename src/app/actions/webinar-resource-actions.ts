"use server";

import { redirect } from "next/navigation";
import { requireVendorManager, requireVendorManagerContext } from "@/lib/auth";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { type MessageTemplateActionState } from "@/lib/message-template";
import { saveMessageTemplate } from "@/lib/message-template-save";
import { saveVideo, type VideoSaveFailure } from "@/lib/video-save";
import { permanentlyDeleteVideo } from "@/lib/video-deletion";
import { recordManualDeletionFailure } from "@/lib/video-deletion-retry";
import { isVideoInDeletion } from "@/lib/video-deletion-status";

function text(formData: FormData, key: string, fallback = "") {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : fallback;
}

function optionalText(formData: FormData, key: string) {
  const value = text(formData, key);
  return value.length > 0 ? value : null;
}

function managerAuditIdentity(auth: Awaited<ReturnType<typeof requireVendorManagerContext>>["auth"]) {
  return {
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? "vendor_manager",
  };
}

export async function upsertVideoAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const vendor = await requireVendorManager();
  const id = optionalText(formData, "id");
  const result = await saveVideo(vendor.id, formData);
  if (!result.ok) redirect(videoSaveFailurePath(result.reason, id));

  redirect("/videos");
}

/** Where the video editor returns after a failed save; the paths predate the shared core. */
function videoSaveFailurePath(reason: VideoSaveFailure, id: string | null) {
  if (reason === "not_found") return "/videos?error=not_found";
  if (reason === "invalid_id" || !id) {
    return `/videos/new?error=${reason === "invalid_image_asset" ? "invalid_image_asset" : "invalid_video"}`;
  }
  return `/videos/${encodeURIComponent(id)}/edit?error=${reason}`;
}

type ManagedVideoForArchive = {
  id: string;
  status: string;
  sourceType: string;
  cloudflareReadyToStream: boolean;
  cloudflareLiveInputUid: string | null;
  liveInputStatus: string | null;
};

const RESTORABLE_VIDEO_STATUSES = new Set(["ready", "processing", "error"]);

function fallbackRestoredVideoStatus(video: ManagedVideoForArchive) {
  if (video.sourceType === "url") return "ready";
  if (video.sourceType === "cloudflare_stream") {
    return video.cloudflareReadyToStream ? "ready" : "processing";
  }
  if (video.sourceType === "cloudflare_live") {
    return video.cloudflareLiveInputUid && video.liveInputStatus === "created" ? "processing" : "processing";
  }
  return "ready";
}

function restoredVideoStatus(
  video: ManagedVideoForArchive,
  previousStatus: string | null | undefined,
) {
  return previousStatus && RESTORABLE_VIDEO_STATUSES.has(previousStatus)
    ? previousStatus
    : fallbackRestoredVideoStatus(video);
}

async function mutateVideoArchiveState(formData: FormData, action: "archive" | "restore") {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  const id = optionalText(formData, "id");
  if (!id || id.length > 128) redirect("/videos?error=not_found");

  const db = getDb();
  const result = await db.$transaction(async (tx) => {
    const video = await tx.video.findFirst({
      where: { id, vendorId: vendor.id },
      select: {
        id: true,
        status: true,
        sourceType: true,
        cloudflareReadyToStream: true,
        cloudflareLiveInputUid: true,
        liveInputStatus: true,
      },
    });
    if (!video) return { kind: "missing" as const };

    if (action === "archive") {
      if (video.status === "archived" || isVideoInDeletion(video.status)) return { kind: "noop" as const };

      // A8-09：只在狀態仍是剛讀到的（且不是 archived／deleting／deleted）時才寫入；
      // 讀取之後剛好進入永久刪除流程的影片不能被封存蓋回，0 筆就當作沒有動作。
      const archived = await tx.video.updateMany({
        where: { id: video.id, vendorId: vendor.id, status: video.status },
        data: { status: "archived" },
      });
      if (archived.count !== 1) return { kind: "noop" as const };
      await tx.videoArchiveState.upsert({
        where: { vendorId_videoId: { vendorId: vendor.id, videoId: video.id } },
        create: {
          vendorId: vendor.id,
          videoId: video.id,
          previousStatus: video.status,
        },
        update: { previousStatus: video.status },
      });
      return { kind: "updated" as const, previousStatus: video.status, nextStatus: "archived" };
    }

    if (video.status !== "archived") return { kind: "noop" as const };
    const archiveState = await tx.videoArchiveState.findUnique({
      where: { vendorId_videoId: { vendorId: vendor.id, videoId: video.id } },
      select: { previousStatus: true },
    });
    const nextStatus = restoredVideoStatus(video, archiveState?.previousStatus);
    // A8-09：只在仍是 archived 時才寫入；剛好進入永久刪除流程的影片不能被恢復蓋回。
    const restored = await tx.video.updateMany({
      where: { id: video.id, vendorId: vendor.id, status: "archived" },
      data: { status: nextStatus },
    });
    if (restored.count !== 1) return { kind: "noop" as const };
    return { kind: "updated" as const, previousStatus: "archived", nextStatus };
  });

  if (result.kind === "missing") redirect("/videos?error=not_found");
  if (result.kind === "updated") {
    await writeAuditLog({
      vendorId: vendor.id,
      ...managerAuditIdentity(auth),
      action: action === "archive" ? "video_archived" : "video_restored",
      targetType: "Video",
      targetId: id,
      before: auditSnapshot({ status: result.previousStatus }),
      after: auditSnapshot({ status: result.nextStatus }),
    });
  }
  redirect("/videos");
}

export async function archiveVideoAction(formData: FormData) {
  return mutateVideoArchiveState(formData, "archive");
}

export async function restoreVideoAction(formData: FormData) {
  return mutateVideoArchiveState(formData, "restore");
}

/**
 * 永久刪除已封存、沒有任何引用的影片，並一併刪除 Cloudflare Stream 上的檔案。
 * 只有 owner／admin（requireVendorManagerContext）可以執行；必須輸入影片名稱確認。
 */
export async function deleteVideoPermanentlyAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  const id = optionalText(formData, "id");
  if (!id || id.length > 128) redirect("/videos?error=not_found");
  const confirmTitle = text(formData, "confirmTitle");

  const db = getDb();
  const before = await db.video.findFirst({ where: { id, vendorId: vendor.id }, select: { status: true } });
  const result = await permanentlyDeleteVideo({ db, vendorId: vendor.id, videoId: id, confirmTitle, acquireLease: true });

  if (!result.ok) {
    if (result.reason === "state_conflict") {
      await writeAuditLog({
        vendorId: vendor.id,
        ...managerAuditIdentity(auth),
        action: "video_delete_conflict",
        targetType: "Video",
        targetId: id,
        before: auditSnapshot({ status: before?.status ?? null }),
        after: null,
      });
    }
    if (result.reason === "provider_failed") {
      await recordManualDeletionFailure(db, { vendorId: vendor.id, videoId: id, errorCode: result.providerCode });
      await writeAuditLog({
        vendorId: vendor.id,
        ...managerAuditIdentity(auth),
        action: "video_delete_failed",
        targetType: "Video",
        targetId: id,
        before: auditSnapshot({ status: before?.status ?? null }),
        after: auditSnapshot({ status: "deleting", errorCode: result.providerCode, providerStatus: result.providerStatus }),
      });
    }
    const code = result.reason === "not_found" ? "not_found"
      : result.reason === "not_archived" ? "video_delete_not_archived"
      : result.reason === "title_mismatch" ? "video_delete_title_mismatch"
      : result.reason === "referenced" ? "video_delete_referenced"
      : result.reason === "state_conflict" ? "video_delete_conflict"
      : result.reason === "in_progress" ? "video_delete_in_progress"
      : "video_delete_provider_failed";
    redirect(`/videos?error=${code}`);
  }

  // 重按或同時送出的另一個請求先完成：檔案已由前一個請求處理，這裡不能再說「沒有刪除檔案」。
  if (result.alreadyDeleted) redirect("/videos?notice=video_already_deleted");
  await writeAuditLog({
    vendorId: vendor.id,
    ...managerAuditIdentity(auth),
    action: "video_deleted",
    targetType: "Video",
    targetId: id,
    before: auditSnapshot({ status: before?.status ?? null }),
    after: auditSnapshot({ status: "deleted", provider: result.provider }),
  });
  redirect(`/videos?notice=${result.provider === "deleted" || result.provider === "not_found" ? "video_deleted" : "video_deleted_record_only"}`);
}

export async function upsertTemplateAction(
  previousState: MessageTemplateActionState,
  formData: FormData,
): Promise<MessageTemplateActionState> {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  const result = await saveMessageTemplate({
    vendorId: vendor.id,
    auditActor: managerAuditIdentity(auth),
    previousState,
    formData,
  });
  if (!result.ok) return result.state;

  redirect(result.reconciliationStatuses.length > 0
    ? "/messages/templates?notice=reminders_reconciling"
    : "/messages/templates");
}

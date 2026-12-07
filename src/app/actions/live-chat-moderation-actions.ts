"use server";

import { requireVendorManager, requireVendorManagerContext } from "@/lib/auth";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";

export type LiveChatModerationState = {
  status: "idle" | "success" | "error";
  message: string;
  messageId?: string;
  hidden?: boolean;
};

export type LiveChatModerationItem = {
  id: string;
  authorName: string;
  body: string;
  status: "visible" | "hidden";
  createdAt: string;
};

const MODERATION_LIST_SIZE = 50;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

function field(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Hide ("hidden") or restore ("visible") one chat row. Same role gate as the
 * live interaction studio (vendor managers); the write itself is bound to the
 * current vendor and live, so a foreign id matches nothing. The table only
 * allows "visible" and "hidden" (status check constraint).
 */
export async function setLiveChatMessageHiddenAction(
  _previous: LiveChatModerationState,
  formData: FormData,
): Promise<LiveChatModerationState> {
  await assertServerActionSecurity(formData);
  const { auth, vendor } = await requireVendorManagerContext();
  const messageId = field(formData, "messageId");
  const liveId = field(formData, "liveId");
  const hide = field(formData, "hidden");
  if (!ID_PATTERN.test(messageId) || !ID_PATTERN.test(liveId) || (hide !== "true" && hide !== "false")) {
    return { status: "error", message: "留言或操作無效。" };
  }
  const nextStatus = hide === "true" ? "hidden" : "visible";
  const result = await getDb().liveChatMessage.updateMany({
    where: { id: messageId, vendorId: vendor.id, liveId },
    data: { status: nextStatus },
  });
  if (result.count === 0) return { status: "error", message: "找不到這則留言。" };
  await writeAuditLog({
    vendorId: vendor.id,
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? "vendor_manager",
    action: hide === "true" ? "live_chat_message_hidden" : "live_chat_message_unhidden",
    targetType: "LiveChatMessage",
    targetId: messageId,
    after: auditSnapshot({ liveId, status: nextStatus }),
  });
  return {
    status: "success",
    message: hide === "true" ? "已隱藏，觀眾端下次更新時就會看不到這則留言。" : "已取消隱藏，這則留言會重新顯示。",
    messageId,
    hidden: hide === "true",
  };
}

/** Latest real viewer messages of one live, newest first, for the moderation list. */
export async function listLiveChatModerationMessagesAction(liveId: string): Promise<LiveChatModerationItem[]> {
  const vendor = await requireVendorManager();
  if (!ID_PATTERN.test(liveId)) return [];
  const rows = await getDb().liveChatMessage.findMany({
    where: { vendorId: vendor.id, liveId, source: "viewer", isSimulated: false },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MODERATION_LIST_SIZE,
    select: { id: true, authorName: true, body: true, status: true, createdAt: true, viewerProfile: { select: { nickname: true } } },
  });
  return rows.map((row) => ({
    id: row.id,
    authorName: row.viewerProfile?.nickname ?? row.authorName,
    body: row.body,
    status: row.status === "hidden" ? "hidden" : "visible",
    createdAt: row.createdAt.toISOString(),
  }));
}

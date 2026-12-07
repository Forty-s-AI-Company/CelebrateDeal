"use server";

import { requireVendorManagerContext } from "@/lib/auth";
import { auditSnapshot, writeAuditLog } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { invalidateLiveHiddenMessageCache } from "@/lib/live-chat";

export type LiveChatModerationState = {
  status: "idle" | "success" | "error";
  message: string;
  messageId?: string;
  hidden?: boolean;
};

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

function field(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Hide ("hidden") or restore ("visible") one chat row. Same role gate as the
 * live interaction studio (vendor managers); the write itself is bound to the
 * current vendor and live and to real viewer rows, so a foreign id, a scripted
 * row or a simulated row matches nothing. The table only allows "visible" and
 * "hidden" (status check constraint).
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
  // Only real viewer rows of this vendor and live; a row already in the target
  // state matches nothing here, so repeating a click writes no second audit row.
  const scope = { id: messageId, vendorId: vendor.id, liveId, source: "viewer", isSimulated: false } as const;
  const result = await getDb().liveChatMessage.updateMany({
    where: { ...scope, status: { not: nextStatus } },
    data: { status: nextStatus },
  });
  invalidateLiveHiddenMessageCache(vendor.id, liveId);
  if (result.count === 0) {
    const current = await getDb().liveChatMessage.findFirst({ where: { ...scope, status: nextStatus }, select: { id: true } });
    if (!current) return { status: "error", message: "找不到這則留言。" };
    return { status: "success", message: hide === "true" ? "這則留言已經是隱藏的。" : "這則留言已經是顯示的。", messageId, hidden: hide === "true" };
  }
  await writeAuditLog({
    vendorId: vendor.id,
    actorId: auth.user.id,
    actorLabel: auth.member?.role ?? "vendor_manager",
    action: hide === "true" ? "live_chat_message_hidden" : "live_chat_message_unhidden",
    targetType: "LiveChatMessage",
    targetId: messageId,
    before: auditSnapshot({ status: nextStatus === "hidden" ? "visible" : "hidden" }),
    after: auditSnapshot({ liveId, status: nextStatus }),
  });
  return {
    status: "success",
    message: hide === "true"
      ? "已隱藏。觀眾端會在稍後的更新中移除這則留言，可能需要幾秒。"
      : "已取消隱藏。重新整理頁面的觀眾會再看到它，正在觀看的觀眾可能要重新整理才會看到。",
    messageId,
    hidden: hide === "true",
  };
}

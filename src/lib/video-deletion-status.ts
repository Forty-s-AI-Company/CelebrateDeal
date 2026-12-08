/** 影片永久刪除流程（A8-09）的狀態常數；純資料，client 與 server 皆可引用。 */
export const VIDEO_DELETING_STATUS = "deleting";
export const VIDEO_DELETED_STATUS = "deleted";
/** 已進入永久刪除流程（含已完成）；這些狀態不可被編輯、恢復、封存或新綁定。 */
export const VIDEO_DELETION_STATUSES = [VIDEO_DELETING_STATUS, VIDEO_DELETED_STATUS] as const;
/** 不可新綁定、不可被提供者回呼復原的狀態：封存與永久刪除流程。 */
export const VIDEO_UNBINDABLE_STATUSES = ["archived", ...VIDEO_DELETION_STATUSES] as const;

export function isVideoInDeletion(status: string | null | undefined) {
  return status === VIDEO_DELETING_STATUS || status === VIDEO_DELETED_STATUS;
}

/** 封存或進入永久刪除流程：不可新綁定、不可被提供者回呼或編輯復原。 */
export function isUnavailableVideoStatus(status: string | null | undefined) {
  return status === "archived" || isVideoInDeletion(status);
}

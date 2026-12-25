/**
 * Types and browser-side helpers for the 最新消息 dialog. This module is part of
 * the client bundle, so it must never hold announcement text; that lives in
 * announcement-feed.ts and reaches the browser only as props.
 */

export type Announcement = {
  id: string;
  version: string;
  publishedAt: string;
  title: string;
  summary: string;
  /** Historical milestones may have estimates; current staging validation has no honest percentage. */
  progressPercent: number | null;
  completed: readonly string[];
  incomplete: readonly string[];
  changes: readonly string[];
  nextSteps: readonly string[];
};

export type AnnouncementSuppression = {
  version: string;
  localDate: string;
};

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export const ANNOUNCEMENT_SUPPRESSION_STORAGE_KEY =
  "celebratedeal.announcement-center.suppression.v1";

export function sortAnnouncements(announcements: readonly Announcement[]) {
  return [...announcements].sort((left, right) => {
    const dateOrder = right.publishedAt.localeCompare(left.publishedAt);
    return dateOrder || right.version.localeCompare(left.version);
  });
}

export function getLocalDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatAnnouncementDate(publishedAt: string) {
  const [year, month, day] = publishedAt.split("-");
  return year && month && day ? `${year}/${month}/${day}` : publishedAt;
}

function isSuppressionRecord(value: unknown): value is AnnouncementSuppression {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length === 2
    && typeof record.version === "string"
    && record.version.length > 0
    && typeof record.localDate === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(record.localDate)
  );
}

export function parseSuppression(value: string | null) {
  if (!value) return null;

  try {
    const parsed: unknown = JSON.parse(value);
    return isSuppressionRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function shouldShowAnnouncement(
  suppression: AnnouncementSuppression | null,
  version: string,
  localDate: string,
) {
  return !suppression || suppression.version !== version || suppression.localDate !== localDate;
}

export function readSuppression(
  storage: StorageLike | null | undefined,
  version: string,
  localDate: string,
) {
  try {
    const value = storage?.getItem(ANNOUNCEMENT_SUPPRESSION_STORAGE_KEY) ?? null;
    return shouldShowAnnouncement(parseSuppression(value), version, localDate);
  } catch {
    // localStorage can be disabled, unavailable in private mode, or throw from a proxy.
    return true;
  }
}

export function writeSuppression(
  storage: StorageLike | null | undefined,
  version: string,
  localDate: string,
) {
  try {
    storage?.setItem(
      ANNOUNCEMENT_SUPPRESSION_STORAGE_KEY,
      JSON.stringify({ version, localDate }),
    );
  } catch {
    // Suppression is a convenience only; a storage failure must fail open next visit.
  }
}

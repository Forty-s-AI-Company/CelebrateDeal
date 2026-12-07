import type { PrismaClient } from "@prisma/client";
import { isFixedSessionLive } from "@/lib/live-fixed-sessions";
import { resolveLiveRuntimeState } from "@/lib/live-runtime-state";

export type LiveChatModerationItem = {
  id: string;
  authorName: string;
  body: string;
  status: "visible" | "hidden";
  createdAt: string;
};

export type LiveChatModerationSnapshot = {
  /** False once the viewer chat room is closed; the panel stops polling. */
  open: boolean;
  messages: LiveChatModerationItem[];
};

export const LIVE_CHAT_MODERATION_LIST_SIZE = 50;

type ModerationLive = {
  streamMode: string;
  scheduledAt: Date | null;
  status: string;
  startedAt: Date | null;
  endedAt: Date | null;
  replayAvailableUntil: Date | null;
  replayEnabled: boolean | null;
  video: { durationSec: number | null } | null;
  isEvergreen: boolean;
  sessionMode: string | null;
};

const PER_VISITOR_OPEN_STATUSES = new Set(["scheduled", "live", "ended"]);

/**
 * Whether viewers can currently be in the chat room. Admission lets a viewer
 * in only while the runtime is playing or replay, so a shared-schedule Live
 * uses that same runtime state. Evergreen and fixed-session Lives run a
 * separate session per visitor, which the merchant cannot resolve, so they
 * count as open for as long as they are published.
 */
export function isLiveChatOpen(live: ModerationLive, now: Date) {
  if (live.isEvergreen || isFixedSessionLive(live)) return PER_VISITOR_OPEN_STATUSES.has(live.status);
  const state = resolveLiveRuntimeState({ ...live, now }, now);
  return state === "playing" || state === "replay";
}

type ModerationDatabase = Pick<PrismaClient, "live" | "liveChatMessage">;

/**
 * The moderation view of one live, bound to the vendor: null when the live is
 * not this vendor's. Messages are only the real viewer rows (never scripted or
 * simulated ones) and are only read while the chat room is open.
 */
export async function loadLiveChatModeration(
  database: ModerationDatabase,
  input: { vendorId: string; liveId: string; now?: Date },
): Promise<LiveChatModerationSnapshot | null> {
  const now = input.now ?? new Date();
  const live = await database.live.findFirst({
    where: { id: input.liveId, vendorId: input.vendorId },
    select: {
      streamMode: true,
      scheduledAt: true,
      status: true,
      startedAt: true,
      endedAt: true,
      replayAvailableUntil: true,
      replayEnabled: true,
      video: { select: { durationSec: true } },
      isEvergreen: true,
      sessionMode: true,
    },
  });
  if (!live) return null;
  if (!isLiveChatOpen(live, now)) return { open: false, messages: [] };
  const rows = await database.liveChatMessage.findMany({
    where: { vendorId: input.vendorId, liveId: input.liveId, source: "viewer", isSimulated: false },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIVE_CHAT_MODERATION_LIST_SIZE,
    select: { id: true, authorName: true, body: true, status: true, createdAt: true, viewerProfile: { select: { nickname: true } } },
  });
  return {
    open: true,
    messages: rows.map((row) => ({
      id: row.id,
      authorName: row.viewerProfile?.nickname ?? row.authorName,
      body: row.body,
      status: row.status === "hidden" ? "hidden" : "visible",
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

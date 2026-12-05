import type { getDb } from "@/lib/db";
import type { CommerceOrderStatus } from "@/lib/commerce-order-domain";
import { requiresLivePublishReadiness } from "@/lib/live-publish-readiness";
import { getRuntimeLivePublishReadiness, type RuntimeLivePublishCandidate } from "@/lib/live-runtime-readiness";

/**
 * 活動總覽（/lives/[id]/preview）用的唯讀計算：狀態判斷、還差什麼、數字。
 * 所有查詢都同時綁定 vendorId 與 liveId；金額與數量只來自伺服器紀錄。
 * 不修改單場報表使用的 analytics-funnel.ts；數字口徑與單場報表一致，只有訂單數另外標明。
 */

export type LiveOverviewStateKey =
  | "draft"
  | "scheduled_project_unpublished"
  | "scheduled_published"
  | "live"
  | "ended"
  | "archived";

export type LiveOverviewState = {
  key: LiveOverviewStateKey;
  /** 畫面上的白話狀態。 */
  label: string;
  /** 狀態的補充說明。 */
  description: string;
  /** 觀眾目前能不能打開公開頁。 */
  isPublic: boolean;
};

type ProjectGate = { status: string; publishedAt: Date | null } | null;

/** 專案是否已發布；沒有綁定專案時不受專案發布影響。 */
export function isProjectPublished(project: ProjectGate) {
  return project === null || (project.status === "published" && project.publishedAt !== null);
}

export function deriveLiveOverviewState(input: {
  status: string;
  replayEnabled: boolean;
  /** 報名頁所屬專案；沒有綁定專案時傳 null。 */
  project: ProjectGate;
}): LiveOverviewState {
  const isPublic = requiresLivePublishReadiness(input.status, input.replayEnabled);
  const projectPublished = isProjectPublished(input.project);
  switch (input.status) {
    case "draft":
      return { key: "draft", label: "草稿", description: "觀眾還打不開這場直播。補齊下方項目並發布後才會公開。", isPublic };
    case "scheduled":
      return projectPublished
        ? { key: "scheduled_published", label: "已排程（已公開，等待開播）", description: "觀眾可以打開公開頁，開播時間到了就會開始。", isPublic }
        : { key: "scheduled_project_unpublished", label: "已排程（等待開播）", description: "直播已排好時間，但報名頁還沒對外公開。", isPublic };
    case "live":
      return { key: "live", label: "直播中", description: "現在正在直播。", isPublic };
    case "ended":
      return {
        key: "ended",
        label: "已結束",
        description: input.replayEnabled ? "直播已結束，目前開放回放。" : "直播已結束，沒有開放回放，觀眾打不開。",
        isPublic,
      };
    default:
      return { key: "archived", label: "已封存", description: "這場直播已封存，觀眾打不開。", isPublic: false };
  }
}

/** 報名頁會因專案未發布而對外打不開：只在已排程或直播中提醒。 */
export function registrationPageBlockedByProject(input: { status: string; project: ProjectGate }) {
  return (input.status === "scheduled" || input.status === "live") && !isProjectPublished(input.project);
}

export type LiveOverviewRequirementItem = {
  code: string;
  ready: boolean;
  /** true 表示只是建議，不擋發布。 */
  recommended: boolean;
};

/** 呼叫既有的發布檢查，把必要與建議項目攤平成清單。 */
export function liveOverviewRequirements(live: RuntimeLivePublishCandidate): {
  items: LiveOverviewRequirementItem[];
  missingRequired: LiveOverviewRequirementItem[];
  missingRecommended: LiveOverviewRequirementItem[];
  ready: boolean;
} {
  const readiness = getRuntimeLivePublishReadiness(live);
  const items: LiveOverviewRequirementItem[] = [
    ...readiness.requirements.map((item) => ({ code: item.code, ready: item.ready, recommended: false })),
    ...readiness.recommendations.map((item) => ({ code: item.code, ready: item.ready, recommended: true })),
  ];
  return {
    items,
    missingRequired: items.filter((item) => !item.recommended && !item.ready),
    missingRecommended: items.filter((item) => item.recommended && !item.ready),
    ready: readiness.ready,
  };
}

export type LiveOverviewCounts = {
  registrations: number;
  verifiedRegistrations: number;
  views: number;
  paidOrders: number;
};

/**
 * 只算「已付款」的直播來源訂單：付款交易已確認、訂單已成立（全額退款不算），
 * 且付款是從這場直播的頁面進入結帳；直接開啟結帳頁建立的訂單不會算進來。
 * 與單場報表的「直播來源已付款訂單」同一口徑。
 */
export async function loadLiveOverviewCounts(
  db: ReturnType<typeof getDb>,
  input: { vendorId: string; liveId: string },
): Promise<LiveOverviewCounts> {
  const { vendorId, liveId } = input;
  const fulfilled: CommerceOrderStatus[] = ["paid", "partially_refunded"];
  const [registrations, verifiedRegistrations, viewers, paidOrders] = await Promise.all([
    db.formSubmission.count({ where: { liveId, form: { vendorId } } }),
    db.formSubmission.count({ where: { liveId, verificationStatus: "VERIFIED", form: { vendorId } } }),
    db.analyticsEvent.findMany({
      where: { vendorId, liveId, trustLevel: "ADMITTED_LIVE_SESSION", eventType: "page_view" },
      select: { visitorId: true },
      distinct: ["visitorId"],
    }),
    db.paymentTransaction.count({
      where: {
        vendorId,
        status: "paid",
        primaryCommerceOrder: { is: { vendorId, status: { in: fulfilled } } },
        metadata: { path: ["sourceLiveId"], equals: liveId },
      },
    }),
  ]);
  return { registrations, verifiedRegistrations, views: viewers.length, paidOrders };
}

import type { Prisma } from "@prisma/client";
import type { getDb } from "@/lib/db";
import { liveReadyVideoWhere } from "@/lib/live-video-readiness";
import { verifiedVendorPaymentMethodWhere } from "@/lib/payment-method-reference";
import { canPublishSalesProject, type ProjectTaskSignals, type SalesProjectFlow } from "@/lib/sales-workspace";

type Db = ReturnType<typeof getDb>;

/**
 * Fixed, whitelisted codes for what blocks a sales project from being published.
 * Only these codes ever travel in a URL; the page maps them back to the Chinese
 * text below, so no free text reaches the query string.
 */
export const PROJECT_PUBLISH_ITEM_CODES = ["product", "form", "payment", "live", "consultation", "availability"] as const;
export type ProjectPublishItemCode = typeof PROJECT_PUBLISH_ITEM_CODES[number];

export const PROJECT_PUBLISH_ITEM_DEFINITIONS: Record<ProjectPublishItemCode, { label: string; href: string; linkLabel: string }> = {
  product: { label: "尚未連結啟用且價格大於 0 的商品", href: "/products", linkLabel: "前往商品" },
  form: { label: "尚未建立啟用的報名表", href: "/forms", linkLabel: "前往報名表" },
  payment: { label: "尚無有效且已驗證的商家付款方式", href: "/billing/payment-methods", linkLabel: "前往付款方式" },
  live: { label: "專案內還沒有觀眾打得開的直播：需要至少一場已排程（或直播中、回放開放中）且影片可播放的直播，草稿直播不算", href: "/lives", linkLabel: "前往直播" },
  consultation: { label: "尚未建立啟用的諮詢服務", href: "/consultations", linkLabel: "前往諮詢服務" },
  availability: { label: "尚未設定可預約時間", href: "/consultations", linkLabel: "前往諮詢服務" },
};

export type ProjectPublishItem = {
  code: ProjectPublishItemCode;
  ready: boolean;
  label: string;
  href: string;
  linkLabel: string;
};

export function isProjectPublishItemCode(value: string): value is ProjectPublishItemCode {
  return (PROJECT_PUBLISH_ITEM_CODES as readonly string[]).includes(value);
}

/** Parses the `missing` query value; anything outside the whitelist is dropped. */
export function parseProjectPublishMissingCodes(raw: string | string[] | undefined): ProjectPublishItemCode[] {
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (!text || text.length > 200) return [];
  const seen = new Set<ProjectPublishItemCode>();
  for (const part of text.split(",")) if (isProjectPublishItemCode(part)) seen.add(part);
  return PROJECT_PUBLISH_ITEM_CODES.filter((code) => seen.has(code));
}

/** Whether any of these weekly schedules has at least one bookable range. */
export function hasBookableAvailability(consultations: ReadonlyArray<{ weeklySchedule: unknown }>) {
  return consultations.some(({ weeklySchedule }) => Array.isArray(weeklySchedule) && weeklySchedule.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const ranges = (entry as { ranges?: unknown }).ranges;
    return Array.isArray(ranges) && ranges.some((range) => typeof range === "string" && range.length > 0);
  }));
}

/**
 * A live counts toward project publication only when an audience member could
 * actually open it: scheduled or live, or ended with a replay that is still
 * valid (same states as the public live page), and its video is playable.
 */
export function publiclyOpenableProjectLiveWhere(vendorId: string, projectId: string, now: Date): Prisma.LiveWhereInput {
  return {
    vendorId,
    projectId,
    video: { is: liveReadyVideoWhere(vendorId) },
    OR: [
      { status: { in: ["scheduled", "live"] } },
      { status: "ended", replayEnabled: true, OR: [{ replayAvailableUntil: null }, { replayAvailableUntil: { gt: now } }] },
    ],
  };
}

/** Pure: the per-item checklist for one flow. Items that do not apply to the flow are omitted. */
export function evaluateProjectPublishItems(flow: SalesProjectFlow, signals: ProjectTaskSignals): ProjectPublishItem[] {
  const ready: Array<[ProjectPublishItemCode, boolean]> = [
    ["product", signals.hasLinkedProduct && signals.hasPricedProduct],
    ["form", signals.hasFunnelTemplate],
    ["payment", signals.hasPaymentMethod],
  ];
  if (flow === "live") ready.push(["live", signals.hasLiveSession]);
  else ready.push(["consultation", signals.hasConsultationService], ["availability", signals.hasAvailability]);
  return ready.map(([code, done]) => ({ code, ready: done, ...PROJECT_PUBLISH_ITEM_DEFINITIONS[code] }));
}

export type ProjectPublishReadiness = {
  /** Exactly `canPublishSalesProject` over `signals`. */
  ready: boolean;
  items: ProjectPublishItem[];
  missing: ProjectPublishItem[];
  signals: ProjectTaskSignals;
  productLinkCount: number;
  formCount: number;
  consultationCount: number;
};

export type ProjectPublishReadinessInput = {
  vendorId: string;
  project: { id: string; primaryFlow: SalesProjectFlow; publishedAt?: Date | null };
  /** While funnel_binding is closed no card can be bound, so none is required (F-002). */
  cardBindingRequired: boolean;
  /** Lets a caller share one payment read across several gates. */
  paymentMethodCount?: Promise<number> | number;
  now?: Date;
};

/**
 * The single source for "what blocks publishing this project". The publish
 * action, the onboarding guide and the landing page status all call this, so
 * they cannot disagree. Every query is bound to `vendorId` and `projectId`.
 */
export async function loadProjectPublishReadiness(db: Db, input: ProjectPublishReadinessInput): Promise<ProjectPublishReadiness> {
  const { vendorId, project } = input;
  const projectId = project.id;
  const now = input.now ?? new Date();
  const paymentCount = input.paymentMethodCount
    ?? (input.cardBindingRequired ? db.paymentMethodReference.count({ where: verifiedVendorPaymentMethodWhere(vendorId, now) }) : 1);
  const [productLinks, pricedProducts, forms, lives, consultations, paymentMethods] = await Promise.all([
    db.salesProjectProduct.count({ where: { vendorId, projectId } }),
    db.salesProjectProduct.count({ where: { vendorId, projectId, product: { isActive: true, priceCents: { gt: 0 } } } }),
    // An active registration form in the project.
    db.registrationForm.count({ where: { vendorId, projectId, isActive: true } }),
    // Only lives an audience can really open: see publiclyOpenableProjectLiveWhere.
    db.live.count({ where: publiclyOpenableProjectLiveWhere(vendorId, projectId, now) }),
    db.consultationEvent.findMany({ where: { vendorId, projectId, isActive: true }, select: { weeklySchedule: true } }),
    paymentCount,
  ]);
  const signals: ProjectTaskSignals = {
    exists: true,
    hasLinkedProduct: productLinks > 0,
    hasPricedProduct: pricedProducts > 0,
    hasFunnelTemplate: forms > 0,
    hasLiveSession: lives > 0,
    hasConsultationService: consultations.length > 0,
    hasAvailability: hasBookableAvailability(consultations),
    hasPaymentMethod: paymentMethods > 0,
    hasPreviewableFlow: productLinks > 0 && (forms > 0 || lives > 0 || consultations.length > 0),
    isPublished: Boolean(project.publishedAt),
  };
  const items = evaluateProjectPublishItems(project.primaryFlow, signals);
  return {
    ready: canPublishSalesProject(project.primaryFlow, signals),
    items,
    missing: items.filter((item) => !item.ready),
    signals,
    productLinkCount: productLinks,
    formCount: forms,
    consultationCount: consultations.length,
  };
}

export type ProjectShareLink = { kind: "live" | "landing_page" | "form"; title: string; path: string };

/**
 * Public pages of a published project that can be shared. Every query is bound
 * to `vendorId` and `projectId`; a draft or unplayable live is never listed.
 */
export async function loadProjectShareLinks(db: Db, input: { vendorId: string; projectId: string; now?: Date }): Promise<ProjectShareLink[]> {
  const { vendorId, projectId } = input;
  const now = input.now ?? new Date();
  const [lives, pages, forms] = await Promise.all([
    db.live.findMany({ where: publiclyOpenableProjectLiveWhere(vendorId, projectId, now), select: { title: true, slug: true }, orderBy: { id: "asc" }, take: 20 }),
    db.landingPage.findMany({ where: { vendorId, projectId, status: "published", archivedAt: null }, select: { name: true, slug: true }, orderBy: { id: "asc" }, take: 20 }),
    db.registrationForm.findMany({ where: { vendorId, projectId, isActive: true }, select: { name: true, slug: true }, orderBy: { id: "asc" }, take: 20 }),
  ]);
  return [
    ...lives.map((live) => ({ kind: "live" as const, title: live.title, path: `/live/${encodeURIComponent(live.slug)}` })),
    ...pages.map((page) => ({ kind: "landing_page" as const, title: page.name, path: `/lp/${encodeURIComponent(page.slug)}` })),
    ...forms.map((form) => ({ kind: "form" as const, title: form.name, path: `/form/${encodeURIComponent(form.slug)}` })),
  ];
}

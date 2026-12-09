import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { normalizeInteractionEventDraft, type AdvancedInteractionMetadata } from "@/lib/interaction-event";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";

export const FLASH_VOUCHER_COOKIE = "celebratedeal_flash_voucher";
export const AUTOMATION_VOUCHER_COOKIE = "celebratedeal_automation_voucher";
export const FLASH_VOUCHER_TTL_MS = 24 * 60 * 60 * 1_000;

export function hashInteractionBearer(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
const LUCKY_DRAW_CLAIM_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LUCKY_DRAW_CLAIM_PATTERN = /^CD-WIN-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u;

/**
 * Creates an opaque 8-character Crockford-base32 claim code with OS CSPRNG
 * bytes. It intentionally has no dependency on a run ID or other public data.
 */
export function createLuckyDrawClaimCode() {
  let body = "";
  while (body.length < 8) {
    const byte = randomBytes(1)[0];
    // Rejection sampling avoids modulo bias (256 is not divisible by 32 only
    // if this alphabet changes; keeping it explicit protects that invariant).
    if (byte === undefined || byte >= 256 - (256 % LUCKY_DRAW_CLAIM_ALPHABET.length)) continue;
    body += LUCKY_DRAW_CLAIM_ALPHABET[byte % LUCKY_DRAW_CLAIM_ALPHABET.length];
  }
  return `CD-WIN-${body.slice(0, 4)}-${body.slice(4)}`;
}

export function hashLuckyDrawClaimCode(value: string) {
  // The visible code has intentionally limited entropy for manual entry. A
  // server-side pepper prevents an exposed database hash from becoming an
  // offline code-verification oracle.
  return createHmac("sha256", deriveSensitiveDataKey("live-lucky-draw-claim-hash:v1"))
    .update(value)
    .digest("hex");
}

export function isLuckyDrawClaimCode(value: string) {
  return LUCKY_DRAW_CLAIM_PATTERN.test(value);
}

/** Compares fixed-length hex hashes without leaking a prefix through timing. */
export function luckyDrawClaimHashesMatch(expectedHash: string | null | undefined, suppliedCode: string) {
  if (!expectedHash || !isLuckyDrawClaimCode(suppliedCode)) return false;
  const expected = Buffer.from(expectedHash, "hex");
  const supplied = Buffer.from(hashLuckyDrawClaimCode(suppliedCode), "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function luckyDrawClaimEnvelopePurpose(vendorId: string, responseId: string) {
  return `live-lucky-draw-claim:v1:${vendorId}:${responseId}`;
}

export function createInteractionBearer() {
  return randomBytes(32).toString("base64url");
}

export function interactionEndsAt(startsAt: Date, metadata: AdvancedInteractionMetadata) {
  return new Date(startsAt.getTime() + metadata.durationSec * 1_000);
}

export function calculateVoucherDiscount(
  priceCents: number,
  metadata: AdvancedInteractionMetadata,
  currency?: string,
) {
  if (metadata.kind !== "flash_voucher" || !Number.isSafeInteger(priceCents) || priceCents <= 0) return 0;
  const raw = metadata.discountType === "percentage"
    ? Math.floor(priceCents * metadata.discountValue / 100)
    : metadata.discountValue;
  const bounded = Math.max(0, Math.min(priceCents - 1, raw));
  // PayUni accepts whole TWD amounts. Keep the final charge provider-safe
  // instead of producing a fractional-dollar amount from a percentage coupon.
  return currency === "TWD" ? Math.floor(bounded / 100) * 100 : bounded;
}

export type LivePurchaseBroadcastItem = {
  id: string;
  buyerMaskedName: string;
  productName: string;
  secondsAgo: number;
  city?: string;
};

export function maskCustomerName(rawName: string): string {
  const name = rawName.trim();
  if (!name) return "熱門學員";
  if (name.length <= 1) return `${name}*`;
  if (name.length === 2) return `${name[0]}*`;
  if (name.length === 3) return `${name[0]}*${name[2]}`;
  return `${name[0]}${"*".repeat(name.length - 2)}${name[name.length - 1]}`;
}

export function filterEligibleLuckyDrawEntries<T extends { id: string; participantHash: string }>(
  entries: readonly T[],
  options?: { excludedParticipantHashes?: ReadonlySet<string> },
): T[] {
  if (!options?.excludedParticipantHashes || options.excludedParticipantHashes.size === 0) {
    return [...entries];
  }
  return entries.filter((entry) => !options.excludedParticipantHashes?.has(entry.participantHash));
}

export function pickLuckyDrawWinner<T>(entries: readonly T[], randomIndex = randomInt) {
  if (entries.length === 0) return null;
  return entries[randomIndex(entries.length)] ?? null;
}

type LuckyDrawEntryIdentity = { participantHash: string; formSubmissionId: string | null };

/**
 * 「排除本場直播先前已中獎者」(A10-03). An entry is excluded when it shares
 * either identity key with an earlier winner of this Live:
 * - `participantHash`: SHA-256 of the 256-bit admission token, never the token;
 * - `formSubmissionId`: a verified registration the winner used. It is only
 *   ever taken from the signed registration cookie (never from the request
 *   body): the entry route looks it up before the entry transaction (this
 *   vendor's form, this Live, VERIFIED), and the composite foreign key
 *   (liveId, formSubmissionId) keeps the stored entry on the same Live.
 * A registered winner who clears the admission cookie gets a new token, but
 * still enters under the same registration, so the second key excludes them.
 * Entrants without a registration are only known by their admission token,
 * which lapses 90 seconds after they leave; see docs/domain-workflows.md.
 */
export function excludeLuckyDrawWinners<T extends LuckyDrawEntryIdentity>(
  entries: readonly T[],
  previousWinners: readonly LuckyDrawEntryIdentity[],
) {
  const hashes = new Set(previousWinners.map((winner) => winner.participantHash));
  const registrations = new Set(previousWinners.flatMap((winner) => winner.formSubmissionId ? [winner.formSubmissionId] : []));
  return entries.filter((entry) => (
    !hashes.has(entry.participantHash)
    && !(entry.formSubmissionId !== null && registrations.has(entry.formSubmissionId))
  ));
}

/**
 * Identities of earlier winners of this exact vendor/Live, read inside the
 * caller's draw transaction: each winning entry, plus every entry of this
 * Live sent with a winner's admission token and a registration. So a viewer
 * who won anonymously and later entered with the same token and a
 * registration is excluded by that registration too, even after the token
 * lapses (A10-03 review NIT-2). Every read is bound to vendorId + liveId.
 */
export async function previousLuckyDrawWinners(
  db: Pick<PrismaClient, "liveInteractionRun" | "liveInteractionResponse">,
  scope: { vendorId: string; liveId: string },
): Promise<LuckyDrawEntryIdentity[]> {
  const runs = await db.liveInteractionRun.findMany({
    where: { vendorId: scope.vendorId, liveId: scope.liveId, eventType: "lucky_draw", winnerResponseId: { not: null } },
    select: { winnerResponseId: true },
  });
  const winnerResponseIds = runs.flatMap((run) => run.winnerResponseId ? [run.winnerResponseId] : []);
  if (winnerResponseIds.length === 0) return [];
  const winners = await db.liveInteractionResponse.findMany({
    where: { vendorId: scope.vendorId, liveId: scope.liveId, id: { in: winnerResponseIds } },
    select: { participantHash: true, formSubmissionId: true },
  });
  if (winners.length === 0) return [];
  const linked = await db.liveInteractionResponse.findMany({
    where: {
      vendorId: scope.vendorId,
      liveId: scope.liveId,
      participantHash: { in: [...new Set(winners.map((winner) => winner.participantHash))] },
      formSubmissionId: { not: null },
    },
    distinct: ["participantHash", "formSubmissionId"],
    select: { participantHash: true, formSubmissionId: true },
  });
  const identities = new Map<string, LuckyDrawEntryIdentity>();
  for (const identity of [...winners, ...linked]) {
    identities.set(JSON.stringify([identity.participantHash, identity.formSubmissionId]), identity);
  }
  return [...identities.values()];
}

export function pollPercentages(options: Array<{ id: string; label: string }>, values: readonly string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return pollPercentagesFromCounts(options, counts);
}

export function pollPercentagesFromCounts(options: Array<{ id: string; label: string }>, counts: ReadonlyMap<string, number>) {
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return options.map((option) => {
    const votes = counts.get(option.id) ?? 0;
    return { ...option, votes, percentage: total === 0 ? 0 : Math.round(votes * 100 / total) };
  });
}

export class LiveVoucherAlreadyUsedError extends Error {}

export async function resolveEligibleVoucherClaim(
  db: PrismaClient,
  bearer: string | null | undefined,
  input: { vendorId: string; productId: string; priceCents: number; currency: string; now?: Date; rejectUsed?: boolean },
) {
  if (!bearer || !/^[A-Za-z0-9_-]{43}$/u.test(bearer)) return null;
  const now = input.now ?? new Date();
  const claim = await db.liveInteractionResponse.findUnique({
    where: { claimTokenHash: hashInteractionBearer(bearer) },
    include: { run: true },
  });
  // 已核銷的同商品券不得在新結帳請求中默默退回原價。
  if (input.rejectUsed && claim?.usedOrderId && claim.vendorId === input.vendorId
    && claim.eventType === "flash_voucher" && claim.run.eventType === "flash_voucher"
    && (!claim.productId || claim.productId === input.productId)) {
    // 已確認付款的訂單保留核銷紀錄；舊 Cookie 不應阻擋新的正常購買。
    const settled = await db.commerceOrder.findFirst({
      where: {
        id: claim.usedOrderId, vendorId: input.vendorId, paidAt: { not: null },
        status: { in: ["paid", "partially_refunded", "refunded"] },
      },
      select: { id: true },
    });
    if (settled) return null;
    throw new LiveVoucherAlreadyUsedError();
  }
  if (
    !claim
    || claim.vendorId !== input.vendorId
    || claim.eventType !== "flash_voucher"
    || claim.usedOrderId
    || !claim.expiresAt
    || claim.expiresAt <= now
    || (claim.productId && claim.productId !== input.productId)
    || claim.run.eventType !== "flash_voucher"
  ) return null;
  const normalized = normalizeInteractionEventDraft({
    eventType: "flash_voucher",
    triggerSec: 0,
    title: claim.run.title,
    productId: claim.productId,
    metadata: claim.run.configuration,
  });
  if (!normalized.success || normalized.data.metadata?.kind !== "flash_voucher") return null;
  const discountAmountCents = calculateVoucherDiscount(input.priceCents, normalized.data.metadata, input.currency);
  return discountAmountCents > 0 ? { id: claim.id, discountAmountCents } : null;
}

/** Resolves an automation-issued voucher without trusting browser-supplied price or tenant data. */
export async function resolveEligibleAutomationVoucherClaim(
  db: PrismaClient,
  bearer: string | null | undefined,
  input: { vendorId: string; productId: string; priceCents: number; currency: string; now?: Date },
) {
  if (!bearer || !/^[A-Za-z0-9_-]{43}$/u.test(bearer)) return null;
  const now = input.now ?? new Date();
  const grant = await db.automationVoucherGrant.findUnique({
    where: { claimTokenHash: hashInteractionBearer(bearer) },
  });
  if (
    !grant
    || grant.vendorId !== input.vendorId
    || grant.productId !== input.productId
    || grant.usedOrderId
    || grant.expiresAt <= now
    || grant.currency !== input.currency
  ) return null;

  const rawDiscount = grant.discountType === "percentage"
    ? Math.floor(input.priceCents * grant.discountValue / 100)
    : grant.discountValue;
  const boundedDiscount = Math.max(0, Math.min(input.priceCents - 1, rawDiscount));
  const discountAmountCents = input.currency === "TWD"
    ? Math.floor(boundedDiscount / 100) * 100
    : boundedDiscount;
  return discountAmountCents > 0
    ? { id: grant.id, source: "automation" as const, discountAmountCents }
    : null;
}


"use server";

import { Prisma } from "@prisma/client";
import { redirect } from "next/navigation";
import { platformReferrersHref } from "@/lib/admin-platform-referrers";
import { parseReferredVendorFilters, type ReferredVendorFilters } from "@/lib/admin-referred-vendors";
import { auditSnapshot } from "@/lib/audit";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { endPlatformReferralTerms, PlatformReferralTermsError, setPlatformReferralTerms } from "@/lib/platform-referral-terms";
import { isRetryableTransactionConflict } from "@/lib/serializable-retry";

function text(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function listFilters(formData: FormData) {
  return parseReferredVendorFilters({ q: text(formData, "listQuery"), page: text(formData, "listPage") });
}

/** A whole percentage in basis points; NaN (refused by the terms' limits) for anything else. */
function percentBps(value: string) {
  return /^\d{1,3}$/u.test(value) ? Number(value) * 100 : Number.NaN;
}

type TermsChange = Awaited<ReturnType<typeof endPlatformReferralTerms>> | Awaited<ReturnType<typeof setPlatformReferralTerms>>;

/**
 * One change of a referrer's agreed rates (A21-10) with its audit record, in
 * one Serializable transaction. The referrer comes from the form and must own
 * a self-serve code (setPlatformReferralTerms) or the agreement the page
 * showed (`expectedTermsId`); limits are checked on the server and by the
 * database. The list's search and page only go back into this page's own URL.
 * Callers have checked CSRF and requireFinanceAdminStepUp().
 */
async function changeTerms(
  formData: FormData,
  list: ReferredVendorFilters,
  member: Awaited<ReturnType<typeof requireFinanceAdminStepUp>>["member"],
  action: "set_platform_referral_terms" | "end_platform_referral_terms",
  change: (tx: Prisma.TransactionClient, input: { ownerUserId: string; expectedTermsId: string; reason: string; actorId: string; now: Date }) => Promise<TermsChange>,
) {
  const ownerUserId = text(formData, "ownerUserId");
  const expectedTermsId = text(formData, "expectedTermsId");
  if (!ownerUserId || ownerUserId.length > 64 || expectedTermsId.length > 64) redirect(platformReferrersHref(list, { error: "not_referrer" }), "replace");

  try {
    await getDb().$transaction(async (tx) => {
      const { before, after } = await change(tx, { ownerUserId, expectedTermsId, reason: text(formData, "reason"), actorId: member.id, now: new Date() });
      await tx.auditLog.create({
        data: {
          vendorId: null,
          actorId: member.id,
          actorLabel: member.role,
          action,
          targetType: "PlatformReferralNegotiatedTerms",
          targetId: after.id,
          before: before ? auditSnapshot(before) : Prisma.JsonNull,
          after: auditSnapshot(after),
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof PlatformReferralTermsError) redirect(platformReferrersHref(list, { error: error.code }), "replace");
    if (isRetryableTransactionConflict(error) || (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2025"].includes(error.code))) {
      redirect(platformReferrersHref(list, { error: "conflict" }), "replace");
    }
    throw error;
  }
  redirect(platformReferrersHref(list, { status: action === "set_platform_referral_terms" ? "terms_set" : "terms_ended" }), "replace");
}

/** Agrees rates with one referrer: the discount applies at once, the commission rate from next month. */
export async function setPlatformReferralTermsAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const list = listFilters(formData);
  const { member } = await requireFinanceAdminStepUp(platformReferrersHref(list));
  await changeTerms(formData, list, member, "set_platform_referral_terms", (tx, input) => setPlatformReferralTerms(tx, {
    ...input,
    expectedTermsId: input.expectedTermsId || null,
    discountBps: percentBps(text(formData, "discountPercent")),
    commissionRateBps: percentBps(text(formData, "commissionPercent")),
  }));
}

/** Ends the agreed rates: back to the level's discount at once, and its commission rate from next month. */
export async function endPlatformReferralTermsAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const list = listFilters(formData);
  const { member } = await requireFinanceAdminStepUp(platformReferrersHref(list));
  await changeTerms(formData, list, member, "end_platform_referral_terms", (tx, input) => endPlatformReferralTerms(tx, input));
}

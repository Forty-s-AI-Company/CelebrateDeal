"use server";

import { Prisma } from "@prisma/client";
import { redirect } from "next/navigation";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { parseReferredVendorFilters, referredVendorsHref } from "@/lib/admin-referred-vendors";
import { auditSnapshot } from "@/lib/audit";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import {
  PlatformReferralPayoutMutationConflict,
  createPlatformReferralPayoutBatch,
  listPlatformReferralPayoutDifferences,
  markPlatformReferralPayoutPaid,
  recalculatePlatformReferralPayout,
  syncPlatformReferralPayoutsForMonth,
  voidPlatformReferralPayout,
} from "@/lib/platform-referral-payout";
import {
  PlatformReferralVendorStopError,
  normalizePlatformReferralStopReason,
  resumePlatformReferralForVendor,
  stopPlatformReferralForVendor,
} from "@/lib/platform-referral-vendor-stop";
import { isRetryableTransactionConflict, runSerializable } from "@/lib/serializable-retry";

function text(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * One Serializable payout write (A21-03). A refund or chargeback of the same
 * referrer and month can abort it; the whole write then runs again on the new
 * ledger, so finance sees "recalculate first" instead of a generic conflict.
 * No transaction here calls a provider.
 */
function runPayoutTransaction(operation: (tx: Prisma.TransactionClient) => Promise<void>) {
  return runSerializable(getDb(), operation, { attempts: 3, retryOn: isRetryableTransactionConflict });
}

/** The fixed ?error= code of a refused payout write; any other error is rethrown. */
function payoutErrorCode(error: unknown) {
  if (error instanceof PlatformReferralPayoutMutationConflict) return error.code;
  if (isRetryableTransactionConflict(error)
    || (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2025"].includes(error.code))) return "conflict";
  throw error;
}

/** Records a human-reviewed local outcome; it never calls a payment provider. */
export async function recordPlatformReferralPayoutOutcomeAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/platform-referral-payouts");
  const id = text(formData, "id");
  const status = text(formData, "status");
  const reference = text(formData, "outcomeReference");
  const reason = text(formData, "outcomeReason");
  if (
    !id
    || id.length > 200
    || (status !== "paid" && status !== "void")
    || (status === "paid" && (reference.length < 1 || reference.length > 200))
    || (status === "void" && (reason.length < 1 || reason.length > 500))
  ) {
    redirect("/admin/billing/platform-referral-payouts?error=invalid_outcome");
  }

  try {
    await runPayoutTransaction(async (tx) => {
      const payout = await tx.platformReferralPayout.findUnique({ where: { id } });
      if (!payout || payout.finalAmountCents <= 0 || payout.finalAmountCents !== payout.commissionAmountCents + payout.adjustmentAmountCents) {
        throw new PlatformReferralPayoutMutationConflict("平台推薦 payout 金額不一致。");
      }
      if (payout.status === status) return;

      const updated = status === "void"
        ? await voidPlatformReferralPayout(tx, { payoutId: payout.id, reason, occurredAt: new Date() })
        // Adds the commission ledger up again and refuses when a refund changed it (A21-03).
        : (await markPlatformReferralPayoutPaid(tx, { payoutId: payout.id, reference, paidAt: new Date() })).payout;
      await tx.auditLog.create({
        data: {
          vendorId: null,
          actorId: member.id,
          actorLabel: member.role,
          action: status === "paid" ? "mark_platform_referral_payout_paid" : "mark_platform_referral_payout_void",
          targetType: "PlatformReferralPayout",
          targetId: payout.id,
          before: auditSnapshot(payout),
          after: auditSnapshot({ payout: updated, reference: status === "paid" ? reference : null, reason: status === "void" ? reason : null }),
        },
      });
    });
  } catch (error) {
    redirect(`/admin/billing/platform-referral-payouts?error=${payoutErrorCode(error)}`);
  }

  redirect("/admin/billing/platform-referral-payouts");
}

/**
 * "重算這筆" (A21-03): after a refund or chargeback changed a batched payout,
 * takes the current ledger amount and moves it out of its batch. The form
 * sends the payout id only; the amount comes from the ledger.
 */
export async function recalculatePlatformReferralPayoutAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/platform-referral-payouts");
  const id = text(formData, "id");
  if (!id || id.length > 200) redirect("/admin/billing/platform-referral-payouts?error=conflict");

  try {
    await runPayoutTransaction(async (tx) => {
      const { before, payout } = await recalculatePlatformReferralPayout(tx, { payoutId: id });
      await tx.auditLog.create({
        data: {
          vendorId: null,
          actorId: member.id,
          actorLabel: member.role,
          action: "recalculate_platform_referral_payout",
          targetType: "PlatformReferralPayout",
          targetId: payout.id,
          before: auditSnapshot(before),
          after: auditSnapshot(payout),
        },
      });
    });
  } catch (error) {
    redirect(`/admin/billing/platform-referral-payouts?error=${payoutErrorCode(error)}`);
  }

  redirect("/admin/billing/platform-referral-payouts?status=payout_recalculated");
}

/**
 * Rebuilds the local owner/month read model and groups pending rows into a
 * batch. Rows whose ledger changed after batching or paying are left out
 * (A21-03); the page names them, and the audit record keeps their ids.
 */
export async function createPlatformReferralPayoutBatchAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/platform-referral-payouts");
  const monthKey = text(formData, "monthKey");
  const batchNumber = text(formData, "batchNumber");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(monthKey) || !batchNumber || batchNumber.length > 120) {
    redirect("/admin/billing/platform-referral-payouts?error=invalid_batch");
  }

  try {
    await runPayoutTransaction(async (tx) => {
      const synced = await syncPlatformReferralPayoutsForMonth(tx, { monthKey });
      const batch = await createPlatformReferralPayoutBatch(tx, {
        monthKey,
        batchNumber,
        batchDate: new Date(),
      });
      if (!batch) throw new PlatformReferralPayoutMutationConflict("目前月份沒有可批次的平台推薦 payout。", "nothing_to_batch");
      const skipped = await listPlatformReferralPayoutDifferences(tx, { monthKey });
      await tx.auditLog.create({
        data: {
          vendorId: null,
          actorId: member.id,
          actorLabel: member.role,
          action: "create_platform_referral_payout_batch",
          targetType: "PlatformReferralPayoutBatch",
          targetId: batch.id,
          before: Prisma.JsonNull,
          after: auditSnapshot({ batch, syncedCount: synced.length, skippedPayoutIds: skipped.map((row) => row.payoutId) }),
        },
      });
    });
  } catch (error) {
    redirect(`/admin/billing/platform-referral-payouts?error=${payoutErrorCode(error)}`);
  }

  redirect("/admin/billing/platform-referral-payouts");
}

/**
 * Turns a self-serve platform referral code off or back on (m-5). An inactive
 * code records no new clicks and no new attributions; commissions already
 * recorded are unchanged and reviewed before any payout. Only codes users
 * created for themselves (selfServeOwnerUserId set) are handled here; codes an
 * administrator created keep their existing tooling. The code is looked up
 * by id from the form; the new state comes from a fixed "true"/"false" field.
 */
export async function setPlatformReferralCodeActiveAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/platform-referral-payouts");
  const id = text(formData, "id");
  const active = text(formData, "active");
  if (!id || id.length > 64 || (active !== "true" && active !== "false")) {
    redirect("/admin/billing/platform-referral-payouts?error=invalid_code");
  }
  const isActive = active === "true";

  try {
    await getDb().$transaction(async (tx) => {
      const code = await tx.platformReferralCode.findFirst({
        where: { id, selfServeOwnerUserId: { not: null } },
        select: { id: true, code: true, ownerUserId: true, isActive: true },
      });
      if (!code) throw new PlatformReferralPayoutMutationConflict("找不到自助平台推薦碼。");
      if (code.isActive === isActive) return;
      const claim = await tx.platformReferralCode.updateMany({
        where: { id: code.id, selfServeOwnerUserId: { not: null }, isActive: code.isActive },
        data: { isActive },
      });
      if (claim.count !== 1) throw new PlatformReferralPayoutMutationConflict("平台推薦碼狀態已被其他交易變更。");
      await tx.auditLog.create({
        data: {
          vendorId: null,
          actorId: member.id,
          actorLabel: member.role,
          action: isActive ? "activate_platform_referral_code" : "deactivate_platform_referral_code",
          targetType: "PlatformReferralCode",
          targetId: code.id,
          before: auditSnapshot(code),
          after: auditSnapshot({ ...code, isActive }),
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof PlatformReferralPayoutMutationConflict || (error instanceof Prisma.PrismaClientKnownRequestError && ["P2025", "P2034"].includes(error.code))) {
      redirect("/admin/billing/platform-referral-payouts?error=conflict");
    }
    throw error;
  }

  redirect("/admin/billing/platform-referral-payouts");
}

/**
 * Stops or resumes the platform referral commissions of ONE referred vendor
 * (review A8), without touching the referrer's code or their other vendors.
 * While stopped, the vendor's payments earn no first-payment or renewal
 * commission; after a resume only payments started from then on earn, so the
 * stopped months are never paid out later. Commissions and payouts that
 * already exist are not changed (cancel those through refund / payout void).
 * The vendor id comes from the form and must belong to a vendor with a
 * platform referral (an attribution or a commission) or, to resume, an
 * existing stop row; the new state comes from a fixed "stop"/"resume" field;
 * actor and time come from the server. The list's search and page only go back
 * into this page's own URL, also through the MFA verification.
 */
export async function setPlatformReferralVendorStopAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const list = parseReferredVendorFilters({ q: text(formData, "listQuery"), page: text(formData, "listPage") });
  const { member } = await requireFinanceAdminStepUp(referredVendorsHref(list));
  const vendorId = text(formData, "vendorId");
  const mode = text(formData, "mode");
  const reason = mode === "stop" ? normalizePlatformReferralStopReason(text(formData, "reason")) : null;
  if (!vendorId || vendorId.length > 64 || (mode !== "stop" && mode !== "resume") || (mode === "stop" && !reason)) {
    redirect(referredVendorsHref(list, { error: "invalid_vendor_stop" }), "replace");
  }

  let changed = false;
  try {
    changed = await getDb().$transaction(async (tx) => {
      const now = new Date();
      const result = mode === "stop"
        ? await stopPlatformReferralForVendor(tx, { vendorId, reason: reason ?? "", actorId: member.id, now })
        : await resumePlatformReferralForVendor(tx, { vendorId, actorId: member.id, now });
      if (!result.changed) return false;
      await tx.auditLog.create({
        data: {
          // Platform record like the other actions here: never shown in the
          // vendor's own audit log (the reason is internal). The stop row in
          // before/after carries the vendor id.
          vendorId: null,
          actorId: member.id,
          actorLabel: member.role,
          action: mode === "stop" ? "stop_platform_referral_vendor" : "resume_platform_referral_vendor",
          targetType: "PlatformReferralVendorStop",
          targetId: result.after.id,
          before: result.before ? auditSnapshot(result.before) : Prisma.JsonNull,
          // The vendor's commission count when this was decided: commissions
          // created before it stay; none is added while stopped.
          after: auditSnapshot({ ...result.after, commissionCount: result.commissionCount }),
        },
      });
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof PlatformReferralVendorStopError && error.code === "not_referred") {
      redirect(referredVendorsHref(list, { error: "vendor_not_referred" }), "replace");
    }
    if (error instanceof PlatformReferralVendorStopError || (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2025", "P2034"].includes(error.code))) {
      redirect(referredVendorsHref(list, { error: "vendor_conflict" }), "replace");
    }
    throw error;
  }

  // Review A8 NIT-1: stopping a vendor that is already stopped keeps the
  // first reason; say so instead of looking like the new reason was saved.
  if (!changed) {
    redirect(referredVendorsHref(list, { error: mode === "stop" ? "vendor_already_stopped" : "vendor_not_stopped" }), "replace");
  }
  // A stopped vendor moves to the top of the list, off the page the
  // administrator returns to, so the page says that it was saved.
  // Replace (A21-07): a pushed entry let the browser's Back show the status
  // and buttons from before this change out of the router cache.
  redirect(referredVendorsHref(list, { status: mode === "stop" ? "vendor_stopped" : "vendor_resumed" }), "replace");
}

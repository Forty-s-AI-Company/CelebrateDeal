"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { assertServerActionSecurity } from "@/lib/csrf";
import { getDb } from "@/lib/db";
import { recoverExhaustedPaidWebhookEvent, type ExhaustedPaidRecoveryResult } from "@/lib/payment-webhook-exhausted-recovery";
import { retryWebhookEvent } from "@/lib/webhook-retry";

const WEBHOOKS_PATH = "/admin/billing/webhooks";
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,191}$/u;

function text(formData: FormData, key: string, fallback = "") {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : fallback;
}

export async function retryWebhookEventAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const { member } = await requireFinanceAdminStepUp("/admin/billing/dashboard");
  const id = text(formData, "id");
  const event = await getDb().webhookEvent.findUnique({ where: { id } });
  if (!event) {
    redirect("/admin/billing/dashboard?error=webhook");
  }
  if (event.retryCount >= event.maxRetries) {
    redirect("/admin/billing/dashboard?error=max_retries");
  }
  await retryWebhookEvent(id, member.role);

  revalidatePath("/admin/billing/dashboard");
  revalidatePath("/admin/billing/webhooks");
  revalidatePath(`/admin/billing/webhooks/${id}`);
  redirect("/admin/billing/dashboard");
}

/** Query-string code for each outcome that wrote nothing (the detail page explains each one). */
function recoverErrorCode(result: Exclude<ExhaustedPaidRecoveryResult, { status: "recovered" | "already_processed" | "not_found" }>) {
  if (result.status === "blocked") return result.reason;
  return result.status;
}

/**
 * Money audit 2026-12-16 F-5 (b): after confirming the payment at PayUni, a
 * platform finance administrator re-books a verified paid event whose
 * automatic retries ran out. Same guard as every finance write (15-minute MFA
 * step-up before any record is read); the event id is the only form input and
 * only its shape is checked before the guard. The payment, its vendor and the
 * amount come from server records, and the payment pipeline re-checks all of
 * them (payment-webhook-exhausted-recovery.ts, which also writes the audit rows).
 */
export async function recoverExhaustedPaidWebhookAction(formData: FormData) {
  await assertServerActionSecurity(formData);
  const rawId = formData.get("id");
  const id = typeof rawId === "string" && OPAQUE_ID.test(rawId) ? rawId : null;
  const { user } = await requireFinanceAdminStepUp(id ? `${WEBHOOKS_PATH}/${id}` : WEBHOOKS_PATH);
  if (!id) {
    redirect(`${WEBHOOKS_PATH}?error=webhook`);
  }
  const detailPath = `${WEBHOOKS_PATH}/${id}`;
  if (formData.get("confirm") !== "yes") {
    redirect(`${detailPath}?recoverError=confirm`);
  }

  const result = await recoverExhaustedPaidWebhookEvent({ webhookEventId: id, actorId: user.id });
  if (result.status === "not_found") {
    redirect(`${WEBHOOKS_PATH}?error=webhook`);
  }
  if (result.status !== "recovered" && result.status !== "already_processed") {
    // A failed attempt left the event exhausted; nothing else was written.
    if (result.status === "failed") revalidatePath(detailPath);
    redirect(`${detailPath}?recoverError=${recoverErrorCode(result)}`);
  }

  revalidatePath("/admin/billing/dashboard");
  revalidatePath(WEBHOOKS_PATH);
  revalidatePath(detailPath);
  // F-5 review m-1: this administrator's booking went through; a step after it failed.
  const outcome = result.status === "recovered" && result.postCommitErrorCode ? "recovered_post_commit_failed" : result.status;
  redirect(`${detailPath}?recover=${outcome}`);
}

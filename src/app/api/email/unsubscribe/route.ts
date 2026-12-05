import { NextResponse } from "next/server";
import { readFormDataBody, requireSameOriginRequest } from "@/lib/api-security";
import { getDb } from "@/lib/db";
import { cancelDelayedStepRunsForRecipient } from "@/lib/delayed-step-runs";
import { verifyEmailUnsubscribeToken } from "@/lib/email-delivery-pii";
import {
  EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON,
  emailSuppressionReasonsReplaceableBy,
} from "@/lib/email-suppression-reasons";

const UNSUBSCRIBE_LINK_SOURCE = "unsubscribe_link";

function resultRedirect(request: Request, status: "done" | "invalid") {
  return NextResponse.redirect(new URL(`/unsubscribe?status=${status}`, request.url), { status: 303 });
}

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: false });
  if (sameOrigin) return sameOrigin;
  const formData = await readFormDataBody(request);
  const token = formData?.get("token");
  const deliveryId = typeof token === "string" && token.length <= 512
    ? verifyEmailUnsubscribeToken(token)
    : null;
  if (!deliveryId) return resultRedirect(request, "invalid");

  const db = getDb();
  const delivery = await db.emailDelivery.findUnique({
    where: { id: deliveryId },
    select: {
      vendorId: true,
      recipientHash: true,
      recipientMaskedEmail: true,
    },
  });
  if (!delivery) return resultRedirect(request, "invalid");

  await db.$transaction(async (tx) => {
    const suppression = {
      vendorId: delivery.vendorId,
      recipientHash: delivery.recipientHash,
    };
    // WO-D4 (review M1): a suppression only keeps or raises its strength
    // (src/lib/email-suppression-reasons.ts). An unsubscribe click must not
    // turn a bounce or complaint row back into `recipient_request`, which
    // would let the fixed-session cancellation notice through again.
    // 1. Create the row if there is none (a concurrent insert of the same row
    //    waits and then does nothing, instead of failing).
    await tx.emailSuppression.createMany({
      data: [{
        ...suppression,
        recipientMaskedEmail: delivery.recipientMaskedEmail,
        reason: EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON,
        source: UNSUBSCRIBE_LINK_SOURCE,
      }],
      skipDuplicates: true,
    });
    // 2. Write the unsubscribe over the row only when it was resubscribed or
    //    holds a reason no stronger than `recipient_request`. The condition is
    //    part of the UPDATE, so a provider event that strengthened the row in
    //    the meantime is kept.
    await tx.emailSuppression.updateMany({
      where: {
        ...suppression,
        OR: [
          { resubscribedAt: { not: null } },
          { reason: { in: emailSuppressionReasonsReplaceableBy(EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON) } },
        ],
      },
      data: {
        recipientMaskedEmail: delivery.recipientMaskedEmail,
        reason: EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON,
        source: UNSUBSCRIBE_LINK_SOURCE,
        suppressedAt: new Date(),
        resubscribedAt: null,
      },
    });
    await tx.emailDelivery.updateMany({
      where: {
        vendorId: delivery.vendorId,
        recipientHash: delivery.recipientHash,
        status: { in: ["queued", "failed"] },
        // A voluntary login request is independent of the marketing preference,
        // and so is a fixed-session cancellation notice (a service message the
        // merchant caused). The already-registered notice, which anyone who
        // types the email can trigger, is stopped like any other mail. When
        // the row stays a bounce or complaint, dispatch still suppresses a
        // queued cancellation notice (isSuppressionExempt).
        trigger: { notIn: ["student_portal_magic_link", "form_submission_verification", "fixed_session_cancelled"] },
      },
      data: {
        status: "suppressed",
        nextAttemptAt: null,
        lastErrorCode: "recipient_suppressed",
      },
    });
    // F-3: the recipient's follow-up sequences at this vendor stop with the
    // same commit, so no later step is queued for them.
    await cancelDelayedStepRunsForRecipient(tx, {
      vendorId: delivery.vendorId,
      recipientHash: delivery.recipientHash,
    });
  });
  return resultRedirect(request, "done");
}

import type { Prisma, PrismaClient } from "@prisma/client";
import { getDb } from "@/lib/db";
import {
  EMAIL_PROVIDER_BOUNCED_PERMANENT_CODE,
  EMAIL_PROVIDER_BOUNCED_TEMPORARY_CODE,
  EMAIL_PROVIDER_COMPLAINED_CODE,
  EMAIL_PROVIDER_DELIVERY_DELAYED_CODE,
  EMAIL_PROVIDER_FAILED_CODE,
  EMAIL_PROVIDER_SUPPRESSED_CODE,
  EMAIL_DELIVERY_LEASE_MS,
  type EmailDeliveryProviderOutcomeStatus,
} from "@/lib/email-delivery-status";
import {
  EMAIL_SUPPRESSION_BOUNCE_REASON,
  EMAIL_SUPPRESSION_COMPLAINT_REASON,
  emailSuppressionReasonStrength,
} from "@/lib/email-suppression-reasons";
import { isUniqueConstraintError } from "@/lib/live-slug";
import { isTransientTransactionConflict, withSerializableRetry } from "@/lib/serializable-retry";

/**
 * WO-D4: what the e-mail provider (Resend) reports after it accepted a
 * message, written back to `EmailDelivery` and, for a permanent bounce or a
 * spam complaint, to the vendor's `EmailSuppression` list.
 *
 * - The event names no vendor. The vendor is always the `vendorId` of the
 *   `EmailDelivery` found by `providerMessageId`; nothing else in the event is
 *   trusted for tenancy. No e-mail address is read from the event or stored:
 *   the suppression row reuses the delivery's own recipient hash and mask.
 * - One-way state machine (no event-id table, no migration): a status only
 *   moves forward, so a redelivered event changes nothing and a late
 *   `delivered` never overwrites `bounced` or `complained`.
 * - A9-05: `email.failed` and `email.suppressed` (the provider's own do-not-send
 *   list) only change the delivery's status and reason. They never write the
 *   vendor's `EmailSuppression`: the provider's list is shared by every
 *   tenant, so copying it would let one tenant's bounce block another's mail,
 *   and the provider already refuses those sends on its own. Only this
 *   vendor's own hard bounces and complaints stop its later mail.
 * - A9-05: an event can arrive before `dispatchEmailDelivery` has written the
 *   provider message id back. While a claimed send is still in flight the
 *   result says so (`awaiting_send_record`) and the route answers 503, so the
 *   provider redelivers the same event a few seconds later; no event is stored.
 * - Only provider-accepted rows (`sent` or a later outcome) are touched; a
 *   queued, failed, suppressed or superseded row is never changed here.
 */
export const RESEND_WEBHOOK_ACTOR_LABEL = "webhook:resend";
/** `EmailSuppression.source` of rows written from provider reports. */
export const EMAIL_SUPPRESSION_PROVIDER_SOURCE = "provider_webhook";
export { EMAIL_SUPPRESSION_BOUNCE_REASON, EMAIL_SUPPRESSION_COMPLAINT_REASON };

const PROVIDER_MESSAGE_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;

const EVENT_STATUS: Readonly<Record<string, EmailDeliveryProviderOutcomeStatus>> = {
  "email.delivered": "delivered",
  "email.delivery_delayed": "delivery_delayed",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.failed": "provider_failed",
  "email.suppressed": "provider_suppressed",
};

export type EmailProviderOutcome = {
  status: EmailDeliveryProviderOutcomeStatus;
  lastErrorCode: string | null;
  suppressionReason: typeof EMAIL_SUPPRESSION_BOUNCE_REASON | typeof EMAIL_SUPPRESSION_COMPLAINT_REASON | null;
};

export type ParsedResendEmailEvent =
  | { kind: "outcome"; type: string; providerMessageId: string; occurredAt: Date | null; outcome: EmailProviderOutcome }
  | { kind: "ignored"; type: string }
  // `type` is set only when it is one of the handled event names above, so a
  // log line can carry it without echoing anything the sender chose.
  | { kind: "invalid"; type: string | null };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseTime(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time;
}

/** Resend's bounce `type`: only `Permanent` is a hard bounce. */
export function isPermanentBounce(bounce: unknown) {
  const type = record(bounce)?.type;
  return typeof type === "string" && type.trim().toLowerCase() === "permanent";
}

export function outcomeForEvent(type: string, data: Record<string, unknown>): EmailProviderOutcome | null {
  const status = EVENT_STATUS[type];
  if (!status) return null;
  if (status === "delivered") return { status, lastErrorCode: null, suppressionReason: null };
  if (status === "delivery_delayed") return { status, lastErrorCode: EMAIL_PROVIDER_DELIVERY_DELAYED_CODE, suppressionReason: null };
  if (status === "provider_failed") return { status, lastErrorCode: EMAIL_PROVIDER_FAILED_CODE, suppressionReason: null };
  if (status === "provider_suppressed") return { status, lastErrorCode: EMAIL_PROVIDER_SUPPRESSED_CODE, suppressionReason: null };
  if (status === "complained") {
    return { status, lastErrorCode: EMAIL_PROVIDER_COMPLAINED_CODE, suppressionReason: EMAIL_SUPPRESSION_COMPLAINT_REASON };
  }
  return isPermanentBounce(data.bounce)
    ? { status, lastErrorCode: EMAIL_PROVIDER_BOUNCED_PERMANENT_CODE, suppressionReason: EMAIL_SUPPRESSION_BOUNCE_REASON }
    : { status, lastErrorCode: EMAIL_PROVIDER_BOUNCED_TEMPORARY_CODE, suppressionReason: null };
}

/**
 * Reads only the fields this module needs from a verified Resend event:
 * `type`, `created_at` and `data.email_id` (plus `data.bounce.type`). The
 * recipient list and every other field are ignored.
 */
export function parseResendEmailEvent(payload: unknown): ParsedResendEmailEvent {
  const event = record(payload);
  const type = event?.type;
  if (!event || typeof type !== "string" || type.length === 0 || type.length > 64) return { kind: "invalid", type: null };
  if (!Object.hasOwn(EVENT_STATUS, type)) return { kind: "ignored", type };
  const data = record(event.data);
  const providerMessageId = data?.email_id;
  if (!data || typeof providerMessageId !== "string" || !PROVIDER_MESSAGE_ID.test(providerMessageId)) return { kind: "invalid", type };
  const outcome = outcomeForEvent(type, data);
  if (!outcome) return { kind: "ignored", type };
  return { kind: "outcome", type, providerMessageId, occurredAt: parseTime(event.created_at), outcome };
}

/**
 * Position in the one-way state machine; null for a row the provider has not
 * accepted (never changed by provider events). A temporary bounce ranks below
 * a permanent one so a later hard bounce still applies.
 */
export function providerOutcomeRank(status: string, lastErrorCode: string | null): number | null {
  switch (status) {
    case "sent": return 0;
    case "delivery_delayed": return 10;
    case "delivered": return 20;
    // The provider never sent it (or skipped it): ahead of a late
    // delivered/delayed, behind a bounce or complaint on the same message.
    case "provider_suppressed": return 25;
    case "provider_failed": return 26;
    case "bounced": return lastErrorCode === EMAIL_PROVIDER_BOUNCED_TEMPORARY_CODE ? 30 : 40;
    case "complained": return 50;
    default: return null;
  }
}

export type EmailProviderEventResult =
  | { status: "unknown_delivery" }
  // No delivery has this id yet, but a claimed send is still waiting for its
  // provider message id to be written back: the caller must ask for a redelivery.
  | { status: "awaiting_send_record" }
  | { status: "ambiguous_delivery" }
  | {
    status: "applied" | "unchanged" | "not_provider_accepted";
    vendorId: string;
    deliveryId: string;
    deliveryStatus: string;
    suppression: "created" | "strengthened" | "reactivated" | "unchanged" | "none";
  };

export class ProviderEventConflictError extends Error {
  constructor() {
    super("Email delivery changed while applying a provider event.");
    this.name = "ProviderEventConflictError";
  }
}

type ProviderEventDatabase = Pick<PrismaClient, "emailDelivery" | "$transaction">;

type SuppressionInput = {
  vendorId: string;
  recipientHash: string;
  recipientMaskedEmail: string;
  reason: string;
  /** When the provider says the event happened; null when the event had no usable time. */
  occurredAt: Date | null;
  now: Date;
};

/**
 * Adds the recipient to this vendor's do-not-send list. An active row is only
 * replaced by a stronger reason (`src/lib/email-suppression-reasons.ts`:
 * recipient_request < bounce < complaint), so a redelivered or older event
 * never weakens it. A row the recipient resubscribed is reactivated only by an
 * event known to have happened after that; an event without a time never
 * reactivates it.
 *
 * Every write is a compare-and-set on the row just read. If another writer
 * (the unsubscribe link, or a concurrent event) changed the row first, this
 * throws `ProviderEventConflictError` and the caller's bounded retry re-reads
 * the row and decides again.
 */
async function suppressRecipient(tx: Prisma.TransactionClient, input: SuppressionInput) {
  const where = { vendorId_recipientHash: { vendorId: input.vendorId, recipientHash: input.recipientHash } };
  const existing = await tx.emailSuppression.findUnique({
    where,
    select: { id: true, reason: true, resubscribedAt: true },
  });
  if (!existing) {
    // A concurrent create of the same row raises P2002; the caller re-runs the
    // whole transaction, which then takes the update path below.
    await tx.emailSuppression.create({
      data: {
        vendorId: input.vendorId,
        recipientHash: input.recipientHash,
        recipientMaskedEmail: input.recipientMaskedEmail,
        reason: input.reason,
        source: EMAIL_SUPPRESSION_PROVIDER_SOURCE,
        suppressedAt: input.now,
      },
    });
    return "created" as const;
  }
  if (existing.resubscribedAt) {
    if (!input.occurredAt || input.occurredAt <= existing.resubscribedAt) return "unchanged" as const;
    const updated = await tx.emailSuppression.updateMany({
      where: { id: existing.id, vendorId: input.vendorId, reason: existing.reason, resubscribedAt: existing.resubscribedAt },
      data: { reason: input.reason, source: EMAIL_SUPPRESSION_PROVIDER_SOURCE, suppressedAt: input.now, resubscribedAt: null },
    });
    if (updated.count !== 1) throw new ProviderEventConflictError();
    return "reactivated" as const;
  }
  const current = emailSuppressionReasonStrength(existing.reason);
  // Unknown reasons are left alone: they are not ours to reinterpret.
  if (current === null || current >= (emailSuppressionReasonStrength(input.reason) ?? 0)) return "unchanged" as const;
  const updated = await tx.emailSuppression.updateMany({
    where: { id: existing.id, vendorId: input.vendorId, reason: existing.reason, resubscribedAt: null },
    // `suppressedAt` keeps the time the address was first put on the list
    // (e.g. the unsubscribe click); the audit log records the upgrade.
    data: { reason: input.reason, source: EMAIL_SUPPRESSION_PROVIDER_SOURCE },
  });
  if (updated.count !== 1) throw new ProviderEventConflictError();
  return "strengthened" as const;
}

/**
 * Applies one verified provider outcome. Unknown provider message ids (mail
 * not sent through `EmailDelivery`, e.g. sign-in codes, or another
 * environment's mail) change nothing.
 */
export async function applyEmailProviderOutcome(input: {
  providerMessageId: string;
  outcome: EmailProviderOutcome;
  occurredAt?: Date | null;
  now?: Date;
  database?: ProviderEventDatabase;
}): Promise<EmailProviderEventResult> {
  const database = input.database ?? getDb();
  const now = input.now ?? new Date();
  // No provider time: never treat the event as newer than a resubscription.
  const occurredAt = input.occurredAt ?? null;
  const target = providerOutcomeRank(input.outcome.status, input.outcome.lastErrorCode)!;

  return withSerializableRetry(() => database.$transaction(async (tx) => {
    // Provider ids are global; more than one row would mean the id cannot
    // tell the tenants apart, so nothing is written.
    const matches = await tx.emailDelivery.findMany({
      where: { providerMessageId: input.providerMessageId },
      select: {
        id: true,
        vendorId: true,
        status: true,
        lastErrorCode: true,
        recipientHash: true,
        recipientMaskedEmail: true,
      },
      take: 2,
    });
    if (matches.length === 0) {
      // Mail not sent through EmailDelivery (sign-in codes, other environments)
      // never has a row, so only an in-flight claim (younger than its lease)
      // makes a missing id worth a redelivery; after the lease the dispatcher
      // recovers the claim and the id is written by the resend.
      const inFlight = await tx.emailDelivery.count({
        where: { status: "sending", providerMessageId: null, claimedAt: { gte: new Date(now.getTime() - EMAIL_DELIVERY_LEASE_MS) } },
      });
      return inFlight > 0 ? { status: "awaiting_send_record" as const } : { status: "unknown_delivery" as const };
    }
    if (matches.length > 1) return { status: "ambiguous_delivery" as const };
    const delivery = matches[0]!;
    const vendorId = delivery.vendorId;
    const current = providerOutcomeRank(delivery.status, delivery.lastErrorCode);
    if (current === null) {
      return { status: "not_provider_accepted" as const, vendorId, deliveryId: delivery.id, deliveryStatus: delivery.status, suppression: "none" as const };
    }

    let deliveryStatus = delivery.status;
    let moved = false;
    if (target > current) {
      const updated = await tx.emailDelivery.updateMany({
        // Compare-and-set on the state just read: a concurrent event that
        // moved the row first makes this one a no-op.
        where: { id: delivery.id, vendorId, status: delivery.status, lastErrorCode: delivery.lastErrorCode },
        data: { status: input.outcome.status, lastErrorCode: input.outcome.lastErrorCode },
      });
      if (updated.count !== 1) throw new ProviderEventConflictError();
      deliveryStatus = input.outcome.status;
      moved = true;
    }

    const suppression = input.outcome.suppressionReason
      ? await suppressRecipient(tx, {
        vendorId,
        recipientHash: delivery.recipientHash,
        recipientMaskedEmail: delivery.recipientMaskedEmail,
        reason: input.outcome.suppressionReason,
        occurredAt,
        now,
      })
      : "none" as const;

    const changed = moved || (suppression !== "none" && suppression !== "unchanged");
    if (changed) {
      await tx.auditLog.create({
        data: {
          vendorId,
          actorLabel: RESEND_WEBHOOK_ACTOR_LABEL,
          action: "email_delivery_provider_event",
          targetType: "EmailDelivery",
          targetId: delivery.id,
          before: { status: delivery.status, errorCode: delivery.lastErrorCode },
          after: {
            status: deliveryStatus,
            errorCode: moved ? input.outcome.lastErrorCode : delivery.lastErrorCode,
            suppression,
            ...(input.outcome.suppressionReason ? { suppressionReason: input.outcome.suppressionReason } : {}),
          },
        },
      });
    }
    return {
      status: changed ? "applied" as const : "unchanged" as const,
      vendorId,
      deliveryId: delivery.id,
      deliveryStatus,
      suppression,
    };
  }), {
    attempts: 4,
    retryOn: (error) => error instanceof ProviderEventConflictError || isUniqueConstraintError(error) || isTransientTransactionConflict(error),
  });
}

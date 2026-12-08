/**
 * WO-D4: `EmailDelivery.status` values written after the e-mail provider has
 * accepted a message. `sent` is set by `dispatchEmailDelivery`; the provider
 * webhook (`src/lib/email-provider-events.ts`) may later move a sent row to
 * one of the provider outcomes below. Every one of them means "handed to the
 * provider": duplicate checks, daily usage and "sent" counts treat them like
 * `sent`, and none of them is ever claimed, retried or requeued.
 *
 * Client-safe: no server imports.
 */
export const EMAIL_DELIVERY_PROVIDER_OUTCOME_STATUSES = [
  "delivered",
  "delivery_delayed",
  "bounced",
  "complained",
  // A9-05: the provider reported it could not send the message (`email.failed`)
  // or skipped it because the address is on its own do-not-send list
  // (`email.suppressed`). Neither is retried or requeued from here.
  "provider_failed",
  "provider_suppressed",
] as const;

export type EmailDeliveryProviderOutcomeStatus = (typeof EMAIL_DELIVERY_PROVIDER_OUTCOME_STATUSES)[number];

/** `sent` and every later provider outcome. */
export const EMAIL_DELIVERY_SENT_STATUSES: readonly string[] = ["sent", ...EMAIL_DELIVERY_PROVIDER_OUTCOME_STATUSES];

const SENT_STATUS_SET: ReadonlySet<string> = new Set(EMAIL_DELIVERY_SENT_STATUSES);

/** Whether the provider accepted this delivery (`sent` or a later provider outcome). */
export function isEmailDeliverySentStatus(status: string | null | undefined) {
  return typeof status === "string" && SENT_STATUS_SET.has(status);
}

/** Sum of the per-status counts that mean the provider accepted the message. */
export function sumEmailDeliverySentCounts(counts: Readonly<Record<string, number | undefined>> | ReadonlyMap<string, number>) {
  let total = 0;
  for (const status of EMAIL_DELIVERY_SENT_STATUSES) {
    const value = counts instanceof Map ? counts.get(status) : (counts as Readonly<Record<string, number | undefined>>)[status];
    total += value ?? 0;
  }
  return total;
}

/** `lastErrorCode` values the provider webhook writes next to its status. */
export const EMAIL_PROVIDER_DELIVERY_DELAYED_CODE = "provider_delivery_delayed";
export const EMAIL_PROVIDER_BOUNCED_PERMANENT_CODE = "provider_bounced_permanent";
export const EMAIL_PROVIDER_BOUNCED_TEMPORARY_CODE = "provider_bounced_temporary";
export const EMAIL_PROVIDER_COMPLAINED_CODE = "provider_complained";
export const EMAIL_PROVIDER_FAILED_CODE = "provider_failed";
export const EMAIL_PROVIDER_SUPPRESSED_CODE = "provider_suppressed";

/**
 * How long a claimed (`sending`) delivery keeps its lease. The dispatcher
 * recovers a claim older than this, and the provider webhook only waits for
 * the write-back of a provider message id while the claim is younger.
 */
export const EMAIL_DELIVERY_LEASE_MS = 10 * 60 * 1_000;

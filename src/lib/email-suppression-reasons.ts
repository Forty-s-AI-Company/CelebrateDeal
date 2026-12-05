/**
 * WO-D4 (review M1): `EmailSuppression.reason` values and how strong each is.
 * One active row per vendor and recipient; a write may only keep or raise its
 * strength, never lower it:
 *
 *   recipient_request (unsubscribe link) < bounce (hard bounce) < complaint
 *
 * A weaker reason matters: `isSuppressionExempt` lets the fixed-session
 * cancellation notice through a `recipient_request` row, but not through a
 * bounce or complaint. So an unsubscribe click after a complaint must not turn
 * the row back into `recipient_request`.
 *
 * Both writers use this table: the unsubscribe route and the provider webhook
 * (`src/lib/email-provider-events.ts`). Unknown reasons are never replaced.
 * Client-safe: no server imports.
 */
export const EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON = "recipient_request";
export const EMAIL_SUPPRESSION_BOUNCE_REASON = "bounce";
export const EMAIL_SUPPRESSION_COMPLAINT_REASON = "complaint";

const STRENGTH: Readonly<Record<string, number>> = {
  [EMAIL_SUPPRESSION_RECIPIENT_REQUEST_REASON]: 1,
  [EMAIL_SUPPRESSION_BOUNCE_REASON]: 2,
  [EMAIL_SUPPRESSION_COMPLAINT_REASON]: 3,
};

/** Strength of a reason; null for a reason this table does not know. */
export function emailSuppressionReasonStrength(reason: string): number | null {
  return Object.hasOwn(STRENGTH, reason) ? STRENGTH[reason]! : null;
}

/**
 * The known reasons an active row may hold for `reason` to be written over it:
 * those no stronger than `reason` (an equal reason only refreshes the row).
 */
export function emailSuppressionReasonsReplaceableBy(reason: string): string[] {
  const strength = emailSuppressionReasonStrength(reason);
  if (strength === null) return [];
  return Object.keys(STRENGTH).filter((candidate) => STRENGTH[candidate]! <= strength);
}

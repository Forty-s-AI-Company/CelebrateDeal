import { referralDiscountedPriceCents } from "@/lib/platform-referral-program";

/**
 * The first payment of a plan selection, as the plan page shows it and as the
 * checkout charges it (A21-10 review MAJOR-1). Pure module, shared with the
 * browser form.
 */

/** Hidden field of the plan form: the first payment the merchant saw, in cents. */
export const SHOWN_FIRST_PAYMENT_FIELD = "shownFirstPaymentCents";

/** The plan's price, less the referral discount. Free plans have none, and test plans (never `isActive`) have fixed prices. */
export function firstPaymentCents(plan: { isActive: boolean; monthlyPriceCents: number }, discountBps: number) {
  return plan.isActive && plan.monthlyPriceCents > 0 ? referralDiscountedPriceCents(plan.monthlyPriceCents, discountBps) : plan.monthlyPriceCents;
}

/**
 * Whether the merchant saw the amount this selection charges now. The
 * submitted value is only compared, never used: anything but exactly the
 * server's own amount means "show the page again". Between opening the page
 * and pressing the button the amount can change (another referral link, an
 * expired click, a new month's level, ended rates, a new plan price).
 *
 * A form without the field was rendered before it existed, when the page
 * showed plan prices only, so it is accepted for the plan's own price.
 */
export function sawFirstPayment(shown: FormDataEntryValue | null, charged: { amountCents: number; listPriceCents: number }) {
  return shown === null ? charged.amountCents === charged.listPriceCents : shown === String(charged.amountCents);
}

import { describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";

/**
 * B04-04: indexes that schema.prisma cannot express. `prisma migrate diff`
 * does not compare partial indexes at all, so the drift check in
 * scripts/prisma-drift-check.mjs cannot notice if a migration drops or
 * rebuilds one. These indexes carry business invariants (one active booking
 * per slot, one spotlight per live, one active credit per source order, one
 * active upline, one pending settlement adjustment, one open login email
 * change per user, one open support login email change per user (A9-02),
 * one refund row per provider event of a payment, one payout
 * item per settlement) or keep buyer search and the consultation step's
 * verified-address lookup (Q-12), the owed delayed-step runs (Q-13) and the
 * watch pass's same-person check (A2-01) and the settlement month's payments
 * (A20-11) off full-table scans, so assert the
 * complete definition (columns, method, operator class and predicate).
 */
// pg_get_indexdef always schema-qualifies the table; the suite runs in public
// and, for the concurrency rerun, in disposable wp17_ci/wp18_ci schemas built
// by the same migrations.
function expectedIndexDefinitions(schema: string): Record<string, string> {
  return {
    // Q-13: execution logs that still owe a delayed-step run (startPendingAutomationRuns).
    AutomationExecutionLog_delayed_steps_pending_idx:
      `CREATE INDEX "AutomationExecutionLog_delayed_steps_pending_idx" ON ${schema}."AutomationExecutionLog" USING btree ("completedAt") WHERE ("delayedStepsPendingSubjectId" IS NOT NULL)`,
    // A7-02 (SEC-09): the per-mailbox cap on registration verification e-mails
    // (verificationRecipientCapReached); only queued verification e-mails carry the hash.
    EmailDelivery_platformRecipientHash_createdAt_idx:
      `CREATE INDEX "EmailDelivery_platformRecipientHash_createdAt_idx" ON ${schema}."EmailDelivery" USING btree ("platformRecipientHash", "createdAt") WHERE ("platformRecipientHash" IS NOT NULL)`,
    ConsultationBooking_active_slot_key:
      `CREATE UNIQUE INDEX "ConsultationBooking_active_slot_key" ON ${schema}."ConsultationBooking" USING btree ("vendorId", "eventId", "startTime") WHERE (status = 'scheduled'::"ConsultationBookingStatus")`,
    FormSubmission_email_trgm_idx:
      `CREATE INDEX "FormSubmission_email_trgm_idx" ON ${schema}."FormSubmission" USING gin (email gin_trgm_ops)`,
    // A2-01: the watch pass's "same person already ran" check (rulesSamePersonRan);
    // expression and predicate must match the query.
    FormSubmission_live_email_normalized_idx:
      `CREATE INDEX "FormSubmission_live_email_normalized_idx" ON ${schema}."FormSubmission" USING btree ("liveId", lower(btrim(email))) WHERE ("liveId" IS NOT NULL)`,
    FormSubmission_name_trgm_idx:
      `CREATE INDEX "FormSubmission_name_trgm_idx" ON ${schema}."FormSubmission" USING gin (name gin_trgm_ops)`,
    FormSubmission_phone_trgm_idx:
      `CREATE INDEX "FormSubmission_phone_trgm_idx" ON ${schema}."FormSubmission" USING gin (phone gin_trgm_ops)`,
    // Q-12: the consultation delayed step's verified-address lookup
    // (hasVerifiedRegistration); expression and predicate must match the query.
    FormSubmission_verified_email_normalized_idx:
      `CREATE INDEX "FormSubmission_verified_email_normalized_idx" ON ${schema}."FormSubmission" USING btree (lower(btrim(email))) WHERE ("verificationStatus" = 'VERIFIED'::"FormSubmissionVerificationStatus")`,
    // A8-05 (A7-03 review MINOR-B): the viewer poll's hidden-id read
    // (cachedHiddenMessages in src/lib/live-chat.ts); the predicate must match its status literal.
    LiveChatMessage_hidden_vendorId_liveId_updatedAt_idx:
      `CREATE INDEX "LiveChatMessage_hidden_vendorId_liveId_updatedAt_idx" ON ${schema}."LiveChatMessage" USING btree ("vendorId", "liveId", "updatedAt") WHERE (status = 'hidden'::text)`,
    LiveQuestion_one_spotlight_per_live_key:
      `CREATE UNIQUE INDEX "LiveQuestion_one_spotlight_per_live_key" ON ${schema}."LiveQuestion" USING btree ("liveId") WHERE (status = 'spotlight'::"LiveQuestionStatus")`,
    RefundRecord_paymentTransactionId_providerEventId_key:
      `CREATE UNIQUE INDEX "RefundRecord_paymentTransactionId_providerEventId_key" ON ${schema}."RefundRecord" USING btree ("paymentTransactionId", "providerEventId") WHERE ("providerEventId" IS NOT NULL)`,
    SettlementAdjustmentRequest_one_pending_per_settlement:
      `CREATE UNIQUE INDEX "SettlementAdjustmentRequest_one_pending_per_settlement" ON ${schema}."SettlementAdjustmentRequest" USING btree ("settlementId") WHERE (status = 'pending'::text)`,
    // A-2 05: the pending-payment reconciler's scan (src/lib/payment-pending-reconciliation.ts);
    // the predicate must match the scan's literals.
    PaymentTransaction_payuni_reconcilable_createdAt_idx:
      `CREATE INDEX "PaymentTransaction_payuni_reconcilable_createdAt_idx" ON ${schema}."PaymentTransaction" USING btree ("createdAt") WHERE (("providerName" = 'payuni'::text) AND (status = ANY (ARRAY['pending'::text, 'expired'::text])))`,
    // A20-11: payments settled in a later month than they were made in
    // (settlementMonthPaymentWhere, readLateSettlementPayments).
    PaymentTransaction_vendorId_settlementMonthKey_late_idx:
      `CREATE INDEX "PaymentTransaction_vendorId_settlementMonthKey_late_idx" ON ${schema}."PaymentTransaction" USING btree ("vendorId", "settlementMonthKey") WHERE ("settlementMonthKey" IS NOT NULL)`,
    // Dashboard redesign review m-1: the dashboard's per-live paid orders
    // (readDashboardLivePerformance); expression and predicate must match the query.
    PaymentTransaction_vendorId_sourceLiveId_paid_idx:
      `CREATE INDEX "PaymentTransaction_vendorId_sourceLiveId_paid_idx" ON ${schema}."PaymentTransaction" USING btree ("vendorId", ((metadata ->> 'sourceLiveId'::text))) WHERE (status = 'paid'::text)`,
    // Platform referral renewals: a vendor is referred once, on its first plan
    // payment; renewal commissions are not limited by these two indexes.
    PlatformReferralCommission_active_vendor_month_key:
      `CREATE UNIQUE INDEX "PlatformReferralCommission_active_vendor_month_key" ON ${schema}."PlatformReferralCommission" USING btree ("vendorId", "serviceMonthKey") WHERE (status <> 'void'::text)`,
    PlatformReferralCommission_first_payment_subscription_key:
      `CREATE UNIQUE INDEX "PlatformReferralCommission_first_payment_subscription_key" ON ${schema}."PlatformReferralCommission" USING btree ("subscriptionId") WHERE (kind = 'first_payment'::text)`,
    PlatformReferralCommission_first_payment_vendor_key:
      `CREATE UNIQUE INDEX "PlatformReferralCommission_first_payment_vendor_key" ON ${schema}."PlatformReferralCommission" USING btree ("vendorId") WHERE (kind = 'first_payment'::text)`,
    PayoutItem_vendorId_settlementId_key:
      `CREATE UNIQUE INDEX "PayoutItem_vendorId_settlementId_key" ON ${schema}."PayoutItem" USING btree ("vendorId", "settlementId") WHERE ("settlementId" IS NOT NULL)`,
    PostPurchaseCredit_vendorId_sourceOrderId_active_key:
      `CREATE UNIQUE INDEX "PostPurchaseCredit_vendorId_sourceOrderId_active_key" ON ${schema}."PostPurchaseCredit" USING btree ("vendorId", "sourceOrderId") WHERE ("releasedAt" IS NULL)`,
    SupportLoginEmailChangeRequest_one_open_per_user:
      `CREATE UNIQUE INDEX "SupportLoginEmailChangeRequest_one_open_per_user" ON ${schema}."SupportLoginEmailChangeRequest" USING btree ("userId") WHERE (("approvedAt" IS NULL) AND ("cancelledAt" IS NULL))`,
    TeamMembershipRelationship_one_active_upline:
      `CREATE UNIQUE INDEX "TeamMembershipRelationship_one_active_upline" ON ${schema}."TeamMembershipRelationship" USING btree ("downlineMembershipId") WHERE ("endedAt" IS NULL)`,
    UserEmailChangeRequest_one_open_per_user:
      `CREATE UNIQUE INDEX "UserEmailChangeRequest_one_open_per_user" ON ${schema}."UserEmailChangeRequest" USING btree ("userId") WHERE (("consumedAt" IS NULL) AND ("revokedAt" IS NULL))`,
  };
}

describe("indexes Prisma cannot express", () => {
  it("keeps every partial (unique or expression) and trigram index with its exact definition", async () => {
    const [current] = await getDb().$queryRaw<Array<{ schema: string | null }>>`SELECT pg_catalog.current_schema() AS schema`;
    const targetSchema = current?.schema ?? "";
    expect(targetSchema).toMatch(/^[a-z_][a-z0-9_]*$/);
    const expected = expectedIndexDefinitions(targetSchema);
    const rows = await getDb().$queryRaw<Array<{ index: string; definition: string; valid: boolean }>>`
      SELECT index_class.relname AS index,
             pg_catalog.pg_get_indexdef(index_class.oid) AS definition,
             pg_index.indisvalid AS valid
      FROM pg_catalog.pg_index
      INNER JOIN pg_catalog.pg_class AS index_class ON index_class.oid = pg_index.indexrelid
      INNER JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
      WHERE namespace.nspname = ${targetSchema}
        AND index_class.relname = ANY(${Object.keys(expected)}::text[])
      ORDER BY index_class.relname
    `;
    expect(Object.fromEntries(rows.map((row) => [row.index, row.definition]))).toEqual(expected);
    expect(rows.every((row) => row.valid)).toBe(true);
  });
});

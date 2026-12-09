-- A10-07 (owner 2026-12-09): after a merchant accepts the 封測合作協議, or
-- once a new account's login address is verified after it accepted the terms
-- and privacy notice, the platform e-mails the account a copy of what it
-- agreed to (src/lib/policy-consent-copy.ts).
--
--   * One row per consent at most (unique "consentId"): inserting it is the
--     claim to send, so a repeated or concurrent submission sends nothing more.
--   * "status": sending -> sent | failed. Only the masked recipient and the
--     provider's message id are stored, never the address or the mail body.
--   * Rows go with their consent (CASCADE), and the consent with its user.
--   * The email-deliveries job sends "failed" rows and "sending" rows idle
--     for 15 minutes again: "retryCount" counts those rounds (at most 3, only
--     within 23 hours of "createdAt"), "exhaustedAt" ends them.
--
-- New empty table, so plain CREATE INDEX is safe. ADD FOREIGN KEY holds
-- SHARE ROW EXCLUSIVE on "UserPolicyConsent" (a small table) until commit.
CREATE TABLE "PolicyConsentCopyEmail" (
    "id" TEXT NOT NULL,
    "consentId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "recipientMaskedEmail" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "lastErrorCode" TEXT,
    "sentAt" TIMESTAMP(3),
    "exhaustedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PolicyConsentCopyEmail_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PolicyConsentCopyEmail_status_check" CHECK ("status" IN ('sending', 'sent', 'failed')),
    CONSTRAINT "PolicyConsentCopyEmail_attemptCount_check" CHECK ("attemptCount" >= 0),
    CONSTRAINT "PolicyConsentCopyEmail_retryCount_check" CHECK ("retryCount" >= 0),
    CONSTRAINT "PolicyConsentCopyEmail_sent_check" CHECK (("status" = 'sent') = ("sentAt" IS NOT NULL))
);

CREATE UNIQUE INDEX "PolicyConsentCopyEmail_consentId_key"
ON "PolicyConsentCopyEmail"("consentId");

CREATE INDEX "PolicyConsentCopyEmail_status_updatedAt_idx"
ON "PolicyConsentCopyEmail"("status", "updatedAt");

ALTER TABLE "PolicyConsentCopyEmail"
ADD CONSTRAINT "PolicyConsentCopyEmail_consentId_fkey"
FOREIGN KEY ("consentId") REFERENCES "UserPolicyConsent"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Same defense in depth as every other public table (20261020090000).
ALTER TABLE "PolicyConsentCopyEmail" ENABLE ROW LEVEL SECURITY;

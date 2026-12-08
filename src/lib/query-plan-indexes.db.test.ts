import { describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";
import { EMAIL_DELIVERY_SENT_STATUSES } from "@/lib/email-delivery-status";

/**
 * A8-05: the reads the new indexes were added for must be able to use them.
 * The test database is tiny, so sequential and bitmap-heap plans are
 * discouraged inside one transaction; the planner then shows which index can
 * serve the query. Plans on a large synthetic data set are in the A8-05 PR.
 * The SQL mirrors the Prisma queries named in each case.
 */
async function explain(sql: string, ...values: unknown[]) {
  const db = getDb();
  const rows = await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
    return tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN ${sql}`, ...values);
  });
  return rows.map((row) => row["QUERY PLAN"]).join(" | ");
}

describe("A8-05 query plans", () => {
  it("counts a vendor's daily e-mail usage on (vendorId, status, sentAt) (dailyUsageWhere)", async () => {
    const plan = await explain(
      `SELECT COUNT(*) FROM "EmailDelivery"
       WHERE "vendorId" = $1
         AND (("status" = ANY($2::text[]) AND "sentAt" >= $3 AND "sentAt" < $4) OR "status" = 'sending')`,
      "vendor-plan",
      [...EMAIL_DELIVERY_SENT_STATUSES],
      new Date("2026-12-08T16:00:00.000Z"),
      new Date("2026-12-09T16:00:00.000Z"),
    );
    expect(plan).toContain("EmailDelivery_vendorId_status_sentAt_idx");
    expect(plan).toMatch(/Index Cond: .*"sentAt" >= /u);
  });

  it("reads a live's hidden chat ids from the partial index (cachedHiddenMessages)", async () => {
    const plan = await explain(
      `SELECT "id", "updatedAt" FROM "LiveChatMessage"
       WHERE "vendorId" = $1 AND "liveId" = $2 AND "source" = 'viewer' AND "isSimulated" = false AND "status" = 'hidden'
       ORDER BY "updatedAt" DESC, "id" DESC LIMIT 500`,
      "vendor-plan",
      "live-plan",
    );
    expect(plan).toContain("LiveChatMessage_hidden_vendorId_liveId_updatedAt_idx");
  });
});

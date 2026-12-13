import { describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";
import { EMAIL_DELIVERY_SENT_STATUSES } from "@/lib/email-delivery-status";
import { hiddenMessagesSql } from "@/lib/live-chat";

/**
 * A8-05: the reads the new indexes were added for must be able to use them.
 * The test database is tiny, so sequential scans are discouraged inside one
 * transaction; the planner then shows which index can serve the query. Plans
 * on a large synthetic data set are in the A8-05 PR.
 */
const HIDDEN_INDEX = "LiveChatMessage_hidden_vendorId_liveId_updatedAt_idx";

async function explain(sql: string, ...values: unknown[]) {
  const db = getDb();
  const rows = await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
    return tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN ${sql}`, ...values);
  });
  return rows.map((row) => row["QUERY PLAN"]).join(" | ");
}

/**
 * The plan a prepared statement gets once PostgreSQL switches to a generic
 * plan (a driver that caches named statements, or a direct connection without
 * pgbouncer=true): parameters are unknown while planning.
 */
async function explainGeneric(name: string, parameterTypes: string, sql: string, executeArguments: string) {
  const db = getDb();
  const rows = await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
    await tx.$executeRawUnsafe("SET LOCAL plan_cache_mode = force_generic_plan");
    await tx.$executeRawUnsafe(`PREPARE ${name}(${parameterTypes}) AS ${sql}`);
    try {
      return await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN EXECUTE ${name}(${executeArguments})`);
    } finally {
      await tx.$executeRawUnsafe(`DEALLOCATE ${name}`);
    }
  });
  return rows.map((row) => row["QUERY PLAN"]).join(" | ");
}

describe("A8-05 query plans", () => {
  it("counts a vendor's daily e-mail usage on (vendorId, status, sentAt) (dailyUsageWhere)", async () => {
    // Prisma sends `status IN ($2, $3, ...)` for the sent statuses.
    const statusParameters = EMAIL_DELIVERY_SENT_STATUSES.map((_, index) => `$${index + 2}`).join(", ");
    const start = EMAIL_DELIVERY_SENT_STATUSES.length + 2;
    const plan = await explain(
      `SELECT COUNT(*) FROM "EmailDelivery"
       WHERE "vendorId" = $1
         AND (("status" IN (${statusParameters}) AND "sentAt" >= $${start} AND "sentAt" < $${start + 1}) OR "status" = 'sending')`,
      "vendor-plan",
      ...EMAIL_DELIVERY_SENT_STATUSES,
      new Date("2026-12-08T16:00:00.000Z"),
      new Date("2026-12-09T16:00:00.000Z"),
    );
    expect(plan).toContain("EmailDelivery_vendorId_status_sentAt_idx");
    expect(plan).toMatch(/Index Cond: .*"sentAt" >= /u);
  });

  it("reads a live's hidden chat ids from the partial index with the app's own SQL (cachedHiddenMessages)", async () => {
    const query = hiddenMessagesSql("vendor-plan", "live-plan");
    expect(query.values).toEqual(["vendor-plan", "live-plan"]);
    expect(await explain(query.text, ...query.values)).toContain(HIDDEN_INDEX);
  });

  it("keeps the partial index in a generic plan because the status is a literal (review MINOR-1)", async () => {
    const query = hiddenMessagesSql("vendor-plan", "live-plan");
    const generic = await explainGeneric("a8_05_hidden_literal", "text, text", query.text, "'vendor-plan', 'live-plan'");
    expect(generic).toContain(HIDDEN_INDEX);

    // Control: the same read with the status bound as a parameter (what a
    // Prisma findMany sends) cannot prove the predicate in a generic plan.
    const bound = query.text.replace(`"status" = 'hidden'`, `"status" = $3`);
    expect(bound).not.toBe(query.text);
    const boundPlan = await explainGeneric("a8_05_hidden_bound", "text, text, text", bound, "'vendor-plan', 'live-plan', 'hidden'");
    expect(boundPlan).not.toContain(HIDDEN_INDEX);
  });
});

/**
 * A14-06: the order and registrant CSV exports page newest first with a
 * `(createdAt, id)` cursor (`createdAtDescAfter`). Each batch must start at the
 * cursor on the new `(vendorId|formId, createdAt, id)` index and read in index
 * order, with no sort step; otherwise every batch reads the whole vendor or
 * form again. The cursor condition has the same shape Prisma sends for
 * `createdAtDescAfter`, including the redundant `createdAt <= cursor` bound.
 */
describe("A14-06 export keyset plans", () => {
  const cursorAt = new Date("2026-11-20T04:00:00.000Z");
  const asOf = new Date("2026-12-14T00:00:00.000Z");

  it("reads the next batch of a vendor's orders from (vendorId, createdAt, id) without sorting", async () => {
    const plan = await explain(
      `SELECT "id", "createdAt" FROM "CommerceOrder"
       WHERE "vendorId" = $1 AND "createdAt" <= $2
         AND ("createdAt" <= $3 AND ("createdAt" < $3 OR ("createdAt" = $3 AND "id" < $4)))
       ORDER BY "createdAt" DESC, "id" DESC LIMIT 200`,
      "vendor-plan", asOf, cursorAt, "order-cursor",
    );
    expect(plan).toContain("CommerceOrder_vendorId_createdAt_id_idx");
    expect(plan).toMatch(/Index Cond: .*"createdAt" <= /u);
    expect(plan).not.toMatch(/\bSort\b/u);
  });

  it("reads the next batch of a form's registrants from (formId, createdAt, id) without sorting", async () => {
    const plan = await explain(
      `SELECT "id", "createdAt" FROM "FormSubmission"
       WHERE "formId" = $1 AND "createdAt" <= $2
         AND ("createdAt" <= $3 AND ("createdAt" < $3 OR ("createdAt" = $3 AND "id" < $4)))
       ORDER BY "createdAt" DESC, "id" DESC LIMIT 500`,
      "form-plan", asOf, cursorAt, "submission-cursor",
    );
    expect(plan).toContain("FormSubmission_formId_createdAt_id_idx");
    expect(plan).toMatch(/Index Cond: .*"createdAt" <= /u);
    expect(plan).not.toMatch(/\bSort\b/u);
  });
});

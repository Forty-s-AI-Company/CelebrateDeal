import fs from "node:fs";
import { describe, expect, it } from "vitest";

// WO-D4 (review M2): the Resend webhook looks a delivery up by provider
// message id across vendors. The index is built CONCURRENTLY as the only
// statement of its own migration (docs/production-database-runbook.md §5.3).
const MIGRATION = "20261206120000_email_delivery_provider_message_id_idx";
const STATEMENT = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "EmailDelivery_providerMessageId_idx"\n  ON "EmailDelivery" ("providerMessageId")`;

describe("EmailDelivery provider message id index (WO-D4)", () => {
  it("holds one CONCURRENTLY statement and nothing else", () => {
    const sql = fs.readFileSync(`prisma/migrations/${MIGRATION}/migration.sql`, "utf8");
    const statements = sql.replace(/--.*$/gmu, "").split(";").map((part) => part.trim()).filter(Boolean);
    expect(statements).toEqual([STATEMENT]);
  });

  it("declares the same non-unique index in schema.prisma", () => {
    const schema = fs.readFileSync("prisma/schema.prisma", "utf8");
    const block = /model EmailDelivery \{[\s\S]*?\n\}/u.exec(schema)?.[0] ?? "";
    expect(block).toContain("@@index([providerMessageId])");
    expect(block).not.toContain("@@unique([providerMessageId])");
    expect(block).toMatch(/providerMessageId\s+String\?\n/u);
  });
});

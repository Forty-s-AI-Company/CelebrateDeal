import fs from "node:fs";
import { describe, expect, it } from "vitest";

// A6 (R-09): the platform finance refund search and the "refunds in progress"
// list read across every vendor, so each lookup needs an index that does not
// lead with vendorId. Each index is built CONCURRENTLY as the only statement
// of its own migration (docs/production-database-runbook.md §5.3).
const INDEX_MIGRATIONS = [
  {
    migration: "20261205120000_payment_transaction_order_number_idx",
    statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "PaymentTransaction_orderNumber_idx"\n  ON "PaymentTransaction" ("orderNumber")`,
    model: "PaymentTransaction",
    schemaIndex: "@@index([orderNumber])",
  },
  {
    migration: "20261205120100_payment_transaction_provider_trade_no_idx",
    statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "PaymentTransaction_providerTradeNo_idx"\n  ON "PaymentTransaction" ("providerTradeNo")`,
    model: "PaymentTransaction",
    schemaIndex: "@@index([providerTradeNo])",
  },
  {
    migration: "20261205120200_refund_record_status_created_at_idx",
    statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "RefundRecord_status_createdAt_idx"\n  ON "RefundRecord" ("status", "createdAt")`,
    model: "RefundRecord",
    schemaIndex: "@@index([status, createdAt])",
  },
  {
    migration: "20261205120300_support_case_case_number_idx",
    statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "SupportCase_caseNumber_idx"\n  ON "SupportCase" ("caseNumber")`,
    model: "SupportCase",
    schemaIndex: "@@index([caseNumber])",
  },
] as const;

describe("refund search index migrations (A6)", () => {
  const schema = fs.readFileSync("prisma/schema.prisma", "utf8");

  it.each(INDEX_MIGRATIONS)("$migration holds one CONCURRENTLY statement and nothing else", ({ migration, statement }) => {
    const sql = fs.readFileSync(`prisma/migrations/${migration}/migration.sql`, "utf8");
    const statements = sql.replace(/--.*$/gmu, "").split(";").map((part) => part.trim()).filter(Boolean);
    expect(statements).toEqual([statement]);
  });

  it.each(INDEX_MIGRATIONS)("$model declares the same index in schema.prisma ($schemaIndex)", ({ model, schemaIndex }) => {
    const block = new RegExp(`model ${model} \\{[\\s\\S]*?\\n\\}`, "u").exec(schema)?.[0] ?? "";
    expect(block).not.toBe("");
    expect(block).toContain(schemaIndex);
  });
});

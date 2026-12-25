import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";

/**
 * A21-04 migrations on the disposable PostgreSQL database built by
 * `prisma migrate deploy`. The replay tests run the statements of both files,
 * read from the files themselves, inside a transaction that is rolled back, so
 * the shared database keeps its state.
 */
const MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");
const read = (name: string) => readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8");
const ADD = read("20261225100000_payout_cancelled_status");
const VALIDATE = read("20261225100100_payout_cancelled_status_validate");
const ORIGINAL = read("20261103090100_ledger_integrity_constraints");
/** DO blocks and ALTER TABLE statements, in file order. */
const statementsOf = (sql: string) => sql.match(/^(?:DO \$\$[\s\S]*?^\$\$|ALTER TABLE [^;]+);$/gmu) ?? [];
const ADD_STATEMENTS = statementsOf(ADD);
const VALIDATE_STATEMENTS = statementsOf(VALIDATE);
const code = (sql: string) => sql.replace(/^\s*--.*$/gmu, "");
/** A statement that changes rows, anywhere in the file: at a line start, after `WITH …`, or inside a DO block. */
const CHANGES_ROWS = /\b(?:UPDATE|DELETE|INSERT|MERGE|TRUNCATE)\b/iu;
const BUILDS_CONCURRENTLY = /\bCONCURRENTLY\b/iu;
/** The predicate the ledger migration wrote for a constraint this one replaces. */
const originalPredicate = (name: string) => new RegExp(`"${name}"\\s+CHECK \\(("status" IN \\([^)]*\\))\\)`, "u").exec(ORIGINAL)?.[1] ?? "";

const BATCH = "PayoutBatch_status_check";
const ITEM = "PayoutItem_status_check";
const RELEASED = "PayoutItem_cancelled_released_check";
const DEFINITIONS: Record<string, string> = {
  [BATCH]: "CHECK ((status = ANY (ARRAY['draft'::text, 'exported'::text, 'retrying'::text, 'failed'::text, 'completed'::text, 'cancelled'::text])))",
  [RELEASED]: `CHECK (((status <> 'cancelled'::text) OR ("settlementId" IS NULL)))`,
  [ITEM]: "CHECK ((status = ANY (ARRAY['pending'::text, 'paid'::text, 'failed'::text, 'retrying'::text, 'cancelled'::text])))",
};

const db = getDb();
let vendorId = "";
let settlementId = "";
let batchId = "";

beforeAll(async () => {
  const suffix = randomUUID();
  ({ id: vendorId } = await db.vendor.create({ data: { name: "A21-04 migration", slug: `a21-04-m-${suffix}`, email: `a21-04-m-${suffix}@example.test` } }));
  ({ id: settlementId } = await db.settlement.create({ data: { vendorId, monthKey: "2092-03", status: "ready_for_payout", lockedAt: new Date() } }));
  // What production has today: one paid and one failed item in the same batch.
  ({ id: batchId } = await db.payoutBatch.create({
    data: { batchNumber: `A2104-M-${suffix}`, batchDate: new Date(), status: "failed", totalAmountCents: 3_000, totalCount: 2 },
  }));
  const item = { payoutBatchId: batchId, vendorId, bankAccountDisplayName: "合＊＊＊", bankCodeDisplay: "812", bankAccountDisplayNumber: "****0001" };
  await db.payoutItem.create({ data: { ...item, status: "paid", paidAt: new Date(), payoutAmountCents: 1_000 } });
  await db.payoutItem.create({ data: { ...item, status: "failed", failReason: "銀行退回", settlementId, payoutAmountCents: 2_000 } });
});

afterAll(async () => {
  await db.payoutBatch.deleteMany({ where: { id: batchId } });
  await db.vendor.deleteMany({ where: { id: vendorId } });
});

class Rollback extends Error {}

async function rolledBack(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  await expect(db.$transaction(async (tx) => {
    await work(tx);
    throw new Rollback("rollback");
  }, { timeout: 60_000, maxWait: 10_000 })).rejects.toBeInstanceOf(Rollback);
}

const run = async (tx: Prisma.TransactionClient, statements: string[]) => { for (const statement of statements) await tx.$executeRawUnsafe(statement); };

async function constraints(client: Pick<Prisma.TransactionClient, "$queryRaw"> = db) {
  return client.$queryRaw<Array<{ name: string; definition: string; validated: boolean }>>`
    SELECT c.conname AS name, pg_catalog.pg_get_constraintdef(c.oid) AS definition, c.convalidated AS validated
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
     WHERE t.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = pg_catalog.current_schema())
       AND t.relname IN ('PayoutBatch', 'PayoutItem') AND c.contype = 'c' AND c.conname NOT LIKE '%amounts%'
     ORDER BY c.conname
  `;
}
const expected = (validated: boolean) => [BATCH, RELEASED, ITEM].map((name) => ({ name, definition: `${DEFINITIONS[name]}${validated ? "" : " NOT VALID"}`, validated }));

/**
 * Both tables as they were before A21-04. No row could be cancelled then, so
 * rows other test files left cancelled in the shared database get a former
 * status first; the rollback gives them back.
 */
async function beforeA2104(tx: Prisma.TransactionClient) {
  await run(tx, [
    `UPDATE "PayoutBatch" SET "status" = 'failed' WHERE "status" = 'cancelled'`,
    `UPDATE "PayoutItem" SET "status" = 'failed' WHERE "status" = 'cancelled'`,
    `ALTER TABLE "PayoutBatch" DROP CONSTRAINT "${BATCH}", ADD CONSTRAINT "${BATCH}" CHECK (${originalPredicate(BATCH)})`,
    `ALTER TABLE "PayoutItem" DROP CONSTRAINT "${ITEM}", DROP CONSTRAINT "${RELEASED}", ADD CONSTRAINT "${ITEM}" CHECK (${originalPredicate(ITEM)})`,
  ]);
}
const rows = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT to_jsonb(i) AS row FROM "PayoutItem" i WHERE i."payoutBatchId" = ${batchId} ORDER BY i."id"`;

describe("A21-04 payout cancelled status migrations", () => {
  it("only widens: every former value plus 'cancelled', NOT VALID first, validated in the second file, bounded lock waits, no row touched", () => {
    for (const name of [BATCH, ITEM]) {
      const former = originalPredicate(name);
      expect(former).toMatch(/^"status" IN \('/u);
      expect(ADD).toContain(`${former.slice(0, -1)}, 'cancelled')`);
    }
    expect(ADD_STATEMENTS).toHaveLength(3);
    expect(code(ADD).match(/NOT VALID/gu)).toHaveLength(3);
    expect(VALIDATE_STATEMENTS.slice(1)).toEqual([
      `ALTER TABLE "PayoutBatch" VALIDATE CONSTRAINT "${BATCH}";`,
      `ALTER TABLE "PayoutItem" VALIDATE CONSTRAINT "${ITEM}";`,
      `ALTER TABLE "PayoutItem" VALIDATE CONSTRAINT "${RELEASED}";`,
    ]);
    for (const [sql, statements] of [[ADD, ADD_STATEMENTS], [VALIDATE, VALIDATE_STATEMENTS]] as const) {
      expect(statements[0]).toContain("pg_catalog.set_config('lock_timeout', '5s', true)");
      expect(code(sql)).not.toMatch(CHANGES_ROWS);
      expect(code(sql)).not.toMatch(BUILDS_CONCURRENTLY);
    }
  });

  it.each([
    `UPDATE "PayoutItem" SET "status" = 'cancelled';`,
    `  DELETE FROM "PayoutItem";`,
    `insert into "PayoutItem" ("id") values ('x');`,
    `WITH stale AS (SELECT 1) UPDATE "PayoutBatch" SET "status" = 'failed';`,
    `DO $$ BEGIN DELETE FROM "PayoutBatch"; END $$;`,
    `TRUNCATE "PayoutItem";`,
  ])("the row-change check catches: %s", (statement) => {
    for (const sql of [ADD, VALIDATE]) {
      expect(code(`${sql}\n${statement}\n`)).toMatch(CHANGES_ROWS);
      expect(code(`${sql}\n-- ${statement}\n`)).not.toMatch(CHANGES_ROWS);
    }
  });

  it("the concurrent-build check catches an index build", () => {
    expect(code(`${ADD}\nCREATE INDEX CONCURRENTLY "x" ON "PayoutItem" ("id");\n`)).toMatch(BUILDS_CONCURRENTLY);
  });

  it("is deployed with the exact definitions, validated", async () => {
    await expect(constraints()).resolves.toEqual(expected(true));
  });

  it("applies over a batch with paid and failed items, validates, and changes no row; a second run ends the same", async () => {
    await rolledBack(async (tx) => {
      await beforeA2104(tx);
      const before = await rows(tx);
      await tx.$executeRawUnsafe("SAVEPOINT former");
      await expect(tx.payoutBatch.update({ where: { id: batchId }, data: { status: "cancelled" } })).rejects.toThrow(/PayoutBatch_status_check/u);
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT former");

      await run(tx, ADD_STATEMENTS);
      await expect(constraints(tx)).resolves.toEqual(expected(false));
      await run(tx, VALIDATE_STATEMENTS);
      await expect(constraints(tx)).resolves.toEqual(expected(true));

      await run(tx, ADD_STATEMENTS);
      await run(tx, VALIDATE_STATEMENTS);
      await run(tx, VALIDATE_STATEMENTS);
      await expect(constraints(tx)).resolves.toEqual(expected(true));
      await expect(rows(tx)).resolves.toEqual(before);
    });
  });

  it("leaves the former constraints in place when the first file fails midway, and then runs again", async () => {
    await rolledBack(async (tx) => {
      await beforeA2104(tx);
      const former = await constraints(tx);
      await tx.$executeRawUnsafe("SAVEPOINT attempt");
      await run(tx, ADD_STATEMENTS.slice(0, 2));
      await expect(tx.$executeRawUnsafe(ADD_STATEMENTS[2]!.replaceAll('"settlementId"', '"noSuchColumn"'))).rejects.toThrow(/noSuchColumn/u);
      // Prisma runs one file as one transaction: a failure undoes all of it.
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT attempt");
      await expect(constraints(tx)).resolves.toEqual(former);
      await run(tx, [...ADD_STATEMENTS, ...VALIDATE_STATEMENTS]);
      await expect(constraints(tx)).resolves.toEqual(expected(true));
    });
  });

  it("stops the validation on a cancelled item that still holds its settlement", async () => {
    await rolledBack(async (tx) => {
      await run(tx, [`ALTER TABLE "PayoutItem" DROP CONSTRAINT "${RELEASED}"`]);
      await tx.payoutItem.updateMany({ where: { payoutBatchId: batchId, settlementId }, data: { status: "cancelled" } });
      await run(tx, ADD_STATEMENTS);
      await tx.$executeRawUnsafe("SAVEPOINT validation");
      await expect(run(tx, VALIDATE_STATEMENTS)).rejects.toThrow(new RegExp(RELEASED, "u"));
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT validation");
      await tx.payoutItem.updateMany({ where: { payoutBatchId: batchId, settlementId }, data: { settlementId: null } });
      await run(tx, VALIDATE_STATEMENTS);
      await expect(constraints(tx)).resolves.toEqual(expected(true));
    });
  });
});

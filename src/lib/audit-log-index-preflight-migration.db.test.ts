import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";

/**
 * A13-03 (review MINOR-1): 20261212130100 drops the ("vendorId", "createdAt")
 * index on AuditLog. The preflight migration right before it must stop the
 * deploy unless "AuditLog_vendorId_createdAt_id_idx" exists, is valid and
 * ready, and is a plain b-tree on ("vendorId", "createdAt", id). Each failing
 * case breaks the index inside one transaction, runs the migration text as
 * written, and rolls back, so the shared test schema is never left changed.
 * Catalog flags are flipped directly (superuser, as in CI) because a real
 * INVALID index can only come from a failed build outside a transaction.
 */
const PREFLIGHT_SQL = readFileSync(
  nodePath.resolve(__dirname, "../../prisma/migrations/20261212130000_audit_log_vendor_created_at_id_idx_preflight/migration.sql"),
  "utf8",
);
const NEW_INDEX = "AuditLog_vendorId_createdAt_id_idx";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["$transaction"]>[0]>[0];

/** Runs `setup`, then the preflight, in one transaction that always rolls back. */
async function preflightAfter(setup: (tx: Tx) => Promise<unknown>) {
  return getDb().$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '5s'");
    await setup(tx);
    await tx.$executeRawUnsafe(PREFLIGHT_SQL);
    throw new Error("preflight passed");
  });
}

async function newIndexState() {
  const rows = await getDb().$queryRaw<Array<{ definition: string; valid: boolean; ready: boolean }>>`
    SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid, i.indisready AS ready
      FROM pg_index AS i
      JOIN pg_class AS c ON c.oid = i.indexrelid
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() AND c.relname = ${NEW_INDEX}`;
  return rows;
}

describe("A13-03 preflight before dropping the AuditLog (vendorId, createdAt) index (PostgreSQL)", () => {
  it("does not name a fixed schema", () => {
    expect(PREFLIGHT_SQL).not.toMatch(/\bpublic\./u);
    expect(PREFLIGHT_SQL).toContain("current_schema()");
  });

  it("passes on the migrated schema, where the drop has already run", async () => {
    await expect(getDb().$executeRawUnsafe(PREFLIGHT_SQL)).resolves.toBe(0);
    const indexes = await getDb().$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'AuditLog'`;
    expect(indexes.map((index) => index.indexname)).not.toContain("AuditLog_vendorId_createdAt_idx");
  });

  it("fails when the new index does not exist", async () => {
    await expect(preflightAfter((tx) => tx.$executeRawUnsafe(`DROP INDEX "${NEW_INDEX}"`)))
      .rejects.toThrow(/A13-03: "AuditLog_vendorId_createdAt_id_idx" does not exist/u);
  });

  it("fails when the new index is INVALID", async () => {
    await expect(preflightAfter((tx) => tx.$executeRawUnsafe(
      `UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '"${NEW_INDEX}"'::regclass`,
    ))).rejects.toThrow(/is not usable \(indisvalid=f, indisready=t\)/u);
  });

  it("fails when the new index is not ready", async () => {
    await expect(preflightAfter((tx) => tx.$executeRawUnsafe(
      `UPDATE pg_catalog.pg_index SET indisvalid = false, indisready = false WHERE indexrelid = '"${NEW_INDEX}"'::regclass`,
    ))).rejects.toThrow(/is not usable \(indisvalid=f, indisready=f\)/u);
  });

  it("fails when an index of that name has other columns or a predicate", async () => {
    await expect(preflightAfter(async (tx) => {
      await tx.$executeRawUnsafe(`DROP INDEX "${NEW_INDEX}"`);
      await tx.$executeRawUnsafe(`CREATE INDEX "${NEW_INDEX}" ON "AuditLog" ("vendorId", "createdAt")`);
    })).rejects.toThrow(/is not a plain b-tree/u);
    await expect(preflightAfter(async (tx) => {
      await tx.$executeRawUnsafe(`DROP INDEX "${NEW_INDEX}"`);
      await tx.$executeRawUnsafe(`CREATE INDEX "${NEW_INDEX}" ON "AuditLog" ("vendorId", "createdAt", "id") WHERE "vendorId" IS NOT NULL`);
    })).rejects.toThrow(/is not a plain b-tree/u);
  });

  it("leaves the real index untouched after every rolled-back case", async () => {
    const state = await newIndexState();
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ valid: true, ready: true });
    expect(state[0]!.definition).toMatch(/ USING btree \("vendorId", "createdAt", id\)$/u);
  });
});

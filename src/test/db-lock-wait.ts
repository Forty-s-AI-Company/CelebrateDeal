import type { PrismaClient } from "@prisma/client";

/**
 * Deterministic replacement for "sleep a bit so the other side is waiting"
 * in interleaving tests (A9-06, A8-09 NIT-D): polls `pg_stat_activity` until
 * another backend of the current database is blocked on a lock. It fails the
 * test if the watched operation finishes without ever waiting, because then
 * the interleaving the test claims to cover never happened.
 */
export async function waitForLockWaiter(
  db: Pick<PrismaClient, "$queryRaw">,
  watched: Promise<unknown>,
  timeoutMs = 10_000,
) {
  let settled = false;
  void watched.then(() => { settled = true; }, () => { settled = true; });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT count(*)::bigint AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'
    `;
    if (Number(rows[0]?.waiting ?? 0) > 0) return;
    if (settled) throw new Error("The operation finished without waiting for the held lock; the interleaving did not happen.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No backend started waiting for the held lock in time.");
}

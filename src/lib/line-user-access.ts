import type { Prisma } from "@prisma/client";

/**
 * Ends the account's LINE Login identities (`subjectType: "user"`) in every
 * workspace and consumes its unfinished LINE login/link states, so a state
 * started before (e.g. by whoever took over) cannot re-link afterwards
 * (`completeLineLogin` consumes only rows whose `consumedAt` is NULL).
 */
export async function revokeUserLineAccess(tx: Pick<Prisma.TransactionClient, "lineUserIdentity" | "lineLoginState">, userId: string, now: Date) {
  // States first: a link callback that already claimed its state holds that
  // row's lock until it commits, so this statement waits for it, and the
  // identity update below (a new statement, so a new snapshot under READ
  // COMMITTED) then sees and revokes the identity that callback created.
  // In the other order the identity update could run before the callback
  // commits and miss it (A9-02 review recheck NIT-1).
  const states = await tx.lineLoginState.updateMany({
    where: { subjectType: "user", subjectId: userId, consumedAt: null },
    data: { consumedAt: now },
  });
  const identities = await tx.lineUserIdentity.updateMany({
    where: { subjectType: "user", subjectId: userId, revokedAt: null },
    data: { revokedAt: now },
  });
  return { identities: identities.count, states: states.count };
}

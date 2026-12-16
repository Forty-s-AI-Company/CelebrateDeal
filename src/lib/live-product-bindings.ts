import { Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";
import { liveProductPushUnavailableReason } from "@/lib/live-product-push";

type BindingsTx = Pick<Prisma.TransactionClient, "liveProduct" | "live" | "auditLog" | "$queryRaw">;
export type LiveProductBindingAuditActor = { actorId: string; actorLabel: string };
type PushScope = { status: string; isEvergreen: boolean; sessionMode: string };

/** Replace bindings inside the caller's already-authorized lifecycle transaction.
 * Sequential writes preserve submitted order and the original first-item pin.
 *
 * Every save recreates the LiveProduct rows (new ids), so a host push
 * (`Live.pushedLiveProductId`, src/lib/live-product-push.ts) is carried over
 * in the same transaction: it is re-pointed to the new row of the same product,
 * or cleared and audited as a retract when that product is no longer bound to
 * this Live, or when the push no longer belongs to the room's current session:
 * the Live cannot push after the save (ended, evergreen, fixed sessions), the
 * save starts a new session (`startsNewSession`), or the Live could not push
 * before it (`previousLive`). Otherwise last session's card would come back
 * when an ended Live is rescheduled.
 *
 * Must run after the Live row itself is written in the same transaction, so the
 * locked read below sees the saved state. `auditActor` is a value the caller
 * resolved before the transaction: no auth query runs while the Live is locked. */
export async function replaceLiveProductBindings(
  tx: BindingsTx,
  input: { vendorId: string; liveId: string; productIds: readonly string[] },
  options: { auditActor?: LiveProductBindingAuditActor | null; previousLive?: PushScope; startsNewSession?: boolean } = {},
) {
  // Lock the Live row first so a concurrent host push (which takes the same
  // lock) either finishes before this read or waits for the new bindings.
  // FOR NO KEY UPDATE, not FOR UPDATE: FOR UPDATE also blocks the KEY SHARE
  // lock that every foreign-key insert referencing this Live takes (viewer
  // seats, chat, analytics, registrations) until the whole save commits.
  const [locked] = await tx.$queryRaw<Array<PushScope & { pushedLiveProductId: string | null }>>(
    Prisma.sql`SELECT "pushedLiveProductId", "status", "isEvergreen", "sessionMode" FROM "Live" WHERE "id" = ${input.liveId} AND "vendorId" = ${input.vendorId} FOR NO KEY UPDATE`,
  );
  const previousPushId = locked?.pushedLiveProductId ?? null;
  const previousPush = previousPushId
    ? await tx.liveProduct.findFirst({
      where: { id: previousPushId, vendorId: input.vendorId, liveId: input.liveId },
      select: { productId: true },
    })
    : null;

  await tx.liveProduct.deleteMany({
    where: { vendorId: input.vendorId, liveId: input.liveId },
  });
  for (const [index, productId] of input.productIds.entries()) {
    await tx.liveProduct.create({
      data: {
        vendorId: input.vendorId,
        liveId: input.liveId,
        productId,
        sortOrder: index + 1,
        isPinned: index === 0,
      },
    });
  }

  if (!previousPushId || !locked) return;
  const unavailableAfterSave = liveProductPushUnavailableReason(locked);
  const sessionRestarted = Boolean(options.startsNewSession)
    || (options.previousLive !== undefined && liveProductPushUnavailableReason(options.previousLive) !== null);
  const replacement = previousPush && !unavailableAfterSave && !sessionRestarted
    ? await tx.liveProduct.findFirst({
      where: { vendorId: input.vendorId, liveId: input.liveId, productId: previousPush.productId },
      select: { id: true },
    })
    : null;
  const replacementId = replacement?.id;
  if (replacementId) {
    // Same product, new row: viewers keep the same card and pushedAt.
    await tx.live.updateMany({
      where: { id: input.liveId, vendorId: input.vendorId, pushedLiveProductId: previousPushId },
      data: { pushedLiveProductId: replacementId },
    });
    return;
  }
  const cleared = await tx.live.updateMany({
    where: { id: input.liveId, vendorId: input.vendorId, pushedLiveProductId: previousPushId },
    data: { pushedLiveProductId: null, productPushedAt: null },
  });
  if (cleared.count !== 1) return;
  const reason = unavailableAfterSave
    ? `live_push_unavailable_${unavailableAfterSave}`
    : sessionRestarted
      ? "live_session_restarted"
      : "product_removed_from_live";
  await writeAuditLogInTransaction(tx, {
    vendorId: input.vendorId,
    actorId: options.auditActor?.actorId ?? null,
    actorLabel: options.auditActor?.actorLabel ?? null,
    action: "live_product_push_retracted",
    targetType: "Live",
    targetId: input.liveId,
    before: auditSnapshot({ pushedLiveProductId: previousPushId, productId: previousPush?.productId ?? null }),
    after: auditSnapshot({ pushedLiveProductId: null, reason }),
  });
}

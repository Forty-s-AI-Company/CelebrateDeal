import { Prisma } from "@prisma/client";
import { auditSnapshot, writeAuditLogInTransaction } from "@/lib/audit";

type BindingsTx = Pick<Prisma.TransactionClient, "liveProduct" | "live" | "auditLog" | "$queryRaw">;
export type LiveProductBindingAuditActor = { actorId: string; actorLabel: string };

/** Replace bindings inside the caller's already-authorized lifecycle transaction.
 * Sequential writes preserve submitted order and the original first-item pin.
 *
 * Every save recreates the LiveProduct rows (new ids), so a host push
 * (`Live.pushedLiveProductId`, src/lib/live-product-push.ts) is carried over
 * in the same transaction: it is re-pointed to the new row of the same product,
 * or, when that product is no longer bound to this Live, cleared and audited
 * as a retract. `auditActor` is only resolved when a push is cleared. */
export async function replaceLiveProductBindings(
  tx: BindingsTx,
  input: { vendorId: string; liveId: string; productIds: readonly string[] },
  options: { auditActor?: () => Promise<LiveProductBindingAuditActor | null> } = {},
) {
  // Lock the Live row first so a concurrent host push (which locks the same
  // row) either finishes before this read or waits for the new bindings.
  const [locked] = await tx.$queryRaw<Array<{ pushedLiveProductId?: string | null }>>(
    Prisma.sql`SELECT "pushedLiveProductId" FROM "Live" WHERE "id" = ${input.liveId} AND "vendorId" = ${input.vendorId} FOR UPDATE`,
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

  if (!previousPushId) return;
  const replacement = previousPush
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
  const actor = options.auditActor ? await options.auditActor() : null;
  await writeAuditLogInTransaction(tx, {
    vendorId: input.vendorId,
    actorId: actor?.actorId ?? null,
    actorLabel: actor?.actorLabel ?? null,
    action: "live_product_push_retracted",
    targetType: "Live",
    targetId: input.liveId,
    before: auditSnapshot({ pushedLiveProductId: previousPushId, productId: previousPush?.productId ?? null }),
    after: auditSnapshot({ pushedLiveProductId: null, reason: "product_removed_from_live" }),
  });
}

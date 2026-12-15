import { notFound } from "next/navigation";
import { LiveInstructorPrivateChat } from "@/components/live-instructor-private-chat";
import { LiveProductPushPanel } from "@/components/live-product-push-panel";
import { PageHeader } from "@/components/ui";
import { requireVendorManagerContext } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { LiveChatError } from "@/lib/live-chat";
import { listPrivateInstructorConversations } from "@/lib/live-private-chat";

/**
 * Host console (直播控制台): push a product card to viewers, then answer
 * private messages. No module gate: both are plain Live controls for the
 * vendor's active owner/admin (the presenter layout needs `browser_live`).
 */
export default async function LiveHostConsolePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { auth, vendor } = await requireVendorManagerContext(`/lives/${id}/chat`);
  if (!auth.member) notFound();
  const db = getDb();
  let initialPage;
  try {
    initialPage = await listPrivateInstructorConversations(db, {
      vendorId: vendor.id, liveId: id, userId: auth.user.id, memberId: auth.member.id, sessionId: auth.session.id,
    });
  } catch (error) { if (error instanceof LiveChatError) notFound(); throw error; }
  const live = await db.live.findFirst({ where: { id, vendorId: vendor.id }, select: { id: true, title: true } });
  if (!live) notFound();
  return <>
    <PageHeader title="直播控制台" description={`${live.title}・推送商品卡與講師私訊`} />
    <LiveProductPushPanel key={`push:${live.id}`} liveId={live.id} />
    <div className="mt-6">
      <LiveInstructorPrivateChat vendorId={vendor.id} liveId={live.id} initialPage={initialPage} />
    </div>
  </>;
}

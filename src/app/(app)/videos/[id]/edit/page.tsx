import { notFound } from "next/navigation";
import { VideoForm } from "@/components/video-form";
import { PageHeader } from "@/components/ui";
import { requireVendorManager } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { isVideoInDeletion } from "@/lib/video-deletion-status";
import { signedVideoUrlOrNull } from "@/lib/cloudflare-stream-signing";

export default async function EditVideoPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }> }) {
  const vendor = await requireVendorManager();
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const video = await getDb().video.findFirst({ where: { id, vendorId: vendor.id } });
  if (!video || isVideoInDeletion(video.status)) notFound();

  return (
    <>
      <PageHeader title="編輯影片" description="更新影片資訊、直接替換 影片檔案或上傳縮圖；影片服務的對應設定仍由伺服器管理。" />
      <VideoForm
        video={video}
        error={query.error}
        thumbnailPreviewUrl={signedVideoUrlOrNull(video, { vendorId: vendor.id, kind: "thumbnail" })}
      />
    </>
  );
}

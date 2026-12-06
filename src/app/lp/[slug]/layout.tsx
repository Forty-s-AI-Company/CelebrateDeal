import type { ReactNode } from "react";
import { RegistrationUtmCapture } from "@/components/registration-utm-fields";
import { FunnelCustomCodeRuntime } from "@/components/landing-pages/funnel-custom-code-runtime";
import { PublicTrackingTagScripts } from "@/components/landing-pages/public-tracking-tags";
import { requestCspNonce } from "@/lib/csp-nonce-server";
import { loadPublicFunnelTrackingTags } from "@/lib/public-funnel-tracking";

/**
 * 公開一頁式網站（`/lp/*`）。這些回應帶 `Cross-Origin-Opener-Policy: same-origin`
 * （見 next.config.ts），所以只有這裡允許自訂程式碼開新分頁。
 */
export default async function PublicFunnelLayout({ children, params }: { children: ReactNode; params: Promise<{ slug: string }> }) {
  const tags = await loadPublicFunnelTrackingTags((await params).slug);
  const nonce = await requestCspNonce();
  return <FunnelCustomCodeRuntime allowPopups>
    <RegistrationUtmCapture />
    {children}
    <PublicTrackingTagScripts tags={tags} nonce={nonce} />
  </FunnelCustomCodeRuntime>;
}

import { AnnouncementCenter } from "@/components/announcement-center";
import { ANNOUNCEMENT_FEED } from "@/lib/announcement-feed";
import { showsInternalAnnouncements } from "@/lib/internal-announcement-environment";

/**
 * Server component: the only way the 最新消息 dialog and its text reach a
 * browser. Mount it only on merchant back office and sign-in surfaces
 * (AppShell and /login); pages a buyer can open must never render it.
 */
export function AnnouncementGate() {
  return showsInternalAnnouncements() ? <AnnouncementCenter feed={ANNOUNCEMENT_FEED} /> : null;
}

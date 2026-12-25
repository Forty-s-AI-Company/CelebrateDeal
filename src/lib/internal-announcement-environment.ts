import { isExplicitLocalE2eRuntime } from "@/lib/app-url";
import { WP4_STAGING_BINDING } from "@/lib/database-identity";

/**
 * The 最新消息 notes are internal progress reports. Only the fixed staging
 * Preview and a developer's own machine may show them; Production and any
 * environment we cannot positively identify count as Production.
 */
export function showsInternalAnnouncements(env: NodeJS.ProcessEnv = process.env) {
  if (env.VERCEL_ENV === "preview") return env.VERCEL_PROJECT_ID === WP4_STAGING_BINDING.projectId;
  if (env.VERCEL_ENV || env.VERCEL) return env.VERCEL_ENV === "development";
  return env.NODE_ENV === "development" || isExplicitLocalE2eRuntime(env);
}

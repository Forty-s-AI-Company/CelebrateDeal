import Link from "next/link";

import { isFeatureEnabled } from "@/lib/feature-gates";
import type { FeatureGateVendor } from "@/lib/vendor-feature-toggles";

/**
 * A23 review NIT-3: course payouts and settlements are separate modules
 * (`tax_remuneration` and `billing`). With `billing` off the settlements page is
 * a 404, so the name stays as plain text instead of a link.
 */
export function SettlementsLink({ vendor, href = "/billing/settlements", children }: { vendor: FeatureGateVendor; href?: string; children: string }) {
  if (!isFeatureEnabled(vendor, "billing")) return <span className="mx-1 font-semibold text-slate-700">{children}</span>;
  return <Link href={href} className="mx-1 font-semibold text-primary hover:underline">{children}</Link>;
}

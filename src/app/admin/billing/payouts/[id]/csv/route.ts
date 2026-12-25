import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { getDb } from "@/lib/db";
import { claimPayoutTransferFile } from "@/lib/payout-transfer-file";
import { CSV_UTF8_BOM, csvAttachmentFilename, csvDownloadHeaders } from "@/lib/csv-export";

/**
 * The bank transfer file of one batch. The page's default link sends `seen`
 * (the version of the list it shows) and gets only the items that still need a
 * transfer; the confirmation form sends `scope=all&confirm=<version>` for the
 * whole list. Anything else gives no file: back to the page, which shows the
 * current state (A21-04).
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // Bank account numbers: export only after a fresh step-up (A9-a).
  const { member } = await requireFinanceAdminStepUp("/admin/billing/payouts");
  const { id } = await params;
  const query = new URL(request.url).searchParams;
  const all = query.get("scope") === "all";

  const file = await claimPayoutTransferFile(getDb(), {
    batchId: id,
    scope: all ? "all" : "needed",
    version: query.get(all ? "confirm" : "seen"),
    actor: member,
  });
  if (file.status === "missing") return NextResponse.json({ error: "Not found" }, { status: 404 });
  // No #fragment: the explanation is at the top of the page and links to the batch.
  if (file.status !== "ready") redirect(`/admin/billing/payouts?error=${file.status}&batch=${encodeURIComponent(id)}`);

  return new NextResponse(`${CSV_UTF8_BOM}${file.csv}`, {
    headers: csvDownloadHeaders(csvAttachmentFilename(file.batchNumber, "payout")),
  });
}

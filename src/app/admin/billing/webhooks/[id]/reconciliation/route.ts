import { NextResponse } from "next/server";
import { requireFinanceAdminStepUp } from "@/lib/finance-step-up";
import { getDb } from "@/lib/db";
import { RECONCILIATION_EVENT_SELECT, reconcileWebhookEvent } from "@/lib/reconciliation";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  // Return to the event detail page once the operator has re-verified (A9-a).
  await requireFinanceAdminStepUp(`/admin/billing/webhooks/${encodeURIComponent(id)}`);
  if (!id || id.length > 64) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const event = await getDb().webhookEvent.findUnique({
    where: { id },
    select: { ...RECONCILIATION_EVENT_SELECT, id: true, provider: true, eventId: true, status: true },
  });
  if (!event) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // Export only normalized reconciliation checks. Raw/normalized provider
  // payloads stay inside the redacted admin detail page and are never copied
  // into this downloadable artifact.
  const checks = await reconcileWebhookEvent(event);
  const summary = {
    pass: checks.filter((check) => check.status === "pass").length,
    warning: checks.filter((check) => check.status === "warning").length,
    fail: checks.filter((check) => check.status === "fail").length,
  };

  return NextResponse.json(
    {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      event: {
        id: event.id,
        provider: event.provider,
        eventId: event.eventId,
        status: event.status,
      },
      summary,
      checks,
    },
    {
      headers: {
        "cache-control": "no-store",
        "content-disposition": "attachment; filename=webhook-reconciliation.json",
      },
    },
  );
}

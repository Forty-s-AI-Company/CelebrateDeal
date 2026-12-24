import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/team-funnel-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/team-funnel-access")>()),
  requireTeamFunnelActor: vi.fn(),
}));

import { getDb } from "@/lib/db";
import { PaymentWebhookPayload } from "@/lib/payment-webhooks";
import { reconcileWebhookEvent } from "@/lib/reconciliation";
import { requireTeamFunnelActor } from "@/lib/team-funnel-access";
import { getTeamFunnelPerformanceReport } from "@/lib/team-funnel-performance";

// A21-03 (F3-4): a refund reservation (`pending`) and a refused refund
// (`failed`) also have a processedAt and an amount, but gave nothing back.

const db = getDb();
const day = new Date().toISOString().slice(0, 10);

afterAll(async () => { await db.$disconnect(); });

async function teamPayment() {
  const key = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Synthetic totals", slug: `totals-${key}`, email: `totals-${key}@example.test` } });
  const team = await db.salesTeam.create({ data: { vendorId: vendor.id, name: "Team", slug: `team-${key}` } });
  const user = await db.user.create({ data: { name: "Leader", email: `leader-${key}@example.test`, passwordHash: "synthetic-only" } });
  const vendorMember = await db.vendorMember.create({ data: { vendorId: vendor.id, userId: user.id } });
  const membership = await db.teamMembership.create({ data: { vendorId: vendor.id, teamId: team.id, vendorMemberId: vendorMember.id } });
  const template = await db.teamFunnelTemplate.create({ data: { vendorId: vendor.id, teamId: team.id, name: "Template" } });
  const version = await db.teamFunnelTemplateVersion.create({
    data: { vendorId: vendor.id, teamId: team.id, templateId: template.id, contentOwnerMembershipId: membership.id, createdByMemberId: vendorMember.id, version: 1, headline: "H", ctaLabel: "C" },
  });
  const page = await db.partnerFunnelPage.create({
    data: { vendorId: vendor.id, teamId: team.id, templateVersionId: version.id, promoterMembershipId: membership.id, contentOwnerMembershipId: membership.id, slug: `page-${key}`, headline: "H", ctaLabel: "C" },
  });
  const payment = await db.paymentTransaction.create({
    data: { vendorId: vendor.id, purpose: "buyer_order", providerName: "payuni", orderNumber: `TOTALS-${key}`, currency: "TWD", status: "partially_refunded", grossAmountCents: 100_000, netAmountCents: 100_000, refundedAmountCents: 20_000 },
  });
  await db.teamConversionAttribution.create({
    data: { vendorId: vendor.id, teamId: team.id, paymentTransactionId: payment.id, pageId: page.id, leaderMembershipId: membership.id, promoterMembershipId: membership.id, contentOwnerMembershipId: membership.id, source: "DIRECT" },
  });
  for (const [status, refundAmountCents] of [["processed", 20_000], ["pending", 50_000], ["failed", 30_000]] as const) {
    await db.refundRecord.create({ data: { vendorId: vendor.id, paymentTransactionId: payment.id, monthKey: day.slice(0, 7), refundAmountCents, status, providerEventId: `${status}-${key}` } });
  }
  return { vendor, team, membership, vendorMember, user, page, payment };
}

describe("refund totals count processed refunds only (F3-4)", () => {
  it("in the team funnel performance report", async () => {
    const t = await teamPayment();
    vi.mocked(requireTeamFunnelActor).mockResolvedValue({
      id: t.membership.id, vendorId: t.vendor.id, teamId: t.team.id, vendorMemberId: t.vendorMember.id, userId: t.user.id,
      status: "ACTIVE", leftAt: null, vendorMemberStatus: "active", vendorMemberDeactivatedAt: null,
    });
    const report = await getTeamFunnelPerformanceReport({ teamId: t.team.id, timezone: "UTC", startDate: day, endDate: day });
    expect(report.rows).toMatchObject([{ pageId: t.page.id, refundCount: 1, refundAmountCents: 20_000, netConversionAmountCents: 80_000 }]);
  });

  it("in the webhook reconciliation check", async () => {
    const { vendor, payment } = await teamPayment();
    const normalized = PaymentWebhookPayload.parse({ provider: "payuni", eventId: `totals-${randomUUID()}`, eventType: "paid", vendorId: vendor.id, orderNumber: payment.orderNumber, grossAmountCents: 100_000, currency: "TWD" });
    const event = await db.webhookEvent.create({
      data: { vendorId: vendor.id, provider: "payuni", eventId: normalized.eventId, eventType: "paid", status: "processed", processedAt: new Date(), payload: JSON.parse(JSON.stringify({ normalized })) },
    });
    expect((await reconcileWebhookEvent(event)).find((check) => check.key === "refund_total")).toMatchObject({ status: "pass", expected: "20000", actual: "20000" });
  });
});

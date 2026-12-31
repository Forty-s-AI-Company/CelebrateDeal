import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileTeamConversionAttribution } from "@/lib/payment-webhooks";

const db = {
  teamLeadAttribution: { findFirst: vi.fn() },
  teamClickAttribution: { findFirst: vi.fn() },
  teamConversionAttribution: { findUnique: vi.fn(), create: vi.fn() },
  teamMembership: { findFirst: vi.fn() },
  courseCommissionAllocation: { findFirst: vi.fn() },
};

const snapshot = {
  id: "source-1",
  teamId: "team-1",
  pageId: "page-b",
  leaderMembershipId: "member-a",
  promoterMembershipId: "member-b",
  contentOwnerMembershipId: "member-a",
  seminarOwnerMembershipId: "member-a",
  source: "EXISTING_OWNER" as const,
  referralCode: null,
};

function reconcile(overrides: Partial<Parameters<typeof reconcileTeamConversionAttribution>[1]> = {}) {
  return reconcileTeamConversionAttribution(
    db as unknown as Parameters<typeof reconcileTeamConversionAttribution>[0],
    {
      vendorId: "vendor-1",
      paymentTransactionId: "payment-1",
      formSubmissionId: null,
      affiliateClickId: null,
      ...overrides,
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  db.teamLeadAttribution.findFirst.mockResolvedValue(null);
  db.teamClickAttribution.findFirst.mockResolvedValue(null);
  db.teamConversionAttribution.findUnique.mockResolvedValue(null);
  db.teamConversionAttribution.create.mockImplementation(async ({ data }) => ({ id: "conversion-1", ...data }));
  db.teamMembership.findFirst.mockResolvedValue({ id: "member-b" });
  db.courseCommissionAllocation.findFirst.mockResolvedValue(null);
});

describe("reconcileTeamConversionAttribution", () => {
  it("creates a conversion from a server-owned team click when no lead exists", async () => {
    db.teamClickAttribution.findFirst.mockResolvedValue(snapshot);

    await reconcile({ affiliateClickId: "click-1" });

    expect(db.teamClickAttribution.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", affiliateClickId: "click-1" },
      select: expect.objectContaining({ promoterMembershipId: true, pageId: true }),
    });
    expect(db.teamConversionAttribution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        vendorId: "vendor-1",
        paymentTransactionId: "payment-1",
        leadAttributionId: null,
        pageId: "page-b",
        leaderMembershipId: "member-a",
        promoterMembershipId: "member-b",
      }),
    });
  });

  it("prefers a verified lead snapshot when lead and click identities are both present", async () => {
    db.teamLeadAttribution.findFirst.mockResolvedValue({ ...snapshot, id: "lead-1", referralCode: "B-CODE" });

    await reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1" });

    expect(db.teamLeadAttribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", formSubmissionId: "submission-1" },
    }));
    expect(db.teamClickAttribution.findFirst).not.toHaveBeenCalled();
    expect(db.teamConversionAttribution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ leadAttributionId: "lead-1", referralCode: "B-CODE" }),
    });
  });

  it("is idempotent for the same immutable snapshot and rejects an identity conflict", async () => {
    db.teamClickAttribution.findFirst.mockResolvedValue(snapshot);
    const existing = {
      id: "conversion-1",
      vendorId: "vendor-1",
      paymentTransactionId: "payment-1",
      teamId: "team-1",
      leadAttributionId: null,
      pageId: "page-b",
      leaderMembershipId: "member-a",
      promoterMembershipId: "member-b",
      contentOwnerMembershipId: "member-a",
      seminarOwnerMembershipId: "member-a",
      source: "EXISTING_OWNER",
      referralCode: null,
    };
    db.teamConversionAttribution.findUnique.mockResolvedValue(existing);

    await expect(reconcile({ affiliateClickId: "click-1" })).resolves.toMatchObject({ id: "conversion-1" });
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();

    db.teamConversionAttribution.findUnique.mockResolvedValueOnce({ ...existing, promoterMembershipId: "member-c" });
    await expect(reconcile({ affiliateClickId: "click-1" })).rejects.toThrow("不可變身分不一致");
  });

  it("never gates a non-course conversion on the promoter's membership", async () => {
    db.teamLeadAttribution.findFirst.mockResolvedValue({ ...snapshot, id: "lead-1" });
    db.teamMembership.findFirst.mockResolvedValue(null);

    await reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: null });

    expect(db.teamClickAttribution.findFirst).not.toHaveBeenCalled();
    expect(db.teamMembership.findFirst).not.toHaveBeenCalled();
    expect(db.teamConversionAttribution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ leadAttributionId: "lead-1", promoterMembershipId: "member-b" }),
    });
  });

  it("does not create a conversion without a same-vendor server attribution snapshot", async () => {
    await expect(reconcile({ affiliateClickId: "unknown-click" })).resolves.toBeNull();
    expect(db.teamConversionAttribution.findUnique).not.toHaveBeenCalled();
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();
  });
});

describe("reconcileTeamConversionAttribution for a course payment (owner rule 2026-12-19)", () => {
  const instructorB = "member-f";
  const lead = { ...snapshot, id: "lead-1", contentOwnerMembershipId: "member-a", referralCode: "LEAD" };
  const click = { ...snapshot, id: "click-attribution-1", contentOwnerMembershipId: instructorB, promoterMembershipId: "member-g" };

  it("falls back from a lead for another instructor to a matching click", async () => {
    db.teamLeadAttribution.findFirst.mockResolvedValue(lead);
    db.teamClickAttribution.findFirst.mockResolvedValue(click);

    await expect(reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .resolves.toMatchObject({ leadAttributionId: null, contentOwnerMembershipId: instructorB, promoterMembershipId: "member-g" });
    expect(db.teamClickAttribution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", affiliateClickId: "click-1" },
    }));
    expect(db.teamMembership.findFirst).toHaveBeenCalledTimes(1);
    expect(db.teamMembership.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", id: "member-g", teamId: "team-1", status: "ACTIVE", leftAt: null,
        // A22-04: a bound promoter account that is switched off ends the share too.
        OR: [{ affiliateId: null }, { affiliate: { is: { isActive: true } } }] },
      select: { id: true },
    });
  });

  it("creates no conversion when no candidate teaches this course", async () => {
    db.teamLeadAttribution.findFirst.mockResolvedValue(lead);
    db.teamClickAttribution.findFirst.mockResolvedValue({ ...click, contentOwnerMembershipId: "member-a" });

    await expect(reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .resolves.toBeNull();
    expect(db.teamMembership.findFirst).not.toHaveBeenCalled();
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();
  });

  it("skips a candidate whose promoter left the team or was deactivated", async () => {
    db.teamClickAttribution.findFirst.mockResolvedValue(click);
    db.teamMembership.findFirst.mockResolvedValue(null);

    await expect(reconcile({ affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB })).resolves.toBeNull();
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();
  });

  it("prefers an eligible lead over an eligible click", async () => {
    db.teamLeadAttribution.findFirst.mockResolvedValue({ ...lead, contentOwnerMembershipId: instructorB });
    db.teamClickAttribution.findFirst.mockResolvedValue(click);

    await expect(reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .resolves.toMatchObject({ leadAttributionId: "lead-1", referralCode: "LEAD" });
  });

  it("accepts the instructor as their own promoter without a membership check", async () => {
    db.teamClickAttribution.findFirst.mockResolvedValue({ ...click, promoterMembershipId: instructorB });
    db.teamMembership.findFirst.mockResolvedValue(null);

    await expect(reconcile({ affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .resolves.toMatchObject({ promoterMembershipId: instructorB, contentOwnerMembershipId: instructorB });
    expect(db.teamMembership.findFirst).not.toHaveBeenCalled();
  });

  it("returns a committed conversion on replay even when its promoter has since left", async () => {
    const committedLead = { ...lead, contentOwnerMembershipId: instructorB };
    db.teamLeadAttribution.findFirst.mockResolvedValue(committedLead);
    db.teamClickAttribution.findFirst.mockResolvedValue(click);
    db.teamMembership.findFirst.mockResolvedValue(null);
    const existing = {
      id: "conversion-1",
      vendorId: "vendor-1",
      paymentTransactionId: "payment-1",
      teamId: committedLead.teamId,
      leadAttributionId: committedLead.id,
      pageId: committedLead.pageId,
      leaderMembershipId: committedLead.leaderMembershipId,
      promoterMembershipId: committedLead.promoterMembershipId,
      contentOwnerMembershipId: committedLead.contentOwnerMembershipId,
      seminarOwnerMembershipId: committedLead.seminarOwnerMembershipId,
      source: committedLead.source,
      referralCode: committedLead.referralCode,
    };
    db.teamConversionAttribution.findUnique.mockResolvedValue(existing);

    await expect(reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .resolves.toBe(existing);
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();

    db.teamConversionAttribution.findUnique.mockResolvedValue({ ...existing, leadAttributionId: null, teamId: "team-other" });
    await expect(reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .rejects.toThrow("不可變身分不一致（與所有候選都不符）：lead=teamId、click=teamId");
  });

  it("accepts a committed conversion that matches the click behind a lead", async () => {
    // The lead failed the course rule at payment time, so the click was
    // committed. A replay still sees the lead first and must not reject.
    db.teamLeadAttribution.findFirst.mockResolvedValue({ ...lead, contentOwnerMembershipId: instructorB, promoterMembershipId: "member-b" });
    db.teamClickAttribution.findFirst.mockResolvedValue(click);
    const existing = {
      id: "conversion-1",
      vendorId: "vendor-1",
      paymentTransactionId: "payment-1",
      teamId: click.teamId,
      leadAttributionId: null,
      pageId: click.pageId,
      leaderMembershipId: click.leaderMembershipId,
      promoterMembershipId: click.promoterMembershipId,
      contentOwnerMembershipId: click.contentOwnerMembershipId,
      seminarOwnerMembershipId: click.seminarOwnerMembershipId,
      source: click.source,
      referralCode: click.referralCode,
    };
    db.teamConversionAttribution.findUnique.mockResolvedValue(existing);

    await expect(reconcile({ formSubmissionId: "submission-1", affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB }))
      .resolves.toBe(existing);
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();
  });

  it("adds no conversion once the course split was committed without one", async () => {
    db.teamClickAttribution.findFirst.mockResolvedValue(click);
    db.courseCommissionAllocation.findFirst.mockResolvedValue({ id: "allocation-1" });

    await expect(reconcile({ affiliateClickId: "click-1", courseContentOwnerMembershipId: instructorB })).resolves.toBeNull();
    expect(db.courseCommissionAllocation.findFirst).toHaveBeenCalledWith({
      where: { vendorId: "vendor-1", paymentTransactionId: "payment-1" },
      select: { id: true },
    });
    expect(db.teamMembership.findFirst).not.toHaveBeenCalled();
    expect(db.teamConversionAttribution.create).not.toHaveBeenCalled();
  });
});

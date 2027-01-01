import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = {
  affiliate: { findFirst: vi.fn() },
  affiliateClick: { findFirst: vi.fn() },
  partnerFunnelPage: { findFirst: vi.fn() },
  live: { findFirst: vi.fn() },
  teamMembership: { findMany: vi.fn() },
  teamMembershipRelationship: { findMany: vi.fn() },
  teamClickAttribution: { upsert: vi.fn() },
  teamLeadAttribution: { upsert: vi.fn() },
};

vi.mock("@/lib/db", () => ({ getDb: () => db }));

import {
  ATTRIBUTION_TTL_SECONDS,
  attributionCookieFromRequest,
  encodeAttributionCookie,
  encodeRegistrationEntryCookie,
  liveShareCodeFromRequest,
  registrationEntryFromRequest,
  resolveReferral,
  resolveTeamFunnelAttribution,
  sourcePageSlugFromRequest,
} from "@/lib/team-funnel-attribution";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CSRF_SECRET", "team-funnel-attribution-test-secret-over-32-bytes");
  db.affiliate.findFirst.mockResolvedValue({ id: "affiliate-b" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("team funnel attribution", () => {
  it("uses a query referral before a valid older cookie", async () => {
    const referral = await resolveReferral({
      vendorId: "vendor-1",
      queryCode: "new-code",
      legacyCode: "legacy-code",
      cookie: { clickId: "click-old", visitorId: "visitor-old", issuedAt: Date.now() },
    });

    expect(referral).toMatchObject({ code: "NEW-CODE", source: "query" });
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
  });

  it("does not revive a cookie when the explicit query code is unknown", async () => {
    db.affiliate.findFirst.mockResolvedValue(null);
    const referral = await resolveReferral({
      vendorId: "vendor-1",
      queryCode: "unknown",
      cookie: { clickId: "click-old", visitorId: "visitor-old", issuedAt: Date.now() },
    });

    expect(referral).toBeNull();
    expect(db.affiliateClick.findFirst).not.toHaveBeenCalled();
  });

  it("only accepts a non-expired cookie that matches a server click and visitor", async () => {
    const now = new Date("2026-07-17T00:00:00Z");
    db.affiliateClick.findFirst.mockResolvedValue({ referralCode: "B-CODE", affiliateId: "affiliate-b" });
    const referral = await resolveReferral({
      vendorId: "vendor-1",
      cookie: { clickId: "click-1", visitorId: "visitor-1", issuedAt: now.getTime() },
      now,
    });

    expect(referral).toEqual({
      code: "B-CODE",
      affiliateId: "affiliate-b",
      visitorId: "visitor-1",
      clickId: "click-1",
      source: "cookie",
    });
    expect(db.affiliateClick.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "click-1", visitorId: "visitor-1" }),
    }));

    const expired = new Request("https://app.example.test/form", {
      headers: { cookie: `celebratedeal_attribution=${encodeAttributionCookie({ clickId: "old", visitorId: "visitor-12345678901234567890", issuedAt: now.getTime() - (ATTRIBUTION_TTL_SECONDS + 1) * 1000 })}` },
    });
    expect(attributionCookieFromRequest(expired, now.getTime())).toBeNull();
  });

  it("tolerates 60 seconds of issuer clock skew without extending the 30-day TTL", () => {
    const now = Date.parse("2026-07-17T00:00:00Z");
    const visitorId = "visitor-12345678901234567890";
    const read = (issuedAt: number, at = now) => attributionCookieFromRequest(new Request("https://app.example.test/checkout", {
      headers: { cookie: `celebratedeal_attribution=${encodeAttributionCookie({ clickId: "click-1", visitorId, issuedAt })}` },
    }), at);

    // The click endpoint's clock ran ahead of the checkout instance: still attributed.
    expect(read(now + 1_000)).toEqual({ clickId: "click-1", visitorId, issuedAt: now + 1_000 });
    expect(read(now + 2_000)).not.toBeNull();
    expect(read(now + 60_000)).not.toBeNull();
    // Beyond the bound it is not a skew and stays refused.
    expect(read(now + 60_001)).toBeNull();
    expect(read(now + 61_000)).toBeNull();

    // Expiry is measured from the signed issuedAt exactly as before.
    expect(read(now - ATTRIBUTION_TTL_SECONDS * 1000)).not.toBeNull();
    expect(read(now - ATTRIBUTION_TTL_SECONDS * 1000 - 1)).toBeNull();
    const skewed = now + 60_000;
    expect(read(skewed, skewed + ATTRIBUTION_TTL_SECONDS * 1000)).not.toBeNull();
    expect(read(skewed, skewed + ATTRIBUTION_TTL_SECONDS * 1000 + 1)).toBeNull();

    // A forged future issuedAt cannot be produced without the key.
    const genuine = encodeAttributionCookie({ clickId: "click-1", visitorId, issuedAt: now });
    const [version, , signature] = genuine.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ clickId: "click-1", visitorId, issuedAt: now + 30_000 })).toString("base64url");
    expect(attributionCookieFromRequest(new Request("https://app.example.test/checkout", {
      headers: { cookie: `celebratedeal_attribution=${version}.${forgedPayload}.${signature}` },
    }), now)).toBeNull();
  });

  it("never takes an attribution cookie for a registration entry, or the other way round (A22-04)", () => {
    const now = Date.now();
    const value = { clickId: "click-1", visitorId: "visitor-12345678901234567890", issuedAt: now };
    const request = (cookie: string) => new Request("https://app.example.test/checkout", { headers: { cookie } });
    const [attribution, entry] = [encodeAttributionCookie(value), encodeRegistrationEntryCookie(value)];
    expect(registrationEntryFromRequest(request(`celebratedeal_registration_entry=${entry}`), now)).toEqual(value);
    expect(attributionCookieFromRequest(request(`celebratedeal_attribution=${attribution}`), now)).toEqual(value);
    // Under the other name.
    expect(registrationEntryFromRequest(request(`celebratedeal_registration_entry=${attribution}`), now)).toBeNull();
    expect(attributionCookieFromRequest(request(`celebratedeal_attribution=${entry}`), now)).toBeNull();
    // Only the version prefix changed: the signature covers it.
    expect(registrationEntryFromRequest(request(`celebratedeal_registration_entry=${attribution.replace(/^ta1\./u, "tr1.")}`), now)).toBeNull();
    expect(attributionCookieFromRequest(request(`celebratedeal_attribution=${entry.replace(/^tr1\./u, "ta1.")}`), now)).toBeNull();
  });

  it("attributes B's promotion to B while retaining A's content and webinar ownership", async () => {
    db.partnerFunnelPage.findFirst.mockResolvedValue({
      id: "page-b", teamId: "team-1", templateVersionId: "version-a", promoterMembershipId: "member-b", contentOwnerMembershipId: "member-a",
      sharing: { accessMode: "PUBLIC", isEnabled: true, expiresAt: null },
    });
    db.live.findFirst.mockResolvedValue({ seminarOwnerMembershipId: "member-a" });
    db.teamMembership.findMany.mockResolvedValue([
      { id: "member-a", affiliateId: "affiliate-a" },
      { id: "member-b", affiliateId: "affiliate-b" },
    ]);
    db.teamMembershipRelationship.findMany.mockResolvedValue([{ uplineMembershipId: "member-a", downlineMembershipId: "member-b" }]);

    const attribution = await resolveTeamFunnelAttribution({
      vendorId: "vendor-1", liveId: "live-a", sourcePageSlug: "b-page",
      referral: { code: "B-CODE", affiliateId: "affiliate-b", visitorId: "visitor-1", source: "query" },
    });

    expect(attribution).toMatchObject({
      sourcePageId: "page-b", templateVersionId: "version-a", promoterMembershipId: "member-b", leadOwnerMembershipId: "member-b",
      contentOwnerMembershipId: "member-a", leaderMembershipId: "member-a", webinarOwnerMembershipId: "member-a", source: "REFERRAL",
    });
    expect(db.teamMembership.findMany).toHaveBeenCalledWith({
      where: {
        vendorId: "vendor-1",
        teamId: "team-1",
        status: "ACTIVE",
        leftAt: null,
        vendorMember: {
          status: "active",
          deactivatedAt: null,
          user: { status: "active" },
        },
      },
      select: { id: true, affiliateId: true },
    });
  });

  it.each([
    ["query", "member-c", "REFERRAL", "C-CODE"],
    ["cookie", "member-b", "EXISTING_OWNER", null],
    ["legacy", "member-b", "EXISTING_OWNER", null],
  ] as const)("lets only the address of this request name another member than the page's own (%s)", async (source, promoterMembershipId, recorded, referralCode) => {
    db.partnerFunnelPage.findFirst.mockResolvedValue({
      id: "page-b", teamId: "team-1", templateVersionId: "version-a", promoterMembershipId: "member-b", contentOwnerMembershipId: "member-a",
      sharing: { accessMode: "PUBLIC", isEnabled: true, expiresAt: null },
    });
    db.live.findFirst.mockResolvedValue({ seminarOwnerMembershipId: "member-a" });
    db.teamMembership.findMany.mockResolvedValue(["a", "b", "c"].map((key) => ({ id: `member-${key}`, affiliateId: `affiliate-${key}` })));
    db.teamMembershipRelationship.findMany.mockResolvedValue([]);

    expect(await resolveTeamFunnelAttribution({
      vendorId: "vendor-1", liveId: "live-a", sourcePageSlug: "b-page",
      referral: { code: "C-CODE", affiliateId: "affiliate-c", visitorId: null, source },
    })).toMatchObject({ promoterMembershipId, leadOwnerMembershipId: promoterMembershipId, source: recorded, referralCode });
  });

  it("rejects a cross-tenant or mismatched public page before any ownership lookup", async () => {
    db.partnerFunnelPage.findFirst.mockResolvedValue(null);
    const attribution = await resolveTeamFunnelAttribution({
      vendorId: "vendor-1", liveId: "live-a", sourcePageSlug: "foreign-page",
      referral: { code: "B-CODE", affiliateId: "affiliate-b", visitorId: null, source: "legacy" },
    });

    expect(attribution).toBeNull();
    expect(db.live.findFirst).not.toHaveBeenCalled();
  });

  it("uses a same-origin playback query before the browser Referer", () => {
    const playbackQuery = new Request("https://app.example.test/api/form-submissions?sourcePage=B-page");
    const sameOrigin = new Request("https://app.example.test/api/form-submissions", {
      headers: { referer: "https://app.example.test/p/b-page?ref=B-CODE" },
    });
    const foreignOrigin = new Request("https://app.example.test/api/form-submissions", {
      headers: { referer: "https://attacker.example.test/p/b-page?ref=B-CODE" },
    });

    expect(sourcePageSlugFromRequest(playbackQuery)).toBe("b-page");
    expect(sourcePageSlugFromRequest(sameOrigin)).toBe("b-page");
    expect(sourcePageSlugFromRequest(foreignOrigin)).toBeNull();
    // Only a promo page's address names a promo page; a downline chooses that name freely.
    for (const path of ["live/b-page", "lp/b-page", "form/b-page", "b-page", "p/b-page/more", "x/p/b-page"]) {
      expect(sourcePageSlugFromRequest(new Request("https://app.example.test/api/form-submissions", { headers: { referer: `https://app.example.test/${path}` } }))).toBeNull();
    }
  });

  it("accepts a Live share token only from the request or a trusted same-origin Referer", () => {
    const share = "tls1.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012";
    expect(liveShareCodeFromRequest(new Request(`https://app.example.test/live/webinar?share=${share}`))).toBe(share);
    expect(liveShareCodeFromRequest(new Request("https://app.example.test/api/affiliate-clicks", {
      headers: { referer: `https://app.example.test/live/webinar?share=${share}` },
    }))).toBe(share);
    expect(liveShareCodeFromRequest(new Request("https://app.example.test/api/affiliate-clicks", {
      headers: { referer: `https://attacker.example.test/live/webinar?share=${share}` },
    }))).toBeNull();
  });

  it("requires the source page to be bound to the submitted webinar", async () => {
    db.partnerFunnelPage.findFirst.mockResolvedValue(null);

    await resolveTeamFunnelAttribution({
      vendorId: "vendor-1", liveId: "live-a", sourcePageSlug: "b-page", referral: null,
    });

    expect(db.partnerFunnelPage.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { vendorId: "vendor-1", liveId: "live-a", slug: "b-page" },
    }));
  });

  it.each([
    [null],
    [{ accessMode: "TOKEN_REQUIRED", isEnabled: true, expiresAt: null }],
    [{ accessMode: "PUBLIC", isEnabled: false, expiresAt: null }],
    [{ accessMode: "PUBLIC", isEnabled: true, expiresAt: new Date("2026-07-16T23:59:59Z") }],
  ])("rejects attribution from an unpublished, disabled, or expired page", async (sharing) => {
    db.partnerFunnelPage.findFirst.mockResolvedValue({
      id: "page-b",
      teamId: "team-1",
      templateVersionId: "version-a",
      promoterMembershipId: "member-b",
      contentOwnerMembershipId: "member-a",
      sharing,
    });

    const attribution = await resolveTeamFunnelAttribution({
      vendorId: "vendor-1",
      liveId: "live-a",
      sourcePageSlug: "b-page",
      referral: null,
      now: new Date("2026-07-17T00:00:00Z"),
    });

    expect(attribution).toBeNull();
    expect(db.live.findFirst).not.toHaveBeenCalled();
  });
});

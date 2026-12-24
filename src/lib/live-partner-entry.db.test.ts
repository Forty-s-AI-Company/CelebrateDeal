import { randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTwoTenantFixture, type TenantData, type TwoTenantFixture } from "@/test/two-tenant-fixture";
import { addTenantContent } from "@/test/two-tenant-fixture-content";

// A21-09: a viewer a downline brought in comes back without the entry in the
// URL (personal watch link, the browser that verified the e-mail, a reload).
// The product button and the commission must name the same downline, so these
// tests keep a cookie jar and go through the real routes: watch link, click,
// destination, checkout and paid webhook. Only mail and e-invoicing are isolated.
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/commerce-order-email", () => ({ ensureCommerceOrderPaidDelivery: vi.fn() }));
vi.mock("@/lib/taiwan-electronic-invoice", () => ({ reconcileElectronicInvoiceAfterPayment: vi.fn() }));

import { POST as directEntry } from "@/app/api/affiliate-attribution/direct-entry/route";
import { POST as affiliateClick } from "@/app/api/affiliate-clicks/route";
import { POST as productDestination } from "@/app/api/live-product-destination/route";
import { GET as watchLink } from "@/app/api/live-watch-link/route";
import { POST as admitCheckout } from "@/app/api/payments/checkout/admission/route";
import { POST as checkout } from "@/app/api/payments/checkout/route";
import { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";
import { livePartnerHintCookieName } from "@/lib/live-attendance-cookie";
import { readLivePartnerRecords } from "@/lib/live-partner-entry";
import { createLiveWatchLinkToken } from "@/lib/live-watch-link-token";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { ATTRIBUTION_COOKIE, recordLeadAttribution, resolveTeamFunnelAttribution } from "@/lib/team-funnel-attribution";
import { hashTeamFunnelLiveShareCode } from "@/lib/team-funnel-live-sharing";

const db = new PrismaClient();
const ORIGIN = "http://127.0.0.1:31029";
const buyer = { name: "合成買家", email: "partner-entry@example.test", phone: "0912345678" };
const shipping = { recipientName: buyer.name, phone: buyer.phone, countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };

type Downline = { membershipId: string; affiliateId: string; pageId: string; pageSlug: string; shareId: string; shareCode: string; productId: string };
type Clue = { sourcePage?: string; shareCode?: string; referralCode?: string };

let fixture: TwoTenantFixture;
let vendorId: string;
let liveId: string;
/** Two direct downlines of the same upline, each with an own page, share link and product. */
let bea: Downline;
let cal: Downline;

async function downline(tenant: TenantData, content: Awaited<ReturnType<typeof addTenantContent>>, membershipId: string, name: string): Promise<Downline> {
  const scope = { vendorId: tenant.vendor.id, teamId: tenant.teamId };
  const affiliate = await db.affiliate.create({ data: { vendorId: scope.vendorId, name, code: `${name}-${randomUUID().slice(0, 8)}`.toUpperCase(), commissionRateBps: 1_000 } });
  await db.teamMembership.update({ where: { id: membershipId }, data: { affiliateId: affiliate.id } });
  const pageSlug = `${name}-${randomUUID()}`;
  const page = await db.partnerFunnelPage.create({ data: {
    ...scope, templateVersionId: content.team.versionId, liveId: content.team.liveId, slug: pageSlug,
    promoterMembershipId: membershipId, contentOwnerMembershipId: tenant.ownerTeamMembershipId, headline: name, ctaLabel: "立即報名",
    sharing: { create: { accessMode: "PUBLIC", isEnabled: true } },
  } });
  const shareCode = `tls1.${randomBytes(32).toString("base64url")}`;
  const share = { sourcePageId: content.team.sourcePageId, tokenHash: hashTeamFunnelLiveShareCode(shareCode), isEnabled: true };
  const { id: shareId } = await db.partnerLiveShare.upsert({
    where: { vendorId_liveId_promoterMembershipId: { vendorId: scope.vendorId, liveId: content.team.liveId, promoterMembershipId: membershipId } },
    create: { ...scope, ...share, liveId: content.team.liveId, promoterMembershipId: membershipId },
    update: share,
  });
  const product = await db.product.create({ data: { vendorId: scope.vendorId, name: `${name} 的商品`, slug: randomUUID(), priceCents: 70_000, inventory: 5, fulfillmentTypeConfirmed: true, fulfillmentType: "physical" } });
  const slot = await db.teamFunnelTemplateProductSlot.findFirstOrThrow({ where: { templateVersionId: content.team.versionId } });
  await db.partnerProductSlotOverride.create({ data: { vendorId: scope.vendorId, pageId: page.id, productSlotId: slot.id, productId: product.id } });
  return { membershipId, affiliateId: affiliate.id, pageId: page.id, pageSlug, shareId, shareCode, productId: product.id };
}

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", "synthetic-live-partner-entry-secret-longer-than-32-bytes");
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
  fixture = await createTwoTenantFixture(db);
  const { a } = fixture;
  const content = await addTenantContent(db, a, "A");
  vendorId = a.vendor.id;
  liveId = content.team.liveId;
  await db.liveProduct.create({ data: { vendorId, liveId, productId: a.productId } });
  const member = await db.vendorMember.create({ data: { vendorId, userId: fixture.b.actors.support.user.id, role: "support" } });
  const second = await db.teamMembership.create({ data: { vendorId, teamId: a.teamId, vendorMemberId: member.id } });
  await db.teamMembershipRelationship.create({ data: { teamId: a.teamId, uplineMembershipId: a.ownerTeamMembershipId, downlineMembershipId: second.id, effectiveAt: new Date("2020-01-01T00:00:00.000Z") } });
  bea = await downline(a, content, a.supportTeamMembershipId, "bea");
  cal = await downline(a, content, second.id, "cal");
});
afterEach(async () => {
  await db.teamConversionAttribution.deleteMany({ where: { vendorId } });
  await fixture?.cleanup();
  vi.unstubAllEnvs();
});
afterAll(async () => db.$disconnect());

const viaPage = (who: Downline): Clue => ({ sourcePage: who.pageSlug });
const viaShare = (who: Downline): Clue => ({ shareCode: who.shareCode });

/** One verified registration, with the attribution the registration route stores for this entry. */
async function register(clue: Clue | null, target = { vendorId, liveId, formId: fixture.a.formId }, verified = true) {
  const submission = await db.formSubmission.create({ data: {
    formId: target.formId, liveId: target.liveId, name: "合成觀眾", email: `${randomUUID()}@example.test`,
    ...(verified ? { verificationStatus: "VERIFIED" as const, verifiedAt: new Date() } : {}),
  } });
  if (clue) {
    const attribution = await resolveTeamFunnelAttribution({ vendorId: target.vendorId, liveId, sourcePageSlug: clue.sourcePage ?? null, liveShareCode: clue.shareCode ?? null, referral: null });
    if (!attribution) throw new Error("expected the registration to be attributed");
    await recordLeadAttribution(submission.id, attribution);
  }
  return submission.id;
}

/** One browser. `visit` does what the live room does for the page props it gets. */
function browser() {
  const jar = new Map<string, string>();
  const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const keep = (response: Response) => {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split("; ");
      const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
      // The attendance cookie is scoped to its own route and never reaches these.
      if (attributes.some((attribute) => attribute === "Path=/api/live-admission")) continue;
      if (attributes.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, decodeURIComponent(value));
    }
    return response;
  };
  const post = (path: string, body: unknown) => new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, referer: `${ORIGIN}/live/room`, "content-type": "application/json", "x-celebratedeal-client": "web", cookie: cookieHeader() },
    body: JSON.stringify(body),
  });
  const records = () => readLivePartnerRecords({ vendorId, liveId, cookieHeader: cookieHeader() });
  const click = async (body: Record<string, unknown>, query = "") => keep(await affiliateClick(post(`/api/affiliate-clicks${query}`, { vendorId, liveId, visitorId: "browser", landingPath: "/live/room", ...body })));
  return {
    jar,
    records,
    holdRegistration: (submissionId: string) => void jar.set(FORM_SUBMISSION_CHAT_SESSION_COOKIE, createFormSubmissionChatSessionToken({ submissionId })),
    openWatchLink: async (submissionId: string, target = { vendorId, liveId }) => keep(await watchLink(new Request(
      `${ORIGIN}/api/live-watch-link?token=${encodeURIComponent(createLiveWatchLinkToken({ ...target, submissionId, sessionStartAt: new Date() }))}`, { headers: { cookie: cookieHeader() } },
    ))),
    /** Enters or reloads the room; the same choices as useLivePartnerVisit. */
    async visit(clue: Clue = {}, { reloaded = false } = {}) {
      const { sourcePage, ...body } = clue;
      if (Object.keys(clue).length) return click(body, sourcePage ? `?sourcePage=${sourcePage}` : "");
      const known = await records();
      if (reloaded && known.click) return null;
      return known.registration ? click({ registration: true }) : keep(await directEntry(post("/api/affiliate-attribution/direct-entry", {})));
    },
    async press(clue: Clue = {}) {
      const response = await productDestination(post("/api/live-product-destination", { vendorId, liveId, productId: fixture.a.productId, ...clue }));
      expect(response.status).toBe(200);
      return (await response.json() as { destination: { productId: string } | null }).destination?.productId ?? null;
    },
    /** Buys through the real checkout and paid webhook; returns who the server credited. */
    async buy(productId: string) {
      const admission = keep(await admitCheckout(post("/api/payments/checkout/admission", { vendorId, productId })));
      const { admissionToken, idempotencyKey } = await admission.json() as { admissionToken: string; idempotencyKey: string };
      const response = await checkout(post("/api/payments/checkout", { vendorId, productId, admissionToken, idempotencyKey, buyer, shipping }));
      expect(response.status).toBe(200);
      const { transactionId } = await response.json() as { transactionId: string };
      const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
      await processPaymentWebhook(PaymentWebhookPayload.parse({ provider: "demo", eventType: "paid", eventId: `paid-${randomUUID()}`, vendorId, orderNumber: payment.orderNumber, grossAmountCents: payment.grossAmountCents }));
      const conversion = await db.teamConversionAttribution.findUnique({ where: { vendorId_paymentTransactionId: { vendorId, paymentTransactionId: transactionId } } });
      const commission = await db.affiliateCommission.findFirst({ where: { vendorId, orderNumber: payment.orderNumber } });
      return { team: conversion?.promoterMembershipId ?? null, affiliate: commission?.affiliateId ?? null, formSubmissionId: (payment.metadata as { formSubmissionId?: string }).formSubmissionId ?? null };
    },
  };
}

describe.each([["promo page", viaPage], ["live share link", viaShare]] as const)("a registrant a downline brought in through the %s", (_name, entry) => {
  // A page entry credits the team only (as before); a share link also credits the sharer's affiliate code.
  const affiliateOf = (who: Downline) => entry === viaShare ? who.affiliateId : null;

  it("on another device, through the personal watch link: button and commission name that downline", async () => {
    const registration = await register(entry(bea));
    const viewer = browser();
    const clicks = () => db.affiliateClick.count({ where: { vendorId, liveId } });
    await viewer.openWatchLink(registration);
    // Opening the link writes nothing (mail scanners open it too); it only names the registration.
    expect(await clicks()).toBe(0);
    expect(await viewer.records()).toEqual({ registration: true });
    // Already right before the room has recorded the click.
    expect(await viewer.press()).toBe(bea.productId);

    await viewer.visit();
    expect(await clicks()).toBe(1);
    expect(await viewer.press()).toBe(bea.productId);
    // Opening it again, or reloading, does not count the same viewer twice.
    await viewer.openWatchLink(registration);
    await viewer.visit();
    await viewer.visit({}, { reloaded: true });
    expect(await clicks()).toBe(1);

    // The order carries the downline, never the registrant's identity.
    expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: affiliateOf(bea), formSubmissionId: null });
  });

  it("in the browser that verified the e-mail: button and commission name that downline", async () => {
    const registration = await register(entry(bea));
    const viewer = browser();
    viewer.holdRegistration(registration);
    expect(await viewer.records()).toEqual({ registration: true });
    await viewer.visit();
    expect(await viewer.press()).toBe(bea.productId);
    expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: affiliateOf(bea), formSubmissionId: registration });
  });

  it("keeps the downline after a reload without the clue in the URL, from the signed attribution cookie alone", async () => {
    const viewer = browser();
    await viewer.visit(entry(bea));
    expect(await viewer.records()).toEqual({ click: true });
    await viewer.visit({}, { reloaded: true });
    expect(await viewer.press()).toBe(bea.productId);
    expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: affiliateOf(bea), formSubmissionId: null });

    // A copied cookie without the visitor it was issued to proves nothing.
    const copied = browser();
    copied.jar.set(ATTRIBUTION_COOKIE, viewer.jar.get(ATTRIBUTION_COOKIE)!);
    expect(await copied.records()).toEqual({});
    expect(await copied.press()).toBeNull();
  });
});

describe("conflicting evidence follows the order a checkout credits", () => {
  it("1. the verified registration in this browser wins over a new link of another downline", async () => {
    const viewer = browser();
    viewer.holdRegistration(await register(viaPage(bea)));
    await viewer.visit(viaShare(cal));
    expect(await viewer.press(viaShare(cal))).toBe(bea.productId);
    await viewer.visit({}, { reloaded: true });
    expect(await viewer.press()).toBe(bea.productId);
    // The merchant's affiliate commission keeps following the newest click (existing rule, unchanged).
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: cal.affiliateId });
  });

  it("2. without that registration, a new link in the URL wins over an earlier click and a watch link", async () => {
    const viewer = browser();
    await viewer.openWatchLink(await register(viaPage(bea)));
    await viewer.visit();
    await viewer.visit(viaShare(cal));
    expect(await viewer.press(viaShare(cal))).toBe(cal.productId);
    // 3. and it is still the newest entry after a reload.
    await viewer.visit({}, { reloaded: true });
    expect(await viewer.press()).toBe(cal.productId);
    expect(await viewer.buy(cal.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
  });

  it("4. opening the personal watch link later is the newest entry again", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    await viewer.openWatchLink(await register(viaPage(bea)));
    await viewer.visit();
    expect(await viewer.press()).toBe(bea.productId);
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: null });
  });

  it("uses the upline's link when the sale would be credited to a registration of another live", async () => {
    const viewer = browser();
    // Registered for the vendor's other live through bea, now watching this one through cal.
    viewer.holdRegistration(await register(viaPage(bea), { vendorId, liveId: fixture.a.liveId, formId: fixture.a.formId }));
    expect(await viewer.records()).toEqual({});
    expect(await viewer.press()).toBeNull();
    expect(await viewer.press(viaShare(cal))).toBeNull();
    // The same downline in both: no conflict.
    expect(await viewer.press(viaShare(bea))).toBe(bea.productId);
  });

  it("lets a registration without a downline fall through to the click, like the paid webhook", async () => {
    const viewer = browser();
    viewer.holdRegistration(await register(null));
    expect(await viewer.records()).toEqual({});
    await viewer.visit(viaShare(cal));
    expect(await viewer.press(viaShare(cal))).toBe(cal.productId);
    expect(await viewer.buy(cal.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
  });

  it("does not combine a watch link with a plain referral code the sale is credited to", async () => {
    const viewer = browser();
    await viewer.openWatchLink(await register(viaPage(bea)));
    expect(await viewer.press({ referralCode: "SOMEONE" })).toBeNull();
  });
});

describe("evidence that no longer counts leads to the upline's link", () => {
  const evidence = async (entry: (who: Downline) => Clue) => {
    const registration = await register(entry(bea));
    const [linked, verified, reloaded] = [browser(), browser(), browser()];
    await linked.openWatchLink(registration);
    verified.holdRegistration(registration);
    await reloaded.visit(entry(bea));
    const viewers = [linked, verified, reloaded];
    for (const viewer of viewers) expect(await viewer.press()).toBe(bea.productId);
    return async () => {
      for (const viewer of viewers) expect(await viewer.press()).toBeNull();
    };
  };

  it("when the downline left or was deactivated", async () => {
    const [page, share] = [await evidence(viaPage), await evidence(viaShare)];
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { status: "INACTIVE", leftAt: new Date() } });
    await page();
    await share();
  });

  it("when the page stopped sharing", async () => {
    const stopped = await evidence(viaPage);
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: bea.pageId }, data: { isEnabled: false } });
    await stopped();
  });

  it("when the share code was revoked or expired", async () => {
    const stopped = await evidence(viaShare);
    await db.partnerLiveShare.update({ where: { id: bea.shareId }, data: { isEnabled: false } });
    await stopped();
    await db.partnerLiveShare.update({ where: { id: bea.shareId }, data: { isEnabled: true, expiresAt: new Date(Date.now() - 1_000) } });
    await stopped();
  });

  it("when the live moved to another team", async () => {
    const [page, share] = [await evidence(viaPage), await evidence(viaShare)];
    const other = await db.salesTeam.create({ data: { vendorId, name: "Other team", slug: randomUUID() } });
    await db.live.update({ where: { id: liveId }, data: { teamId: other.id, seminarOwnerMembershipId: null } });
    await page();
    await share();
  });

  it("and an entry that is no longer valid clears an older attribution instead of keeping it", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    await db.partnerLiveShare.update({ where: { id: bea.shareId }, data: { isEnabled: false } });
    expect((await viewer.visit(viaShare(bea)))!.status).toBe(400);
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);

    await viewer.visit(viaShare(cal));
    await viewer.openWatchLink(await register(viaPage(bea)));
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: bea.pageId }, data: { isEnabled: false } });
    await viewer.visit();
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
    expect(await viewer.press()).toBeNull();
  });
});

describe("whose evidence it is", () => {
  it("sets no downline cookie for a registrant the upline registered, or an unverified one", async () => {
    const viewer = browser();
    await viewer.openWatchLink(await register(null));
    await viewer.openWatchLink(await register(viaPage(bea), undefined, false));
    // The upline's own page: no downline brought the viewer in, so the room has nothing to ask.
    const ownPage = await db.partnerFunnelPage.findFirstOrThrow({ where: { vendorId, liveId, promoterMembershipId: fixture.a.ownerTeamMembershipId } });
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: ownPage.id }, data: { accessMode: "PUBLIC", tokenHash: null } });
    const upline = await register({ sourcePage: ownPage.slug });
    await viewer.openWatchLink(upline);
    expect([...viewer.jar.keys()]).toEqual([]);
    viewer.holdRegistration(upline);
    expect(await viewer.records()).toEqual({});
  });

  it("answers with the downline's product only: no name, e-mail or registration of the link's owner", async () => {
    const registration = await register(viaPage(bea));
    const viewer = browser();
    const opened = await viewer.openWatchLink(registration);
    expect(opened.headers.get("location")).not.toMatch(/token|sourcePage|share|ref=/u);
    // The hint is no registration identity and is bound to this live and vendor.
    expect(viewer.jar.has(FORM_SUBMISSION_CHAT_SESSION_COOKIE)).toBe(false);
    const recorded = await viewer.visit();
    expect(await recorded!.json()).toEqual({ ok: true });
    expect(await viewer.records()).toEqual({ registration: true, click: true });
    const hint = viewer.jar.get(livePartnerHintCookieName(liveId)!)!;
    const moved = browser();
    moved.jar.set(livePartnerHintCookieName(fixture.a.liveId)!, hint);
    expect(await readLivePartnerRecords({ vendorId, liveId: fixture.a.liveId, cookieHeader: `${livePartnerHintCookieName(fixture.a.liveId)}=${hint}` })).toEqual({});
    moved.jar.set(FORM_SUBMISSION_CHAT_SESSION_COOKIE, hint);
    expect(await moved.records()).toEqual({});
    expect(await moved.press()).toBeNull();
  });

  it("ignores another vendor's registration and a deleted one", async () => {
    const other = browser();
    other.holdRegistration(await register(null, { vendorId: fixture.b.vendor.id, liveId: fixture.b.liveId, formId: fixture.b.formId }));
    await other.openWatchLink(await register(null, { vendorId: fixture.b.vendor.id, liveId: fixture.b.liveId, formId: fixture.b.formId }), { vendorId: fixture.b.vendor.id, liveId: fixture.b.liveId });
    expect(await other.records()).toEqual({});
    expect(await other.press()).toBeNull();

    const viewer = browser();
    const registration = await register(viaPage(bea));
    await viewer.openWatchLink(registration);
    await db.formSubmission.delete({ where: { id: registration } });
    expect(await viewer.records()).toEqual({});
    expect(await viewer.press()).toBeNull();
  });
});

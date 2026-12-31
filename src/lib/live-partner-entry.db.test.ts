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
import { POST as submitForm } from "@/app/api/form-submissions/route";
import { POST as productDestination } from "@/app/api/live-product-destination/route";
import { GET as watchLink } from "@/app/api/live-watch-link/route";
import { POST as admitCheckout } from "@/app/api/payments/checkout/admission/route";
import { POST as checkout } from "@/app/api/payments/checkout/route";
import { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";
import { livePartnerHintCookieName } from "@/lib/live-attendance-cookie";
import { newerRegistrationEntry, readLivePartnerRecords } from "@/lib/live-partner-entry";
import { createLiveWatchLinkToken } from "@/lib/live-watch-link-token";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";
import { ATTRIBUTION_COOKIE, recordLeadAttribution, resolveReferral, resolveTeamFunnelAttribution } from "@/lib/team-funnel-attribution";
import { hashTeamFunnelLiveShareCode } from "@/lib/team-funnel-live-sharing";

const db = new PrismaClient();
const ORIGIN = "http://127.0.0.1:31029";
const buyer = { name: "合成買家", email: "partner-entry@example.test", phone: "0912345678" };
const shipping = { recipientName: buyer.name, phone: buyer.phone, countryCode: "TW", postalCode: "100", administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };

type Downline = { membershipId: string; affiliateId: string; code: string; pageId: string; pageSlug: string; shareId: string; shareCode: string; productId: string };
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
  return { membershipId, affiliateId: affiliate.id, code: affiliate.code, pageId: page.id, pageSlug, shareId, shareCode, productId: product.id };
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
  // Course splits reference the team conversion they were made for.
  await db.courseCommissionLedgerEntry.deleteMany({ where: { vendorId } });
  await db.courseCommissionAllocation.deleteMany({ where: { vendorId } });
  await db.teamConversionAttribution.deleteMany({ where: { vendorId } });
  await fixture?.cleanup();
  vi.unstubAllEnvs();
});
afterAll(async () => db.$disconnect());

/** The live link a promo page produces. A registration on the page itself has no `ref` (onPage). */
const viaPage = (who: Downline): Clue => ({ sourcePage: who.pageSlug, referralCode: who.code });
const onPage = (who: Downline): Clue => ({ sourcePage: who.pageSlug });
const viaShare = (who: Downline): Clue => ({ shareCode: who.shareCode });

/** One verified registration, with the attribution the registration route stores for this entry. */
async function register(clue: Clue | null, target = { vendorId, liveId, formId: fixture.a.formId }, verified = true) {
  const submission = await db.formSubmission.create({ data: {
    formId: target.formId, liveId: target.liveId, name: "合成觀眾", email: `${randomUUID()}@example.test`,
    ...(verified ? { verificationStatus: "VERIFIED" as const, verifiedAt: new Date() } : {}),
  } });
  if (clue) {
    const attribution = await resolveTeamFunnelAttribution({ vendorId: target.vendorId, liveId, sourcePageSlug: clue.sourcePage ?? null, liveShareCode: clue.shareCode ?? null, referral: clue.referralCode ? await resolveReferral({ vendorId: target.vendorId, queryCode: clue.referralCode, cookie: null }) : null });
    if (!attribution) throw new Error("expected the registration to be attributed");
    await recordLeadAttribution(submission.id, attribution);
  }
  return submission.id;
}

async function course(contentOwnerMembershipId = fixture.a.ownerTeamMembershipId) {
  await db.vendor.update({ where: { id: vendorId }, data: { betaFeatureGrants: { push: "courses" } } });
  const product = await db.product.create({ data: { vendorId, name: "合成課程", slug: randomUUID(), priceCents: 100_000, inventory: 5, fulfillmentTypeConfirmed: true,
    commerceDomain: "course", fulfillmentType: "course", courseContentOwnerMembershipId: contentOwnerMembershipId, coursePromoterShareBps: 2_000 } });
  const delivery = validateProductDeliveryDraft({ fulfillmentType: "course", isActive: true, title: "合成課程入口",
    destinationUrl: `https://delivery.example.test/course/${product.id}`, instructions: "付款後從學員中心進入。", hostConfirmed: true })!;
  const allowlist = await db.vendorDeliveryUrlAllowlist.create({ data: { vendorId, hostname: delivery.destinationHostname!, pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" } });
  const configId = randomUUID();
  await db.productDeliveryConfig.create({ data: { id: configId, vendorId, productId: product.id, allowlistId: allowlist.id, revision: 1, status: "active",
    fulfillmentType: "course", deliveryKind: delivery.deliveryKind, title: delivery.title,
    ...protectProductDeliveryConfig(delivery, { vendorId, productId: product.id, configId, revision: 1 }), activatedAt: new Date() } });
  return product;
}

/** One browser. `visit` does what the live room does for the page props it gets. */
function browser(room = "room") {
  const jar = new Map<string, string>();
  let entryAge: string | null = null;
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
  const post = (path: string, body: unknown, query = "") => new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, referer: `${ORIGIN}/live/${room}${query}`, "content-type": "application/json", "x-celebratedeal-client": "web", cookie: cookieHeader(), ...(entryAge ? { "x-celebratedeal-entry-age": entryAge } : {}) },
    body: JSON.stringify(body),
  });
  const records = () => readLivePartnerRecords({ vendorId, liveId, cookieHeader: cookieHeader() });
  const click = async (body: Record<string, unknown>, query = "") => keep(await affiliateClick(post(`/api/affiliate-clicks${query}`, { vendorId, liveId, visitorId: "browser", landingPath: "/live/room", ...body },
    // `ref` stays in the room's address, which the browser sends as the Referer.
    body.referralCode ? `?ref=${encodeURIComponent(String(body.referralCode))}` : "")));
  return {
    jar,
    records,
    /** Sends a request that belongs to an entry made `ms` ago (a retry, or the reset after a failed click). */
    async late(ms: number, send: () => Promise<unknown>) {
      entryAge = String(ms);
      await send();
      entryAge = null;
    },
    reset: async () => keep(await directEntry(post("/api/affiliate-attribution/direct-entry", {}))),
    holdRegistration: (submissionId: string) => void jar.set(FORM_SUBMISSION_CHAT_SESSION_COOKIE, createFormSubmissionChatSessionToken({ submissionId })),
    openWatchLink: async (submissionId: string, target = { vendorId, liveId }, headers: Record<string, string> = {}) => keep(await watchLink(new Request(
      `${ORIGIN}/api/live-watch-link?token=${encodeURIComponent(createLiveWatchLinkToken({ ...target, submissionId, sessionStartAt: new Date() }))}`, { headers: { cookie: cookieHeader(), ...headers } },
    ))),
    /** Enters or reloads the room; the same choices as useLivePartnerVisit. */
    async visit(clue: Clue = {}, { reloaded = false, resumed = false } = {}) {
      const { sourcePage, ...rest } = clue;
      const body = { ...rest, ...(resumed ? { resumed } : {}) };
      if (Object.keys(clue).length) return click(body, sourcePage ? `?sourcePage=${sourcePage}` : "");
      const known = await records();
      if (reloaded && known.click) return null;
      return known.registration ? click({ registration: true }) : keep(await directEntry(post("/api/affiliate-attribution/direct-entry", {})));
    },
    /** Registers with the form inside the room, whose URL no longer has the share code. */
    async registerInRoom(query = "", path?: string, body: Record<string, unknown> = {}, email = `${randomUUID()}@example.test`) {
      await db.registrationForm.update({ where: { id: fixture.a.formId }, data: { projectId: null, fields: [{ key: "name", label: "姓名", type: "text", required: true }, { key: "email", label: "Email", type: "email", required: true }] } });
      const live = await db.live.update({ where: { id: liveId }, data: { formId: fixture.a.formId }, select: { slug: true, formId: true } });
      const request = post("/api/form-submissions", { formId: live.formId, liveId, payload: { name: "合成觀眾", email }, ...body });
      request.headers.set("referer", `${ORIGIN}${path ?? `/live/${live.slug}`}${query}`);
      const response = keep(await submitForm(request));
      expect(response.status).toBe(200);
      return db.formSubmission.findFirstOrThrow({ where: { email }, select: { id: true, affiliateClickId: true, teamAttribution: { select: { promoterMembershipId: true, contentOwnerMembershipId: true } } } });
    },
    async press(clue: Clue = {}) {
      const response = await productDestination(post("/api/live-product-destination", { vendorId, liveId, productId: fixture.a.productId, ...clue }));
      expect(response.status).toBe(200);
      return (await response.json() as { destination: { productId: string } | null }).destination?.productId ?? null;
    },
    /** A course of the upline's with a 20% promoter share, through the same checkout. */
    async buyCourse(contentOwnerMembershipId?: string) {
      await this.buy((await course(contentOwnerMembershipId)).id, null);
      const { id } = await db.paymentTransaction.findFirstOrThrow({ where: { vendorId }, orderBy: { createdAt: "desc" } });
      return { transactionId: id };
    },
    /** Buys through the real checkout and paid webhook; returns who the server credited. */
    async buy(productId: string, delivery: object | null = shipping) {
      const admission = keep(await admitCheckout(post("/api/payments/checkout/admission", { vendorId, productId })));
      const { admissionToken, idempotencyKey } = await admission.json() as { admissionToken: string; idempotencyKey: string };
      const response = await checkout(post("/api/payments/checkout", { vendorId, productId, admissionToken, idempotencyKey, buyer, ...(delivery ? { shipping: delivery } : {}) }));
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

describe.each([["promo page", onPage, viaPage], ["live share link", viaShare, viaShare]] as const)("a registrant a downline brought in through the %s", (_name, registeredBy, entry) => {

  it("on another device, through the personal watch link: button and commission name that downline", async () => {
    const registration = await register(registeredBy(bea));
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
    expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: bea.affiliateId, formSubmissionId: null });
  });

  it("in the browser that verified the e-mail: button and commission name that downline", async () => {
    const registration = await register(registeredBy(bea));
    const viewer = browser();
    viewer.holdRegistration(registration);
    expect(await viewer.records()).toEqual({ registration: true });
    await viewer.visit();
    expect(await viewer.press()).toBe(bea.productId);
    expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: bea.affiliateId, formSubmissionId: registration });
  });

  it("keeps the downline after a reload without the clue in the URL, from the signed attribution cookie alone", async () => {
    const viewer = browser();
    await viewer.visit(entry(bea));
    expect(await viewer.records()).toEqual({ click: true });
    await viewer.visit({}, { reloaded: true });
    expect(await viewer.press()).toBe(bea.productId);
    expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: bea.affiliateId, formSubmissionId: null });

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
    viewer.holdRegistration(await register(onPage(bea)));
    await viewer.visit(viaShare(cal));
    expect(await viewer.press(viaShare(cal))).toBe(bea.productId);
    await viewer.visit({}, { reloaded: true });
    expect(await viewer.press()).toBe(bea.productId);
    // The merchant's affiliate commission keeps following the newest click (existing rule, unchanged).
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: cal.affiliateId });
  });

  it("2. without that registration, a new link in the URL wins over an earlier click and a watch link", async () => {
    const viewer = browser();
    await viewer.openWatchLink(await register(onPage(bea)));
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
    await viewer.openWatchLink(await register(onPage(bea)));
    await viewer.visit();
    expect(await viewer.press()).toBe(bea.productId);
    // Decided in the review of A21-09: a page registration has no code, but earns what the page's own link earns.
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
  });

  it("uses the upline's link when the sale would be credited to a registration of another live", async () => {
    const viewer = browser();
    // Registered for the vendor's other live through bea, now watching this one through cal.
    viewer.holdRegistration(await register(onPage(bea), { vendorId, liveId: fixture.a.liveId, formId: fixture.a.formId }));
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
    await viewer.openWatchLink(await register(onPage(bea)));
    expect(await viewer.press({ referralCode: "SOMEONE" })).toBeNull();
  });
});

describe("the affiliate commission of a registration without a referral code", () => {
  const boughtFromReminder = async () => {
    const viewer = browser();
    await viewer.openWatchLink(await register(onPage(bea)));
    await viewer.visit();
    return viewer.buy(bea.productId);
  };

  it("is what the downline's own promo link earns, and nothing without a bound active affiliate", async () => {
    const direct = browser();
    await direct.visit(viaPage(bea));
    expect(await direct.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
    expect(await boughtFromReminder()).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
    const click = await db.affiliateClick.findFirstOrThrow({ where: { vendorId, liveId }, orderBy: { createdAt: "desc" } });
    expect(click).toMatchObject({ affiliateId: bea.affiliateId, referralCode: bea.code });

    await db.affiliate.update({ where: { id: bea.affiliateId }, data: { isActive: false } });
    expect(await boughtFromReminder()).toMatchObject({ team: bea.membershipId, affiliate: null });
    // The checkout checks again; the click itself must not name a stopped affiliate either.
    expect(await db.affiliateClick.findFirstOrThrow({ where: { vendorId, liveId }, orderBy: { createdAt: "desc" } })).toMatchObject({ affiliateId: null, referralCode: null });
    await db.affiliate.update({ where: { id: bea.affiliateId }, data: { isActive: true } });
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { affiliateId: null } });
    expect(await boughtFromReminder()).toMatchObject({ team: bea.membershipId, affiliate: null });
  });

  it("goes to the affiliate bound now, also when an earlier click had none", async () => {
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { affiliateId: null } });
    const viewer = browser();
    const registration = await register(onPage(bea));
    await viewer.openWatchLink(registration);
    await viewer.visit();
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { affiliateId: bea.affiliateId } });
    await viewer.openWatchLink(registration);
    await viewer.visit();
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
  });

  it("stays off where the live has affiliate codes switched off, like the promo link", async () => {
    await db.live.update({ where: { id: liveId }, data: { quotaPolicy: { affiliateMode: "disabled" } } });
    const direct = browser();
    await direct.visit(viaPage(bea));
    expect(await direct.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: null });
    expect(await boughtFromReminder()).toMatchObject({ team: bea.membershipId, affiliate: null });
    expect(await db.affiliateClick.findFirstOrThrow({ where: { vendorId, liveId }, orderBy: { createdAt: "desc" } })).toMatchObject({ affiliateId: null, referralCode: null });
  });
});

describe("a member's code on another member's public page", () => {
  /** The upline's page, carrying cal's code: the sale is cal's, so the button is cal's too. */
  async function withCalsCode(): Promise<Clue> {
    const page = await db.partnerFunnelPage.findFirstOrThrow({ where: { vendorId, liveId, promoterMembershipId: fixture.a.ownerTeamMembershipId } });
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: page.id }, data: { accessMode: "PUBLIC", tokenHash: null, isEnabled: true } });
    return { sourcePage: page.slug, referralCode: cal.code };
  }

  it("leads to the same downline from the original URL, after a reload and from the reminder", async () => {
    const clue = await withCalsCode();
    // cal never had a share link for this live, so the record can only come from the code.
    await db.partnerLiveShare.delete({ where: { id: cal.shareId } });
    const viewer = browser();
    await viewer.visit(clue);
    expect(await viewer.press(clue)).toBe(cal.productId);
    await viewer.visit({}, { reloaded: true });
    expect(await viewer.press()).toBe(cal.productId);

    const reminded = browser();
    await reminded.openWatchLink(await register(clue));
    await reminded.visit();
    expect(await reminded.press()).toBe(cal.productId);
    expect(await reminded.buy(cal.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
  });

  it("does not bring a stopped share link back to life", async () => {
    const clue = await withCalsCode();
    await db.partnerLiveShare.update({ where: { id: cal.shareId }, data: { isEnabled: false } });
    const viewer = browser();
    viewer.holdRegistration(await register(clue));
    await viewer.visit();
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
    expect(await viewer.press()).toBeNull();
  });

  it("shows that member's setting only with a valid share link or an own public page", async () => {
    const upline = await withCalsCode();
    const beas: Clue = { sourcePage: bea.pageSlug, referralCode: cal.code };
    const viewer = browser();
    const share = (isEnabled: boolean) => db.partnerLiveShare.update({ where: { id: cal.shareId }, data: { isEnabled } });
    const page = (isEnabled: boolean) => db.partnerFunnelPageShareSetting.update({ where: { pageId: cal.pageId }, data: { isEnabled } });
    // The upline stopped the share and the own page is closed: any other public page must not reopen them.
    await share(false);
    await page(false);
    for (const clue of [upline, beas]) expect(await viewer.press(clue)).toBeNull();
    await page(true);
    for (const clue of [upline, beas]) expect(await viewer.press(clue)).toBe(cal.productId);
    await page(false);
    await share(true);
    for (const clue of [upline, beas]) expect(await viewer.press(clue)).toBe(cal.productId);
    // Who the sale is credited to is the existing referral rule and does not change.
    await share(false);
    await viewer.visit(upline);
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
  });

  it("keeps the credit from the reminder while that member's share link is valid, also on a third member's page", async () => {
    const reminded = async () => {
      const viewer = browser();
      await viewer.openWatchLink(await register({ sourcePage: bea.pageSlug, referralCode: cal.code }));
      await viewer.visit();
      return viewer;
    };
    const viewer = await reminded();
    expect(await viewer.press()).toBe(cal.productId);
    expect(await viewer.buy(cal.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });

    await db.partnerLiveShare.update({ where: { id: cal.shareId }, data: { isEnabled: false } });
    const stopped = await reminded();
    expect(await stopped.press()).toBeNull();
    expect(stopped.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
  });

  it("gives nobody once the code no longer names the recorded member", async () => {
    // Recorded for cal on bea's page; without the code the page would resolve to bea.
    await db.partnerLiveShare.delete({ where: { id: cal.shareId } });
    const viewer = browser();
    viewer.holdRegistration(await register({ sourcePage: bea.pageSlug, referralCode: cal.code }));
    expect(await viewer.press()).toBe(cal.productId);
    await db.affiliate.update({ where: { id: cal.affiliateId }, data: { isActive: false } });
    expect(await viewer.press()).toBeNull();
  });
});

describe("registering inside the room", () => {
  it("stores the downline of the share link after a reload, from the signed click", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(bea));
    await viewer.visit({}, { reloaded: true });
    const registration = await viewer.registerInRoom();
    expect(registration.teamAttribution).toMatchObject({ promoterMembershipId: bea.membershipId });

    // The lead is what the reminder link of another device relies on.
    await db.formSubmission.update({ where: { id: registration.id }, data: { verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    const other = browser();
    await other.openWatchLink(registration.id);
    await other.visit();
    expect(await other.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
  });

  it("follows the room's URL first: the promo page still in it, not an older click", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    expect((await viewer.registerInRoom(`?sourcePage=${bea.pageSlug}`)).teamAttribution).toMatchObject({ promoterMembershipId: bea.membershipId });
    // A closed page is final: the older click does not take its place.
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: bea.pageId }, data: { isEnabled: false } });
    expect((await viewer.registerInRoom(`?sourcePage=${bea.pageSlug}`)).teamAttribution).toBeNull();
  });

  it("never takes the room's own address for a promo page of the same name", async () => {
    const { slug } = await db.live.findUniqueOrThrow({ where: { id: liveId }, select: { slug: true } });
    await db.partnerFunnelPage.update({ where: { id: cal.pageId }, data: { slug } });
    expect((await browser().registerInRoom()).teamAttribution).toBeNull();
    const viewer = browser();
    expect((await viewer.registerInRoom(`?sourcePage=${bea.pageSlug}`)).teamAttribution).toMatchObject({ promoterMembershipId: bea.membershipId });
    await viewer.visit(viaShare(bea));
    expect((await viewer.registerInRoom()).teamAttribution).toMatchObject({ promoterMembershipId: bea.membershipId });
    // The page itself still counts at its own address.
    expect((await browser().registerInRoom("", `/p/${slug}`)).teamAttribution).toMatchObject({ promoterMembershipId: cal.membershipId });

    // The same guess in the click request.
    const referred = browser(slug);
    await referred.visit({ referralCode: bea.code });
    expect(await referred.records()).toEqual({});
  });

  it("trusts only a click that still counts, and only in the room", async () => {
    expect((await browser().registerInRoom()).teamAttribution).toBeNull();
    const viewer = browser();
    await viewer.visit(viaShare(bea));
    // Other pages with this form do not start a new attribution context, so an old click must not decide there.
    expect((await viewer.registerInRoom("", "/forms/any")).teamAttribution).toBeNull();
    expect((await viewer.registerInRoom("", "/live/another-room")).teamAttribution).toBeNull();
    const forged = browser();
    forged.jar.set(ATTRIBUTION_COOKIE, `${viewer.jar.get(ATTRIBUTION_COOKIE)!.slice(0, -4)}AAAA`);
    expect((await forged.registerInRoom()).teamAttribution).toBeNull();
    await db.partnerLiveShare.update({ where: { id: bea.shareId }, data: { isEnabled: false } });
    expect((await viewer.registerInRoom()).teamAttribution).toBeNull();
  });
});

// Owner rule 2026-12-29 (A22-04): the page the viewer last registered on gets the sale.
describe("a viewer who clicked cal's link first and then registers through bea", () => {
  const outside = () => fixture.a.productId;
  const clickedCal = async () => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    return viewer;
  };
  const verify = async (viewer: ReturnType<typeof browser>, id: string) => {
    await db.formSubmission.update({ where: { id }, data: { verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    viewer.holdRegistration(id);
  };
  const BEA = () => ({ team: bea.membershipId, affiliate: bea.affiliateId });

  it.each([
    ["promo page", () => ({ path: `/p/${bea.pageSlug}`, body: {} })],
    ["live share link", () => ({ path: "/live/room", body: { shareCode: bea.shareCode } })],
  ])("counts for bea in the click, the lead, the sale and the commission (%s)", async (_name, form) => {
    const viewer = await clickedCal();
    const registration = await viewer.registerInRoom("", form().path, form().body);
    expect(registration.teamAttribution).toMatchObject({ promoterMembershipId: bea.membershipId });
    const click = await db.affiliateClick.findUniqueOrThrow({ where: { id: registration.affiliateClickId! }, include: { teamAttribution: true } });
    expect(click).toMatchObject({ vendorId, liveId, affiliateId: bea.affiliateId, referralCode: bea.code, teamAttribution: { promoterMembershipId: bea.membershipId } });

    // Buys an ordinary product at once, before the e-mail is verified and without any other click.
    expect(await viewer.buy(outside())).toMatchObject(BEA());
    await verify(viewer, registration.id);
    expect(await viewer.buy(outside())).toEqual({ ...BEA(), formSubmissionId: registration.id });
  });

  it("also when the registration was verified on the device that still has cal's click", async () => {
    const device = await clickedCal();
    const { id } = await browser().registerInRoom("", `/p/${bea.pageSlug}`);
    await verify(device, id);
    expect(await device.buy(outside())).toEqual({ ...BEA(), formSubmissionId: id });
    // And on a device that never had a click.
    const fresh = browser();
    await verify(fresh, id);
    expect(await fresh.buy(outside())).toEqual({ ...BEA(), formSubmissionId: id });
  });

  it("pays nobody, not cal, when bea has no active promoter account", async () => {
    await db.affiliate.update({ where: { id: bea.affiliateId }, data: { isActive: false } });
    const [viewer, device] = [await clickedCal(), await clickedCal()];
    const { id } = await viewer.registerInRoom("", `/p/${bea.pageSlug}`);
    expect(await viewer.buy(outside())).toMatchObject({ team: bea.membershipId, affiliate: null });
    await verify(device, id);
    expect(await device.buy(outside())).toMatchObject({ team: bea.membershipId, affiliate: null });
  });

  it("keeps the rule for a link of cal clicked after the registration", async () => {
    const viewer = browser();
    const { id } = await viewer.registerInRoom("", `/p/${bea.pageSlug}`);
    await verify(viewer, id);
    await viewer.visit(viaShare(cal));
    expect(await viewer.buy(outside())).toMatchObject({ team: bea.membershipId, affiliate: cal.affiliateId });
  });

  it("counts for cal when the address of bea's page itself names cal, and only then", async () => {
    const viewer = browser();
    const named = await viewer.registerInRoom(`?ref=${cal.code}`, `/p/${bea.pageSlug}`);
    expect(named.teamAttribution).toMatchObject({ promoterMembershipId: cal.membershipId });
    expect(await viewer.buy(outside())).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
    // A code that is only in the request body is not in the address.
    const body = await browser().registerInRoom("", `/p/${bea.pageSlug}`, { referralCode: cal.code });
    expect(body.teamAttribution).toMatchObject({ promoterMembershipId: bea.membershipId });
  });

  it("keeps the last click for a buyer who never registered", async () => {
    const viewer = await clickedCal();
    await viewer.visit(viaShare(bea));
    expect(await viewer.buy(outside())).toEqual({ ...BEA(), formSubmissionId: null });
    await viewer.visit(viaShare(cal));
    expect(await viewer.buy(outside())).toEqual({ team: cal.membershipId, affiliate: cal.affiliateId, formSubmissionId: null });
  });

  it("does not count the same visit twice, and a repeated registration keeps the first downline", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(bea));
    const clicks = () => db.affiliateClick.count({ where: { vendorId, liveId } });
    expect(await clicks()).toBe(1);
    const email = `${randomUUID()}@example.test`;
    const first = await viewer.registerInRoom("", undefined, {}, email);
    expect(await clicks()).toBe(1);
    await viewer.visit(viaShare(cal));
    expect((await viewer.registerInRoom("", `/p/${cal.pageSlug}`, {}, email)).teamAttribution).toEqual(first.teamAttribution);
    // Registering again on bea's page is bea's newest entry.
    await viewer.registerInRoom("", `/p/${bea.pageSlug}`, {}, email);
    await verify(viewer, first.id);
    expect(await viewer.buy(outside())).toMatchObject(BEA());
  });
});

// Review M-1: whoever registered last in this browser, also with an e-mail that
// was registered through cal before, gets the click, the sale, the course
// share and the commission. The lead snapshot itself is never rewritten.
describe("a viewer who registered through cal and then registers through bea", () => {
  type Viewer = ReturnType<typeof browser>;
  const newEmail = () => `${randomUUID()}@example.test`;
  const verify = async (viewer: Viewer, id: string) => {
    await db.formSubmission.update({ where: { id }, data: { verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    viewer.holdRegistration(id);
  };
  const onPageOf = (viewer: Viewer, who: Downline, email = newEmail()) => viewer.registerInRoom("", `/p/${who.pageSlug}`, {}, email);
  const registeredWithCal = async () => {
    const [viewer, email] = [browser(), newEmail()];
    const registration = await onPageOf(viewer, cal, email);
    await verify(viewer, registration.id);
    return { viewer, email, id: registration.id };
  };
  const expectBea = async (viewer: Viewer) => {
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
    const { transactionId } = await viewer.buyCourse();
    expect(await split(transactionId)).toEqual([[fixture.a.ownerTeamMembershipId, 80_000], [bea.membershipId, 20_000]]);
  };
  beforeEach(async () => { await db.product.update({ where: { id: fixture.a.productId }, data: { inventory: 20 } }); });
  const split = async (paymentTransactionId: string) => (await db.courseCommissionAllocation.findMany({ where: { vendorId, paymentTransactionId }, orderBy: { amountCents: "desc" } }))
    .map((row) => [row.recipientMembershipId, row.amountCents]);

  it("A. in the same browser, directly on bea's page", async () => {
    const { viewer, email, id } = await registeredWithCal();
    const again = await onPageOf(viewer, bea, email);
    expect(again.id).toBe(id);
    expect(again.teamAttribution).toMatchObject({ promoterMembershipId: cal.membershipId });
    // The browser proves it is the registrant, so the source of the registration follows.
    expect(await db.affiliateClick.findUniqueOrThrow({ where: { id: again.affiliateClickId! } })).toMatchObject({ affiliateId: bea.affiliateId });
    expect(await viewer.press()).toBe(bea.productId);
    await expectBea(viewer);
    // Coming back to the room, or directly, changes nothing.
    await viewer.visit();
    await viewer.reset();
    await expectBea(viewer);
  });

  it("B. in the same browser, after entering through bea's link", async () => {
    for (const clue of [viaShare(bea), viaPage(bea)]) {
      const { viewer, email } = await registeredWithCal();
      await viewer.visit(clue);
      await viewer.registerInRoom(clue.sourcePage ? `?sourcePage=${clue.sourcePage}&ref=${clue.referralCode}` : "", undefined, {}, email);
      await expectBea(viewer);
    }
  });

  it("C and D. on another device without a verified registration, through the link or directly", async () => {
    const { email } = await registeredWithCal();
    const linked = browser();
    await linked.visit(viaShare(bea));
    await linked.registerInRoom("", undefined, {}, email);
    await expectBea(linked);
    const direct = browser();
    await onPageOf(direct, bea, email);
    await expectBea(direct);
  });

  it("E. for another live, still unverified, while the browser holds cal's registration", async () => {
    const viewer = browser();
    viewer.holdRegistration(await register(viaPage(cal), { vendorId, liveId: fixture.a.liveId, formId: fixture.a.formId }));
    await onPageOf(viewer, bea);
    await expectBea(viewer);
  });

  it("keeps bea's registration for the sale and only gives the commission to a link clicked afterwards", async () => {
    const { viewer, email } = await registeredWithCal();
    await onPageOf(viewer, bea, email);
    await viewer.visit(viaPage(bea));
    await expectBea(viewer);
    await viewer.visit(viaShare(cal));
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: bea.membershipId, affiliate: cal.affiliateId });
    // Without a registration there, a link alone never moves the sale.
    const other = await registeredWithCal();
    await other.viewer.visit(viaShare(bea));
    expect(await other.viewer.buy(fixture.a.productId)).toMatchObject({ team: cal.membershipId, affiliate: bea.affiliateId });
  });

  it("changes nothing for the registrant when somebody else sends the same e-mail on bea's page", async () => {
    const { viewer, email, id } = await registeredWithCal();
    const before = await db.formSubmission.findUniqueOrThrow({ where: { id }, include: { teamAttribution: true } });
    const stranger = browser();
    await onPageOf(stranger, bea, email);
    // Not even with a verified registration of the stranger's own.
    const second = await registeredWithCal();
    await onPageOf(second.viewer, bea, email);
    expect(await db.formSubmission.findUniqueOrThrow({ where: { id }, include: { teamAttribution: true } })).toMatchObject({ affiliateClickId: before.affiliateClickId, teamAttribution: before.teamAttribution });
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
  });

  it("answers bea's page alike for a new e-mail, one of hers and one of cal's", async () => {
    const { email } = await registeredWithCal();
    const cookies = async (address: string) => {
      const viewer = browser();
      await onPageOf(viewer, bea, address);
      return [...viewer.jar.keys()].filter((name) => name !== "celebratedeal_form_submission_line_binding").sort();
    };
    const hers = newEmail();
    const fresh = await cookies(hers);
    expect(fresh).toContain(ATTRIBUTION_COOKIE);
    expect(await cookies(hers)).toEqual(fresh);
    expect(await cookies(email)).toEqual(fresh);
  });

  it("counts from the registration, not from an older click it kept, for 30 days (recheck R-m2)", async () => {
    const { viewer, email } = await registeredWithCal();
    await viewer.visit(viaShare(bea));
    // The click already names bea, so registering again keeps that click.
    await viewer.registerInRoom("", undefined, {}, email);
    const kept = await db.affiliateClick.findFirstOrThrow({ where: { vendorId, liveId, affiliateId: bea.affiliateId }, orderBy: { createdAt: "desc" } });
    await db.affiliateClick.update({ where: { id: kept.id }, data: { createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000) } });
    await expectBea(viewer);
  });

  it("keeps the verified lead for a course of another instructor, and still completes it (recheck R-m4 1)", async () => {
    const { viewer, email } = await registeredWithCal();
    await onPageOf(viewer, bea, email);
    const { transactionId } = await viewer.buyCourse(cal.membershipId);
    const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
    expect(payment.status).toBe("paid");
    expect(payment.metadata).not.toHaveProperty("teamConversionClickId");
    expect(await split(transactionId)).toEqual([[cal.membershipId, 100_000]]);
  });

  it("books a repeated paid notice of a frozen newer registration the same way (recheck R-m4 2)", async () => {
    const { viewer, email } = await registeredWithCal();
    await onPageOf(viewer, bea, email);
    const { transactionId } = await viewer.buyCourse();
    const payment = await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } });
    expect(payment.metadata).toHaveProperty("teamConversionClickId");
    const conversion = await db.teamConversionAttribution.findUniqueOrThrow({ where: { vendorId_paymentTransactionId: { vendorId, paymentTransactionId: transactionId } } });
    await processPaymentWebhook(PaymentWebhookPayload.parse({ provider: "demo", eventType: "paid", eventId: `paid-${randomUUID()}`, vendorId, orderNumber: payment.orderNumber, grossAmountCents: payment.grossAmountCents }));
    expect(await db.teamConversionAttribution.findMany({ where: { vendorId, paymentTransactionId: transactionId } })).toEqual([conversion]);
    expect(await split(transactionId)).toEqual([[fixture.a.ownerTeamMembershipId, 80_000], [bea.membershipId, 20_000]]);
  });

  it("gives the course to the instructor, not back to the lead, when the newer registration's downline left (recheck R-m4 3)", async () => {
    const { viewer, email } = await registeredWithCal();
    await onPageOf(viewer, bea, email);
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { status: "INACTIVE", leftAt: new Date() } });
    const { transactionId } = await viewer.buyCourse();
    expect((await db.paymentTransaction.findUniqueOrThrow({ where: { id: transactionId } })).status).toBe("paid");
    expect(await split(transactionId)).toEqual([[fixture.a.ownerTeamMembershipId, 100_000]]);
    expect(await db.teamConversionAttribution.count({ where: { vendorId, paymentTransactionId: transactionId } })).toBe(0);
  });

  it("lets a funnel of one sales project ignore a newer registration of another (recheck R-m1)", async () => {
    const { viewer, email } = await registeredWithCal();
    await onPageOf(viewer, bea, email);
    const lead = await db.teamLeadAttribution.findFirstOrThrow({ where: { vendorId, promoterMembershipId: cal.membershipId }, orderBy: { attributedAt: "desc" } });
    const project = (name: string) => db.salesProject.create({ data: { vendorId, name, slug: randomUUID(), mode: "live_course", primaryFlow: "live" } });
    const [p, q] = [await project("P"), await project("Q")];
    const scope = { vendorId, cookieHeader: [...viewer.jar].map(([name, value]) => `${name}=${value}`).join("; ") };
    // Outside a funnel any project counts; inside one only the funnel's own.
    expect(await newerRegistrationEntry(scope, lead)).toMatchObject({ record: { promoterMembershipId: bea.membershipId } });
    expect(await newerRegistrationEntry(scope, lead, { projectId: p.id })).toBeNull();
    await db.live.update({ where: { id: liveId }, data: { projectId: q.id } });
    expect(await newerRegistrationEntry(scope, lead, { projectId: p.id })).toBeNull();
    expect(await newerRegistrationEntry(scope, lead, { projectId: q.id })).toMatchObject({ record: { promoterMembershipId: bea.membershipId } });
  });

  it("marks the click of the same promoter as converted (M-2)", async () => {
    const viewer = browser();
    await viewer.visit(viaPage(bea));
    const { id } = await viewer.registerInRoom(`?sourcePage=${bea.pageSlug}&ref=${bea.code}`);
    await verify(viewer, id);
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
    const clicks = await db.affiliateClick.findMany({ where: { vendorId, liveId } });
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.convertedAt).not.toBeNull();
  });

  it("stores no promoter click as the source of a downline without a promoter account (m-1)", async () => {
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { affiliateId: null } });
    const { viewer, email } = await registeredWithCal();
    expect((await onPageOf(viewer, bea)).affiliateClickId).toBeNull();
    expect((await onPageOf(viewer, bea, email)).affiliateClickId).toBeNull();
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: bea.membershipId, affiliate: null });
  });
});

describe("the newest entry with a clue keeps the affiliate commission", () => {
  const outsider = () => db.affiliate.create({ data: { vendorId, name: "外部推廣者", code: `EXT-${randomUUID().slice(0, 8)}`.toUpperCase(), commissionRateBps: 1_000 } });

  it("when bea's registrant comes back directly after another promoter's link", async () => {
    const external = await outsider();
    for (const clue of [{ referralCode: external.code }, { sourcePage: bea.pageSlug, referralCode: external.code }]) {
      const viewer = browser();
      const registration = await register(onPage(bea));
      viewer.holdRegistration(registration);
      await viewer.visit(clue);
      await viewer.visit();
      expect(await viewer.press()).toBe(bea.productId);
      expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: external.id, formSubmissionId: registration });

      // The personal link is a clue of its own, so opening it is the newest entry.
      await viewer.openWatchLink(registration);
      await viewer.visit();
      expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
    }
  });

  it("also for another downline's link, with and without the registrant's identity", async () => {
    const registrant = browser();
    registrant.holdRegistration(await register(onPage(bea)));
    await registrant.visit(viaShare(cal));
    await registrant.visit();
    expect(await registrant.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: cal.affiliateId });

    const device = browser();
    await device.openWatchLink(await register(onPage(bea)));
    await device.visit();
    await device.visit(viaShare(cal));
    await device.visit();
    expect(await device.press()).toBe(cal.productId);
    expect(await device.buy(cal.productId)).toMatchObject({ team: cal.membershipId, affiliate: cal.affiliateId });
  });

  it("but a registration made after that link is the newer entry", async () => {
    await db.product.update({ where: { id: bea.productId }, data: { inventory: 20 } });
    const external = await outsider();
    for (const clue of [{ referralCode: external.code }, { sourcePage: bea.pageSlug, referralCode: external.code }, viaShare(cal)]) {
      const viewer = browser();
      await viewer.visit(clue);
      // Registers on bea's promo page through the real form route (after cal's link: on another device),
      // verifies in this browser, then opens the room directly.
      const { id } = await (clue.shareCode ? browser() : viewer).registerInRoom("", `/p/${bea.pageSlug}`);
      await db.formSubmission.update({ where: { id }, data: { verificationStatus: "VERIFIED", verifiedAt: new Date() } });
      viewer.holdRegistration(id);
      await viewer.visit();
      expect(await viewer.press()).toBe(bea.productId);
      expect(await viewer.buy(bea.productId)).toEqual({ team: bea.membershipId, affiliate: bea.affiliateId, formSubmissionId: id });
      // Another promoter's link after that registration is the newest entry again.
      await viewer.visit({ referralCode: external.code });
      await viewer.visit();
      expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: external.id });
    }
  });

  it("decides by the server's times, and for the registration when they are equal", async () => {
    const external = await outsider();
    const boughtWithClickAt = async (offsetMs: number) => {
      const viewer = browser();
      const registration = await register(onPage(bea));
      viewer.holdRegistration(registration);
      await viewer.visit({ referralCode: external.code });
      const { attributedAt } = await db.teamLeadAttribution.findUniqueOrThrow({ where: { formSubmissionId: registration } });
      const click = await db.affiliateClick.findFirstOrThrow({ where: { vendorId, liveId, affiliateId: external.id }, orderBy: { createdAt: "desc" } });
      await db.affiliateClick.update({ where: { id: click.id }, data: { createdAt: new Date(attributedAt.getTime() + offsetMs) } });
      await viewer.visit();
      return (await viewer.buy(bea.productId)).affiliate;
    };
    expect(await boughtWithClickAt(-1)).toBe(bea.affiliateId);
    expect(await boughtWithClickAt(0)).toBe(bea.affiliateId);
    expect(await boughtWithClickAt(1)).toBe(external.id);
  });

  it("does not fall back to an older link when the registration's downline stopped counting", async () => {
    const viewer = browser();
    await viewer.visit({ referralCode: (await outsider()).code });
    viewer.holdRegistration(await register(onPage(bea)));
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: bea.pageId }, data: { isEnabled: false } });
    await viewer.visit();
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
  });

  it("also for another downline without an affiliate: nobody earns the commission, not the registration's downline", async () => {
    await db.teamMembership.update({ where: { id: cal.membershipId }, data: { affiliateId: null } });
    const viewer = browser();
    viewer.holdRegistration(await register(onPage(bea)));
    await viewer.visit(viaShare(cal));
    const entry = viewer.jar.get(ATTRIBUTION_COOKIE);
    expect(entry).toBeTruthy();
    await viewer.visit();
    expect(viewer.jar.get(ATTRIBUTION_COOKIE)).toBe(entry);
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: null });
  });

  it("when a page only embeds or prefetches a personal link instead of opening it", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    const entry = viewer.jar.get(ATTRIBUTION_COOKIE);
    const registration = await register(onPage(bea));
    const notOpened: Record<string, string>[] = [{ "sec-fetch-dest": "image" }, { "sec-fetch-dest": "iframe" }, { "sec-fetch-dest": "document", "sec-purpose": "prefetch;prerender" }];
    for (const headers of notOpened) {
      await viewer.openWatchLink(registration, undefined, headers);
      expect(viewer.jar.get(ATTRIBUTION_COOKIE)).toBe(entry);
    }
    await viewer.openWatchLink(registration, undefined, { "sec-fetch-dest": "document" });
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
  });

  it("but not once that promoter or link stopped counting", async () => {
    const external = await outsider();
    const afterwards = async (clue: Clue, stop: () => Promise<unknown>) => {
      const viewer = browser();
      viewer.holdRegistration(await register(onPage(bea)));
      await viewer.visit(clue);
      await stop();
      await viewer.visit();
      return viewer.buy(bea.productId);
    };
    const expected = { team: bea.membershipId, affiliate: bea.affiliateId };
    expect(await afterwards({ referralCode: external.code }, () => db.affiliate.update({ where: { id: external.id }, data: { isActive: false } }))).toMatchObject(expected);
    expect(await afterwards(viaShare(cal), () => db.partnerLiveShare.update({ where: { id: cal.shareId }, data: { isEnabled: false } }))).toMatchObject(expected);
  });
});

describe("a request that arrives late", () => {
  it("neither clears nor replaces the attribution of a newer entry", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(bea));
    const newest = viewer.jar.get(ATTRIBUTION_COOKIE);
    expect(newest).toBeTruthy();
    for (const send of [viewer.reset, () => viewer.visit(viaShare(cal)), () => viewer.visit({ shareCode: cal.shareCode.slice(0, 20) })]) {
      await viewer.late(60_000, send);
      expect(viewer.jar.get(ATTRIBUTION_COOKIE)).toBe(newest);
    }
    expect(await viewer.press()).toBe(bea.productId);
  });

  it("still clears an attribution older than its own entry", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    await new Promise((resolve) => setTimeout(resolve, 60));
    await viewer.late(10, viewer.reset);
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
    await viewer.visit(viaShare(cal));
    // A malformed age counts as an immediate reset.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await viewer.late(-1, viewer.reset);
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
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
    const [page, share] = [await evidence(onPage), await evidence(viaShare)];
    await db.teamMembership.update({ where: { id: bea.membershipId }, data: { status: "INACTIVE", leftAt: new Date() } });
    await page();
    await share();
  });

  it("when the page stopped sharing", async () => {
    const stopped = await evidence(onPage);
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
    const [page, share] = [await evidence(onPage), await evidence(viaShare)];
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
    await viewer.openWatchLink(await register(onPage(bea)));
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: bea.pageId }, data: { isEnabled: false } });
    await viewer.visit();
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
    expect(await viewer.press()).toBeNull();
  });

  it.each<[string, () => Promise<Clue>]>([
    ["a share code cut off by a messenger", async () => ({ shareCode: bea.shareCode.slice(0, 20) })],
    ["a promo page that stopped sharing", async () => {
      await db.partnerFunnelPageShareSetting.update({ where: { pageId: bea.pageId }, data: { isEnabled: false } });
      return onPage(bea);
    }],
  ])("%s never leaves the sale with an earlier downline", async (_name, prepare) => {
    const viewer = browser();
    await viewer.visit(viaShare(cal));
    await viewer.visit(await prepare());
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(false);
    expect(await viewer.buy(fixture.a.productId)).toMatchObject({ team: null, affiliate: null });
  });

  it("when the registration behind the cookie is not verified", async () => {
    const registration = await register(onPage(bea));
    const [linked, held] = [browser(), browser()];
    await linked.openWatchLink(registration);
    held.holdRegistration(registration);
    await db.formSubmission.update({ where: { id: registration }, data: { verificationStatus: "UNVERIFIED", verifiedAt: null } });
    for (const viewer of [linked, held]) {
      expect(await viewer.records()).toEqual({});
      expect(await viewer.press()).toBeNull();
    }
  });
});

describe("whose evidence it is", () => {
  it("forgets the previous registrant's downline when somebody else uses the browser", async () => {
    const hint = livePartnerHintCookieName(liveId)!;
    const viewer = browser();
    await viewer.openWatchLink(await register(onPage(bea)));
    expect(viewer.jar.has(hint)).toBe(true);
    // The next person's own link: registered directly.
    await viewer.openWatchLink(await register(null));
    expect(viewer.jar.has(hint)).toBe(false);
    await viewer.visit();
    expect(await viewer.press()).toBeNull();

    // Or the next person registers here, without a downline, while the hint is still there.
    await viewer.openWatchLink(await register(onPage(bea)));
    const own = await register(null);
    viewer.holdRegistration(own);
    expect(await viewer.records()).toEqual({});
    await viewer.visit();
    expect(await viewer.press()).toBeNull();
    expect(await viewer.buy(fixture.a.productId)).toEqual({ team: null, affiliate: null, formSubmissionId: own });
  });

  it("counts a click for its own live only, and not one the upline brought in", async () => {
    const viewer = browser();
    await viewer.visit(viaShare(bea));
    const elsewhere = { vendorId, liveId: fixture.a.liveId, cookieHeader: [...viewer.jar].map(([name, value]) => `${name}=${value}`).join("; ") };
    expect(await readLivePartnerRecords(elsewhere)).toEqual({});

    const upline = await db.partnerFunnelPage.findFirstOrThrow({ where: { vendorId, liveId, promoterMembershipId: fixture.a.ownerTeamMembershipId } });
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: upline.id }, data: { accessMode: "PUBLIC", tokenHash: null, isEnabled: true } });
    await viewer.visit({ sourcePage: upline.slug });
    expect(viewer.jar.has(ATTRIBUTION_COOKIE)).toBe(true);
    expect(await viewer.records()).toEqual({});
  });

  it("counts an entry reopened inside the same document once, and any other entry again", async () => {
    const clicks = () => db.affiliateClick.count({ where: { vendorId, liveId } });
    const viewer = browser();
    for (const entry of [viaShare(bea), viaPage(bea)]) {
      const before = await clicks();
      await viewer.visit(entry);
      await viewer.visit(entry, { resumed: true });
      expect(await clicks()).toBe(before + 1);
      // Opening the link again is a new visit and counts, as it always did.
      await viewer.visit(entry);
      expect(await clicks()).toBe(before + 2);
    }
    // The same downline through another page is another entry (the last one was the downline's own page).
    const before = await clicks();
    await viewer.visit(viaShare(bea), { resumed: true });
    expect(await clicks()).toBe(before + 1);
    // Another downline's click came in between: the reopened room must win the sale back.
    await viewer.visit(viaShare(cal));
    await viewer.visit(viaShare(bea), { resumed: true });
    expect(await viewer.buy(bea.productId)).toMatchObject({ team: bea.membershipId, affiliate: bea.affiliateId });
  });

  it("sets no downline cookie for a registrant the upline registered, or an unverified one", async () => {
    const viewer = browser();
    await viewer.openWatchLink(await register(null));
    await viewer.openWatchLink(await register(onPage(bea), undefined, false));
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
    const registration = await register(onPage(bea));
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
    const registration = await register(onPage(bea));
    await viewer.openWatchLink(registration);
    await db.formSubmission.delete({ where: { id: registration } });
    expect(await viewer.records()).toEqual({});
    expect(await viewer.press()).toBeNull();
  });
});

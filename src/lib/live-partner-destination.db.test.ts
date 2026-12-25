import { randomBytes, randomUUID } from "node:crypto";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTwoTenantFixture, formData, type TenantActor, type TenantData, type TwoTenantFixture } from "@/test/two-tenant-fixture";
import { withAllFeatures } from "@/test/two-tenant-fixture-extras";
import { addTenantContent, type TenantContent } from "@/test/two-tenant-fixture-content";

// A21-09: where a live-room product button leads for a viewer brought in by a
// downline. The owner is the upline; the support member is the direct downline
// with a public page copied from the owner's template and a Live share link.
// Only the session boundary of the save action is synthetic.
const runtime = vi.hoisted(() => ({ actor: null as unknown }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/csrf", () => ({
  assertServerActionSecurity: vi.fn(async () => undefined),
  assertServerActionOrigin: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const current = () => runtime.actor as TenantActor;
  return {
    ...await importOriginal<typeof import("@/lib/auth")>(),
    requireAuth: async () => ({ user: current().user, member: current().member, vendor: current().vendor, session: { id: "synthetic-session" }, isPlatformAdmin: false }),
    requireVendor: async () => current().vendor,
  };
});

import { savePartnerPageAction } from "@/app/actions/team-funnel-partner-actions";
import { createInteractionBearer, hashInteractionBearer } from "@/lib/live-interaction";
import { resolveFlashSaleQuote } from "@/lib/live-flash-sale";
import { resolveLivePartnerDestination } from "@/lib/live-partner-destination";
import type { LivePartnerClue } from "@/lib/live-partner-entry";
import { hashTeamFunnelLiveShareCode } from "@/lib/team-funnel-live-sharing";

const db = new PrismaClient();
const PARTNER_URL = "https://partner.example.test/course";
let fixture: TwoTenantFixture;
let a: Tenant;
let b: Tenant;

type Tenant = TenantData & {
  c: TenantContent;
  ownProductId: string;
  pageId: string;
  pageSlug: string;
  slotId: string;
  shareCode: string;
};

const createProduct = (vendorId: string, data: Partial<Prisma.ProductUncheckedCreateInput> = {}) => db.product.create({
  data: { vendorId, name: "下線自己的商品", slug: randomUUID(), priceCents: 700, inventory: 5, fulfillmentTypeConfirmed: true, fulfillmentType: "physical", ...data },
});

async function prepare(tenant: TenantData, label: string): Promise<Tenant> {
  const c = await addTenantContent(db, tenant, label);
  const vendorId = tenant.vendor.id;
  await db.product.update({ where: { id: tenant.productId }, data: { fulfillmentTypeConfirmed: true, fulfillmentType: "physical" } });
  await db.liveProduct.create({ data: { vendorId, liveId: c.team.liveId, productId: tenant.productId } });
  const shareCode = `tls1.${randomBytes(32).toString("base64url")}`;
  await db.partnerLiveShare.update({ where: { id: c.team.liveShareId }, data: { tokenHash: hashTeamFunnelLiveShareCode(shareCode) } });
  const pageSlug = `downline-${randomUUID()}`;
  const page = await db.partnerFunnelPage.create({
    data: {
      vendorId, teamId: tenant.teamId, templateVersionId: c.team.versionId, liveId: c.team.liveId, slug: pageSlug,
      promoterMembershipId: tenant.supportTeamMembershipId, contentOwnerMembershipId: tenant.ownerTeamMembershipId,
      headline: "下線標題", ctaLabel: "立即報名",
      sharing: { create: { accessMode: "PUBLIC", isEnabled: true } },
    },
  });
  const slot = await db.teamFunnelTemplateProductSlot.findFirstOrThrow({ where: { templateVersionId: c.team.versionId } });
  return { ...tenant, c, ownProductId: (await createProduct(vendorId)).id, pageId: page.id, pageSlug, slotId: slot.id, shareCode };
}

const setOverride = (tenant: Tenant, data: { productId?: string | null; overrideUrl?: string | null }, slotId = tenant.slotId) => db.partnerProductSlotOverride.create({
  data: { vendorId: tenant.vendor.id, pageId: tenant.pageId, productSlotId: slotId, ...data },
});

const none: LivePartnerClue = { sourcePageSlug: null, liveShareCode: null, referralCode: null };
const viaPage = (tenant: Tenant): LivePartnerClue => ({ ...none, sourcePageSlug: tenant.pageSlug });
const viaShare = (tenant: Tenant): LivePartnerClue => ({ ...none, liveShareCode: tenant.shareCode });
const entries = [["promo page", viaPage], ["live share link", viaShare]] as const;
const destination = (entry: LivePartnerClue, target: Partial<{ vendorId: string; liveId: string; productId: string }> = {}) =>
  resolveLivePartnerDestination({ vendorId: a.vendor.id, liveId: a.c.team.liveId, productId: a.productId, cookieHeader: null, ...entry, ...target });

beforeEach(async () => {
  fixture = await createTwoTenantFixture(db);
  a = await prepare(fixture.a, "A");
  b = await prepare(fixture.b, "B");
});
afterEach(async () => fixture?.cleanup());
afterAll(async () => db.$disconnect());

describe.each(entries)("downline destination through the %s", (_name, enter) => {
  it("leads to the downline's own external link or platform product", async () => {
    const override = await setOverride(a, { overrideUrl: PARTNER_URL });
    expect(await destination(enter(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });

    await db.partnerProductSlotOverride.update({ where: { id: override.id }, data: { overrideUrl: null, productId: a.ownProductId } });
    expect(await destination(enter(a))).toEqual({ kind: "platform", productId: a.ownProductId });
  });

  it("keeps the upline's destination when the downline set nothing", async () => {
    expect(await destination(enter(a))).toBeNull();
    // Set on another slot only: the pressed product still has no setting.
    const other = await db.teamFunnelTemplateProductSlot.create({
      data: { vendorId: a.vendor.id, templateVersionId: a.c.team.versionId, productId: a.ownProductId, slotKey: "consultation", displayOrder: 1 },
    });
    await setOverride(a, { overrideUrl: PARTNER_URL }, other.id);
    expect(await destination(enter(a))).toBeNull();
  });

  it.each<[string, { overrideUrl?: string }, Prisma.ProductUncheckedUpdateInput]>([
    ["the link is unsafe", { overrideUrl: "javascript:alert(1)" }, {}],
    ["the product was deactivated", {}, { isActive: false }],
    ["the product is sold out", {}, { inventory: 0 }],
    ["the product cannot be delivered yet", {}, { fulfillmentType: "digital" }],
    ["the product is a course while the vendor's courses are closed", {}, { commerceDomain: "course" }],
  ])("keeps the upline's destination when %s", async (_reason, override, product) => {
    if (Object.keys(product).length) await db.product.update({ where: { id: a.ownProductId }, data: product });
    await db.vendor.update({ where: { id: a.vendor.id }, data: { betaFeatureGrants: [] } });
    await setOverride(a, override.overrideUrl ? override : { productId: a.ownProductId });
    expect(await destination(enter(a))).toBeNull();
  });

  it("uses the valid setting with the lowest displayOrder when several slots sell the same product", async () => {
    const slot = (slotKey: string, displayOrder: number) => db.teamFunnelTemplateProductSlot.create({
      data: { vendorId: a.vendor.id, templateVersionId: a.c.team.versionId, productId: a.productId, slotKey, displayOrder },
    });
    const [last, middle] = [await slot("consultation", 5), await slot("join_member", 2)];
    await setOverride(a, { overrideUrl: "https://last.example.test/" }, last.id);
    const middleOverride = await setOverride(a, { overrideUrl: "https://middle.example.test/" }, middle.id);
    const first = await setOverride(a, { overrideUrl: "ftp://unsafe.example.test/" });
    expect(await destination(enter(a))).toEqual({ kind: "external", url: "https://middle.example.test/", partnerName: expect.any(String) });

    await db.partnerProductSlotOverride.update({ where: { id: first.id }, data: { overrideUrl: PARTNER_URL } });
    expect(await destination(enter(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });
    await db.partnerProductSlotOverride.deleteMany({ where: { id: { in: [first.id, middleOverride.id] } } });
    expect(await destination(enter(a))).toEqual({ kind: "external", url: "https://last.example.test/", partnerName: expect.any(String) });
  });

  it("answers only for a product of this live and this vendor", async () => {
    await setOverride(a, { overrideUrl: PARTNER_URL });
    await setOverride(b, { overrideUrl: "https://other-vendor.example.test/" });
    // Another vendor's page or share code, another vendor's live, a product not in the live.
    expect(await destination(enter(b))).toBeNull();
    expect(await destination(enter(a), { vendorId: b.vendor.id, liveId: b.c.team.liveId, productId: b.productId })).toBeNull();
    expect(await destination(enter(a), { liveId: b.c.team.liveId })).toBeNull();
    expect(await destination(enter(a), { productId: a.ownProductId })).toBeNull();
    // Another live of the same vendor that sells the same product.
    await db.liveProduct.create({ data: { vendorId: a.vendor.id, liveId: a.liveId, productId: a.productId } });
    expect(await destination(enter(a), { liveId: a.liveId })).toBeNull();
  });

  it("does not follow a page of another team in the same vendor", async () => {
    await setOverride(a, { overrideUrl: PARTNER_URL });
    const otherTeam = await db.salesTeam.create({ data: { vendorId: a.vendor.id, name: "Other team", slug: randomUUID() } });
    await db.live.update({ where: { id: a.c.team.liveId }, data: { teamId: otherTeam.id, seminarOwnerMembershipId: null } });
    expect(await destination(enter(a))).toBeNull();
  });

  it("stops for a deactivated downline, a suspended vendor and an ended live without replay", async () => {
    await setOverride(a, { overrideUrl: PARTNER_URL });
    const live = { id: a.c.team.liveId };
    await db.live.update({ where: live, data: { status: "ended", replayEnabled: false } });
    expect(await destination(enter(a))).toBeNull();
    await db.live.update({ where: live, data: { replayEnabled: true } });
    expect(await destination(enter(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });

    await db.vendor.update({ where: { id: a.vendor.id }, data: { suspendedAt: new Date(), suspendedReason: "合成" } });
    expect(await destination(enter(a))).toBeNull();
    await db.vendor.update({ where: { id: a.vendor.id }, data: { suspendedAt: null, suspendedReason: null } });

    await db.teamMembership.update({ where: { id: a.supportTeamMembershipId }, data: { status: "INACTIVE", leftAt: new Date() } });
    expect(await destination(enter(a))).toBeNull();
  });
});

describe("downline destination: entry evidence", () => {
  beforeEach(async () => {
    await setOverride(a, { overrideUrl: PARTNER_URL });
  });

  it("is never used for a viewer who did not come through a downline", async () => {
    expect(await destination(none)).toBeNull();
    expect(await destination({ ...none, referralCode: "ANY" })).toBeNull();
  });

  it("stops when the page is no longer openly shared", async () => {
    const setting = { where: { pageId: a.pageId } };
    for (const data of [{ isEnabled: false }, { accessMode: "TOKEN_REQUIRED" as const, isEnabled: true, tokenHash: randomUUID() }, { accessMode: "PUBLIC" as const, tokenHash: null, expiresAt: new Date(Date.now() - 1_000) }]) {
      await db.partnerFunnelPageShareSetting.update({ ...setting, data });
      expect(await destination(viaPage(a))).toBeNull();
    }
  });

  it("stops when the share code was revoked, replaced or expired, even with a valid page beside it", async () => {
    const share = { where: { id: a.c.team.liveShareId } };
    const both = { ...viaShare(a), sourcePageSlug: a.pageSlug };
    expect(await destination(both)).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });
    await db.partnerLiveShare.update({ ...share, data: { isEnabled: false } });
    expect(await destination(both)).toBeNull();
    await db.partnerLiveShare.update({ ...share, data: { isEnabled: true, expiresAt: new Date(Date.now() - 1_000) } });
    expect(await destination(both)).toBeNull();
    await db.partnerLiveShare.update({ ...share, data: { expiresAt: null, tokenHash: randomUUID() } });
    expect(await destination(both)).toBeNull();
  });

  it("follows the member the sale is credited to, never the page owner beside another member's code", async () => {
    const code = `REF${randomUUID().slice(0, 8).toUpperCase()}`;
    await db.teamMembership.update({ where: { id: a.ownerTeamMembershipId }, data: { affiliateId: a.affiliateId } });
    await db.affiliate.update({ where: { id: a.affiliateId }, data: { isActive: true, code } });
    expect(await destination({ ...viaPage(a), referralCode: code })).toBeNull();
    // That member's own public page for this live decides, as it does for a share link.
    await db.partnerFunnelPageShareSetting.update({ where: { pageId: a.c.team.sourcePageId }, data: { accessMode: "PUBLIC", tokenHash: null, isEnabled: true } });
    await db.partnerProductSlotOverride.create({ data: { vendorId: a.vendor.id, pageId: a.c.team.sourcePageId, productSlotId: a.slotId, overrideUrl: "https://credited.example.test/" } });
    expect(await destination({ ...viaPage(a), referralCode: code })).toEqual({ kind: "external", url: "https://credited.example.test/", partnerName: expect.any(String) });
    expect(await destination({ ...viaPage(a), referralCode: "UNKNOWN" })).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });
  });

  it("chooses among several pages of the same downline: the page entered, else the shared version of this live", async () => {
    const extra = async (liveId: string, versionNumber: number, overrideUrl: string) => {
      const { id: templateVersionId } = await newVersion(versionNumber);
      const { id: productSlotId } = await db.teamFunnelTemplateProductSlot.create({ data: { vendorId: a.vendor.id, templateVersionId, productId: a.productId, slotKey: "main_product", displayOrder: 0 } });
      return db.partnerFunnelPage.create({ data: {
      vendorId: a.vendor.id, teamId: a.teamId, templateVersionId, liveId, slug: `extra-${randomUUID()}`,
      promoterMembershipId: a.supportTeamMembershipId, contentOwnerMembershipId: a.ownerTeamMembershipId, headline: "另一頁", ctaLabel: "報名",
      sharing: { create: { accessMode: "PUBLIC", isEnabled: true } },
      productOverrides: { create: { productSlotId, overrideUrl } },
      } });
    };
    // Both are newer than the first page.
    const newer = await extra(a.c.team.liveId, 2, "https://newer-version.example.test/");
    await extra(a.liveId, 3, "https://other-live.example.test/");
    expect(await destination(viaPage(a))).toMatchObject({ url: PARTNER_URL });
    expect(await destination({ ...none, sourcePageSlug: newer.slug })).toMatchObject({ url: "https://newer-version.example.test/" });
    expect(await destination(viaShare(a))).toMatchObject({ url: PARTNER_URL });
    // The entered page is final, also when it sets nothing itself.
    await db.partnerProductSlotOverride.deleteMany({ where: { pageId: a.pageId } });
    expect(await destination(viaPage(a))).toBeNull();
    // A share link names no page of the downline: another page of this live may answer, never one of another live.
    expect(await destination(viaShare(a))).toMatchObject({ url: "https://newer-version.example.test/" });
    await db.partnerFunnelPage.delete({ where: { id: newer.id } });
    expect(await destination(viaShare(a))).toBeNull();
  });

  it("answers only for a product shown in this live, although its slot has a setting", async () => {
    expect(await destination(viaPage(a))).toMatchObject({ url: PARTNER_URL });
    await db.liveProduct.deleteMany({ where: { liveId: a.c.team.liveId, productId: a.productId } });
    expect(await destination(viaPage(a))).toBeNull();
    expect(await destination(viaShare(a))).toBeNull();
  });

  it("names the partner of an external link as the promo page does", async () => {
    const { vendorMember } = await db.teamMembership.findUniqueOrThrow({ where: { id: a.supportTeamMembershipId }, select: { vendorMember: { select: { user: { select: { name: true } } } } } });
    expect(await destination(viaShare(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: vendorMember.user.name });
  });

  it("never takes another member's setting", async () => {
    await db.partnerFunnelPage.update({ where: { id: a.pageId }, data: { promoterMembershipId: a.ownerTeamMembershipId, templateVersionId: (await newVersion()).id } });
    expect(await destination(viaShare(a))).toBeNull();
  });
});

describe("downline destination: prices and locks", () => {
  it("does not carry the live flash price over to the downline's product", async () => {
    await setOverride(a, { productId: a.ownProductId });
    const run = await db.liveInteractionRun.create({ data: {
      vendorId: a.vendor.id, liveId: a.c.team.liveId, source: "manual", eventType: "flash_sale", title: "Sale",
      startsAt: new Date(Date.now() - 1_000), endsAt: new Date(Date.now() + 60_000),
      configuration: { kind: "flash_sale", durationSec: 60, productId: a.productId, salePriceCents: 500, originalPriceCents: 1_000, stockLimit: 1 },
    } });
    const bearer = createInteractionBearer();
    await db.liveInteractionResponse.create({ data: {
      vendorId: a.vendor.id, liveId: a.c.team.liveId, runId: run.id, productId: a.productId, eventType: "flash_sale",
      participantHash: randomUUID(), value: "buy", claimTokenHash: hashInteractionBearer(bearer), expiresAt: run.endsAt,
    } });
    const target = await destination(viaPage(a));
    if (target?.kind !== "platform") throw new Error("expected the downline's platform product");
    const quote = (productId: string) => db.$transaction((tx) => resolveFlashSaleQuote(tx, bearer, { vendorId: a.vendor.id, productId }));
    expect(await quote(a.productId)).not.toBeNull();
    expect(await quote(target.productId)).toBeNull();
  });

  it("lets a downline change product links on a template version that locked them, and keeps the other locks", async () => {
    await db.teamFunnelTemplateFieldLock.createMany({ data: (["PRODUCT_SLOTS", "HEADLINE"] as const).map((field) => ({
      vendorId: a.vendor.id, templateVersionId: a.c.team.versionId, field, lockedByMemberId: a.actors.owner.member.id,
    })) });
    runtime.actor = withAllFeatures(a.actors.support);
    const save = (url: string) => savePartnerPageAction({ status: "idle", message: "" }, formData({
      teamId: a.teamId, pageId: a.pageId, headline: "想改的標題", subheadline: "", body: "", ctaLabel: "加入", ctaUrl: "", product_main_product: "", url_main_product: url,
    }));
    expect(await save(PARTNER_URL)).toMatchObject({ status: "success" });
    expect(await destination(viaPage(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });
    expect((await db.partnerFunnelPage.findUniqueOrThrow({ where: { id: a.pageId } })).headline).toBe("下線標題");
    // The stored lock itself is not rewritten.
    expect(await db.teamFunnelTemplateFieldLock.count({ where: { templateVersionId: a.c.team.versionId } })).toBe(2);
    expect(await save("javascript:alert(1)")).toMatchObject({ status: "error" });
    expect(await destination(viaPage(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });
  });

  it("saves a page whose other slots stay empty, and clears a setting back to the upline's destination", async () => {
    await db.teamFunnelTemplateProductSlot.create({
      data: { vendorId: a.vendor.id, templateVersionId: a.c.team.versionId, productId: a.ownProductId, slotKey: "consultation", displayOrder: 1 },
    });
    // Another member's override of the same slot must survive the clearing.
    const others = await db.partnerProductSlotOverride.create({
      data: { vendorId: a.vendor.id, pageId: a.c.team.sourcePageId, productSlotId: a.slotId, overrideUrl: "https://upline.example.test/" },
    });
    runtime.actor = withAllFeatures(a.actors.support);
    const save = (url: string) => savePartnerPageAction({ status: "idle", message: "" }, formData({
      teamId: a.teamId, pageId: a.pageId, headline: "標題", ctaLabel: "加入", product_main_product: "", url_main_product: url, product_consultation: "", url_consultation: "",
    }));
    expect(await save(PARTNER_URL)).toMatchObject({ status: "success" });
    expect(await destination(viaPage(a))).toEqual({ kind: "external", url: PARTNER_URL, partnerName: expect.any(String) });
    expect(await save("")).toMatchObject({ status: "success" });
    expect(await destination(viaPage(a))).toBeNull();
    expect(await db.partnerProductSlotOverride.findMany({ where: { vendorId: a.vendor.id }, select: { id: true } })).toEqual([{ id: others.id }]);
  });
});

function newVersion(version = 2) {
  return db.teamFunnelTemplateVersion.create({
    data: {
      vendorId: a.vendor.id, teamId: a.teamId, templateId: a.c.team.templateId, version, headline: "v2", ctaLabel: "立即報名",
      contentOwnerMembershipId: a.ownerTeamMembershipId, createdByMemberId: a.actors.owner.member.id,
    },
  });
}

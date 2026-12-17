import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import { issueBuyerSupportGrant } from "@/lib/buyer-support-access";
import { CHECKOUT_ADMISSION_COOKIE } from "@/lib/checkout-admission";
import { createCommerceOrderForCheckout, reconcileCommerceOrderPaymentTransition } from "@/lib/commerce-orders";
import { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { PaymentWebhookPayload, processPaymentWebhook } from "@/lib/payment-webhooks";
import { issuePostPurchaseCheckoutToken } from "@/lib/post-purchase-upsell";
import { protectProductDeliveryConfig, validateProductDeliveryDraft } from "@/lib/product-delivery";
import { POST as admitCheckout } from "./admission/route";
import { POST as checkout } from "./route";

// F1 (money-audit 2026-12-16): a verified live registration in sales project P
// must not block a later non-Funnel checkout of a product outside P.
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
// The paid webhook runs for real; only outbound mail and e-invoicing are isolated.
vi.mock("@/lib/commerce-order-email", () => ({ ensureCommerceOrderPaidDelivery: vi.fn() }));
vi.mock("@/lib/taiwan-electronic-invoice", () => ({ reconcileElectronicInvoiceAfterPayment: vi.fn() }));

const ORIGIN = "http://127.0.0.1:31029";
const vendors: string[] = [];
const users: string[] = [];
const buyer = { name: "合成買家", email: "registration-scope@example.test", phone: "0912345678" };
const shipping = { recipientName: buyer.name, phone: buyer.phone, countryCode: "TW", postalCode: "100",
  administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" };

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", "synthetic-registration-project-db-secret-over-32-bytes");
  vi.stubEnv("PAYMENT_PROVIDER", "demo");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
});
afterEach(async () => {
  vi.restoreAllMocks();
  const db = getDb();
  const vendorId = { in: vendors.splice(0) };
  // Restrictive grant, commission and team foreign keys require child-first cleanup of this fixture only.
  await db.postPurchaseCredit.deleteMany({ where: { vendorId } });
  await db.courseCommissionLedgerEntry.deleteMany({ where: { vendorId } });
  await db.courseCommissionAllocation.deleteMany({ where: { vendorId } });
  await db.teamConversionAttribution.deleteMany({ where: { vendorId } });
  await db.teamLeadAttribution.deleteMany({ where: { vendorId } });
  // A course product restricts its F membership; release it before the team rows go.
  await db.product.updateMany({ where: { vendorId, courseContentOwnerMembershipId: { not: null } },
    data: { courseContentOwnerMembershipId: null, coursePromoterShareBps: null } });
  await db.teamMembership.deleteMany({ where: { vendorId } });
  await db.vendor.deleteMany({ where: { id: vendorId } });
  await db.user.deleteMany({ where: { id: { in: users.splice(0) } } });
  vi.unstubAllEnvs();
});

function post(path: string, body: unknown, cookie: string) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-celebratedeal-client": "web", cookie },
    body: JSON.stringify(body),
  });
}

async function fixture() {
  const db = getDb();
  const suffix = randomUUID();
  const vendor = await db.vendor.create({ data: { name: "Registration scope fixture", slug: `reg-scope-${suffix}`, email: `${suffix}@example.test` } });
  vendors.push(vendor.id);
  const project = await db.salesProject.create({ data: { vendorId: vendor.id, name: "專案 P", slug: `project-${suffix}`, mode: "live_course", primaryFlow: "live" } });
  const form = await db.registrationForm.create({ data: { vendorId: vendor.id, projectId: project.id, name: "報名表", slug: `form-${suffix}`, headline: "報名", fields: [] } });
  const live = await db.live.create({ data: { vendorId: vendor.id, projectId: project.id, formId: form.id, title: "專案直播", slug: `live-${suffix}`, scheduledAt: new Date(), status: "live" } });
  const submission = await db.formSubmission.create({ data: { formId: form.id, liveId: live.id, name: buyer.name, email: buyer.email,
    verificationStatus: "VERIFIED", verifiedAt: new Date() } });
  const product = async (name: string, inProject: boolean) => {
    const created = await db.product.create({ data: { vendorId: vendor.id, name, slug: `${name}-${randomUUID()}`,
      priceCents: 1_000, inventory: 5, fulfillmentTypeConfirmed: true } });
    if (inProject) await db.salesProjectProduct.create({ data: { vendorId: vendor.id, projectId: project.id, productId: created.id } });
    return created;
  };
  const registrationCookie = `${FORM_SUBMISSION_CHAT_SESSION_COOKIE}=${createFormSubmissionChatSessionToken({ submissionId: submission.id })}`;
  return { db, vendor, project, live, submission, product, registrationCookie };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function buy(f: Fixture, input: { productId: string; cookie: string; orderBumpProductId?: string; postPurchaseToken?: string; physical?: boolean }) {
  const admission = await admitCheckout(post("/api/payments/checkout/admission", {
    vendorId: f.vendor.id, productId: input.productId, ...(input.postPurchaseToken ? { postPurchaseToken: input.postPurchaseToken } : {}),
  }, input.cookie));
  expect(admission.status).toBe(200);
  const authorized = await admission.json() as { admissionToken: string; idempotencyKey: string };
  const session = admission.cookies.get(CHECKOUT_ADMISSION_COOKIE)!;
  const response = await checkout(post("/api/payments/checkout", {
    vendorId: f.vendor.id, productId: input.productId, admissionToken: authorized.admissionToken, idempotencyKey: authorized.idempotencyKey,
    buyer, ...(input.physical === false ? {} : { shipping }),
    ...(input.orderBumpProductId ? { orderBump: { productId: input.orderBumpProductId } } : {}),
    ...(input.postPurchaseToken ? { postPurchaseToken: input.postPurchaseToken } : {}),
  }, `${session.name}=${session.value}; ${input.cookie}`));
  const body = await response.json() as { transactionId?: string };
  const payment = body.transactionId
    ? await f.db.paymentTransaction.findUniqueOrThrow({ where: { id: body.transactionId }, include: { primaryCommerceOrder: { include: { items: true } } } })
    : null;
  return { status: response.status, payment };
}

describe("non-Funnel checkout with a verified live registration in a sales project", () => {
  it("checks out a product outside the registration's project without booking it under that project", async () => {
    const f = await fixture();
    const outside = await f.product("outside", false);

    const { status, payment } = await buy(f, { productId: outside.id, cookie: f.registrationCookie });

    expect(status).toBe(200);
    expect(payment?.primaryCommerceOrder).toMatchObject({ vendorId: f.vendor.id, projectId: null, status: "pending_payment", totalAmountCents: 1_000 });
    // Registration attribution is kept: the live may sell products outside its project (LiveProduct is not project-bound),
    // and team lead attribution reads the same registration.
    expect(payment?.metadata).toMatchObject({ formSubmissionId: f.submission.id, sourceLiveId: f.live.id });
  });

  it("still books a product inside the registration's project under that project", async () => {
    const f = await fixture();
    const inside = await f.product("inside", true);

    const { status, payment } = await buy(f, { productId: inside.id, cookie: f.registrationCookie });

    expect(status).toBe(200);
    expect(payment?.primaryCommerceOrder).toMatchObject({ vendorId: f.vendor.id, projectId: f.project.id });
    expect(payment?.metadata).toMatchObject({ formSubmissionId: f.submission.id, sourceLiveId: f.live.id });
  });

  it("books the order outside the project when only the order bump is outside it", async () => {
    const f = await fixture();
    const inside = await f.product("inside", true);
    const bump = await f.product("bump-outside", false);

    const { status, payment } = await buy(f, { productId: inside.id, orderBumpProductId: bump.id, cookie: f.registrationCookie });

    expect(status).toBe(200);
    expect(payment?.grossAmountCents).toBe(2_000);
    expect(payment?.primaryCommerceOrder?.projectId).toBeNull();
    expect(payment?.primaryCommerceOrder?.items.map(item => item.productId).sort()).toEqual([inside.id, bump.id].sort());
    expect(payment?.metadata).toMatchObject({ formSubmissionId: f.submission.id, sourceLiveId: f.live.id });
  });

  it("ignores another vendor's registration and its project", async () => {
    const f = await fixture();
    const inside = await f.product("inside", true);
    const other = await fixture();

    const { status, payment } = await buy(f, { productId: inside.id, cookie: other.registrationCookie });

    expect(status).toBe(200);
    expect(payment?.primaryCommerceOrder?.projectId).toBeNull();
    expect(payment?.metadata).not.toHaveProperty("formSubmissionId");
    expect(payment?.metadata).not.toHaveProperty("sourceLiveId");
  });

  it("lets a registered buyer take a post-purchase upsell whose target is outside the project", async () => {
    const f = await fixture();
    const target = await f.product("upsell-target", false);
    await f.db.product.update({ where: { id: target.id }, data: { priceCents: 20_000, fulfillmentType: "digital" } });
    const allowlist = await f.db.vendorDeliveryUrlAllowlist.create({ data: { vendorId: f.vendor.id, hostname: "delivery.example.test",
      pathPrefix: "/upgrade", allowQuery: false, status: "active" } });
    const configId = randomUUID();
    const delivery = { fulfillmentType: "digital" as const, deliveryKind: "digital_link" as const, status: "active" as const,
      title: "Digital upgrade", destinationUrl: "https://delivery.example.test/upgrade", destinationHostname: "delivery.example.test",
      destinationPathPrefix: "/upgrade", instructions: "Synthetic access" };
    await f.db.productDeliveryConfig.create({ data: { id: configId, vendorId: f.vendor.id, productId: target.id,
      fulfillmentType: "digital", deliveryKind: "digital_link", status: "active", title: delivery.title,
      allowlistId: allowlist.id, ...protectProductDeliveryConfig(delivery, { vendorId: f.vendor.id, productId: target.id, configId, revision: 1 }) } });
    const source = await f.product("upsell-source", true);
    await f.db.product.update({ where: { id: source.id }, data: { priceCents: 10_000, upsellProductId: target.id, upsellDiscountCents: 500 } });
    // The paid source order of the project product, as an earlier checkout would have created it.
    let sourceOrderId = "";
    const sourcePayment = await createReservedPaymentTransaction({ vendorId: f.vendor.id, productId: source.id,
      expectedProductRevision: (await f.db.product.findUniqueOrThrow({ where: { id: source.id } })).revision, checkoutIdempotencyKey: randomUUID(),
      transactionData: { vendorId: f.vendor.id, providerName: "demo", orderNumber: `REG-SCOPE-${randomUUID()}`, grossAmountCents: 10_000,
        netAmountCents: 10_000, currency: "TWD", status: "pending", metadata: { productId: source.id, synthetic: true } },
      createCommerceOrder: async (tx, created) => {
        const order = await createCommerceOrderForCheckout(tx, { vendorId: f.vendor.id, productId: source.id, projectId: f.project.id,
          orderNumber: created.orderNumber!, checkoutIdempotencyKey: randomUUID(), paymentTransactionId: created.id,
          totalAmountCents: 10_000, currency: "TWD", buyer, shipping });
        sourceOrderId = order.id;
      } });
    await f.db.$transaction(tx => reconcileCommerceOrderPaymentTransition(tx, { vendorId: f.vendor.id,
      paymentTransactionId: sourcePayment.id, transition: "paid", eventIdentity: randomUUID() }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    const support = await issueBuyerSupportGrant(f.db, { vendorId: f.vendor.id, orderId: sourceOrderId, request: new Request(`${ORIGIN}/synthetic`) });
    const grant = await f.db.buyerSupportOrderGrant.findUniqueOrThrow({ where: { vendorId_orderId: { vendorId: f.vendor.id, orderId: sourceOrderId } } });
    const postPurchaseToken = issuePostPurchaseCheckoutToken({ grantId: grant.id, orderId: sourceOrderId, vendorId: f.vendor.id,
      sourceProductId: source.id, productId: target.id, kind: "upsell", amountCents: 9_500 });

    const { status, payment } = await buy(f, { productId: target.id, postPurchaseToken, physical: false,
      cookie: `${support.name}=${support.value}; ${f.registrationCookie}` });

    expect(status).toBe(200);
    expect(payment?.primaryCommerceOrder).toMatchObject({ vendorId: f.vendor.id, projectId: null, status: "pending_payment" });
    expect(payment?.primaryCommerceOrder?.items.map(item => item.productId)).toEqual([target.id]);
    expect(payment?.metadata).toMatchObject({ formSubmissionId: f.submission.id, sourceLiveId: f.live.id });
    expect(await f.db.postPurchaseCredit.count({ where: { vendorId: f.vendor.id, sourceOrderId, targetOrderId: payment?.primaryCommerceOrder?.id } })).toBe(1);
  });
});

/** Two instructors (F1, F2) and a promoter (G) in one sales team of the fixture's vendor. */
async function teamFixture(f: Fixture) {
  const suffix = randomUUID();
  await f.db.vendor.update({ where: { id: f.vendor.id }, data: { betaFeatureGrants: ["courses"] } });
  const team = await f.db.salesTeam.create({ data: { vendorId: f.vendor.id, name: "合成團隊", slug: `team-${suffix}` } });
  const member = async (role: string) => {
    const user = await f.db.user.create({ data: { name: `${role} ${suffix}`, email: `${role}-${suffix}@example.test`, passwordHash: "synthetic" } });
    users.push(user.id);
    const vendorMember = await f.db.vendorMember.create({ data: { vendorId: f.vendor.id, userId: user.id } });
    return f.db.teamMembership.create({ data: { vendorId: f.vendor.id, teamId: team.id, vendorMemberId: vendorMember.id } });
  };
  const f1 = await member("f1");
  const f2 = await member("f2");
  const g = await member("g");
  // G's team page for F1's webinar registered this buyer: the registration is F1's team lead.
  const lead = await f.db.teamLeadAttribution.create({ data: { vendorId: f.vendor.id, teamId: team.id, formSubmissionId: f.submission.id,
    leaderMembershipId: f1.id, promoterMembershipId: g.id, contentOwnerMembershipId: f1.id, source: "REFERRAL" } });
  const course = async (owner: { id: string }) => {
    const product = await f.db.product.create({ data: { vendorId: f.vendor.id, name: "合成課程", slug: `course-${randomUUID()}`,
      priceCents: 10_000, inventory: 5, fulfillmentTypeConfirmed: true, commerceDomain: "course", fulfillmentType: "course",
      courseContentOwnerMembershipId: owner.id, coursePromoterShareBps: 2_000, coursePolicyVersion: 1 } });
    const delivery = validateProductDeliveryDraft({ fulfillmentType: "course", isActive: true, title: "合成課程入口",
      destinationUrl: `https://delivery.example.test/course/${product.id}`, instructions: "付款後從學員中心進入。", hostConfirmed: true })!;
    const allowlist = await f.db.vendorDeliveryUrlAllowlist.create({ data: { vendorId: f.vendor.id, hostname: delivery.destinationHostname!,
      pathPrefix: delivery.destinationPathPrefix!, allowQuery: false, status: "active" } });
    const configId = randomUUID();
    await f.db.productDeliveryConfig.create({ data: { id: configId, vendorId: f.vendor.id, productId: product.id, allowlistId: allowlist.id,
      revision: 1, status: "active", fulfillmentType: "course", deliveryKind: delivery.deliveryKind, title: delivery.title,
      ...protectProductDeliveryConfig(delivery, { vendorId: f.vendor.id, productId: product.id, configId, revision: 1 }), activatedAt: new Date() } });
    return product;
  };
  return { f1, f2, g, lead, course };
}

async function paid(f: Fixture, payment: { orderNumber: string | null; grossAmountCents: number }) {
  await processPaymentWebhook(PaymentWebhookPayload.parse({ provider: "demo", eventType: "paid", eventId: `paid-${randomUUID()}`,
    vendorId: f.vendor.id, orderNumber: payment.orderNumber, grossAmountCents: payment.grossAmountCents }));
}

describe("registration team lead through checkout and the paid webhook (review M1)", () => {
  it("pays a course by another instructor without the registration's team lead, so the paid webhook settles it", async () => {
    const f = await fixture();
    const team = await teamFixture(f);
    // Outside project P and taught by F2, not the team lead's F1.
    const course = await team.course(team.f2);

    const { status, payment } = await buy(f, { productId: course.id, cookie: f.registrationCookie, physical: false });

    expect(status).toBe(200);
    // The buyer is charged; the paid event must settle instead of rolling back on the course split's F check.
    await expect(paid(f, payment!)).resolves.toBeUndefined();
    const settled = await f.db.paymentTransaction.findUniqueOrThrow({ where: { id: payment!.id }, include: { primaryCommerceOrder: true } });
    expect(settled.status).toBe("paid");
    expect(settled.primaryCommerceOrder?.status).toBe("paid");
    expect(payment?.metadata).toMatchObject({ sourceLiveId: f.live.id, coursePolicySnapshot: { contentOwnerMembershipId: team.f2.id } });
    expect(payment?.metadata).not.toHaveProperty("formSubmissionId");
    expect(await f.db.teamConversionAttribution.count({ where: { vendorId: f.vendor.id, paymentTransactionId: payment!.id } })).toBe(0);
    // A direct F purchase: the whole split goes to the course's own F2, nothing to F1 or G.
    const allocations = await f.db.courseCommissionAllocation.findMany({ where: { vendorId: f.vendor.id, paymentTransactionId: payment!.id } });
    expect(allocations.map(a => [a.recipientMembershipId, a.amountCents, a.teamConversionAttributionId])).toEqual([[team.f2.id, 10_000, null]]);
  });

  it("keeps the registration's team lead for a course by the same instructor and splits it with the promoter", async () => {
    const f = await fixture();
    const team = await teamFixture(f);
    const course = await team.course(team.f1);

    const { status, payment } = await buy(f, { productId: course.id, cookie: f.registrationCookie, physical: false });

    expect(status).toBe(200);
    expect(payment?.metadata).toMatchObject({ formSubmissionId: f.submission.id, sourceLiveId: f.live.id });
    await paid(f, payment!);
    const settled = await f.db.paymentTransaction.findUniqueOrThrow({ where: { id: payment!.id } });
    expect(settled.status).toBe("paid");
    const conversion = await f.db.teamConversionAttribution.findUniqueOrThrow({
      where: { vendorId_paymentTransactionId: { vendorId: f.vendor.id, paymentTransactionId: payment!.id } } });
    expect(conversion).toMatchObject({ leadAttributionId: team.lead.id, contentOwnerMembershipId: team.f1.id, promoterMembershipId: team.g.id });
    const allocations = await f.db.courseCommissionAllocation.findMany({ where: { vendorId: f.vendor.id, paymentTransactionId: payment!.id },
      orderBy: { amountCents: "desc" } });
    expect(allocations.map(a => [a.recipientMembershipId, a.amountCents, a.teamConversionAttributionId])).toEqual([
      [team.f1.id, 8_000, conversion.id], [team.g.id, 2_000, conversion.id]]);
  });
});

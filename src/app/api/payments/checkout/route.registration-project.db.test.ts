import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import { issueBuyerSupportGrant } from "@/lib/buyer-support-access";
import { CHECKOUT_ADMISSION_COOKIE } from "@/lib/checkout-admission";
import { createCommerceOrderForCheckout, reconcileCommerceOrderPaymentTransition } from "@/lib/commerce-orders";
import { createFormSubmissionChatSessionToken, FORM_SUBMISSION_CHAT_SESSION_COOKIE } from "@/lib/form-submission-chat-session";
import { createReservedPaymentTransaction } from "@/lib/inventory-reservations";
import { issuePostPurchaseCheckoutToken } from "@/lib/post-purchase-upsell";
import { protectProductDeliveryConfig } from "@/lib/product-delivery";
import { POST as admitCheckout } from "./admission/route";
import { POST as checkout } from "./route";

// F1 (money-audit 2026-12-16): a verified live registration in sales project P
// must not block a later non-Funnel checkout of a product outside P.
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));

const ORIGIN = "http://127.0.0.1:31029";
const vendors: string[] = [];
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
  const vendorId = { in: vendors.splice(0) };
  // Restrictive grant foreign keys require child-first cleanup of this fixture only.
  await getDb().postPurchaseCredit.deleteMany({ where: { vendorId } });
  await getDb().vendor.deleteMany({ where: { id: vendorId } });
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
    expect(await f.db.postPurchaseCredit.count({ where: { vendorId: f.vendor.id, sourceOrderId, targetOrderId: payment?.primaryCommerceOrder?.id } })).toBe(1);
  });
});

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";

// A6 (R-09) against PostgreSQL with the real session lookup, requireAuth and
// requireFinanceAdmin: only cookies, redirects and cache revalidation are
// synthetic. Every account, vendor, order and payment row is synthetic.
const state = vi.hoisted(() => ({ token: "", payUniRefund: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (name === "__Host-celebrate_session" && state.token ? { value: state.token } : undefined),
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => { throw new Error(`redirect:${url}`); },
  notFound: (): never => { throw new Error("not_found"); },
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/cache")>()),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="csrf-synthetic" /> }));
// The PayUni provider call is synthetic; the action, guard and redirects are real.
vi.mock("@/lib/payuni-refund-execution", () => ({ executePayUniRefund: state.payUniRefund }));

import AdminBillingRefundsPage from "./page";
import { refundPaymentTransactionAction } from "@/app/actions";
import AdminSupportHandoffDetailPage from "@/app/admin/support-cases/[id]/page";
import {
  listPendingRefunds,
  parseRefundSearchParams,
  PENDING_REFUND_OVERDUE_MS,
  REFUND_SEARCH_PAGE_SIZE,
  searchRefundableTransactions,
} from "@/lib/admin-refund-search";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const created = { vendorIds: [] as string[], userIds: [] as string[] };

async function settle(promise: Promise<unknown>) {
  try {
    return { value: await promise, error: undefined as string | undefined };
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

async function createUser(label: string, options: { platformRole?: string; mfa?: boolean } = {}) {
  const user = await getDb().user.create({
    data: {
      name: `A6 ${label}`,
      email: `a6-${label}-${randomUUID()}@example.test`,
      passwordHash: "synthetic-only",
      platformRole: options.platformRole ?? "none",
      ...(options.mfa === false ? {} : { mfaFactor: { create: { secretEncrypted: "synthetic-not-decrypted" } } }),
    },
  });
  created.userIds.push(user.id);
  return user;
}

async function createVendor(label: string) {
  const suffix = randomUUID();
  const vendor = await getDb().vendor.create({
    data: { name: `A6 ${label}`, slug: `a6-${label}-${suffix}`, email: `a6-vendor-${suffix}@example.test`, passwordHash: "synthetic-only" },
  });
  created.vendorIds.push(vendor.id);
  return vendor;
}

async function signIn(userId: string, vendorId: string | null) {
  const token = randomBytes(32).toString("base64url");
  await getDb().userSession.create({
    data: {
      userId,
      vendorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      mfaVerifiedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * MINUTE),
    },
  });
  state.token = token;
}

function unique(prefix: string) {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

async function createPayment(vendorId: string, occurredAt: Date, status = "paid", options: { providerName?: string; withoutOrderNumber?: boolean } = {}) {
  return getDb().paymentTransaction.create({
    data: {
      vendorId,
      providerName: options.providerName ?? "payuni",
      providerTradeNo: unique("TRADE"),
      orderNumber: options.withoutOrderNumber ? null : unique("CD-A6"),
      grossAmountCents: 10_000,
      netAmountCents: 10_000,
      status,
      occurredAt,
    },
  });
}

async function createTenant(label: string) {
  const db = getDb();
  const vendor = await createVendor(label);
  const owner = await createUser(`${label}-owner`);
  const accountant = await createUser(`${label}-accountant`);
  const ownerMember = await db.vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner" } });
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: accountant.id, role: "accountant" } });
  return { vendor, owner, accountant, ownerMember };
}

async function createSupportCase(vendorId: string, paymentId: string, createdByMemberId: string) {
  const db = getDb();
  const order = await db.commerceOrder.create({
    data: {
      vendorId,
      orderNumber: unique("CO-A6"),
      checkoutIdempotencyKey: randomUUID(),
      checkoutIdentityHash: randomBytes(32).toString("base64url"),
      primaryPaymentTransactionId: paymentId,
      status: "paid",
      paidAmountCents: 10_000,
      paidAt: new Date(),
      subtotalAmountCents: 10_000,
      totalAmountCents: 10_000,
      buyerEncryptedEnvelope: "synthetic-not-real-pii",
      buyerMaskedName: "合成買家",
      buyerMaskedEmail: "s***@example.test",
    },
  });
  return db.supportCase.create({
    data: {
      vendorId,
      orderId: order.id,
      caseNumber: `SC-20261205-${randomBytes(4).toString("hex").toUpperCase()}`,
      intakeKey: randomUUID(),
      category: "refund",
      priority: "p2",
      createdByMemberId,
      responseDueAt: new Date(Date.now() + DAY),
    },
  });
}

async function createPendingRefund(vendorId: string, paymentTransactionId: string, createdAt: Date) {
  return getDb().refundRecord.create({
    data: { vendorId, paymentTransactionId, monthKey: "2026-12", refundAmountCents: 4_000, status: "pending", createdAt, processedAt: createdAt },
  });
}

async function renderPage(query: Record<string, string>) {
  return renderToStaticMarkup(await AdminBillingRefundsPage({ searchParams: Promise.resolve(query) }));
}

let tenantA: Awaited<ReturnType<typeof createTenant>>;
let tenantB: Awaited<ReturnType<typeof createTenant>>;
/** Tenant A's payments, newest first: one every 1.5 days, 36 rows over 52 days. */
let paymentsA: Awaited<ReturnType<typeof createPayment>>[];

beforeEach(async () => {
  state.token = "";
  state.payUniRefund.mockReset();
  tenantA = await createTenant("a");
  tenantB = await createTenant("b");
  const now = Date.now();
  paymentsA = [];
  for (let index = 0; index < 36; index += 1) {
    paymentsA.push(await createPayment(tenantA.vendor.id, new Date(now - index * 1.5 * DAY - MINUTE)));
  }
});

afterEach(async () => {
  const db = getDb();
  await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: created.userIds } }, { vendorId: { in: created.vendorIds } }] } });
  await db.supportRefundHandoff.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.supportCase.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.commerceOrder.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.refundRecord.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.paymentTransaction.deleteMany({ where: { vendorId: { in: created.vendorIds } } });
  await db.userSession.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.vendorMember.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.userMfaFactor.deleteMany({ where: { userId: { in: created.userIds } } });
  await db.user.deleteMany({ where: { id: { in: created.userIds.splice(0) } } });
  await db.vendor.deleteMany({ where: { id: { in: created.vendorIds.splice(0) } } });
});

afterAll(async () => {
  await getDb().$disconnect();
});

describe("A6 refund search read model (PostgreSQL)", { timeout: 30_000 }, () => {
  it("finds the 20th newest payment and one 40+ days old by order number, with no date limit", async () => {
    const twentieth = paymentsA[19];
    const fortyDaysOld = paymentsA.find((payment) => Date.now() - payment.occurredAt.getTime() > 40 * DAY)!;
    expect(fortyDaysOld).toBeDefined();
    // The dashboard's quick list only shows the newest 10 within 7 days; both are outside it.
    expect(Date.now() - twentieth.occurredAt.getTime()).toBeGreaterThan(8 * DAY);

    for (const target of [twentieth, fortyDaysOld]) {
      const result = await searchRefundableTransactions(getDb(), parseRefundSearchParams({ q: target.orderNumber! }));
      expect(result.items.map((item) => item.id)).toEqual([target.id]);
      expect(result.items[0]).toMatchObject({ grossAmountCents: 10_000, refundedAmountCents: 0, status: "paid", vendor: { name: tenantA.vendor.name } });
    }
    // A lower-case copy of a generated order number still matches.
    const lower = await searchRefundableTransactions(getDb(), parseRefundSearchParams({ q: fortyDaysOld.orderNumber!.toLowerCase() }));
    expect(lower.items.map((item) => item.id)).toEqual([fortyDaysOld.id]);
  });

  it("finds a payment by provider trade number and by support case number", async () => {
    const target = paymentsA[27];
    const byTrade = await searchRefundableTransactions(getDb(), parseRefundSearchParams({ q: target.providerTradeNo! }));
    expect(byTrade.items.map((item) => item.id)).toEqual([target.id]);

    const supportCase = await createSupportCase(tenantA.vendor.id, target.id, tenantA.ownerMember.id);
    const byCase = await searchRefundableTransactions(getDb(), parseRefundSearchParams({ q: supportCase.caseNumber }));
    expect(byCase.items.map((item) => item.id)).toEqual([target.id]);
  });

  it("pages a vendor's payments newest first with a stable id tie-break, without a date limit", async () => {
    const filters = parseRefundSearchParams({ vendor: tenantA.vendor.id });
    const first = await searchRefundableTransactions(getDb(), filters);
    const second = await searchRefundableTransactions(getDb(), { ...filters, page: 2 });
    expect(first.total).toBe(36);
    expect(first.pageCount).toBe(2);
    expect(first.items).toHaveLength(REFUND_SEARCH_PAGE_SIZE);
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(paymentsA.map((payment) => payment.id));
    // A page past the end shows the last page instead of an empty list.
    expect((await searchRefundableTransactions(getDb(), { ...filters, page: 99 })).page).toBe(2);
  });

  it("applies the optional status, vendor and Taipei date filters", async () => {
    const refunded = await createPayment(tenantB.vendor.id, new Date("2026-03-10T15:30:00Z"), "refunded"); // 2026-03-10 23:30 Taipei
    const vendorB = parseRefundSearchParams({ vendor: tenantB.vendor.id });
    expect((await searchRefundableTransactions(getDb(), { ...vendorB, status: "paid" })).items).toEqual([]);
    expect((await searchRefundableTransactions(getDb(), { ...vendorB, status: "refunded" })).items.map((item) => item.id)).toEqual([refunded.id]);
    expect((await searchRefundableTransactions(getDb(), parseRefundSearchParams({ vendor: tenantB.vendor.id, from: "2026-03-10", to: "2026-03-10" }))).items.map((item) => item.id)).toEqual([refunded.id]);
    expect((await searchRefundableTransactions(getDb(), parseRefundSearchParams({ vendor: tenantB.vendor.id, from: "2026-03-11" }))).items).toEqual([]);
    // Searching tenant A's order number inside vendor B finds nothing.
    expect((await searchRefundableTransactions(getDb(), parseRefundSearchParams({ q: paymentsA[0].orderNumber!, vendor: tenantB.vendor.id }))).items).toEqual([]);
  });

  it("lists every pending refund oldest first regardless of age, marking the overdue ones", async () => {
    const now = new Date();
    const ancient = await createPendingRefund(tenantA.vendor.id, paymentsA[30].id, new Date(now.getTime() - 50 * DAY));
    const yesterday = await createPendingRefund(tenantB.vendor.id, (await createPayment(tenantB.vendor.id, new Date(now.getTime() - 2 * DAY), "paid")).id, new Date(now.getTime() - PENDING_REFUND_OVERDUE_MS - MINUTE));
    const recent = await createPendingRefund(tenantA.vendor.id, paymentsA[1].id, new Date(now.getTime() - 60 * MINUTE));
    // A processed refund is not "in progress".
    await getDb().refundRecord.create({ data: { vendorId: tenantA.vendor.id, paymentTransactionId: paymentsA[2].id, monthKey: "2026-12", refundAmountCents: 1_000 } });

    const list = await listPendingRefunds(getDb(), 1, now);
    const mine = list.items.filter((item) => [ancient.id, yesterday.id, recent.id].includes(item.id));
    expect(mine.map((item) => [item.id, item.overdue])).toEqual([[ancient.id, true], [yesterday.id, true], [recent.id, false]]);
    expect(mine[0]).toMatchObject({ vendor: { name: tenantA.vendor.name }, paymentTransaction: { id: paymentsA[30].id } });

    const payment = await searchRefundableTransactions(getDb(), parseRefundSearchParams({ q: paymentsA[30].orderNumber! }));
    expect(payment.items[0]._count.refunds).toBe(1);
  });
});

describe("A6 refund page guard (PostgreSQL)", { timeout: 30_000 }, () => {
  it("renders the search result and the pending list for a platform finance admin with MFA", async () => {
    const admin = await createUser("platform-admin", { platformRole: "platform_admin" });
    await createPendingRefund(tenantA.vendor.id, paymentsA[33].id, new Date(Date.now() - 45 * DAY));
    await signIn(admin.id, null);

    const html = await renderPage({ q: paymentsA[19].orderNumber! });
    expect(html).toContain(`data-testid="refund-search-row-${paymentsA[19].id}"`);
    expect(html).not.toContain(`data-testid="refund-search-row-${paymentsA[18].id}"`);
    expect(html).toContain(`/admin/billing/refund-reconciliation/${paymentsA[33].id}`);
    expect(html).toContain('data-overdue="true"');
  });

  it("sends a platform admin without a confirmed MFA factor to /mfa/setup", async () => {
    const admin = await createUser("platform-admin-no-mfa", { platformRole: "platform_admin", mfa: false });
    await signIn(admin.id, null);
    expect((await settle(renderPage({ q: paymentsA[0].orderNumber! }))).error).toMatch(/^redirect:\/mfa\/setup/u);
  });

  it("sends an ordinary signed-in user to /dashboard", async () => {
    const user = await createUser("ordinary");
    await signIn(user.id, null);
    expect((await settle(renderPage({ q: paymentsA[0].orderNumber! }))).error).toBe("redirect:/dashboard");
  });

  it.each(["owner", "accountant"] as const)(
    "sends a %s of vendor B to /dashboard, whether searching B's or A's payments",
    async (role) => {
      const paymentB = await createPayment(tenantB.vendor.id, new Date(Date.now() - 3 * DAY));
      await signIn(tenantB[role].id, tenantB.vendor.id);
      for (const q of [paymentsA[0].orderNumber!, paymentB.orderNumber!]) {
        expect((await settle(renderPage({ q }))).error).toBe("redirect:/dashboard");
      }
    },
  );
});

function refundForm(entries: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

async function paymentSnapshot(id: string) {
  const db = getDb();
  const [payment, refunds] = await Promise.all([
    db.paymentTransaction.findUniqueOrThrow({ where: { id }, select: { status: true, refundedAmountCents: true, refundedAt: true } }),
    db.refundRecord.count({ where: { paymentTransactionId: id } }),
  ]);
  return { payment, refunds };
}

describe("A6 refund action returns to the page it was posted from (PostgreSQL)", { timeout: 30_000 }, () => {
  let adminId: string;
  beforeEach(async () => {
    adminId = (await createUser("platform-admin-action", { platformRole: "platform_admin" })).id;
  });

  it("renders the refund form on the search page with the search page as its return path", async () => {
    await signIn(adminId, null);
    const target = paymentsA[19];
    const html = await renderPage({ q: target.orderNumber! });
    expect(html).toContain(`data-testid="billing-refund-${target.id}"`);
    expect(html).toContain(`name="id" value="${target.id}"`);
    expect(html).toContain(`name="returnTo" value="/admin/billing/refunds?q=${target.orderNumber}"`);
    // The form never carries an amount from the server or a settlement month.
    expect(html).not.toContain('name="monthKey"');

    // Result codes the action appends are shown; unknown codes are ignored.
    expect(await renderPage({ q: target.orderNumber!, error: "refund" })).toContain('data-testid="refund-search-error"');
    for (const error of ["__proto__", "constructor", "other"]) {
      expect(await renderPage({ q: target.orderNumber!, error })).not.toContain('data-testid="refund-search-error"');
    }
  });

  it("returns to the search page after a completed, ambiguous or rejected refund", async () => {
    await signIn(adminId, null);
    const target = paymentsA[19];
    const returnTo = `/admin/billing/refunds?q=${target.orderNumber}`;

    state.payUniRefund.mockResolvedValueOnce({ disposition: "completed" });
    expect((await settle(refundPaymentTransactionAction(refundForm({ id: target.id, refundAmount: "40", reason: "合成退款", returnTo })))).error)
      .toBe(`redirect:${returnTo}&result=refunded`);
    expect(state.payUniRefund).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transactionId: target.id, refundAmountCents: 4_000 }));

    state.payUniRefund.mockResolvedValueOnce({ disposition: "provider_result_ambiguous" });
    expect((await settle(refundPaymentTransactionAction(refundForm({ id: target.id, refundAmount: "40", returnTo: `${returnTo}&error=refund` })))).error)
      .toBe(`redirect:${returnTo}&error=refund_reconciliation_required`);

    expect((await settle(refundPaymentTransactionAction(refundForm({ id: target.id, refundAmount: "1e3", returnTo })))).error)
      .toBe(`redirect:${returnTo}&error=refund`);
    expect(state.payUniRefund).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an external URL", "https://evil.example/admin/billing/refunds"],
    ["a protocol-relative URL", "//evil.example/admin/billing/refunds"],
    ["a backslash host", "/\\evil.example"],
    ["a page outside the allowlist", "/admin/billing/settlements"],
    ["a path that normalizes elsewhere", "/admin/billing/refunds/../../../settings"],
    ["a missing value", undefined],
  ])("returns to the dashboard when returnTo is %s", async (_label, returnTo) => {
    await signIn(adminId, null);
    const target = paymentsA[3];
    const entries = { id: target.id, refundAmount: "40", ...(returnTo === undefined ? {} : { returnTo }) };

    state.payUniRefund.mockResolvedValueOnce({ disposition: "completed" });
    expect((await settle(refundPaymentTransactionAction(refundForm(entries)))).error).toBe("redirect:/admin/billing/dashboard?result=refunded");
    state.payUniRefund.mockResolvedValueOnce({ disposition: "provider_result_ambiguous" });
    expect((await settle(refundPaymentTransactionAction(refundForm(entries)))).error).toBe("redirect:/admin/billing/dashboard?error=refund_reconciliation_required");
  });

  it("sends a stale step-up back through MFA to the validated return path only", async () => {
    const admin = await createUser("platform-admin-stale", { platformRole: "platform_admin" });
    const token = randomBytes(32).toString("base64url");
    await getDb().userSession.create({
      data: { userId: admin.id, tokenHash: createHash("sha256").update(token).digest("hex"), mfaVerifiedAt: new Date(Date.now() - 16 * MINUTE), expiresAt: new Date(Date.now() + 60 * MINUTE) },
    });
    state.token = token;
    const target = paymentsA[5];
    const before = await paymentSnapshot(target.id);
    const returnTo = `/admin/billing/refunds?q=${target.orderNumber}`;

    expect((await settle(refundPaymentTransactionAction(refundForm({ id: target.id, refundAmount: "40", returnTo })))).error)
      .toBe(`redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(returnTo)}`);
    expect((await settle(refundPaymentTransactionAction(refundForm({ id: target.id, refundAmount: "40", returnTo: "https://evil.example/" })))).error)
      .toBe(`redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent("/admin/billing/dashboard")}`);
    expect(state.payUniRefund).not.toHaveBeenCalled();
    expect(await paymentSnapshot(target.id)).toEqual(before);
  });

  it.each(["owner", "accountant"] as const)(
    "two-tenant negative: a %s of vendor B cannot refund A's or B's payment from the search page",
    async (role) => {
      const paymentB = await createPayment(tenantB.vendor.id, new Date(Date.now() - 2 * DAY));
      await signIn(tenantB[role].id, tenantB.vendor.id);
      for (const target of [paymentsA[19], paymentB]) {
        const before = await paymentSnapshot(target.id);
        expect((await settle(refundPaymentTransactionAction(refundForm({ id: target.id, refundAmount: "40", returnTo: `/admin/billing/refunds?q=${target.orderNumber}` })))).error)
          .toBe("redirect:/dashboard");
        expect(await paymentSnapshot(target.id)).toEqual(before);
      }
      expect(state.payUniRefund).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["with", false],
    ["without", true],
  ] as const)("links a support refund handoff by case number to exactly its payment (payment %s an order number)", async (_label, withoutOrderNumber) => {
    await signIn(adminId, null);
    const target = withoutOrderNumber
      ? await createPayment(tenantA.vendor.id, new Date(Date.now() - 41 * DAY), "paid", { withoutOrderNumber: true })
      : paymentsA[24];
    const supportCase = await createSupportCase(tenantA.vendor.id, target.id, tenantA.ownerMember.id);
    const handoff = await getDb().supportRefundHandoff.create({
      data: {
        vendorId: tenantA.vendor.id,
        supportCaseId: supportCase.id,
        orderId: supportCase.orderId,
        paymentTransactionId: target.id,
        requestedByMemberId: tenantA.ownerMember.id,
        requestedAmountCents: 4_000,
        // Envelope-shaped synthetic value; it does not decrypt, so the page shows the "unavailable" note.
        reasonEncryptedEnvelope: `v1.${"A".repeat(16)}.${"B".repeat(22)}.synthetic`,
      },
    });

    const html = renderToStaticMarkup(await AdminSupportHandoffDetailPage({ params: Promise.resolve({ id: handoff.id }) }));
    expect(html).toContain(`href="/admin/billing/refunds?q=${supportCase.caseNumber}"`);

    // Following the link lands on exactly this payment, with its refund form.
    const page = await renderPage({ q: supportCase.caseNumber });
    expect(page.match(/data-testid="refund-search-row-/gu)).toHaveLength(1);
    expect(page).toContain(`data-testid="refund-search-row-${target.id}"`);
    expect(page).toContain(`data-testid="billing-refund-${target.id}"`);
  });

  it("books a non-PayUni refund locally and returns to the search page with result=refunded", async () => {
    await signIn(adminId, null);
    const demo = await createPayment(tenantB.vendor.id, new Date(Date.now() - 33 * DAY), "paid", { providerName: "demo" });
    const returnTo = `/admin/billing/refunds?q=${demo.orderNumber}&page=1`;

    expect((await settle(refundPaymentTransactionAction(refundForm({ id: demo.id, refundAmount: "40", reason: "合成退款", returnTo })))).error)
      .toBe(`redirect:${returnTo}&result=refunded`);
    expect(state.payUniRefund).not.toHaveBeenCalled();
    expect(await paymentSnapshot(demo.id)).toMatchObject({ payment: { status: "partially_refunded", refundedAmountCents: 4_000 }, refunds: 1 });

    // More than the remaining amount is rejected on the same page, and nothing changes.
    expect((await settle(refundPaymentTransactionAction(refundForm({ id: demo.id, refundAmount: "1000", returnTo })))).error)
      .toBe(`redirect:${returnTo}&error=refund`);
    expect(await paymentSnapshot(demo.id)).toMatchObject({ payment: { refundedAmountCents: 4_000 }, refunds: 1 });
  });

  it("returns refund_provider_unsupported to the search page where non-PayUni refunds are off (production)", async () => {
    await signIn(adminId, null);
    const demo = await createPayment(tenantB.vendor.id, new Date(Date.now() - 12 * DAY), "paid", { providerName: "demo" });
    const before = await paymentSnapshot(demo.id);
    const returnTo = `/admin/billing/refunds?q=${demo.orderNumber}`;
    vi.stubEnv("VERCEL_ENV", "production");
    try {
      expect((await settle(refundPaymentTransactionAction(refundForm({ id: demo.id, refundAmount: "40", returnTo })))).error)
        .toBe(`redirect:${returnTo}&error=refund_provider_unsupported`);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await paymentSnapshot(demo.id)).toEqual(before);
    expect(state.payUniRefund).not.toHaveBeenCalled();
  });
});


describe("A6 refund page filters (PostgreSQL)", { timeout: 30_000 }, () => {
  it("does not search on a date range alone and says what to add (review MINOR-2)", async () => {
    const admin = await createUser("platform-admin-dates", { platformRole: "platform_admin" });
    await signIn(admin.id, null);
    const html = await renderPage({ from: "2026-01-01", to: "2026-12-31" });
    expect(html).toContain('data-testid="refund-search-date-only"');
    expect(html).toContain("日期篩選請搭配編號、商家或狀態");
    expect(html).not.toContain('data-testid="refund-search-row-');
    expect((await searchRefundableTransactions(getDb(), parseRefundSearchParams({ from: "2026-01-01" }))).searched).toBe(false);

    // With a vendor, the same range searches.
    const withVendor = await renderPage({ vendor: tenantA.vendor.id, from: "2020-01-01" });
    expect(withVendor).toContain(`data-testid="refund-search-row-${paymentsA[0].id}"`);
  });

  it("keeps a vendor id from the URL that is not in the list as the selected option (review NIT-1)", async () => {
    const admin = await createUser("platform-admin-vendor", { platformRole: "platform_admin" });
    await signIn(admin.id, null);
    const html = await renderPage({ vendor: "vendor-not-listed" });
    expect(html).toMatch(/<option value="vendor-not-listed"[^>]*selected=""[^>]*>已篩選商家 ID：vendor-not-listed<\/option>/u);
    expect(html).toContain('data-testid="refund-search-empty"');

    const listed = await renderPage({ vendor: tenantA.vendor.id });
    expect(listed).not.toContain('data-testid="refund-search-vendor-unlisted"');
  });
});

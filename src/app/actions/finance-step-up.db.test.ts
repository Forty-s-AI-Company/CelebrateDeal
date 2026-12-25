import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";

// A9-a against PostgreSQL with the real session lookup, requireAuth,
// requireFinanceAdmin and recent-MFA step-up: only cookies, redirects, CSRF,
// cache revalidation and the PayUni refund executor are synthetic. Every
// account, vendor and payment row below is synthetic test data.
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
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/cache")>()),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("@/lib/csrf", () => ({ assertServerActionSecurity: vi.fn(async () => undefined) }));
vi.mock("@/lib/payuni-refund-execution", () => ({ executePayUniRefund: state.payUniRefund }));

import { markPayoutBatchExportedAction, refundPaymentTransactionAction } from "@/app/actions";
import { applyBetaPlanAction, endBetaPlanAction } from "@/app/actions/beta-plan-actions";
import { updateVendorBetaFeatureGrantsAction } from "@/app/actions/vendor-beta-feature-actions";
import { planPayoutTransfer } from "@/lib/payout-transfer-file";
import { GET as payoutCsvGet } from "@/app/admin/billing/payouts/[id]/csv/route";

const created = { vendorIds: [] as string[], userIds: [] as string[], batchIds: [] as string[] };
const MINUTE = 60_000;

function verify(nextPath: string) {
  return `redirect:/mfa/verify?reason=step_up&next=${encodeURIComponent(nextPath)}`;
}

function form(entries: Record<string, string | string[]>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) {
    for (const item of Array.isArray(value) ? value : [value]) data.append(key, item);
  }
  return data;
}

async function settle(promise: Promise<unknown>) {
  try {
    return { value: await promise, error: undefined as string | undefined };
  } catch (error) {
    return { value: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

async function createUser(label: string, platformRole = "none") {
  const user = await getDb().user.create({
    data: {
      name: `A9a ${label}`,
      email: `a9a-${label}-${randomUUID()}@example.test`,
      passwordHash: "synthetic-only",
      platformRole,
      // Every actor here has a confirmed factor, so only the step-up age decides.
      mfaFactor: { create: { secretEncrypted: "synthetic-not-decrypted" } },
    },
  });
  created.userIds.push(user.id);
  return user;
}

async function createVendor(label: string) {
  const suffix = randomUUID();
  const vendor = await getDb().vendor.create({
    data: { name: `A9a ${label}`, slug: `a9a-${label}-${suffix}`, email: `a9a-vendor-${suffix}@example.test` },
  });
  created.vendorIds.push(vendor.id);
  return vendor;
}

/** Signs in with a session whose MFA step-up happened `ageMs` ago (negative = clock ahead). */
async function signIn(userId: string, vendorId: string | null, ageMs: number) {
  const token = randomBytes(32).toString("base64url");
  await getDb().userSession.create({
    data: {
      userId,
      vendorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      mfaVerifiedAt: new Date(Date.now() - ageMs),
      expiresAt: new Date(Date.now() + 60 * MINUTE),
    },
  });
  state.token = token;
}

type Tenant = Awaited<ReturnType<typeof createTenant>>;

async function createTenant(label: string) {
  const db = getDb();
  const vendor = await createVendor(label);
  const owner = await createUser(`${label}-owner`);
  const accountant = await createUser(`${label}-accountant`);
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner" } });
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: accountant.id, role: "accountant" } });
  // Amounts come from this server row only; the form never carries a price.
  const payment = await db.paymentTransaction.create({
    data: {
      vendorId: vendor.id,
      providerName: "payuni",
      providerTradeNo: `a9a-${label}-${randomUUID()}`,
      orderNumber: `A9A-${label}-${randomUUID().slice(0, 8)}`,
      grossAmountCents: 10_000,
      netAmountCents: 10_000,
      status: "paid",
    },
  });
  return { vendor, owner, accountant, payment };
}

async function createDraftBatch() {
  const batch = await getDb().payoutBatch.create({
    data: { batchNumber: `A9A-${randomUUID()}`, batchDate: new Date(), status: "draft" },
  });
  created.batchIds.push(batch.id);
  return batch;
}

async function snapshot(tenant: Tenant) {
  const db = getDb();
  const [vendor, payment, refunds, subscriptions, usageLimit] = await Promise.all([
    db.vendor.findUniqueOrThrow({ where: { id: tenant.vendor.id }, select: { betaFeatureGrants: true, enabledFeatureModules: true } }),
    db.paymentTransaction.findUniqueOrThrow({ where: { id: tenant.payment.id }, select: { status: true, refundedAmountCents: true, refundedAt: true } }),
    db.refundRecord.count({ where: { paymentTransactionId: tenant.payment.id } }),
    db.vendorSubscription.findMany({ where: { vendorId: tenant.vendor.id } }),
    db.vendorUsageLimit.findUnique({ where: { vendorId: tenant.vendor.id } }),
  ]);
  return { vendor, payment, refunds, subscriptions, usageLimit };
}

async function auditCount(actions: string[]) {
  return getDb().auditLog.count({ where: { action: { in: actions }, OR: [{ actorId: { in: created.userIds } }, { vendorId: { in: created.vendorIds } }, { targetId: { in: created.batchIds } }] } });
}

let tenantA: Tenant;
let tenantB: Tenant;
let platformAdminId: string;

beforeEach(async () => {
  state.token = "";
  state.payUniRefund.mockReset();
  tenantA = await createTenant("a");
  tenantB = await createTenant("b");
  platformAdminId = (await createUser("platform-admin", "platform_admin")).id;
});

afterEach(async () => {
  const db = getDb();
  await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: created.userIds } }, { vendorId: { in: created.vendorIds } }, { targetId: { in: created.batchIds } }] } });
  await db.payoutBatch.deleteMany({ where: { id: { in: created.batchIds.splice(0) } } });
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

// Each case signs in and runs four real guarded entries against PostgreSQL;
// allow for a busy runner rather than the 5s unit-test default.
describe("A9-a finance step-up with real sessions (PostgreSQL)", () => {
  describe("platform admin, by age of the last MFA verification", () => {
    it.each([
      ["16 minutes ago", 16 * MINUTE],
      ["15.5 minutes ago", 15.5 * MINUTE],
      ["90 seconds in the future (beyond the 60s clock skew)", -90_000],
    ])("a step-up from %s is redirected and nothing is written, refunded or exported", async (_label, ageMs) => {
      await signIn(platformAdminId, null, ageMs);
      const batch = await createDraftBatch();
      const beforeA = await snapshot(tenantA);
      const beforeB = await snapshot(tenantB);

      expect((await settle(updateVendorBetaFeatureGrantsAction(form({ vendorId: tenantB.vendor.id, grants: ["courses"] })))).error)
        .toBe(verify("/admin/vendor-features"));
      expect((await settle(applyBetaPlanAction(form({ vendorId: tenantB.vendor.id })))).error).toBe(verify("/admin/vendor-features"));
      expect((await settle(endBetaPlanAction(form({ vendorId: tenantB.vendor.id, reason: "合成" })))).error).toBe(verify("/admin/vendor-features"));
      expect((await settle(refundPaymentTransactionAction(form({ id: tenantA.payment.id, refundAmount: "40", reason: "合成退款" })))).error)
        .toBe(verify("/admin/billing/dashboard"));
      expect((await settle(markPayoutBatchExportedAction(form({ id: batch.id })))).error)
        .toBe(verify("/admin/billing/payouts"));
      expect((await settle(payoutCsvGet(new Request("https://app.invalid/csv"), { params: Promise.resolve({ id: batch.id }) }))).error)
        .toBe(verify("/admin/billing/payouts"));

      expect(await snapshot(tenantA)).toEqual(beforeA);
      expect(await snapshot(tenantB)).toEqual(beforeB);
      expect(state.payUniRefund).not.toHaveBeenCalled();
      expect((await getDb().payoutBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("draft");
      expect(await auditCount(["update_vendor_beta_feature_grants", "apply_beta_plan", "end_beta_plan", "export_payout_batch", "download_payout_csv"])).toBe(0);
    });

    it.each([
      ["14 minutes ago", 14 * MINUTE],
      ["30 seconds in the future (inside the 60s clock skew)", -30_000],
    ])("a step-up from %s performs the platform operation", async (_label, ageMs) => {
      await signIn(platformAdminId, null, ageMs);
      const batch = await createDraftBatch();

      expect((await settle(updateVendorBetaFeatureGrantsAction(form({ vendorId: tenantB.vendor.id, grants: ["courses"] })))).error)
        .toMatch(/^redirect:\/admin\/vendor-features\?saved=1/u);
      expect((await getDb().vendor.findUniqueOrThrow({ where: { id: tenantB.vendor.id } })).betaFeatureGrants).toEqual(["courses"]);
      // Only the vendor named by the platform operator changed.
      expect((await getDb().vendor.findUniqueOrThrow({ where: { id: tenantA.vendor.id } })).betaFeatureGrants).toEqual([]);

      // A21-05: the closed-beta plan, applied and ended for the named vendor only.
      const card = `&vendor=${tenantB.vendor.id}#vendor-plan-${tenantB.vendor.id}`;
      expect((await settle(applyBetaPlanAction(form({ vendorId: tenantB.vendor.id })))).error).toBe(`redirect:/admin/vendor-features?plan=applied${card}`);
      expect((await settle(applyBetaPlanAction(form({ vendorId: tenantB.vendor.id })))).error).toBe(`redirect:/admin/vendor-features?plan=already_applied${card}`);
      expect((await snapshot(tenantB)).usageLimit).toMatchObject({ streamMinutesLimit: 90_000 });
      expect((await snapshot(tenantA)).subscriptions).toEqual([]);
      expect((await settle(endBetaPlanAction(form({ vendorId: tenantB.vendor.id, reason: " " })))).error).toBe("redirect:/admin/vendor-features?planError=reason_required");
      expect((await settle(endBetaPlanAction(form({ vendorId: tenantA.vendor.id, reason: "合成" })))).error).toMatch(/planError=not_applied/u);
      expect((await settle(endBetaPlanAction(form({ vendorId: tenantB.vendor.id, reason: "合成" })))).error).toBe(`redirect:/admin/vendor-features?plan=ended${card}`);
      expect((await settle(applyBetaPlanAction(form({ vendorId: "<script>" })))).error).toBe("redirect:/admin/vendor-features?planError=invalid");
      expect(await getDb().auditLog.findMany({ where: { vendorId: tenantB.vendor.id, action: { in: ["apply_beta_plan", "end_beta_plan"] } }, orderBy: { createdAt: "asc" }, select: { action: true, actorId: true, userAgent: true } })).toEqual([
        { action: "apply_beta_plan", actorId: platformAdminId, userAgent: "synthetic-agent" },
        { action: "end_beta_plan", actorId: platformAdminId, userAgent: "synthetic-agent" },
      ]);

      expect((await settle(markPayoutBatchExportedAction(form({ id: batch.id })))).error).toMatch(/^redirect:\/admin\/billing\/payouts/u);
      expect((await getDb().payoutBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("exported");

      // The transfer file needs an item still to be paid (A21-04).
      await getDb().payoutItem.create({
        data: { payoutBatchId: batch.id, vendorId: tenantB.vendor.id, bankAccountDisplayName: "合成商家", bankCodeDisplay: "812", bankAccountDisplayNumber: "12345678", payoutAmountCents: 100 },
      });
      const items = await getDb().payoutItem.findMany({ where: { payoutBatchId: batch.id } });
      const { version } = planPayoutTransfer(batch.id, items, []);
      const csv = await settle(payoutCsvGet(new Request(`https://app.invalid/csv?seen=${version}`), { params: Promise.resolve({ id: batch.id }) }));
      expect(csv.error).toBeUndefined();
      expect((csv.value as Response).status).toBe(200);
      expect(await auditCount(["download_payout_csv"])).toBe(1);
    });
  });

  describe("two-tenant negative: merchant finance roles never reach platform finance", () => {
    it.each(["owner", "accountant"] as const)(
      "a %s of vendor A with a fresh MFA cannot refund, grant features or export payouts for A or B",
      async (role) => {
        const actor = tenantA[role];
        await signIn(actor.id, tenantA.vendor.id, 0);
        const batch = await createDraftBatch();
        const beforeA = await snapshot(tenantA);
        const beforeB = await snapshot(tenantB);

        for (const target of [tenantA, tenantB]) {
          expect((await settle(refundPaymentTransactionAction(form({ id: target.payment.id, refundAmount: "40", reason: "合成退款" })))).error)
            .toBe("redirect:/dashboard");
          expect((await settle(updateVendorBetaFeatureGrantsAction(form({ vendorId: target.vendor.id, grants: ["courses"] })))).error)
            .toBe("redirect:/dashboard");
          expect((await settle(applyBetaPlanAction(form({ vendorId: target.vendor.id })))).error).toBe("redirect:/dashboard");
          expect((await settle(endBetaPlanAction(form({ vendorId: target.vendor.id, reason: "合成" })))).error).toBe("redirect:/dashboard");
        }
        expect((await settle(markPayoutBatchExportedAction(form({ id: batch.id })))).error).toBe("redirect:/dashboard");
        expect((await settle(payoutCsvGet(new Request("https://app.invalid/csv"), { params: Promise.resolve({ id: batch.id }) }))).error)
          .toBe("redirect:/dashboard");

        expect(await snapshot(tenantA)).toEqual(beforeA);
        expect(await snapshot(tenantB)).toEqual(beforeB);
        expect(state.payUniRefund).not.toHaveBeenCalled();
        expect((await getDb().payoutBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("draft");
        expect(await auditCount(["update_vendor_beta_feature_grants", "apply_beta_plan", "end_beta_plan", "export_payout_batch", "download_payout_csv"])).toBe(0);
      },
    );
  });
});

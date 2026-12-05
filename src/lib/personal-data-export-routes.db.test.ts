import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BETA_AGREEMENT_VERSION } from "@/lib/beta-agreement-content";
import { getDb } from "@/lib/db";

// WO-D1 review nit: the three personal-data CSV exports with the real session
// lookup in @/lib/auth, so the owner/admin rule is proven at the route level
// rather than with a hand-built actor.
const cookieJar = vi.hoisted(() => ({ token: "" }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (name === "__Host-celebrate_session" && cookieJar.token ? { value: cookieJar.token } : undefined),
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers({ "user-agent": "synthetic-agent" })),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new Error(`redirect:${url}`);
  },
}));

import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET as exportCustomers } from "@/app/(app)/customers/export/route";
import { GET as exportRegistrations } from "@/app/(app)/forms/[id]/submissions/export/route";
import { GET as exportOrders } from "@/app/(app)/orders/export/route";

const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";

type Tenant = { vendorId: string; formId: string; userIds: string[] };
const tenants: Tenant[] = [];

async function createTenant(): Promise<Tenant> {
  const db = getDb();
  const suffix = randomUUID();
  const vendor = await db.vendor.create({
    data: { name: `Export roles ${suffix.slice(0, 6)}`, slug: `export-roles-${suffix}`, email: `export-${suffix}@example.test`, passwordHash: "synthetic-only" },
  });
  const owner = await db.user.create({ data: { name: "Owner", email: `owner-${suffix}@example.test`, passwordHash: "synthetic-only" } });
  await db.vendorMember.create({ data: { vendorId: vendor.id, userId: owner.id, role: "owner" } });
  await db.userPolicyConsent.create({ data: { userId: owner.id, vendorId: vendor.id, context: "beta_agreement", agreementVersion: BETA_AGREEMENT_VERSION } });
  const form = await db.registrationForm.create({
    data: { vendorId: vendor.id, name: "Roles form", slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "姓名", type: "text", required: true }] },
  });
  await db.formSubmission.create({ data: { formId: form.id, name: "角色測試學員", email: `learner-${suffix}@example.test` } });
  const tenant = { vendorId: vendor.id, formId: form.id, userIds: [owner.id] };
  tenants.push(tenant);
  return tenant;
}

/** Signs in a member of `tenant` with `role`, an enabled factor and a fresh verification. */
async function signInAs(tenant: Tenant, role: string) {
  const db = getDb();
  const suffix = randomUUID();
  const user = await db.user.create({ data: { name: `Member ${role}`, email: `${role}-${suffix}@example.test`, passwordHash: "synthetic-only" } });
  tenant.userIds.push(user.id);
  await db.vendorMember.create({ data: { vendorId: tenant.vendorId, userId: user.id, role } });
  await db.userMfaFactor.create({ data: { userId: user.id, secretEncrypted: "synthetic-not-decrypted" } });
  const token = randomBytes(32).toString("base64url");
  await db.userSession.create({
    data: {
      userId: user.id,
      vendorId: tenant.vendorId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      mfaVerifiedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    },
  });
  cookieJar.token = token;
  return user.id;
}

function exportsFor(tenant: Tenant) {
  const sameOrigin = { "sec-fetch-site": "same-origin" };
  return [
    ["registrations", () => exportRegistrations(
      new Request(`https://app.example.test/forms/${tenant.formId}/submissions/export`, { headers: sameOrigin }),
      { params: Promise.resolve({ id: tenant.formId }) },
    )],
    ["customers", () => exportCustomers(new Request("https://app.example.test/customers/export", { headers: sameOrigin }))],
    ["orders", () => exportOrders(new Request("https://app.example.test/orders/export", { headers: sameOrigin }))],
  ] as const;
}

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  resetInMemoryRateLimitForTests();
  cookieJar.token = "";
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const db = getDb();
  for (const tenant of tenants.splice(0)) {
    await db.auditLog.deleteMany({ where: { vendorId: tenant.vendorId } });
    await db.userSession.deleteMany({ where: { userId: { in: tenant.userIds } } });
    await db.vendor.deleteMany({ where: { id: tenant.vendorId } });
    await db.user.deleteMany({ where: { id: { in: tenant.userIds } } });
  }
});

describe("personal-data CSV exports with real sessions (PostgreSQL)", () => {
  it.each(["accountant", "support", "member", "staff"])("refuses a verified %s on all three routes and writes no audit row", async (role) => {
    const tenant = await createTenant();
    await signInAs(tenant, role);
    for (const [name, call] of exportsFor(tenant)) {
      await expect(call(), name).rejects.toThrow("redirect:/dashboard?error=insufficient_role");
    }
    expect(await getDb().auditLog.count({ where: { vendorId: tenant.vendorId } })).toBe(0);
  });

  it("refuses an inactive admin on all three routes", async () => {
    const tenant = await createTenant();
    const userId = await signInAs(tenant, "admin");
    await getDb().vendorMember.updateMany({ where: { vendorId: tenant.vendorId, userId }, data: { status: "inactive", deactivatedAt: new Date() } });
    for (const [name, call] of exportsFor(tenant)) {
      await expect(call(), name).rejects.toThrow("redirect:");
    }
    expect(await getDb().auditLog.count({ where: { vendorId: tenant.vendorId } })).toBe(0);
  });

  it("lets a verified admin download from all three routes, one audit row each", async () => {
    const tenant = await createTenant();
    await signInAs(tenant, "admin");
    for (const [name, call] of exportsFor(tenant)) {
      const response = await call();
      expect(response.status, name).toBe(200);
      await response.text();
    }
    const actions = (await getDb().auditLog.findMany({ where: { vendorId: tenant.vendorId }, select: { action: true } })).map((row) => row.action).sort();
    expect(actions).toEqual(["download_customers_csv", "download_orders_csv", "download_registrations_csv"]);
  });

  it("refuses a cross-site request before reading the session", async () => {
    const tenant = await createTenant();
    await signInAs(tenant, "admin");
    const response = await exportCustomers(new Request("https://app.example.test/customers/export", { headers: { "sec-fetch-site": "cross-site" } }));
    expect(response.status).toBe(403);
    expect(await getDb().auditLog.count({ where: { vendorId: tenant.vendorId } })).toBe(0);
  });
});

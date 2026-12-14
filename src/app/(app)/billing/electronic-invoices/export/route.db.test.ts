import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A9-03: the electronic invoice CSV export against PostgreSQL with two tenants.
const runtime = vi.hoisted(() => ({
  vendorId: "",
  userId: "",
  mfaVerifiedAt: null as Date | null,
}));
vi.mock("@/lib/auth", () => ({
  requireVendorFinance: async () => ({
    user: { id: runtime.userId, mfaFactor: { id: "synthetic-factor" } },
    session: { mfaVerifiedAt: runtime.mfaVerifiedAt },
    member: { id: "synthetic-member", role: "accountant" },
    vendor: { id: runtime.vendorId },
  }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));

import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";
vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);

const db = new PrismaClient();
const vendors: string[] = [];
const users: string[] = [];

async function tenant(label: string) {
  const id = randomUUID();
  const vendor = await db.vendor.create({ data: { name: `${label} ${id.slice(0, 6)}`, slug: id, email: `${id}@example.test` } });
  vendors.push(vendor.id);
  return vendor.id;
}

/** `count` orders with one invoice each, all stamped with the same createdAt unless a base is given. */
async function invoices(vendorId: string, input: { prefix: string; count: number; createdAt: Date; spreadSeconds?: number; buyerDisplay?: string }) {
  const orderIds = Array.from({ length: input.count }, () => randomUUID());
  await db.commerceOrder.createMany({
    data: orderIds.map((id, index) => ({
      id, vendorId, orderNumber: `${input.prefix}-${index}`, checkoutIdempotencyKey: `${input.prefix}-${index}-${randomUUID()}`, checkoutIdentityHash: randomUUID().replaceAll("-", "").padEnd(43, "x"),
      status: "paid" as const, subtotalAmountCents: 10_500, totalAmountCents: 10_500, paidAmountCents: 10_500,
      buyerEncryptedEnvelope: "synthetic", buyerMaskedName: "王*", buyerMaskedEmail: "b***@example.test",
    })),
  });
  await db.electronicInvoice.createMany({
    data: orderIds.map((orderId, index) => ({
      vendorId, orderId, invoiceNumber: `${input.prefix.slice(0, 2).toUpperCase()}${randomUUID().slice(0, 8)}`, invoiceType: "company",
      buyerDisplay: input.buyerDisplay ?? `買受人 ${input.prefix}-${index}`, requestEncryptedEnvelope: "synthetic",
      amountCents: 10_500, pretaxAmountCents: 10_000, taxAmountCents: 500, status: "issued" as const,
      createdAt: new Date(input.createdAt.getTime() + index * (input.spreadSeconds ?? 0) * 1000),
    })),
  });
}

const request = (query = "", headers: Record<string, string> = {}) => GET(new Request(`https://app.example.test/billing/electronic-invoices/export${query}`, { headers }));
const auditRows = () => db.auditLog.findMany({ where: { actorId: runtime.userId } });

let a: string;
let b: string;

beforeEach(async () => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  resetInMemoryRateLimitForTests();
  a = await tenant("甲方");
  b = await tenant("乙方");
  runtime.vendorId = a;
  runtime.userId = `synthetic-user-${randomUUID()}`;
  users.push(runtime.userId);
  runtime.mfaVerifiedAt = new Date();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await db.auditLog.deleteMany({ where: { actorId: { in: users.splice(0) } } });
  await db.electronicInvoice.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.commerceOrder.deleteMany({ where: { vendorId: { in: vendors } } });
  await db.vendor.deleteMany({ where: { id: { in: vendors.splice(0) } } });
});
afterAll(async () => db.$disconnect());

describe("GET /billing/electronic-invoices/export", () => {
  it("streams more than one batch, once each, even when many invoices share one timestamp", async () => {
    // 1,203 identical createdAt values cross three 500-row batches.
    await invoices(a, { prefix: "same", count: 1_203, createdAt: new Date("2026-12-01T00:00:00.000Z") });
    await invoices(a, { prefix: "later", count: 5, createdAt: new Date("2026-12-05T00:00:00.000Z"), spreadSeconds: 60 });
    const response = await request();
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    expect(lines).toHaveLength(1 + 1_208);
    const orderNumbers = lines.slice(1).map((line) => line.split(",")[1]);
    expect(new Set(orderNumbers).size).toBe(1_208);
    expect(lines[1]).toContain("later-4");
  }, 60_000);

  it("audits the count and date range without buyer data", async () => {
    await invoices(a, { prefix: "audit", count: 3, createdAt: new Date("2026-12-02T00:00:00.000Z") });
    await (await request("?from=2026-12-01&to=2026-12-31")).text();
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vendorId: a,
      actorLabel: "accountant",
      action: "download_electronic_invoices_csv",
      targetType: "ElectronicInvoiceExport",
      after: { rowCount: 3, filters: { from: "2026-12-01", to: "2026-12-31" } },
    });
    expect(JSON.stringify(rows)).not.toMatch(/買受人|audit-/u);
  });

  it("limits the date range and never exports the other tenant's invoices", async () => {
    await invoices(a, { prefix: "mine-old", count: 2, createdAt: new Date("2026-10-01T00:00:00.000Z") });
    await invoices(a, { prefix: "mine-new", count: 1, createdAt: new Date("2026-12-02T00:00:00.000Z") });
    await invoices(b, { prefix: "secret-b", count: 4, createdAt: new Date("2026-12-02T00:00:00.000Z"), buyerDisplay: "乙方買受人" });
    const all = await (await request()).text();
    expect(all).not.toContain("secret-b");
    expect(all).not.toContain("乙方買受人");
    expect(all.trimEnd().split("\r\n")).toHaveLength(4);
    const dated = await (await request("?from=2026-12-01")).text();
    expect(dated.trimEnd().split("\r\n")).toHaveLength(2);
    runtime.vendorId = b;
    const other = await (await request()).text();
    expect(other).toContain("乙方買受人");
    expect(other).not.toContain("mine-");
    expect((await auditRows()).map((row) => row.vendorId).sort()).toEqual([a, a, b].sort());
  });

  it("refuses the 6th download within a minute and writes no audit row for it", async () => {
    await invoices(a, { prefix: "rate", count: 1, createdAt: new Date("2026-12-02T00:00:00.000Z") });
    // Each download is read to the end, so the per-vendor stream slots (A15-03) are free again.
    for (let index = 0; index < 5; index += 1) {
      const response = await request();
      expect(response.status).toBe(200);
      await response.text();
    }
    const limited = await request();
    expect(limited.status).toBe(429);
    expect(await auditRows()).toHaveLength(5);
  });

  it("redirects to MFA verification, refuses cross-site starts and reads nothing", async () => {
    await invoices(a, { prefix: "gate", count: 1, createdAt: new Date("2026-12-02T00:00:00.000Z") });
    runtime.mfaVerifiedAt = new Date(Date.now() - 16 * 60_000);
    await expect(request()).rejects.toThrow("redirect:/mfa/verify?reason=step_up&next=%2Fbilling%2Felectronic-invoices");
    runtime.mfaVerifiedAt = new Date();
    expect((await request("", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(await auditRows()).toHaveLength(0);
  });
});

import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A14-06 review MINOR-1: the order and registrant CSV exports must keep
 * reading each batch from the `(vendorId|formId, createdAt, id)` index with no
 * sort step, or a large export goes back to reading the whole vendor or form
 * for every batch. This test runs the real routes against PostgreSQL, takes
 * the exact SQL and parameters Prisma sends for a batch after the cursor
 * (including the `form.vendorId` sub-select of the registrant export), and
 * EXPLAINs it both as a custom plan and as the generic plan PostgreSQL may
 * switch to after a prepared statement has run five times (one export runs
 * the same statement about a thousand times), the same two checks as the
 * A8-05 plans in query-plan-indexes.db.test.ts.
 */
type CapturedQuery = { query: string; params: string };

const runtime = vi.hoisted(() => ({
  vendorId: "",
  userId: "",
  client: null as unknown,
  queries: [] as CapturedQuery[],
}));

vi.mock("@/lib/db", () => ({ getDb: () => runtime.client }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireVendorManagerContext: async () => ({
    auth: {
      user: { id: runtime.userId, mfaFactor: { id: "synthetic-factor" } },
      session: { mfaVerifiedAt: new Date() },
      member: { id: "synthetic-member", role: "owner" },
    },
    vendor: { id: runtime.vendorId },
  }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
// Two rows a batch, so a few rows give a read after the cursor.
vi.mock("@/lib/personal-data-export", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/personal-data-export")>()),
  PERSONAL_DATA_EXPORT_BATCH_SIZE: 2,
  PERSONAL_DATA_ORDER_EXPORT_BATCH_SIZE: 2,
}));

import { protectCommerceOrderPii } from "@/lib/commerce-order-pii";
import { resetInMemoryRateLimitForTests } from "@/lib/rate-limit";
import { GET as exportRegistrations } from "@/app/(app)/forms/[id]/submissions/export/route";
import { GET as exportOrders } from "@/app/(app)/orders/export/route";

const SYNTHETIC_CSRF_SECRET = "synthetic-db-test-secret-longer-than-32-bytes";
// Stubbed before the orders are sealed in beforeAll: without a keyring the
// buyer envelope key is derived from this secret, and sealing and opening
// must use the same one.
vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
const ORDER_INDEX = "CommerceOrder_vendorId_createdAt_id_idx";
const REGISTRATION_INDEX = "FormSubmission_formId_createdAt_id_idx";

const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
client.$on("query", (event) => {
  runtime.queries.push({ query: event.query, params: event.params });
});
runtime.client = client;

let vendorId = "";
let formId = "";
const users: string[] = [];

beforeAll(async () => {
  const id = randomUUID();
  const vendor = await client.vendor.create({ data: { name: `Plan ${id.slice(0, 6)}`, slug: `plan-${id}`, email: `${id}@example.test` } });
  vendorId = vendor.id;
  const form = await client.registrationForm.create({
    data: { vendorId, name: "Plan form", slug: randomUUID(), headline: "Register", fields: [{ key: "name", label: "姓名", type: "text", required: true }] },
  });
  formId = form.id;
  const product = await client.product.create({ data: { vendorId, name: "計畫課程", slug: `plan-course-${id}`, priceCents: 1000, commerceDomain: "course", fulfillmentType: "course", isActive: true } });
  for (let index = 0; index < 5; index += 1) {
    const createdAt = new Date(Date.UTC(2026, 10, 1 + index, 4));
    await client.formSubmission.create({ data: { formId, name: `計畫 ${index}`, email: `plan-${index}@example.test`, createdAt } });
    const orderId = randomUUID();
    const pii = protectCommerceOrderPii({ buyer: { name: "計畫買家", email: `buyer-${index}@example.test`, phone: "0912000111" }, shipping: null }, { vendorId, orderId });
    await client.commerceOrder.create({ data: {
      id: orderId, vendorId, orderNumber: `PLAN-${index}`, checkoutIdempotencyKey: randomUUID(), checkoutIdentityHash: pii.checkoutIdentityHash,
      status: "paid", subtotalAmountCents: 1000, totalAmountCents: 1000, paidAmountCents: 1000,
      buyerEncryptedEnvelope: pii.buyerEncrypted, buyerMaskedName: pii.buyerNameMasked, buyerMaskedEmail: pii.buyerEmailMasked, buyerMaskedPhone: pii.buyerPhoneMasked,
      createdAt,
    } });
    await client.commerceOrderItem.create({ data: {
      vendorId, orderId, productId: product.id, lineIndex: 0, productName: product.name, productSlug: product.slug,
      commerceDomain: "course", fulfillmentType: "course", unitPriceCents: 1000, quantity: 1, lineTotalCents: 1000, nonSensitiveSnapshot: {},
    } });
  }
});

beforeEach(() => {
  vi.stubEnv("CSRF_SECRET", SYNTHETIC_CSRF_SECRET);
  resetInMemoryRateLimitForTests();
  runtime.vendorId = vendorId;
  runtime.userId = `synthetic-user-${randomUUID()}`;
  users.push(runtime.userId);
  runtime.queries.length = 0;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await client.auditLog.deleteMany({ where: { actorId: { in: users } } });
  await client.vendor.deleteMany({ where: { id: vendorId } });
  await client.$disconnect();
});

/** The batch read after the first cursor: the statement repeated for the rest of the export. */
function cursorRead(table: "CommerceOrder" | "FormSubmission") {
  const reads = runtime.queries.filter(({ query }) => (
    query.startsWith("SELECT") && query.includes("FROM \"") && query.includes(`"."${table}"`) && query.includes("ORDER BY") && /"id" < \$\d+/u.test(query)
  ));
  expect(reads.length, `${table} cursor reads`).toBeGreaterThan(0);
  return reads[0]!;
}

/**
 * Prisma logs parameters as a bracketed list; strings are JSON-quoted, while
 * dates and numbers are bare. Each value becomes an untyped SQL literal, so
 * PostgreSQL types it from the prepared statement, as it does for Prisma.
 */
function sqlLiterals(params: string) {
  const inner = params.trim().replace(/^\[/u, "").replace(/\]$/u, "");
  const values: string[] = [];
  const pattern = /"((?:[^"\\]|\\.)*)"|([^,]+)/gu;
  for (const match of inner.matchAll(pattern)) {
    const raw = match[1] !== undefined ? JSON.parse(`"${match[1]}"`) as string : match[2]!.trim();
    if (raw === "") continue;
    values.push(/^-?\d+$/u.test(raw) && match[1] === undefined ? raw : `'${raw.replaceAll("'", "''")}'`);
  }
  return values;
}

async function explainPrepared(name: string, captured: CapturedQuery, mode: "force_custom_plan" | "force_generic_plan") {
  const literals = sqlLiterals(captured.params);
  const rows = await client.$transaction(async (tx) => {
    // The test database is tiny; without this the planner reads the table
    // sequentially and the plan says nothing about the indexes.
    await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
    // CI shares this database with every other DB test, so the small, skewed
    // tables can make an explicit sort look cheaper. Disabling sort does not
    // weaken the check: without the index the planner still has to sort (it
    // only adds a cost penalty), so the "no Sort" assertion below still fails.
    await tx.$executeRawUnsafe("SET LOCAL enable_sort = off");
    await tx.$executeRawUnsafe(`SET LOCAL plan_cache_mode = ${mode}`);
    await tx.$executeRawUnsafe(`PREPARE ${name} AS ${captured.query}`);
    try {
      return await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN EXECUTE ${name}(${literals.join(", ")})`);
    } finally {
      await tx.$executeRawUnsafe(`DEALLOCATE ${name}`);
    }
  });
  return rows.map((row) => row["QUERY PLAN"]).join(" | ");
}

function expectIndexOrderedRead(plan: string, index: string) {
  expect(plan).toContain(index);
  // The cursor bound starts the backward scan at the cursor.
  expect(plan).toMatch(/Index Cond: .*"createdAt" <= /u);
  expect(plan).not.toMatch(/\bSort\b/u);
}

describe("A14-06 export batch reads use the (…, createdAt, id) indexes with Prisma's own SQL", () => {
  it("reads the registrant export's next batch (with the form.vendorId sub-select) in index order", async () => {
    const response = await exportRegistrations(
      new Request(`https://app.example.test/forms/${formId}/submissions/export`),
      { params: Promise.resolve({ id: formId }) },
    );
    expect(response.status).toBe(200);
    expect((await response.text()).trimEnd().split("\r\n")).toHaveLength(1 + 5);

    const read = cursorRead("FormSubmission");
    // The tenant binding of the real query: a sub-select on the form's vendor.
    expect(read.query).toMatch(/"RegistrationForm"/u);
    expect(read.query).toMatch(/"vendorId" = \$\d+/u);
    expectIndexOrderedRead(await explainPrepared("a14_06_registrations_custom", read, "force_custom_plan"), REGISTRATION_INDEX);
    expectIndexOrderedRead(await explainPrepared("a14_06_registrations_generic", read, "force_generic_plan"), REGISTRATION_INDEX);
  });

  it("reads the order export's next batch in index order", async () => {
    const response = await exportOrders(new Request("https://app.example.test/orders/export"));
    expect(response.status).toBe(200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    // Five orders and no closing note: every buyer envelope opened.
    expect(lines).toHaveLength(1 + 5);

    const read = cursorRead("CommerceOrder");
    expect(read.query).toMatch(/"vendorId" = \$\d+/u);
    expectIndexOrderedRead(await explainPrepared("a14_06_orders_custom", read, "force_custom_plan"), ORDER_INDEX);
    expectIndexOrderedRead(await explainPrepared("a14_06_orders_generic", read, "force_generic_plan"), ORDER_INDEX);
  });
});

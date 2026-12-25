import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { INVOICE_PAYMENT_TERM_DAYS } from "@/lib/billing";
import { runBillingCycleJob } from "@/lib/billing-cycle-job";
import { getDb } from "@/lib/db";
import { formatDate } from "@/lib/format";

/**
 * A6: the billing-cycle job issues last month's invoice on the issue day and
 * gives it a seven-day payment term. It used to store the issue day itself as
 * `dueAt`, so the same run marked every new invoice overdue.
 *
 * Every run is limited to this file's own vendors through the job's internal
 * `vendorIds` option, so the file neither writes to nor depends on data other
 * test files left in the shared database. The platform-wide default (what the
 * scheduled route runs) is covered without a database in
 * billing-cycle-job.test.ts.
 */
const db = getDb();
const vendorIds: string[] = [];
const planIds: string[] = [];

// Settled month 2031-03, billing cycle day 5: issued 2031-04-05, due at the end
// of 2031-04-12 in Taiwan.
const monthKey = "2031-03";
const issueDay = new Date("2031-04-05T00:00:00.000Z");
const deadline = new Date("2031-04-12T23:59:59.999+08:00");
/** What the code before 2026-12-24 stored for the same due day (08:00 in Taiwan). */
const earlierDeadline = new Date("2031-04-12T00:00:00.000Z");
const dayMs = 24 * 60 * 60 * 1000;

function runOwn(vendorId: string, now: Date) {
  return runBillingCycleJob(now, { vendorIds: [vendorId] });
}

afterEach(async () => {
  await db.vendor.deleteMany({ where: { id: { in: vendorIds.splice(0) } } });
  await db.billingPlan.deleteMany({ where: { id: { in: planIds.splice(0) } } });
});

async function vendorWithSubscription() {
  const suffix = randomUUID();
  const plan = await db.billingPlan.create({
    data: { name: `Invoice term ${suffix}`, code: `invoice-term-${suffix}`, monthlyPriceCents: 99_900, transactionFeeRateBps: 100 },
  });
  planIds.push(plan.id);
  const vendor = await db.vendor.create({
    data: {
      name: "Invoice Term",
      slug: `invoice-term-${suffix}`,
      email: `${suffix}@example.test`,
      // Only a merchant with the billing module is billed (A21-01).
      betaFeatureGrants: ["billing"],
      subscriptions: {
        create: {
          planId: plan.id,
          paymentMode: "platform",
          status: "active",
          billingCycleDay: 5,
          startedAt: new Date("2031-01-01T00:00:00.000Z"),
        },
      },
    },
  });
  vendorIds.push(vendor.id);
  return vendor;
}

async function monthlyInvoice(vendorId: string) {
  const invoices = await db.invoice.findMany({ where: { vendorId, monthKey } });
  expect(invoices).toHaveLength(1);
  return invoices[0]!;
}

async function otherInvoice(vendorId: string, data: { monthKey: string; status: string; dueAt: Date; paidAt?: Date }) {
  return db.invoice.create({
    data: {
      vendorId,
      invoiceNumber: `A6-${randomUUID()}`,
      invoiceType: "monthly",
      monthlyFeeCents: 99_900,
      subtotalCents: 99_900,
      totalCents: 99_900,
      ...data,
    },
  });
}

describe("billing-cycle job payment term (A6)", () => {
  it("issues on the issue day with a seven-day deadline and marks it overdue only after the deadline", async () => {
    const vendor = await vendorWithSubscription();
    const paid = await otherInvoice(vendor.id, {
      monthKey: "2031-01", status: "paid", dueAt: new Date("2031-02-12T00:00:00.000Z"), paidAt: new Date("2031-02-06T00:00:00.000Z"),
    });
    const voided = await otherInvoice(vendor.id, { monthKey: "2031-02", status: "void", dueAt: new Date("2031-03-12T00:00:00.000Z") });

    // The day before the issue day: nothing is issued yet.
    await runOwn(vendor.id, new Date(issueDay.getTime() - 1));
    await expect(db.invoice.count({ where: { vendorId: vendor.id, monthKey } })).resolves.toBe(0);

    const issuedRun = await runOwn(vendor.id, new Date(issueDay.getTime() + 60 * 60 * 1000));
    expect(issuedRun).toMatchObject({ monthKey, processed: 1, skippedNotDue: 0, failed: 0, overdueMarked: 0 });
    const issued = await monthlyInvoice(vendor.id);
    expect(issued).toMatchObject({ status: "issued", dueAt: deadline, paidAt: null });
    expect(earlierDeadline.getTime() - issueDay.getTime()).toBe(INVOICE_PAYMENT_TERM_DAYS * dayMs);
    expect(formatDate(issued.dueAt!)).toBe(formatDate(earlierDeadline));

    // A run after 08:00 Taiwan time on the due day (00:00 UTC) used to mark it overdue.
    await expect(runOwn(vendor.id, new Date("2031-04-12T08:00:00.001+08:00"))).resolves.toMatchObject({ overdueMarked: 0 });
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: deadline });

    // Exactly at the deadline the invoice is still payable on time.
    await runOwn(vendor.id, deadline);
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: deadline });

    const overdueRun = await runOwn(vendor.id, new Date(deadline.getTime() + 1));
    expect(overdueRun).toMatchObject({ processed: 1, overdueMarked: 1 });
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "overdue", dueAt: deadline, paidAt: null });

    // A later run regenerates the month but does not reopen a really overdue invoice.
    await runOwn(vendor.id, new Date("2031-04-20T00:00:00.000Z"));
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "overdue", dueAt: deadline });

    // Paid and void invoices with long-past deadlines are never touched.
    await expect(db.invoice.findUnique({ where: { id: paid.id } })).resolves.toMatchObject({
      status: "paid", dueAt: paid.dueAt, paidAt: paid.paidAt, updatedAt: paid.updatedAt,
    });
    await expect(db.invoice.findUnique({ where: { id: voided.id } })).resolves.toMatchObject({
      status: "void", dueAt: voided.dueAt, updatedAt: voided.updatedAt,
    });
  });

  it("keeps a paid invoice paid when the month is regenerated after its deadline", async () => {
    const vendor = await vendorWithSubscription();
    await runOwn(vendor.id, new Date(issueDay.getTime() + 60 * 60 * 1000));
    const issued = await monthlyInvoice(vendor.id);
    const paidAt = new Date("2031-04-08T03:00:00.000Z");
    await db.invoice.update({ where: { id: issued.id }, data: { status: "paid", paidAt } });

    await runOwn(vendor.id, new Date(deadline.getTime() + 3 * dayMs));

    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({
      status: "paid", paidAt, dueAt: deadline, totalCents: issued.totalCents,
    });
  });

  it("reopens a legacy invoice that was overdue the moment it was issued, until the new deadline passes", async () => {
    const vendor = await vendorWithSubscription();
    await runOwn(vendor.id, new Date(issueDay.getTime() + 60 * 60 * 1000));
    const issued = await monthlyInvoice(vendor.id);
    // What the old code left behind: dueAt equal to the issue day, already overdue.
    await db.invoice.update({ where: { id: issued.id }, data: { status: "overdue", dueAt: issueDay } });
    // An older legacy invoice is not regenerated by this run and stays overdue.
    const older = await otherInvoice(vendor.id, { monthKey: "2031-02", status: "overdue", dueAt: new Date("2031-03-05T00:00:00.000Z") });

    const rerun = await runOwn(vendor.id, new Date("2031-04-06T00:00:00.000Z"));

    expect(rerun).toMatchObject({ processed: 1, overdueMarked: 0 });
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: deadline, paidAt: null });
    await expect(db.invoice.findUnique({ where: { id: older.id } })).resolves.toMatchObject({ status: "overdue", dueAt: older.dueAt });

    await runOwn(vendor.id, new Date(deadline.getTime() + 1));
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "overdue", dueAt: deadline });
  });

  it("gives an invoice first issued after its scheduled deadline a full term from the day it is created", async () => {
    const vendor = await vendorWithSubscription();
    // The job did not issue this month until 2031-04-20, after the scheduled 2031-04-12 deadline.
    const lateRunAt = new Date("2031-04-20T17:22:00.000Z");
    const lateDeadline = new Date("2031-04-27T23:59:59.999+08:00");

    const lateRun = await runOwn(vendor.id, lateRunAt);

    expect(lateRun).toMatchObject({ processed: 1, overdueMarked: 0 });
    const issued = await monthlyInvoice(vendor.id);
    expect(issued).toMatchObject({ status: "issued", dueAt: lateDeadline, createdAt: lateRunAt });

    // Daily reruns regenerate the month without moving the deadline.
    await runOwn(vendor.id, new Date("2031-04-25T17:22:00.000Z"));
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: lateDeadline, createdAt: lateRunAt });
    await runOwn(vendor.id, lateDeadline);
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: lateDeadline });

    const overdueRun = await runOwn(vendor.id, new Date(lateDeadline.getTime() + 1));
    expect(overdueRun).toMatchObject({ overdueMarked: 1 });
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "overdue", dueAt: lateDeadline });

    // Later regenerations keep it overdue and keep the same deadline.
    await runOwn(vendor.id, new Date("2031-04-30T17:22:00.000Z"));
    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "overdue", dueAt: lateDeadline });
  });

  it("brings an invoice stored with the earlier 08:00 deadline to the end of the same day once, without flipping its status", async () => {
    const vendor = await vendorWithSubscription();
    await runOwn(vendor.id, new Date(issueDay.getTime() + 60 * 60 * 1000));
    const issued = await monthlyInvoice(vendor.id);
    // Marked overdue by an earlier version's run at noon on the due day.
    await db.invoice.update({ where: { id: issued.id }, data: { status: "overdue", dueAt: earlierDeadline } });

    // Same day: it is payable on time again, and stays so however often the job runs.
    for (const at of ["2031-04-12T12:00:00.000+08:00", "2031-04-12T18:00:00.000+08:00", "2031-04-12T23:59:59.999+08:00"]) {
      await runOwn(vendor.id, new Date(at));
      await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: deadline });
    }
    for (const at of ["2031-04-13T00:00:00.000+08:00", "2031-04-13T01:22:00.000+08:00", "2031-04-14T01:22:00.000+08:00"]) {
      await runOwn(vendor.id, new Date(at));
      await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "overdue", dueAt: deadline });
    }
  });

  it("gives an earlier month's invoice that is no longer regenerated its whole due day, without rewriting its deadline", async () => {
    const vendor = await vendorWithSubscription();
    // Billing day 28: the 2031-02 invoice is due 2031-04-04, when the job already settles 2031-03.
    const dueAt = new Date("2031-04-04T00:00:00.000Z");
    const older = await otherInvoice(vendor.id, { monthKey: "2031-02", status: "issued", dueAt });

    await expect(runOwn(vendor.id, new Date("2031-04-04T23:59:59.999+08:00"))).resolves.toMatchObject({ overdueMarked: 0 });
    await expect(db.invoice.findUnique({ where: { id: older.id } })).resolves.toMatchObject({ status: "issued", dueAt });

    await expect(runOwn(vendor.id, new Date("2031-04-05T00:00:00.000+08:00"))).resolves.toMatchObject({ overdueMarked: 1 });
    await expect(db.invoice.findUnique({ where: { id: older.id } })).resolves.toMatchObject({ status: "overdue", dueAt });
  });

  it("leaves vendors outside the given scope untouched", async () => {
    const vendor = await vendorWithSubscription();
    const outside = await vendorWithSubscription();
    const outsideInvoice = await otherInvoice(outside.id, { monthKey: "2031-02", status: "issued", dueAt: new Date("2031-03-12T00:00:00.000Z") });

    await runOwn(vendor.id, new Date(deadline.getTime() + 1));

    await expect(monthlyInvoice(vendor.id)).resolves.toMatchObject({ status: "issued", dueAt: new Date("2031-04-19T23:59:59.999+08:00") });
    await expect(db.invoice.count({ where: { vendorId: outside.id, monthKey } })).resolves.toBe(0);
    await expect(db.settlement.count({ where: { vendorId: outside.id } })).resolves.toBe(0);
    await expect(db.invoice.findUnique({ where: { id: outsideInvoice.id } })).resolves.toMatchObject({
      status: "issued", updatedAt: outsideInvoice.updatedAt,
    });
  });
});

import type { Prisma } from "@prisma/client";
import { automationCustomerKeyHash } from "@/lib/customer-key-hash";
import { csvStreamResponse, csvTaipeiDateTime } from "@/lib/csv-export";
import { getDb } from "@/lib/db";
import {
  authorizePersonalDataExport,
  logPersonalDataExportStreamFailure,
  PERSONAL_DATA_EXPORT_BATCH_SIZE,
  PERSONAL_DATA_EXPORT_MAX_ROWS,
  tooManyRowsResponse,
  writePersonalDataExportAudit,
} from "@/lib/personal-data-export";
import { getSalesProjectScope } from "@/lib/sales-project-scope";

const CUSTOMER_EXPORT_HEADER = ["最近報名時間（台灣時間）", "姓名", "Email", "電話", "Email 驗證狀態", "來源", "直播名稱", "累計已付款訂單數"] as const;
const VERIFICATION_LABELS = { VERIFIED: "已驗證", UNVERIFIED: "未驗證" } as const;
/** The same order statuses the CRM counts as purchases (src/lib/customer-crm.ts). */
const PURCHASED_ORDER_STATUSES = ["paid", "partially_refunded", "refunded"] as const;

const registrationSelect = {
  id: true,
  createdAt: true,
  name: true,
  email: true,
  phone: true,
  verificationStatus: true,
  source: true,
  customerKeyHash: true,
  live: { select: { title: true, vendorId: true } },
} satisfies Prisma.FormSubmissionSelect;
type RegistrationRow = Prisma.FormSubmissionGetPayload<{ select: typeof registrationSelect }>;

function legacyCustomerKey(vendorId: string, row: { id: string; email: string }) {
  try {
    return automationCustomerKeyHash(vendorId, row.email);
  } catch {
    // An address the CRM cannot key stays its own customer row.
    return `legacy-row:${row.id}`;
  }
}

/**
 * WO-D1: one row per learner who registered (the CRM identity, keyed by
 * customerKeyHash), with the contacts of the latest registration and the
 * number of purchased orders. Follows the user's sales-project scope like
 * `/customers`. Gate and limits: src/lib/personal-data-export.ts.
 */
export async function GET(request: Request) {
  const authorized = await authorizePersonalDataExport(request, "/customers");
  if (!authorized.ok) return authorized.response;
  const { actor } = authorized;
  const vendorId = actor.vendorId;
  const db = getDb();
  const scope = await getSalesProjectScope(actor.userId, vendorId);
  const projectId = scope.projectId;
  // A project view lists only its member identities (as listCustomers does).
  const memberHashes = projectId
    ? (await db.salesProjectCustomer.findMany({ where: { vendorId, projectId }, select: { customerKeyHash: true } })).map((row) => row.customerKeyHash)
    : null;

  const asOf = new Date();
  const base: Prisma.FormSubmissionWhereInput = {
    form: { vendorId, ...(projectId ? { projectId } : {}) },
    createdAt: { lte: asOf },
  };

  // Identities with a stored key, newest activity first. Bounded to one more
  // than the limit so an oversized vendor is refused without loading it all.
  const keyed = await db.formSubmission.groupBy({
    by: ["customerKeyHash"],
    where: { ...base, customerKeyHash: memberHashes ? { in: memberHashes } : { not: null } },
    _max: { createdAt: true },
    orderBy: { _max: { createdAt: "desc" } },
    take: PERSONAL_DATA_EXPORT_MAX_ROWS + 1,
  });
  // Rows written before customerKeyHash existed are keyed in memory, as the
  // CRM list does. Project views exclude them (they cannot be members).
  const legacyRows = memberHashes
    ? []
    : await db.formSubmission.findMany({
        where: { ...base, customerKeyHash: null },
        select: registrationSelect,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: PERSONAL_DATA_EXPORT_MAX_ROWS + 1,
      });
  if (keyed.length > PERSONAL_DATA_EXPORT_MAX_ROWS || legacyRows.length > PERSONAL_DATA_EXPORT_MAX_ROWS) {
    return tooManyRowsResponse("請到各報名表的名單頁，依日期分批匯出報名名單。");
  }

  const latestAt = new Map<string, Date>();
  for (const group of keyed) {
    if (group.customerKeyHash && group._max.createdAt) latestAt.set(group.customerKeyHash, group._max.createdAt);
  }
  const legacyLatest = new Map<string, RegistrationRow>();
  for (const row of legacyRows) {
    const key = legacyCustomerKey(vendorId, row);
    if (!legacyLatest.has(key)) legacyLatest.set(key, row);
    const current = latestAt.get(key);
    if (!current || row.createdAt > current) latestAt.set(key, row.createdAt);
  }
  if (latestAt.size > PERSONAL_DATA_EXPORT_MAX_ROWS) {
    return tooManyRowsResponse("請到各報名表的名單頁，依日期分批匯出報名名單。");
  }
  const keys = [...latestAt.entries()]
    .sort((left, right) => right[1].getTime() - left[1].getTime() || left[0].localeCompare(right[0]))
    .map(([key]) => key);

  await writePersonalDataExportAudit({
    actor,
    action: "download_customers_csv",
    targetType: "CustomerExport",
    rowCount: keys.length,
    filters: { projectId },
  });

  async function* batches() {
    for (let start = 0; start < keys.length; start += PERSONAL_DATA_EXPORT_BATCH_SIZE) {
      const batch = keys.slice(start, start + PERSONAL_DATA_EXPORT_BATCH_SIZE);
      const [latestKeyed, orderCounts] = await Promise.all([
        db.formSubmission.findMany({
          where: { ...base, customerKeyHash: { in: batch } },
          select: registrationSelect,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          distinct: ["customerKeyHash"],
        }),
        db.commerceOrder.groupBy({
          by: ["automationCustomerKeyHash"],
          where: {
            vendorId,
            ...(projectId ? { projectId } : {}),
            automationCustomerKeyHash: { in: batch },
            status: { in: [...PURCHASED_ORDER_STATUSES] },
          },
          _count: { _all: true },
        }),
      ]);
      const latest = new Map<string, RegistrationRow>();
      for (const row of latestKeyed) if (row.customerKeyHash) latest.set(row.customerKeyHash, row);
      const counts = new Map(orderCounts.map((row) => [row.automationCustomerKeyHash, row._count._all]));
      yield batch.flatMap((key) => {
        const keyedRow = latest.get(key);
        const legacyRow = legacyLatest.get(key);
        const row = keyedRow && legacyRow ? (legacyRow.createdAt > keyedRow.createdAt ? legacyRow : keyedRow) : keyedRow ?? legacyRow;
        if (!row) return [];
        return [[
          csvTaipeiDateTime(row.createdAt),
          row.name,
          row.email,
          row.phone ?? "",
          VERIFICATION_LABELS[row.verificationStatus],
          row.source,
          row.live?.vendorId === vendorId ? row.live.title : "",
          counts.get(key) ?? 0,
        ]];
      });
    }
  }

  return csvStreamResponse({ filename: "customers.csv", header: CUSTOMER_EXPORT_HEADER, batches: batches(), onError: logPersonalDataExportStreamFailure("customers") });
}

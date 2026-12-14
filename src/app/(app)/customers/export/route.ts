import type { Prisma } from "@prisma/client";
import { automationCustomerKeyHash } from "@/lib/customer-key-hash";
import { csvStreamResponse, csvTaipeiDateTime } from "@/lib/csv-export";
import { getDb } from "@/lib/db";
import {
  authorizePersonalDataExport,
  createdAtDescAfter,
  keysetBatches,
  logPersonalDataExportStreamFailure,
  PERSONAL_DATA_CUSTOMER_EXPORT_MAX_REGISTRATIONS,
  personalDataExportHeadResponse,
  personalDataExportOptionsResponse,
  tooManyRowsResponse,
  withPersonalDataExportSlot,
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
 *
 * A9-03: registrations are streamed newest first with a keyset cursor, and a
 * learner is written the first time they appear (their latest registration),
 * so there is no cap on learners and nothing is loaded whole. Only the set of
 * identities already written is kept, to skip older registrations of them.
 * The audit row's `rowCount` is the number of registrations scanned (an upper
 * bound of the learners written); `filters.rowCountUnit` says so.
 */
export async function GET(request: Request) {
  // The stream deadline counts from here (checks, count and audit included; A15-03).
  const startedAt = Date.now();
  const authorized = await authorizePersonalDataExport(request, "/customers");
  if (!authorized.ok) return authorized.response;
  const { actor } = authorized;
  const vendorId = actor.vendorId;
  const db = getDb();
  // A15-03: at most two export streams per vendor at once (count included).
  return withPersonalDataExportSlot(request, vendorId, async (slot) => {
    const scope = await getSalesProjectScope(actor.userId, vendorId);
    const projectId = scope.projectId;
    // A project view lists only its member identities (as listCustomers does).
    // Rows written before customerKeyHash existed cannot be members.
    const memberHashes = projectId
      ? (await db.salesProjectCustomer.findMany({ where: { vendorId, projectId }, select: { customerKeyHash: true } })).map((row) => row.customerKeyHash)
      : null;

    const asOf = new Date();
    const where: Prisma.FormSubmissionWhereInput = {
      form: { vendorId, ...(projectId ? { projectId } : {}) },
      createdAt: { lte: asOf },
      ...(memberHashes ? { customerKeyHash: { in: memberHashes } } : {}),
    };

    const registrationCount = await db.formSubmission.count({ where, take: PERSONAL_DATA_CUSTOMER_EXPORT_MAX_REGISTRATIONS + 1 });
    if (registrationCount > PERSONAL_DATA_CUSTOMER_EXPORT_MAX_REGISTRATIONS) {
      return tooManyRowsResponse("請到各報名表的名單頁，依日期分批匯出報名名單。", PERSONAL_DATA_CUSTOMER_EXPORT_MAX_REGISTRATIONS);
    }

    await writePersonalDataExportAudit({
      actor,
      action: "download_customers_csv",
      targetType: "CustomerExport",
      rowCount: registrationCount,
      filters: { projectId, rowCountUnit: "registrations" },
    });

    const written = new Set<string>();
    const batches = keysetBatches(
      (after, take) => db.formSubmission.findMany({
        where: after ? { AND: [where, createdAtDescAfter(after)] } : where,
        select: registrationSelect,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take,
      }),
      async (page) => {
        // Newest first: the first registration seen for an identity is its latest.
        const fresh = new Map<string, RegistrationRow>();
        for (const row of page) {
          const key = row.customerKeyHash ?? legacyCustomerKey(vendorId, row);
          if (written.has(key)) continue;
          written.add(key);
          fresh.set(key, row);
        }
        if (fresh.size === 0) return [];
        const orderCounts = await db.commerceOrder.groupBy({
          by: ["automationCustomerKeyHash"],
          where: {
            vendorId,
            ...(projectId ? { projectId } : {}),
            automationCustomerKeyHash: { in: [...fresh.keys()] },
            status: { in: [...PURCHASED_ORDER_STATUSES] },
          },
          _count: { _all: true },
        });
        const counts = new Map(orderCounts.map((row) => [row.automationCustomerKeyHash, row._count._all]));
        return [...fresh.entries()].map(([key, row]) => [
          csvTaipeiDateTime(row.createdAt),
          row.name,
          row.email,
          row.phone ?? "",
          VERIFICATION_LABELS[row.verificationStatus],
          row.source,
          row.live?.vendorId === vendorId ? row.live.title : "",
          counts.get(key) ?? 0,
        ]);
      },
      { maxRows: PERSONAL_DATA_CUSTOMER_EXPORT_MAX_REGISTRATIONS, startedAt },
    );

    return csvStreamResponse({ filename: "customers.csv", header: CUSTOMER_EXPORT_HEADER, batches, onError: logPersonalDataExportStreamFailure("customers"), onSettled: slot.releaseWhenStreamSettles() });
  });
}

/** GET only: a HEAD would run the whole export without reading it (A15-03 review MINOR-1). */
export function HEAD() {
  return personalDataExportHeadResponse();
}

/** The same `Allow` as the HEAD refusal, instead of Next's automatic answer (A16-02, A15-03 re-check NIT-D). */
export function OPTIONS() {
  return personalDataExportOptionsResponse();
}

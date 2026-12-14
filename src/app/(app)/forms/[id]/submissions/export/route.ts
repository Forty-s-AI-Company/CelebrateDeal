import type { Prisma } from "@prisma/client";
import { csvStreamResponse, csvTaipeiDateTime, plainTextExportResponse } from "@/lib/csv-export";
import { getDb } from "@/lib/db";
import {
  authorizePersonalDataExport,
  createdAtDescAfter,
  exportCreatedAtWhere,
  exportNotFoundResponse,
  keysetBatches,
  logPersonalDataExportStreamFailure,
  parseExportDateRange,
  PERSONAL_DATA_EXPORT_BATCH_SIZE,
  PERSONAL_DATA_EXPORT_MAX_ROWS,
  personalDataExportHeadResponse,
  personalDataExportOptionsResponse,
  tooManyRowsResponse,
  withPersonalDataExportSlot,
  writePersonalDataExportAudit,
} from "@/lib/personal-data-export";

const REGISTRATION_EXPORT_HEADER = ["報名時間（台灣時間）", "姓名", "Email", "電話", "Email 驗證狀態", "來源", "直播名稱"] as const;

const VERIFICATION_LABELS = { VERIFIED: "已驗證", UNVERIFIED: "未驗證" } as const;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,160}$/u;

/**
 * WO-D1: one registration form's registrants as CSV (unmasked contacts).
 * A14-06: no 10,000-row cap any more; registrations are read in keyset
 * batches on the `(formId, createdAt, id)` index and streamed, up to
 * `PERSONAL_DATA_EXPORT_MAX_ROWS` per file.
 * Gate and limits: src/lib/personal-data-export.ts.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // The stream deadline counts from here (checks, count and audit included).
  const startedAt = Date.now();
  const { id } = await params;
  const listPath = `/forms/${encodeURIComponent(id)}/submissions`;
  const authorized = await authorizePersonalDataExport(request, listPath);
  if (!authorized.ok) return authorized.response;
  const { actor } = authorized;
  const vendorId = actor.vendorId;

  const searchParams = new URL(request.url).searchParams;
  const dates = parseExportDateRange(searchParams);
  if (!dates.ok) return plainTextExportResponse(400, dates.message);
  const verificationRaw = searchParams.get("verification");
  const verification = verificationRaw === "VERIFIED" || verificationRaw === "UNVERIFIED" ? verificationRaw : null;
  const sourceRaw = searchParams.get("source");
  const source = sourceRaw === "LIVE" || sourceRaw === "FORM" ? sourceRaw : null;
  const liveIdRaw = searchParams.get("liveId")?.trim() || null;

  const db = getDb();
  if (!OPAQUE_ID.test(id)) return exportNotFoundResponse("找不到這份報名表。");
  const form = await db.registrationForm.findFirst({ where: { id, vendorId }, select: { id: true } });
  if (!form) return exportNotFoundResponse("找不到這份報名表。");
  let liveId: string | null = null;
  if (liveIdRaw) {
    const live = OPAQUE_ID.test(liveIdRaw)
      ? await db.live.findFirst({ where: { id: liveIdRaw, vendorId }, select: { id: true } })
      : null;
    if (!live) return exportNotFoundResponse("找不到這場直播。");
    liveId = live.id;
  }

  // A15-03: at most two export streams per vendor at once (count included).
  return withPersonalDataExportSlot(request, vendorId, async (slot) => {
    const asOf = new Date();
    const where: Prisma.FormSubmissionWhereInput = {
      formId: form.id,
      form: { vendorId },
      createdAt: exportCreatedAtWhere(dates.range, asOf),
      ...(verification ? { verificationStatus: verification } : {}),
      // A specific live (already proven to be this vendor's) wins over the coarse source filter.
      ...(liveId
        ? { liveId, live: { vendorId } }
        : source === "LIVE" ? { liveId: { not: null } } : source === "FORM" ? { liveId: null } : {}),
    };

    const rowCount = await db.formSubmission.count({ where, take: PERSONAL_DATA_EXPORT_MAX_ROWS + 1 });
    if (rowCount > PERSONAL_DATA_EXPORT_MAX_ROWS) {
      return tooManyRowsResponse("請選擇較短的日期區間，或只匯出單一場直播、單一驗證狀態後分批下載。", PERSONAL_DATA_EXPORT_MAX_ROWS);
    }

    await writePersonalDataExportAudit({
      actor,
      action: "download_registrations_csv",
      targetType: "RegistrationForm",
      targetId: form.id,
      rowCount,
      filters: { verification, source, liveId, from: dates.range.from, to: dates.range.to },
    });

    const batches = keysetBatches(
      (after, take) => db.formSubmission.findMany({
        where: after ? { AND: [where, createdAtDescAfter(after)] } : where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take,
        select: {
          id: true,
          createdAt: true,
          name: true,
          email: true,
          phone: true,
          verificationStatus: true,
          source: true,
          live: { select: { title: true, vendorId: true } },
        },
      }),
      (page) => page.map((row) => [
        csvTaipeiDateTime(row.createdAt),
        row.name,
        row.email,
        row.phone ?? "",
        VERIFICATION_LABELS[row.verificationStatus],
        row.source,
        // Never print another tenant's live title, even for a mis-linked row.
        row.live?.vendorId === vendorId ? row.live.title : "",
      ]),
      { batchSize: PERSONAL_DATA_EXPORT_BATCH_SIZE, maxRows: PERSONAL_DATA_EXPORT_MAX_ROWS, startedAt },
    );

    return csvStreamResponse({ filename: `registrations-${form.id}.csv`, header: REGISTRATION_EXPORT_HEADER, batches, onError: logPersonalDataExportStreamFailure("registrations"), onSettled: slot.releaseWhenStreamSettles() });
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

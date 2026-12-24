import { headers } from "next/headers";
import type { Prisma } from "@prisma/client";
import { getDb } from "@/lib/db";
import { redactedJsonSnapshot } from "@/lib/redaction";
import { getTrustedClientIp } from "@/lib/request-client-ip";

export async function requestAuditMeta() {
  try {
    const headerStore = await headers();
    return {
      ipAddress: getTrustedClientIp(headerStore),
      userAgent: headerStore.get("user-agent"),
    };
  } catch {
    return { ipAddress: null, userAgent: null };
  }
}

type AuditLogInput = {
  vendorId?: string | null;
  actorId?: string | null;
  actorLabel?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
  /** For unauthenticated requests: the User-Agent is free text the sender chose. */
  omitUserAgent?: boolean;
  /** For rows that sum up many requests, where one sender's address would mislead. */
  omitIpAddress?: boolean;
};

async function auditLogData(input: AuditLogInput) {
  const meta = await requestAuditMeta();
  return {
    vendorId: input.vendorId ?? null,
    actorId: input.actorId ?? null,
    actorLabel: input.actorLabel ?? null,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId ?? null,
    before: input.before ?? undefined,
    after: input.after ?? undefined,
    ipAddress: input.omitIpAddress ? null : meta.ipAddress,
    userAgent: input.omitUserAgent ? null : meta.userAgent,
  };
}

export async function writeAuditLog(input: AuditLogInput) {
  await getDb().auditLog.create({ data: await auditLogData(input) });
}

/** Same row as writeAuditLog, written inside the caller's transaction so it commits or rolls back with the change. */
export async function writeAuditLogInTransaction(tx: Pick<Prisma.TransactionClient, "auditLog">, input: AuditLogInput) {
  await tx.auditLog.create({ data: await auditLogData(input) });
}

export function auditSnapshot<T>(value: T): Prisma.InputJsonValue {
  return redactedJsonSnapshot(value);
}

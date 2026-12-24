import { writeAuditLog } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { captureOperationalError } from "@/lib/monitoring";
import { getTrustedClientIp, rateLimitIpBucket } from "@/lib/request-client-ip";

/**
 * A19-05 (follow-up of A4-03): the audit trail of payment callbacks whose
 * signature does not verify. Anyone can POST to those routes, so one AuditLog
 * row per failure let anyone fill the table.
 *
 * Per action and provider, each fixed 10-minute window keeps:
 *
 * - at most `details` rows, at most `detailsPerIp` of them for one source, so
 *   one noisy address cannot hide a second source (for example the provider
 *   itself after a wrong key was deployed);
 * - after that, one summary row each time the failures held back by one
 *   instance reach 1, 10, 100, ... (SUMMARY_STEPS), once per step and window.
 *   `suppressedAtLeast` is a lower bound: instances do not add their counts.
 *
 * Two layers: a per-instance gate, decided synchronously, bounds the database
 * work of a flood to `details + SUMMARY_STEPS.length` attempts per window;
 * the rows already stored are the limit shared by all instances. Instances
 * reading at the same moment can exceed it by a few rows each, never by more
 * than their own gate. The shared rate limiter is not used on purpose: a
 * flood would spend its quota, and some providers do not count at all.
 *
 * Nothing from the unverified request is stored: only the configured provider
 * id, the body's byte count and the trusted client address (no User-Agent).
 */
export const SIGNATURE_FAILURE_AUDIT_LIMITS = { details: 20, detailsPerIp: 5, windowMs: 10 * 60 * 1000 } as const;
const SUMMARY_STEPS = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000] as const;
const SUMMARY_TARGET_TYPE = "PaymentSignatureFailureWindow";

export type SignatureFailureAudit = {
  action: "payment_webhook_signature_failed" | "payment_method_setup_signature_failed";
  actorLabel: string;
  /** The configured adapter's id, never a value from the request. */
  providerId: string;
  bodyBytes: number;
};

const SUMMARY_ACTION = {
  payment_webhook_signature_failed: "payment_webhook_signature_failures_suppressed",
  payment_method_setup_signature_failed: "payment_method_setup_signature_failures_suppressed",
} as const satisfies Record<SignatureFailureAudit["action"], string>;

type InstanceWindow = { start: number; details: number; perIp: Map<string, number>; suppressed: number; writeFailureReported: boolean };
/** Keyed by action and configured provider, so it never grows with requests. */
const instanceWindows = new Map<string, InstanceWindow>();

function instanceWindow(key: string, start: number) {
  const current = instanceWindows.get(key);
  if (current?.start === start) return current;
  const created: InstanceWindow = { start, details: 0, perIp: new Map(), suppressed: 0, writeFailureReported: false };
  instanceWindows.set(key, created);
  return created;
}

function ipBucket(ip: string | null) {
  return ip === null ? "unknown" : rateLimitIpBucket(ip);
}

/** Takes one of this instance's detail attempts; `perIp` holds at most `details` keys. */
function takeInstanceDetail(window: InstanceWindow, bucket: string) {
  const fromIp = window.perIp.get(bucket) ?? 0;
  if (window.details >= SIGNATURE_FAILURE_AUDIT_LIMITS.details || fromIp >= SIGNATURE_FAILURE_AUDIT_LIMITS.detailsPerIp) return false;
  window.details += 1;
  window.perIp.set(bucket, fromIp + 1);
  return true;
}

/** Whether the rows all instances stored in this window leave room; uses the (action, createdAt) index. */
async function storedDetailsLeaveRoom(input: SignatureFailureAudit, start: number, bucket: string) {
  try {
    const stored = await getDb().auditLog.findMany({
      where: { action: input.action, actorLabel: input.actorLabel, createdAt: { gte: new Date(start) } },
      select: { ipAddress: true },
      take: SIGNATURE_FAILURE_AUDIT_LIMITS.details,
    });
    return stored.length < SIGNATURE_FAILURE_AUDIT_LIMITS.details
      && stored.filter((row) => ipBucket(row.ipAddress) === bucket).length < SIGNATURE_FAILURE_AUDIT_LIMITS.detailsPerIp;
  } catch {
    // The instance gate still bounds the rows.
    return true;
  }
}

/** Uses the (targetType, targetId) index; a failed lookup records the step again. */
async function summaryRecorded(targetId: string) {
  try {
    return Boolean(await getDb().auditLog.findFirst({
      where: { targetType: SUMMARY_TARGET_TYPE, targetId },
      select: { id: true },
    }));
  } catch {
    return false;
  }
}

/** Monitoring hears once per window that the trail has a gap; the forged request itself is not an incident. */
function reportWriteFailure(error: unknown, window: InstanceWindow, providerId: string) {
  if (window.writeFailureReported) return;
  window.writeFailureReported = true;
  try {
    captureOperationalError(error, { source: "payment_signature_failure_audit", operation: "write_failed", provider: providerId }, {
      level: "warning", fingerprint: ["payment-signature-failure-audit"],
    });
  } catch {
    // Monitoring must never change the callback's response.
  }
}

/**
 * Records one failed signature within the limits above. Never throws, so the
 * caller's response (401, or the payer's redirect) does not depend on it;
 * verified callbacks never reach it.
 */
export async function recordPaymentSignatureFailure(request: Request, input: SignatureFailureAudit, now = Date.now()) {
  const { windowMs } = SIGNATURE_FAILURE_AUDIT_LIMITS;
  const start = Math.floor(now / windowMs) * windowMs;
  const window = instanceWindow(`${input.action}:${input.providerId}`, start);
  try {
    const bucket = ipBucket(getTrustedClientIp(request));
    if (takeInstanceDetail(window, bucket) && await storedDetailsLeaveRoom(input, start, bucket)) {
      await writeAuditLog({
        actorLabel: input.actorLabel,
        action: input.action,
        targetType: "WebhookEvent",
        before: { providerId: input.providerId, bodyBytes: input.bodyBytes },
        omitUserAgent: true,
      });
      return;
    }

    window.suppressed += 1;
    const step = SUMMARY_STEPS.find((value) => value === window.suppressed);
    if (step === undefined) return;
    const windowStart = new Date(start).toISOString();
    const targetId = `${input.action}:${input.providerId}:${windowStart}:${step}`;
    if (await summaryRecorded(targetId)) return;
    await writeAuditLog({
      actorLabel: input.actorLabel,
      action: SUMMARY_ACTION[input.action],
      targetType: SUMMARY_TARGET_TYPE,
      targetId,
      after: { providerId: input.providerId, suppressedAtLeast: step, windowStart, windowMinutes: windowMs / 60_000 },
      omitUserAgent: true,
      omitIpAddress: true,
    });
  } catch (error) {
    // The audit trail must never change the callback's response.
    reportWriteFailure(error, window, input.providerId);
  }
}

export function resetPaymentSignatureFailureAuditForTests() {
  instanceWindows.clear();
}

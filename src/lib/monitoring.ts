import * as Sentry from "@sentry/nextjs";
import { randomUUID } from "node:crypto";

export type OperationalErrorCategory =
  | "authentication"
  | "tls"
  | "network-timeout"
  | "connection-refused"
  | "provider-rejected"
  | "unknown";

type SafeOperationalDiagnostic = {
  category: OperationalErrorCategory;
  code: string;
};

type CaptureOperationalErrorOptions = {
  fingerprint?: string[];
  level?: "warning" | "error" | "fatal";
};

export type SyntheticMonitoringResult = {
  captured: boolean;
  flushed: boolean;
};

const SYNTHETIC_MONITORING_FLUSH_TIMEOUT_MS = 5_000;

const SAFE_CONTEXT_KEYS = new Set([
  "source",
  "operation",
  "environment",
  "provider",
  "checkedAt",
  "status",
  // Signed provider result codes only (for example PAYUNi UPP02086 or TradeStatus 2).
  // Values still pass SAFE_CONTEXT_VALUE; never card data, tokens or messages.
  "callbackSource",
  "providerOuterStatusMismatch",
  "providerStatus",
  "providerMessageCode",
  "providerTradeStatus",
  "providerResCode",
  "providerPaymentType",
  "webhookEventId",
  // Rate limit provider alerts (A8-02): how many alerts this instance held
  // back since the last one. A count only.
  "suppressedEvents",
  // A8-03: server-generated RefundRecord id (cuid), so an unbooked PayUni
  // refund stays traceable even when its reconciliation event was not written.
  "refundRecordId",
  // A22-04: server-generated PaymentTransaction id (cuid) of a chargeback
  // notice with nothing to correct, so finance finds the order.
  "paymentTransactionId",
  // A9-03: how many rows of a personal-data export fell back to masked values.
  // A count only.
  "undecryptableCount",
]);
const SAFE_CONTEXT_VALUE = /^[A-Za-z0-9_.:@+-]{1,80}$/;

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function classifyOperationalError(message: string): OperationalErrorCategory {
  if (/\b(tls|ssl|certificate|x509|handshake)\b/i.test(message)) return "tls";
  if (/\b(authentication failed|password authentication failed|invalid password|unauthorized)\b/i.test(message)) {
    return "authentication";
  }
  if (/\b(timeout|timed out|deadline has elapsed|aborterror)\b/i.test(message)) return "network-timeout";
  if (/\b(connection refused|econnrefused)\b/i.test(message)) return "connection-refused";
  if (/\b(provider[_ -]?rejected|upstream rejected|http (4|5)\d{2})\b/i.test(message)) {
    return "provider-rejected";
  }
  return "unknown";
}

function getSafeErrorCode(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error)) return "unavailable";
  const code = String(error.code);
  return /^(P\d{4}|E[A-Z0-9_]{2,31})$/.test(code) ? code : "unavailable";
}

function getSafeDiagnostic(error: unknown): SafeOperationalDiagnostic {
  return {
    // The original message is inspected only to choose a fixed enum. It is
    // never included in Sentry, console output, or the public response.
    category: classifyOperationalError(getErrorMessage(error)),
    code: getSafeErrorCode(error),
  };
}

function getSafeContext(context: Record<string, unknown> | undefined) {
  if (!context) return {};

  return Object.entries(context).reduce<Record<string, string | number | boolean>>(
    (safeContext, [key, value]) => {
      if (!SAFE_CONTEXT_KEYS.has(key)) return safeContext;
      if (typeof value === "number" && Number.isFinite(value)) {
        safeContext[key] = value;
      } else if (typeof value === "boolean") {
        safeContext[key] = value;
      } else if (typeof value === "string" && SAFE_CONTEXT_VALUE.test(value)) {
        safeContext[key] = value;
      }
      return safeContext;
    },
    {},
  );
}

export function captureOperationalError(
  error: unknown,
  context?: Record<string, unknown>,
  options?: CaptureOperationalErrorOptions,
) {
  const safePayload = {
    event: "operational_error",
    ...getSafeDiagnostic(error),
    ...getSafeContext(context),
  };

  if (process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN) {
    const safeError = new Error("Operational error");
    safeError.name = "OperationalError";
    return Sentry.captureException(safeError, {
      extra: safePayload,
      ...(options?.fingerprint ? { fingerprint: options.fingerprint } : {}),
      ...(options?.level ? { level: options.level } : {}),
    });
  }

  if (process.env.NODE_ENV !== "test") {
    console.error("operational_error", safePayload);
  }

  return undefined;
}

/**
 * Emit an isolated smoke issue and wait for transport delivery before the
 * serverless request ends. The random UUID is used only as a Sentry grouping
 * fingerprint; it contains no request, customer, or credential data.
 */
export async function captureSyntheticMonitoringError(
  context: Record<string, unknown>,
): Promise<SyntheticMonitoringResult> {
  const eventId = captureOperationalError(
    new Error("CelebrateDeal synthetic monitoring smoke test"),
    context,
    {
      fingerprint: ["celebratedeal-ops-smoke", randomUUID()],
      level: "fatal",
    },
  );

  if (!eventId) return { captured: false, flushed: false };

  const flushed = await Sentry.flush(SYNTHETIC_MONITORING_FLUSH_TIMEOUT_MS);
  return { captured: true, flushed };
}

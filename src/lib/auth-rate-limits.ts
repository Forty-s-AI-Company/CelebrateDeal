import { createHash, createHmac } from "node:crypto";
import { LOGIN_EMAIL_MAX_LENGTH } from "@/lib/account-email-change-token";
import { isExplicitLocalE2eRuntime } from "@/lib/app-url";
import { DERIVED_KEY_ROTATIONS } from "@/lib/derived-key-purposes";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";

const DEFAULT_LOGIN_SOURCE_LIMIT = 20;
const LOCAL_E2E_LOGIN_SOURCE_LIMIT = 200;

/**
 * Longest e-mail address the login accepts: the same bound as registration,
 * the login email change and the database CHECK constraints, so every account
 * that can exist can sign in. Anything longer is a failed login before it
 * reaches a limiter key, the account counter or an audit row (A8-02 MAJOR-2).
 */
export const MAX_LOGIN_EMAIL_LENGTH = LOGIN_EMAIL_MAX_LENGTH;

/**
 * Returns the source-wide login limit for the explicitly controlled local E2E
 * runtime. The environment is passed by the caller so this decision is made
 * at request time instead of being fixed during module evaluation or build.
 */
export function getLoginSourceLimit(env: NodeJS.ProcessEnv) {
  return isExplicitLocalE2eRuntime(env)
    ? LOCAL_E2E_LOGIN_SOURCE_LIMIT
    : DEFAULT_LOGIN_SOURCE_LIMIT;
}

/**
 * Limiter key for one source and one normalized login e-mail (A8-02 MAJOR-2,
 * MINOR-6). The address is an HMAC under a purpose key from the shared KDF
 * (`deriveSensitiveDataKey`; the root secret itself never reaches this
 * module), so Upstash holds neither the address nor anything a dictionary of
 * addresses could reverse, and the key length is fixed. Without a configured
 * root secret (local development only) it falls back to an unkeyed SHA-256; a
 * deployment without it fails here, as every other keyed hash does.
 */
export function loginSourceEmailRateLimitKey(normalizedEmail: string, env: NodeJS.ProcessEnv = process.env) {
  let digest: string;
  try {
    digest = createHmac("sha256", deriveSensitiveDataKey(DERIVED_KEY_ROTATIONS.loginSourceEmailRateLimit.current))
      .update(normalizedEmail)
      .digest("hex");
  } catch (error) {
    if (env.NODE_ENV === "production") throw error;
    digest = createHash("sha256").update(`login-source-email\u0000${normalizedEmail}`).digest("hex");
  }
  return `login-source-email:${digest.slice(0, 32)}`;
}

/**
 * The e-mail as written to a failed-login audit row: at most
 * MAX_LOGIN_EMAIL_LENGTH characters, with `emailTruncated` when it was cut.
 */
export function loginAuditEmail(normalizedEmail: string) {
  return normalizedEmail.length > MAX_LOGIN_EMAIL_LENGTH
    ? { email: normalizedEmail.slice(0, MAX_LOGIN_EMAIL_LENGTH), emailTruncated: true as const }
    : { email: normalizedEmail };
}

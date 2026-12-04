import { safeInternalPathOr } from "@/lib/safe-internal-path";
import { isWp4BoundNonProductionRuntime } from "./wp4-runtime-boundary";
import { WP4_SANDBOX_FIXTURE } from "./wp4-sandbox-fixture";
import { createHash, randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { Prisma, User, VendorMember } from "@prisma/client";
import { betaAgreementGatePath, betaAgreementPending } from "@/lib/beta-agreement";
import { getDb } from "@/lib/db";
import { decryptMfaSecret } from "@/lib/mfa";
import { mfaEnrollmentGatePath, mfaEnrollmentRequiredFor, mfaEnrollmentReturnPath, REQUEST_PATH_HEADER } from "@/lib/mfa-enrollment-enforcement";
import { verifyPasswordAsync } from "@/lib/password";
import { isVendorBackofficeRole, isVendorPartnerRole, PARTNER_PORTAL_PATH, signedInHomePath } from "@/lib/vendor-roles";
import { isVendorSuspended, VENDOR_SUSPENDED_PATH } from "@/lib/vendor-suspension-state";
import {
  LEGACY_AUTH_COOKIE_ISSUED_BEFORE,
  PLATFORM_ADMIN_SESSION_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  legacySessionCookieAllowed,
  readSessionCookie,
  readSessionCookieToken,
} from "@/lib/session-cookie";

// Cookie writes and deletes go through @/lib/session-cookie (F-036).
export { AUTH_COOKIE, LEGACY_AUTH_COOKIE, sessionCookieOptions } from "@/lib/session-cookie";
export const LEGACY_VENDOR_COOKIE = "celebrate_vendor_id";
export const WP4_PREVIEW_SESSION_TTL_SECONDS = 15 * 60;
const FINANCE_ROLES = ["owner", "admin", "accountant"] as const;
const VENDOR_MANAGER_ROLES = ["owner", "admin"] as const;
const VENDOR_SUPPORT_ROLES = ["owner", "admin", "support"] as const;
const PLATFORM_ROLES = ["platform_admin"] as const;
const ACTIVE_MEMBER_STATUS = "active";
// A fixed, valid scrypt record makes unknown-account logins perform the same
// asynchronous password derivation as known accounts without creating a
// request-time synchronous hash.
const DUMMY_PASSWORD_HASH =
  "scrypt:000102030405060708090a0b0c0d0e0f:65c37c85e9aefa50a1f444621f7edb56f3b1e94a9ef3928cb01f59a6153d44286c55fb3532d67eb6f759e734c8c06a07918d5ae25593811db1727a668938246d";

type VendorWithTracking = Prisma.VendorGetPayload<{ include: { tracking: true } }>;
type UserWithMemberships = Prisma.UserGetPayload<{
  include: { memberships: { include: { vendor: { include: { tracking: true } } } }; mfaFactor: true; recoveryCodes: true };
}>;

export type FinanceActor = Pick<VendorMember, "id" | "role"> | { id: string; role: "platform_admin" };

function sessionTokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function newSessionToken() {
  return randomBytes(32).toString("base64url");
}

/**
 * F-036: a platform administrator's session ends 24 hours after it was
 * created; every other back-office session keeps the 14-day lifetime. Applied
 * both when the session is issued and when it is read, so sessions issued
 * before this rule (or before a promotion to platform admin) also end.
 */
export function sessionTtlSecondsFor(user: Pick<User, "platformRole">) {
  return isPlatformAdmin(user) ? PLATFORM_ADMIN_SESSION_TTL_SECONDS : SESSION_TTL_SECONDS;
}

function sessionLifetimeExceeded(
  session: { createdAt: Date },
  user: Pick<User, "platformRole">,
  now = Date.now(),
) {
  return session.createdAt.getTime() + sessionTtlSecondsFor(user) * 1_000 <= now;
}

function isActiveUser(user: Pick<User, "status">) {
  return user.status === "active";
}

function isPlatformAdmin(user: Pick<User, "platformRole">) {
  return PLATFORM_ROLES.includes(user.platformRole as (typeof PLATFORM_ROLES)[number]);
}

function isFinanceRole(role?: string | null) {
  return Boolean(role && FINANCE_ROLES.includes(role as (typeof FINANCE_ROLES)[number]));
}

function safeMfaNextPath(value: string, fallback = "/billing/usage") {
  return safeInternalPathOr(value, fallback);
}

function activeMemberships(user: UserWithMemberships) {
  return user.memberships.filter((membership) => membership.status === ACTIVE_MEMBER_STATUS);
}

/**
 * A partner membership never becomes the current vendor context, so every
 * guard and route that reads the session's vendor or member denies partners
 * without its own role check. Every other role keeps the previous behaviour
 * and is judged by the role-specific guards.
 */
function chooseVendor(user: UserWithMemberships, sessionVendorId?: string | null) {
  const backoffice = activeMemberships(user).filter((membership) => isVendorBackofficeRole(membership.role));
  const selected = sessionVendorId
    ? backoffice.find((membership) => membership.vendorId === sessionVendorId)
    : null;
  // Without an explicit session vendor, prefer a tenant that is not suspended
  // (F-036); the session's own vendor is honoured even when it is suspended.
  return selected ?? backoffice.find((membership) => !isVendorSuspended(membership.vendor)) ?? backoffice[0] ?? null;
}

type ChosenMembership = ReturnType<typeof chooseVendor>;

/**
 * F-036 single checkpoint: a suspended vendor never becomes the vendor
 * context, and neither does its membership. Every guard, page, Server Action
 * and API route that reads `vendor`/`member` therefore denies by default;
 * `suspendedVendor` only tells the shell to show the "商家已暫停" page.
 */
function vendorContext(selected: ChosenMembership) {
  if (selected && isVendorSuspended(selected.vendor)) {
    return {
      vendor: null,
      member: null,
      suspendedVendor: { id: selected.vendor.id, name: selected.vendor.name, suspendedAt: selected.vendor.suspendedAt as Date },
    };
  }
  return { vendor: selected?.vendor ?? null, member: selected, suspendedVendor: null };
}

/**
 * A9-b: an owner/accountant without a factor, while MFA_ENROLLMENT_ENFORCED
 * is on, never gets a vendor context either (same deny-by-default as F-036).
 * The hold keeps which vendor and role are held, for the setup page and the
 * enrolment audit entry only; it never authorizes anything.
 */
function mfaEnrollmentHold(user: UserWithMemberships, context: ReturnType<typeof vendorContext>) {
  if (!context.member) return null;
  const required = mfaEnrollmentRequiredFor({
    hasFactor: Boolean(user.mfaFactor),
    role: context.member.role,
  });
  return required ? { vendorId: context.member.vendorId, role: context.member.role } : null;
}

/**
 * Where a held member goes back to after enrolment: the caller's own path,
 * else the page the request was for, else none. The header is trustworthy
 * only inside the proxy matcher (src/proxy.ts overwrites it there); `/api/*`
 * is outside it, so API routes pass their own `nextPath`. Either value is
 * still checked by mfaEnrollmentReturnPath.
 */
async function mfaEnrollmentGateFor(nextPath?: string) {
  const explicit = mfaEnrollmentReturnPath(nextPath);
  if (explicit) return mfaEnrollmentGatePath(explicit);
  let requested: string | null = null;
  try {
    requested = (await headers()).get(REQUEST_PATH_HEADER);
  } catch {
    // No request headers (for example outside a request): no return path.
  }
  return mfaEnrollmentGatePath(mfaEnrollmentReturnPath(requested));
}

/** At least one active partner membership and no active non-partner membership. */
function isPartnerPortalOnly(user: UserWithMemberships, selected: unknown) {
  return !selected && !isPlatformAdmin(user) && activeMemberships(user).some((membership) => isVendorPartnerRole(membership.role));
}

async function createSession({
  userId,
  vendorId,
  ipAddress,
  userAgent,
  mfaVerifiedAt = null,
  ttlSeconds = SESSION_TTL_SECONDS,
  updateLastLogin = true,
}: {
  userId: string;
  vendorId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  mfaVerifiedAt?: Date | null;
  ttlSeconds?: number;
  updateLastLogin?: boolean;
}) {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  await getDb().userSession.create({
    data: {
      userId,
      vendorId: vendorId ?? null,
      tokenHash: sessionTokenHash(token),
      ipAddress,
      userAgent,
      // 呼叫端只能在已完成其自身驗證流程後指定此值；與 session 建立同一筆
      // insert，避免先建立未驗證 session 再補寫的短暫狀態。
      mfaVerifiedAt,
      expiresAt,
    },
  });

  if (updateLastLogin) {
    await getDb().user.update({
      where: { id: userId },
      data: { lastLoginAt: new Date() },
    });
  }

  return { token, expiresAt };
}

export async function createUserSession({
  userId,
  vendorId,
  ipAddress,
  userAgent,
  platformRole,
}: {
  userId: string;
  vendorId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Shortens a platform administrator's session (F-036); reads also enforce it. */
  platformRole?: string | null;
}) {
  // 一般登入流程永遠從未通過 MFA 的 session 開始；不得由一般 caller 覆寫。
  return createSession({
    userId,
    vendorId,
    ipAddress,
    userAgent,
    mfaVerifiedAt: null,
    ttlSeconds: sessionTtlSecondsFor({ platformRole: platformRole ?? "none" }),
  });
}

/**
 * LINE Login (`/api/auth/line/callback`, login mode only). The session is
 * inserted in one transaction that first locks the User row `FOR UPDATE`
 * (the same lock a login email change revert or password reset takes when it
 * revokes LINE identities) and re-checks, under it, that the account is
 * active and this identity is still linked to it. Returns null otherwise.
 */
export async function createUserSessionForLineIdentity({
  identityId,
  userId,
  vendorId,
  ipAddress,
  userAgent,
}: {
  identityId: string;
  userId: string;
  vendorId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}) {
  const token = newSessionToken();
  let expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  const created = await getDb().$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; platformRole: string }>>`SELECT "id", "platformRole" FROM "User" WHERE "id" = ${userId} AND "status" = 'active' FOR UPDATE`;
    if (locked.length !== 1) return false;
    expiresAt = new Date(Date.now() + sessionTtlSecondsFor(locked[0]!) * 1000);
    const identity = await tx.lineUserIdentity.findFirst({
      where: { id: identityId, vendorId, subjectType: "user", subjectId: userId, revokedAt: null },
      select: { id: true },
    });
    if (!identity) return false;
    await tx.userSession.create({
      data: { userId, vendorId, tokenHash: sessionTokenHash(token), ipAddress, userAgent, mfaVerifiedAt: null, expiresAt },
    });
    await tx.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
    return true;
  }, { maxWait: 5_000, timeout: 10_000 });
  return created ? { token, expiresAt } : null;
}

/**
 * WP4 受控 Preview runner 專用。此 guard 放在 session helper 內，避免 route
 * 以外的任何一般產品呼叫端取得建立 MFA-verified session 的能力。
 */
export async function createWp4PreviewMfaVerifiedSession({
  userId,
  vendorId,
}: {
  userId: string;
  vendorId: string;
}) {
  if (!isWp4BoundNonProductionRuntime() || userId !== WP4_SANDBOX_FIXTURE.userId
    || vendorId !== WP4_SANDBOX_FIXTURE.vendorId) {
    throw new Error("WP4 preview session creation is disabled");
  }
  // A runner cannot reactivate a disabled owner or confer another tenant's MFA.
  const member = await getDb().vendorMember.findFirst({
    where: { vendorId, userId, role: "owner", status: "active", deactivatedAt: null, user: { status: "active" } },
    select: { id: true },
  });
  if (!member) throw new Error("WP4 preview owner is unavailable");

  return createSession({
    userId,
    vendorId,
    mfaVerifiedAt: new Date(),
    ttlSeconds: WP4_PREVIEW_SESSION_TTL_SECONDS,
    updateLastLogin: false,
  });
}

export async function revokeCurrentSession() {
  const cookieStore = await cookies();
  const token = readSessionCookieToken(cookieStore);
  if (token) {
    await getDb().userSession.updateMany({
      where: {
        tokenHash: sessionTokenHash(token),
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
  }
}

export async function getCurrentAuth(options: { allowUnverifiedMfa?: boolean } = {}) {
  const cookieStore = await cookies();
  const cookie = readSessionCookie(cookieStore);

  if (!cookie) {
    return null;
  }
  const { token } = cookie;

  const session = await getDb().userSession.findUnique({
    where: { tokenHash: sessionTokenHash(token) },
    include: {
      user: {
        include: {
          memberships: {
            include: { vendor: { include: { tracking: true } } },
            orderBy: { createdAt: "asc" },
          },
          mfaFactor: true,
          recoveryCodes: true,
        },
      },
      vendor: { include: { tracking: true } },
    },
  });

  if (
    !session
    || session.revokedAt
    || session.expiresAt <= new Date()
    || !isActiveUser(session.user)
    || sessionLifetimeExceeded(session, session.user)
    // F-036: the pre-rename cookie name only carries sessions created before the rollout.
    || (cookie.legacy && !legacySessionCookieAllowed(session))
  ) {
    return null;
  }

  // A factor exists only after enrollment's TOTP confirmation. Pending setup
  // lives in a separate cookie and must never block an account. Direct API
  // callers receive no authenticated actor until an enabled factor is verified.
  if (session.user.mfaFactor && !session.mfaVerifiedAt && !options.allowUnverifiedMfa) {
    return null;
  }

  const selectedMembership = chooseVendor(session.user, session.vendorId);
  const context = vendorContext(selectedMembership);
  const mfaEnrollmentPending = mfaEnrollmentHold(session.user, context);
  const { vendor, member, suspendedVendor } = mfaEnrollmentPending
    ? { ...context, vendor: null, member: null }
    : context;

  return {
    session,
    user: session.user,
    vendor,
    member,
    // F-036: set only when the selected vendor is suspended; vendor and member are then null.
    suspendedVendor,
    // A9-b: set only while enrolment is enforced for the selected membership; vendor and member are then null.
    mfaEnrollmentRequired: Boolean(mfaEnrollmentPending),
    mfaEnrollmentPending,
    isPlatformAdmin: isPlatformAdmin(session.user),
    // Judged on the raw selection so a suspended back-office member is never treated as partner-only.
    partnerPortalOnly: isPartnerPortalOnly(session.user, selectedMembership),
    isMfaVerified: Boolean(session.mfaVerifiedAt),
  };
}

export async function getCurrentVendor() {
  const auth = await getCurrentAuth();
  return auth?.vendor ?? null;
}

export async function requireAuth(options: { allowUnverifiedMfa?: boolean; nextPath?: string } = {}) {
  const auth = await getCurrentAuth({ allowUnverifiedMfa: true });
  if (!auth) {
    redirect("/login");
  }
  if (auth.user.mfaFactor && !auth.isMfaVerified && !options.allowUnverifiedMfa) {
    const fallback = signedInHomePath(auth);
    const next = safeMfaNextPath(options.nextPath ?? fallback, fallback);
    redirect(`/mfa/verify?next=${encodeURIComponent(next)}`);
  }
  return auth;
}

export async function requireVendorContext(nextPath?: string, fallbackPath = "/dashboard") {
  const auth = await requireAuth({ nextPath: nextPath ? safeMfaNextPath(nextPath, fallbackPath) : undefined });
  // F-036: every back-office page, layout and Server Action of a suspended vendor ends here.
  if (auth.suspendedVendor) redirect(VENDOR_SUSPENDED_PATH);
  // A9-b: an owner/accountant without a factor enrols first (MFA_ENROLLMENT_ENFORCED).
  if (auth.mfaEnrollmentRequired) redirect(await mfaEnrollmentGateFor(nextPath));
  // Defense in depth: getCurrentAuth never selects a partner member.
  if (!auth.vendor || !auth.member || !isVendorBackofficeRole(auth.member.role)) {
    redirect(auth.isPlatformAdmin ? "/admin/billing/dashboard" : auth.partnerPortalOnly ? PARTNER_PORTAL_PATH : "/login?error=no_vendor");
  }
  // O-11: every back-office page, layout and Server Action waits for the
  // vendor's acceptance of the current 封測合作協議 (src/lib/beta-agreement.ts).
  if (await betaAgreementPending(auth, auth.vendor.id)) {
    redirect(betaAgreementGatePath(nextPath ? safeMfaNextPath(nextPath, fallbackPath) : undefined));
  }

  return {
    auth,
    vendor: auth.vendor as VendorWithTracking,
  };
}

export async function requireVendor() {
  return (await requireVendorContext()).vendor;
}

export async function requireVendorManagerContext(nextPath?: string) {
  const { auth, vendor } = await requireVendorContext(nextPath, "/orders");
  const role = auth.member?.role;
  if (
    !auth.member
    || auth.member.status !== ACTIVE_MEMBER_STATUS
    || !VENDOR_MANAGER_ROLES.includes(role as (typeof VENDOR_MANAGER_ROLES)[number])
  ) {
    redirect("/dashboard?error=insufficient_role");
  }

  return { auth, vendor };
}

export async function requireVendorManager() {
  return (await requireVendorManagerContext()).vendor;
}

export async function requireVendorSupportContext(nextPath?: string) {
  const { auth, vendor } = await requireVendorContext(nextPath, "/support-cases");
  const role = auth.member?.role;
  if (
    !auth.member
    || auth.member.status !== ACTIVE_MEMBER_STATUS
    || !VENDOR_SUPPORT_ROLES.includes(role as (typeof VENDOR_SUPPORT_ROLES)[number])
  ) {
    redirect("/dashboard?error=insufficient_role");
  }

  return { auth, vendor };
}

/**
 * Support-role guard that also hands back the active membership. It does not
 * demand MFA; high-risk mutations call `requireRecentMfa` from
 * `@/lib/recent-mfa` explicitly (F-027).
 */
export async function requireVendorSupportMember(nextPath = "/support-cases") {
  const { auth, vendor } = await requireVendorSupportContext(nextPath);

  return {
    auth,
    user: auth.user,
    vendor,
    member: auth.member!,
  };
}

/** Manager-role guard returning the active membership; see requireVendorSupportMember. */
export async function requireVendorManagerMember(nextPath = "/orders") {
  const { auth, vendor } = await requireVendorManagerContext(nextPath);

  return {
    auth,
    user: auth.user,
    vendor,
    member: auth.member!,
  };
}

export async function requireFinanceAdmin() {
  const auth = await requireAuth({ nextPath: "/admin/billing/dashboard" });

  // `/admin`、退款、月結、出款與 webhook 重送都是平台層級操作。
  // 商家 owner/admin/accountant 另有 tenant-scoped `/billing` 畫面，不能因
  // 角色名稱含財務權限就取得跨商家的平台後台資料。
  if (!auth.isPlatformAdmin) {
    redirect("/dashboard");
  }

  // Platform access requires a confirmed factor, even if an old session still
  // carries a verification timestamp. Enrollment itself uses requireAuth so
  // an administrator can finish setup without looping through this guard.
  if (!auth.user.mfaFactor) {
    redirect("/mfa/setup?next=%2Fadmin%2Fbilling%2Fdashboard");
  }

  return {
    user: auth.user,
    // Exposed so platform mutations can demand a recent MFA step-up (requireRecentMfa).
    session: auth.session,
    vendor: auth.vendor,
    member: { id: auth.user.id, role: "platform_admin" } as FinanceActor,
    isPlatformAdmin: true,
  };
}

export async function requireVendorFinance(nextPath = "/billing/usage") {
  const { auth, vendor } = await requireVendorContext(nextPath, "/billing/usage");
  const member = auth.member;

  if (
    !member
    || member.status !== ACTIVE_MEMBER_STATUS
    || !isFinanceRole(member.role)
  ) {
    redirect("/dashboard?error=insufficient_role");
  }

  return {
    user: auth.user,
    session: auth.session,
    vendor,
    member,
  };
}

export async function requireVendorOwnerFinance(nextPath = "/billing/plans") {
  const context = await requireVendorFinance(nextPath);
  if (context.member.role !== "owner") {
    redirect("/settings/security?error=owner_required");
  }

  return context;
}

export async function requireVendorOwner() {
  const auth = await requireAuth();

  if (auth.suspendedVendor) redirect(VENDOR_SUSPENDED_PATH);
  if (auth.mfaEnrollmentRequired) redirect(await mfaEnrollmentGateFor());
  if (auth.partnerPortalOnly) redirect(PARTNER_PORTAL_PATH);
  if (!auth.vendor || !auth.member || auth.member.status !== ACTIVE_MEMBER_STATUS || auth.member.role !== "owner") {
    redirect("/settings/security?error=owner_required");
  }
  if (await betaAgreementPending(auth, auth.vendor.id)) redirect(betaAgreementGatePath());

  return {
    user: auth.user,
    session: auth.session,
    vendor: auth.vendor,
    member: auth.member,
  };
}

export async function authenticateUser(email: string, password: string) {
  const user = await getDb().user.findUnique({
    where: { email },
    include: {
      memberships: {
        include: { vendor: { include: { tracking: true } } },
        orderBy: { createdAt: "asc" },
      },
      mfaFactor: true,
      recoveryCodes: true,
    },
  });

  const passwordMatches = await verifyPasswordAsync(
    password,
    user?.passwordHash ?? DUMMY_PASSWORD_HASH,
  );
  if (!user || !isActiveUser(user) || !passwordMatches) {
    return null;
  }

  const membership = chooseVendor(user);
  const { vendor, member, suspendedVendor } = vendorContext(membership);
  return {
    user,
    vendor,
    member,
    // F-036: sign-in still succeeds; the session records the suspended vendor and lands on the suspended page.
    suspendedVendor,
    isPlatformAdmin: isPlatformAdmin(user),
    partnerPortalOnly: isPartnerPortalOnly(user, membership),
    // Recorded on a partner-only session so deactivating that membership
    // revokes it like any other member's session.
    partnerVendorId: membership ? null : activeMemberships(user).find((candidate) => isVendorPartnerRole(candidate.role))?.vendorId ?? null,
  };
}

export async function markCurrentSessionMfaVerified() {
  const cookieStore = await cookies();
  const cookie = readSessionCookie(cookieStore);
  if (!cookie) {
    return;
  }

  await getDb().userSession.updateMany({
    where: {
      tokenHash: sessionTokenHash(cookie.token),
      revokedAt: null,
      // Same rule as getCurrentAuth: a legacy-name token never verifies a post-rollout session.
      ...(cookie.legacy ? { createdAt: { lt: LEGACY_AUTH_COOKIE_ISSUED_BEFORE } } : {}),
    },
    data: { mfaVerifiedAt: new Date() },
  });
}

export async function getCurrentUserMfaSecret(userId: string) {
  const factor = await getDb().userMfaFactor.findUnique({ where: { userId } });
  return factor ? decryptMfaSecret(factor.secretEncrypted) : null;
}

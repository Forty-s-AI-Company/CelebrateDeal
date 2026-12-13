import { createHmac, randomInt } from "node:crypto";
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { consumeAccountRateLimit, refundAccountRateLimit, type RefundableAccountRateLimitScope } from "@/lib/account-rate-limit";
import { DERIVED_KEY_ROTATIONS } from "@/lib/derived-key-rotation";
import { deriveSensitiveDataKey } from "@/lib/sensitive-data";
import { requireSameOriginRequest, readJsonBody } from "@/lib/api-security";
import { getTrustedClientIp, rateLimitIpBucket } from "@/lib/request-client-ip";
import { getDb } from "@/lib/db";
import { FORM_SUBMISSION_CHAT_SESSION_COOKIE, verifyFormSubmissionChatSessionToken } from "@/lib/form-submission-chat-session";
import { normalizeInteractionEventDraft, type AdvancedInteractionMetadata } from "@/lib/interaction-event";
import {
  createInteractionBearer,
  FLASH_VOUCHER_COOKIE,
  FLASH_VOUCHER_TTL_MS,
  hashInteractionBearer,
} from "@/lib/live-interaction";
import {
  hasActiveLiveViewerSession,
  hashLiveViewerToken,
  liveAdmissionRetryDelayMs,
  liveViewerTokenFromRequest,
} from "@/lib/live-quota-admission";
import { checkRateLimit } from "@/lib/rate-limit";
import { retryableBusyResponse } from "@/lib/retryable-busy-response";
import { isTransientDbBusy } from "@/lib/serializable-retry";
import { liveViewerPassFromRequest, verifyLiveViewerPass } from "@/lib/live-viewer-pass";
import { resolveLiveRuntime } from "@/lib/live-runtime-state";
import { interactionConfiguration, projectInteractionRun, readViewerInteractionState } from "@/lib/live-interaction-viewer-state";
import { EVERGREEN_ACTIVATION_SELECT, isActiveEvergreenLive, type EvergreenActivationRecord } from "@/lib/evergreen-activation";
import { normalizeLiveQuestionBody, normalizeLiveQuestionDisplayName } from "@/lib/live-question";
import { FLASH_SALE_COOKIE, FlashSaleUnavailableError, resolveFlashSaleQuote } from "@/lib/live-flash-sale";

const Identifier = z.string().trim().min(1).max(128);
const OpenRequest = z.object({
  action: z.literal("open"),
  vendorId: Identifier,
  liveId: Identifier,
  eventId: Identifier,
}).strict();
const RespondRequest = z.object({
  action: z.literal("respond"),
  vendorId: Identifier,
  liveId: Identifier,
  runId: Identifier,
  value: z.union([
    z.string().trim().min(1).max(160),
    z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  ]),
  displayName: z.string().trim().min(1).max(80).optional(),
}).strict();
const AskQuestionRequest = z.object({
  action: z.literal("ask_question"),
  vendorId: Identifier,
  liveId: Identifier,
  body: z.string(),
  displayName: z.string().optional(),
}).strict();
const RequestBody = z.discriminatedUnion("action", [OpenRequest, RespondRequest, AskQuestionRequest]);

function requestCookie(request: Request, name: string) {
  for (const segment of (request.headers.get("cookie") ?? "").split(";").slice(0, 100)) {
    const separator = segment.indexOf("=");
    if (separator > 0 && segment.slice(0, separator).trim() === name) return segment.slice(separator + 1).trim();
  }
  return null;
}

/**
 * The caller's verified registration for this Live, taken only from the signed,
 * httpOnly registration session cookie and re-read from the database (the form
 * must belong to this vendor and the registration must be VERIFIED). A display
 * name or the viewer token is never an identity here.
 */
async function verifiedDrawRegistration(
  db: Pick<Prisma.TransactionClient, "formSubmission">,
  request: Request,
  input: { vendorId: string; liveId: string },
) {
  // Checkout consumes its attribution cookie; the verified signed session survives it.
  const token = requestCookie(request, FORM_SUBMISSION_CHAT_SESSION_COOKIE);
  const claim = token ? verifyFormSubmissionChatSessionToken(token) : null;
  if (!claim) return null;
  const registration = await db.formSubmission.findFirst({
    where: {
      id: claim.submissionId,
      liveId: input.liveId,
      verificationStatus: "VERIFIED",
      form: { vendorId: input.vendorId },
    },
    select: { id: true },
  });
  return registration?.id ?? null;
}

/** Whether that registration paid for a product sold in this Live (purchased-only draws). */
async function registrationPurchasedInLive(
  tx: Prisma.TransactionClient,
  registrationId: string | null,
  input: { vendorId: string; liveId: string },
) {
  if (!registrationId) return null;
  const purchase = await tx.paymentTransaction.findFirst({
    where: {
      vendorId: input.vendorId,
      status: "paid",
      metadata: { path: ["formSubmissionId"], equals: registrationId },
      primaryCommerceOrder: {
        is: {
          vendorId: input.vendorId,
          status: "paid",
          items: {
            some: {
              product: {
                is: {
                  liveProducts: { some: { vendorId: input.vendorId, liveId: input.liveId } },
                },
              },
            },
          },
        },
      },
    },
    select: { id: true },
  });
  return purchase ? registrationId : null;
}

type DrawCharge = { scope: RefundableAccountRateLimitScope; subject: string };

/** Keyed (HMAC) so the stored bucket key cannot be brute-forced back to an IP address. */
function drawEntrySourceKey(message: string) {
  return createHmac("sha256", deriveSensitiveDataKey(DERIVED_KEY_ROTATIONS.liveDrawEntrySource.current)).update(message).digest("hex");
}

async function refundDrawCharges(charges: readonly DrawCharge[]) {
  for (const charge of charges) {
    try {
      await refundAccountRateLimit(charge.scope, charge.subject);
    } catch {
      // Best effort: a failed refund leaves the viewer one attempt short, never over.
    }
  }
}

function drawSourceRefusal(status: number, code: string) {
  const error = code === "busy" ? "Draw entry unavailable, retry" : "Draw entry limit reached for this network";
  const headers = { "Cache-Control": "private, no-store" };
  // A14-01: a busy draw source is retryable like every other busy answer.
  if (code === "busy") return retryableBusyResponse(status, { error, code }, 1, headers);
  return NextResponse.json({ error, code }, { status, headers });
}

/**
 * A7-06: a viewer with no verified registration is identified only by the
 * admission cookie, which clearing the browser's cookies replaces. As weaker
 * signals, entries into one draw run are counted per network + browser (3) and
 * per network alone (20, so changing the User-Agent per request does not lift
 * the limit). Keys are HMACs of run + IP bucket (+ User-Agent); the raw IP is
 * never stored. The counts are taken up front and handed back by the caller if
 * the entry does not succeed. A viewer who already entered is not counted
 * again. With no trusted client IP there is nothing to key on, so the check is
 * skipped rather than collapsing every viewer into one shared bucket.
 */
async function chargeAnonymousDrawEntry(
  request: Request,
  run: { id: string },
  participantHash: string,
): Promise<{ charges: DrawCharge[]; refusal: NextResponse | null }> {
  const none = { charges: [] as DrawCharge[], refusal: null };
  const existing = await getDb().liveInteractionResponse.findUnique({
    where: { runId_participantHash: { runId: run.id, participantHash } },
    select: { id: true },
  });
  const ip = existing ? null : getTrustedClientIp(request);
  if (!ip) return none;
  const bucket = rateLimitIpBucket(ip);
  const userAgent = (request.headers.get("user-agent") ?? "").slice(0, 512);
  const planned: DrawCharge[] = [
    { scope: "live_draw_entry_source", subject: `${run.id}:${drawEntrySourceKey(`source\u0000${bucket}\u0000${userAgent}`)}` },
    { scope: "live_draw_entry_ip", subject: `${run.id}:${drawEntrySourceKey(`ip\u0000${bucket}`)}` },
  ];
  const charges: DrawCharge[] = [];
  try {
    for (const charge of planned) {
      const decision = await consumeAccountRateLimit(charge.scope, charge.subject);
      charges.push(charge);
      if (!decision.allowed) {
        await refundDrawCharges(charges);
        return { charges: [], refusal: drawSourceRefusal(429, "draw_source_full") };
      }
    }
  } catch {
    await refundDrawCharges(charges);
    return { charges: [], refusal: drawSourceRefusal(503, "busy") };
  }
  return { charges, refusal: null };
}

/**
 * A7-06: who is entering a lucky draw. A verified registration is a stable
 * identity that survives clearing the admission cookie; without one, the entry
 * is limited per network + browser instead. Purchased-only draws need the
 * registration anyway, so they are refused inside the transaction.
 */
async function resolveDrawEntryIdentity(
  request: Request,
  run: { id: string; vendorId: string; liveId: string },
  metadata: AdvancedInteractionMetadata,
  participantHash: string,
): Promise<{ registrationId: string | null; charges: DrawCharge[]; refusal: NextResponse | null }> {
  if (metadata.kind !== "lucky_draw") return { registrationId: null, charges: [], refusal: null };
  const registrationId = await verifiedDrawRegistration(getDb(), request, { vendorId: run.vendorId, liveId: run.liveId });
  if (registrationId || metadata.eligibility === "purchased") return { registrationId, charges: [], refusal: null };
  return { registrationId: null, ...await chargeAnonymousDrawEntry(request, run, participantHash) };
}

/** Inside the entry transaction: the purchased-only gate, and one entry per verified registration per run. */
async function assertDrawEntryAllowed(
  tx: Prisma.TransactionClient,
  run: { id: string; vendorId: string; liveId: string },
  metadata: AdvancedInteractionMetadata,
  registrationId: string | null,
) {
  if (metadata.kind !== "lucky_draw") return;
  if (metadata.eligibility === "purchased" && !await registrationPurchasedInLive(tx, registrationId, run)) {
    throw new Error("PURCHASED_ELIGIBILITY_REQUIRED");
  }
  if (!registrationId) return;
  // Lucky draws run at READ COMMITTED (see recordInteractionResponse): this per-registration
  // lock makes a second concurrent entry of the SAME registration wait for the first to
  // commit and then see its row. Different registrations take different locks and never wait.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`live-draw-entry:${run.id}:${registrationId}`}, 0))`;
  const registrationEntry = await tx.liveInteractionResponse.findFirst({
    where: { runId: run.id, vendorId: run.vendorId, liveId: run.liveId, formSubmissionId: registrationId },
    select: { id: true },
  });
  if (registrationEntry) throw new Error("ALREADY_RESPONDED");
}

/** The verified registration an entry is stored with (lucky draws only, never from the request body). */
function drawEntryRegistration(metadata: AdvancedInteractionMetadata, registrationId: string | null) {
  return metadata.kind === "lucky_draw" && registrationId ? { formSubmissionId: registrationId } : {};
}

/** The per-participant unique key, or the per-registration check, found an earlier entry. */
function isDuplicateResponse(error: unknown) {
  const uniqueViolation = typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
  return uniqueViolation || (error instanceof Error && error.message === "ALREADY_RESPONDED");
}

function scheduledInteractionWindow(
  sourceLive: (Parameters<typeof resolveLiveRuntime>[0] & EvergreenActivationRecord) | undefined,
  triggerSec: number,
  durationSec: number,
  now: Date,
) {
  // One shared run per live cannot follow per-visitor evergreen sessions, nor
  // the several starts of a fixed-session Live (指定場次).
  if (!sourceLive || isActiveEvergreenLive(sourceLive, { now }) || sourceLive.sessionMode === "fixed_sessions") return null;
  const runtime = resolveLiveRuntime(sourceLive, now);
  if (runtime.state !== "playing") return null;
  const playbackStartedAt = sourceLive.streamMode === "live"
    ? sourceLive.startedAt
    : sourceLive.scheduledAt;
  if (!playbackStartedAt) return null;
  const startsAt = new Date(playbackStartedAt.getTime() + triggerSec * 1_000);
  const endsAt = new Date(startsAt.getTime() + durationSec * 1_000);
  return now >= startsAt && now < endsAt ? { startsAt, endsAt } : null;
}

const configuration = interactionConfiguration;

/**
 * `allowPass` is only for the 2-second poll paths (GET state, idempotent
 * scheduled `open`): a signed pass bound to this vendor/live and admission
 * cookie replaces the session row read. Responses and questions always use
 * the database session.
 */
async function admittedViewer(request: Request, vendorId: string, liveId: string, options: { allowPass?: boolean } = {}) {
  const token = liveViewerTokenFromRequest(request, liveId);
  if (!token) return null;
  const passValid = options.allowPass === true
    && verifyLiveViewerPass(liveViewerPassFromRequest(request, liveId), { vendorId, liveId, admissionToken: token }) !== null;
  if (!passValid && !await hasActiveLiveViewerSession(getDb(), { vendorId, liveId, token })) return null;
  return { token, participantHash: hashLiveViewerToken(token) };
}

const projectRun = (runId: string, participantHash: string) => projectInteractionRun(getDb(), runId, participantHash);

export async function GET(request: Request) {
  const url = new URL(request.url);
  const vendorId = url.searchParams.get("vendorId") ?? "";
  const liveId = url.searchParams.get("liveId") ?? "";
  if (!Identifier.safeParse(vendorId).success || !Identifier.safeParse(liveId).success) {
    return NextResponse.json({ error: "Invalid interaction scope" }, { status: 400 });
  }
  const viewer = await admittedViewer(request, vendorId, liveId, { allowPass: true });
  if (!viewer) return NextResponse.json({ error: "Viewer admission required" }, { status: 401 });
  const state = await readViewerInteractionState(getDb(), { vendorId, liveId, participantHash: viewer.participantHash });
  return NextResponse.json(state, { headers: { "Cache-Control": "private, no-store" } });
}

/** 商品限定優惠必須由本場直播販售；通用券仍允許 productId=null。 */
async function hasInteractionProductBinding(db: Pick<Prisma.TransactionClient, "product">, metadata: AdvancedInteractionMetadata, vendorId: string, liveId: string) {
  if (metadata.kind !== "flash_voucher" && metadata.kind !== "flash_sale") return true;
  if (!metadata.productId) return metadata.kind === "flash_voucher";
  return Boolean(await db.product.findFirst({
    where: {
      id: metadata.productId, vendorId, isActive: true, fulfillmentTypeConfirmed: true,
      checkoutUrl: null,
      liveProducts: { some: { vendorId, liveId } },
    },
    select: { id: true },
  }));
}

/** 呼叫端完成觀眾准入後，才可依已發布腳本建立排定的互動。 */
async function openScheduledInteraction(data: z.infer<typeof OpenRequest>, participantHash: string) {
  const event = await getDb().interactionEvent.findFirst({
    where: {
      id: data.eventId,
      script: {
        vendorId: data.vendorId,
        status: "published",
        lives: { some: { id: data.liveId, vendorId: data.vendorId } },
      },
    },
    include: {
      script: {
        select: {
          lives: {
            where: { id: data.liveId, vendorId: data.vendorId },
            take: 1,
            select: { ...EVERGREEN_ACTIVATION_SELECT, scheduledAt: true, startedAt: true, endedAt: true, replayAvailableUntil: true, replayEnabled: true, video: { select: { durationSec: true } } },
          },
        },
      },
    },
  });
  if (!event || !["lucky_draw", "poll", "flash_voucher", "flash_sale"].includes(event.eventType)) {
    return NextResponse.json({ error: "Interaction unavailable" }, { status: 404 });
  }
  const normalized = normalizeInteractionEventDraft({
    eventType: event.eventType,
    triggerSec: event.triggerSec,
    title: event.title,
    productId: event.productId,
    metadata: event.metadata,
  });
  if (!normalized.success || !normalized.data.metadata) {
    return NextResponse.json({ error: "Interaction unavailable" }, { status: 404 });
  }
  if (!await hasInteractionProductBinding(getDb(), normalized.data.metadata, data.vendorId, data.liveId)) {
    return NextResponse.json({ error: "Interaction product unavailable" }, { status: 409 });
  }
  const now = new Date();
  const window = scheduledInteractionWindow(
    event.script.lives[0],
    event.triggerSec,
    normalized.data.metadata.durationSec,
    now,
  );
  if (!window) {
    return NextResponse.json({ error: "Interaction is outside its scheduled window" }, { status: 409 });
  }
  const run = await getDb().liveInteractionRun.upsert({
    where: { liveId_sourceEventId: { liveId: data.liveId, sourceEventId: event.id } },
    create: {
      vendorId: data.vendorId,
      liveId: data.liveId,
      source: "script",
      sourceEventId: event.id,
      eventType: event.eventType,
      title: normalized.data.title,
      configuration: normalized.data.metadata as unknown as Prisma.InputJsonValue,
      startsAt: window.startsAt,
      endsAt: window.endsAt,
    },
    update: {},
    select: { id: true },
  });
  return NextResponse.json({ run: await projectRun(run.id, participantHash) }, { headers: { "Cache-Control": "private, no-store" } });
}

/** 投票選項與抽獎口號的驗證共用同一份正規化設定。 */
function invalidInteractionValueResponse(metadata: AdvancedInteractionMetadata, value: z.infer<typeof RespondRequest>["value"], submittedValue: string[]) {
  if (metadata.kind === "poll") {
    const uniqueValues = [...new Set(submittedValue)];
    const maxSelections = metadata.selectionMode === "multiple" ? (metadata.maxSelections ?? metadata.options.length) : 1;
    if (uniqueValues.length !== submittedValue.length || uniqueValues.length > maxSelections || uniqueValues.some((value) => !metadata.options.some(({ id }) => id === value))) {
      return NextResponse.json({ error: "Invalid poll option" }, { status: 400 });
    }
  } else if (Array.isArray(value)) {
    return NextResponse.json({ error: "Invalid interaction value" }, { status: 400 });
  }
  if (metadata.kind === "lucky_draw") {
    const isSloganMode = !metadata.eligibility || metadata.eligibility === "slogan";
    if (isSloganMode && value !== metadata.slogan) {
      return NextResponse.json({ error: "Draw slogan does not match" }, { status: 400 });
    }
  }

  return null;
}

function changedInteractionResponse(error: unknown) {
  const serializationConflict = typeof error === "object" && error !== null && "code" in error && error.code === "P2034";
  const changedRun = error instanceof Error && error.message === "INTERACTION_CHANGED";
  return serializationConflict || changedRun
    ? NextResponse.json({ error: "Interaction changed or closed; refresh and retry" }, { status: 409 })
    : null;
}

/** Retryable "busy" answer shared by the entry paths (a Serializable conflict or a busy connection pool). */
function interactionBusyResponse() {
  return retryableBusyResponse(503, { error: "Interaction busy, retry", code: "busy" }, 1, { "Cache-Control": "private, no-store" });
}

function retryableQuestionConflict(error: unknown) {
  const response = changedInteractionResponse(error);
  if (response) return response;
  // A13-09: the question transaction could not start in time (pool busy): retryable, not a 500.
  if (isTransientDbBusy(error)) return interactionBusyResponse();
  throw error;
}

function secureInteractionCookie(request: Request) {
  return process.env.NODE_ENV === "production" || new URL(request.url).protocol === "https:";
}

/** 同一觀眾可換發尚未核銷的憑證；已綁定訂單時只前往原訂單恢復流程。 */
async function issueFlashSaleClaim(tx: Prisma.TransactionClient, input: {
  vendorId: string; liveId: string; runId: string; productId: string; participantHash: string; endsAt: Date;
}) {
  const existing = await tx.liveInteractionResponse.findUnique({
    where: { runId_participantHash: { runId: input.runId, participantHash: input.participantHash } },
    select: { id: true, usedOrderId: true },
  });
  if (existing?.usedOrderId) return null;
  const bearer = createInteractionBearer();
  const claim = { claimTokenHash: hashInteractionBearer(bearer), productId: input.productId, expiresAt: input.endsAt };
  if (existing) {
    const changed = await tx.liveInteractionResponse.updateMany({ where: { id: existing.id, vendorId: input.vendorId, usedOrderId: null }, data: claim });
    if (changed.count !== 1) throw new Error("INTERACTION_CHANGED");
  } else {
    await tx.liveInteractionResponse.create({ data: {
      vendorId: input.vendorId, liveId: input.liveId, runId: input.runId,
      participantHash: input.participantHash, eventType: "flash_sale", value: "view_deal", ...claim,
    } });
  }
  await resolveFlashSaleQuote(tx, bearer, input);
  return bearer;
}

const RESPONSE_TRANSACTION_ATTEMPTS = 3;

function isSerializationConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2034";
}

/**
 * Serializable entry transactions can be aborted when many viewers enter at
 * once. Retry with a short jittered back-off; a retry re-reads everything, so
 * a real duplicate or a closed run is then reported as such.
 */
async function recordWithRetry<T>(attempt: () => Promise<T>) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!isSerializationConflict(error) || tries >= RESPONSE_TRANSACTION_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, liveAdmissionRetryDelayMs(tries, randomInt(0, 21))));
    }
  }
}

type RecordInput = {
  run: NonNullable<Awaited<ReturnType<ReturnType<typeof getDb>["liveInteractionRun"]["findFirst"]>>>;
  metadata: AdvancedInteractionMetadata;
  viewer: { participantHash: string };
  submittedValue: string[];
  displayName: string | undefined;
  drawRegistrationId: string | null;
};

/** Stores one entry in a Serializable transaction; returns the claim bearer for vouchers and flash sales. */
async function recordInteractionResponse({ run, metadata, viewer, submittedValue, displayName, drawRegistrationId }: RecordInput) {
  let bearer: string | null = null;
  await getDb().$transaction(async (tx) => {
    bearer = null;
    // Recheck the exact run version inside the serializable transaction before accepting a response.
    const currentRun = await tx.liveInteractionRun.findFirst({
      where: { id: run.id, vendorId: run.vendorId, liveId: run.liveId, updatedAt: run.updatedAt, status: "active", startsAt: { lte: new Date() }, endsAt: { gt: new Date() } },
      select: { id: true },
    });
    if (!currentRun) throw new Error("INTERACTION_CHANGED");
    if (!await hasInteractionProductBinding(tx, metadata, run.vendorId, run.liveId)) throw new Error("INTERACTION_CHANGED");
    if (metadata.kind === "flash_sale") {
      bearer = await issueFlashSaleClaim(tx, { vendorId: run.vendorId, liveId: run.liveId, runId: run.id, productId: metadata.productId, participantHash: viewer.participantHash, endsAt: run.endsAt });
      return;
    }
    await assertDrawEntryAllowed(tx, run, metadata, drawRegistrationId);
    if (metadata.kind === "flash_voucher") {
      const claimed = await tx.liveInteractionResponse.count({ where: { runId: run.id } });
      if (claimed >= metadata.maxClaims) throw new Error("VOUCHER_SOLD_OUT");
      bearer = createInteractionBearer();
    }
    await tx.liveInteractionResponse.create({
      data: {
        vendorId: run.vendorId,
        liveId: run.liveId,
        runId: run.id,
        participantHash: viewer.participantHash,
        eventType: run.eventType,
        value: metadata.kind === "poll" && submittedValue.length > 1 ? JSON.stringify(submittedValue) : submittedValue[0]!,
        displayName,
        ...drawEntryRegistration(metadata, drawRegistrationId),
        ...(bearer ? {
          claimTokenHash: hashInteractionBearer(bearer),
          productId: metadata.kind === "flash_voucher" ? metadata.productId : null,
          expiresAt: new Date(Math.min(run.endsAt.getTime() + FLASH_VOUCHER_TTL_MS, Date.now() + FLASH_VOUCHER_TTL_MS)),
        } : {}),
      },
    });
  }, {
    // A SERIALIZABLE read of the responses table (the duplicate-registration check) conflicts with
    // every other entry's insert, so a crowd entering at once would abort one another. A lucky
    // draw has no capacity to protect, so it uses READ COMMITTED plus the advisory lock above;
    // vouchers (maxClaims), flash sales and polls keep SERIALIZABLE.
    isolationLevel: metadata.kind === "lucky_draw" ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.Serializable,
  });
  return bearer as string | null;
}

/** Maps a failed entry to its response. A conflict that outlasted the retries is "busy", never "already responded". */
function failedResponseOutcome(error: unknown) {
  if (error instanceof FlashSaleUnavailableError) return NextResponse.json({ error: "Flash sale unavailable" }, { status: 409 });
  if (isSerializationConflict(error) || isTransientDbBusy(error)) return interactionBusyResponse();
  const changedResponse = changedInteractionResponse(error);
  if (changedResponse) return changedResponse;
  if (isDuplicateResponse(error)) return NextResponse.json({ error: "Already responded" }, { status: 409 });
  if (error instanceof Error && error.message === "VOUCHER_SOLD_OUT") return NextResponse.json({ error: "Voucher sold out" }, { status: 409 });
  if (error instanceof Error && error.message === "PURCHASED_ELIGIBILITY_REQUIRED") {
    return NextResponse.json({ error: "Purchased eligibility required" }, { status: 403 });
  }
  throw error;
}

export async function POST(request: Request) {
  const sameOrigin = requireSameOriginRequest(request, { requireClientHeader: true });
  if (sameOrigin) return sameOrigin;
  const limited = await checkRateLimit(request, "live-interactions", 60, 60_000);
  if (limited) return limited;
  const parsed = RequestBody.safeParse(await readJsonBody(request));
  if (!parsed.success) return NextResponse.json({ error: "Invalid interaction request" }, { status: 400 });
  const data = parsed.data;
  // `open` repeats every 2 seconds while a scheduled event is due and only
  // materializes the published script's run; it may use the signed pass.
  // A13-07: a question's Live check does not depend on the admission check, so
  // both run at once; the answers keep their order (401, then 400, then 409).
  const [viewer, questionLive] = await Promise.all([
    admittedViewer(request, data.vendorId, data.liveId, { allowPass: data.action === "open" }),
    data.action === "ask_question"
      ? getDb().live.findFirst({ where: { id: data.liveId, vendorId: data.vendorId, status: "live" }, select: { id: true } })
      : null,
  ]);
  if (!viewer) return NextResponse.json({ error: "Viewer admission required" }, { status: 401 });

  if (data.action === "ask_question") {
    const body = normalizeLiveQuestionBody(data.body);
    const displayName = normalizeLiveQuestionDisplayName(data.displayName);
    if (!body) return NextResponse.json({ error: "Invalid question" }, { status: 400 });
    if (!questionLive) return NextResponse.json({ error: "Live unavailable" }, { status: 409 });
    const question = await getDb().$transaction(async (tx) => {
      const recentCount = await tx.liveQuestion.count({
        where: { vendorId: data.vendorId, liveId: data.liveId, participantHash: viewer.participantHash, createdAt: { gt: new Date(Date.now() - 60_000) } },
      });
      if (recentCount >= 3) return null;
      return tx.liveQuestion.create({
        data: { vendorId: data.vendorId, liveId: data.liveId, participantHash: viewer.participantHash, displayName, body },
        select: { id: true, status: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch(retryableQuestionConflict);
    if (question instanceof Response) return question;
    if (!question) return NextResponse.json({ error: "Question rate limit exceeded" }, { status: 429 });
    return NextResponse.json({ question }, { status: 201, headers: { "Cache-Control": "private, no-store" } });
  }

  if (data.action === "open") return openScheduledInteraction(data, viewer.participantHash);

  const run = await getDb().liveInteractionRun.findFirst({
    where: { id: data.runId, vendorId: data.vendorId, liveId: data.liveId, status: "active", endsAt: { gt: new Date() } },
  });
  const metadata = run ? configuration(run.configuration) : null;
  if (!run || !metadata || run.eventType === "interaction_card") return NextResponse.json({ error: "Interaction closed" }, { status: 409 });
  const submittedValue = Array.isArray(data.value) ? data.value : [data.value];
  const invalidValueResponse = invalidInteractionValueResponse(metadata, data.value, submittedValue);
  if (invalidValueResponse) return invalidValueResponse;

  const drawIdentity = await resolveDrawEntryIdentity(request, run, metadata, viewer.participantHash);
  if (drawIdentity.refusal) return drawIdentity.refusal;
  const drawRegistrationId = drawIdentity.registrationId;

  let bearer: string | null = null;
  let recorded = false;
  try {
    bearer = await recordWithRetry(() => recordInteractionResponse({
      run, metadata, viewer, submittedValue, displayName: data.displayName, drawRegistrationId,
    }));
    recorded = true;
  } catch (error) {
    return failedResponseOutcome(error);
  } finally {
    // The anonymous allowance counts entries that happened, not attempts.
    if (!recorded) await refundDrawCharges(drawIdentity.charges);
  }
  const response = NextResponse.json({ run: await projectRun(run.id, viewer.participantHash) }, { headers: { "Cache-Control": "private, no-store" } });
  if (bearer) response.cookies.set(metadata.kind === "flash_sale" ? FLASH_SALE_COOKIE : FLASH_VOUCHER_COOKIE, bearer, {
    httpOnly: true,
    sameSite: "lax",
    secure: secureInteractionCookie(request),
    path: "/",
    maxAge: FLASH_VOUCHER_TTL_MS / 1_000,
  });
  return response;
}

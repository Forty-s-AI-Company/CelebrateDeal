/**
 * 視覺改版截圖用的合成資料（疊在 `prisma db seed` 之後）。
 * 全部虛構；金額、人數等數字由伺服器自己從這些紀錄算出。
 * 只能對 loopback 上的可拋棄資料庫執行。
 */
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { assertLocalTestDatabase } from "./local-database-safety";
import { BETA_AGREEMENT_VERSION } from "../src/lib/beta-agreement-content";
import {
  createCommerceOrderForCheckout,
  reconcileCommerceOrderPaymentTransition,
} from "../src/lib/commerce-orders";

export const DESIGN_LIVE_SLUG = "design-live-now";
export const DESIGN_VENDOR_SLUG = "wuhe-select";
export const DESIGN_VIEWER_NAME = "合成觀眾小安";

const minutes = (value: number) => new Date(Date.now() + value * 60_000);

export async function seedDesignData() {
  assertLocalTestDatabase("DATABASE_URL", process.env.DATABASE_URL);
  assertLocalTestDatabase("DIRECT_URL", process.env.DIRECT_URL);
  const db = new PrismaClient({ log: [] });
  try {
    const vendor = await db.vendor.findUniqueOrThrow({ where: { slug: DESIGN_VENDOR_SLUG } });
    const existing = await db.live.findFirst({ where: { vendorId: vendor.id, slug: DESIGN_LIVE_SLUG } });
    if (existing) throw new Error("design data already present; run --seed (which resets via prisma db seed) instead");
    // 擁有者已同意封測協議（與 E2E helper 寫入同一種紀錄），登入後才不會被導去協議頁。
    const owner = await db.vendorMember.findFirstOrThrow({ where: { vendorId: vendor.id, role: "owner", status: "active" }, select: { userId: true } });
    await db.userPolicyConsent.createMany({
      data: [{ userId: owner.userId, vendorId: vendor.id, context: "beta_agreement", agreementVersion: BETA_AGREEMENT_VERSION }],
      skipDuplicates: true,
    });
    const form = await db.registrationForm.findFirstOrThrow({ where: { vendorId: vendor.id } });
    const template = await db.messageTemplate.findFirstOrThrow({ where: { vendorId: vendor.id } });
    const script = await db.interactionScript.findFirstOrThrow({ where: { vendorId: vendor.id } });
    const products = await db.product.findMany({ where: { vendorId: vendor.id }, orderBy: { createdAt: "asc" } });
    if (products.length < 2) throw new Error("base seed products missing");
    const affiliate = await db.affiliate.findFirstOrThrow({ where: { vendorId: vendor.id } });
    const hostRole = await db.interactionRole.findFirst({ where: { vendorId: vendor.id } });

    // 長影片：直播中場次在整個截圖期間都維持播放中。
    const video = await db.video.create({
      data: {
        vendorId: vendor.id,
        title: "改版截圖用長影片",
        sourceType: "url",
        videoUrl: "https://video.example.test/design-redesign.mp4",
        status: "ready",
        durationSec: 7200,
        estimatedMinutes: 120,
      },
    });

    type LiveSpec = {
      slug: string; title: string; status: string; scheduledAt: Date;
      startedAt?: Date; endedAt?: Date; accentCopy?: string;
    };
    const specs: LiveSpec[] = [
      { slug: DESIGN_LIVE_SLUG, title: "秋季保養夜間直播（直播中）", status: "live", scheduledAt: minutes(-12), startedAt: minutes(-12), accentCopy: "限時加贈旅行體驗盒" },
      { slug: "design-live-ended-1", title: "夏季亮膚新品直播（已結束）", status: "ended", scheduledAt: minutes(-60 * 48), startedAt: minutes(-60 * 48), endedAt: minutes(-60 * 46) },
      { slug: "design-live-ended-2", title: "母親節禮盒專場（已結束）", status: "ended", scheduledAt: minutes(-60 * 24 * 5), startedAt: minutes(-60 * 24 * 5), endedAt: minutes(-60 * 24 * 5 + 90) },
      { slug: "design-live-scheduled-1", title: "雙 11 預熱直播（已排程）", status: "scheduled", scheduledAt: minutes(60 * 24 * 2) },
      { slug: "design-live-scheduled-2", title: "年終會員答謝直播（已排程）", status: "scheduled", scheduledAt: minutes(60 * 24 * 9) },
    ];
    const lives = [];
    for (const [index, spec] of specs.entries()) {
      lives.push(await db.live.create({
        data: {
          vendorId: vendor.id, videoId: video.id, formId: form.id, messageTemplateId: template.id,
          interactionScriptId: script.id, title: spec.title, slug: spec.slug,
          description: "改版截圖用的合成直播場次，內容為虛構。",
          scheduledAt: spec.scheduledAt, startedAt: spec.startedAt ?? null, endedAt: spec.endedAt ?? null,
          status: spec.status, streamMode: "vod", replayEnabled: true,
          replayAvailableUntil: spec.status === "ended" ? minutes(60 * 24 * 14) : null,
          accentCopy: spec.accentCopy ?? null,
          products: {
            create: products.slice(0, 2).map((product, order) => ({
              productId: product.id, sortOrder: order + 1, isPinned: order === 0,
              offerLabel: order === 0 ? "主打組合" : "加購推薦",
            })),
          },
        },
      }));
      void index;
    }
    const liveNow = lives[0]!;
    // 直播中場次用 0 秒就浮出商品的腳本；影片在截圖瀏覽器中不會播放，秒數停在 0。
    const nowScript = await db.interactionScript.create({
      data: {
        vendorId: vendor.id, name: "改版截圖用互動腳本", status: "published",
        events: {
          create: [
            { eventType: "product_spotlight", triggerSec: 0, title: "主打商品", productId: products[0]!.id, ctaLabel: "查看主打組合" },
            { eventType: "product_spotlight", triggerSec: 0, title: "加購商品", productId: products[1]!.id, ctaLabel: "看加購推薦" },
          ],
        },
      },
    });
    await db.live.update({ where: { id: liveNow.id }, data: { interactionScriptId: nowScript.id } });

    // 報名（已驗證與未驗證）、不同來源。
    const names = ["小安", "阿翔", "美玲", "志豪", "雅婷", "宗翰", "怡君", "建宏", "佩珊", "冠廷", "思妤", "承恩"];
    const sources: Array<{ utm?: { source: string; campaign: string }; affiliate?: boolean }> = [
      { affiliate: true }, { affiliate: true }, { utm: { source: "facebook", campaign: "autumn_ads" } },
      { utm: { source: "facebook", campaign: "autumn_ads" } }, { utm: { source: "google", campaign: "brand_search" } },
      {}, {}, {}, { utm: { source: "line", campaign: "oa_push" } }, {}, { affiliate: true }, {},
    ];
    const submissions = [];
    for (const [index, name] of names.entries()) {
      const source = sources[index]!;
      const click = source.affiliate
        ? await db.affiliateClick.create({
            data: { vendorId: vendor.id, affiliateId: affiliate.id, liveId: liveNow.id, referralCode: affiliate.code,
              visitorId: `design-aff-${index}`, landingPath: `/live/${liveNow.slug}?ref=${affiliate.code}`, convertedAt: new Date() },
          })
        : null;
      submissions.push(await db.formSubmission.create({
        data: {
          formId: form.id, liveId: liveNow.id, name: `合成${name}`, email: `design-viewer-${index}@example.test`,
          phone: `09120000${String(index).padStart(2, "0")}`, source: "live",
          attribution: source.utm ? { utm: source.utm } : undefined,
          affiliateClickId: click?.id ?? null,
          verificationStatus: index < 9 ? "VERIFIED" : "UNVERIFIED",
          verifiedAt: index < 9 ? new Date() : null,
        },
      }));
    }
    // 其他場次也有少量報名。
    for (const live of lives.slice(1, 3)) {
      for (let index = 0; index < 4; index += 1) {
        await db.formSubmission.create({
          data: { formId: form.id, liveId: live.id, name: `合成往期${index}`, email: `design-past-${live.slug}-${index}@example.test`,
            source: "live", verificationStatus: "VERIFIED", verifiedAt: new Date() },
        });
      }
    }

    // 觀看事件與商品點擊（儀表板只算 ADMITTED_LIVE_SESSION）。
    const events: Array<{ vendorId: string; liveId: string; eventType: string; visitorId: string; trustLevel: "ADMITTED_LIVE_SESSION"; payload: object }> = [];
    for (let visitor = 0; visitor < 38; visitor += 1) {
      events.push({ vendorId: vendor.id, liveId: liveNow.id, eventType: "page_view", visitorId: `design-v-${visitor}`, trustLevel: "ADMITTED_LIVE_SESSION", payload: { path: `/live/${liveNow.slug}` } });
      if (visitor < 22) events.push({ vendorId: vendor.id, liveId: liveNow.id, eventType: "video_play", visitorId: `design-v-${visitor}`, trustLevel: "ADMITTED_LIVE_SESSION", payload: { seconds: 0 } });
      if (visitor < 14) events.push({ vendorId: vendor.id, liveId: liveNow.id, eventType: "product_click", visitorId: `design-v-${visitor}`, trustLevel: "ADMITTED_LIVE_SESSION", payload: { product: products[visitor % 2]!.slug } });
      if (visitor < 9) events.push({ vendorId: vendor.id, liveId: liveNow.id, eventType: "cta_click", visitorId: `design-v-${visitor}`, trustLevel: "ADMITTED_LIVE_SESSION", payload: { label: "領取直播優惠" } });
    }
    for (const live of lives.slice(1, 3)) {
      for (let visitor = 0; visitor < 16; visitor += 1) {
        events.push({ vendorId: vendor.id, liveId: live.id, eventType: "page_view", visitorId: `design-p-${live.slug}-${visitor}`, trustLevel: "ADMITTED_LIVE_SESSION", payload: { path: `/live/${live.slug}` } });
        if (visitor < 6) events.push({ vendorId: vendor.id, liveId: live.id, eventType: "product_click", visitorId: `design-p-${live.slug}-${visitor}`, trustLevel: "ADMITTED_LIVE_SESSION", payload: { product: products[0]!.slug } });
      }
    }
    await db.analyticsEvent.createMany({ data: events });

    // 聊天室訊息。
    const chat = ["請問精華液適合敏感肌嗎？", "剛剛下單了，期待收到！", "主播聲音好好聽", "有沒有運費優惠？", "第二瓶有折扣嗎", "這次包裝好可愛"];
    for (const [index, body] of chat.entries()) {
      await db.liveChatMessage.create({
        data: { vendorId: vendor.id, liveId: liveNow.id, formSubmissionId: submissions[index]!.id, authorName: submissions[index]!.name, body, source: "viewer", status: "visible" },
      });
    }
    if (hostRole) {
      await db.liveChatMessage.create({
        data: { vendorId: vendor.id, liveId: liveNow.id, roleId: hostRole.id, authorName: hostRole.name, body: "歡迎大家！今晚下單即贈旅行體驗盒，數量有限。", source: "staff", status: "visible" },
      });
    }

    // 訂單：直播中場次 30 分鐘內已付款 3 筆、未付款 2 筆；往期場次已付款數筆。
    async function order(live: { id: string }, productIndex: number, buyerName: string, paidAt: Date | null) {
      const product = products[productIndex]!;
      const identity = randomUUID();
      const total = Math.max(1, Math.round(product.priceCents));
      return db.$transaction(async (tx) => {
        const payment = await tx.paymentTransaction.create({
          data: { vendorId: vendor.id, providerName: "synthetic", status: paidAt ? "paid" : "pending",
            grossAmountCents: total, netAmountCents: total, metadata: { productId: product.id, sourceLiveId: live.id } },
        });
        const created = await createCommerceOrderForCheckout(tx, {
          vendorId: vendor.id, productId: product.id, paymentTransactionId: payment.id,
          orderNumber: `DESIGN-${identity}`, checkoutIdempotencyKey: identity, totalAmountCents: total, currency: "TWD",
          now: paidAt ?? new Date(),
          buyer: { name: buyerName, email: `${identity}@example.test`, phone: "0912345678" },
          shipping: { recipientName: buyerName, phone: "0912345678", countryCode: "TW", postalCode: "100",
            administrativeArea: "台北市", locality: "中正區", addressLine1: "合成測試路 1 號" },
        });
        if (paidAt) {
          await reconcileCommerceOrderPaymentTransition(tx, {
            vendorId: vendor.id, paymentTransactionId: payment.id, eventIdentity: identity, transition: "paid", occurredAt: paidAt,
          });
        }
        return created;
      }, { timeout: 30_000 });
    }
    await order(liveNow, 0, "陳小安", minutes(-3));
    await order(liveNow, 1, "林美玲", minutes(-9));
    await order(liveNow, 0, "王志豪", minutes(-17));
    await order(liveNow, 1, "張雅婷", null);
    await order(liveNow, 0, "李宗翰", null);
    for (const [index, live] of lives.slice(1, 3).entries()) {
      for (let count = 0; count < 3; count += 1) {
        await order(live, (index + count) % 2, `合成往期買家${count}`, minutes(-60 * 24 * (index + 2) - count * 20));
      }
    }

    return { vendorId: vendor.id, liveNowId: liveNow.id, liveNowSlug: liveNow.slug, submissionIds: submissions.map((item) => item.id) };
  } finally {
    await db.$disconnect();
  }
}

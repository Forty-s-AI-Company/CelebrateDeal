import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { HOST_PUSH_EVENT_TYPE, playbackSectionClass, persistentPlayerShellClass, ProductPrice, ProductSpotlightCard, resolveProductPresentation, showsCompareAtPrice } from "./live-playback";

const product = {
  id: "test-fixture-product-1",
  name: "合成精華組",
  description: "合成商品說明",
  priceCents: 168_000,
  compareAtCents: 220_000 as number | null,
  currency: "TWD",
  imageUrl: "https://images.example.test/product.png",
  checkoutUrl: null,
  offerLabel: "限時加贈" as string | null,
};
const event = {
  id: "event-1", eventType: "product_spotlight", triggerSec: 75, title: "推薦", message: null,
  productId: product.id, ctaLabel: null, ctaUrl: null, role: null,
};

function card(overrides: Partial<Parameters<typeof ProductSpotlightCard>[0]> = {}) {
  return renderToStaticMarkup(
    <ProductSpotlightCard event={event} product={product} state="expanded" isSubmittingCheckout={false}
      onStateChange={vi.fn()} trackProduct={vi.fn(async () => undefined)} {...overrides} />,
  );
}

describe("compare-at price rule", () => {
  it.each([
    [220_000, true],
    [168_000, false],
    [100_000, false],
    [null, false],
  ] as const)("compareAtCents %s shows the struck original price: %s", (compareAtCents, shown) => {
    expect(showsCompareAtPrice({ priceCents: 168_000, compareAtCents })).toBe(shown);
    const html = renderToStaticMarkup(<ProductPrice product={{ ...product, compareAtCents }} />);
    expect(html.includes("data-compare-at-price")).toBe(shown);
    expect(html).toContain("1,680");
    expect(html).toContain("text-cta");
  });

  it("labels the two prices for screen readers", () => {
    const html = renderToStaticMarkup(<ProductPrice product={product} />);
    expect(html).toContain("特價 ");
    expect(html).toContain("原價 ");
    expect(html).toMatch(/<s [^>]*>.*2,200.*<\/s>/u);
    expect(renderToStaticMarkup(<ProductPrice product={{ ...product, compareAtCents: null }} />)).toContain("售價 ");
  });
});

describe("ProductSpotlightCard sizes", () => {
  it("defaults to the small card", () => {
    const html = card();
    expect(html).toContain('data-spotlight-size="small"');
    expect(html).toContain('data-spotlight-state="expanded"');
    expect(html).toContain("size-16");
    expect(html).not.toContain("aspect-video");
  });

  it("renders a large card with a wide image and the description", () => {
    const html = card({ size: "large" });
    expect(html).toContain('data-spotlight-size="large"');
    expect(html).toContain("aspect-video");
    expect(html).toContain("合成商品說明");
    expect(html).toContain("text-xl");
  });

  it.each(["small", "large"] as const)("%s card shows the name, offer label, both prices and one buy button", (size) => {
    const html = card({ size });
    expect(html).toContain("合成精華組");
    expect(html).toContain("限時加贈");
    expect(html).toContain("data-compare-at-price");
    expect(html.match(/立即搶購/gu)).toHaveLength(1);
    expect(html).toContain('aria-label="推薦商品：合成精華組"');
  });

  it("omits the offer label and the original price when the server sends none", () => {
    const html = card({ product: { ...product, offerLabel: null, compareAtCents: null } });
    expect(html).not.toContain("限時加贈");
    expect(html).not.toContain("data-compare-at-price");
  });

  it("keeps minimized and dismissed states", () => {
    expect(card({ state: "minimized" })).toContain('data-spotlight-state="minimized"');
    expect(card({ state: "dismissed" })).toBe("");
  });
});

describe("viewer layout classes", () => {
  it("uses a two-column grid only on desktop when the side panel exists", () => {
    expect(playbackSectionClass(false, true)).toContain("lg:grid-cols-[minmax(0,1fr)_380px]");
    expect(playbackSectionClass(false, false)).toContain("lg:grid-cols-1");
    expect(playbackSectionClass(false, true)).not.toContain("max-w-[430px]");
    expect(playbackSectionClass(true, true)).toBe("contents");
  });

  it("keeps the page player in the video cell and the checkout player fixed", () => {
    expect(persistentPlayerShellClass(false, false)).toContain("lg:row-start-2");
    expect(persistentPlayerShellClass(true, false)).toContain("fixed");
    expect(persistentPlayerShellClass(true, true)).toContain("fixed inset-3");
  });
});

describe("presenter push vs. script spotlight", () => {
  const other = { ...product, id: "test-fixture-product-2", name: "合成第二件", compareAtCents: null, offerLabel: null };
  const products = [product, other];
  const scriptEvent = { ...event, id: "script-1", productId: product.id, triggerSec: 10 };
  const pushed = {
    liveProductId: "lp-2", productId: other.id, name: "推送後的新名稱", imageUrl: null, priceCents: 90_000,
    compareAtCents: 120_000, currency: "TWD", offerLabel: "今晚限定", pushedAt: "2026-12-16T10:00:00.000Z",
  };

  it("shows the pushed product first, with the push API's display data", () => {
    const view = resolveProductPresentation(products, [scriptEvent], pushed);
    expect(view.spotlightCardProduct?.id).toBe(other.id);
    expect(view.spotlightCardProduct).toMatchObject({ name: "推送後的新名稱", priceCents: 90_000, compareAtCents: 120_000, offerLabel: "今晚限定", checkoutUrl: null });
    expect(view.latestProductEvent?.eventType).toBe(HOST_PUSH_EVENT_TYPE);
    expect(view.sortedProducts.map((item) => item.id)).toEqual([other.id, product.id]);
    expect(view.cardKey).toBe("push:2026-12-16T10:00:00.000Z");
  });

  it("reveals the catalog through a push even before any script spotlight", () => {
    const view = resolveProductPresentation(products, [], pushed);
    expect(view.sortedProducts).toHaveLength(2);
  });

  it("falls back to the script spotlight when the push is retracted", () => {
    const view = resolveProductPresentation(products, [scriptEvent], null);
    expect(view.spotlightCardProduct?.id).toBe(product.id);
    expect(view.latestProductEvent?.id).toBe("script-1");
    expect(view.cardKey).toBe("script");
  });

  it("ignores a push for a product the page does not offer", () => {
    const view = resolveProductPresentation(products, [], { ...pushed, productId: "not-on-this-page" });
    expect(view.spotlightCardProduct).toBeUndefined();
    expect(view.sortedProducts).toEqual([]);
  });

  it("labels a pushed card as the presenter's pick instead of a script time", () => {
    const view = resolveProductPresentation(products, [], pushed);
    const html = card({ event: view.latestProductEvent!, product: view.spotlightCardProduct! });
    expect(html).toContain("主持人推薦");
    expect(html).toContain("推送後的新名稱");
    expect(html).not.toContain("offerPrice");
  });
});

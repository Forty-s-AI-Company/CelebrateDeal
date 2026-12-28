import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommerceCheckoutForm } from "@/components/commerce-checkout-form";

describe("CommerceCheckoutForm", () => {
  afterEach(() => vi.useRealTimers());

  it("shows the policy effective date to buyers without any internal approval note", () => {
    const render = () => renderToStaticMarkup(<CommerceCheckoutForm vendorId="v" productId="p" productName="商品" fulfillmentType="digital" />);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T00:00:00Z"));
    const before = render();
    expect(before).toContain("將自 2026 年 12 月 29 日 起生效");
    vi.setSystemTime(new Date("2026-12-29T00:00:00Z"));
    const after = render();
    expect(after).toContain("自 2026 年 12 月 29 日 起生效");
    expect(after).not.toContain("將自");
    for (const html of [before, after]) {
      expect(html).not.toContain("owner");
      expect(html).not.toContain("核准");
      expect(html).toContain('href="/policies/terms"');
      expect(html).toContain('href="/policies/privacy"');
    }
  });

  it("renders two-step contact first with order fields disabled until confirmation", () => {
    const html = renderToStaticMarkup(<CommerceCheckoutForm vendorId="v" productId="p" productName="商品" fulfillmentType="physical" formMode="two_step" funnel={{ slug: "shop", stepId: "order", expectedVersion: 1, expectedProductRevision: 1 }} agreementLabel="我同意本商品條款" />);
    expect(html).toContain("下一步：確認訂單");
    expect(html).toContain('aria-label="結帳進度"');
    expect(html).toMatch(/<fieldset[^>]*disabled=""[^>]*hidden=""/u);
    expect(html).toContain('name="funnelAgreement"');
    expect(html).toContain("我同意本商品條款");
    expect(html).not.toContain("admissionToken");
    expect(html).not.toContain("idempotencyKey");
  });

  it("renders an optional server-described order bump and the unselected total", () => {
    const html = renderToStaticMarkup(
      <CommerceCheckoutForm
        vendorId="vendor-1"
        productId="product-1"
        productName="主商品"
        fulfillmentType="digital"
        priceCents={12_000}
        currency="TWD"
        orderBump={{
          title: "成交腳本包",
          description: "結帳限定加購",
          priceCents: 1_900,
          productId: "bump-1",
        }}
      />,
    );

    expect(html).toContain("加購推薦：成交腳本包");
    expect(html).toContain('name="orderBumpSelected"');
    expect(html).toContain("本次結帳總額");
    expect(html).toContain("NT$120");
  });
  it("renders physical shipping fields, payment boundaries, and accessible pending hooks", () => {
    const html = renderToStaticMarkup(
      <CommerceCheckoutForm
        vendorId="vendor-1"
        productId="product-1"
        productName="實體商品"
        fulfillmentType="physical"
      />,
    );

    expect(html).toContain("聯絡資料");
    expect(html).toContain("收件資料");
    expect(html).toContain('name="addressLine1"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("不會在這裡要求或保存卡號");
    expect(html).toContain('href="/policies/refunds"');
  });

  it("does not collect shipping addresses for digital, service, or course delivery", () => {
    for (const fulfillmentType of ["digital", "service", "course"] as const) {
      const html = renderToStaticMarkup(
        <CommerceCheckoutForm
          vendorId="vendor-1"
          productId="product-1"
          productName="非實體商品"
          fulfillmentType={fulfillmentType}
        />,
      );

      expect(html).not.toContain("收件資料");
      expect(html).not.toContain('name="addressLine1"');
    }
  });

  it("requires a phone for service delivery but keeps it optional for a course", () => {
    const service = renderToStaticMarkup(
      <CommerceCheckoutForm vendorId="v" productId="p" productName="服務" fulfillmentType="service" />,
    );
    const course = renderToStaticMarkup(
      <CommerceCheckoutForm vendorId="v" productId="p" productName="課程" fulfillmentType="course" />,
    );

    expect(service).toMatch(/<input[^>]*required=""[^>]*name="buyerPhone"/u);
    expect(course).toContain("電話（選填）");
  });

  it("renders declarative custom fields without exposing a definition editor", () => {
    const html = renderToStaticMarkup(
      <CommerceCheckoutForm
        vendorId="vendor-1"
        productId="product-1"
        productName="客製商品"
        fulfillmentType="physical"
        customCheckoutFields={[
          { key: "engraving", label: "刻字內容", type: "text", required: true },
          { key: "size", label: "尺寸", type: "select", required: true, options: ["S", "M"] },
        ]}
      />,
    );

    expect(html).toContain("商品自訂資料");
    expect(html).toContain('name="custom_engraving"');
    expect(html).toContain('name="custom_size"');
    expect(html).toContain("刻字內容");
  });
});

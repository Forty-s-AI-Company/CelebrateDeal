import { renderToStaticMarkup } from "react-dom/server";
import { Package } from "lucide-react";
import { describe, expect, it } from "vitest";
import { Badge as UiBadge, Card as UiCard, EmptyState as UiEmptyState } from "@/components/ui";
import { EmptyState } from "./empty-state";

describe("EmptyState", () => {
  it("renders a decorative icon, heading, description and actions as its own card", () => {
    const html = renderToStaticMarkup(<EmptyState icon={Package} title="此時段尚無商品" description="主持人推送商品後會出現在這裡。" action={<button type="button">新增商品</button>} />);
    expect(html).toContain('data-slot="empty-state"');
    expect(html).toMatch(/<span aria-hidden="true"[^>]*><svg/);
    expect(html).toContain("<h2");
    expect(html).toContain("此時段尚無商品");
    expect(html).toContain("主持人推送商品後會出現在這裡。");
    expect(html).toContain('<button type="button">新增商品</button>');
    expect(html).toContain("rounded-2xl border");
  });

  it("has a plain variant for use inside another card, without its own border", () => {
    const html = renderToStaticMarkup(<EmptyState variant="plain" headingLevel={3} title="沒有資料" description="說明" />);
    expect(html).toContain("<h3");
    expect(html).not.toContain("border-border");
  });
});

describe("ui.tsx wrappers keep their API with the new look", () => {
  it("EmptyState renders the design-system empty state with an h2", () => {
    const html = renderToStaticMarkup(<UiEmptyState title="還沒有表單" description="建立第一張表單。" action={<button type="button">建立</button>} />);
    expect(html).toContain('data-slot="empty-state"');
    expect(html).toContain("<h2");
    expect(html).toContain("還沒有表單");
    expect(html).toContain('<button type="button">建立</button>');
  });

  it("Card is a 16px-radius white section that still appends caller classes", () => {
    const html = renderToStaticMarkup(<UiCard className="mt-6 overflow-hidden p-0">x</UiCard>);
    expect(html).toMatch(/^<section class="rounded-2xl border border-border bg-white p-5 shadow-xs mt-6 overflow-hidden p-0">/);
  });

  it("Badge is a pill with a ring for every tone", () => {
    for (const tone of ["blue", "orange", "gray", "green", "red"] as const) {
      const html = renderToStaticMarkup(<UiBadge tone={tone}>狀態</UiBadge>);
      expect(html).toContain("rounded-full");
      expect(html).toContain("ring-1");
      expect(html).toContain(">狀態</span>");
    }
    expect(renderToStaticMarkup(<UiBadge>預設</UiBadge>)).toContain("bg-primary-soft");
  });
});

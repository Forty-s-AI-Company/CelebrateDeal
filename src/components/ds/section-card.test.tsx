import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SectionCard } from "./section-card";

describe("SectionCard", () => {
  it("names the section by its heading and renders description, action and content", () => {
    const html = renderToStaticMarkup(
      <SectionCard id="top-lives" title="成效最好的場次" description="依報名轉換率排序" action={<button type="button">查看全部</button>}>
        <p>內容</p>
      </SectionCard>,
    );
    expect(html).toMatch(/^<section id="top-lives" aria-labelledby="top-lives-title"/);
    expect(html).toContain('<h2 id="top-lives-title"');
    expect(html).toContain("成效最好的場次");
    expect(html).toContain("依報名轉換率排序");
    expect(html).toContain('<button type="button">查看全部</button>');
    expect(html).toContain("<p>內容</p>");
    expect(html).toContain("rounded-2xl");
  });

  it("supports an h3 heading and leaves out empty slots", () => {
    const html = renderToStaticMarkup(<SectionCard title="來源佔比" headingLevel={3}>x</SectionCard>);
    expect(html).toContain("<h3 ");
    expect(html).not.toContain("<h2");
    expect(html).not.toContain("text-muted");
    expect(html).toMatch(/aria-labelledby="([^"]+)"[^>]*>.*<h3 id="\1"/);
  });
});

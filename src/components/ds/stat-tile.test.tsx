import { renderToStaticMarkup } from "react-dom/server";
import { Users } from "lucide-react";
import { describe, expect, it } from "vitest";
import { StatTile, StatTileGrid } from "./stat-tile";

describe("StatTile", () => {
  it("shows the label, formatted value, icon chip, hint and change with a spoken direction", () => {
    const html = renderToStaticMarkup(
      <StatTile label="報名人數" value="1,284" icon={Users} tone="teal" hint="近 7 天" change={{ value: "+12%", direction: "up", label: "較前 7 天" }} />,
    );
    expect(html).toContain("報名人數");
    expect(html).toContain("1,284");
    expect(html).toContain("tabular-nums");
    expect(html).toContain("bg-teal-50");
    expect(html).toContain("近 7 天");
    expect(html).toContain("較前 7 天");
    expect(html).toMatch(/<span class="sr-only">增加<\/span>\+12%/);
    expect(html).toContain("text-emerald-700");
    expect(html).not.toContain("<a ");
  });

  it("marks a falling value red by default and honours a negative sentiment for rises", () => {
    expect(renderToStaticMarkup(<StatTile label="營收" value="NT$1" change={{ value: "-5%", direction: "down" }} />)).toContain("text-red-700");
    const refunds = renderToStaticMarkup(<StatTile label="退款" value="3" change={{ value: "+2", direction: "up", sentiment: "negative" }} />);
    expect(refunds).toContain("text-red-700");
    expect(refunds).not.toContain("text-emerald-700");
  });

  it("shows an em dash with an explanation instead of a fake 0 when there is no data", () => {
    const html = renderToStaticMarkup(<StatTile label="佣金" value={null} emptyDescription="還沒有成交" change={{ value: "+1", direction: "up" }} />);
    expect(html).toContain('<span aria-hidden="true">—</span><span class="sr-only">無資料</span>');
    expect(html).toContain("還沒有成交");
    expect(html).not.toMatch(/>0</);
    // 沒有資料時不顯示變化量。
    expect(html).not.toContain("+1");
  });

  it("renders skeletons and aria-busy while loading, without a link", () => {
    const html = renderToStaticMarkup(<StatTile label="觀看" value="10" loading href="/lives" />);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("data-stat-tile-loading");
    expect(html).toContain("載入中");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain(">10<");
  });

  it("makes the whole tile one link when href is given", () => {
    const html = renderToStaticMarkup(<StatTile label="下單" value="42" href="/orders" />);
    expect(html).toMatch(/^<a [^>]*href="\/orders"/);
    expect(html).toContain("hover:border-blue-300");
  });

  it("renders a footer after the value, and hides it while loading", () => {
    const html = renderToStaticMarkup(<StatTile label="營收" value="NT$1" footer={<button type="button">怎麼算</button>} />);
    expect(html.indexOf("NT$1")).toBeLessThan(html.indexOf("怎麼算"));
    expect(renderToStaticMarkup(<StatTile label="營收" value="NT$1" loading footer={<button type="button">怎麼算</button>} />)).not.toContain("怎麼算");
  });
});

describe("StatTileGrid", () => {
  it("lays tiles out 2 / 3 / 5 columns and can name the group", () => {
    const html = renderToStaticMarkup(<StatTileGrid label="本週重點"><span>a</span></StatTileGrid>);
    expect(html).toContain("grid-cols-2");
    expect(html).toContain("md:grid-cols-3");
    expect(html).toContain("xl:grid-cols-5");
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="本週重點"');
  });
});

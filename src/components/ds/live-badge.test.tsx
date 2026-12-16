import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LiveBadge } from "./live-badge";

describe("LiveBadge", () => {
  it("is red with white text, reads 直播中 to screen readers and stops pulsing under reduced motion", () => {
    const html = renderToStaticMarkup(<LiveBadge />);
    expect(html).toContain("bg-live");
    expect(html).toContain("text-white");
    expect(html).toContain('<span aria-hidden="true">LIVE</span>');
    expect(html).toContain('<span class="sr-only">直播中</span>');
    expect(html).toMatch(/data-live-dot="" class="[^"]*animate-pulse motion-reduce:animate-none/);
  });

  it("can turn the pulse off and change the labels", () => {
    const html = renderToStaticMarkup(<LiveBadge pulse={false} label="直播" srLabel="正在直播" size="sm" />);
    expect(html).not.toContain("animate-pulse");
    expect(html).toContain(">直播</span>");
    expect(html).toContain("正在直播");
  });
});

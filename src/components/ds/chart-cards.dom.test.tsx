// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BarChartCard, DonutChartCard } from "./chart-cards";
import { chartColor } from "./chart";

let container: HTMLDivElement;
let root: Root;

function mockReducedMotion(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  mockReducedMotion(false);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => { root.render(node); });
}

const rows = [
  { live: "12/1 場", signup: 120, watch: 80, order: 12 },
  { live: "12/8 場", signup: 90, watch: 70, order: 9 },
];
const series = [
  { key: "signup", label: "報名" },
  { key: "watch", label: "觀看" },
  { key: "order", label: "下單" },
];

describe("BarChartCard", () => {
  it("hides the drawing from screen readers and offers a data table, legend and summary instead", async () => {
    await render(<BarChartCard title="各場報名與觀看" data={rows} categoryKey="live" series={series} summary="12/1 場報名最多。" valueFormatter={(value) => `${value} 人`} />);
    expect(container.querySelector("h2")!.textContent).toBe("各場報名與觀看");
    const table = container.querySelector("table.sr-only")!;
    expect(table.querySelector("caption")!.textContent).toBe("各場報名與觀看資料表");
    expect([...table.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual(["項目", "報名", "觀看", "下單"]);
    expect([...table.querySelectorAll("tbody tr")[0]!.children].map((cell) => cell.textContent)).toEqual(["12/1 場", "120 人", "80 人", "12 人"]);
    expect(container.querySelector('[data-slot="chart"]')!.closest('[aria-hidden="true"]')).not.toBeNull();
    const figure = container.querySelector("figure")!;
    expect(document.getElementById(figure.getAttribute("aria-describedby")!)!.textContent).toBe("12/1 場報名最多。");
    expect([...container.querySelectorAll("ul li")].map((item) => item.textContent)).toEqual(["報名", "觀看", "下單"]);
  });

  it("gives each series the next chart color through CSS variables, not a <style> element", async () => {
    await render(<BarChartCard title="t" data={rows} categoryKey="live" series={series} />);
    const chart = container.querySelector<HTMLElement>('[data-slot="chart"]')!;
    expect(chart.style.getPropertyValue("--color-signup")).toBe(chartColor(0));
    expect(chart.style.getPropertyValue("--color-order")).toBe(chartColor(2));
    expect(container.querySelector("style")).toBeNull();
  });

  it("shows an empty state instead of a chart of zeros", async () => {
    await render(<BarChartCard title="t" data={[{ live: "a", signup: 0, watch: 0, order: 0 }]} categoryKey="live" series={series} emptyTitle="還沒有場次" emptyDescription="開第一場直播後會顯示。" />);
    expect(container.querySelector('[data-slot="empty-state"] h3')!.textContent).toBe("還沒有場次");
    expect(container.querySelector('[data-slot="chart"]')).toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });

  it("shows a busy skeleton while loading and an alert on error", async () => {
    await render(<BarChartCard title="t" data={rows} categoryKey="live" series={series} loading />);
    expect(container.querySelector('[aria-busy="true"]')!.textContent).toContain("圖表載入中");
    expect(container.querySelector('[data-slot="chart"]')).toBeNull();
    await render(<BarChartCard title="t" data={rows} categoryKey="live" series={series} error="資料讀取失敗，請重新整理。" />);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("資料讀取失敗，請重新整理。");
  });
});

describe("DonutChartCard", () => {
  const slices = [
    { key: "line", label: "LINE", value: 60 },
    { key: "fb", label: "Facebook", value: 30 },
    { key: "direct", label: "直接進入", value: 10 },
  ];

  it("shows the total in the middle and value plus percentage in the legend and table", async () => {
    await render(<DonutChartCard title="來源佔比" data={slices} centerLabel="報名" />);
    expect(container.textContent).toContain("報名100");
    expect([...container.querySelectorAll("ul li")].map((item) => item.textContent)).toEqual(["LINE60（60%）", "Facebook30（30%）", "直接進入10（10%）"]);
    expect([...container.querySelectorAll("table tbody tr")[1]!.children].map((cell) => cell.textContent)).toEqual(["Facebook", "30", "30%"]);
  });

  it("shows an empty state when every slice is zero", async () => {
    await render(<DonutChartCard title="來源佔比" data={slices.map((slice) => ({ ...slice, value: 0 }))} />);
    expect(container.querySelector('[data-slot="empty-state"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="chart"]')).toBeNull();
  });

  it("renders under reduced motion too", async () => {
    mockReducedMotion(true);
    await render(<DonutChartCard title="來源佔比" data={slices} />);
    expect(container.querySelector('[data-slot="chart"]')).not.toBeNull();
  });
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MetricHelp } from "./metric-help";
import { METRIC_DEFINITIONS } from "@/lib/metric-definitions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const button = () => container.querySelector("button")!;
const panel = () => container.querySelector<HTMLElement>("[role='note']")!;

beforeEach(async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<MetricHelp metric="views" />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("MetricHelp", () => {
  it("預設收起，按鈕有指標名稱的無障礙名稱並指向說明面板", () => {
    expect(button().getAttribute("aria-label")).toBe("觀看人次怎麼算");
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(button().type).toBe("button");
    expect(button().getAttribute("aria-controls")).toBe(panel().id);
    expect(panel().hidden).toBe(true);
  });

  it("點擊可開關，開啟時顯示定義與注意事項", async () => {
    await act(async () => button().click());
    expect(button().getAttribute("aria-expanded")).toBe("true");
    expect(panel().hidden).toBe(false);
    expect(panel().textContent).toContain(METRIC_DEFINITIONS.views.definition);
    expect(panel().textContent).toContain(METRIC_DEFINITIONS.views.caveat!);
    await act(async () => button().click());
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(panel().hidden).toBe(true);
  });

  it("按 Esc 收起，且焦點仍在按鈕上", async () => {
    await act(async () => button().click());
    button().focus();
    await act(async () => { button().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button());
  });

  it("伺服器端輸出已含按鈕與（隱藏的）說明，且多個實例的面板 id 不重複", () => {
    const html = renderToStaticMarkup(<><MetricHelp metric="views" /><MetricHelp metric="paidOrders" /></>);
    expect(html).toContain('aria-label="觀看人次怎麼算"');
    expect(html).toContain('aria-label="完成付款且未退款的訂單怎麼算"');
    const ids = [...html.matchAll(/aria-controls="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(2);
  });
});

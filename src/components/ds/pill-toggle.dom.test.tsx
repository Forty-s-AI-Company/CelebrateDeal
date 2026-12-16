// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PillToggle } from "./pill-toggle";

type Metric = "signup" | "watch" | "order";
const options = [
  { value: "signup", label: "報名" },
  { value: "watch", label: "觀看" },
  { value: "order", label: "下單" },
] as const;

let container: HTMLDivElement;
let root: Root;
const onChange = vi.fn<(value: Metric) => void>();

function Harness() {
  const [value, setValue] = useState<Metric>("signup");
  return <PillToggle label="排行指標" options={options} value={value} onValueChange={(next) => { onChange(next); setValue(next); }} />;
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onChange.mockClear();
  await act(async () => { root.render(<Harness />); });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

const radios = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const checked = () => radios().map((radio) => radio.getAttribute("aria-checked"));

describe("PillToggle", () => {
  it("is a named radiogroup with one checked radio button per option", () => {
    const group = container.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("排行指標");
    expect(radios().map((radio) => radio.textContent)).toEqual(["報名", "觀看", "下單"]);
    expect(radios().every((radio) => radio.type === "button")).toBe(true);
    expect(checked()).toEqual(["true", "false", "false"]);
  });

  it("selects another option on click and never ends up with nothing selected", async () => {
    await act(async () => { radios()[2]!.click(); });
    expect(onChange).toHaveBeenLastCalledWith("order");
    expect(checked()).toEqual(["false", "false", "true"]);
    await act(async () => { radios()[2]!.click(); });
    expect(checked()).toEqual(["false", "false", "true"]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("is one tab stop that lands on the selected option", async () => {
    await act(async () => { radios()[1]!.click(); });
    const group = container.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(group.tabIndex).toBe(0);
    await act(async () => { group.focus(); });
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
  });

  it("moves focus with the arrow keys", async () => {
    radios()[0]!.focus();
    await act(async () => {
      radios()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios()[1]);
  });
});

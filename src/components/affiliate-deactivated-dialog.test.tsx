// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AffiliateDeactivatedDialog } from "./affiliate-deactivated-dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/affiliates?deactivated=affiliate-1&keep=1");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AffiliateDeactivatedDialog message="合成夥伴的推廣資格已停用" />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});
const dialog = () => container.querySelector('[role="alertdialog"]');

describe("AffiliateDeactivatedDialog", () => {
  it("names the dialog by its message, has one button and starts on it", () => {
    expect(document.getElementById(dialog()!.getAttribute("aria-labelledby")!)!.textContent).toBe("合成夥伴的推廣資格已停用");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["知道了"]);
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("takes the partner out of the address, so a reload does not show it again, and stays open meanwhile", async () => {
    await act(async () => { vi.runAllTimers(); });
    expect(window.location.search).toBe("?keep=1");
    expect(dialog()).not.toBeNull();
  });

  it.each([
    ["the button", () => container.querySelector("button")!.click()],
    ["Escape", () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))],
  ])("closes with %s", async (_name, close) => {
    await act(async () => { close(); });
    expect(dialog()).toBeNull();
  });
});

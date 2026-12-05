// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COPY_LINK_RESET_MS, CopyLinkButton } from "./copy-link-button";

const URL_VALUE = "https://app.example.test/live/friday-sale";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function button() {
  return container.querySelector("button") as HTMLButtonElement;
}

async function click() {
  await act(async () => {
    button().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function stubClipboard(writeText: ((text: string) => Promise<void>) | undefined) {
  vi.stubGlobal("navigator", writeText ? { clipboard: { writeText } } : {});
}

describe("CopyLinkButton", () => {
  it("is a keyboard-reachable button with a readable name", () => {
    stubClipboard(vi.fn());
    act(() => root.render(<CopyLinkButton value={URL_VALUE} />));
    expect(button().type).toBe("button");
    expect(button().textContent).toBe("複製連結");
    expect(container.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
  });

  it("copies the full URL, announces it, and returns to the idle label after 2 seconds", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    act(() => root.render(<CopyLinkButton value={URL_VALUE} />));

    await click();
    expect(writeText).toHaveBeenCalledWith(URL_VALUE);
    expect(button().textContent).toBe("已複製");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("已複製連結到剪貼簿。");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    act(() => { vi.advanceTimersByTime(COPY_LINK_RESET_MS - 1); });
    expect(button().textContent).toBe("已複製");
    act(() => { vi.advanceTimersByTime(1); });
    expect(button().textContent).toBe("複製連結");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");
    expect(COPY_LINK_RESET_MS).toBe(2000);
  });

  it("shows a visible message and a selected, readable URL when the clipboard API does not exist", async () => {
    stubClipboard(undefined);
    act(() => root.render(<CopyLinkButton value={URL_VALUE} />));

    await click();
    expect(button().textContent).toBe("複製失敗，重試");
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("瀏覽器無法自動複製");
    const input = container.querySelector('input[aria-label="完整連結"]') as HTMLInputElement;
    expect(input.value).toBe(URL_VALUE);
    expect(input.readOnly).toBe(true);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(URL_VALUE.length);
  });

  it("falls back the same way when the browser rejects the write, and recovers on a later success", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    stubClipboard(writeText);
    act(() => root.render(<CopyLinkButton value={URL_VALUE} />));

    await click();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    await click();
    expect(button().textContent).toBe("已複製");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

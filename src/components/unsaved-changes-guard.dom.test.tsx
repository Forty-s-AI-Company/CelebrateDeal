// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnsavedChangesGuard } from "./unsaved-changes-guard";

let container: HTMLDivElement;
let root: Root;
let linkClicks: string[];

function Harness({ onSubmit }: { onSubmit?: (event: React.FormEvent) => void }) {
  return (
    <div>
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a plain anchor stands in for next/link in this DOM test */}
      <nav><a href="/elsewhere">商品</a><a href="#top">頁內</a><a href="https://elsewhere.example.test/">外部</a></nav>
      <UnsavedChangesGuard />
      <form onSubmit={onSubmit} aria-busy="false">
        <input name="title" defaultValue="原標題" aria-label="標題" />
        <button type="submit">儲存</button>
      </form>
    </div>
  );
}

async function mount(props: Parameters<typeof Harness>[0] = {}) {
  await act(async () => { root.render(<Harness {...props} />); });
}

async function edit(value = "新標題") {
  const input = container.querySelector<HTMLInputElement>("input[name=title]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickLink(text: string) {
  const link = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === text)!;
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => { link.dispatchEvent(event); });
  return event;
}

function beforeUnload() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]');

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  linkClicks = [];
  // Stands in for Next's Link handler: records replayed clicks that were allowed through.
  container.addEventListener("click", (event) => {
    const anchor = (event.target as Element).closest("a");
    if (anchor) { linkClicks.push(anchor.getAttribute("href")!); event.preventDefault(); }
  });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

describe("UnsavedChangesGuard", () => {
  it("does not interrupt when nothing was edited", async () => {
    await mount();
    expect(beforeUnload().defaultPrevented).toBe(false);
    await clickLink("商品");
    expect(dialog()).toBeNull();
    expect(linkClicks).toEqual(["/elsewhere"]);
  });

  it("asks before an in-app link and before the tab closes once the form was edited", async () => {
    await mount();
    await edit();
    expect(beforeUnload().defaultPrevented).toBe(true);
    const event = await clickLink("商品");
    expect(event.defaultPrevented).toBe(true);
    expect(linkClicks).toEqual([]);
    expect(dialog()?.textContent).toContain("你有尚未儲存的變更，要離開嗎？");
  });

  it("keeps the page and the typed value when the user cancels, and focus returns to the link", async () => {
    await mount();
    await edit();
    await clickLink("商品");
    const cancel = Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === "留在此頁")!;
    await act(async () => { cancel.click(); });
    expect(dialog()).toBeNull();
    expect(linkClicks).toEqual([]);
    expect(container.querySelector<HTMLInputElement>("input[name=title]")!.value).toBe("新標題");
  });

  it("continues to the link after the user confirms leaving", async () => {
    await mount();
    await edit();
    await clickLink("商品");
    const leave = Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === "離開")!;
    await act(async () => { leave.click(); });
    expect(dialog()).toBeNull();
    expect(linkClicks).toEqual(["/elsewhere"]);
  });

  it("does not intercept hash-only, external, or modified-click links", async () => {
    await mount();
    await edit();
    await clickLink("頁內");
    await clickLink("外部");
    const link = container.querySelector<HTMLAnchorElement>('a[href="/elsewhere"]')!;
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true })); });
    expect(dialog()).toBeNull();
  });

  it("stops warning once the edit is reverted to the saved values", async () => {
    await mount();
    await edit();
    await edit("原標題");
    expect(beforeUnload().defaultPrevented).toBe(false);
  });

  it("does not warn while a submit is in flight (a successful save navigates away)", async () => {
    await mount({ onSubmit: (event) => event.preventDefault() });
    await edit();
    await act(async () => { container.querySelector("form")!.requestSubmit(); });
    expect(beforeUnload().defaultPrevented).toBe(false);
    await clickLink("商品");
    expect(dialog()).toBeNull();
    // A later edit (for example after a failed save) arms it again.
    await edit("再改一次");
    expect(beforeUnload().defaultPrevented).toBe(true);
  });

  it("removes its listeners when unmounted", async () => {
    await mount();
    await edit();
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    expect(beforeUnload().defaultPrevented).toBe(false);
  });
});

// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSlugField } from "./live-slug-field";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

function Harness({ initialTitle = "", initialSlug = "", onAutoFill = vi.fn() }: { initialTitle?: string; initialSlug?: string; onAutoFill?: () => void }) {
  const [title, setTitle] = useState(initialTitle);
  return (
    <>
      <input aria-label="標題" value={title} onChange={(event) => setTitle(event.target.value)} />
      <LiveSlugField title={title} initialValue={initialSlug} serverTaken={false} draftTaken={false} onChange={vi.fn()} onAutoFill={onAutoFill} />
    </>
  );
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const titleInput = () => container.querySelector<HTMLInputElement>('input[aria-label="標題"]')!;
const slugInput = () => container.querySelector<HTMLInputElement>("#live-slug")!;

describe("LiveSlugField 自動帶入與中文說明", () => {
  it("輸入中文標題時退回 live-xxxxx，顯示固定說明與「已自動產生網址，可自行修改」，並通知外層存草稿", async () => {
    const onAutoFill = vi.fn();
    await act(async () => { root.render(<Harness onAutoFill={onAutoFill} />); });
    expect(container.textContent).toContain("只能用英文小寫、數字與連字號（-）");
    expect(container.textContent).not.toContain("已自動產生網址，可自行修改");

    await type(titleInput(), "週五新品導購直播");
    expect(slugInput().value).toMatch(/^live-[a-z2-9]{5}$/u);
    expect(container.textContent).toContain("已自動產生網址，可自行修改");
    expect(slugInput().getAttribute("aria-describedby")).toBe("live-slug-message live-slug-rule live-slug-auto");
    expect(onAutoFill).toHaveBeenCalled();
  });

  it("標題含英文字時不顯示退回提示", async () => {
    await act(async () => { root.render(<Harness />); });
    await type(titleInput(), "週五 New Arrivals");
    expect(slugInput().value).toMatch(/^new-arrivals-[a-z2-9]{5}$/u);
    expect(container.textContent).not.toContain("已自動產生網址，可自行修改");
  });

  it("使用者改過網址後停止自動帶入，提示也消失", async () => {
    await act(async () => { root.render(<Harness />); });
    await type(titleInput(), "新品");
    await type(slugInput(), "my-sale");
    await type(titleInput(), "新品第二場");
    expect(slugInput().value).toBe("my-sale");
    expect(container.textContent).not.toContain("已自動產生網址，可自行修改");
  });

  it("編輯既有直播時不覆蓋已存在的網址", async () => {
    await act(async () => { root.render(<Harness initialTitle="舊標題" initialSlug="existing-live" />); });
    await type(titleInput(), "全新標題");
    expect(slugInput().value).toBe("existing-live");
  });
});

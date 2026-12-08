// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TeamCreateFields } from "./team-create-fields";

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(<TeamCreateFields />); });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const nameInput = () => container.querySelector<HTMLInputElement>('input[name="name"]')!;
const slugInput = () => container.querySelector<HTMLInputElement>('input[name="slug"]')!;

describe("TeamCreateFields 團隊網址自動帶入", () => {
  it("一開始網址留白，輸入英文名稱後自動建議代稱", async () => {
    expect(slugInput().value).toBe("");
    await type(nameInput(), "North Partners");
    expect(slugInput().value).toMatch(/^north-partners-[a-z2-9]{5}$/u);
  });

  it("名稱全是中文時退回 team-xxxxx 並提示可自行修改", async () => {
    await type(nameInput(), "北區夥伴團隊");
    expect(slugInput().value).toMatch(/^team-[a-z2-9]{5}$/u);
    expect(container.textContent).toContain("已自動產生網址，可自行修改");
  });

  it("使用者改過網址後不再覆蓋；清空網址也視為自己改過（留白由伺服器自動產生）", async () => {
    await type(nameInput(), "North Partners");
    await type(slugInput(), "my-team");
    await type(nameInput(), "South Partners");
    expect(slugInput().value).toBe("my-team");

    await type(slugInput(), "");
    await type(nameInput(), "East Partners");
    expect(slugInput().value).toBe("");
  });

  it("名稱清空時網址也一併清空（尚未自己改過）", async () => {
    await type(nameInput(), "North Partners");
    await type(nameInput(), "");
    expect(slugInput().value).toBe("");
  });
});

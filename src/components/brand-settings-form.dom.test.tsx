// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/brand-settings-actions", () => ({ saveBrandSettingsActionState: vi.fn() }));
vi.mock("@/components/media-upload-field", () => ({ MediaUploadField: () => <div data-testid="media-upload" /> }));

import { BrandSettingsForm } from "./brand-settings-form";

const baseValues = {
  name: "",
  slug: "",
  primaryColor: "#2563eb",
  ctaColor: "#f97316",
  timezone: "Asia/Taipei",
  supportEmail: "",
  senderName: "",
  contactUrl: "",
  logoUrl: "",
};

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

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const nameInput = () => container.querySelector<HTMLInputElement>('input[name="name"]')!;
const slugInput = () => container.querySelector<HTMLInputElement>('input[name="slug"]')!;

async function renderForm(values = baseValues) {
  await act(async () => { root.render(<BrandSettingsForm initialValues={values} csrfField={null} />); });
}

describe("BrandSettingsForm 品牌網址自動帶入", () => {
  it("新品牌輸入英文名稱時帶入代稱，並顯示固定說明", async () => {
    await renderForm();
    expect(container.textContent).toContain("只能用英文小寫、數字與連字號（-）");

    await type(nameInput(), "North Brand");
    expect(slugInput().value).toMatch(/^north-brand-[a-z2-9]{5}$/u);
    expect(container.textContent).not.toContain("已自動產生網址，可自行修改");
  });

  it("名稱全是中文時退回 brand-xxxxx 並提示可自行修改", async () => {
    await renderForm();
    await type(nameInput(), "北區品牌");
    expect(slugInput().value).toMatch(/^brand-[a-z2-9]{5}$/u);
    expect(container.textContent).toContain("已自動產生網址，可自行修改");
  });

  it("使用者手動改過網址後，再改名稱也不會被覆蓋", async () => {
    await renderForm();
    await type(nameInput(), "North Brand");
    await type(slugInput(), "my-brand");
    await type(nameInput(), "South Brand");
    expect(slugInput().value).toBe("my-brand");
    expect(container.textContent).not.toContain("已自動產生網址，可自行修改");
  });

  it("既有品牌已有網址時，改名稱不會覆蓋網址", async () => {
    await renderForm({ ...baseValues, name: "舊品牌", slug: "existing-brand" });
    await type(nameInput(), "全新品牌名稱");
    expect(slugInput().value).toBe("existing-brand");
  });
});

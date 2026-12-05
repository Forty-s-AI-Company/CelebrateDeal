// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Video } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/actions/product-server-actions", () => ({ upsertProductAction: vi.fn() }));
vi.mock("@/app/actions/webinar-resource-actions", () => ({ upsertTemplateAction: vi.fn(), upsertVideoAction: vi.fn() }));
vi.mock("@/app/actions/interaction-actions", () => ({
  unbindInteractionScriptFromLiveAction: vi.fn(),
  upsertInteractionScriptAction: vi.fn(),
}));
vi.mock("@/components/csrf-field", () => ({ CsrfField: () => <input type="hidden" name="_csrf" value="csrf" /> }));

import { ProductFormClient } from "./product-form-client";
import { MessageTemplateFormClient } from "./message-template-form-client";
import { VideoForm } from "./video-form";
import { InteractionScriptForm } from "./interaction-script-form";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

const video: Video = {
  id: "v1", vendorId: "vendor", title: "測試影片", description: null, sourceType: "url",
  videoUrl: "https://media.example.test/a.mp4", thumbnailUrl: null, thumbnailAssetId: null, durationSec: 60,
  status: "ready", cloudflareStreamUid: null, cloudflareLiveInputUid: null, cloudflarePlaybackId: null,
  cloudflareReadyToStream: false, liveStreamKey: null, liveInputStatus: null, estimatedMinutes: 1,
  createdAt: new Date("2026-01-01T00:00:00.000Z"), updatedAt: new Date("2026-01-01T00:00:00.000Z"),
} as Video;

const template = {
  id: "t1", name: "開播提醒", channel: "email", trigger: "live_reminder", subject: "直播即將開始",
  body: "嗨 {{name}}", isActive: true, updatedAt: "2026-08-08T00:00:00.000Z",
} satisfies Parameters<typeof MessageTemplateFormClient>[0]["template"];

const forms: Array<{ name: string; field: string; element: () => React.ReactElement }> = [
  { name: "商品表單", field: "name", element: () => <ProductFormClient csrfToken="csrf" /> },
  { name: "影片表單", field: "title", element: () => <VideoForm video={video} /> },
  { name: "信件範本表單", field: "name", element: () => <MessageTemplateFormClient template={template} csrfField={null} /> },
  { name: "互動腳本表單", field: "name", element: () => <InteractionScriptForm roles={[]} products={[]} csrfToken="csrf" /> },
];

function beforeUnload() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe.each(forms)("$name 的未儲存離開提醒", ({ field, element }) => {
  async function mount() {
    await act(async () => { root.render(element()); });
  }
  const input = () => container.querySelector<HTMLInputElement>(`form input[name="${field}"]`)!;

  async function type(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("沒改動時不提醒", async () => {
    await mount();
    expect(beforeUnload().defaultPrevented).toBe(false);
  });

  it("修改後離開會提醒，改回原值就不提醒", async () => {
    await mount();
    const original = input().value;
    await type(`${original} 已修改`);
    expect(beforeUnload().defaultPrevented).toBe(true);
    await type(original);
    expect(beforeUnload().defaultPrevented).toBe(false);
  });

  it("送出儲存後不再提醒", async () => {
    await mount();
    await type(`${input().value} 已修改`);
    const form = container.querySelector("form")!;
    form.addEventListener("submit", (event) => event.preventDefault());
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(beforeUnload().defaultPrevented).toBe(false);
  });
});

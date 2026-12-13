// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectCreateFields } from "./project-create-fields";

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(<ProjectCreateFields />); });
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

describe("ProjectCreateFields", () => {
  it("starts empty and fills the slug from the project name", async () => {
    expect(slugInput().value).toBe("");
    await type(nameInput(), "AI Live Launch");
    expect(slugInput().value).toMatch(/^ai-live-launch-[a-z0-9]{5}$/);
  });

  it("falls back to a generic slug for a Chinese-only name", async () => {
    await type(nameInput(), "變現直播");
    expect(slugInput().value).toMatch(/^project-[a-z0-9]{5}$/);
  });

  it("stops overwriting once the user edits the slug", async () => {
    await type(nameInput(), "First");
    await type(slugInput(), "my-own");
    await type(nameInput(), "Second name");
    expect(slugInput().value).toBe("my-own");
  });
});

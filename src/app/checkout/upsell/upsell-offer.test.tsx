// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostPurchaseOffer } from "@/lib/post-purchase-offer";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { UpsellOffer } from "./upsell-offer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const offer = { kind: "upsell", productId: "add-on", productName: "合成加購", amountCents: 1000, currency: "TWD" } as PostPurchaseOffer;

beforeEach(() => {
  push.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

async function accept(response: unknown) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  await act(async () => { root.render(<UpsellOffer grantId="grant-1" vendorId="vendor-1" initialOffer={offer} csrfToken="csrf" />); });
  await act(async () => { Array.from(container.querySelectorAll("button")).find((item) => item.textContent === "確認加購，前往結帳")!.click(); });
  return container.querySelector('[role="alert"]')!.textContent;
}

describe("UpsellOffer refusals", () => {
  it("says the earlier add-on payment is being confirmed (PAY-09)", async () => {
    expect(await accept({ ok: false, status: 409, json: async () => ({ error: "x", code: "PAYMENT_CONFIRMING" }) })).toContain("請先不要重複加購");
    expect(push).not.toHaveBeenCalled();
  });

  it("says the add-on has ended (A20-06 r-2)", async () => {
    const message = await accept({ ok: false, status: 409, json: async () => ({ error: "x", code: "ADD_ON_ENDED" }) });
    expect(message).toContain("不能再加購");
    expect(message).not.toContain("請先不要重複加購");
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ["another 409", { ok: false, status: 409, json: async () => ({ error: "x" }) }],
    ["an unreadable 409", { ok: false, status: 409, json: async () => { throw new SyntaxError("synthetic"); } }],
    ["a server error", { ok: false, status: 503, json: async () => ({}) }],
  ])("keeps the general message for %s", async (_label, response) => {
    expect(await accept(response)).toContain("目前無法確認加購選擇");
    expect(push).not.toHaveBeenCalled();
  });
});

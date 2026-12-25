// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeRepurchaseConfirmation } from "@/lib/checkout-idempotency";
import { RepurchaseButton } from "./repurchase-button";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const button = (name: string) => Array.from(document.body.querySelectorAll("button")).find((item) => item.textContent === name)!;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
});

describe("RepurchaseButton (PAY-09)", () => {
  it("opens the checkout only after the buyer confirms they have not paid", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    await act(async () => { root.render(<RepurchaseButton href="/checkout/vendor-1/product-1" />); });
    await act(async () => { button("我確定還沒付款，重新購買").click(); });
    expect(document.body.querySelector('[role="alertdialog"]')!.textContent).toContain("已付款或不確定時，請先聯絡客服確認");
    expect(document.activeElement).toBe(button("先不要"));
    await act(async () => { button("先不要").click(); });
    expect(assign).not.toHaveBeenCalled();

    await act(async () => { button("我確定還沒付款，重新購買").click(); });
    await act(async () => { button("還沒付款，重新購買").click(); });
    expect(assign).toHaveBeenCalledExactlyOnceWith("/checkout/vendor-1/product-1");
  });

  it("hands the confirmation of this order to the checkout page, not through the address, and only once confirmed (A21-06 M7)", async () => {
    const order = { vendorId: "vendor-1", productId: "product-1", idempotencyKey: "123e4567-e89b-42d3-a456-426614174000" };
    const taken = () => takeRepurchaseConfirmation(window.sessionStorage, "vendor-1", "product-1", Date.now());
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    await act(async () => { root.render(<RepurchaseButton href="/checkout/vendor-1/product-1" order={order} />); });
    await act(async () => { button("我確定還沒付款，重新購買").click(); });
    await act(async () => { button("先不要").click(); });
    expect(taken()).toBeNull();
    await act(async () => { button("我確定還沒付款，重新購買").click(); });
    await act(async () => { button("還沒付款，重新購買").click(); });
    expect(assign).toHaveBeenCalledExactlyOnceWith("/checkout/vendor-1/product-1");
    expect(taken()).toEqual({ ...order, confirmedAt: expect.any(Number) });
    expect(taken()).toBeNull();
  });
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({ scheduleCheaperPlanAction: vi.fn(), cancelScheduledPlanAction: vi.fn() }));
vi.mock("./actions", () => actions);

import { CheaperPlanForm, ScheduledPlanNotice } from "./scheduled-plan";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.clearAllMocks();
});

async function mount(element: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  cleanups.push(async () => { await act(async () => root.unmount()); container.remove(); });
}
const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]');
async function press(name: string) {
  const button = Array.from(document.body.querySelectorAll("button")).find((item) => item.textContent?.trim() === name);
  await act(async () => button!.click());
}

const startsAt = new Date("2099-01-01T00:00:00.000Z");
const starter = { id: "plan-starter", name: "Starter", monthlyPriceCents: 298_000, includedStreamMinutes: 18_000 };

describe("CheaperPlanForm", () => {
  it("says when, what stays and what it will cost, and changes nothing until 確認更換", async () => {
    await mount(<CheaperPlanForm csrfToken="csrf" plan={starter} currentPlanName="Team / Pro" startsAt={startsAt} />);
    await press("變更方案");
    expect(dialog()!.querySelector("h2")!.textContent).toBe("1 月 1 日起改成 Starter");
    expect(dialog()!.querySelector("p")!.textContent).toBe("12 月照 Team / Pro 收費和使用。\n下個月起每月 NT$2,980，觀看時數改為 300 小時。");
    expect(Array.from(dialog()!.querySelectorAll("button"), (button) => button.textContent)).toEqual(["取消", "確認更換"]);
    await press("取消");
    expect(dialog()).toBeNull();
    expect(actions.scheduleCheaperPlanAction).not.toHaveBeenCalled();

    await press("變更方案");
    await press("確認更換");
    expect(actions.scheduleCheaperPlanAction).toHaveBeenCalledOnce();
    expect(Object.fromEntries(actions.scheduleCheaperPlanAction.mock.calls[0]![0])).toEqual({
      _csrf: "csrf", planId: "plan-starter", shownMonthlyPriceCents: "298000", shownStartsAt: "2099-01-01T00:00:00.000Z",
    });
  });

  it("names a plan without a watch hour limit as such", async () => {
    await mount(<CheaperPlanForm csrfToken="csrf" plan={{ ...starter, includedStreamMinutes: 0 }} currentPlanName="Team / Pro" startsAt={startsAt} />);
    await press("變更方案");
    expect(dialog()!.textContent).toContain("觀看時數不限");
  });
});

describe("ScheduledPlanNotice", () => {
  it("takes the change back with one press", async () => {
    await mount(<ScheduledPlanNotice csrfToken="csrf" scheduled={{ startedAt: startsAt, plan: { name: "Starter" } }} canCancel />);
    expect(document.body.textContent).toContain("1 月 1 日起改成 Starter");
    await press("取消更換");
    expect(actions.cancelScheduledPlanAction).toHaveBeenCalledOnce();
  });
});

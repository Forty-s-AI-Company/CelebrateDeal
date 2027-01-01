import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn(), captureOperationalError: vi.fn() }));
vi.mock("@/lib/db", () => ({ getDb: () => ({ $queryRaw: mocks.queryRaw }) }));
vi.mock("@/lib/monitoring", () => ({ captureOperationalError: mocks.captureOperationalError }));

import DashboardCommissionVoidNotice from "./dashboard-commission-void-notice";

const render = async () => renderToStaticMarkup(<>{await DashboardCommissionVoidNotice({ vendorId: "vendor-1" })}</>);

beforeEach(() => vi.clearAllMocks());

describe("dashboard line for voided paid commissions (A22-05)", () => {
  it("links to the commission page while a notice is open, and shows nothing otherwise", async () => {
    mocks.queryRaw.mockResolvedValue([{ count: 2 }]);
    const html = await render();
    expect(html).toContain('href="/affiliates/commissions"');
    expect(html).toContain("平台已作廢 2 筆你付過的佣金，查看");

    mocks.queryRaw.mockResolvedValue([{ count: 0 }]);
    expect(await render()).toBe("");
  });

  it("hides the line instead of failing the dashboard when the read fails", async () => {
    mocks.queryRaw.mockRejectedValue(new Error("synthetic"));
    expect(await render()).toBe("");
    expect(mocks.captureOperationalError).toHaveBeenCalledOnce();
  });
});

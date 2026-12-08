import { describe, expect, it, vi } from "vitest";
import { registerRecoveryBoundaryTests } from "../test-support/recovery-boundary";

const execution = vi.hoisted(() => ({ executeNextWp4PayUniSandboxRefund: vi.fn() }));
vi.mock("@/lib/wp4-payuni-sandbox-refund-execution", () => execution);

registerRecoveryBoundaryTests("wp4-subscription-refund");

describe("wp4-subscription-refund response class (A8-03 recheck r-1)", () => {
  async function dispatch() {
    const handler = await import("./route");
    return handler.POST(new Request("http://127.0.0.1:31041/api/admin/ops/payuni/wp4-subscription-refund", {
      method: "POST",
      headers: { authorization: "Bearer synthetic-wp4-job-secret", "x-celebratedeal-source-sha": "a".repeat(40) },
    }));
  }

  it("does not report a refund the pre-provider check refused as needing reconciliation", async () => {
    const refused = { status: "REFUND_NOT_ELIGIBLE", purpose: "platform_subscription", phase: "remaining", providerWriteAttempted: false };
    execution.executeNextWp4PayUniSandboxRefund.mockResolvedValueOnce(refused);

    const response = await dispatch();

    expect(response.status).not.toBe(503);
    await expect(response.json()).resolves.toEqual(refused);
    // Server-fixed source and purpose; the database handle is the harness's mock.
    expect(execution.executeNextWp4PayUniSandboxRefund.mock.calls.at(-1)?.slice(1)).toEqual(["a".repeat(40), "platform_subscription"]);
  });

  it("keeps 503 for a refund PayUni may have processed", async () => {
    execution.executeNextWp4PayUniSandboxRefund.mockResolvedValueOnce({ status: "RECONCILIATION_REQUIRED", purpose: "platform_subscription", phase: "remaining", providerWriteAttempted: true });

    expect((await dispatch()).status).toBe(503);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailDeliveryOperationsActionState } from "@/app/actions/email-delivery-operations-actions";

const hookState = vi.hoisted(() => ({ actionState: null as EmailDeliveryOperationsActionState | null, pending: false }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useActionState: (_action: unknown, initialState: unknown) => [hookState.actionState ?? initialState, vi.fn(), hookState.pending],
  };
});
vi.mock("lucide-react", () => ({ AlertTriangle: () => <span />, Gauge: () => <span />, RotateCcw: () => <span />, Search: () => <span />, SlidersHorizontal: () => <span /> }));
vi.mock("@/app/actions/email-delivery-operations-actions", () => ({ manageEmailDeliveriesAction: vi.fn() }));
vi.mock("@/components/form-submit-button", () => ({
  FormSubmitButton: ({ children, name, value, disabled }: { children: ReactNode; name?: string; value?: string; disabled?: boolean }) => <button type="submit" name={name} value={value} disabled={disabled}>{children}</button>,
}));

import { EmailDeliveryOperationsWorkbench } from "./email-delivery-operations-workbench";

const trusted: EmailDeliveryOperationsActionState = {
  status: "idle",
  message: "",
  result: {
    criteria: { query: "", status: "ALL", trigger: "ALL", page: 1 },
    items: [],
    counts: { failed: 1, activeSuppressions: 2 },
    dailyUsage: { usedToday: 12, limit: 1000, enforced: false, deferred: 0 },
    totalItems: 0,
    page: 1,
    totalPages: 1,
    pageSize: 25,
  },
};

beforeEach(() => { hookState.actionState = null; hookState.pending = false; });

describe("EmailDeliveryOperationsWorkbench", () => {
  it("renders the successful action result instead of retaining the initial server list", () => {
    hookState.actionState = {
      status: "success",
      message: "找到 1 筆寄送紀錄。",
      result: {
        criteria: { query: "email_search_target", status: "failed", trigger: "registration_confirmed", page: 1 },
        items: [{
          id: "email_search_target",
          recipientMaskedEmail: "s***@example.test",
          status: "failed",
          trigger: "post_live_followup",
          attemptCount: 1,
          maxAttempts: 5,
          manualRetryCount: 0,
          createdAtLabel: "2026/08/10 06:00",
          sentAtLabel: null,
          nextAttemptAtLabel: null,
          lastManualRetryAtLabel: null,
          lastErrorCode: "network",
          canRetry: true,
        }],
        counts: { failed: 1, activeSuppressions: 0 },
        dailyUsage: { usedToday: 0, limit: 1000, enforced: false, deferred: 0 },
        totalItems: 1,
        page: 1,
        totalPages: 1,
        pageSize: 25,
      },
    };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("找到 1 筆寄送紀錄");
    expect(html).toContain("email_search_target");
    expect(html).toContain("s***@example.test");
    expect(html).toContain("課後通知");
    expect(html).toContain('value="post_live_followup"');
    expect(html).toContain('value="failed" selected=""');
  });

  it("keeps trusted controls available after a fail-closed action without echoing submitted state", () => {
    hookState.actionState = { status: "error", message: "請輸入完整收件 Email 或完整寄送編號。", result: null };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={<input name="_csrf" value="safe" readOnly />} />);
    expect(html).toContain("請輸入完整收件 Email 或完整寄送編號");
    expect(html).toContain('role="alert"');
    expect(html).toContain('name="query"');
    expect(html).toContain("寄送狀態");
    expect(html).toContain("通知類型");
    expect(html).toContain("查詢");
    expect(html).toContain('data-result-freshness="stale"');
    expect(html).toContain("本次條件尚未套用");
  });

  it("explains a delivery suppressed by the merchant blacklist", () => {
    const item = {
      id: "email_blacklisted_login",
      recipientMaskedEmail: "b***@example.test",
      status: "suppressed",
      trigger: "student_portal_magic_link",
      attemptCount: 1,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/11/10 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: null,
      lastManualRetryAtLabel: null,
      lastErrorCode: "recipient_blacklisted",
      canRetry: false,
    };
    hookState.actionState = { status: "success", message: "找到 1 筆寄送紀錄。", result: { ...trusted.result!, items: [item], totalItems: 1 } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("收件者在本商家黑名單中，此信（含學員登入信）不會寄送。");
    expect(html).not.toContain("寄送未完成，請稍後再查看狀態。");
  });

  it("explains a sequence e-mail held back because the recipient bought (「買了就停」)", () => {
    const item = {
      id: "email_sequence_purchased",
      recipientMaskedEmail: "p***@example.test",
      status: "superseded",
      trigger: "sequence_email",
      attemptCount: 1,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/11/17 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: null,
      lastManualRetryAtLabel: null,
      lastErrorCode: "sequence_recipient_purchased",
      canRetry: false,
    };
    hookState.actionState = { status: "success", message: "找到 1 筆寄送紀錄。", result: { ...trusted.result!, items: [item], totalItems: 1 } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("追銷序列信");
    expect(html).toContain("收件者報名後已在你這裡買了商品，這條序列開啟了「買了就停」，所以這封和剩下的追銷序列信都不會寄送。");
  });

  it("shows a plain reason and never the raw error code or the provider's name", () => {
    const base = {
      recipientMaskedEmail: "u***@example.test",
      status: "failed",
      trigger: "live_reminder",
      attemptCount: 1,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/12/05 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: null,
      lastManualRetryAtLabel: null,
      canRetry: true,
    };
    hookState.actionState = {
      status: "success",
      message: "找到 2 筆寄送紀錄。",
      result: {
        ...trusted.result!,
        items: [
          { ...base, id: "email_unknown_code", lastErrorCode: "resend_quota_exceeded" },
          { ...base, id: "email_network_code", lastErrorCode: "network" },
        ],
        totalItems: 2,
      },
    };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("寄送服務回報錯誤，請聯絡客服。");
    expect(html).toContain("寄送服務連線暫時失敗，系統會自動重試。");
    expect(html).not.toContain("resend_quota_exceeded");
    expect(html).not.toMatch(/resend/iu);
    expect(html).not.toContain("診斷代碼");
    expect(html).not.toContain(">network<");
  });

  it("shows today's usage against the limit and explains that it is only counted when not enforced", () => {
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("今日寄信用量");
    expect(html).toContain("今日已寄 <strong class=\"text-2xl font-bold text-slate-950\">12</strong>／上限 <strong class=\"text-slate-950\">1000</strong> 封");
    expect(html).toContain("因每日上限延後 <strong class=\"text-slate-950\">0</strong> 封");
    expect(html).toContain("目前只統計用量，不會因上限延後任何信。");
    expect(html).not.toContain("今天的寄信量已達上限");
  });

  it("explains enforced deferrals as next-day sends, not failures", () => {
    const deferredItem = {
      id: "email_deferred_by_limit",
      recipientMaskedEmail: "d***@example.test",
      status: "queued",
      trigger: "registration_confirmed",
      attemptCount: 0,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/12/05 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: "2026/12/06 00:00",
      lastManualRetryAtLabel: null,
      lastErrorCode: "daily_limit_deferred",
      canRetry: false,
    };
    hookState.actionState = {
      status: "success",
      message: "找到 1 筆寄送紀錄。",
      result: {
        ...trusted.result!,
        items: [deferredItem],
        totalItems: 1,
        dailyUsage: { usedToday: 300, limit: 300, enforced: true, deferred: 42 },
      },
    };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("因每日上限延後 <strong class=\"text-slate-950\">42</strong> 封");
    expect(html).toContain("超過上限的信會延到明天（台灣時間 0 點後）自動寄出，不算寄送失敗");
    expect(html).toContain("今天的寄信量已達上限，其餘到期的信會在明天自動寄出。");
    expect(html).toContain("今天的寄信量已達每日上限，這封信會在明天（台灣時間 0 點後）自動寄出。");
    expect(html).toContain("bg-blue-50");
    expect(html).not.toContain("daily_limit_deferred");
    expect(html).not.toContain("目前只統計用量");
  });

  it("keeps merchant copy free of banned jargon and light text colours", () => {
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).not.toMatch(/\b(CTA|Stream|Webinar|Funnel|Studio|Pixel|onboarding|stepper)\b|Step \d/u);
    expect(html).not.toMatch(/text-slate-(?:[1-5]00)\b/u);
  });

  it("announces pending state and renders independent suppression visibility", () => {
    hookState.pending = true;
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("有效退訂");
    expect(html).toContain(">2<");
  });
});

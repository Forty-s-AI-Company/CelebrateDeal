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
    dailyUsage: { usedToday: 12, limit: null, enforced: false, deferred: 0, skippedToday: 0 },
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
          canReleaseRecipientLimit: false,
        }],
        counts: { failed: 1, activeSuppressions: 0 },
        dailyUsage: { usedToday: 0, limit: null, enforced: false, deferred: 0, skippedToday: 0 },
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
      canReleaseRecipientLimit: false,
    };
    hookState.actionState = { status: "success", message: "找到 1 筆寄送紀錄。", result: { ...trusted.result!, items: [item], totalItems: 1 } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("收件者在本商家黑名單中，此信（含學員登入信）不會寄送。");
    expect(html).not.toContain("寄送未完成，請稍後再查看狀態。");
  });

  it("offers a one-time resend of a verification e-mail the platform's abuse protection held back (A7-02 review M-1 C, m-5)", () => {
    const item = {
      id: "email_held_back_verification",
      recipientMaskedEmail: "v***@example.test",
      status: "suppressed",
      trigger: "form_submission_verification",
      attemptCount: 0,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/12/08 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: null,
      lastManualRetryAtLabel: null,
      lastErrorCode: "recipient_verification_limit",
      canRetry: false,
      canReleaseRecipientLimit: true,
    };
    hookState.actionState = { status: "success", message: "找到 1 筆寄送紀錄。", result: { ...trusted.result!, items: [item], totalItems: 1 } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("平台防濫用保護，這封暫未寄出。");
    // Neutral: nothing about how many e-mails the address got elsewhere.
    expect(html).not.toMatch(/太多|短時間|全平台|其他商家/u);
    expect(html).toContain('value="release:email_held_back_verification"');
    expect(html).toMatch(/補寄一次<\/button>/u);
    expect(html).not.toMatch(/重新排程<\/button>/u);

    hookState.actionState = { status: "success", message: "", result: { ...trusted.result!, items: [{ ...item, manualRetryCount: 1, canReleaseRecipientLimit: false }], totalItems: 1 } };
    expect(renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />)).not.toContain("release:");
  });

  it("counts held-back verification e-mails as needing attention, even with no failed mail (A7-02 recheck R-4)", () => {
    hookState.actionState = { status: "success", message: "", result: { ...trusted.result!, counts: { recipientLimitHeld: 2, activeSuppressions: 0 } } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toMatch(/需要注意<\/p><p class="[^"]*">2<\/p>/u);
    expect(html).toContain("目前有 2 筆需要注意，其中 2 封驗證信因平台防濫用保護暫未寄出，可按「補寄一次」。");

    hookState.actionState = { status: "success", message: "", result: { ...trusted.result!, counts: { failed: 1, exhausted: 1, recipientLimitHeld: 1, activeSuppressions: 0 } } };
    expect(renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />)).toContain("目前有 3 筆需要注意，其中 1 封驗證信");

    // Without held-back e-mails the hint stays as before.
    hookState.actionState = { status: "success", message: "", result: { ...trusted.result!, counts: { failed: 1, activeSuppressions: 0 } } };
    const plain = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(plain).toContain("目前有 1 筆需要注意。可切換");
    expect(plain).not.toContain("平台防濫用保護");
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
      canReleaseRecipientLimit: false,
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
      canReleaseRecipientLimit: false,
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

  it("shows only today's usage while no limit is enforced, without the placeholder number (review m5)", () => {
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("今日寄信用量");
    expect(html).toContain("今日已寄 <strong class=\"text-2xl font-bold text-slate-950\">12</strong> 封");
    expect(html).not.toContain("上限 <strong");
    expect(html).not.toContain("1000");
    expect(html).toContain("目前尚未設定每日上限，只統計用量。");
    // A22-02: not every e-mail goes out, the plan has a monthly limit.
    expect(html).not.toContain("所有信都會照常寄出");
    expect(html).not.toContain("因每日上限延後");
    expect(html).not.toContain("今天的寄信量已達上限");
  });

  it("still shows mail deferred earlier while the limit is off, so the merchant sees it being released", () => {
    hookState.actionState = { status: "success", message: "", result: { ...trusted.result!, dailyUsage: { usedToday: 5, limit: null, enforced: false, deferred: 7, skippedToday: 0 } } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("因每日上限延後 <strong class=\"text-slate-950\">7</strong> 封");
    expect(html).not.toContain("上限 <strong");
  });

  it("explains what the enforced limit does to each kind of mail (review M1)", () => {
    const deferredItem = {
      id: "email_deferred_by_limit",
      recipientMaskedEmail: "d***@example.test",
      status: "failed",
      trigger: "sequence_email",
      attemptCount: 1,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/12/05 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: "2026/12/06 00:00",
      lastManualRetryAtLabel: null,
      lastErrorCode: "daily_limit_deferred:network",
      canRetry: false,
      canReleaseRecipientLimit: false,
    };
    const skippedItem = {
      ...deferredItem,
      id: "email_skipped_by_limit",
      status: "suppressed",
      trigger: "live_reminder",
      attemptCount: 0,
      nextAttemptAtLabel: null,
      lastErrorCode: "daily_limit_skipped",
    };
    hookState.actionState = {
      status: "success",
      message: "找到 2 筆寄送紀錄。",
      result: {
        ...trusted.result!,
        items: [deferredItem, skippedItem],
        totalItems: 2,
        dailyUsage: { usedToday: 300, limit: 300, enforced: true, deferred: 42, skippedToday: 3 },
      },
    };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("今日已寄 <strong class=\"text-2xl font-bold text-slate-950\">300</strong>／上限 <strong class=\"text-slate-950\">300</strong> 封");
    expect(html).toContain("因每日上限延後 <strong class=\"text-slate-950\">42</strong> 封");
    expect(html).toContain("今日因上限未寄出的提醒 <strong class=\"text-slate-950\">3</strong> 封");
    expect(html).toContain("報名成功、付款收據、場次異動、預約確認、登入與 Email 驗證信：一律照常寄出，只計入用量。");
    expect(html).toContain("追銷序列信、自動化延遲信與課後通知：用量達上限的八成時先延後");
    expect(html).toContain("開播提醒：用量達上限時不再寄出");
    expect(html).toContain("今天的寄信量已達上限：開播提醒今天不再寄出，追銷與課後信會在明天自動寄出；交易與驗證類通知照常寄送。");
    // Deferred: blue, with the failure it had before (review m4).
    expect(html).toContain("這封信延後寄送，會在「預計處理」的時間後自動寄出");
    expect(html).toContain("延後前的狀況：寄送服務連線暫時失敗，系統會自動重試。");
    expect(html).toContain('data-reason-tone="info" class="rounded-md px-3 py-2 text-xs font-semibold bg-blue-50 text-blue-900"');
    // Skipped reminder: its own reason, not "replaced".
    expect(html).toContain("因每日上限未寄出");
    expect(html).toContain('data-reason-tone="warning"');
    expect(html).not.toContain("daily_limit");
    expect(html).not.toContain("目前尚未設定每日上限");
  });

  it("says marketing mail is held once usage reaches 80 % of the limit", () => {
    hookState.actionState = { status: "success", message: "", result: { ...trusted.result!, dailyUsage: { usedToday: 85, limit: 100, enforced: true, deferred: 4, skippedToday: 0 } } };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("今天的寄信量已達上限的八成：追銷與課後信改到明天自動寄出");
    expect(html).not.toContain("今天的寄信量已達上限：");
  });

  it("shows normal outcomes in grey, not as red errors (review m3)", () => {
    const base = {
      recipientMaskedEmail: "s***@example.test",
      status: "suppressed",
      trigger: "live_reminder",
      attemptCount: 0,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/12/05 06:00",
      sentAtLabel: null,
      nextAttemptAtLabel: null,
      lastManualRetryAtLabel: null,
      canRetry: false,
      canReleaseRecipientLimit: false,
    };
    hookState.actionState = {
      status: "success",
      message: "",
      result: {
        ...trusted.result!,
        items: [
          { ...base, id: "email_session_cancelled", lastErrorCode: "session_cancelled" },
          { ...base, id: "email_session_changed", lastErrorCode: "session_changed" },
        ],
        totalItems: 2,
      },
    };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).toContain("場次已取消，舊提醒不會寄送。");
    expect(html).toContain("學員已改報其他場次，舊提醒不會寄送。");
    expect(html).not.toContain("請聯絡客服");
    expect(html).not.toContain("bg-red-50");
    expect(html).toContain('data-reason-tone="neutral"');
  });

  it("keeps merchant copy free of banned jargon and light text colours", () => {
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    expect(html).not.toMatch(/\b(CTA|Stream|Webinar|Funnel|Studio|Pixel|onboarding|stepper)\b|Step \d/u);
    expect(html).not.toMatch(/text-slate-(?:[1-5]00)\b/u);
  });

  it("labels provider reports, tells which addresses will not be mailed again and counts them as sent (WO-D4)", () => {
    const base = {
      recipientMaskedEmail: "r***@example.test",
      trigger: "registration_confirmed",
      attemptCount: 1,
      maxAttempts: 5,
      manualRetryCount: 0,
      createdAtLabel: "2026/12/06 08:00",
      sentAtLabel: "2026/12/06 08:01",
      nextAttemptAtLabel: null,
      lastManualRetryAtLabel: null,
      canRetry: false,
      canReleaseRecipientLimit: false,
    };
    const items = [
      { ...base, id: "email_delivered", status: "delivered", lastErrorCode: null },
      { ...base, id: "email_delayed", status: "delivery_delayed", lastErrorCode: "provider_delivery_delayed" },
      { ...base, id: "email_hard", status: "bounced", lastErrorCode: "provider_bounced_permanent" },
      { ...base, id: "email_soft", status: "bounced", lastErrorCode: "provider_bounced_temporary" },
      { ...base, id: "email_complaint", status: "complained", lastErrorCode: "provider_complained" },
    ];
    hookState.actionState = {
      status: "success",
      message: "",
      result: { ...trusted.result!, items, totalItems: items.length, counts: { sent: 2, delivered: 1, delivery_delayed: 1, bounced: 2, complained: 1 } },
    };
    const html = renderToStaticMarkup(<EmailDeliveryOperationsWorkbench initialState={trusted} csrfField={null} />);
    for (const label of ["已送達", "延遲", "已退信", "已投訴"]) {
      expect(html).toContain(`>${label}</span>`);
      expect(html).toContain(`>${label}</option>`);
    }
    expect(html).not.toContain("未知狀態");
    expect(html.match(/之後不會再寄到這個地址/gu)).toHaveLength(2);
    expect(html).toContain("這個地址之後的信仍會照常寄出");
    expect(html).not.toMatch(/重新排程<\/button>/u);
    // 「已寄送」 counts every message the provider accepted.
    expect(html).toMatch(/已寄送<\/p><p[^>]*>7</u);
    // ...while the `sent` filter lists only rows still waiting for a report (review m2).
    expect(html).toContain('<option value="sent">已寄出（尚未回報）</option>');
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

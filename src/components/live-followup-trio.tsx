"use client";

import Link from "next/link";
import { useId, useState, useTransition, type KeyboardEvent } from "react";
import { applyFollowupTrioAction } from "@/app/actions/automation-followup-trio-actions";
import type { FollowupTrioApplyOutcome } from "@/lib/automation-followup-trio";
import {
  FOLLOWUP_TRIO_COPY,
  FOLLOWUP_TRIO_DEFAULT_EMAILS,
  FOLLOWUP_TRIO_EDITABLE_KINDS,
  FOLLOWUP_TRIO_NO_SHOW_DEVICE_NOTE,
  FOLLOWUP_TRIO_PURCHASED_CHOICE_CREATE,
  FOLLOWUP_TRIO_PURCHASED_CHOICE_FIELD,
  followupTrioEmailFieldName,
  followupTrioPaymentRuleNote,
  type FollowupTrioEditableKind,
  type FollowupTrioEmail,
  type FollowupTrioRuleState,
  type FollowupTrioRuleStatus,
} from "@/lib/automation-followup-trio-content";
import { GENERIC_EMAIL_BODY_MAX, GENERIC_EMAIL_SUBJECT_MAX } from "@/lib/automation-generic-email";
import { CSRF_FIELD_NAME } from "@/lib/csrf-constants";

const STATUS_LABELS: Record<FollowupTrioRuleStatus, string> = {
  not_created: "尚未建立",
  inactive: "已建立（停用中）",
  active: "已啟用",
};

const STATUS_CLASSES: Record<FollowupTrioRuleStatus, string> = {
  not_created: "border-slate-300 bg-white text-slate-700",
  inactive: "border-amber-300 bg-amber-50 text-amber-900",
  active: "border-emerald-300 bg-emerald-50 text-emerald-900",
};

const EMAIL_LABELS: Record<FollowupTrioEditableKind, { title: string; variables: string }> = {
  watched_not_bought: { title: "看過沒買的追蹤信", variables: "可用變數：{{name}}（收件人姓名）、{{live_title}}（直播名稱）、{{vendor_name}}（商家名稱）。" },
  purchased: { title: "已購買的感謝與入門信", variables: "可用變數：{{vendor_name}}（商家名稱）。" },
};

const NETWORK_ERROR = "連線中斷，沒有收到結果。每次套用要嘛全部建立、要嘛都不建立；請重新整理頁面確認，再按一次也不會重複建立。";

/** Re-review R-1: a 看過沒買 rule that is switched on never gets its step back from here (it would start sending at once). */
const ACTIVE_STEP_NOT_RESTORED = "「看過沒買」規則啟用中，沒有補回追蹤信步驟：補回後會立刻開始寄信。要補回請先到自動化設定停用這條規則，再按一次「一鍵套用」。";

/** Enter in a one-line field must not submit the studio form around it. */
function keepEnterInside(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === "Enter") event.preventDefault();
}

/** What one press did, from the server's outcome of each rule. */
function applyResultMessage(outcomes: Array<{ kind: FollowupTrioRuleState["kind"]; outcome: FollowupTrioApplyOutcome }>) {
  const count = outcomes.filter(({ outcome }) => outcome === "created").length;
  const parts: string[] = [];
  if (count > 0) parts.push(`已建立 ${count} 條規則，全部是停用狀態，還不會寄出任何信。請到自動化設定確認後逐條啟用。`);
  if (outcomes.some(({ outcome }) => outcome === "step_restored")) parts.push("已補回「看過沒買」1 天後寄出的追蹤信步驟。");
  if (outcomes.some(({ outcome }) => outcome === "step_missing_active")) parts.push(ACTIVE_STEP_NOT_RESTORED);
  if (outcomes.some(({ outcome }) => outcome === "skipped")) parts.push("「已購買」沒有建立：你已經有其他付款完成的規則。");
  return parts.length > 0 ? parts.join("") : "這些規則先前已經建立，沒有重複建立。";
}

/** What a missing grant means for the rule in its current state (matches toggleAutomationRuleAction and the job). */
function unavailableNote(rule: FollowupTrioRuleState) {
  const missing = `需由平台開通：${rule.missingFeatures.join("、")}。`;
  if (rule.status === "not_created") return `${missing}開通前套用不會建立這條規則，開通後再按一次「一鍵套用」即可補上。`;
  if (rule.status === "inactive") return `${missing}開通前這條規則不能啟用。`;
  return `${missing}開通前這條規則不會寄信。`;
}

/** How the merchant gets the deleted step back (re-review R-1: only on a rule that is switched off). */
function stepMissingHint(rule: FollowupTrioRuleState) {
  if (!rule.available) return "";
  if (rule.status === "active") return "規則啟用中，「一鍵套用」不會補回步驟，因為補回後會立刻開始寄信；要補回請先到自動化設定停用這條規則，再按一次「一鍵套用」。";
  return "再按一次「一鍵套用」會補回 1 天後寄出的追蹤信。";
}

function TrioRuleItem({ rule }: { rule: FollowupTrioRuleState }) {
  const copy = FOLLOWUP_TRIO_COPY[rule.kind];
  return (
    <li data-followup-trio-rule={rule.kind} className="grid gap-1.5 rounded-md border border-border bg-white p-3 text-sm text-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-950">{copy.title}</span>
        <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${STATUS_CLASSES[rule.status]}`}>{STATUS_LABELS[rule.status]}</span>
      </div>
      <p><span className="font-medium text-slate-800">何時寄：</span>{copy.when}</p>
      <p><span className="font-medium text-slate-800">何時停：</span>{copy.stop}</p>
      <p><span className="font-medium text-slate-800">信件：</span>{copy.email}</p>
      {rule.kind === "no_show" ? <p className="rounded-md bg-amber-50 px-3 py-2 text-amber-900">{FOLLOWUP_TRIO_NO_SHOW_DEVICE_NOTE}</p> : null}
      {rule.stepMissing ? (
        <p data-followup-trio-step-missing className="rounded-md bg-amber-50 px-3 py-2 text-amber-900">
          這條規則的追蹤信步驟已被刪除，目前只會貼標籤、不會寄信。{stepMissingHint(rule)}
        </p>
      ) : null}
      {rule.available ? null : <p className="rounded-md bg-slate-100 px-3 py-2 text-slate-700">{unavailableNote(rule)}</p>}
    </li>
  );
}

function TrioEmailFields({
  emails,
  invalid,
  onChange,
}: {
  emails: Record<FollowupTrioEditableKind, FollowupTrioEmail>;
  invalid: FollowupTrioEditableKind[];
  onChange: (kind: FollowupTrioEditableKind, patch: Partial<FollowupTrioEmail>) => void;
}) {
  const baseId = useId();
  return (
    <details data-followup-trio-emails className="group rounded-md border border-border bg-slate-50">
      <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-semibold text-slate-800">預覽與修改信件內容</summary>
      <div className="grid gap-4 border-t border-border bg-white p-3">
        <p className="text-sm text-slate-600">套用前可以修改；信件內容不能放連結或網址，寄出時會自動附上退訂連結。套用後要修改，請到自動化設定。</p>
        {FOLLOWUP_TRIO_EDITABLE_KINDS.map((kind) => {
          const errorId = `${baseId}-${kind}-error`;
          const isInvalid = invalid.includes(kind);
          return (
            <fieldset key={kind} className="grid gap-2">
              <legend className="font-semibold text-slate-900">{EMAIL_LABELS[kind].title}</legend>
              <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                主旨
                <input
                  value={emails[kind].subject}
                  maxLength={GENERIC_EMAIL_SUBJECT_MAX}
                  aria-invalid={isInvalid || undefined}
                  aria-describedby={isInvalid ? errorId : undefined}
                  onKeyDown={keepEnterInside}
                  onChange={(event) => onChange(kind, { subject: event.target.value })}
                  className="h-11 rounded-md border border-border px-3"
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                內容
                <textarea
                  value={emails[kind].body}
                  maxLength={GENERIC_EMAIL_BODY_MAX}
                  rows={6}
                  aria-invalid={isInvalid || undefined}
                  aria-describedby={isInvalid ? errorId : undefined}
                  onChange={(event) => onChange(kind, { body: event.target.value })}
                  className="rounded-md border border-border px-3 py-2"
                />
              </label>
              <p className="text-xs text-slate-600">{EMAIL_LABELS[kind].variables}</p>
              {isInvalid ? <p id={errorId} className="text-sm text-red-700">這封信的主旨或內容不符規則，請修改後再套用。</p> : null}
            </fieldset>
          );
        })}
      </div>
    </details>
  );
}

/**
 * WO-B5「追單三件套」in the studio's 通知 step: one click creates the three
 * follow-up rules switched off (src/app/actions/automation-followup-trio-actions.ts);
 * the merchant switches each one on in /settings/automations. Lives inside the
 * studio form, so its fields have no names (never in the draft or the live
 * submit) and their change events stop here (no draft save for them).
 */
export function LiveFollowupTrio({ csrfToken, initialRules }: { csrfToken: string; initialRules: FollowupTrioRuleState[] }) {
  const titleId = useId();
  const [rules, setRules] = useState(initialRules);
  const [emails, setEmails] = useState<Record<FollowupTrioEditableKind, FollowupTrioEmail>>(FOLLOWUP_TRIO_DEFAULT_EMAILS);
  const [invalid, setInvalid] = useState<FollowupTrioEditableKind[]>([]);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const purchasedRule = rules.find((rule) => rule.kind === "purchased");
  const otherPaymentRules = purchasedRule?.otherPaymentRules ?? 0;
  // Review m-4: with other payment_paid rules the 已購買 rule is opt-in (both would thank the buyer).
  const [includePurchased, setIncludePurchased] = useState(false);
  const purchasedAsks = Boolean(purchasedRule && purchasedRule.status === "not_created" && purchasedRule.available && otherPaymentRules > 0);
  // Re-review R-1: a missing step is restored only on a rule that is switched off.
  const actionable = rules.filter((rule) => rule.available && (rule.status === "not_created" || (rule.stepMissing && rule.status === "inactive")));
  const creatable = actionable.filter((rule) => rule.kind !== "purchased" || !purchasedAsks || includePurchased);
  const created = rules.filter((rule) => rule.status !== "not_created");

  function changeEmail(kind: FollowupTrioEditableKind, patch: Partial<FollowupTrioEmail>) {
    setEmails((current) => ({ ...current, [kind]: { ...current[kind], ...patch } }));
  }

  function apply() {
    if (pending || creatable.length === 0) return;
    const data = new FormData();
    data.set(CSRF_FIELD_NAME, csrfToken);
    for (const kind of FOLLOWUP_TRIO_EDITABLE_KINDS) {
      data.set(followupTrioEmailFieldName(kind, "subject"), emails[kind].subject);
      data.set(followupTrioEmailFieldName(kind, "body"), emails[kind].body);
    }
    // Re-review R-2: only the merchant's tick is sent; otherwise the server decides from the vendor's rules at that moment.
    if (purchasedAsks && includePurchased) data.set(FOLLOWUP_TRIO_PURCHASED_CHOICE_FIELD, FOLLOWUP_TRIO_PURCHASED_CHOICE_CREATE);
    setMessage(null);
    startTransition(async () => {
      try {
        const result = await applyFollowupTrioAction(data);
        if (result.status === "error") {
          setInvalid(result.invalid ?? []);
          setMessage({ tone: "error", text: result.message });
          return;
        }
        setInvalid([]);
        setRules(result.rules);
        setMessage({ tone: "success", text: applyResultMessage(result.outcomes) });
      } catch {
        setMessage({ tone: "error", text: NETWORK_ERROR });
      }
    });
  }

  return (
    <section aria-labelledby={titleId} data-followup-trio className="grid gap-3 rounded-lg border border-blue-100 bg-blue-50/40 p-4" onChange={(event) => event.stopPropagation()}>
      <div>
        <h3 id={titleId} className="font-semibold text-slate-950">追單三件套</h3>
        <p className="mt-1 text-sm text-slate-700">
          一次建立三條自動追單規則：未到場、看過沒買、已購買。規則對整個商店生效：「未到場」與「看過沒買」套用到你所有的直播，「已購買」對你商店的所有訂單觸發。建立後全部是「停用」，啟用前不會寄出任何信。
        </p>
      </div>
      <ul className="grid gap-2">
        {rules.map((rule) => <TrioRuleItem key={rule.kind} rule={rule} />)}
      </ul>
      {purchasedAsks ? (
        <div data-followup-trio-purchased-choice className="grid gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p>{followupTrioPaymentRuleNote(otherPaymentRules)}</p>
          <label className="flex min-h-11 items-center gap-2 font-medium text-slate-900">
            <input type="checkbox" checked={includePurchased} onChange={(event) => setIncludePurchased(event.target.checked)} className="h-5 w-5" />
            也建立「已購買」規則
          </label>
        </div>
      ) : null}
      <TrioEmailFields emails={emails} invalid={invalid} onChange={changeEmail} />
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
        {creatable.length === 0 && actionable.length > 0 ? (
          <p className="text-sm text-slate-700">目前沒有要建立的規則；要建立「已購買」請勾選上方選項。</p>
        ) : creatable.length > 0 ? (
          <button type="button" onClick={apply} disabled={pending} aria-busy={pending || undefined} className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60">
            {pending ? "建立中…" : "一鍵套用（建立為停用）"}
          </button>
        ) : (
          <p className="text-sm text-slate-700">
            {created.length > 0 ? "可以建立的規則都已建立。" : "目前沒有可以建立的規則。"}
          </p>
        )}
        {created.length > 0 ? (
          <Link href="/settings/automations" className="inline-flex min-h-11 items-center text-sm font-semibold text-primary underline underline-offset-2">
            到自動化設定確認並啟用
          </Link>
        ) : null}
      </div>
      <p role="status" aria-live="polite" className={message ? (message.tone === "error" ? "rounded-md bg-red-50 px-3 py-2 text-sm text-red-800" : "rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-900") : "sr-only"}>
        {message?.text ?? ""}
      </p>
    </section>
  );
}

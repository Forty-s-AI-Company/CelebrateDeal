// Pure constants only: the live studio (a client component) imports this file
// for its screen text, so it must never import a server module. The rules
// themselves are written by src/lib/automation-followup-trio.ts.

/**
 * WO-B5「追單三件套」: three automation rules a merchant applies in one click
 * from the live studio's 通知 step, created switched off (the merchant turns
 * each one on in /settings/automations). The default e-mail texts are program
 * constants (no platform template table, no migration); the merchant may edit
 * them before applying. docs/domain-workflows.md「追單三件套」.
 */
export const FOLLOWUP_TRIO_KINDS = ["no_show", "watched_not_bought", "purchased"] as const;
export type FollowupTrioKind = typeof FOLLOWUP_TRIO_KINDS[number];

/** The two rules whose e-mail is the merchant's own text (`generic_message`); the no-show rule uses the platform's replay e-mail. */
export const FOLLOWUP_TRIO_EDITABLE_KINDS = ["watched_not_bought", "purchased"] as const;
export type FollowupTrioEditableKind = typeof FOLLOWUP_TRIO_EDITABLE_KINDS[number];

/** 「看過」: the server-counted watch progress (viewer_watch_progress) reached this whole percent. */
export const FOLLOWUP_TRIO_WATCH_PERCENT = 50;
/** The 「看過沒買」 e-mail is a delayed step this long after the threshold was reached (1 day). */
export const FOLLOWUP_TRIO_WATCHED_DELAY_MINUTES = 1_440;
/** The immediate action of the 「看過沒買」 rule (a rule needs one): a customer tag, never a message. */
export const FOLLOWUP_TRIO_WATCHED_TAG = "看過直播";
/** payment_paid needs an amount threshold; every paid order is at least NT$1. */
export const FOLLOWUP_TRIO_PURCHASED_MIN_AMOUNT_CENTS = 100;

export type FollowupTrioEmail = { subject: string; body: string };

/**
 * Default texts. Link-free and only with the variables each trigger supplies
 * (`generic_message`, src/lib/automation-generic-email.ts): a registration has
 * {{name}}, {{live_title}} and {{vendor_name}}; an order only {{vendor_name}}.
 */
export const FOLLOWUP_TRIO_DEFAULT_EMAILS: Record<FollowupTrioEditableKind, FollowupTrioEmail> = {
  watched_not_bought: {
    subject: "{{name}}，關於「{{live_title}}」還有問題嗎？",
    body: [
      "嗨 {{name}}，",
      "",
      "謝謝你撥空觀看「{{live_title}}」。",
      "",
      "如果你還在考慮，或對內容有任何疑問，歡迎和我們聯絡，我們很樂意協助你。",
      "",
      "{{vendor_name}}",
    ].join("\n"),
  },
  purchased: {
    subject: "謝謝你的購買！",
    body: [
      "謝謝你在{{vendor_name}}購買，你的訂單已經付款完成。",
      "",
      "購買的內容與使用方式，請查看付款完成頁面與學員專區。",
      "",
      "如果有任何問題，歡迎和我們聯絡。祝你使用愉快！",
    ].join("\n"),
  },
};

/** Rule names and descriptions as stored (shown in /settings/automations). */
export const FOLLOWUP_TRIO_RULE_TEXT: Record<FollowupTrioKind, { name: string; description: string }> = {
  no_show: {
    name: "追單三件套：報名後未出席",
    description: "報名後沒來看直播的人，在場次結束約 30 分鐘後寄送直播回放連結（直播沒開回放時不寄）。",
  },
  watched_not_bought: {
    name: "追單三件套：看過沒買",
    description: `觀看進度達 ${FOLLOWUP_TRIO_WATCH_PERCENT}% 且報名這場直播後尚未在你的商店購買的人，貼上「${FOLLOWUP_TRIO_WATCHED_TAG}」標籤，1 天後寄追蹤信。報名這場直播後在你的商店買過任何商品的人不會收到（同一場直播從第一次報名算起，以報名與結帳的同一個 Email 判斷），退款也不會恢復；報名這場直播之前的購買不算。`,
  },
  purchased: {
    name: "追單三件套：已購買",
    description: "你的商店任何一筆訂單（不只直播的商品）付款完成後，寄送感謝與入門信給買家。",
  },
};

/** Screen text of each rule in the studio: when it sends, what stops it, which e-mail. */
export const FOLLOWUP_TRIO_COPY: Record<FollowupTrioKind, { title: string; when: string; stop: string; email: string }> = {
  no_show: {
    title: "未到場",
    when: "場次結束約 30 分鐘後寄出，每位報名者每個場次一次。",
    stop: "已出席的人不寄；直播沒開回放時不寄。",
    email: "使用平台內建的回放信「錯過直播了嗎？回放在這裡」，附直播回放連結，內容不能修改。",
  },
  watched_not_bought: {
    title: "看過沒買",
    when: `觀看進度達 ${FOLLOWUP_TRIO_WATCH_PERCENT}% 時先貼上「${FOLLOWUP_TRIO_WATCHED_TAG}」標籤，1 天後寄出追蹤信。真人直播在結束後才判斷進度。`,
    stop: "報名這場直播後在你的商店買過任何商品的人不會收到，之後的信也停止；退款不會恢復。同一場直播用不同表單報名時從第一次報名算起，以報名與結帳的同一個 Email 判斷。",
    email: "下方的追蹤信內容可以修改。報名這場直播之前就買過的老客戶，這次看過但沒有再買，仍會收到這封信。",
  },
  purchased: {
    title: "已購買",
    when: "你的商店所有訂單付款完成後立即寄出：不只直播的商品，全商店每一筆訂單都會觸發。",
    stop: "規則停用期間付款的訂單不會補寄。",
    email: "下方的感謝與入門信內容可以修改。",
  },
};

/** Labels of the closed-beta grants a rule needs, for 「需由平台開通」. */
export const FOLLOWUP_TRIO_FEATURE_LABELS: Record<string, string> = {
  automation_form_no_show: "未出席追蹤",
  automation_watch_progress: "觀看進度追蹤",
  automation_delayed_steps: "延遲寄送",
};

/** Shown with the no-show rule (report D3): attendance is only known for the registration's device. */
export const FOLLOWUP_TRIO_NO_SHOW_DEVICE_NOTE = "未到場以報名時完成驗證的裝置判定：在其他裝置或瀏覽器觀看的人，可能被誤算為未到場而收到回放信（信末會提醒「如果你已經看過這場直播，請忽略這封信」）。";

export type FollowupTrioRuleStatus = "not_created" | "inactive" | "active";

/** One rule's state as the studio shows it (serialized from the server). */
export type FollowupTrioRuleState = {
  kind: FollowupTrioKind;
  status: FollowupTrioRuleStatus;
  /** The vendor holds every grant the rule needs. */
  available: boolean;
  /** Labels of the grants still missing (FOLLOWUP_TRIO_FEATURE_LABELS). */
  missingFeatures: string[];
  /** 看過沒買 only: the rule exists but its e-mail step was deleted; applying again restores it (review m-2). */
  stepMissing?: boolean;
  /** 已購買 only: the vendor's other payment_paid rules, which may also thank the buyer (review m-4). */
  otherPaymentRules?: number;
};

/** The apply request's choice for the 已購買 rule (review m-4): its field, and the value that creates it. */
export const FOLLOWUP_TRIO_PURCHASED_CHOICE_FIELD = "purchased_choice";
export const FOLLOWUP_TRIO_PURCHASED_CHOICE_CREATE = "create";
export const FOLLOWUP_TRIO_PURCHASED_CHOICE_SKIP = "skip";

/** Shown with the 已購買 rule when the vendor already has payment_paid rules (review m-4). */
export function followupTrioPaymentRuleNote(count: number) {
  return `你已經有 ${count} 條「付款完成」的自動化規則。兩條都啟用時，買家可能收到兩封感謝信，所以預設不建立這一條；需要時請勾選下方選項。`;
}

/** Field names of the edited texts in the apply request. */
export function followupTrioEmailFieldName(kind: FollowupTrioEditableKind, part: keyof FollowupTrioEmail) {
  return `${kind}_${part}`;
}

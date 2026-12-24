import { z } from "zod";
import { TURNSTILE_RESPONSE_FIELD } from "@/lib/turnstile-constants";

export const REGISTRATION_FORM_FIELD_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/**
 * A7-02 (SEC-09): a text field people never see (RegistrationHoneypotField).
 * Scripts that fill every input fill it; a submission carrying a value is
 * answered as a success but nothing is stored or sent. The leading `__`
 * cannot collide with a form field key (those start with a letter), and the
 * name avoids words browser autofill or password managers recognise.
 */
export const REGISTRATION_HONEYPOT_FIELD = "__registration_note";
/**
 * Which entry posted the registration. The hosted `/form/[slug]` page marks
 * itself so it always asks for a live; the mark can only make the server
 * stricter, and a post without it behaves as before.
 */
export const REGISTRATION_ENTRY_FIELD = "__registrationEntry";
export const HOSTED_FORM_ENTRY = "hosted_form";
export const REGISTRATION_FORM_RESERVED_FIELDS = new Set([REGISTRATION_ENTRY_FIELD, "formId", TURNSTILE_RESPONSE_FIELD, "landingPageId", "funnelStepId", "liveId", "liveSessionId", "referralCode", "shareCode", "redirectTo", "__registrationReturnPath", "__utm_source", "__utm_medium", "__utm_campaign", "__utm_term", "__utm_content", REGISTRATION_HONEYPOT_FIELD]);

/** The honeypot for a JSON submission; empty (no key) when the field was left alone. */
export function registrationHoneypotPayload(formData: FormData): Record<string, string> {
  const value = formData.get(REGISTRATION_HONEYPOT_FIELD);
  return typeof value === "string" && value ? { [REGISTRATION_HONEYPOT_FIELD]: value.slice(0, 2_000) } : {};
}

const RegistrationFormField = z.object({
  key: z.string().regex(REGISTRATION_FORM_FIELD_KEY),
  label: z.string().trim().min(1).max(160),
  type: z.enum(["text", "email", "tel", "number", "url"]).default("text"),
  required: z.boolean().default(false),
}).strict();

export const RegistrationFormFields = z.array(RegistrationFormField)
  .min(2)
  .max(32)
  .superRefine((fields, context) => {
    const keys = fields.map((field) => field.key);
    if (new Set(keys).size !== keys.length) {
      context.addIssue({ code: "custom", message: "欄位 key 不可重複。" });
    }
    if (keys.some((key) => REGISTRATION_FORM_RESERVED_FIELDS.has(key))) {
      context.addIssue({ code: "custom", message: "欄位 key 使用了系統保留名稱。" });
    }
    const name = fields.find((field) => field.key === "name");
    const email = fields.find((field) => field.key === "email");
    if (!name?.required || name.type !== "text") {
      context.addIssue({ code: "custom", message: "必須包含 required text name 欄位。" });
    }
    if (!email?.required || email.type !== "email") {
      context.addIssue({ code: "custom", message: "必須包含 required email 欄位。" });
    }
  });

export type RegistrationFormFieldSpec = z.infer<typeof RegistrationFormField>;

export function parseRegistrationFormFields(value: unknown) {
  return RegistrationFormFields.safeParse(value);
}

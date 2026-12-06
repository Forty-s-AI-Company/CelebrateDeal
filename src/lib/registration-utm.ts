/**
 * 報名時的 UTM 連結參數。這是訪客端自行回報的行銷標記（`evidence: "client_reported"`），
 * 只能用來看來源成效，不得授權權限、佣金或自動化對象。
 * 儲存格式：`FormSubmission.attribution.utm = { source, medium?, campaign?, term?, content? }`。
 */
export const REGISTRATION_UTM_KEYS = ["source", "medium", "campaign", "term", "content"] as const;
export type RegistrationUtmKey = (typeof REGISTRATION_UTM_KEYS)[number];
export type RegistrationUtm = Partial<Record<RegistrationUtmKey, string>>;

export const REGISTRATION_UTM_MAX_LENGTH = 100;
/** 原生表單 POST 使用的隱藏欄位；以雙底線開頭，不可能與表單欄位 key（需英文字母開頭）相撞。 */
export const REGISTRATION_UTM_NATIVE_FIELDS = REGISTRATION_UTM_KEYS.map((key) => [key, `__utm_${key}`] as const);

// 控制字元、Unicode 格式字元（含雙向控制與零寬字元）、孤立 surrogate（PostgreSQL jsonb 會拒收）、私用區、行／段分隔符。
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu;
/** 先截短再清理，避免處理超長字串；留有餘裕給會被移除的字元。 */
const PRE_CLEAN_LIMIT = 1_000;

export function sanitizeUtmValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.slice(0, PRE_CLEAN_LIMIT).replace(UNSAFE_CHARACTERS, "").trim();
  const truncated = Array.from(cleaned).slice(0, REGISTRATION_UTM_MAX_LENGTH).join("").trim();
  return truncated || undefined;
}

/** 只留下白名單的五個鍵，值必須是字串；沒有任何有效值時回傳 undefined。 */
export function normalizeRegistrationUtm(input: unknown): RegistrationUtm | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const source = input as Record<string, unknown>;
  const result: RegistrationUtm = {};
  for (const key of REGISTRATION_UTM_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const value = sanitizeUtmValue(source[key]);
    if (value) result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

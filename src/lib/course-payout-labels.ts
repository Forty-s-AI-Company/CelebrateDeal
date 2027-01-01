/** A22-06: how the finance pages name a CoursePayout row. Rows from before A22-06 have neither value. */
export function coursePayoutRoleLabel(recipientRole: string | null) {
  if (recipientRole === "content_owner") return "講師";
  return recipientRole === "promoter" ? "學生" : "—";
}

export function coursePayoutPayerLabel(payer: string | null) {
  if (payer === "settlement") return "隨商家月結撥款";
  if (payer === "platform") return "由平台付款";
  return payer === "merchant" ? "由商家付款" : "—";
}

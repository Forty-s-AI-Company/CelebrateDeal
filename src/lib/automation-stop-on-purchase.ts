/**
 * WO-B5「看過沒買」: whether an automation rule's stored condition stops on a
 * purchase. Only the two watch conditions carry the flag
 * (`{ type: "watch_percent_gte" | "watch_minutes_gte", stopOnPurchase: true }`,
 * AutomationConditionSchema in automation-workflow.ts). Dependency-free so the
 * delayed-step worker and the e-mail send-time checks (delayed-step-runs.ts,
 * imported by the e-mail pipeline) can ask it without importing the
 * automation engine.
 *
 * Judged on the stored shape only, so a stored condition that no longer parses
 * but still carries the flag counts as stopping: the safe side is sending less.
 */
export function automationConditionStopsOnPurchase(condition: unknown): boolean {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) return false;
  const { type, stopOnPurchase } = condition as Record<string, unknown>;
  return (type === "watch_percent_gte" || type === "watch_minutes_gte") && stopOnPurchase === true;
}

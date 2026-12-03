export const interactionRoleDefaultLabels = {
  official: "官方角色",
  ai_host: "自動主持（預寫腳本）",
  system_assistant: "系統助手",
  support: "客服助手",
} as const;

export type InteractionRoleType = keyof typeof interactionRoleDefaultLabels;

/** 改名前系統自動填入的舊預設標籤，切換類型時仍要視為「預設值」。 */
const legacyDefaultLabels: Record<string, readonly string[]> = {
  ai_host: ["AI 主持人"],
};

const fallbackRoleType: InteractionRoleType = "official";

export function getInteractionRoleDefaultLabel(roleType: string) {
  return interactionRoleDefaultLabels[roleType as InteractionRoleType] ?? interactionRoleDefaultLabels[fallbackRoleType];
}

export function getInteractionRoleLabelOnTypeChange(
  currentLabel: string,
  previousRoleType: string,
  nextRoleType: string,
) {
  const previousDefaultLabel = getInteractionRoleDefaultLabel(previousRoleType);

  if (currentLabel.trim() === "" || currentLabel === previousDefaultLabel ||
    (legacyDefaultLabels[previousRoleType] ?? []).includes(currentLabel)) {
    return getInteractionRoleDefaultLabel(nextRoleType);
  }

  return currentLabel;
}

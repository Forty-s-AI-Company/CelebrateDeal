"use client";

import { useState } from "react";
import { Field } from "@/components/ui";
import { useSlugAutoFill } from "@/components/use-slug-autofill";
import { SLUG_AUTO_NOTICE, SLUG_RULE_HELP } from "@/lib/live-slug";

/**
 * 建立銷售專案表單的名稱與網址代稱欄位：網址代稱在使用者自己改過之前跟著專案名稱自動帶入。
 * 格式與是否重複仍由伺服器檢查，這裡只負責輸入輔助。
 */
export function ProjectCreateFields() {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const { markTouched, usedFallback } = useSlugAutoFill({
    source: name,
    value: slug,
    initialTouched: false,
    fallbackBase: "project",
    onAutoValue: setSlug,
  });
  return (
    <>
      <Field label="專案名稱" name="name" required maxLength={120} placeholder="例如：AI 變現直播" value={name} onChange={(event) => setName(event.target.value)} />
      <Field
        label="網址代稱"
        name="slug"
        required
        maxLength={160}
        placeholder="ai-live-launch"
        value={slug}
        hint={usedFallback ? `${SLUG_RULE_HELP} ${SLUG_AUTO_NOTICE}。` : SLUG_RULE_HELP}
        onChange={(event) => {
          markTouched();
          setSlug(event.target.value);
        }}
      />
    </>
  );
}

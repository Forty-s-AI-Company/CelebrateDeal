"use client";

import { useState } from "react";
import { Field } from "@/components/ui";
import { useSlugAutoFill } from "@/components/use-slug-autofill";
import { SLUG_AUTO_NOTICE, SLUG_RULE_HELP } from "@/lib/live-slug";

/**
 * 建立團隊表單的名稱與網址欄位：網址在使用者自己改過之前跟著團隊名稱自動帶入。
 * 網址仍可留白（伺服器會自動產生）；唯一性與格式由伺服器檢查。
 */
export function TeamCreateFields() {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const { markTouched, usedFallback } = useSlugAutoFill({
    source: name,
    value: slug,
    initialTouched: false,
    fallbackBase: "team",
    onAutoValue: setSlug,
  });
  return (
    <>
      <Field label="團隊名稱" name="name" placeholder="例如：北區夥伴團隊" required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
      <Field
        label="網址（可留白自動產生）"
        name="slug"
        placeholder="north-partners"
        maxLength={80}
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

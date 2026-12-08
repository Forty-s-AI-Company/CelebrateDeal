"use client";

import type { ReactNode } from "react";
import { Trash2 } from "lucide-react";
import { FormSubmitButton } from "@/components/form-submit-button";

type VideoPermanentDeleteProps = {
  deleteAction: (formData: FormData) => void | Promise<void>;
  csrfField: ReactNode;
  id: string;
  title: string;
  /** 目前仍引用此影片的直播、等待室與報名頁名稱；有任何一項就不能刪除。 */
  references: readonly string[];
  /** 已按過刪除但 Cloudflare 沒成功：同一支影片可再試一次。 */
  retrying: boolean;
};

/** 只在「已封存」的影片上顯示：輸入影片名稱確認後，永久刪除影片與影片服務上的檔案。 */
export function VideoPermanentDelete({ deleteAction, csrfField, id, title, references, retrying }: VideoPermanentDeleteProps) {
  const blocked = references.length > 0;
  return (
    <details className="w-full rounded-md border border-red-200 bg-red-50/50 px-3 py-2 text-sm">
      <summary className="cursor-pointer font-semibold text-red-800">{retrying ? "重試永久刪除" : "永久刪除"}</summary>
      {blocked ? (
        <div role="status" className="mt-2 grid gap-1 text-slate-700">
          <p>這支影片仍被以下項目使用，請先到該處改用其他影片或解除綁定，才能永久刪除：</p>
          <ul className="list-disc pl-5">
            {references.map((name) => <li key={name} className="[overflow-wrap:anywhere]">{name}</li>)}
          </ul>
        </div>
      ) : (
        <form action={deleteAction} className="mt-2 grid gap-2" aria-label={`永久刪除${title}`}>
          {csrfField}
          <input type="hidden" name="id" value={id} />
          <p className="text-slate-700">
            {retrying
              ? "上次刪除影片服務上的檔案時沒有成功，影片已停止使用。請再試一次。"
              : "會連同影片服務（Cloudflare Stream）上的檔案一起刪除，無法復原。刪除後仍會保留一筆已刪除的紀錄供稽核。"}
          </p>
          <label className="grid gap-1 font-medium text-slate-700">
            請輸入影片名稱「{title}」以確認
            <input
              name="confirmTitle"
              required
              autoComplete="off"
              maxLength={256}
              className="h-10 rounded-md border border-border bg-white px-3 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-blue-100"
            />
          </label>
          <div>
            <FormSubmitButton
              pendingChildren="刪除中…"
              pendingMessage="正在永久刪除影片，請勿重複送出。"
              confirmMessage={`確定要永久刪除「${title}」嗎？\n\n影片服務上的檔案會一併刪除，無法復原。`}
              confirmDestructive
              className="inline-flex min-h-10 items-center gap-1.5 rounded-md border border-red-300 bg-white px-3 text-sm font-semibold text-red-700 transition-colors hover:bg-red-50"
            >
              <Trash2 size={15} aria-hidden="true" />
              永久刪除
            </FormSubmitButton>
          </div>
        </form>
      )}
    </details>
  );
}

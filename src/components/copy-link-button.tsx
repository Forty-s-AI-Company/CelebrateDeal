"use client";

import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";

type CopyStatus = "idle" | "success" | "error";

/** 「已複製」顯示多久後恢復成「複製連結」。 */
export const COPY_LINK_RESET_MS = 2000;

function copyButtonLabel(status: CopyStatus) {
  if (status === "success") return "已複製";
  if (status === "error") return "複製失敗，重試";
  return "複製連結";
}

/**
 * 複製一段文字（完整網址）到剪貼簿，並用 aria-live 回報結果。
 * 成功後 2 秒恢復原狀；剪貼簿不可用或被拒絕時，改為顯示並選取網址，請使用者自己按 Ctrl+C。
 */
export function CopyLinkButton({ value, successMessage = "已複製連結到剪貼簿。" }: { value: string; successMessage?: string }) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const fallbackRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (status !== "success") return;
    const timeout = window.setTimeout(() => setStatus("idle"), COPY_LINK_RESET_MS);
    return () => window.clearTimeout(timeout);
  }, [status]);

  useEffect(() => {
    if (status !== "error") return;
    fallbackRef.current?.focus();
    fallbackRef.current?.select();
  }, [status]);

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(value);
      setStatus("success");
    } catch {
      setStatus("error");
    }
  }

  return (
    <>
      <button type="button" onClick={copy} className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-white px-3 text-sm font-semibold text-slate-700">
        <Copy size={16} aria-hidden="true" />{copyButtonLabel(status)}
      </button>
      <span role="status" aria-live="polite" className="sr-only">{status === "success" ? successMessage : ""}</span>
      {status === "error" ? (
        <div role="alert" aria-live="assertive" className="mt-2 grid gap-2">
          <p className="text-sm font-medium text-red-700">瀏覽器無法自動複製，已幫你選取下方連結，請按 Ctrl+C（Mac 按 Command+C）複製。</p>
          <input
            ref={fallbackRef}
            readOnly
            value={value}
            aria-label="完整連結"
            onFocus={(event) => event.currentTarget.select()}
            className="h-10 w-full min-w-0 rounded-md border border-border bg-white px-3 text-sm text-slate-700"
          />
        </div>
      ) : null}
    </>
  );
}

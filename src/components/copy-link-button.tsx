"use client";

import { useEffect, useState } from "react";
import { Copy } from "lucide-react";

type CopyStatus = "idle" | "success" | "error";

function copyButtonLabel(status: CopyStatus) {
  if (status === "success") return "已複製";
  if (status === "error") return "複製失敗，重試";
  return "複製連結";
}

/** 複製一段文字（完整網址）到剪貼簿，並用 aria-live 回報結果。 */
export function CopyLinkButton({ value, successMessage = "已複製連結到剪貼簿。" }: { value: string; successMessage?: string }) {
  const [status, setStatus] = useState<CopyStatus>("idle");

  useEffect(() => {
    if (status !== "success") return;
    const timeout = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timeout);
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
      {status === "error" ? <p role="alert" aria-live="assertive" className="mt-2 text-sm font-medium text-red-700">瀏覽器無法複製連結，請允許剪貼簿權限後重試。</p> : null}
    </>
  );
}

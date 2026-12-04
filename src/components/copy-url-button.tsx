"use client";

import { Copy } from "lucide-react";
import { useEffect, useState } from "react";

/** Copies an absolute URL; the status text is announced to screen readers. */
export function CopyUrlButton({ url, label = "複製網址" }: { url: string; label?: string }) {
  const [status, setStatus] = useState<"idle" | "success" | "error">("idle");
  useEffect(() => {
    if (status !== "success") return;
    const timeout = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timeout);
  }, [status]);
  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(url);
      setStatus("success");
    } catch {
      setStatus("error");
    }
  }
  return (
    <>
      <button type="button" onClick={copy} className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-white px-3 text-sm font-semibold text-slate-700">
        <Copy size={16} aria-hidden="true" />{status === "success" ? "已複製" : label}
      </button>
      <span role="status" aria-live="polite" className="sr-only">{status === "success" ? "已複製網址" : ""}</span>
      {status === "error" ? <span role="alert" className="text-sm font-medium text-red-700">瀏覽器無法複製網址，請允許剪貼簿權限後重試。</span> : null}
    </>
  );
}

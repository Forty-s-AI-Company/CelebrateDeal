"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { clsx } from "clsx";
import { isNavPathActive } from "@/lib/nav-active";

export function AppShellNavLink({
  href,
  children,
  mobile = false,
  activePrefixes,
}: {
  href: string;
  children: React.ReactNode;
  mobile?: boolean;
  activePrefixes?: readonly string[];
}) {
  const pathname = usePathname();
  const isActive = isNavPathActive(pathname, href, activePrefixes);

  return (
    <Link
      href={href}
      aria-current={isActive ? "page" : undefined}
      className={clsx(
        "group relative flex min-h-11 items-center gap-3 text-sm font-medium transition-colors duration-150",
        mobile
          ? "shrink-0 rounded-full border px-4 py-2"
          : "rounded-lg px-3 py-2",
        mobile && isActive && "border-blue-300 bg-blue-100 font-semibold text-blue-800",
        mobile && !isActive && "border-slate-200 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-950",
        // 選中：比群組標題與一般淺藍區塊更深的底色＋粗體，左側再加一條主色細線。
        !mobile && isActive && "bg-blue-100 font-semibold text-blue-800",
        !mobile && !isActive && "text-slate-600 hover:bg-slate-100 hover:text-slate-950",
      )}
    >
      {!mobile && isActive ? <span className="absolute inset-y-2 left-0 w-1 rounded-r-full bg-blue-600" aria-hidden="true" /> : null}
      {children}
    </Link>
  );
}

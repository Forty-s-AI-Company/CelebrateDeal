import { notFound } from "next/navigation";
import { DesignSystemShowcase } from "./showcase";

export const metadata = { title: "設計系統展示（開發用）" };

/** 開發專用：列出 src/components/ds 的零件與各狀態，給截圖與瀏覽器 QA 使用。正式環境回 404。 */
export default function DesignSystemBrowserQaPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <DesignSystemShowcase />;
}

---
name: celebratedeal-design-system
description: CelebrateDeal 共用 UI／token、互動狀態、繁中與 responsive／a11y 設計驗證。
---

讀取 [設計與互動](../../../docs/domain-workflows.md#設計與互動)，重用目前 `src/components/ui.tsx`、`src/components/ds/` 與 `src/app/globals.css`，以頁面主要工作決定密度與 mobile 流程，實際驗證 keyboard、contrast、reduced motion 與版面。零件 API 與範例見 [design-system.md](../../../docs/design-2026-12/design-system.md)；展示頁 `/browser-qa/design-system`（只在 dev 開啟）。

## 該用哪個零件

| 需求 | 用 | 檔案 |
|---|---|---|
| 一塊有標題的白卡（右上可放動作） | `SectionCard` | `ds/section-card.tsx` |
| 重點數字（報名、觀看、下單、營收、佣金） | `StatTile` 放進 `StatTileGrid` | `ds/stat-tile.tsx` |
| 長條圖／甜甜圈圖 | `BarChartCard`／`DonutChartCard` | `ds/chart-cards.tsx` |
| 圖表或排行的指標切換 | `PillToggle` | `ds/pill-toggle.tsx` |
| 分頁（聊天／商品） | `Tabs` | `ds/tabs.tsx` |
| 沒有資料 | `EmptyState`（整頁用 card，卡片內用 plain） | `ds/empty-state.tsx`、`ui.tsx` |
| 直播中 | `LiveBadge` | `ds/live-badge.tsx` |
| 狀態標籤 | `Badge`（ui 或 ds） | `ds/badge.tsx` |
| 儲存成功等短提示 | `useToast` + `Toast` | `components/toast.tsx` |
| 表單、按鈕、PageHeader | 照舊用 `ui.tsx` | `ui.tsx` |

新元件從 shadcn/ui 複製時放 `src/components/ds/`（`components.json` 已設定），並把 class 改成下表 token。

## Token

| Token | 用途 |
|---|---|
| `--background` #f5f7fb | 頁面底色 |
| `--card` 白、`--border` | 卡片底與 1px 邊框 |
| `--muted` #64748b | **白底上的次要文字色**（不是背景） |
| `--surface-muted` #f1f5f9 | 淺灰底（分頁軌道、骨架、hover）；上面的次要文字用 `text-slate-600` |
| `--primary` / `--primary-soft` | 主色與主色淺底 |
| `--cta` / `--cta-soft` | 轉換、特價（橘紅），不是純紅 |
| `--live` #dc2626 | LIVE 標籤（白字） |
| `--stage` #111827 | 直播間頂列的深色中性底 |
| `--chart-1`～`--chart-5` | 圖表依序用色；每色對白底 ≥ 3:1（`globals-contrast.test.ts`） |

shadcn 的 `bg-muted` 要改 `bg-surface-muted`，`text-muted-foreground` 要改 `text-muted`。卡片：`rounded-2xl`、1px `border-border`、`shadow-xs` 或無陰影。數字一律 `tabular-nums`。

## 禁止

- 不得照抄競品（含幫賣 BombMy）的配色組合、商標、圖示、插圖、文案與頁面編排；版面模式可以學，視覺和文字自己做。我們的識別：白底數字磚＋左上色塊圖示、自有五色圖表序列、`--cta` 橘紅特價、深色中性直播頂列。
- 「某某下單」通知只能用真實訂單，姓名一定要遮蔽（例如「王○明」），不可捏造或灌水。
- 不用 0 冒充沒有資料（StatTile 傳 `null`）；圖表全為 0 時顯示空狀態。
- 不做巢狀卡片、玻璃效果、發光、紫藍漸層、emoji 圖示；重要資訊不能只放在 tooltip。
- 不注入 `<style>` 元素（app 頁 CSP 預覽政策要求 nonce）；動態顏色用 `style` 屬性設 CSS 變數。

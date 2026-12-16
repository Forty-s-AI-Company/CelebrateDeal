# 設計系統（2026-12 第一批）

這份文件說明後台與直播間改版共用的零件：有哪些顏色、每個零件怎麼用。零件都在 `src/components/ds/`，展示頁在開發環境的 `/browser-qa/design-system`（正式環境不開放）。截圖：`screenshots/design-system-1440.png`、`screenshots/design-system-390.png`。

背景與競品研究見同資料夾的 `redesign-research.md`（主對話整理的研究文件）。

## 一、整體風格

- 頁面是淺灰底（`#f5f7fb`），內容放在**白色、16px 圓角、1px 淺邊框、幾乎沒有陰影**的卡片上。
- 主色藍 `#2563eb` 不變；轉換與特價用 `--cta` 橘紅 `#c2410c`，不用純紅。
- 跟競品不同的地方（我們自己的識別）：
  - 數字磚是**白卡**，左上角一個小色塊圖示，不是整塊淺藍底。
  - 圖表用我們自己的五色序列（藍、青綠、琥珀、玫瑰紅、石板灰）。
  - 直播間頂列用深色中性色（`--stage`），不是藍條。
- 數字一律用等寬數字（`tabular-nums`），上下對齊比較好讀。

## 二、顏色 token

定義在 `src/app/globals.css`，Tailwind 用法是 `bg-<名稱>`、`text-<名稱>`。

| Token | 色碼 | 用途 |
|---|---|---|
| `--background` | #f5f7fb | 頁面底色 |
| `--card` | #ffffff | 卡片 |
| `--border` | #dbe3ef | 卡片邊框、分隔線（裝飾用） |
| `--border-control` | #64748b | 輸入框邊框（對白底 ≥ 3:1） |
| `--muted` | #64748b | 白底上的次要文字。**不是背景色** |
| `--surface-muted` | #f1f5f9 | 淺灰底：分頁軌道、骨架、hover。上面的次要文字用 `text-slate-600` |
| `--primary` / `--primary-dark` | #2563eb / #1d4ed8 | 主要動作 |
| `--primary-soft` | #eff6ff | 主色淺底（選中、標籤） |
| `--cta` / `--cta-dark` | #c2410c / #9a3412 | 轉換、特價 |
| `--cta-soft` | #fff7ed | 轉換淺底 |
| `--live` | #dc2626 | LIVE 標籤（白字 4.8:1） |
| `--stage` | #111827 | 直播間頂列 |
| `--chart-1`～`--chart-5` | #2563eb、#0d9488、#d97706、#e11d48、#64748b | 圖表依序用色，每色對白底 ≥ 3:1 |

**注意：** shadcn/ui 原本的 `--muted` 是背景色，我們的 `--muted` 是文字色，意思不同。從 shadcn 複製元件時，`bg-muted` 改成 `bg-surface-muted`，`text-muted-foreground` 改成 `text-muted`。`globals-contrast.test.ts` 會檢查 ds 元件沒有用錯。

## 三、零件

### StatTile／StatTileGrid（數字磚）

```tsx
import { Users } from "lucide-react";
import { StatTile, StatTileGrid } from "@/components/ds/stat-tile";

<StatTileGrid label="近 7 天重點數字">
  <StatTile label="報名" value="854" icon={Users} tone="blue"
    change={{ value: "+12%", direction: "up", label: "較前 7 天" }} href="/lives" />
  <StatTile label="佣金" value={null} emptyDescription="還沒有推廣成交" />
  <StatTile label="觀看" value="" loading />
</StatTileGrid>
```

| 參數 | 說明 |
|---|---|
| `label` | 標題 |
| `value` | **已經格式化好的字串**（例如 `"NT$128,400"`）。沒有資料傳 `null`：顯示「—」和 `emptyDescription`，不會顯示 0 |
| `icon`、`tone` | lucide 圖示與色塊顏色：`blue`、`teal`、`amber`、`rose`、`slate` |
| `hint` | 次要說明，例如「近 7 天」 |
| `change` | 變化量：`{ value, direction: "up" \| "down" \| "flat", sentiment?, label? }`。預設上升是綠、下降是紅；像「退款」上升是壞事時傳 `sentiment: "negative"` |
| `href` | 整塊可點 |
| `loading` | 顯示骨架 |

`StatTileGrid`：手機 2 欄、平板 3 欄、桌機（≥1280px）5 欄。給 `label` 時會成為有名稱的群組。

### SectionCard（有標題的卡片）

```tsx
<SectionCard title="成效最好的場次" description="依報名轉換率排序"
  action={<PillToggle label="排行指標" options={...} value={v} onValueChange={setV} size="sm" />}>
  …內容…
</SectionCard>
```

參數：`title`、`description?`、`action?`（右上角）、`headingLevel?`（2 或 3）、`className?`、`contentClassName?`、`id?`。卡片裡不要再放卡片。

### BarChartCard／DonutChartCard（圖表卡）

```tsx
<BarChartCard title="各場報名、觀看與下單" data={rows} categoryKey="live"
  series={[{ key: "signup", label: "報名" }, { key: "watch", label: "觀看" }, { key: "order", label: "下單" }]}
  summary="12/8 場的報名最多。" />

<DonutChartCard title="報名來源佔比" centerLabel="報名"
  data={[{ key: "line", label: "LINE", value: 412 }, { key: "fb", label: "Facebook", value: 236 }]} />
```

共同參數：`title`、`description?`、`action?`、`loading?`、`error?`（有值時顯示錯誤訊息）、`emptyTitle?`、`emptyDescription?`、`valueFormatter?`（例如加上 NT$）、`summary?`（給螢幕閱讀器的一句話摘要）、`headingLevel?`。

- `BarChartCard` 另有：`data`（每列一個類別）、`categoryKey`（類別欄位）、`series`（`key`、`label`、`color?`）、`stacked?`、`heightClass?`。
- `DonutChartCard` 另有：`data`（`key`、`label`、`value`、`color?`）、`centerLabel?`。建議最多 5 塊，其餘合併成「其他」。
- 資料全是 0 或空陣列時自動顯示空狀態，不畫一張空圖。
- 有 tooltip、HTML 圖例、螢幕閱讀器用的資料表；使用者開了「減少動態效果」就不做動畫。
- 顏色預設依序取 `--chart-1`～`--chart-5`。

更底層的 `ChartContainer`、`ChartTooltipContent`、`ChartLegend` 在 `ds/chart.tsx`，要做其他圖形（折線、面積）時用。

### PillToggle（膠囊切換）

```tsx
<PillToggle label="圖表指標" value={metric} onValueChange={setMetric}
  options={[{ value: "signup", label: "報名" }, { value: "watch", label: "觀看" }]} />
```

單選。螢幕閱讀器讀到的是「單選群組」，方向鍵在選項間移動，一定有一個被選取。`size` 可以是 `sm` 或 `md`。

### Tabs（分頁）

`Tabs`、`TabsList`、`TabsTrigger`、`TabsContent`（shadcn/Radix）。用於直播間「即時訊息／商品」。

### EmptyState（空狀態）

```tsx
<EmptyState icon={Package} title="此時段尚無商品" description="主持人推送商品後，會出現在這裡。" action={…} />
<EmptyState variant="plain" headingLevel={3} … />   // 放在既有卡片裡
```

`ui.tsx` 的 `EmptyState`（API 不變）已經改用這個新樣式，全站一起更新。

### LiveBadge（直播中標籤）

`<LiveBadge />`：紅底白字「LIVE」＋小圓點。螢幕閱讀器讀「直播中」。使用者開了減少動態效果時圓點不閃。參數：`label?`、`srLabel?`、`pulse?`、`size?`。

### Badge（狀態標籤）

`ui.tsx` 的 `Badge`（tone：`blue`、`orange`、`gray`、`green`、`red`）改成帶細框的膠囊。`ds/badge.tsx` 另有 `live` tone 與 `size`。

### Toast（短提示）

`useToast()` + `<Toast />`，用法與行為不變。樣式改為白卡、大圓角，左側圓形狀態圖示（成功綠、資訊藍）。錯誤訊息仍放在表單旁邊，不用 toast。

### 其他 shadcn 元件

`Card` 系列（`ds/card.tsx`）、`Separator`、`Skeleton`、`Tooltip`、`ToggleGroup`。`ui.tsx` 的 `Card` 也改成 16px 圓角與極淡陰影，用法不變。

## 四、規則

- 不照抄競品的配色組合、商標、圖示、插圖、文案與頁面編排。
- 「某某下單」通知只能用真實訂單，姓名要遮蔽（例如「王○明」）。
- 不用 0 冒充沒有資料。
- 不做巢狀卡片、玻璃效果、發光、紫藍漸層、emoji 圖示。
- 不注入 `<style>` 元素；動態顏色用 `style` 屬性設 CSS 變數（app 頁的 CSP 預覽政策要求 `<style>` 帶 nonce）。

## 五、新增的套件

`recharts`（圖表）、`radix-ui`（分頁、tooltip、切換、分隔線的無障礙行為）、`class-variance-authority`（樣式變體）、`tailwind-merge`（合併 class）。設定檔：根目錄 `components.json`。

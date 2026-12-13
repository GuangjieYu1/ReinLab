# 49 · 探索台（EXPL）体验止血、直操作与三层交互升级（M1 + M2）

- 日期：2026-12-12
- 分支：`codex/explore-ux-1`（独立 worktree `/Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab-explore-ux`）
- 依据：2026-12-11 真实浏览器走查结论 + [40-workbench-principles.md](40-workbench-principles.md) + [06-explore.md](06-explore.md) + [09-explore-v2.md](09-explore-v2.md)
- 说明：本轮将 M1（布局止血、地图直操作、Bug 清零）、M2（冷启动、原则 40 的 `正在看` 上下文 + `/` 命令 + 回顾快捷按钮）以及顺手修的入口/全局壳层问题合并交付；`AgentDock` 折叠开关**先只在探索台支持**，不改全站其它工作台默认行为。

---

## 1. 范围总览

| 模块 | 目标 | 主要落点 |
|---|---|---|
| M1-A 空间与顶栏 | `1440×900` 左栏展开下 `.ex-head` 全按钮可见可点；探索台支持折叠右侧 `AgentDock`；`.exl-usage` 自适应定位与空态 | `LiveExplore.tsx`, `explore.css`, `live.css` |
| M1-B 资料侧栏 | `模特 / 器材 / 地点经验` 独立限高/滚动，编辑态不截断 `保存/取消`、不挤没 `器材` | `LiveExplore.tsx`, `ProfilesPanel.tsx`, `PlacesPanel.tsx`, `live.css` |
| M1-C 地图直操作 | 搜地点补搜索/清空提示；POI 弹窗保留地名与地址，新增「设为目的地」「加入候选停留点」；内联加笔记替换 `window.prompt` | `LiveExplore.tsx`, `LiveMap.tsx`, `live.css` |
| M1-D 状态与叠压 | `03 现场` 检测态防误报红字、空下拉处理；空计划不轮询 `/weather`；比例尺/时间线/旅程档案细节修复 | `LiveField.tsx`, `LiveExplore.tsx`, `LiveDayLine.tsx`, `live.css`, `explore.css` |
| M2-A 冷启动 & 空态 | 新建空白探索顶部轻量起手条（目的地 + 日期 + 贴参考图 + 发给助手）；`02 机位` 空态升级 | `LiveExplore.tsx`, `live.css` |
| M2-B 回顾直操作 | `04 回顾` 各区块头部一键发起挑片 / 对照 / 写游记 / 总结经验 | `ReviewFace.tsx`, `LiveExplore.tsx`, `review.css` |
| M2-C `正在看` + 用户改动进上下文 | `LiveExplore` 传 `context` 到 `AgentDock` 并随探索消息发给后端；后端注入「用户正在看」+「本轮前页面直操作摘要」 | `LiveExplore.tsx`, `explore-live.ts`, `adapter.ts`, `services/control/src/api/kernel-runs.ts` |
| M2-D `/` 快捷命令 | `GET /v1/kernel/commands?bench=exploration` 返回探索台命令清单；前端接入 `commandOptions` / `onCommand` | `services/control/src/api/kernel-runs.ts`, `explore-live.ts`, `adapter.ts`, `LiveExplore.tsx` |
| Shell 顺手修 | `CeremonyWorkbenchChooser` 空引用崩溃、7 节点 Möbius 遮挡、EXPL Files 叠字/孤字/真实态文案/ESC 耗时、`InboxPanel` 读取卡死 | `CeremonyWorkbenchChooser.tsx`, `ceremony-workbenches.css`, `EntryComparison.tsx`, `InboxPanel.tsx`, `inbox-live.ts` |

---

## 2. 详细设计与接口契约

### 2.1 M1-A：探索台中栏顶栏、用量浮层与探索台专属 Dock 折叠

1. **`.ex-head` 收敛与防溢出**（`src/components/workbenches/explore/explore.css`、`live.css`、`LiveExplore.tsx`）：
   - 给 `.ex-center` 与 `.ex-head` 严格约束 `min-width: 0; overflow: hidden;`（或必要时紧凑收缩）。
   - 保留主信息优先级：`EX-ID` + `标题/目的地/日期/状态`（`min-width: 110px`，单行省略）+ 核心天气指标（**将「下次天气检查」合入「降水风险」`title` 提示或移入状态栏，顶栏只留「傍晚金色时刻」「降水风险」两项**，且在容器窄时可进一步隐藏指标区或紧凑化）+ `地图/计划书` 分段开关 + `确认整份计划` + `用量`。
   - 保证 `1440×900` 下左栏（`240px`）+ 右 Dock（默认宽）同时展开时，`.ex-head` 总最小宽度不超过中栏可用宽（约 `840px`），**所有操作按钮 100% 完整可见、不与 `.exl-dock` 重叠**。
2. **探索台专属右侧 `AgentDock` 折叠开关**（`LiveExplore.tsx`、`live.css`、`explore.css`）：
   - **只改探索台**：在 `LiveExplore` 的 `.ex` 容器上维护 `dockOpen` 状态（默认 `true`，`data-dock-closed`），在 `AgentDock` 的 `actions` 插槽里放一个「收起」按钮（如 `收起` / `»`）；折叠后 `.ex` 的 `grid-template-columns` 变为 `auto minmax(0,1fr) 40px`，右侧显示一条竖向展开栏（「旅拍搭档」+ 忙态脉冲点 + 一键展开按钮），且触发 `window.dispatchEvent(new Event('resize'))` 让 MapLibre 地图和 Three.js 白模立即重算尺寸。
   - **不修改 `AgentDock` 在其他工作台（研究/创作/课程等）的默认行为**。
3. **`本计划用量` 浮层**（`LiveExplore.tsx`、`live.css`）：
   - 将 `.exl-usage` 放进中栏相对定位上下文（或按 `dockOpen` 动态定位，不再写死 `right: 360px`），确保展开/收起/放大 Dock 时浮层始终在中栏右上角完整显示。
   - 当 `usage.byPurpose.length === 0 && usage.byModel.length === 0` 时，显示清晰空态文案（`本计划还没有产生模型调用或搜索用量。`），不渲染两张空表头。

### 2.2 M1-B：「资料」侧栏防挤压与表单防截断

- 问题根因：`Explorer` 的 `.xp-sections` 是 `flex-direction: column; overflow: hidden`，`LiveExplore` 里只给 `器材` 设了 `grow: true`，导致长内容的 `地点经验` 占满 70% 高度，且 `模特` 点「改」展开表单时底部 `保存 / 取消` 被截断。
- 设计方案（`LiveExplore.tsx`、`live.css`）：
  - 在 `xpView === 'profiles'` 下，给探索台侧栏 `.ex .xp-sections` 加专属样式控制：每个 `.xp-sec` 均允许收缩与独立内部滚动（`.xp-sec-body { overflow: auto; min-height: 0; }`），非展开编辑态的 `模特` 与 `地点经验` 分别限制合理 `max-height`（例如 `max-height: 36%`），确保三个区块（模特、器材、地点经验）在 `900px` 高视口下**同时可见且各自可滚动**。
  - 当 `ProfilesPanel` 或 `PlacesPanel` 进入编辑/新增态时，支持让表单完整可见（自动滚动进视口，或用紧凑字段排布 + 表单自身可滚），`保存` 与 `取消` 按钮绝不被截断。

### 2.3 M1-C：地图搜地点与 POI 弹窗直操作

1. **搜索框**（`LiveExplore.tsx`、`live.css`）：
   - `.exl-search` 内补充明确的「搜索」提交按钮和有输入时的「×」清空按钮，placeholder 改为 `搜地点（回车搜索）`。
2. **POI 弹窗保留地名 + 直接落点**（`LiveExplore.tsx`、`LiveMap.tsx`）：
   - 扩展 `focus` 与 `pop` 状态结构，携带可选 `place?: { name: string; address?: string; source?: string }`。
   - 点击高德搜索结果 `f` 飞过去时，`LiveMap` 飞行结束后把 `place` 一起回传给弹窗：弹窗顶部显示 **粗体地名 + 副标题地址 + 坐标**（自由点地图空白处仍显示经纬度）。
   - 弹窗提供清晰直操作：
     - **设为目的地**（若尚无目的地，或明确提供按钮）：调用现有 `x.run([{ op: 'plan.set', patch: { destination: { name: place?.name ?? '自选地点', center: pop.at, timezone: tz } } }])`（同时若 `plan.days.length === 0`，可保持日期为空或沿用当前日期）。
     - **加入候选停留点**：调用现有 `x.run([{ op: 'stop.add', stop: { name: place?.name ?? '地图选点', kind: 'spot', geometry: { type: 'Point', coordinates: pop.at }, day, reason: place?.address || '从地图加入', refs: [] } }])`，落点后自动选中该新停留点或关闭弹窗并提示。
     - **问助手：这里几点拍最好**：若带地名，发「「故宫博物院」（39.91805, 116.39702）几点拍最好？」。
     - **在这里加笔记**：点击后在弹窗内部展开一行 `<input>` + `保存` / `取消` 按钮，**彻底移除 `window.prompt`**。

### 2.4 M1-D：状态一致性、409 消除与视觉细节

1. **`03 现场` 连接状态与空下拉**（`src/components/workbenches/explore/live/field/LiveField.tsx`）：
   - `reachable` 改为 `useState<'checking' | boolean>('checking')`。初态显示 `ReinLab 检测中…`（不标红），`ping()` 返回后再切换为 `ReinLab 可连接` 或 `ReinLab 连不上`。
   - 当 `stops.length === 0` 时，`<select>` 渲染禁用占位 `<option value="">暂无停留点</option>`（或隐藏下拉，避免空白框）。
2. **空计划停发 `/weather` 409**（`LiveExplore.tsx`）：
   - 初始化与防抖 effect 中，仅当 `plan && (plan.destination || plan.stops.length > 0)` 时才调 `adapter.weather()`；否则不发网络请求，直接将 `weather` 保持为 `null`（UI 按现有「先定目的地」逻辑展示）。
3. **地图叠压与时间线叠压**：
   - `LiveMap.tsx` / `live.css`：将 `ScaleControl` 与 `AttributionControl` 错位（如 `ScaleControl` 保持左下并给 `.maplibregl-ctrl-bottom-left` 留距或将 attribution 放右下/收起偏移），在 `1440×900` 下两者完全不重叠。
   - `LiveDayLine.tsx` / `explore.css`：调整 `.dl-head b`（橙色时间标牌）的定位与层级，或把标尺小时刻度行高加高 / 标牌下移贴齐光线带上沿，确保 `12:00` 橙色徽章不盖住 `11 / 12 / 13` 刻度字。
4. **`旅程档案` 下拉按钮样式**：检查档案菜单中的 `改名`、`写目标`，统一为清晰的次级按钮样式，与 `标为完成 / 归档 / 删除` 视觉对齐。

### 2.5 M2-A：冷启动起手条与 `02 机位` 空态

1. **新建空白探索起手条**（`LiveExplore.tsx`、`live.css`）：
   - 展示条件：`face === 'plan' && view === 'map' && !plan.destination && plan.stops.length === 0 && !dismissOnboard`。
   - 位置：地图顶部居中悬浮的紧凑白底墨线卡片（莱茵风格，可点 `×` 暂时关闭）。
   - 内容（3 步极简槽位）：
     1. **去哪**：输入框复用高德 `adapter.places()`，选中后直接 `plan.set` 设目的地并飞过去；
     2. **哪天**：`<input type="date" />`（默认今天或留空），选定后写 `plan.set { days: [date] }`；
     3. **贴参考图**：点击唤起 `<input type="file" accept="image/*" multiple />` 复用 `addFiles()`；
     4. **让助手排一版候选点**：按钮，拼出清晰自然语言发给右侧 `旅拍搭档`（例如「我想去故宫拍，日期 2026-12-15，请帮我排一版候选停留点和拍摄时段」）。
   - 一旦 `plan.destination` 已设置且用户未停留在起手条，或 `plan.stops.length > 0`，自动收起。
2. **`02 机位` 空态升级**（`LiveExplore.tsx`）：
   - 当 `face === 'spot' && !stop` 时：
     - 若 `plan.stops.length > 0`：展示本计划所有停留点的快捷选择卡（编号、名称、状态、时段），点一下即选中进入机位详情与白模。
     - 若 `plan.stops.length === 0`：给出清晰引导 + 「回到 01 计划地图搜地点」按钮。

### 2.6 M2-B：`04 回顾` 区块内快捷发起按钮

- 修改 `src/components/workbenches/explore/live/review/ReviewFace.tsx` 与 `LiveExplore.tsx`：
  - 给 `ReviewFace` 传入 `onAsk: (text: string) => void` 和 `busy: boolean`。
  - 在对应区块标题行增加直接发起按钮（莱茵 `.rh-btn` 风格，忙时禁用）：
    - `照片` 区块头：**「让助手挑片」**（有照片时可点 → `onAsk('请帮我挑一下这次上传的照片，按机位推荐几张并说明理由。')`）
    - `计划 vs 实际` 区块头：**「生成计划对照」**（→ `onAsk('请生成本次拍摄的「计划 vs 实际」对照，看哪些点拍了、时间与光线和原计划有什么偏差。')`）
    - `游记` 区块头：**「写一篇游记」**（→ `onAsk('请根据现场记录和照片帮我写一篇这次旅拍的游记。')`）
    - 顶栏或经验区：**「总结拍摄经验」**（→ `onAsk('请从这次照片和现场记录里总结可复用的地点经验或模特配合经验，整理好供我确认存进资料。')`）
  - 触发时若右侧 `AgentDock` 处于收起态，自动展开 Dock 让用户看到助手执行过程。

### 2.7 M2-C：`正在看` 上下文与页面直操作入上下文（原则 2a）

1. **前后端契约扩展**（`services/control/src/api/kernel-runs.ts`）：
   - 扩展 `Viewing` Zod schema（向后兼容创作台）：
     ```ts
     const Viewing = z.object({
       face: z.enum(["world", "novel", "video", "plan", "spot", "field", "review"]),
       ref: z.object({
         kind: z.enum(["place", "person", "event", "rule", "scene", "shot", "asset", "stop", "day", "book"]),
         id: z.string().min(1).max(120),
         label: z.string().min(1).max(120),
         version: z.number().int().positive().optional(),
       }).strict().optional(),
       mapView: z.array(z.number()).length(4).optional(),
       timeLabel: z.string().min(1).max(40).optional(),
     }).strict();
     ```
   - `viewingLine(viewing)` 支持探索台四个面（`计划面 / 机位面 / 现场面 / 回顾面`）与 `stop / day / book` 引用及 `timeLabel`，输出例如：
     `用户正在看：计划面 · 停留点「故宫博物院」· 时间线 16:30；地图视野 116.3970,39.9181,z15.5`
   - 在 `POST /v1/kernel/runs` 处理 `mode === "explore"` 时：
     - 读取最近一次本档案 `explore` run 之后的**用户页面直操作**（从现有探索修订/操作记录表提取 `actor = 'user'` 的简要动作，最多 10 行，连续同类合并，若无则省略；若底层未按 actor 存操作行，则至少带当前计划摘要修订号 + 目的地/停点数，并在实现说明中写明数据来源）。
     - 将 `[recentUserOps, viewing, input.query].filter(Boolean).join("\n\n")` 作为传给 kernel 的 `query`（同时保留原始用户消息用于展示或在前端过滤，避免把系统注入行直接刷成用户气泡）。
2. **前端接入**（`LiveExplore.tsx`、`src/data/explore-live.ts`、`src/components/workbenches/explore/live/adapter.ts`）：
   - `LiveExplore` 根据当前 `face`、`view`、`stop`、`day`、`t`、`lastView.current` 构造 `viewing` 与 `DockContext`（含 `muted` 开关，用户可在输入框上方点一下关掉本句携带）。
   - `session.send(text, refIds, viewing)` 将 `viewing` 透传到 `POST /v1/kernel/runs`；`LiveExplore` 传 `context` 给 `AgentDock`，输入框上方清晰显示如 `正在看：停留点「故宫博物院」· 16:30`。

### 2.8 M2-D：`/` 快捷命令（原则 4b）

1. **后端接口**（`services/control/src/api/kernel-runs.ts`）：
   - `GET /v1/kernel/commands` 读取 `c.req.query("bench")`。
   - 当 `bench === "exploration"` 时返回探索台命令清单（沿用 `KernelCommand` 结构）：
     - `explore:weather` — label: `查天气`，keys: `["天气", "预报", "weather"]`
     - `explore:book-brief` — label: `精简计划书`，keys: `["计划书", "精简", "pdf", "book"]`
     - `explore:book-full` — label: `详细计划书`，keys: `["详细计划书", "详细", "pdf", "book"]`
     - `explore:light` — label: `重算受光`，keys: `["光线", "受光", "山影", "楼影", "light"]`
     - `explore:confirm` — label: `确认整份计划`，keys: `["确认", "待执行", "confirm"]`
     - `explore:pick` — label: `助手挑片`，keys: `["挑片", "选片", "照片", "pick"]`
     - `explore:compare` — label: `计划对照`，keys: `["对照", "复盘", "compare"]`
     - `explore:travelogue` — label: `写游记`，keys: `["游记", "总结", "travelogue"]`
     - `explore:experience` — label: `总结经验`，keys: `["经验", "资料", "experience"]`
   - 未传 `bench` 或 `bench=creative` 时保持原有行为不变。
2. **前端接入**（`adapter.ts`、`explore-live.ts`、`LiveExplore.tsx`）：
   - `ExploreAdapter` 新增可选 `commands?: () => Promise<KernelCommand[]>`（`explore-live.ts` 调 `GET /v1/kernel/commands?bench=exploration`）。
   - `LiveExplore` 将 `commandOptions` 与 `onCommand` 传给 `AgentDock`：
     - `explore:weather` → 刷新天气（无目的地则提示先定目的地）；
     - `explore:book-brief` / `explore:book-full` → 切到计划书并触发 `makePdf('brief' | 'full')`（无停留点时提示先加停留点）；
     - `explore:light` → 为当前选中停留点调用 `adapter.recomputeLight(stop.id)`（未选中时提示先选一个停留点）；
     - `explore:confirm` → 调用 `confirmAll()`；
     - `explore:pick` / `explore:compare` / `explore:travelogue` / `explore:experience` → 切至 `04 回顾` 或直接发结构化指令给 `旅拍搭档`。

### 2.9 Shell 顺手修：入口 Möbius、EXPL Files 与全局收件箱

1. **`CeremonyWorkbenchChooser.tsx` 空引用崩溃**：
   - 在 `L739`、`L1023`（及所有同模式 RAF/resize 回调）改为 `if (!back.current || !front.current) return;` 再设置 `.width` / `.height`，彻底消除切换至 EXPL Files 时的 `TypeError`。
2. **Entry Möbius 7 节点防遮挡**（`CeremonyWorkbenchChooser.tsx` / `ceremony-workbenches.css`）：
   - 核对 7 个工作台（含 `CURR 01/07`）在 Möbius 环上的参数分布与预览浮卡定位，调整浮卡位置/偏移或留白区，确保 `1440×900` 和 `1015×1064` 下 `CURR / AUTO / DATA / CRTV / EXPL` 等节点均不被浮卡遮挡，底栏提示可见。
3. **EXPL Files 3D 磁带架清理**（`EntryComparison.tsx` 及对应 CSS）：
   - 调整 `fx-heading`、`fx-nav`、`fx-line`、`fx-meta`、`fx-callout` 和 `FilePreview` 的定位与背景遮罩/层级，消除文字与 3D 磁带本体重叠及 `COLUMN 06 / 07` 与标语叠压。
   - 修复 `未命名探索 · 12月11日` 在卡片槽位与归档卡片上的折行孤字「日」（给标题容器合理宽度或 `text-wrap: balance` / `word-break: keep-all` / 省略策略），并避免 `EXPLORATION` 贴死中缝。
   - 真实登录态（`live` / 非纯预览模式）下，将 [EntryComparison.tsx](../../src/components/cinematic/EntryComparison.tsx#L639) 的 `ACCESS LOCAL PREVIEW` 与底栏 `本地预览 · 示例数据` 替换为真实模式文案（如 `LIVE SESSION` / `本地服务 · 已登录`），且在真实模式下背景槽位不再混显京都示例档案名（改为显示真实档案列表或干净的空槽占位）。
   - 排查 `leaveModule`（按 `ESC` 返回工作台选择）的动画等待链，加超时兜底或缩短多余等待，确保 1–2 秒内顺滑返回，不再卡死 30 秒以上。
4. **全局收件箱修复**（`InboxPanel.tsx`、`inbox-live.ts`）：
   - 定位为什么在已登录状态下 `adapter.load()` 失败或长期未落态导致 `entries === null` 卡死在 `正在读取收件箱…`（检查 `inbox-live.ts` 字段校验是否因某条旧数据格式抛 `unavailable()` 而直接进 `catch` 且没把 `entries` 置为 `[]`）。
   - 修复原则：单条格式异常的旧条目容错跳过而不拖垮整箱加载；`catch` 分支显式区分 `loading` 与 `loadError`（不能一直显示「正在读取收件箱…」）；无待批准项时展示清晰的空态并与左侧历史任务报告解耦。

---

## 3. 给 DSH 的实施边界与测试要求

- **工作目录**：`/Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab-explore-ux`（分支 `codex/explore-ux-1`），**严禁改动主仓库 `/Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab`**。
- **不破坏现有契约与其它工作台**：`AgentDock` 折叠只在探索台启用；`GET /v1/kernel/commands` 不带 `bench` 或 `bench=creative` 保持原样；创作台 `Viewing` 校验保持兼容。
- **遵循 `AGENTS.md` 禁令**：不写审计类测试文件，不加无关 fixture；补最小针对性单测即可：
  1. 后端：`GET /v1/kernel/commands?bench=exploration` 返回非空探索命令；`POST /v1/kernel/runs` 接受探索台 `viewing`（`face: 'plan'`, `ref: { kind: 'stop', ... }`, `timeLabel`）并正确拼进上下文。
  2. 前端/组件：如有纯函数（如探索 `viewing` 构造、命令分派、`InboxPanel` 容错、空计划不请求天气），补轻量针对性单测；确保 `pnpm test`、`pnpm lint`、`pnpm build` 通过。

---

## 4. 验收标准（Agy 浏览器真实全链路验收）

1. **入口与壳层**：登录 → Möbius 7 节点无浮卡遮挡 → 进入 EXPL Files 控制台 0 报错、文字无叠压、无 `LOCAL PREVIEW` 穿帮、按 ESC 秒回工作台选择；打开 `收件箱` 不卡「正在读取」。
2. **M1 布局与直操作（`1440×900`）**：左栏展开时 `.ex-head` 全按钮可见可点；可收起/展开探索台右侧 `AgentDock`；打开 `用量` 定位正确且空态清晰；`资料` 点 `改` 不截断 `保存/取消`；搜「故宫」→ 点结果 → 弹窗显示「故宫博物院」→ 直接点「设为目的地」+「加入候选停留点」生效、内联加笔记无 `window.prompt`；`03 现场` 不闪红「连不上」；空计划 0 次 `/weather` 409。
3. **M2 冷启动 + 三层交互 + 真模型全链路**：
   - 选用 Magpie 配置的 OpenCode Go Plan `deepseek-v4.1` 模型；
   - 新建一条空白探索计划 → 通过起手条选目的地与日期 → 触发 `旅拍搭档` 真实规划出候选停留点 → 在地图选中停留点确认输入框上方显示 `正在看` 并直接发一句依赖当前选中点的指令（验证助手读懂）→ 试敲 `/` 呼出并执行探索命令（如 `/weather`）→ 切 `02 机位`、`03 现场`、`04 回顾`（检查快捷按钮）全部顺畅可用。

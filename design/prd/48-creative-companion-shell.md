# PRD 48 · 创作台「解语花」统一外壳与零费全链路（第一期）

## 1. 目标

把创作台（`CRTV`）从「四套割裂控制台 + 三个割裂助手」翻转为 **「左 65% 实时作品画布 + 右 35% 常驻单一解语花对话」**。
第一期先打通全部**零费 / 本机能力**的统一编排、直接落盘、一键撤销与画布实时联动（花钱动作闸门与 04 拆解托管在 PRD 49 接上）。

## 2. 合约与类型（`packages/contracts/src/creative.ts`）

- `CreativeRole`（及后端/前端所有助手角色枚举）扩展为 `'advisor' | 'writer' | 'director' | 'companion'`；旧三个角色保留兼容，不破坏既有单测。
- 新增 `CanvasFocus` 与世界流事件 `creative.canvas`（复用现有 `WorldEventRecord` SSE 流，不另开连接）：
  ```ts
  export type CreativeFace = 'world' | 'novel' | 'video' | 'vault';
  export type CanvasFocus = {
    face: CreativeFace;
    entityId?: string | null;
    workId?: string | null;
    sceneId?: string | null;
    placeId?: string | null;
    shotId?: string | null;
    assetId?: string | null;
    reason?: string | null;
  };
  ```
- 新增 `CompanionAutonomyMode = 'ask' | 'auto'`（为 PRD 49 预留，在 `run.input` 中默认 `'ask'`，本期透传即可）。
- `WorldSaveReceipt`（或通用 `CompanionReceipt`）复用现有 `{ opIds: string[]; revision: number; summary: string; undone?: boolean }` 结构；`save_novel` 和 `save_stage` 均沿用同一回执形态挂在每轮回复下，点击「撤销」统一走 `POST /v1/creative/worlds/:dossierId/undo`（或支持按 `opIds` 回滚世界/小说/白模/镜头）。

## 3. 后端实现（DSH）

### 3.1 统一角色 `companion`（「解语花」）
- 覆盖文件：`services/control/src/creative/assistant-session.ts`、`tool-bridge.ts`、`api/creative-api.ts`、`kernel/dsh/launch.ts`、`kernel/service.ts`、`plugins/reinlab-creative-plugin/index.js`。
- `creativeToolManifest('companion')` 汇总全部零费只读 + 直存工具：
  - 只读：`world_snapshot`、`event_search`、`check_run`、`work_scene`、`version_diff`、`list_assets`、`read_asset`、`read_reference`、`read_file`、`look`、`web_search`、`web_fetch`。
  - 写入与画布：`save_world`、`save_novel`、`save_stage`、`focus_canvas`、`load_basemap_preset`、`fetch_map_source`、`generate_map`。
- 人设提示词（`ROLE_PROMPT.companion` 与 `launch.ts`）：自然对话的创作搭档「解语花」；听完创作者的碎片想法后主动在后台直接落世界观、写小说、摆 3D 舞台与分镜，并调 `focus_canvas` 把左侧画布带到刚成型的成果面前；绝不逼用户去点审批提议，也不把用户支使去别的页面点按钮。
- 续聊与上下文：`POST /v1/creative/worlds/:dossierId/assistant/turns` 接受 `role: 'companion'`，一个档案复用同一条常驻 `companion` 会话（按 `dossierId + role='companion'` 恢复最近活跃会话），每次消息同步携带当前左画布的 `{ face, workId, sceneId, placeId, shotId, entityId, assetId }` 供工具作为默认上下文。

### 3.2 `focus_canvas` 工具
- 入参：`{ face: 'world' | 'novel' | 'video' | 'vault', entityId?, workId?, sceneId?, placeId?, shotId?, assetId?, reason? }`。
- 校验 `face` 合法后，立即通过现有事件总线发布 `creative.canvas`（带 `runId` 与目标字段）并返回确认文本，让左侧画布实时切面并聚焦到目标对象。

### 3.3 `save_novel` 工具（零费直存 + 撤销）
- 入参：
  ```ts
  {
    workId?: string;
    workTitle?: string;       // 无 workId 且作品不存在时自动创建作品
    chapterId?: string;
    chapterTitle?: string;    // 无 chapterId 时按标题匹配或新建章
    sceneId?: string;
    sceneTitle?: string;      // 无 sceneId 时按标题匹配或新建场
    placeName?: string;       // 可选按地点名绑定场次 placeId
    mode?: 'replace' | 'append' | 'patch'; // 默认 replace（整场正文）；append 追加段落；patch 按 find→replace 局部改写
    text?: string;            // replace / append 时必填
    find?: string;            // patch 时必填
    replace?: string;         // patch 时必填
  }
  ```
- 直接写入 `creative_work` / 场次正文，在 `creative_op` 记录前后快照（`detail.undoKind = 'novel'`）并返回 `worldSave` 回执（`summary` 写明作品/场次与字数变化），同时发 `creative.op` 事件刷新前端。
- `POST /v1/creative/worlds/:dossierId/undo` 识别 `undoKind === 'novel'` 时按前像恢复对应作品/章节/场次文本（若为新建场次则移除，已改脏则返回 409）。

### 3.4 `save_stage` 工具（零费直存 + 撤销）
- 入参：
  ```ts
  {
    placeId?: string;
    placeName?: string;       // 按地点名解析 placeId
    whitebox?: {              // 可选：直改房间白模部件
      clear?: boolean;
      add?: Array<{ kind: 'box' | 'cylinder' | 'prism'; label: string; c: [number, number, number]; s: [number, number, number]; rotY?: number; color?: string; vaultModelId?: string | null }>;
      update?: Array<{ id: string; label?: string; c?: [number, number, number]; s?: [number, number, number]; rotY?: number; vaultModelId?: string | null }>;
      remove?: string[];
    };
    workId?: string;
    sceneId?: string;
    shots?: Array<{           // 可选：直建或按 id/n 更新镜头
      id?: string;
      n?: number;
      durationSec?: number;
      action?: string;
      camera?: { eye?: [number, number, number]; target?: [number, number, number]; fov?: number; vaultCameraId?: string | null };
      cast?: Array<{ entityId?: string; name?: string; at?: [number, number]; to?: [number, number]; facing?: number; pose?: 'stand' | 'sit' | 'walk'; motionVaultId?: string | null }>;
    }>;
  }
  ```
- 复用现有 `applyOps` / 白模与镜头校验（含防穿墙/尺寸边界），直接落盘并在 `creative_op` 记录白模/镜头前后快照（`detail.undoKind = 'stage'`），发 `creative.whitebox` / `creative.shot` 事件，支持统一 `undo` 一键撤销。
- 一轮对话内若调用了多次 `save_world` / `save_novel` / `save_stage`，`takeCreativeTurnMeta` 合并本轮所有 `opIds` 与摘要挂在回复消息上，撤销时按逆序一次撤回本轮全部落盘（或支持数组回执逐条撤销）。

## 4. 前端实现（Claude）

- 新增统一顶层外壳 **`src/components/workbenches/creative/live/CreativeCompanionShell.tsx`**，并由 `LiveWorld.tsx`（或入口壳）默认启用：
  - **顶栏**：一个统一 `BenchFrame`，左为档案切换（**切换档案保留当前面，不再强行跳回 01**），中为 4 个清爽画布切换（`世界 / 正文 / 分镜 / 素材`），隐藏刺眼的 `修订 140`、`白模 v28` 等工程计数。
  - **主区左右分栏**：左 **~65%**（`min-width: 0; flex: 1`）为实时画布，右 **~35%**（`width: clamp(320px, 33vw, 440px)`）为常驻唯一的 **解语花对话栏**。
  - **四面嵌入式模式（`embedded?: boolean`）**：
    - `LiveWorld` / `LiveNovel` / `LiveVideo` / `LiveVault` 在 `embedded` 模式下不再渲染各自的外层 `BenchFrame`，也不再渲染各自的右侧 `AgentDock` / `CreativeAssistant`（释放出完整宽度给左画布！）。
    - 保留各面原有的核心内容与精修能力（01 实体/时间轴/地图、02 正文编辑与大纲、03 3D 白模 + 16:9 PiP + 精修滑块抽屉、04 拆解/公共库网格/预览）。
  - **画布联动**：`CreativeCompanionShell` 订阅世界流 `creative.canvas`（与 `creative.world`/`creative.op`/`creative.shot`/`creative.whitebox`），收到 `focus_canvas` 后自动切换左侧视图并传递 `focusTarget`（如选中对应 `entityId` / `sceneId` / `shotId` / `assetId`）并刷新该面数据；用户点击左侧任意实体/场次/镜头时，自动把当前焦点作为轻量上下文同步给右侧解语花。
  - **解语花对话栏**：使用 `role: 'companion'`，自动恢复当前档案的单一常驻对话，保留现有行内 `已落盘 · 撤销` 回执胶囊，不再渲染强制跳面卡。

## 5. 验收标准

1. `pnpm --filter @reinlab/contracts build`、`pnpm exec tsc -b`、`pnpm build` 全部通过。
2. `pnpm exec vitest run services/control/test/creative-api.test.ts` 通过，覆盖：`companion` 工具清单、`focus_canvas` 事件广播、`save_novel` 直存+撤销、`save_stage` 直存+撤销。
3. 本机重启后打开 `http://127.0.0.1:5183/?preview=workbench&studio=creative&file=0&from=entry&design=aperture`，确认呈现「左活画布 + 右常驻解语花」、切 `世界 / 正文 / 分镜 / 素材` 右侧对话不丢失、切档案不跳回 01，真实发一条自然指令能触发直存与画布联动。

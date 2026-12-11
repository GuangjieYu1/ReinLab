# PRD 49 · 解语花 04 素材全托管与模式 B / A（¥5 自主额度）花钱闸门（第二期）

## 1. 目标

在 PRD 48「左画布 + 右解语花」基础上补齐两块关键拼图：
1. **工具完全对等**：用户在 `04 公共资产库` 和出图/出片能做的所有动作，解语花都能亲自操作（搜本地库 & Poly Haven 3D 模型、导 CC0 模型、查/拉参考视频、拆视频并用本机 Kimodo 合成 3D 动作、改词/切 SOMA↔G1 重算、引用并绑到 03 角色/家具/镜头、画人物/场景图、发起 Seedance 出片）。
2. **模式 B（默认） / 模式 A（托管 · ¥5）花钱闸门**：像 DSH 完全控制开关一样，默认遇到花钱动作在对话流里出一张轻确认卡；用户切到「托管模式（¥5）」后，累计花费 `≤ ¥5.00` 的花钱动作全由解语花自主静默执行并把成果推到左画布，超 ¥5 自动熔断退回确认。

## 2. 合约与类型（`packages/contracts/src/creative.ts`）

- 扩展解语花自主模式与审批状态（存于 `run.input`，零 DB 迁移）：
  ```ts
  export type AutonomyState = {
    mode: 'ask' | 'auto';        // 默认 'ask'（模式 B）；切 'auto' 进入模式 A
    budgetCny: number;           // 托管单次额度上限，默认 5.0
    spentCny: number;            // 本轮托管已消耗（含未知用量的峰值保守预留）
    remainingCny: number;        // Math.max(0, budgetCny - spentCny)
    enabledAt: string | null;    // 最近一次切入 auto 的时间戳
  };

  export type PaidApproval = {
    id: string;                  // UUID
    runId: string;
    tool: string;                // 'vault_decompose' | 'generate_portrait' | 'vault_turnaround' | 'generate_take'
    title: string;               // 简短人话，如「拆解视频《初见》的骨骼动作与场景」
    detail: string;              // 关键参数摘要
    estimatedMaxCny: number;     // 保守峰值估算上限（元）
    args: Record<string, unknown>;
    status: 'pending' | 'approved' | 'rejected' | 'executed' | 'failed';
    cost?: { value: number | null; known: boolean } | null;
    resultSummary?: string | null;
    error?: string | null;
    createdAt: string;
  };
  ```
- 世界流事件新增 `creative.approval`（推送新的或状态更新的 `PaidApproval` 及最新 `AutonomyState`）。

## 3. 后端实现（DSH）

### 3.1 统一 `paidGate` 与托管模式 API（`services/control/src/creative/autonomy.ts` + `creative-api.ts`）
- **状态读写**：`AutonomyState` 与 `paidApprovals: PaidApproval[]` 持久化在 `run.input.autonomy` / `run.input.paidApprovals` JSONB（原子更新，避免竞态）。
- **新增 3 个轻量接口（挂在 `/v1/creative/worlds/:dossierId/assistant/...`）**：
  1. `GET /assistant/autonomy?runId=...`：返回当前 `companion` 会话的 `{ runId, autonomy, approvals }`。
  2. `POST /assistant/autonomy`：`{ runId?, mode: 'ask' | 'auto', budgetCny?: number }`（`budgetCny` 默认 `5`，上限 `50`）。每次从 `ask` 切到 `auto` 时重置 `spentCny = 0`、`enabledAt = now`、`budgetCny = input.budgetCny ?? 5`，并广播 `creative.approval`。
  3. `POST /assistant/approvals/:approvalId/decide`：`{ runId, decision: 'approve' | 'reject' }`（带幂等键）。
     - `reject`：标 `rejected`，发 `creative.approval`，返回更新后的记录。
     - `approve`：标 `approved` → 立即真实执行对应花钱工具 → 成功后标 `executed`、写回 `resultSummary` 和 `cost`（不计入 auto 额度，只走账号原有预算上限）→ 广播 `creative.approval` + 对应业务事件（`creative.world`/`creative.shot`/`creative.canvas`）→ 同步把执行结果作为系统消息记入对话或返回前端展示。
- **`paidGate` 决策规则**（所有花钱工具统一调用）：
  1. 用现有峰值费率函数算出保守估算 `estimatedMaxCny`（绝不低估，用量未知时按 `estimatedMaxCny` 计入 `spentCny`，绝不记 0）。
  2. 若当前 `autonomy.mode === 'auto'` 且 `spentCny + estimatedMaxCny <= budgetCny`（且通过账号自身余额检查）：
     - **原子预留** `spentCny += estimatedMaxCny` → 直接执行真实动作 → 结束后若拿到精确已知费用 `actual <= estimatedMaxCny`，将差额退回 `spentCny`；若用量未知则保留 `estimatedMaxCny` 占用；若失败未扣费则回退预留。
     - 返回成功结果，并在文本中写明本次费用与托管剩余额度（同时可调 `focus_canvas` 把左画布切去展示新成果）。
  3. 否则（模式 B `'ask'`，或模式 A 余额不足自动熔断）：
     - 写入一条 `status: 'pending'` 的 `PaidApproval` 到 `run.input.paidApprovals`，发 `creative.approval` 事件；若因超额熔断，提示「托管额度剩余 ¥X，本次预计最高 ¥Y，已转为先问你确认」。
     - 工具返回 `{ ok: true, text: '已向创作者发出花钱确认卡（预计最高 ¥...），等她点允许后再执行。' }`，让解语花自然停下说明，不重试、不报错。

### 3.2 `companion` 补齐 04 素材与出图/出片全工具（`services/control/src/creative/companion-vault-tools.ts` + `assistant-session.ts`）
向 `creativeToolManifest('companion')` 新增以下工具（同步接通 `tool-bridge.ts` 与 `CreativeBridgeDeps` 的 `vault` / `image` / `video` 依赖注入）：
1. **零费 / 本机工具（直接执行，不走 `paidGate`）**：
   - `vault_browse`：`{ query?, type?, source?, includeWeb?: boolean, includeVideos?: boolean }` —— 查本地公共库、列出 `~/ReinLab素材/` 已拉取视频、必要时搜 Poly Haven CC0 3D 模型。
   - `vault_import_model`：`{ slug }` —— 从 Poly Haven 导入 CC0 3D 模型进公共库。
   - `vault_pull_video`：`{ url, startSec?, endSec?, title? }` —— 复用 `download_video` / `source-file.ts` 拉取参考视频片段进 `~/ReinLab素材/`。
   - `vault_quote_and_bind`：`{ vaultAssetId, target: 'dossier' | 'shot_cast_motion' | 'shot_camera' | 'whitebox_prim' | 'shot_ref', workId?, sceneId?, shotId?, entityName?, placeId?, primId? }` —— 一键完成「引用到当前档案 + 绑定到 03 角色/机位/家具/参考图」，彻底消灭人工搬运。
   - `kimodo_synthesize`：`{ assetId?, name?, skeleton?: 'soma' | 'g1', segments: [{ labelZh, promptEn, durationSec }], seed?, transitionFrames? }` —— 直接调本机 M5 Kimodo 合成或重算（零 API 费！），支持修改拆解出来的多段动作或切换 SOMA ↔ Unitree G1。
2. **花钱工具（全部强制走 `paidGate`）**：
   - `vault_decompose_video`：`{ sourceName, title?, tracks: ('character'|'scene'|'motion'|'camera'|'performance')[], motionEngine?: 'kimodo'|'mesh2motion' }` —— 走 `paidGate`（按 `estimateDecompositionV2` 峰值估费），放行后触发真实 V2 拆解（默认 `kimodo`）并等待完成返回产出的资产 ID 列表。
   - `generate_portrait`：`{ entityName, styleNote? }` —— 走 `paidGate`（按图片单价峰值估费），放行后为人物生成立绘并选用。
   - `vault_turnaround`：`{ vaultAssetId }` —— 走 `paidGate`，放行后为公共库人物资产生成标准三视图（Seedream）。
   - `generate_take`：`{ workId, sceneId, shotId, model? }` —— 走 `paidGate`（按视频峰值估费），放行后触发 Seedance 镜头出片。

## 4. 前端实现（Claude）

- **解语花输入框上方/旁增加常驻权限开关**（`CreativeCompanionShell.tsx` / `AgentDock.tsx`）：
  - 两档紧凑切换：**`花钱先问`**（默认，mode=`ask`） / **`托管 · ¥5`**（mode=`auto`，开启后实时显示 `托管中 · 剩 ¥X.XX`，随时可一键切回 `花钱先问`）。
- **对话流内嵌轻量花钱确认卡（`PaidApprovalCard`）**：
  - 订阅 `creative.approval` + 加载历史 `approvals`；
  - `pending` 态：一行极轻卡片显示动作标题、保守估算 `最高 ¥X.XX`、`[允许执行]` / `[跳过]` 两个按钮；
  - `executed` 态：自动收敛成一行安静账单回执（`已执行 · ¥0.20`），若对应资产/人物/镜头更新，左侧画布自动刷新并亮出新图/新动作。
- **04 素材区「带去使用」无缝对接右侧唯一解语花**：点击 `04` 资产的「带去使用」直接把该资产芯片塞进右侧常驻解语花输入框，无需跳面丢失对话。

## 5. 验收标准

1. `pnpm --filter @reinlab/contracts build`、`pnpm exec tsc -b`、`pnpm build` 全通过。
2. 新增 Vitest 单测覆盖：
   - 模式 B（默认）调用花钱工具 → 生成 `pending` 确认卡且不调用上游 → 点 `approve` 后真实执行并结算；点 `reject` 标拒绝；
   - 模式 A（托管 ¥5）调用花钱工具 → 额度内直接执行并精准扣减 `spentCny`（用量未知按峰值保留不记 0）→ 超 ¥5 自动熔断生成 `pending` 确认卡；
   - 零费工具（`vault_browse`、`vault_quote_and_bind`、`kimodo_synthesize`）在模式 B 下也直接放行，不弹确认卡。
3. 本机重启后实测：切换 `花钱先问 ↔ 托管 · ¥5` 状态持久、确认卡交互正常、解语花能查到 `04` 素材并自动切左画布展示。

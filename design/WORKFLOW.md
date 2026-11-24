# ReinLab 开发范式 v3（用户 2026-11-23 定，取代 2026-10-27 版）

## 为什么改

从「以 Claude 为核心」转为「Claude 做前端与设计，Gemini（Agy）做管理核心」：

- 背景：Claude Code 现在无法使用，用 Agy 平替主控。
- 前端在 11 月内仍旧交给 Claude Code（CC）；CC 从主控下调为**前端设计 + 前端代码**。
- 主控是 **Agy**：定功能、组织流程、把前端意图转成实现要求、判断问题归属、**做验收**。
- 瓶颈是手动切换 harness，所以 **Codex 和 DSH 以 MCP 工具挂在 Agy 上**，Agy 自己把下一步交出去，用户不来回切窗口。

## 原则

0. **核心：功能！功能！功能！** 不要搞一堆边缘 case。
1. **前端最终效果已定、最终要求已定**，所有工作朝这个方向推进。
2. **Codex 负责设计，不写代码。**
3. **所有代码的实现、审核、测试由 DS V4.1（DSH）完成**；前端样式和交互按 CC 给的效果做，DSH 不擅自改。
4. **DSH 的工作流**：To spec → To TDD → …（参照 Matt Pocock 的工作流）。
5. **设计 agent / skill / 提示词时，不要教模型做事**：给够用的工具，只写底线（要用户批准的动作、不编造、由用户选的选项）。
6. **验收由 Agy 做**，按「意思到了」判：在真实页面上像用户一样用，看核心功能有没有达成，不跑固定脚本、不按逐字断言。

## 流程（每个功能一轮，一轮一个分支）

```
用户 ─①→ Agy ─②→ CC（看现有前端实现）
              ↖─③─┘（CC 答问，Agy 转成实现要求）
          ─④→ [MCP codex_task] → Codex ─⑤→ (与用户 grill) → PRD
          ─⑥→ [MCP dsh_task] → DSH ⟲
  ↑                                   │
  └────⑦ 实施中的问题 ←───────────────┤
       Agy 验收 ←────⑧ 完成 ──────────┘
⑨ Agy、CC、Codex、用户都没有问题 → 合并分支 → 用户开启下一个分支
```

| 步 | 谁 | 做什么 |
|---|---|---|
| ① | 用户 ↔ Agy | 讨论并确认下一个功能和验收标准 |
| ② | Agy → CC | Agy 先看现有前端实现，有问题问 CC |
| ③ | CC → Agy | CC 回复；Agy 完成「从前端美学到实现」的转化 |
| ④ | Agy 调 `codex_task` | 把实现要求交给 Codex，确认方案 |
| ⑤ | Codex ↔ 用户 | grill 后完成 PRD |
| ⑥ | Agy 调 `dsh_task` | 把 PRD 交给 DSH，DSH 按 spec → TDD → 实现 → 自审 → 测试 |
| ⑦ | DSH ↔ Agy | 实施中的问题和用户确认 |
| ⑧ | DSH → Agy | 完成后 Agy 验收；问题分**设计问题**（回 Codex）和**实现问题**（回 DSH） |
| ⑨ | 全体 → 用户 | 都没有问题后合并分支，用户开启下一个分支 |

## Harness 接管（MCP）

Agy 是唯一入口，用户在别的 harness 之间不再手动切换：

- MCP 服务 `harness-bridge`（`tooling/handoff/mcp-bridge.mjs`）挂在 Agy 的 `~/.gemini/config/mcp_config.json`。
- 工具：`codex_task`（非交互跑 Codex，返回最后一条回复）、`dsh_task`（非交互跑 DSH headless，返回结果）。
- 交接产物落盘（PRD、交付说明、测试输出路径），Agy 读文件继续，不靠复制粘贴。

## 各方产出

- **Agy**：功能与验收标准（①）、实现要求（③）、验收结论（⑧）。
- **CC**：前端代码（11 月内）、前端走查记录。
- **Codex**：PRD，放在 `design/backend/` 或 `design/prd/`（⑤）。
- **DSH**：后端 spec、测试、实现；每批一个提交，每个功能一个分支（⑥⑦）。

## 历史记录

Claude Code 的聊天记录已导出到 `design/handoff/claude-history/`（`index.md` 是索引），Agy 按需读取。

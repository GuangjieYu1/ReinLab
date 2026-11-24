# 交接材料（给 Agy）

## 1. Claude Code 聊天记录

`claude-history/index.md` 是全部会话的索引（46 个会话，7.7 MB），每个会话一个 Markdown，只含对话正文和工具调用摘要（thinking、工具返回值、文件快照没有导出）。

重新导出（Claude Code 还在用的时候）：

```
node tooling/handoff/export-claude-history.mjs
```

Agy 用法：打开本仓库，让它先读 `design/handoff/claude-history/index.md`，再按需读 `Documents/DeepSeekPlugin/ReinLab/` 下的具体会话。这些文件不进版本库（`.gitignore` 已排除）。

## 2. harness 桥（MCP）

`tooling/handoff/mcp-bridge.mjs` 是一个 MCP stdio 服务，挂在 `~/.gemini/config/mcp_config.json` 的 `reinlab-harness`，给 Agy 两个工具：

| 工具 | 实际执行 | 用途 |
|---|---|---|
| `codex_task` | `codex exec`（Codex CLI） | 设计、PRD、方案讨论、代码审查 |
| `dsh_task` | `dsh --profile headless`（DSH） | 实现、测试、改代码 |

参数：`prompt` 必填；`cwd` 默认当前目录；`sandbox`（Codex）/ `permission_mode`（DSH）默认 `workspace-write`；`timeout_minutes` 默认 20/30。每次调用完整日志在 `$TMPDIR/reinlab-harness-bridge/`。

改完 bridge 无需重启 Agy（MCP 服务每次调用新起进程）；但 Agy 只在启动时读 `mcp_config.json`。

# 56 · 设置总控、开源依赖基线管理与内置轻量模型网关（Lite Magpie）

日期：2026-12-21  
分支：`feat/settings-infra-gateway`

---

## 一、背景与核心目标

当前 ReinLab 的底座存在三个基础设施债，必须在继续扩张功能前一次夯实：

1. **设置页能力单一**：现有设置页仅为「模型供应商」单页弹窗，缺少课程台/工程台角色分配，存在本机 Magpie 测通/定价 bug，且看不到外围密钥、花费汇总、Chrome/MCP 接入状态与磁盘占用。
2. **后台开源项目与本地工具散乱**：17 项外部依赖（OpenMAIC、kimodo.cpp、Mesh2Motion、Blender、cv-venv、Colima/Docker、Supabase、Chrome CDP、opencli、ffmpeg、yt-dlp、gallery-dl、pdftotext、Magpie、MCP Server 等）分散在 `~/Documents/Codex/...`、`experiments/`、`~/ReinLab素材/`、`/opt/homebrew/bin/` 与私有脚本中，缺统一健康检查、启停/日志入口、路径配置与稳定版本基线。
3. **本机 Magpie 强耦合导致无法平滑上云/服务器部署**：多处代码（`research/magpie.ts`、`curriculum/models.ts`、`settings/service.ts`）把 `http://127.0.0.1:3425` 写死或强依赖 macOS 桌面应用 `magpie.app`。一旦部署到无桌面环境的 Linux 服务器，模型网关、额度追踪与多供应商切换将直接失效。

本次夯实分四条主线同步推进：

1. **内置轻量模型网关（Lite Magpie）**：在 `services/control` 内置统一的模型网关与额度/用量采集层，支持多供应商配置、按角色路由、限流/冷却与可选主备切换、余额/额度主动探测 + 响应头限流被动捕获 + 本地窗口/月度预算追踪。Mac 本地仍可把外置 `magpie.app` 当作一个可选供应商接入；服务器部署时零依赖 `magpie.app` 即可独立运行。
2. **开源依赖统一注册表 + 基线快照（方案 1，为未来方案 2 外置维护 Agent 预留标准基线）**：统一收纳管理全部 17 项依赖，提供实时体检、白名单安全启停/重启/日志查看、路径自定义覆写（`~/.config/reinlab/deps.json`），以及机器可读的「稳定基线快照」（`GET /v1/infra/baseline`）供未来外置升级维护 Agent 跑回归与兼容性评估。**本期不做**页面内盲跑自动编译/升级（`git pull && make` / `brew upgrade`）。
3. **本机散落开源目录收纳**：约定标准外部依赖根目录 `~/.local/share/reinlab/vendor/`（Linux/macOS 通用，符合 XDG 规范），将 `OpenMAIC`（原 `~/Documents/Codex/2026-09-26/new-chat/outputs/OpenMAIC`）与 `kimodo.cpp`（原主仓 `experiments/kimodo.cpp`）等大体积开源依赖统一收纳进标准目录，并确保所有脚本与后端按 `deps.json → 环境变量 → 标准 vendor 目录 → 兼容旧路径` 顺序解析。
4. **设置总控五分区 UI**：沿用莱茵视觉（`.ibx` 档案夹体系），将设置页升级为左侧 5 分区导航 + 右侧工作区，同时支持弹窗模式与 `?preview=settings` 独立视图。

---

## 二、功能范围与硬约束

### 2.1 内置轻量模型网关（Lite Magpie）

#### 供应商与模型池
- 复用并扩展现有 `settings_provider`（AES-256-GCM 加密存 key，key 只进不出）、`settings_model_price`、`settings_default_model`、`settings_role_model`：
  - 新增供应商级配置字段（独立表或扩展列，保持向后兼容）：
    - `enabled`（开关）、`priority`（主备优先级）、`fallback_provider_id`（可选故障/限流回退供应商）
    - `quota_config`（JSONB）：
      - `probeKind`: `'none' | 'deepseek' | 'openrouter' | 'moonshot' | 'siliconflow' | 'openai_usage' | 'external_magpie'`
      - `monthlyBudgetCny?: number | null`（本地月度预算提示上限）
      - `dailyTokenLimit?: number | null`（本地日 token 上限）
      - `rolling5hTokenLimit?: number | null`（5 小时滚动窗口上限，对齐 Magpie 体验）
    - `extra_headers_enc`（可选自定义头，不回传明文）
  - 保留 `local_env` 只读供应商，并把本机 `magpie.app`（`:3425`）抽象为可开关的 `source: "external_magpie"` 供应商。
  - **修复现有 bug**：
    - `testProvider` / `fetchProviderModels` 正确处理 `external_magpie`（无须 API key 也能直接测通和拉模型列表）；
    - `patchProvider` 允许为 `magpie` / `local_env` 供应商保存单价与额度配置；
    - 补齐角色清单 `ROLES`：新增 `curriculum`（课程主讲 / 课程出题考官）与 `engineering`（工程助手），让所有工作台统一走设置中心。

#### 统一网关调用出口与服务器可部署性
- 提供进程内统一网关服务 `ModelGatewayService`（及本机/容器可访问的 OpenAI 兼容转发能力），让以下所有路径统一经由网关：
  - DSH 内核代理（复用现有 `openai-proxy.ts` / `messages-proxy.ts`）；
  - 研究台轻量 JSON 调用（`research/magpie.ts`）：不再硬编码死连 `127.0.0.1:3425`，优先读账户/系统配置的网关路由（本机默认可选 `magpie/deepseek-v4.1-flash`，服务器无 Magpie 时自动路由到用户配置的默认供应商）；
  - 课程台模型服务（`curriculum/models.ts`）：优先接入网关配置的供应商与角色模型，保留现有单会话预算保护。
- **限流与额度采集（3 维合一）**：
  1. **主动余额/额度探针**（`POST /v1/settings/providers/:id/quota` & 缓存 `GET /v1/settings/gateway/status`）：支持 DeepSeek (`/user/balance`)、OpenRouter (`/api/v1/credits`)、Moonshot (`/v1/users/me/balance`)、SiliconFlow (`/v1/user/info`) 以及本机外置 Magpie（只读 `~/.config/magpie/quotas.json` 摘要，不读任何 token/key）。
  2. **被动响应头捕获**：每次经网关/代理转发时，从上游 HTTP 响应头捕获 `x-ratelimit-remaining-requests`、`x-ratelimit-remaining-tokens`、`x-ratelimit-reset-*`、`retry-after` 与 `429` 冷却截止时间，写入内存 + 数据库快照表 `provider_runtime_state`。
  3. **真实用量账本聚合**：统一汇总 `usage_record`，计算每个供应商的 **5 小时滚动消耗 / 今日消耗 / 本月消耗（Token + 费用 + 未知用量调用次数）**，用量未知始终标记为未知，**绝不记 0**。

---

### 2.2 开源依赖统一注册表与基线管理（方案 1）

#### 目录标准与路径覆写
- 标准外部开源依赖根目录：`~/.local/share/reinlab/vendor/`（可通过 `REINLAB_VENDOR_ROOT` 覆写）。
- 用户/服务器路径覆写文件：`~/.config/reinlab/deps.json`（只存非敏感路径/端口/开关，权限 `0600`，绝不存 API Key）。
- 路径解析优先级统一为：**`deps.json` 覆写 > 环境变量 > `~/.local/share/reinlab/vendor/<id>` > 历史遗留路径回落**。

#### 统一注册表覆盖的 4 层 17 项组件
1. **核心底座（`core`）**：Colima/Docker (`reinlab` profile)、Supabase Local (`:54321–54324`)、账户执行容器镜像 (`reinlab-account:local`，含内容哈希漂移检测)、项目 Node 22 工具链。
2. **网关与接入（`gateway`）**：内置模型网关 (ReinLab Lite Magpie)、外置 Magpie 桌面网关 (`:3425`，可选)、ReinLab Research MCP Server (`tooling/mcp-research/server.mjs`)。
3. **开源子项目与引擎（`oss_engines`）**：OpenMAIC (`THU-MAIC/OpenMAIC` + PG16 `:55433`)、`kimodo.cpp` (`localai-org/kimodo.cpp` + GGUF 权重校验)、Mesh2Motion (CC0 资产缓存)、CV Python 环境 (`cv-venv`)、Blender (`Blender.app` / CLI)。
4. **传感与媒体工具（`sensing`）**：专用 Chrome CDP (`:9223`)、`opencli` (`@jackwener/opencli` + Bridge 状态)、`ffmpeg`/`ffprobe`、`yt-dlp`、`gallery-dl`、`pdftotext`。

#### 探针、安全动作与稳定基线快照
- **统一探针复用**：直接复用现有 `probeBlender`、`kimodoRunner.status()`、`detectLinkReaderStatus()`、`openmaic.health()`、`discoverMagpieProvider()` 等实现，不重复造轮子；结果短缓存（默认 30s），支持单组件/全部强制重检。
- **白名单生命周期动作**（绝不开放任意命令执行）：
  - `openmaic`：`start` / `stop` / `restart` / `recheck` / `logs`（同时管 PG16 `:55433` 与 Next `:3000`）
  - `chrome_cdp`：`start` / `stop` / `restart` / `recheck`（调用无弹窗 9223 Profile）
  - `account_image`：`recheck` / `rebuild`（异步构建并可看构建日志，仅当 `reinlab.content` 哈希漂移或用户手动触发）
  - `kimodo`：`recheck` / `stop`（释放常驻 worker 内存）
  - 其余只读工具（`blender`、`mesh2motion`、`cv_venv`、`opencli`、`ffmpeg`、`yt_dlp`、`gallery_dl`、`pdftotext`、`colima_docker`、`supabase`、`magpie_external`、`mcp_research`）：`recheck` + 可选日志查看 + 展示明确的安装/修复命令与上游仓库地址。
- **稳定基线快照（为未来外置维护 Agent 铺路）**：
  - `GET /v1/infra/baseline` 导出结构化 JSON 基线清单：包含每个依赖的 `id`、`repoUrl`、`pinnedRef`（git commit / semver / image digest）、`detectedVersion`、`resolvedPath`、`status`、`workbenches[]`、`smokeCheckHint`（如对应哪组 vitest / health endpoint），供外置升级维护 Agent 做变更前后兼容性比对。

---

### 2.3 外部集成、密钥状态、花费汇总与存储环境

1. **外部集成与密钥（只读脱敏 + 连通性检测）**：
   - 扫描 `~/.config/reinlab/local.env` 中外围服务 Key 的配置状态（`AMAP_KEY` 高德地图、`ARK_API_KEY` 火山方舟、`TOS_ACCESS_KEY/TOS_SECRET_KEY/TOS_BUCKET/TOS_REGION` 对象存储、`HF_TOKEN` 云端 3D 测绘、`REINLAB_SECRETS_KEY` 密钥主密钥）：**绝不回传明文，只显示 `已配置/未配置` + 末 4 位 hint + 写入 `local.env` 提示**，并提供高德 / 火山方舟一键连通性探测。
   - **Chrome CDP (9223) 与 opencli 面板**：展示当前运行状态、Profile 路径、一键启动无弹窗 Chrome 窗口供登录小红书/B站、`opencli doctor` 实时结果。
   - **MCP Server 面板**：展示 `tooling/mcp-research/server.mjs` 状态、专属账号状态，以及一键复制 Codex / Claude Code / Antigravity 的标准 MCP JSON 配置片段。
2. **花费与用量总览（`GET /v1/settings/usage/summary`）**：
   - 查询 `usage_record`（只读聚合），支持时间范围（`24h` / `7d` / `30d` / `all`）与分组维度（`provider` / `model` / `bench` / `purpose` / `dossier`）。
   - 返回：`totalCostCny`、`totalCalls`、`unknownCalls`（用量未知调用独立计数，不记 0）、`totalInputTokens`、`totalOutputTokens`、`totalCacheReadTokens` 及明细行。
3. **存储与环境总览（`GET /v1/infra/storage`）**：
   - 展示当前激活工作目录、运行模式（`local_mac` / `headless_server`）、数据库端口与账号概览。
   - 统计关键目录磁盘占用：`vendor/`（OpenMAIC、kimodo.cpp、cv-venv）、`creative-vault`、`evidence`、`junk`（研究废料留档目录）、`chrome-profile`、`papers` 等。
   - 提供安全清理动作（仅限白名单临时缓存如已完成任务的 temp/preview 缓存，**默认绝不自动删 `junk` 或用户资产**，只支持查看路径与手动确认清理缓存）。

---

### 2.4 设置总控前端 UI（5 分区莱茵视觉）

将 `SettingsPanel.tsx` 升级为统一总控台（支持顶栏弹窗 + `?preview=settings` 独立页面）：
- 左侧固定索引栏（5 项 + 全局状态角标）：
  - `01 · 模型与网关`（默认模型、全工作台角色分配、供应商池 + 额度/限流条 + 主备回退 + 增改删测通拉模型）
  - `02 · 依赖与服务`（4 层 17 项开源依赖卡片、状态灯、版本/路径/磁盘占用、一键全部体检、路径覆写弹窗、安全启停与日志抽屉、导出基线 JSON）
  - `03 · 集成与密钥`（第三方服务密钥状态与测通、Chrome 9223 & opencli 登录引导、Research MCP 一键配置复制）
  - `04 · 花费与用量`（时间窗切换、总额/未知用量醒目提示、按供应商/模型/工作台/档案分组表）
  - `05 · 存储与环境`（运行环境概览、vendor/state/vault/junk 空间分布条、安全缓存清理）
- 严守莱茵视觉（`--rh-paper` / `--rh-ink` / `--rh-accent` / 等宽标号 / 细线表格），信息紧凑清晰，不堆砌花哨仪表盘。

---

## 三、安全与工程底线

1. **零密钥泄漏**：`local.env` 和 `settings_provider.api_key_enc` 中的任何明文 key 绝不出现在任何 HTTP 响应、日志、事件流、报错信息或 `deps.json` 中。
2. **零任意命令注入**：所有服务启停、探测、日志读取全部使用固定参数白名单 + `execFile`（禁用 `shell: true`），日志输出自动做敏感串脱敏并限制行数。
3. **服务器部署零 Mac 假设**：Linux/Docker 服务器环境下，没有 `/Applications/magpie.app`、没有 `/Applications/Google Chrome.app`、没有 `colima` 时，对应组件必须干净返回 `not_applicable` / `missing` 而绝不报错崩溃，且内置模型网关完全独立可用。
4. **真实验证**：必须在本机真实控制面 + 真实浏览器 + 真实收纳后的 OpenMAIC / kimodo.cpp / Magpie / Chrome CDP 上跑通端到端验收；不写审计类测试文件。

---

## 四、验收标准

1. **内置网关与额度**：
   - 在无外置 Magpie（设 `REINLAB_DISABLE_MAGPIE=1` 模拟服务器部署）时，配置供应商后默认模型、角色模型、研究台 `magpieChatJson` 与课程台模型调用均能经内置网关正常工作；
   - `testProvider` 对 `magpie` 与账号自配供应商均能返回真实延迟与结果；
   - 响应头限流与 `usage_record` 的 5h/日/月消耗统计准确，未知价格调用记入 `unknownCalls` 而非 `0`。
2. **依赖总控与基线**：
   - `GET /v1/infra/dependencies` 返回全部 17 项准确状态、版本、路径与占用；
   - `PUT /v1/infra/dependencies/:id/config` 修改路径后实时生效并持久化到 `~/.config/reinlab/deps.json`；
   - `POST /v1/infra/dependencies/chrome_cdp/action`（`start`/`recheck`）与 `openmaic`（`restart`/`logs`）在真机上跑通；
   - `GET /v1/infra/baseline` 导出完整稳定的 JSON 基线清单。
3. **目录收纳**：
   - `OpenMAIC` 与 `kimodo.cpp` 成功收纳至 `~/.local/share/reinlab/vendor/`，原目录不再污染 `ReinLab/experiments/` 与 `~/Documents/Codex/...`；OpenMAIC `:3000` 与 Kimodo 探测均显示 `ready`。
4. **五分区设置页**：
   - 在真实浏览器里走通全部 5 个分区（切换标签、测通供应商、查看额度与花费汇总、全部体检、查看日志、编辑路径、复制 MCP 配置、导出基线），无控制台报错、无 500、布局符合莱茵视觉。

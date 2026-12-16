# 课程台 V3（`CURR`）× 群研实测问题总结（2026-12-02）

## 一、已定产品方向（四步闭环 · 权威底座 · 宽学严考）

1. **01 澄清与检索契约**：真实对话澄清学习目标、基础与约束 → 产出结构化「检索契约」（目标名校金库、材料类型、检索式）。
2. **02 路由 ReinLab 群研 → 权威材料收紧池**：直接交由 ReinLab 现有群研（`:3001`）广搜名校 Syllabus、经典教材、课程视频、GitHub 仓/语料 → 规范化回传 `syllabi[]` + `materials[]`（严格保留真实 URL，0 编造，支持用户上传本地 PDF/TXT 副本）。
3. **03 专属技能地图**：基于收紧后的材料池与 Syllabus 聚合递进单元（`U1..U5`），绑定对应材料，前置未过严格验收不解锁后续。
4. **04 单元深度学习与严格验收**：每单元剖开为 **12 节 OpenMAIC 系列微课**（本地 OpenMAIC `:3000` 后台生成 + `NativeCourse` 播放与进度落库）+ **DeepTutor 式基于单元材料的伴学** + **独立无历史 Critic 严格按 Rubric 判分（≥80% 才点亮解锁下一单元）**。

---

## 二、两轮真实群研实测结果（Demo `demos/curriculum-v3/`）

| 主题 | 群研规模 | 真实产出 | 规范化结果 | 编造链接 | 技能地图 |
|---|---|---|---|---|---|
| 数理统计与概率论 | 6 队员 · 31 结论 · 75 证据 | Berkeley/Stanford/MIT/CMU/Harvard 课程页 + Durrett 公开 PDF + 录像/缺口核实 | 7 Syllabus · 20 材料 | 0 | 5 节点 |
| 古苏美尔语 | 7 队员 · 42 结论 · 123 证据 | 10 所名校核实 + Jagersma/Thomsen + ETCSL/ePSD2/ORACC | 8 Syllabus · 16 材料 | 0 | 5 节点 |

**结论**：路由到 ReinLab 现有群研的路线完全跑通，产出质量达到名校研究生导师级选课与书单调研水准。

---

## 三、暴露并已定位的 6 个工程问题（下轮修复 / PRD 46 必解）

1. **群研 `confirmPlan` 抢跑竞态 & Turn 1 被打断（控制面核心问题）**
   - **现象**：发起群研后，`lead` 调完 `research_plan` 立刻把 `run.state` 切为 `awaiting_confirm`，但 Turn 1 的收尾步（`step 2/3`）还要跑 10–15 秒才 `turn/end`；此时若调用 `plan/confirm` 或在 Turn 1 运行中补发消息，会撞崩会话（`负责人的运行时意外退出了`），而 `services/control/src/swarm/service.ts` 里 `confirmPlan` 调 `kernel.submit` 时 `.catch(() => false)` 静默吞错，导致 `run.state` 停在 `running`、0 队员空转直到 `near_limit`。
   - **Demo 侧临时绕法**：查 `/v1/kernel/runs/:id/events` 严格确认最后一条事件为 `turn/end` 才执行补催或 `plan/confirm`（古苏美尔语复跑 0 抢跑、一次拉起 7 队员）。
   - **正式修法**：控制面给跨台委托增加「已澄清直通计划」入口，并在 `confirmPlan` 里可靠排队等 Turn 1 `turn/end` 后再发 kickoff，禁止静默吞掉 `kernel.submit` 失败。

2. **群研耗时偏长、收尾条件对「材料检索」过重**
   - **现象**：控制面 `MIN_ROUNDS = 4`、`MIN_MINUTES = 30`，但课程材料广搜在第 1 轮（75–123 条证据）就已完全够用甚至过剩；两轮实测都是撞 25 分钟兜底计时器在 `round: 1 / reportState: stage` 强收的。
   - **正式修法**：为跨台材料检索委托提供轻量档位（如 1–2 轮、证据覆盖目标院校与材料类目后自动收尾，把等待压到 3–5 分钟），并把材料池分成「核心主干（默认勾选）」和「补充备选（默认折叠）」。

3. **群研终态映射与规范化失败重试**
   - **现象**：`partial` / `unresolved` 属于群研终态，未纳入终态表会导致前端无限轮询；规范化失败时不能丢弃群研 `runId`，需直接提供「重试规范化」按钮（不重跑群研）。

4. **推理模型 `max_tokens` 截断大 JSON**
   - **现象**：`opencode-go/deepseek-v4.1-flash` 的 `max_tokens` 包含 `reasoning_content`；规范化 98–123 条证据时 `8192` 被思考过程吃满截断末尾 `}`，提高到 `24576` 后一次成功。

5. **跨服务调用头与本地网关连通**
   - 调 ReinLab `:3001` 写接口必须同时带 `Origin`、`Idempotency-Key`、`X-ReinLab-CSRF: 1` 与内存态 `rl_session` Cookie。
   - Node `fetch` 直连公网 `opencode.ai` 易受本机代理影响报 `ECONNRESET`；改走本机 **Magpie 网关（`http://127.0.0.1:3425/v1/chat/completions`）** 稳定，且可直接拉出 OpenCode Go / Codex / Gemini 全部模型切换对比。

6. **本地 OpenMAIC 存储断层（正式接 `CURR` 时必解）**
   - `POST /api/generate-classroom` 落盘到文件 `data/classrooms/<id>.json`（`GET /api/classroom?id=<id>`），而 `NativeCourse` 原先读的 `/api/reinlab/courses/:id` 查的是 Postgres `document_stages`。正式接入时由控制面后台轮询完成后落课程快照并提供统一读取与进度落库接口。

---

## 四、当前文件与参考入口

- 独立全真实模型 Demo：`demos/curriculum-v3/`（`server.mjs` + `index.html` + `style.css` + `app.js`，端口 `:4200`，数据在 `.data/`）
- 本机依赖服务：ReinLab 控制面 `:3001`、本地 OpenMAIC `:3000`（`bash tooling/local/openmaic-up.sh`）、Magpie 网关 `:3425`
- 预存未提交文件（勿动勿提交）：`design/GEMINI_WALKTHROUGH_CREATIVE.md`、`tooling/handoff/dsh-model-patch.yml`、`experiments/`

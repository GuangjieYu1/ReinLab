# 54c · Swarm v2 Batch 3.1 底座收口设计（4 项实盘硬伤修复）

> **背景**：探索台、课程台、创作台已完成 Phase B 契约与 Evidence Pack 接入。本批只修群研底座在真实跑盘中暴露的 4 项硬伤，**不改任何业务工作台代码**，**绝不调用付费 DeepSeek 官方 API（`api.deepseek.com`）**，所有宿主侧模型调用一律走本机 Magpie（`http://127.0.0.1:3425` · `deepseek-v4.1-flash`）。

---

## 1. `ContractResult.data` 保底非空（P0，三台命门）

### 现状问题
实盘运行在到达时间或费用上限进入 60s `finishing` 后，Lead 往往只来得及写正文（`research_narrative`），未调用 `research_deliver`，导致 `swarm_delivery.contract_result.data = null`，下游探索/课程/创作台无法直接消费结构化 JSON。

### 改动方案
1. **80% 软水位提前催交（`services/control/src/swarm/driver.ts`、`service.ts`）**：
   - 当 v2 运行因 80% 时长或 80% 费用首次切入 `near_limit` 且 `delivery_draft` 尚无有效 `data` 时，幂等向 `lead` 收件箱发一条指令（key `nudge:deliver:v${planVersion}:r${round}`）：明确告知已达软水位、停止新开检索，**请优先调用 `research_deliver` 提交符合 `deliverySchema` 的结构化结果与 `bindings`，再写最终正文**。
   - `finishPrompt(row)` 中把「先调用 `research_deliver`，再调用 `research_narrative`」写为强制顺序。
2. **冻结前宿主单轮结构化收敛抽取（`services/control/src/swarm/delivery.ts`、`service.ts`、`main.ts`）**：
   - `SwarmDependencies` / `DeliveryRuntime` 新增可选回调 `extractDelivery?: (input: { account: string; runId: string; contract: SwarmContract; claims: unknown[]; evidence: unknown[]; probes: unknown[]; narrative: string | null }) => Promise<{ data: SwarmJson; bindings?: unknown[] } | null>`（单次调用硬超时 30s）。
   - 在 `settleFinishing` 调用 `settleAndFreeze` 之前：若 `driver_version >= 2`、有 `contract`、`delivery_draft.draft.data` 缺失或空对象、且本轮已有可用主张或正文/已过检资产，则调用一次 `extractDelivery`（幂等标记在 `delivery_draft.autoExtracted`，同一 run 最多调用一次）。
   - 抽取返回结果必须经过现有 `buildContractResult(client, cut, version, contract, candidateDraft, matrix, items, { lenient: true })` 严格校验（URL 溯源白名单、Ajv `deliverySchema` 校验、`bindings` 过滤），不放行任何编造链接；校验通过或部分可用即写入 `swarm_run.delivery_draft` 后再 `settleAndFreeze`。若本机 Magpie 离线或超时，平滑降级继续冻结不阻塞终态。
3. **本机 Magpie 接线（`services/control/src/main.ts`）**：
   - 新增轻量 Magpie 客户端助手（默认 `REINLAB_MAGPIE_BASE_URL ?? "http://127.0.0.1:3425"`，模型 `config.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash"`，调用 `/v1/chat/completions`，**绝不回落到 `https://api.deepseek.com`**），同时注入 `SwarmService` 的 `extractDelivery` 与 `extractCandidates`。

---

## 2. 本机 Chrome 登录态读任意站点 + 解除缓存串台（P0）

### 现状问题
1. `bus.ts` 中 `webFetch` 和 `readLink` 默认共用 `readProfile = "default"`；裸 `web_fetch` 拿到的 `CAPTCHA` / 登录跳转页会存入 `swarm_document`，随后 `sense_read_link` 直接命中该缓存短路返回旧 `CAPTCHA`，根本不调 Chrome。
2. `links.ts:readExploreLink` 只对 `小红书 / 抖音 / Instagram / 大众点评` 4 个站启用本机 Chrome CDP（`9222` / `DevToolsActivePort`），贝壳/链家/知乎/雪球等站点全部走不带 Cookie 的裸 `fetch`。

### 改动方案
1. **缓存隔离与空壳不短路（`services/control/src/sensing/bus.ts`）**：
   - `webFetch` 默认 `readProfile` 改为 `"web_fetch"`，`readLink` 默认 `readProfile` 改为 `"read_link"`（调用方显式传 `readProfile` 时仍尊重入参）。
   - 新增 `isBlockedShellDocument(doc)`：检测 `title` 为 `CAPTCHA / 安全验证 / 请登录 / 登录`，或 `pageType === "paywall"`，或 `finalUrl` 命中登录/验证跳转特征（`/login|clogin|signin|passport|captcha|verify|hip\.ke\.com/i`）。当 `readLink` 命中被拦空壳缓存且本机 Chrome CDP 可用时，允许穿透重抓一次（仍受单域配额约束）。
2. **通用站点登录墙自动回落本机真实 Chrome CDP（`services/control/src/sensing/links.ts`）**：
   - 第 1–4 档（B站、OpenCLI、gallery-dl、4 个强登录社媒站）逻辑保持不变。
   - 第 5 档（其余任意公网站点）：裸 `fetch` 完成后，若遇到 **HTTP `401`/`403`**、或 **重定向链/最终 URL 落入登录页**（`/login|clogin|signin|passport|accounts\/login/i`）、或 **正文命中登录提示**（且未命中纯人机验证码强制阻断）：检测 `detectRealChromeCdp()`，若本机 Chrome 远程调试在线，自动走一次 `tryReadWithRealChromeCdp(url, platform, saveImages, maxImages)` 复用用户已登录态。
   - **安全底线**：若连本机 Chrome 打开后仍遭遇 CAPTCHA / 滑块验证（`captchaBlocked: true`），立刻停止并返回明确错误，绝不尝试绕过。

---

## 3. 零费用公网搜索与抓取兜底（P0，彻底告别 DeepSeek 402）

### 现状问题
`main.ts` 将 `web_search` / `web_fetch` 硬编码指向付费 `https://api.deepseek.com`，余额不足时全部返回 `402 Insufficient Balance`，导致队员被迫盲跑 `bash + curl`。

### 改动方案
1. **新增零费用宿主公网搜索与抓取模块（`services/control/src/model/public-web-search.ts`）**：
   - `publicWebSearch(query, options)`：
     - 主源：抓取 `https://www.bing.com/search?q=<encoded>&count=10` 解析 `<li class="b_algo">` 的 `title`、`url`（自动解包 Bing `bing.com/ck/a?...&u=a1<base64>` 跳转链接还原真实目标 URL）、`snippet`；
     - 备源：当 Bing 返回 0 条、超时或非 200 时自动切换 `https://search.brave.com/search?q=<encoded>` 解析 `data-type="web"` 结果；
     - 统一返回 `{ results: Array<{ title: string; url: string; snippet: string }>, provider: "bing" | "brave" }`，零 API Key、零费用。
   - `publicWebFetch(url, options)`：直接调用 `readExploreLink({ url, saveImages: false })`（自带逐跳 SSRF 校验、HTML→Markdown 清洗与 Chrome CDP 登录态回落），若遇到 `application/pdf` 则提取页文本返回，统一输出 `{ url, title, content, status, mimeType, provider: "direct" }`。
2. **接入 `services/control/src/model/web-tools-proxy.ts` 与 `main.ts`**：
   - `WebToolsProxyDependencies` 新增可选 `fallbackSearch`、`fallbackFetch` 与 `preferFreeFallback?: boolean`。
   - `main.ts` 默认设置 `preferFreeFallback: config.REINLAB_USE_DEEPSEEK_WEB_API !== "1"`：默认完全走零费用 `publicWebSearch` / `publicWebFetch`（`feeCny = 0`，不调 `api.deepseek.com`，不扣费，但照常记录 `swarm_source_hit` 与收据）；若用户未来显式开启 `REINLAB_USE_DEEPSEEK_WEB_API=1`，当上游返回 `402`/`401`/`403`/`5xx` 或网络错误时，仍自动无缝回落到零费用通道，彻底杜绝 402 瘫痪。
   - 若所有搜索源均失败，返回明确 `WEB_SEARCH_UNAVAILABLE` 错误。

---

## 4. `sense_doc_section` / `sense_doc_grep` 原生支持 `direct_pdf` 文本页（P1）

### 现状问题
`probeDirectPdf` 已用 `pdftotext`/JS 提取了每页文本和 `toc`，但没有写入 `swarm_document`，导致 Verifier 核对 PDF 时无 `docId` 可调 `sense_doc_section`/`sense_doc_grep`，只能退回 `bash pdftotext` 而无法获得合法核验回执。

### 改动方案
1. **PDF 自动建档为可精读 `swarm_document`（`services/control/src/sensing/preflight.ts`）**：
   - `probeDirectPdf` 成功提取非空页面文本后，拼装带页码标题的 Markdown（每页 `## 第 <page> 页\n\n<text>`）与对应页码 `toc`，调用 `storeDocument({ account, runId, url: sourceUrl, urlKey: finalUrl, finalUrl, readProfile: "direct_pdf", title, markdown, toc, pageType: "primary_asset", httpStatus, mimeType: "application/pdf", assetHash: primary.hash })`。
   - 将 `docId: storedPdfDoc.id` 写入返回的 `evidence.docId` 和 `measurements.docId`。
2. **探针与抓取关联 `docId`（`services/control/src/sensing/bus.ts`）**：
   - `probeAsset` 在写入 `swarm_probe` / `swarm_receipt` 时，若 `result.evidence.docId`（或 `measurements.docId`）存在，将其写入 `doc_id` 字段并在返回值透出 `docId`，方便队员与 Verifier 直接 `sense_doc_section(docId)` / `sense_doc_grep(docId)`。
   - `webFetch` 遇到 PDF 内容（`mimeType === "application/pdf"` 或 `%PDF-`）时，同样按页文本落库 `swarm_document`，保证任何入口抓到的 PDF 都能原生分段阅读与 grep 并签发合法回执。

---

## 5. 验收标准
1. `tsc -b`、`vite build` 0 错误；
2. 新增/更新单元测试覆盖全部 4 项（不写冗余审计测试，直接补进既有测试文件或 1 个聚焦的 `swarm-batch3-1.test.ts`）：
   - `near_limit` 催交 `research_deliver` + 冻结前 `extractDelivery` 将 `null` draft 补成合法非空 `ContractResult.data`（且过滤未溯源 URL）；
   - `web_fetch` 存下的 `CAPTCHA` 壳不短路 `read_link`，通用站点裸 `fetch` 遇登录跳转且 Chrome CDP 在线时自动走 CDP（遇 CAPTCHA 不绕过）；
   - `publicWebSearch` 解析 Bing（含 `ck/a` base64 还原）与 Brave 备源、`web-tools-proxy` 默认零费用且在付费源 402 时自动回落；
   - `probeDirectPdf` 落库 `swarm_document` 返回 `docId`，随后 `readDocumentSection` / `grepDocument` 正常命中 PDF 页文本并产出合法回执。
3. 现有 4 个核心测试文件（`swarm-api.test.ts`、`swarm-blackboard.test.ts`、`kernel-tools.test.ts`、`swarm-plugin-inbox.test.ts`、`web-tools-proxy.test.ts`）全部通过。

#!/usr/bin/env node
// ReinLab Research MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
// 将 ReinLab 群研 v2 底座暴露为通用 MCP 服务，供 Codex (6.3 Astra) / Antigravity / 任意上游调用：
// - reinlab_create_contract   : 按自然语言诉求生成并通过校验的专属自定义 SwarmContract v2
// - reinlab_research_dispatch : 提交任意 SwarmContract v2 启动全自动多智能体研究/审查/补缺
// - reinlab_audit_claims      : 专供 6.3 Astra 独立审查草稿论断与链接的 audit 快捷入口
// - reinlab_research_status   : 低噪声查询分路进度、GapMatrix 与花费
// - reinlab_research_result   : 拉取冻结后的 ContractResult（含 JSON Pointer 溯源）与 Evidence Pack
// - reinlab_smart_search      : 零费用公网检索 + 专用 9223 Chrome 无弹窗/PDF/网页直读（秒级，不建队）

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "0.2.0";
const DEFAULT_CONTROL_URL = (process.env.REINLAB_CONTROL_URL ?? "http://127.0.0.1:3012").replace(/\/+$/, "");
const DEFAULT_RUNTIME_ENV =
  process.env.REINLAB_RUNTIME_CONFIG_FILE ??
  path.join(os.homedir(), ".local/state/reinlab/803a04fcd69a/runtime.env");
const LOCAL_SECRETS_ENV = path.join(os.homedir(), ".config/reinlab/local.env");
const MCP_ACCOUNT_ENV = path.join(os.homedir(), ".local/state/reinlab/mcp-research-account.env");

const TERMINAL_STATES = new Set(["done", "partial", "unresolved", "cancelled", "failed"]);

function parseEnvFile(filePath) {
  const out = {};
  if (!filePath || !fs.existsSync(filePath)) return out;
  const text = fs.readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  return out;
}

let cachedCookie = null;
let cachedControlUrl = null;

async function resolveControlUrl() {
  if (cachedControlUrl) return cachedControlUrl;
  const candidates = [
    process.env.REINLAB_CONTROL_URL,
    DEFAULT_CONTROL_URL,
    "http://127.0.0.1:3012",
    "http://127.0.0.1:3001",
  ]
    .filter(Boolean)
    .map((u) => String(u).replace(/\/+$/, ""))
    .filter((u, idx, arr) => arr.indexOf(u) === idx);

  for (const url of candidates) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        cachedControlUrl = url;
        return url;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `ReinLab 控制面未在线（已探测：${candidates.join(", ")}）。请先启动 ReinLab 控制面，或通过 REINLAB_CONTROL_URL 指定地址。`,
  );
}

async function ensureMcpCredentials() {
  const secrets = parseEnvFile(LOCAL_SECRETS_ENV);
  if (secrets.REINLAB_MCP_EMAIL && secrets.REINLAB_MCP_PASSWORD) {
    return { email: secrets.REINLAB_MCP_EMAIL, password: secrets.REINLAB_MCP_PASSWORD };
  }
  const existing = parseEnvFile(MCP_ACCOUNT_ENV);
  if (existing.MCP_EMAIL && existing.MCP_PASSWORD) {
    return { email: existing.MCP_EMAIL, password: existing.MCP_PASSWORD };
  }
  const runtime = parseEnvFile(DEFAULT_RUNTIME_ENV);
  if (!runtime.SUPABASE_URL || !runtime.SUPABASE_ANON_KEY) {
    throw new Error(
      `未找到本地认证配置（${DEFAULT_RUNTIME_ENV}），也未在 ${LOCAL_SECRETS_ENV} 配置 REINLAB_MCP_EMAIL/REINLAB_MCP_PASSWORD。`,
    );
  }
  const email = `mcp-research-${crypto.randomUUID().slice(0, 8)}@reinlab.local`;
  const password = `RlMcp!${crypto.randomBytes(12).toString("hex")}`;
  const res = await fetch(`${runtime.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/signup`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: runtime.SUPABASE_ANON_KEY,
    },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`初始化本地 MCP 账号失败（HTTP ${res.status}）。`);
  }
  fs.mkdirSync(path.dirname(MCP_ACCOUNT_ENV), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    MCP_ACCOUNT_ENV,
    `MCP_EMAIL=${email}\nMCP_PASSWORD=${password}\n`,
    { mode: 0o600 },
  );
  return { email, password };
}

async function loginCookie(forceRefresh = false) {
  if (cachedCookie && !forceRefresh) return cachedCookie;
  const baseUrl = await resolveControlUrl();
  const creds = await ensureMcpCredentials();
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
    },
    body: JSON.stringify({ email: creds.email, password: creds.password }),
    signal: AbortSignal.timeout(10_000),
  });
  const setCookie = res.headers.get("set-cookie");
  const cookie = setCookie ? setCookie.split(";")[0] : null;
  if (!res.ok || !cookie) {
    const errText = await res.text().catch(() => "");
    throw new Error(`ReinLab 登录失败（HTTP ${res.status}）：${errText.slice(0, 200)}`);
  }
  cachedCookie = cookie;
  return cookie;
}

async function apiRequest(method, apiPath, body, { idempotent = false, timeoutMs = 120_000 } = {}) {
  const baseUrl = await resolveControlUrl();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cookie = await loginCookie(attempt > 0);
    const headers = {
      cookie,
      origin: baseUrl,
      "x-reinlab-csrf": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(idempotent ? { "Idempotency-Key": `mcp-${crypto.randomUUID()}` } : {}),
    };
    const res = await fetch(`${baseUrl}${apiPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 && attempt === 0) {
      cachedCookie = null;
      continue;
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 4000) };
    }
    if (!res.ok) {
      const msg = json?.message || json?.code || `HTTP ${res.status}`;
      throw new Error(`${method} ${apiPath} 失败（${res.status}）：${msg}`);
    }
    return json;
  }
  throw new Error(`${method} ${apiPath} 认证重试失败。`);
}

async function waitRunTerminal(runId, maxWaitSec = 600) {
  const deadline = Date.now() + Math.max(30, Math.min(1800, maxWaitSec)) * 1000;
  let lastSnap = null;
  while (Date.now() < deadline) {
    lastSnap = await apiRequest("GET", `/v1/swarm/runs/${runId}`, undefined, { timeoutMs: 20_000 });
    const state = lastSnap?.run?.state;
    if (TERMINAL_STATES.has(state)) {
      const rep = await apiRequest("GET", `/v1/swarm/runs/${runId}/report`, undefined, {
        timeoutMs: 20_000,
      }).catch(() => null);
      if (rep?.archiveState === "published" || Date.now() + 15_000 >= deadline) {
        return { snap: lastSnap, report: rep };
      }
    }
    await new Promise((r) => setTimeout(r, 8000));
  }
  const rep = await apiRequest("GET", `/v1/swarm/runs/${runId}/report`, undefined, {
    timeoutMs: 20_000,
  }).catch(() => null);
  return { snap: lastSnap, report: rep, timedOut: true };
}

function summarizeStatus(snap) {
  const run = snap?.run ?? {};
  return {
    runId: run.id ?? run.runId ?? null,
    dossierId: run.dossierId ?? null,
    state: run.state ?? null,
    phase: run.phase ?? null,
    round: run.round ?? null,
    endReason: run.endReason ?? null,
    stateReason: run.stateReason ?? null,
    used: run.used ?? null,
    claimsCount: Array.isArray(snap?.claims) ? snap.claims.length : 0,
    evidenceCount: Array.isArray(snap?.evidence) ? snap.evidence.length : 0,
    lanes: (snap?.lanes ?? []).map((l) => ({
      id: l.id,
      targetId: l.targetId ?? null,
      state: l.state,
      met: l.met,
      total: l.total,
      latestReason: l.latestReason ?? null,
    })),
    gapMatrix: snap?.gapMatrix ?? null,
  };
}

async function fetchFullResult(runId, { readItemId = null } = {}) {
  const [snap, report] = await Promise.all([
    apiRequest("GET", `/v1/swarm/runs/${runId}`),
    apiRequest("GET", `/v1/swarm/runs/${runId}/report`).catch(() => null),
  ]);
  const ver = report?.contractResult?.version ?? report?.version ?? 1;
  const pack = await apiRequest("GET", `/v1/swarm/runs/${runId}/evidence-packs/${ver}`).catch(
    () => null,
  );
  let itemContent = null;
  if (readItemId && pack) {
    const baseUrl = await resolveControlUrl();
    const cookie = await loginCookie();
    const res = await fetch(
      `${baseUrl}/v1/swarm/runs/${runId}/evidence-packs/${ver}/items/${encodeURIComponent(readItemId)}`,
      { headers: { cookie }, signal: AbortSignal.timeout(30_000) },
    );
    if (res.ok) {
      const ctype = res.headers.get("content-type") ?? "";
      if (/text|json|markdown|xml/i.test(ctype)) {
        itemContent = (await res.text()).slice(0, 30_000);
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        itemContent = { binary: true, contentType: ctype, bytes: buf.length };
      }
    }
  }
  return {
    status: summarizeStatus(snap),
    archiveState: report?.archiveState ?? null,
    contractResult: report?.contractResult ?? null,
    narrative:
      typeof report?.narrative === "string"
        ? report.narrative.slice(0, 24_000)
        : typeof snap?.run?.narrative === "string"
          ? snap.run.narrative.slice(0, 24_000)
          : null,
    evidencePack: pack
      ? {
          version: ver,
          itemsCount: Array.isArray(pack.items) ? pack.items.length : 0,
          items: (pack.items ?? []).map((it) => ({
            itemId: it.itemId,
            kind: it.kind,
            targetId: it.targetId ?? null,
            mime: it.mime,
            bytes: it.bytes,
            sourceUrl: it.sourceUrl ?? null,
            finalUrl: it.finalUrl ?? null,
            measurements: it.measurements ?? {},
            downloadUrl: it.downloadUrl ?? null,
          })),
        }
      : null,
    ...(readItemId ? { itemContent } : {}),
  };
}

const tools = [
  {
    name: "reinlab_create_contract",
    description:
      "按自然语言诉求创建专属自定义 SwarmContract v2 JSON（含定制 coverageDimensions、assetRequirements、targets 与 deliverySchema），经宿主 validateSwarmContract 严格校验。可选 dispatch=true 直接启动群研。",
    inputSchema: {
      type: "object",
      properties: {
        objective: { type: "string", description: "你想研究、审查或检索的核心目标与范围说明" },
        mode: {
          type: "string",
          enum: ["discovery", "audit", "supplement"],
          description: "discovery（开放深研）| audit（逐项核查审查）| supplement（定向补缺）",
        },
        interactionPolicy: {
          type: "string",
          enum: ["autonomous", "confirm_plan"],
          description: "默认 autonomous（全自动免澄清直跑）",
        },
        targets: {
          type: "array",
          description: "audit/supplement 模式下要核查或补缺的对象列表",
          items: {
            type: "object",
            properties: {
              targetId: { type: "string" },
              label: { type: "string" },
              context: { type: "object" },
              requiredDimensions: { type: "array", items: { type: "string" } },
            },
            required: ["label"],
          },
        },
        expectedOutput: {
          type: "string",
          description: "期望最终结构化 JSON 包含哪些字段/结构（用于定制 deliverySchema）",
        },
        assetKinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "direct_pdf",
              "git_repo",
              "captioned_video",
              "high_res_image",
              "geo_point",
              "readable_webpage",
            ],
          },
          description: "硬资产机械探针要求（如 direct_pdf / git_repo / geo_point / high_res_image）",
        },
        budget: {
          type: "object",
          properties: {
            rounds: { type: "number" },
            minutes: { type: "number" },
            maxConcurrent: { type: "number" },
            maxCny: { type: "number" },
          },
        },
        dispatch: {
          type: "boolean",
          description: "是否生成后立即派发执行（默认 false，仅返回契约供确认或微调）",
        },
        title: { type: "string", description: "dispatch=true 时档案标题" },
      },
      required: ["objective"],
    },
  },
  {
    name: "reinlab_research_dispatch",
    description:
      "提交任意合法 SwarmContract v2 JSON 启动全自动群研任务（多智能体协作 + 独立 Verifier/Refuter + 机械 Preflight + Evidence Pack 归档）。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "研究档案标题（可选，默认取 contract.question 前 40 字）" },
        contract: { type: "object", description: "符合 SwarmContract v2 规范的 JSON 对象" },
        wait: {
          type: "boolean",
          description: "是否阻塞等待至终态并直接返回结果（默认 false，返回 runId 异步轮询）",
        },
        maxWaitSec: { type: "number", description: "wait=true 时最长等待秒数（默认 600）" },
      },
      required: ["contract"],
    },
  },
  {
    name: "reinlab_audit_claims",
    description:
      "独立事实核查与反驳审查（专供 Codex / 6.3 Astra 审查自身草稿结论、数据口径与引用链接）：逐条核验一手原文，返回 verified/conflicting/inaccurate/insufficient_evidence 与 Evidence Pack。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "被审查稿件或研究主题" },
        claims: {
          type: "array",
          description: "待审查的论断/数据/链接列表（最多 20 条）",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "可选稳定标识（如 c1 / stat_2025）" },
              statement: { type: "string", description: "待核验的具体论断或数字陈述" },
              sourceUrl: { type: "string", description: "草稿里引用的来源链接（如有）" },
              context: { type: "string", description: "上下文或口径前提" },
            },
            required: ["statement"],
          },
        },
        budget: {
          type: "object",
          properties: {
            rounds: { type: "number" },
            minutes: { type: "number" },
            maxConcurrent: { type: "number" },
            maxCny: { type: "number" },
          },
        },
        wait: { type: "boolean", description: "是否等待审查完成并直接返回结构化审查结论（默认 false）" },
        maxWaitSec: { type: "number", description: "wait=true 时最长等待秒数（默认 480）" },
      },
      required: ["topic", "claims"],
    },
  },
  {
    name: "reinlab_research_status",
    description: "查询指定群研 runId 的实时分路进度（lanes）、GapMatrix 缺口达成率、状态与花费。",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "dispatch / audit 返回的 runId" },
      },
      required: ["runId"],
    },
  },
  {
    name: "reinlab_research_result",
    description:
      "拉取指定群研 runId 的冻结结构化交付（contractResult.data + JSON Pointer bindings + gapMatrix）、正文报告与 Evidence Pack 清单；可指定 readItemId 读取单条文本/JSON 证据原件。",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "dispatch / audit 返回的 runId" },
        readItemId: { type: "string", description: "可选：读取 Evidence Pack 中指定 itemId 的文本原件" },
      },
      required: ["runId"],
    },
  },
  {
    name: "reinlab_smart_search",
    description:
      "轻量级智能搜索（秒级、零费用、不建队）：直接调用 ReinLab 零费用公网检索 + 专用 9223 无弹窗 Chrome / PDF / 网页直读。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词（中英文均可）" },
        maxResults: { type: "number", description: "返回搜索条数（1-12，默认 8）" },
        fetchTopN: { type: "number", description: "顺带深读前 N 条结果正文（0-4，默认 0）" },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "可选：直接深读指定 URL 列表（最多 4 条，支持登录态社媒与公开页）",
        },
      },
    },
  },
];

async function dispatchContract(contract, title, { wait = false, maxWaitSec = 600 } = {}) {
  const dossierTitle = (title || String(contract?.question ?? "MCP 群研任务")).trim().slice(0, 60);
  const dossier = await apiRequest(
    "POST",
    "/v1/dossiers",
    { bench: "research", title: dossierTitle },
    { idempotent: true },
  );
  const dossierId = dossier.id;
  const started = await apiRequest(
    "POST",
    `/v1/swarm/dossiers/${dossierId}/runs`,
    { question: contract.question, contract },
    { idempotent: true },
  );
  const runId = started.run?.id ?? started.runId;
  if (wait && runId) {
    await waitRunTerminal(runId, maxWaitSec);
    return await fetchFullResult(runId);
  }
  return {
    dossierId,
    runId,
    state: started.run?.state ?? "running",
    lanes: started.lanes ?? [],
    contractMode: contract.mode,
  };
}

async function callTool(name, args = {}) {
  if (name === "reinlab_create_contract") {
    const { dispatch = false, title, ...draftInput } = args;
    const drafted = await apiRequest("POST", "/v1/swarm/contracts/draft", draftInput, {
      timeoutMs: 120_000,
    });
    if (dispatch) {
      const dispatched = await dispatchContract(drafted.contract, title);
      return { ...drafted, dispatched };
    }
    return drafted;
  }

  if (name === "reinlab_research_dispatch") {
    return await dispatchContract(args.contract, args.title, {
      wait: Boolean(args.wait),
      maxWaitSec: Number(args.maxWaitSec ?? 600),
    });
  }

  if (name === "reinlab_audit_claims") {
    const drafted = await apiRequest(
      "POST",
      "/v1/swarm/contracts/draft",
      {
        preset: "audit_claims",
        topic: args.topic,
        claims: args.claims,
        ...(args.budget ? { budget: args.budget } : {}),
      },
      { timeoutMs: 30_000 },
    );
    const dispatched = await dispatchContract(drafted.contract, `审查：${String(args.topic).slice(0, 48)}`, {
      wait: Boolean(args.wait),
      maxWaitSec: Number(args.maxWaitSec ?? 480),
    });
    return { contract: drafted.contract, ...dispatched };
  }

  if (name === "reinlab_research_status") {
    const snap = await apiRequest("GET", `/v1/swarm/runs/${args.runId}`);
    return summarizeStatus(snap);
  }

  if (name === "reinlab_research_result") {
    return await fetchFullResult(args.runId, { readItemId: args.readItemId ?? null });
  }

  if (name === "reinlab_smart_search") {
    return await apiRequest("POST", "/v1/sensing/smart-search", args, { timeoutMs: 60_000 });
  }

  throw new Error(`未知工具：${name}`);
}

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function handle(req) {
  const { id, method, params } = req;
  if (method === "notifications/initialized" || id === undefined) return;
  try {
    if (method === "initialize") {
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "reinlab-research", version: VERSION },
        },
      });
    }
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools } });
    if (method === "tools/call") {
      const result = await callTool(params?.name, params?.arguments ?? {});
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
      });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `未知方法：${method}` } });
  } catch (err) {
    if (method === "tools/call") {
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `执行失败：${err?.message ?? String(err)}` }],
        },
      });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: err?.message ?? String(err) } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // ignore malformed JSON-RPC frame
    }
  }
});

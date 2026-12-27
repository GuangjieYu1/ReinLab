/**
 * AUTO <-> Swarm (群研) Cross-Bench Bridge, Real GitHub Scout & 3-Mode Repo Adoption.
 *
 * Bridges ReinLab AUTO with Swarm v2 declarative contracts (`validateSwarmContract`),
 * real GitHub repository discovery (Search API + root `/contents`), and 3-mode
 * open-source adoption (`inspire_ir` | `extract_script` | `wrap_repo`).
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { Automation, type SwarmContract } from "@reinlab/contracts";
import { validateSwarmContract } from "../../swarm/contract";
import { programHashOf, validateProgramSource } from "../engine/python";
import { CasStore, registerCasFile } from "../trace/cas";
import {
  callMagpieAdvice,
  designSystemPrompt,
  sanitizeModelOutput,
  validateCandidateForExecution,
  type MagpieJsonPort,
} from "../assistant/oncall";
import { canonicalJson, messageOf } from "../common";

export type AdoptMode = "inspire_ir" | "extract_script" | "wrap_repo";

export type ScoutedRepo = {
  fullName: string;
  url: string;
  stars: number;
  license: string;
  language: string;
  description: string;
  coreFiles: string[];
  architectureSummary: string;
  recommendedMode: AdoptMode;
  suggestedNodes: string[];
};

export type FastGithubScoutResult = {
  scoutId: string;
  mode: "fast_github";
  source: "github_live" | "llm_fallback";
  query: string;
  summary: string;
  repos: ScoutedRepo[];
};

export type AdoptRepoResult = {
  adoptMode: AdoptMode;
  repoFullName: string;
  repoUrl: string;
  programHash?: string;
  scriptPreview?: string;
  advice: Automation.Advice;
};

/**
 * Builds a strict, Ajv-validated Swarm v2 declarative discovery contract for AUTO.
 * Targets open-source GitHub repositories (`git_repo`) + architecture & license audit.
 */
export function buildAutoSwarmContract(input: {
  topic: string;
  objective?: string;
  constraints?: string;
}): SwarmContract {
  const topic = input.topic.trim().slice(0, 240);
  const objective = (input.objective?.trim() || `围绕「${topic}」调研高星开源 GitHub 仓库并提炼可接入 AUTO 自动化流的架构方案`).slice(0, 600);
  const constraints = input.constraints?.trim().slice(0, 400);

  const raw: SwarmContract = {
    version: 2,
    question: `围绕「${topic}」调研最相关的开源 GitHub 仓库与实现架构：${objective}`,
    context: {
      bench: "automation",
      topic,
      objective,
      ...(constraints ? { constraints } : {}),
    },
    mode: "discovery",
    interactionPolicy: "autonomous",
    coverageDimensions: [
      { id: "oss_repos", label: "高星开源项目与代码仓库", minVerified: 2 },
      { id: "architecture_fit", label: "核心数据流架构与节点映射", minVerified: 2 },
      { id: "license_and_risk", label: "开源协议与沙箱接入约束", minVerified: 1 },
    ],
    assetRequirements: [
      {
        id: "candidate_git_repos",
        kind: "git_repo",
        minCount: 2,
        maxCount: 6,
        dimensionId: "oss_repos",
      },
    ],
    budget: {
      rounds: 3,
      minutes: 8,
      maxConcurrent: 2,
      maxCny: 6,
    },
    deliverySchema: {
      type: "object",
      additionalProperties: false,
      required: ["summary", "repos"],
      properties: {
        summary: { type: "string", minLength: 1, maxLength: 1200 },
        repos: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["fullName", "url", "stars", "license", "architectureSummary", "recommendedMode"],
            properties: {
              fullName: { type: "string", minLength: 1, maxLength: 160 },
              url: { type: "string", minLength: 1, maxLength: 300 },
              stars: { type: "number", minimum: 0 },
              license: { type: "string", maxLength: 80 },
              language: { type: "string", maxLength: 60 },
              description: { type: "string", maxLength: 400 },
              coreFiles: {
                type: "array",
                maxItems: 16,
                items: { type: "string", maxLength: 120 },
              },
              architectureSummary: { type: "string", minLength: 1, maxLength: 600 },
              recommendedMode: {
                type: "string",
                enum: ["inspire_ir", "extract_script", "wrap_repo"],
              },
              suggestedNodes: {
                type: "array",
                maxItems: 12,
                items: { type: "string", maxLength: 80 },
              },
            },
          },
        },
      },
    },
  };

  return validateSwarmContract(raw);
}

type RawGithubRepo = {
  fullName: string;
  url: string;
  stars: number;
  license: string;
  language: string;
  description: string;
  coreFiles: string[];
};

async function fetchGithubSearchLive(query: string): Promise<RawGithubRepo[] | null> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ReinLab-AUTO-Scout/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (process.env.GITHUB_TOKEN?.trim()) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  }

  try {
    const searchUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=5`;
    const res = await fetch(searchUrl, {
      headers,
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as { items?: Array<Record<string, unknown>> };
    const items = Array.isArray(payload.items) ? payload.items.slice(0, 5) : [];
    if (!items.length) return null;

    const baseRepos: RawGithubRepo[] = items.map((item) => {
      const lic = item.license as Record<string, unknown> | null | undefined;
      return {
        fullName: String(item.full_name ?? "unknown/repo"),
        url: String(item.html_url ?? ""),
        stars: Number(item.stargazers_count ?? 0) || 0,
        license: String(lic?.spdx_id ?? lic?.name ?? "UNKNOWN"),
        language: String(item.language ?? "Unknown"),
        description: String(item.description ?? "").slice(0, 320),
        coreFiles: [],
      };
    });

    // Fetch top 3 repos' root /contents in parallel (best-effort, 5s timeout each)
    await Promise.all(
      baseRepos.slice(0, 3).map(async (repo) => {
        try {
          const cRes = await fetch(
            `https://api.github.com/repos/${repo.fullName}/contents`,
            { headers, signal: AbortSignal.timeout(5_000) },
          );
          if (!cRes.ok) return;
          const entries = (await cRes.json()) as Array<{ name?: string; type?: string }>;
          if (Array.isArray(entries)) {
            repo.coreFiles = entries
              .map((e) => (e.type === "dir" ? `${String(e.name ?? "")}/` : String(e.name ?? "")))
              .filter(Boolean)
              .slice(0, 14);
          }
        } catch {
          /* best-effort root directory inspection */
        }
      }),
    );

    return baseRepos;
  } catch {
    return null;
  }
}

function normalizeAdoptMode(raw: unknown, language: string): AdoptMode {
  if (raw === "inspire_ir" || raw === "extract_script" || raw === "wrap_repo") return raw;
  const lower = language.toLowerCase();
  if (lower === "python") return "extract_script";
  return "inspire_ir";
}

function sanitizeScoutedRepos(
  rawRepos: unknown,
  liveRepos: RawGithubRepo[] | null,
): ScoutedRepo[] {
  const byName = new Map((liveRepos ?? []).map((r) => [r.fullName.toLowerCase(), r]));
  const arr = Array.isArray(rawRepos) ? rawRepos : [];
  const out: ScoutedRepo[] = [];

  for (const entry of arr) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const fullName = typeof rec.fullName === "string" ? rec.fullName.trim().slice(0, 160) : "";
    if (!fullName) continue;
    const live = byName.get(fullName.toLowerCase());
    const language = live?.language ?? (typeof rec.language === "string" ? rec.language.trim() : "Python");
    const coreFiles = live?.coreFiles.length
      ? live.coreFiles
      : Array.isArray(rec.coreFiles)
        ? rec.coreFiles.filter((x): x is string => typeof x === "string").slice(0, 12)
        : [];
    const suggestedNodes = Array.isArray(rec.suggestedNodes)
      ? rec.suggestedNodes.filter((x): x is string => typeof x === "string").slice(0, 8)
      : ["source_table", "filter", "derive", "group_agg", "rule_eval", "alert_sink"];
    out.push({
      fullName: live?.fullName ?? fullName,
      url: live?.url ?? (typeof rec.url === "string" && rec.url.startsWith("http") ? rec.url : `https://github.com/${fullName}`),
      stars: live?.stars ?? Math.max(0, Number(rec.stars ?? 0) || 0),
      license: live?.license ?? (typeof rec.license === "string" ? rec.license.slice(0, 64) : "MIT"),
      language,
      description: live?.description || (typeof rec.description === "string" ? rec.description.slice(0, 300) : ""),
      coreFiles,
      architectureSummary:
        typeof rec.architectureSummary === "string" && rec.architectureSummary.trim()
          ? rec.architectureSummary.trim().slice(0, 480)
          : live?.description || "多阶段采集、特征派生与异常评分架构",
      recommendedMode: normalizeAdoptMode(rec.recommendedMode, language),
      suggestedNodes,
    });
    if (out.length >= 5) break;
  }

  // Fallback directly from live GitHub results if LLM returned empty
  if (out.length === 0 && liveRepos?.length) {
    for (const r of liveRepos.slice(0, 5)) {
      out.push({
        fullName: r.fullName,
        url: r.url,
        stars: r.stars,
        license: r.license,
        language: r.language,
        description: r.description,
        coreFiles: r.coreFiles,
        architectureSummary: r.description || `${r.fullName}（${r.language}，${r.stars}★）`,
        recommendedMode: normalizeAdoptMode(null, r.language),
        suggestedNodes: ["source_table", "filter", "derive", "group_agg", "rule_eval", "alert_sink"],
      });
    }
  }
  return out;
}

/**
 * Fast GitHub Scout: live GitHub Search API + root `/contents` + DeepSeek V4.1 Flash ranking.
 */
export async function scoutGithubRepos(input: {
  query: string;
  magpieChatJson?: MagpieJsonPort;
  allowLiveGithub?: boolean;
}): Promise<FastGithubScoutResult> {
  const scoutId = randomUUID();
  const query = input.query.trim().slice(0, 200);
  const liveAllowed = input.allowLiveGithub ?? !process.env.VITEST;
  const liveRepos = liveAllowed ? await fetchGithubSearchLive(query) : null;
  const source: "github_live" | "llm_fallback" = liveRepos && liveRepos.length > 0 ? "github_live" : "llm_fallback";

  if (!input.magpieChatJson) {
    const repos = sanitizeScoutedRepos([], liveRepos);
    return {
      scoutId,
      mode: "fast_github",
      source,
      query,
      summary: repos.length
        ? `已实时检索到 ${repos.length} 个 GitHub 开源仓库（按 Star 排序）。`
        : "GitHub 接口暂不可达且模型端口未配置，请稍后重试或改用全量群研。",
      repos,
    };
  }

  const system = [
    "你是 ReinLab AUTO 开源架构侦察员。你的任务是对候选 GitHub 开源仓库进行评估排序，并指出它们如何接入 AUTO 实时自动化操控台。",
    '严格输出 JSON：{"summary":"一句中文侦察综述","repos":[{"fullName":"owner/name","url":"https://github.com/owner/name","stars":1234,"license":"MIT","language":"Python","description":"中文简介","coreFiles":["README.md","src/"],"architectureSummary":"1-2句中文核心架构拆解","recommendedMode":"inspire_ir"|"extract_script"|"wrap_repo","suggestedNodes":["source_table","filter","derive","group_agg","rule_eval","alert_sink"]}]}',
    "规则：",
    "1. 如果提供了 liveGithubRepos，必须严格基于其中真实仓库的 fullName/url/stars/license/coreFiles，不编造不存在的星标或文件！",
    "2. recommendedMode 选择标准：核心是纯算法/评分函数选 extract_script；是完整多阶段监控架构选 inspire_ir；是重型外部服务/CLI 封装选 wrap_repo。",
    "3. 输出 3 到 5 个最相关仓库。",
  ].join("\n");

  const user = JSON.stringify({
    query,
    source,
    liveGithubRepos: liveRepos ?? [],
    note:
      source === "llm_fallback"
        ? "GitHub 实时接口限流或离线，请基于你掌握的知名开源项目推荐 3 个真实存在的代表仓库。"
        : "已实时抓取 GitHub Search API 与顶层目录清单，请逐一拆解架构并给出推荐采纳模式。",
  });

  const model = await callMagpieAdvice({
    magpieChatJson: input.magpieChatJson,
    system,
    user,
    maxTokens: 2400,
    timeoutMs: 35_000,
  });

  const rawObj =
    model.raw && typeof model.raw === "object" && !Array.isArray(model.raw)
      ? (model.raw as Record<string, unknown>)
      : {};
  const repos = sanitizeScoutedRepos(rawObj.repos, liveRepos);
  const summary =
    typeof rawObj.summary === "string" && rawObj.summary.trim()
      ? rawObj.summary.trim().slice(0, 600)
      : repos.length
        ? `已为「${query}」筛出 ${repos.length} 个开源候选仓库，支持一键采纳到操控台。`
        : `未找到与「${query}」匹配的开源仓库，建议切换全量群研模式。`;

  return {
    scoutId,
    mode: "fast_github",
    source,
    query,
    summary,
    repos,
  };
}

function buildFallbackPurePythonScript(repoFullName: string): string {
  const safeName = repoFullName.replace(/[^A-Za-z0-9_./-]/g, "");
  return [
    `# Extracted deterministic scoring kernel inspired by ${safeName}`,
    "import math",
    "",
    "def transform(rows):",
    "    out = []",
    "    for r in rows:",
    "        val = r.get('value')",
    "        base = r.get('baseline')",
    "        v = float(val) if val is not None else 0.0",
    "        b = float(base) if base is not None else 50.0",
    "        delta = round(v - b, 3)",
    "        norm = round(min(100.0, max(0.0, 50.0 + delta * 1.5)), 2)",
    "        out.append({",
    "            'entityKey': str(r.get('entityKey', 'item')),",
    "            'eventTime': str(r.get('eventTime', '')),",
    "            'kernelScore': norm,",
    "            'deltaFromBase': delta,",
    "        })",
    "    return out",
  ].join("\n");
}

function extractValidPythonSource(raw: unknown, repoFullName: string): string {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const candidate =
    typeof obj.pythonScript === "string"
      ? obj.pythonScript
      : typeof obj.script === "string"
        ? obj.script
        : "";
  const trimmed = candidate
    .replace(/^```python\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  if (trimmed) {
    try {
      validateProgramSource(trimmed);
      return trimmed;
    } catch {
      /* fall through to deterministic validated pure-Python kernel */
    }
  }
  const fallback = buildFallbackPurePythonScript(repoFullName);
  validateProgramSource(fallback);
  return fallback;
}

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

/**
 * 3-Mode Open-Source Repository Adoption:
 * - `inspire_ir`: compile multi-node FlowIR + blueprintPatch + seedDataset inspired by the repo
 * - `extract_script`: synthesize pure-Python `def transform(rows):` kernel passing `validateProgramSource`,
 *   register in CAS (`putRawText` + `registerCasFile`), and wire a runnable cockpit flow
 * - `wrap_repo`: wrap repo capabilities as an upstream adapter `source_table` + `seedDataset` + monitoring DAG
 */
export async function adoptSwarmRepo(input: {
  repoFullName: string;
  repoUrl: string;
  architectureSummary: string;
  coreFiles: string[];
  adoptMode: AdoptMode;
  userGoal: string;
  currentIr: Automation.FlowIR;
  magpieChatJson?: MagpieJsonPort;
  cas?: CasStore | null;
  client?: pg.PoolClient;
  registerCas?: (put: import("../trace/cas").CasPutResult) => Promise<void>;
  accountId?: string;
  dossierId?: string;
  usePythonSandboxNode?: boolean;
}): Promise<AdoptRepoResult> {
  const {
    repoFullName,
    repoUrl,
    architectureSummary,
    coreFiles,
    adoptMode,
    userGoal,
    currentIr,
  } = input;

  let programHash: string | undefined;
  let scriptPreview: string | undefined;

  const modeDirective =
    adoptMode === "extract_script"
      ? [
          "当前采纳模式：extract_script（提取纯 Python 算子内核 + 构建可运行数据流）。",
          "请额外在顶层 JSON 输出字段 `pythonScript`：一段严格合法的纯 Python 代码，包含 `def transform(rows):` 返回 list[dict]，严禁 import os/sys/subprocess/socket/requests/urllib/http 或调用 open/eval/exec。",
          "同时输出完整可执行的 `ops`（source_table -> filter -> derive -> group_agg -> rule_eval -> alert_sink + setTrigger manual）、`blueprintPatch` 和 6-8 条真实感 `seedDataset` 样本，确保操控台立即跑通。",
        ].join("\n")
      : adoptMode === "wrap_repo"
        ? [
            "当前采纳模式：wrap_repo（封装外部仓库服务作为接入适配器）。",
            "请创建一个 `source_table` 适配器源节点（如 dataset 命名体现该仓库采集输出）+ 6-8 条模拟该仓库输出结构的 `seedDataset` 样本 + 下游清洗/派生/聚合/风控规则/告警投递 `ops` + `blueprintPatch`。",
          ].join("\n")
        : [
            "当前采纳模式：inspire_ir（架构启发型：复刻该仓库的多引擎核心思想为原生 AUTO 实时操控台）。",
            "请设计 6-10 节点完整原生 FlowIR `ops`（尽量贴合该仓库的核心模块命名，严守泳道顺序且无 DUPLICATE_UID_CONFLICT）+ `blueprintPatch` + `seedDataset`（若使用了 source_table）。",
          ].join("\n");

  const userPayload = JSON.stringify({
    adoptMode,
    repo: {
      fullName: repoFullName,
      url: repoUrl,
      architectureSummary,
      coreFiles: coreFiles.slice(0, 12),
    },
    userGoal,
    currentIr,
    directive: modeDirective,
  });

  let advice: Automation.Advice = {
    claims: [],
    missing: [],
    ops: [],
    reply: `已按 ${adoptMode} 模式生成基于 ${repoFullName} 的操控台方案。`,
  };

  if (input.magpieChatJson) {
    const designRef = canonicalJson({ ir: currentIr, repoFullName, adoptMode, userGoal });
    const model = await callMagpieAdvice({
      magpieChatJson: input.magpieChatJson,
      system: `${designSystemPrompt()}\n\n【开源仓库采纳附加要求（精简高效输出）】\n${modeDirective}\n请保持输出紧凑（6个核心节点即可，pythonScript 控制在 18 行以内），确保快速返回合法 JSON。`,
      user: userPayload,
      maxTokens: 3200,
      timeoutMs: 55_000,
    });

    if (!model.degraded && model.raw) {
      if (adoptMode === "extract_script") {
        const pySource = extractValidPythonSource(model.raw, repoFullName);
        programHash = programHashOf(pySource);
        scriptPreview = pySource;
      }

      let sanitized = sanitizeModelOutput({
        raw: model.raw,
        currentIr,
        bundleInfo: null,
        designReferenceText: designRef,
      });

      const repairErrors = [...sanitized.validationErrors];
      if (sanitized.candidateIr) {
        const execCheck = await validateCandidateForExecution(
          sanitized.candidateIr,
          sanitized.advice.seedDataset,
        );
        if (!execCheck.ok) repairErrors.push(...execCheck.errors);
      }

      if (repairErrors.length > 0) {
        const repaired = await callMagpieAdvice({
          magpieChatJson: input.magpieChatJson,
          system: designSystemPrompt(),
          user: JSON.stringify({
            originalRequest: `基于 ${repoFullName} (${adoptMode}) 实现：${userGoal}`,
            currentIr,
            previousRawOutput: model.raw,
            compilerErrors: repairErrors.slice(0, 10),
            instruction:
              "修正上述编译器/运行期错误，严格遵守泳道单调递增、无 DUPLICATE_UID_CONFLICT、合法 FlowPatchOp，重新输出完整 JSON。",
          }),
          maxTokens: 3200,
          timeoutMs: 55_000,
        });
        if (!repaired.degraded && repaired.raw) {
          const reSanitized = sanitizeModelOutput({
            raw: repaired.raw,
            currentIr,
            bundleInfo: null,
            designReferenceText: designRef,
          });
          if (reSanitized.validOps.length > 0 || !sanitized.validOps.length) {
            sanitized = reSanitized;
          }
        }
      }
      advice = sanitized.advice;
    } else {
      advice.missing = [model.error ?? "MAGPIE_UNAVAILABLE"];
      if (adoptMode === "extract_script") {
        const pySource = buildFallbackPurePythonScript(repoFullName);
        programHash = programHashOf(pySource);
        scriptPreview = pySource;
      }
    }
  } else if (adoptMode === "extract_script") {
    const pySource = buildFallbackPurePythonScript(repoFullName);
    programHash = programHashOf(pySource);
    scriptPreview = pySource;
  }

  // Register validated Python script in CAS if available (short transaction only, never during LLM call)
  if (adoptMode === "extract_script" && scriptPreview && input.cas && input.accountId && input.dossierId) {
    try {
      const put = await input.cas.putRawText(scriptPreview);
      programHash = put.hash;
      if (input.client) {
        await registerCasFile(input.client, input.accountId, put, {
          ownerType: "program",
          ownerId: input.dossierId,
          slot: put.hash,
          expiresAt: daysFromNow(30),
        });
      } else if (input.registerCas) {
        await input.registerCas(put);
      }
    } catch (error) {
      advice = {
        ...advice,
        missing: [...advice.missing, `CAS_REGISTER_WARN:${messageOf(error).slice(0, 80)}`].slice(0, 32),
      };
    }
  }

  return {
    adoptMode,
    repoFullName,
    repoUrl,
    ...(programHash ? { programHash } : {}),
    ...(scriptPreview ? { scriptPreview } : {}),
    advice,
  };
}

/**
 * Extracts normalized repos from a completed Swarm v2 delegation snapshot / result card.
 */
export function extractReposFromSwarmPayload(raw: unknown): ScoutedRepo[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  const data =
    obj.contractData && typeof obj.contractData === "object"
      ? (obj.contractData as Record<string, unknown>)
      : obj.data && typeof obj.data === "object"
        ? (obj.data as Record<string, unknown>)
        : obj;
  if (Array.isArray(data.repos)) {
    return sanitizeScoutedRepos(data.repos, null);
  }
  return [];
}

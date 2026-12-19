/**
 * 声明式群研契约生成器（create_contract）与独立论断审查编译器（audit_claims）。
 *
 * - 供外部 MCP 客户端（如 Codex 6.3 Astra）或任意上游工作台按自然语言诉求生成
 *   100% 通过 `validateSwarmContract` 校验的定制 `SwarmContract v2` JSON；
 * - 优先调本机零费用 Magpie（deepseek-v4.1-flash, reasoning_effort=low）定制维度与 deliverySchema，
 *   离线/超时/校验不通过时自动回落确定性模板，保证永不返回非法契约。
 */
import type { SwarmAssetKind, SwarmContract } from "@reinlab/contracts";
import { validateSwarmContract } from "./contract";

export type ContractDraftTargetInput = {
  targetId?: string;
  label: string;
  context?: Record<string, unknown>;
  requiredDimensions?: string[];
};

export type ContractDraftInput = {
  objective: string;
  mode?: "discovery" | "audit" | "supplement";
  interactionPolicy?: "autonomous" | "confirm_plan";
  targets?: ContractDraftTargetInput[];
  expectedOutput?: string;
  assetKinds?: SwarmAssetKind[];
  budget?: {
    rounds?: number;
    minutes?: number;
    maxConcurrent?: number;
    maxCny?: number;
  };
  retention?: {
    archiveEvidencePack?: boolean;
    archiveJunk?: boolean;
  };
};

export type ContractDraftOutput = {
  contract: SwarmContract;
  source: "magpie" | "deterministic";
  notes: string[];
};

export type AuditClaimItem = {
  id?: string;
  statement: string;
  sourceUrl?: string;
  context?: string;
};

export type AuditClaimsInput = {
  topic: string;
  claims: AuditClaimItem[];
  budget?: ContractDraftInput["budget"];
};

const VALID_ASSET_KINDS = new Set<SwarmAssetKind>([
  "direct_pdf",
  "git_repo",
  "captioned_video",
  "high_res_image",
  "geo_point",
  "readable_webpage",
]);

function slugId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return cleaned || fallback;
}

function defaultBudgetFor(
  mode: "discovery" | "audit" | "supplement",
  override?: ContractDraftInput["budget"],
): SwarmContract["budget"] {
  const base =
    mode === "supplement"
      ? { rounds: 2, minutes: 10, maxConcurrent: 2, maxCny: 4 }
      : mode === "audit"
        ? { rounds: 3, minutes: 20, maxConcurrent: 4, maxCny: 10 }
        : { rounds: 6, minutes: 60, maxConcurrent: 4, maxCny: 30 };
  const rounds = Math.max(1, Math.min(8, Math.round(Number(override?.rounds ?? base.rounds))));
  const minutes = Math.max(3, Math.min(90, Math.round(Number(override?.minutes ?? base.minutes))));
  const maxConcurrent = Math.max(
    1,
    Math.min(8, Math.round(Number(override?.maxConcurrent ?? base.maxConcurrent))),
  );
  const maxCny = Number(
    Math.max(0.5, Math.min(80, Number(override?.maxCny ?? base.maxCny))).toFixed(2),
  );
  return { rounds, minutes, maxConcurrent, maxCny };
}

function buildAssetRequirements(
  assetKinds: SwarmAssetKind[] | undefined,
  dimensionId: string,
): SwarmContract["assetRequirements"] {
  const unique = [...new Set((assetKinds ?? []).filter((k) => VALID_ASSET_KINDS.has(k)))];
  return unique.map((kind, idx) => {
    const id = `req_${kind}_${idx + 1}`;
    if (kind === "high_res_image") {
      return { id, dimensionId, kind, minCount: 1, maxCount: 6, minWidth: 800 };
    }
    if (kind === "captioned_video") {
      return { id, dimensionId, kind, minCount: 1, maxCount: 3, filters: { requireCaptions: false } };
    }
    return { id, dimensionId, kind, minCount: 1, maxCount: 5 };
  });
}

/** 确定性兜底契约构造器：严格通过 validateSwarmContract。 */
export function buildDeterministicContract(input: ContractDraftInput): SwarmContract {
  const mode = input.mode ?? (input.targets?.length ? "audit" : "discovery");
  const interactionPolicy = input.interactionPolicy ?? "autonomous";
  const question = input.objective.trim().slice(0, 1200);
  const budget = defaultBudgetFor(mode, input.budget);
  const retention = {
    archiveEvidencePack: input.retention?.archiveEvidencePack !== false,
    archiveJunk: input.retention?.archiveJunk === true,
  };

  if (mode === "audit" || mode === "supplement") {
    const dimId = mode === "audit" ? "factual_verification" : "gap_resolution";
    const dimLabel = mode === "audit" ? "事实核验与反驳审查" : "缺口补齐与一手取证";
    const targets: NonNullable<SwarmContract["targets"]> =
      input.targets && input.targets.length > 0
        ? input.targets.slice(0, 20).map((t, idx) => ({
            targetId: slugId(t.targetId ?? `target_${idx + 1}`, `target_${idx + 1}`),
            label: t.label.trim().slice(0, 240),
            ...(t.context && Object.keys(t.context).length ? { context: t.context as any } : {}),
            requiredDimensions:
              t.requiredDimensions && t.requiredDimensions.length > 0
                ? t.requiredDimensions
                : [dimId],
          }))
        : [
            {
              targetId: "target_1",
              label: question.slice(0, 160),
              requiredDimensions: [dimId],
            },
          ];

    const dimIds = [...new Set(targets.flatMap((t) => t.requiredDimensions))];
    const coverageDimensions = dimIds.map((id) => ({
      id,
      label: id === dimId ? dimLabel : id,
      minVerified: 1,
      minPrimary: mode === "audit" ? 1 : 0,
    }));
    const assetRequirements = buildAssetRequirements(input.assetKinds, coverageDimensions[0]!.id);
    const deliverySchema: Record<string, unknown> = {
      type: "object",
      required: ["summary", "unknowns", "targetResults"],
      properties: {
        summary: { type: "string" },
        unknowns: { type: "array", items: { type: "string" } },
        targetResults: {
          type: "array",
          items: {
            type: "object",
            required: ["targetId", "verdict", "finding"],
            properties: {
              targetId: { type: "string" },
              verdict: {
                type: "string",
                enum: ["verified", "conflicting", "inaccurate", "insufficient_evidence", "supplemented"],
              },
              finding: { type: "string" },
              correction: { type: ["string", "null"] },
              sourceUrls: { type: "array", items: { type: "string" } },
              assetIds: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    };

    const contract: SwarmContract = {
      version: 2,
      question,
      mode,
      interactionPolicy,
      targets,
      coverageDimensions,
      assetRequirements,
      budget,
      deliverySchema,
      retention,
    };
    return validateSwarmContract(contract);
  }

  const coverageDimensions = [
    { id: "primary_facts", label: "核心事实与一手数据", minVerified: 2, minPrimary: 1 },
    { id: "counterarguments", label: "反方观点、边界与局限", minVerified: 1, minPrimary: 0 },
  ];
  const assetRequirements = buildAssetRequirements(input.assetKinds, "primary_facts");
  const deliverySchema: Record<string, unknown> = {
    type: "object",
    required: ["summary", "keyFindings", "counterpoints", "unknowns"],
    properties: {
      summary: { type: "string" },
      keyFindings: {
        type: "array",
        items: {
          type: "object",
          required: ["topic", "conclusion"],
          properties: {
            topic: { type: "string" },
            conclusion: { type: "string" },
            scope: { type: "string" },
            sourceUrls: { type: "array", items: { type: "string" } },
            assetIds: { type: "array", items: { type: "string" } },
          },
          additionalProperties: false,
        },
      },
      counterpoints: { type: "array", items: { type: "string" } },
      unknowns: { type: "array", items: { type: "string" } },
    },
    additionalProperties: false,
  };
  const contract: SwarmContract = {
    version: 2,
    question,
    mode: "discovery",
    interactionPolicy,
    coverageDimensions,
    assetRequirements,
    budget,
    deliverySchema,
    retention,
  };
  return validateSwarmContract(contract);
}

/** 专供 Codex / 6.3 Astra 做独立论断审查的确定性 audit 契约编译器。 */
export function buildAuditClaimsContract(input: AuditClaimsInput): SwarmContract {
  const topic = input.topic.trim().slice(0, 300);
  const claims = input.claims.slice(0, 20);
  const targets = claims.map((c, idx) => ({
    targetId: slugId(c.id ?? `claim_${idx + 1}`, `claim_${idx + 1}`),
    label: c.statement.trim().slice(0, 240),
    context: {
      statement: c.statement.trim().slice(0, 1200),
      ...(c.sourceUrl ? { claimedSourceUrl: c.sourceUrl.trim() } : {}),
      ...(c.context ? { context: c.context.trim().slice(0, 600) } : {}),
    },
    requiredDimensions: ["factual_verification"],
  }));
  const budget = defaultBudgetFor("audit", input.budget);
  const contract: SwarmContract = {
    version: 2,
    question: `独立事实核查与反驳审查（主题：${topic}）：请逐条核验以下 ${targets.length} 条待审论断，优先查一手原文与权威统计/公告，找出夸大、过时、口径错配或编造链接，不能查证的如实标 insufficient_evidence。`,
    mode: "audit",
    interactionPolicy: "autonomous",
    targets,
    coverageDimensions: [
      {
        id: "factual_verification",
        label: "一手事实核验与反驳审查",
        minVerified: 1,
        minPrimary: 1,
      },
    ],
    assetRequirements: [],
    budget,
    deliverySchema: {
      type: "object",
      required: ["summary", "unknowns", "findings"],
      properties: {
        summary: { type: "string" },
        unknowns: { type: "array", items: { type: "string" } },
        findings: {
          type: "array",
          items: {
            type: "object",
            required: ["targetId", "statement", "verdict", "reason"],
            properties: {
              targetId: { type: "string" },
              statement: { type: "string" },
              verdict: {
                type: "string",
                enum: ["verified", "conflicting", "inaccurate", "insufficient_evidence"],
              },
              confidence: { type: "string", enum: ["high", "medium", "low"] },
              correction: { type: ["string", "null"] },
              reason: { type: "string" },
              sourceUrls: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    retention: {
      archiveEvidencePack: true,
      archiveJunk: false,
    },
  };
  return validateSwarmContract(contract);
}

/**
 * 按用户自然语言诉求创建专属自定义 SwarmContract v2：
 * 优先走本机 Magpie 定制 coverageDimensions + deliverySchema，严格经 validateSwarmContract 校验；
 * 任何异常/校验不通过均平滑降级至确定性契约。
 */
export async function draftSwarmContract(
  input: ContractDraftInput,
  options: {
    callLlmJson?: (args: {
      system: string;
      user: string;
      maxTokens?: number;
    }) => Promise<{ json: unknown }>;
  } = {},
): Promise<ContractDraftOutput> {
  const fallback = buildDeterministicContract(input);
  if (!options.callLlmJson) {
    return {
      contract: fallback,
      source: "deterministic",
      notes: ["已按确定性契约模板生成并通过 validateSwarmContract 校验。"],
    };
  }
  try {
    const mode = input.mode ?? fallback.mode;
    const budget = fallback.budget;
    const res = await options.callLlmJson({
      system: [
        "你是 ReinLab 群研 v2 契约编译器。根据用户研究/审查/搜索诉求，生成一个严格符合 SwarmContract v2 规范的定制 JSON 对象，直接输出纯 JSON，不要任何解释文字。",
        "必须包含字段：",
        '- "version": 2',
        '- "question": 清晰完整的研究/审查任务陈述（字符串）',
        `- "mode": "${mode}"（只能是 discovery / audit / supplement）`,
        `- "interactionPolicy": "${input.interactionPolicy ?? "autonomous"}"`,
        '- "targets": audit/supplement 模式必填非空数组 [{targetId, label, context?, requiredDimensions:[...]}]，discovery 模式可省略',
        '- "coverageDimensions": 2-5 个覆盖维度 [{id(小写字母数字下划线), label, minVerified(1-3), minPrimary(0-2)}]',
        '- "assetRequirements": 可选数组 [{id, dimensionId(必须存在于coverageDimensions), kind(direct_pdf|git_repo|captioned_video|high_res_image|geo_point|readable_webpage), minCount(>=1), maxCount?}]，没有硬资产需求就给 []',
        `- "budget": ${JSON.stringify(budget)}`,
        '- "deliverySchema": 定制化的 JSON Schema（type:"object", properties, required, additionalProperties:false），贴合用户 expectedOutput 诉求，且包含 summary 与 unknowns 字段；不要使用 $ref / patternProperties / oneOf',
        `- "retention": ${JSON.stringify(fallback.retention)}`,
      ].join("\n"),
      user: JSON.stringify({
        objective: input.objective,
        mode,
        targets: input.targets ?? null,
        expectedOutput: input.expectedOutput ?? null,
        assetKinds: input.assetKinds ?? [],
        budget,
      }),
      maxTokens: 4096,
    });
    const raw = res.json;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const candidate = {
        ...(raw as Record<string, unknown>),
        version: 2,
        mode,
        interactionPolicy: input.interactionPolicy ?? "autonomous",
        budget,
        retention: fallback.retention,
      };
      const validated = validateSwarmContract(candidate);
      return {
        contract: validated,
        source: "magpie",
        notes: ["已由本机 Magpie 定制生成并通过 validateSwarmContract 严格校验。"],
      };
    }
  } catch (err) {
    return {
      contract: fallback,
      source: "deterministic",
      notes: [
        `本机 Magpie 契约定制未通过校验或不可用（${String((err as Error)?.message ?? err).slice(0, 120)}），已自动回落确定性合法契约。`,
      ],
    };
  }
  return {
    contract: fallback,
    source: "deterministic",
    notes: ["已回落确定性合法契约。"],
  };
}

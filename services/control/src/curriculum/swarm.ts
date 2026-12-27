/**
 * 课程台 Swarm v2 契约适配层（54a §3）。
 *
 * 废弃旧版 NUDGE_PROMPT 硬催与自由文本二次 LLM 规范化：
 * - 立项建库（discovery）、02 复检深挖（audit）、03/04 单缺口补件（supplement）
 *   全部签发 SwarmContract v2（version: 2, interactionPolicy: "autonomous"），
 *   通过控制面 dispatchDelegation（与 POST /v1/delegations 同一路径）入队并唤醒 SwarmDriver。
 * - 轮询只读投影 SwarmSnapshot 的 GapMatrix / archiveState / ContractResult，
 *   发布后直接消费 ContractResult.data、bindings 与 EvidencePackManifest 入库，
 *   记录 assetId / landingUrl / probeStatus / tocDigest / levelTag / evidencePack。
 */
import { randomUUID } from "node:crypto";
import type {
  Cell,
  ContractResult,
  EvidencePackItem,
  EvidencePackManifest,
  JsonSchema,
  SwarmAssetKind,
  SwarmContract,
  SwarmJson,
  SwarmSnapshot,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import { createDossier } from "../dossier/service";
import { readManifest as defaultReadManifest } from "../swarm/archive";
import { validateSwarmContract } from "../swarm/contract";
import { dispatchDelegation } from "../swarm/delegation";
import type { SwarmDriver } from "../swarm/driver";
import type { SwarmService } from "../swarm/service";
import type { CurriculumStore } from "./store";
import { toPublicView } from "./store";
import { intakeBrief } from "./learning";
import { COGNITIVE_TIER_LABELS, buildTeachingBrief } from "./cognitive";
import {
  ensureLearnerProfile,
  isHttpUrl,
  isRecord,
  nowIso,
  stringList,
  text,
  type CurriculumGapKind,
  type CurriculumNode,
  type CurriculumProject,
  type CurriculumPublicView,
  type Difficulty,
  type KnownPitfallItem,
  type MaterialBindingSummary,
  type MaterialEvidencePackRef,
  type MaterialItem,
  type MaterialStatus,
  type MaterialType,
  type ModuleAlignmentItem,
  type ScoutGapItem,
  type ScoutPerspective,
  type ScoutReportSummary,
  type ScoutState,
  type ScoutSwarmState,
  type SyllabusEntry,
} from "./types";

const TERMINAL_STATES = new Set([
  "done",
  "partial",
  "unresolved",
  "failed",
  "cancelled",
]);
const FAILED_STATES = new Set(["failed", "cancelled"]);
const ACTIVE_STATES = new Set([
  "clarifying",
  "awaiting_confirm",
  "running",
  "waiting_user",
  "paused",
  "near_limit",
  "finishing",
  "awaiting_review",
]);

const VALID_MATERIAL_TYPES = new Set<MaterialType>([
  "syllabus",
  "textbook",
  "video",
  "github",
  "corpus",
  "exam_archive",
]);

const FINISH_TEXT =
  "已收集足够的结构化课程材料与核验结果，请按契约 deliverySchema 立即收尾并发布最终 Evidence Pack。";

export type CurriculumSwarmMode = "discovery" | "audit" | "supplement";

export interface AuditMaterialsInput {
  materialIds?: string[];
  force?: boolean;
}

export interface SupplementGapInput {
  targetId: string;
  gapKind: CurriculumGapKind;
  label?: string;
  reason?: string;
  force?: boolean;
}

export interface DispatchedDelegationOutcome {
  delegationId: string;
  researchDossierId: string;
  runId: string;
}

export interface CurriculumSwarmOptions {
  db: Database;
  swarm: SwarmService;
  store: CurriculumStore;
  /** 可选持久驱动（或延迟 getter，规避 main.ts 初始化顺序）。 */
  driver?: SwarmDriver | (() => SwarmDriver | undefined);
  /** 可选覆盖 Evidence Pack manifest 读取器（单测用）。 */
  readManifest?: (key: {
    account: string;
    runId: string;
    version: number;
  }) => Promise<EvidencePackManifest>;
  /** 可选覆盖委托签发器（单测可断言发送给 POST /v1/delegations 的完整契约载荷）。 */
  dispatchContract?: (input: {
    accountId: string;
    dossierId: string;
    question: string;
    background?: string;
    expected?: string;
    constraints?: string;
    contract: SwarmContract;
    idempotencyKey: string;
  }) => Promise<DispatchedDelegationOutcome>;
  /** 后台轮询开关；默认开启，测试可关掉。 */
  background?: boolean;
  pollDelayMs?: number;
  now?: () => Date;
}

interface ScoutBinding {
  researchDossierId: string;
  runId: string;
}

const DIMENSION_LABELS: Record<string, string> = {
  syllabi: "名校公开课程大纲与章节结构",
  core_texts: "核心教材与讲义（含 L1/L2/L3 分层）",
  video_lectures: "公开课视频与时间码字幕",
  code_corpus: "开源实战代码仓或在线语料",
  exam_archive: "真实试题与解析库",
  pedagogy_pitfalls: "章节对齐表与经典迷思清单",
  link_audit: "材料链接存活与 1-hop 直链深挖",
  missing_prereq: "先修入门教材与过渡讲义",
  missing_pdf: "可下载直链 PDF 教材或讲义",
  missing_code: "可验证开源实战 GitHub 仓库",
  missing_exam: "真实历年试题与解析",
  missing_video: "带时间码字幕的公开课视频",
};

/** 54a §3 课程台统一 deliverySchema（Ajv strict 合法）。 */
export function curriculumDeliverySchema(): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "materials"],
    properties: {
      summary: { type: "string", minLength: 1, maxLength: 2000 },
      perspectives: {
        type: "array",
        maxItems: 5,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "note"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 40 },
            note: { type: "string", minLength: 1, maxLength: 800 },
          },
        },
      },
      syllabi: {
        type: "array",
        maxItems: 24,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["university", "course", "modules", "url"],
          properties: {
            university: { type: "string", maxLength: 120 },
            course: { type: "string", minLength: 1, maxLength: 200 },
            modules: {
              type: "array",
              maxItems: 20,
              items: { type: "string", maxLength: 160 },
            },
            url: { type: "string", maxLength: 800 },
          },
        },
      },
      materials: {
        type: "array",
        maxItems: 120,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["tempKey", "type", "title", "source", "url", "status"],
          properties: {
            tempKey: { type: "string", minLength: 1, maxLength: 60 },
            type: {
              type: "string",
              enum: [
                "syllabus",
                "textbook",
                "video",
                "github",
                "corpus",
                "exam_archive",
              ],
            },
            title: { type: "string", minLength: 1, maxLength: 240 },
            source: { type: "string", maxLength: 200 },
            url: { type: "string", maxLength: 800 },
            landingUrl: { type: "string", maxLength: 800 },
            status: { type: "string", enum: ["kept", "need_upload", "dropped"] },
            needsUpload: { type: "boolean" },
            reason: { type: "string", maxLength: 400 },
            levelTag: { type: "string", enum: ["L1", "L2", "L3"] },
            targetIds: {
              type: "array",
              maxItems: 12,
              items: { type: "string", maxLength: 80 },
            },
            hasSolutions: { type: "boolean" },
            probeStatus: { type: "string", maxLength: 40 },
            probeDetail: { type: "string", maxLength: 300 },
            assetId: { type: "string", maxLength: 120 },
            tocDigest: { type: "string", maxLength: 400 },
          },
        },
      },
      moduleAlignment: {
        type: "array",
        maxItems: 24,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["moduleTitle", "materialKeys"],
          properties: {
            moduleTitle: { type: "string", minLength: 1, maxLength: 160 },
            levelTag: { type: "string", enum: ["L1", "L2", "L3"] },
            materialKeys: {
              type: "array",
              maxItems: 24,
              items: { type: "string", maxLength: 60 },
            },
            notes: { type: "string", maxLength: 400 },
          },
        },
      },
      knownPitfalls: {
        type: "array",
        maxItems: 36,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["topic", "misconception"],
          properties: {
            topic: { type: "string", minLength: 1, maxLength: 120 },
            misconception: { type: "string", minLength: 1, maxLength: 400 },
            levelTag: { type: "string", enum: ["L1", "L2", "L3"] },
          },
        },
      },
    },
  };
}

function projectContextJson(project: CurriculumProject): { [key: string]: SwarmJson } {
  const c = project.searchContract;
  const profile = ensureLearnerProfile(project);
  const teachingBrief = buildTeachingBrief(profile, "scout");
  const cognitive = profile.cognitive;
  return {
    dossierId: project.id,
    subject: project.subject,
    depth: c.depth,
    pathBias: c.pathBias,
    goal: c.goal,
    background: [c.background, teachingBrief].filter(Boolean).join("\n\n"),
    constraints: c.constraints,
    targetUniversities: c.targetUniversities,
    materialTypes: c.materialTypes,
    queries: c.queries,
    teachingBrief,
    ...(cognitive
      ? {
          cognitive: {
            tier: cognitive.tier,
            mathCeiling: cognitive.mathCeiling,
            explanationStyle: cognitive.explanationStyle,
            confirmed: cognitive.confirmed,
          },
        }
      : {}),
    ...(project.intake
      ? {
          intake: {
            mode: project.intake.mode,
            motivation: project.intake.motivation,
            currentLevel: project.intake.currentLevel,
            targetLevel: project.intake.targetLevel,
            themeScope: project.intake.themeScope,
            timeBudget: project.intake.timeBudget,
            missingProbes: project.intake.probes
              .filter((p) => p.verdict !== "solid")
              .map((p) => `${p.q} (${p.verdict})`),
          },
        }
      : {}),
  };
}

/** 场景 1：立项建库（curriculum.discovery，mode: "discovery"）。 */
export function buildDiscoveryContract(project: CurriculumProject): SwarmContract {
  const subject = text(project.subject, 120) || "课程";
  const c = project.searchContract;
  const gapDiag = project.gapDiagnosis;
  const selectedGaps =
    gapDiag?.completed && gapDiag.useSwarmForGaps !== false
      ? gapDiag.items
          .filter((it) => it.selectedForSwarm && (it.level === "missing" || it.level === "shaky"))
          .slice(0, 6)
      : [];
  const themeScopes = (project.intake?.themeScope ?? [])
    .map((s) => text(s, 80))
    .filter(Boolean)
    .slice(0, 4);
  const targets = selectedGaps.length
    ? selectedGaps.map((g, index) => ({
        targetId: `G${String(index + 1).padStart(2, "0")}`,
        label: g.name,
        context: {
          conceptId: g.conceptId,
          level: g.level,
          reason: g.reason,
          subject,
        },
      }))
    : themeScopes.length >= 2
      ? themeScopes.map((scope, index) => ({
          targetId: `theme-${index + 1}`,
          label: scope,
          context: {
            scope,
            subject,
            depth: c.depth,
            pathBias: c.pathBias,
          },
        }))
      : undefined;

  const profile = ensureLearnerProfile(project);
  const tier = profile.cognitive?.tier ?? "undergrad";
  const juniorFriendly =
    tier === "k12_junior" || tier === "k12_senior" || tier === "general_zero";
  const teachingBrief = buildTeachingBrief(profile, "scout");
  const courseKind = juniorFriendly ? "系统入门与直观学习课程" : "大学级系统课程";
  const gapSection = selectedGaps.length
    ? `【GAP 前置补基模式】用户已上传原始学习材料，本次群研专门补齐下列诊断出的前置基础缺口（拿到后将与用户原材融合）：\n${selectedGaps.map((g, i) => `${i + 1}. ${g.name}（${g.level}）：${g.reason}`).join("\n")}`
    : "";
  const question = [
    selectedGaps.length
      ? `为「${subject}」补齐前置 GAP 基础材料库（curriculum.discovery.gap）。`
      : `为「${subject}」构建${courseKind}材料库（curriculum.discovery）。`,
    gapSection,
    juniorFriendly
      ? `认知层级：${COGNITIVE_TIER_LABELS[tier]}。需覆盖：1) 入门友好的公开课/学习大纲（${c.targetUniversities.length ? `优先 ${c.targetUniversities.join("、")}` : "权威公开课平台与基础课程"}）；2) 入门图解教材/讲义（标注 L1/L2/L3 难度分层，优先 1-hop 直链 PDF，无合法公开全文标 need_upload）；3) 可视化、生活化讲解的带字幕公开课视频；4) 轻量示例代码仓或直观语料；5) 基础练习题/入门验收题与解析（标注 hasSolutions）；6) 章节对齐表（moduleAlignment）与入门阶段经典迷思清单（knownPitfalls）。`
      : `需覆盖：1) 名校公开大纲（${c.targetUniversities.length ? `优先 ${c.targetUniversities.join("、")}` : "权威高校"}）；2) 核心教材/讲义（标注 L1/L2/L3 难度分层，优先 1-hop 直链 PDF，无合法公开全文标 need_upload）；3) 带字幕公开课视频；4) 开源 GitHub 代码仓或语料；5) exam_archive 人类社会真实试题与解析（标注 hasSolutions）；6) 章节对齐表（moduleAlignment）与学科经典迷思清单（knownPitfalls）。`,
    c.goal && `学习目标：${c.goal}`,
    c.background && `学习者背景：${c.background}`,
    project.intake && `学习者画像：\n${intakeBrief(project.intake)}`,
    `认知画像与教学约束（材料检索与筛选必须遵守）：\n${teachingBrief}`,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2_800);

  const raw: SwarmContract = {
    version: 2,
    question,
    context: projectContextJson(project),
    mode: "discovery",
    interactionPolicy: "autonomous",
    ...(targets ? { targets } : {}),
    coverageDimensions: [
      { id: "syllabi", label: DIMENSION_LABELS.syllabi, minVerified: 3 },
      { id: "core_texts", label: DIMENSION_LABELS.core_texts, minVerified: 3 },
      { id: "video_lectures", label: DIMENSION_LABELS.video_lectures, minVerified: 2 },
      { id: "code_corpus", label: DIMENSION_LABELS.code_corpus, minVerified: 2 },
      { id: "exam_archive", label: DIMENSION_LABELS.exam_archive, minVerified: 2 },
      { id: "pedagogy_pitfalls", label: DIMENSION_LABELS.pedagogy_pitfalls, minVerified: 2 },
    ],
    assetRequirements: [
      {
        id: "req_pdf_textbook",
        kind: "direct_pdf",
        minCount: 4,
        maxCount: 24,
        dimensionId: "core_texts",
        tag: "textbook",
      },
      {
        id: "req_web_syllabus",
        kind: "readable_webpage",
        minCount: 3,
        maxCount: 16,
        dimensionId: "syllabi",
        minChars: 800,
        tag: "syllabus",
      },
      {
        id: "req_video_course",
        kind: "captioned_video",
        minCount: 4,
        maxCount: 16,
        dimensionId: "video_lectures",
        requireCaptions: true,
        tag: "lecture",
      },
      {
        id: "req_git_repo",
        kind: "git_repo",
        minCount: 4,
        maxCount: 16,
        dimensionId: "code_corpus",
        tag: "repo",
      },
      {
        id: "req_exam_archive",
        kind: "readable_webpage",
        minCount: 3,
        maxCount: 16,
        dimensionId: "exam_archive",
        minChars: 800,
        tag: "exam_archive",
      },
    ],
    budget: { rounds: 6, minutes: 60, maxConcurrent: 4, maxCny: 30 },
    deliverySchema: curriculumDeliverySchema(),
  };
  return validateSwarmContract(raw);
}

/** 场景 2：02 材料复检与 1-hop 深挖（curriculum.audit，mode: "audit"）。 */
export function buildAuditContract(
  project: CurriculumProject,
  materialIds?: string[],
): SwarmContract {
  const wanted = materialIds?.length ? new Set(materialIds) : null;
  const selected = project.materials
    .filter((m) => !m.uploaded && m.status !== "dropped")
    .filter((m) => !wanted || wanted.has(m.id))
    .slice(0, 8);
  if (!selected.length) {
    throw new ApiFailure("NO_MATERIALS_TO_AUDIT", 400, "没有可复检的公开材料。");
  }
  const hasPdfLike = selected.some((m) =>
    ["textbook", "exam_archive", "syllabus"].includes(m.type),
  );
  const hasRepo = selected.some((m) => m.type === "github");
  const hasVideo = selected.some((m) => m.type === "video");

  const assetRequirements: SwarmContract["assetRequirements"] = [];
  if (hasPdfLike) {
    assetRequirements.push({
      id: "audit_direct_pdf",
      kind: "direct_pdf",
      minCount: 1,
      maxCount: Math.max(1, selected.length),
      dimensionId: "link_audit",
      tag: "audit_pdf",
    });
  }
  assetRequirements.push({
    id: "audit_webpage",
    kind: "readable_webpage",
    minCount: 1,
    maxCount: Math.max(1, selected.length),
    dimensionId: "link_audit",
    minChars: 800,
    tag: "audit_web",
  });
  if (hasRepo) {
    assetRequirements.push({
      id: "audit_git_repo",
      kind: "git_repo",
      minCount: 1,
      maxCount: Math.max(1, selected.length),
      dimensionId: "link_audit",
      tag: "audit_repo",
    });
  }
  if (hasVideo) {
    assetRequirements.push({
      id: "audit_video",
      kind: "captioned_video",
      minCount: 1,
      maxCount: Math.max(1, selected.length),
      dimensionId: "link_audit",
      requireCaptions: true,
      tag: "audit_video",
    });
  }

  const raw: SwarmContract = {
    version: 2,
    question: `复检「${text(project.subject, 100) || "课程"}」的 ${selected.length} 份藏书材料（curriculum.audit）：核验链接存活、对教材着陆页做 1-hop 深挖直链 PDF（保留 landingUrl）、规范化 GitHub 仓库为 owner/repo、无法合法公开全文的标 need_upload 并说明原因。`,
    context: {
      ...projectContextJson(project),
      auditMaterialIds: selected.map((m) => m.id),
    },
    mode: "audit",
    interactionPolicy: "autonomous",
    targets: selected.map((m) => ({
      targetId: m.id,
      label: m.title,
      context: {
        materialId: m.id,
        type: m.type,
        url: m.url,
        landingUrl: m.landingUrl ?? "",
        source: m.source,
        status: m.status,
        needsUpload: m.needsUpload,
      },
      requiredDimensions: ["link_audit"],
    })),
    coverageDimensions: [
      { id: "link_audit", label: DIMENSION_LABELS.link_audit, minVerified: 1 },
    ],
    assetRequirements,
    budget: { rounds: 2, minutes: 10, maxConcurrent: 3, maxCny: 2.5 },
    deliverySchema: curriculumDeliverySchema(),
  };
  return validateSwarmContract(raw);
}

/** 场景 3：02/03/04 单单元或单缺口补件（curriculum.supplement，mode: "supplement"）。 */
export function buildSupplementContract(
  project: CurriculumProject,
  input: SupplementGapInput,
): SwarmContract {
  const targetId = text(input.targetId, 80);
  if (!targetId || targetId === "__global__") {
    throw new ApiFailure("INVALID_SUPPLEMENT_TARGET", 400, "缺少有效的补件目标 targetId。");
  }
  const gapKind = input.gapKind;
  const node: CurriculumNode | undefined = project.nodes.find((n) => n.id === targetId);
  const label =
    text(input.label, 160) ||
    (node ? `${node.id} · ${node.title}` : `${targetId} · ${DIMENSION_LABELS[gapKind] ?? gapKind}`);
  const dimId = gapKind;
  const dimLabel = DIMENSION_LABELS[gapKind] ?? "定向缺口补件";

  const assetRequirements: SwarmContract["assetRequirements"] = [];
  if (gapKind === "missing_pdf") {
    assetRequirements.push(
      {
        id: "supp_pdf",
        kind: "direct_pdf",
        minCount: 1,
        maxCount: 3,
        dimensionId: dimId,
        tag: "textbook",
      },
      {
        id: "supp_web_notes",
        kind: "readable_webpage",
        minCount: 1,
        maxCount: 3,
        dimensionId: dimId,
        minChars: 800,
        tag: "notes",
      },
    );
  } else if (gapKind === "missing_code") {
    assetRequirements.push({
      id: "supp_repo",
      kind: "git_repo",
      minCount: 1,
      maxCount: 3,
      dimensionId: dimId,
      tag: "repo",
    });
  } else if (gapKind === "missing_video") {
    assetRequirements.push({
      id: "supp_video",
      kind: "captioned_video",
      minCount: 1,
      maxCount: 3,
      dimensionId: dimId,
      requireCaptions: true,
      tag: "lecture",
    });
  } else if (gapKind === "missing_exam") {
    assetRequirements.push(
      {
        id: "supp_exam_web",
        kind: "readable_webpage",
        minCount: 1,
        maxCount: 3,
        dimensionId: dimId,
        minChars: 800,
        tag: "exam_archive",
      },
      {
        id: "supp_exam_pdf",
        kind: "direct_pdf",
        minCount: 1,
        maxCount: 2,
        dimensionId: dimId,
        tag: "exam_archive",
      },
    );
  } else {
    // missing_prereq
    assetRequirements.push(
      {
        id: "supp_prereq_web",
        kind: "readable_webpage",
        minCount: 1,
        maxCount: 3,
        dimensionId: dimId,
        minChars: 800,
        tag: "prereq",
      },
      {
        id: "supp_prereq_pdf",
        kind: "direct_pdf",
        minCount: 1,
        maxCount: 2,
        dimensionId: dimId,
        tag: "prereq",
      },
    );
  }

  const existingUrls = project.materials
    .filter((m) => m.status === "kept" && m.url)
    .map((m) => m.url)
    .slice(0, 20);

  const supplementProfile = ensureLearnerProfile(project);
  const supplementBrief = buildTeachingBrief(supplementProfile, "scout");
  const raw: SwarmContract = {
    version: 2,
    question: [
      `为「${text(project.subject, 100) || "课程"}」的目标「${label}」执行单缺口补件（curriculum.supplement，gapKind=${gapKind}）。`,
      input.reason ? `缺口说明：${text(input.reason, 400)}` : `定向补充：${dimLabel}。`,
      project.searchContract.background &&
        `学习者背景：${project.searchContract.background}`,
      `认知画像与教学约束（补件材料必须贴合该认知层级）：\n${supplementBrief}`,
      "请避免重复现有链接，优先返回可验证直链与完整正文/目录/字幕/源码快照，并在 materials[*].targetIds 中写明目标 ID。",
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 2_400),
    context: {
      ...projectContextJson(project),
      gapKind,
      targetId,
      existingUrls,
      ...(node
        ? {
            node: {
              id: node.id,
              title: node.title,
              summary: node.summary,
              objectives: node.objectives,
              boundMaterials: node.boundMaterials,
            },
          }
        : {}),
    },
    mode: "supplement",
    interactionPolicy: "autonomous",
    targets: [
      {
        targetId,
        label,
        context: {
          gapKind,
          ...(input.reason ? { reason: text(input.reason, 400) } : {}),
          ...(node
            ? {
                nodeTitle: node.title,
                objectives: node.objectives,
              }
            : {}),
        },
        requiredDimensions: [dimId],
      },
    ],
    coverageDimensions: [{ id: dimId, label: dimLabel, minVerified: 1 }],
    assetRequirements,
    budget: { rounds: 2, minutes: 10, maxConcurrent: 2, maxCny: 2.5 },
    deliverySchema: curriculumDeliverySchema(),
  };
  return validateSwarmContract(raw);
}

function suggestGapKind(dimensionId: string): CurriculumGapKind {
  if (dimensionId === "exam_archive" || dimensionId === "missing_exam")
    return "missing_exam";
  if (dimensionId === "code_corpus" || dimensionId === "missing_code")
    return "missing_code";
  if (dimensionId === "video_lectures" || dimensionId === "missing_video")
    return "missing_video";
  if (dimensionId === "missing_prereq") return "missing_prereq";
  return "missing_pdf";
}

function projectGaps(cells: Cell[] | undefined): ScoutGapItem[] {
  if (!Array.isArray(cells)) return [];
  return cells.map((cell) => ({
    targetId: cell.targetId ?? null,
    dimensionId: text(cell.dimensionId, 80),
    dimensionLabel: DIMENSION_LABELS[cell.dimensionId] ?? text(cell.dimensionId, 80),
    required: Math.max(0, Number(cell.required) || 0),
    verified: Math.max(0, Number(cell.verified) || 0),
    state: cell.state,
    reasons: stringList(cell.reasons, 6, 200),
    suggestedGapKind: suggestGapKind(cell.dimensionId),
  }));
}

function errorText(error: unknown, max = 400): string {
  if (error instanceof ApiFailure) return text(error.message, max);
  if (error instanceof Error) return text(error.message, max);
  return text(String(error ?? ""), max);
}

function swarmStats(
  snapshot: SwarmSnapshot,
  previous: ScoutSwarmState | undefined,
  researchDossierId: string,
): ScoutSwarmState {
  const at = nowIso();
  const cr = snapshot.contractResult;
  const gm = snapshot.gapMatrix;
  return {
    dossierId: researchDossierId,
    runId: snapshot.run.id,
    ...(previous?.delegationId ? { delegationId: previous.delegationId } : {}),
    driverVersion: snapshot.run.driverVersion ?? previous?.driverVersion ?? 2,
    ...(previous?.mode ? { mode: previous.mode } : {}),
    state: snapshot.run.state,
    phase: snapshot.run.phase,
    round: snapshot.run.round,
    membersCount: snapshot.members.length,
    claimsCount: snapshot.claims.length,
    evidenceCount: snapshot.evidence.length,
    reportState: snapshot.report?.state ?? "",
    ...(snapshot.archiveState ? { archiveState: snapshot.archiveState } : {}),
    ...(cr ? { evidencePackVersion: cr.version, evidencePackRef: cr.evidencePackRef } : {}),
    ...(gm
      ? {
          targetsExamined: gm.targetsExamined,
          targetsMet: gm.targetsMet,
          targetsTotal: gm.targetsTotal,
        }
      : {}),
    confirmedPlanVersion: snapshot.plan?.version ?? previous?.confirmedPlanVersion ?? 0,
    finishRequested: previous?.finishRequested ?? false,
    startedAt: previous?.startedAt ?? snapshot.run.startedAt ?? at,
    updatedAt: at,
    error: "",
    ...(previous?.finishedAt ? { finishedAt: previous.finishedAt } : {}),
  };
}

function reportSummary(report: SwarmSnapshot["report"]): ScoutReportSummary | null {
  if (!report) return null;
  return {
    state: text(report.state, 40),
    verified: (Array.isArray(report.verified) ? report.verified : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 8),
    limits: (Array.isArray(report.limits) ? report.limits : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 8),
    gaps: (Array.isArray(report.gaps) ? report.gaps : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 8),
  };
}

function summarizeTocDigest(item: EvidencePackItem | null): string {
  if (!item) return "";
  const m = item.measurements ?? {};
  if (Array.isArray(m.toc) && m.toc.length) {
    const titles = (m.toc as unknown[])
      .map((entry) => (isRecord(entry) ? text(entry.title, 60) : ""))
      .filter(Boolean)
      .slice(0, 5);
    const pages = typeof m.pages === "number" ? `${m.pages}页 · ` : "";
    if (titles.length) return text(`${pages}${titles.join(" / ")}`, 360);
  }
  if (Array.isArray(m.headings) && m.headings.length) {
    const titles = (m.headings as unknown[])
      .map((entry) => (isRecord(entry) ? text(entry.title, 60) : ""))
      .filter(Boolean)
      .slice(0, 5);
    if (titles.length) return text(titles.join(" / "), 360);
  }
  if (typeof m.canonicalRepo === "string" && m.canonicalRepo) {
    const count = typeof m.sourceFileCount === "number" ? `（${m.sourceFileCount} 源码文件）` : "";
    return text(`${m.canonicalRepo}${count}`, 200);
  }
  if (typeof m.cueCount === "number" && m.cueCount > 0) {
    return `时间码字幕 ${m.cueCount} 段`;
  }
  return "";
}

function normUrl(raw: unknown): string {
  const s = text(raw, 800);
  if (!isHttpUrl(s)) return "";
  return s.replace(/\/+$/, "");
}

function matchManifestItem(
  manifest: EvidencePackManifest | null,
  candidate: {
    assetId?: string;
    url?: string;
    landingUrl?: string;
    bindings: MaterialBindingSummary[];
  },
): EvidencePackItem | null {
  if (!manifest?.items?.length) return null;
  const items = manifest.items;
  if (candidate.assetId) {
    const exact = items.find(
      (i) => i.itemId === candidate.assetId || i.sha256 === candidate.assetId || i.probeId === candidate.assetId,
    );
    if (exact) return exact;
  }
  const probeIds = new Set(candidate.bindings.flatMap((b) => b.probeIds));
  if (probeIds.size) {
    const byProbe = items.find((i) => i.probeId && probeIds.has(i.probeId));
    if (byProbe) return byProbe;
  }
  const evidenceIds = new Set(candidate.bindings.flatMap((b) => b.evidenceIds));
  if (evidenceIds.size) {
    const byEvidence = items.find((i) => i.evidenceId && evidenceIds.has(i.evidenceId));
    if (byEvidence) return byEvidence;
  }
  const urlNorm = normUrl(candidate.url);
  if (urlNorm) {
    const byUrl = items.find(
      (i) =>
        normUrl(i.finalUrl) === urlNorm ||
        normUrl(i.sourceUrl) === urlNorm ||
        normUrl(i.landingUrl) === urlNorm,
    );
    if (byUrl) return byUrl;
  }
  const landingNorm = normUrl(candidate.landingUrl);
  if (landingNorm) {
    const byLanding = items.find(
      (i) => normUrl(i.landingUrl) === landingNorm || normUrl(i.sourceUrl) === landingNorm,
    );
    if (byLanding) return byLanding;
  }
  return null;
}

function parseMaterialFromDelivery(
  raw: Record<string, unknown>,
  index: number,
  contractResult: ContractResult,
  manifest: EvidencePackManifest | null,
): MaterialItem | null {
  const title = text(raw.title, 200);
  if (!title) return null;
  const type = VALID_MATERIAL_TYPES.has(raw.type as MaterialType)
    ? (raw.type as MaterialType)
    : "corpus";
  const pointerPrefix = `/materials/${index}`;
  const bindings: MaterialBindingSummary[] = (contractResult.bindings ?? [])
    .filter(
      (b) => b.pointer === pointerPrefix || b.pointer.startsWith(`${pointerPrefix}/`),
    )
    .slice(0, 8)
    .map((b) => ({
      pointer: text(b.pointer, 160),
      status: text(b.status, 40),
      evidenceIds: stringList(b.evidenceIds, 12, 80),
      probeIds: stringList(b.probeIds, 12, 80),
    }));

  const rawUrl = text(raw.url, 600);
  const rawLanding = text(raw.landingUrl, 600);
  const rawAssetId = text(raw.assetId, 120);
  const matched = matchManifestItem(manifest, {
    assetId: rawAssetId || undefined,
    url: rawUrl || undefined,
    landingUrl: rawLanding || undefined,
    bindings,
  });

  const url = isHttpUrl(rawUrl)
    ? rawUrl
    : matched?.finalUrl && isHttpUrl(matched.finalUrl)
      ? matched.finalUrl
      : matched?.sourceUrl && isHttpUrl(matched.sourceUrl)
        ? matched.sourceUrl
        : "";
  const landingUrl = isHttpUrl(rawLanding)
    ? rawLanding
    : matched?.landingUrl && isHttpUrl(matched.landingUrl)
      ? matched.landingUrl
      : undefined;

  let status: MaterialStatus = ["kept", "need_upload", "dropped"].includes(
    text(raw.status, 20),
  )
    ? (raw.status as MaterialStatus)
    : "kept";
  const needsUpload = !!raw.needsUpload || status === "need_upload";
  if (needsUpload && status === "kept") status = "need_upload";
  if (!url && !needsUpload) return null;

  const levelTag = ["L1", "L2", "L3"].includes(text(raw.levelTag, 4))
    ? (text(raw.levelTag, 4) as Difficulty)
    : undefined;
  const targetIds = stringList(raw.targetIds, 12, 80);
  const assetId = rawAssetId || matched?.itemId || undefined;
  const probeStatus =
    text(raw.probeStatus, 40) ||
    (matched ? "passed" : bindings.some((b) => b.status === "verified") ? "verified" : needsUpload ? "need_upload" : undefined);
  const tocDigest = text(raw.tocDigest, 400) || summarizeTocDigest(matched) || undefined;
  const evidencePack: MaterialEvidencePackRef | undefined = matched
    ? {
        runId: contractResult.runId,
        version: contractResult.version,
        itemId: matched.itemId,
        kind: matched.kind,
      }
    : undefined;

  return {
    id: text(raw.tempKey, 40),
    type,
    title,
    source: text(raw.source, 160),
    url,
    ...(landingUrl ? { landingUrl } : {}),
    needsUpload,
    status,
    reason: text(raw.reason, 240),
    ...(levelTag ? { levelTag } : {}),
    ...(targetIds.length ? { targetIds } : {}),
    ...(typeof raw.hasSolutions === "boolean" ? { hasSolutions: raw.hasSolutions } : {}),
    ...(probeStatus ? { probeStatus } : {}),
    ...(raw.probeDetail ? { probeDetail: text(raw.probeDetail, 300) } : {}),
    ...(assetId ? { assetId } : {}),
    ...(tocDigest ? { tocDigest } : {}),
    ...(evidencePack ? { evidencePack } : {}),
    ...(bindings.length ? { bindings } : {}),
    excerpt: "",
    uploaded: false,
  };
}

/** 课程台的 Swarm v2 群研服务。 */
export class CurriculumSwarmService {
  private readonly options: CurriculumSwarmOptions;
  private readonly pollers = new Map<string, { timer: NodeJS.Timeout }>();
  private readonly applying = new Set<string>();
  private readonly now: () => Date;
  private stopped = false;

  constructor(options: CurriculumSwarmOptions) {
    if (!options?.db || !options.swarm || !options.store)
      throw new ApiFailure(
        "CURRICULUM_SWARM_NOT_CONFIGURED",
        503,
        "群研依赖未注入，课程台暂时无法派研。",
      );
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  private resolveDriver(): SwarmDriver | undefined {
    const d = this.options.driver;
    return typeof d === "function" ? d() : d;
  }

  private async readBinding(
    accountId: string,
    dossierId: string,
  ): Promise<ScoutBinding | null> {
    return this.options.db.withAccountSnapshot(accountId, async (client) => {
      const row = (
        await client.query(
          `select research_dossier_id,run_id from curriculum_scout_binding
            where account_id=$1 and curriculum_dossier_id=$2
            order by created_at desc limit 1`,
          [accountId, dossierId],
        )
      ).rows[0];
      if (!row) return null;
      return {
        researchDossierId: String(row.research_dossier_id),
        runId: String(row.run_id),
      };
    });
  }

  private async recordBinding(
    accountId: string,
    dossierId: string,
    researchDossierId: string,
    runId: string,
  ): Promise<void> {
    await this.options.db.withAccount(accountId, async (client) => {
      await client.query(
        `insert into curriculum_scout_binding
           (account_id,curriculum_dossier_id,research_dossier_id,run_id)
         values($1,$2,$3,$4)
         on conflict (account_id,curriculum_dossier_id,run_id)
         do update set research_dossier_id=excluded.research_dossier_id,updated_at=now()`,
        [accountId, dossierId, researchDossierId, runId],
      );
    });
  }

  private async snapshotOf(
    accountId: string,
    runId: string,
  ): Promise<SwarmSnapshot | null> {
    try {
      return await this.options.swarm.snapshot(accountId, runId, { readOnly: true });
    } catch {
      return null;
    }
  }

  private async dispatchV2Contract(input: {
    accountId: string;
    dossierId: string;
    contract: SwarmContract;
    mode: CurriculumSwarmMode;
    targetId?: string;
    gapKind?: CurriculumGapKind;
    idempotencyKey?: string;
  }): Promise<DispatchedDelegationOutcome> {
    const validated = validateSwarmContract(input.contract);
    const idempotencyKey =
      input.idempotencyKey ||
      `curr:${input.mode}:${input.dossierId}:${input.targetId ?? "all"}:${randomUUID()}`;
    const outcome = this.options.dispatchContract
      ? await this.options.dispatchContract({
          accountId: input.accountId,
          dossierId: input.dossierId,
          question: validated.question,
          contract: validated,
          idempotencyKey,
        })
      : await dispatchDelegation(
          this.options.db,
          input.accountId,
          {
            fromBench: "curriculum",
            fromDossierId: input.dossierId,
            question: validated.question,
            contract: validated,
            idempotencyKey,
          },
          {
            createDossier: async (client, acct, dossierInput) => {
              const dossier = await createDossier(client, acct, dossierInput, "page");
              return { id: String(dossier.id) };
            },
            createRun: async (client, acct, runInput) => {
              const created = await this.options.swarm.createRun(
                client,
                acct,
                runInput.dossierId,
                runInput.question,
                {
                  contract: runInput.contract ?? validated,
                  autoPlan: true,
                  enqueueStart: false,
                  requireFresh: runInput.requireFresh,
                  blueprintRoutes: runInput.blueprintRoutes,
                },
              );
              return { runId: created.runId };
            },
          },
        );
    await this.recordBinding(
      input.accountId,
      input.dossierId,
      outcome.researchDossierId,
      outcome.runId,
    ).catch(() => undefined);
    await this.resolveDriver()?.tick?.().catch(() => undefined);
    return outcome;
  }

  /**
   * 场景 1：立项建库（mode: "discovery"）。已有活跃 run 时只投影，不重复派发。
   */
  async startScout(
    accountId: string,
    dossierId: string,
    input: { force?: boolean } = {},
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    if (!project.contractConfirmed)
      throw new ApiFailure(
        "CONTRACT_NOT_CONFIRMED",
        400,
        "请先在 01 确认检索契约。",
      );

    const binding = await this.readBinding(accountId, dossierId);
    const existingRunId = project.scout?.swarm?.runId ?? binding?.runId;
    if (existingRunId) {
      const snapshot = await this.snapshotOf(accountId, existingRunId);
      const active = !!snapshot && ACTIVE_STATES.has(snapshot.run.state);
      if (!input.force || active) {
        if (snapshot) {
          const researchId =
            project.scout?.swarm?.dossierId ??
            binding?.researchDossierId ??
            snapshot.run.dossierId;
          const updated = await this.options.store.mutate(
            accountId,
            dossierId,
            (current) => {
              const stats = swarmStats(snapshot, current.scout?.swarm, researchId);
              if (!current.scout) {
                current.scout = {
                  status: "running",
                  source: "reinlab-swarm-v2",
                  at: this.now().toISOString(),
                  summary: "",
                  error: "",
                  swarm: stats,
                };
              } else {
                current.scout.swarm = stats;
                if (!TERMINAL_STATES.has(snapshot.run.state))
                  current.scout.status = "running";
                current.scout.error = "";
              }
              if (snapshot.gapMatrix?.cells?.length) {
                current.scout.gaps = projectGaps(snapshot.gapMatrix.cells);
              }
            },
          );
          if (currentIsActive(updated.scout)) this.ensurePoller(accountId, dossierId);
          return toPublicView(updated);
        }
        if (currentIsActive(project.scout)) this.ensurePoller(accountId, dossierId);
        return toPublicView(project);
      }
    }

    const contract = buildDiscoveryContract(project);
    const dispatched = await this.dispatchV2Contract({
      accountId,
      dossierId,
      contract,
      mode: "discovery",
    });

    const startedAt = this.now().toISOString();
    const saved = await this.options.store.mutate(accountId, dossierId, (current) => {
      current.scout = {
        ...(current.scout ?? {}),
        status: "running",
        source: "reinlab-swarm-v2",
        at: startedAt,
        error: "",
        lastAction: {
          mode: "discovery",
          runId: dispatched.runId,
          delegationId: dispatched.delegationId,
          at: startedAt,
        },
        swarm: {
          dossierId: dispatched.researchDossierId,
          runId: dispatched.runId,
          delegationId: dispatched.delegationId,
          driverVersion: 2,
          mode: "discovery",
          state: "running",
          phase: "independent",
          round: 0,
          membersCount: 0,
          claimsCount: 0,
          evidenceCount: 0,
          reportState: "",
          confirmedPlanVersion: 1,
          finishRequested: false,
          startedAt,
          updatedAt: startedAt,
          error: "",
        },
      };
      current.step = Math.max(current.step, 2) as CurriculumProject["step"];
    });
    if (this.options.background !== false)
      this.ensurePoller(accountId, dossierId);
    return toPublicView(saved);
  }

  /**
   * 场景 2：02 材料复检与 1-hop 深挖（mode: "audit"，targetId = material.id）。
   */
  async auditMaterials(
    accountId: string,
    dossierId: string,
    input: AuditMaterialsInput = {},
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    if (currentIsActive(project.scout) && !input.force) {
      return toPublicView(project);
    }
    const contract = buildAuditContract(project, input.materialIds);
    const dispatched = await this.dispatchV2Contract({
      accountId,
      dossierId,
      contract,
      mode: "audit",
    });
    const startedAt = this.now().toISOString();
    const saved = await this.options.store.mutate(accountId, dossierId, (current) => {
      current.scout = {
        ...(current.scout ?? {}),
        status: "running",
        source: "reinlab-swarm-v2",
        at: startedAt,
        error: "",
        lastAction: {
          mode: "audit",
          runId: dispatched.runId,
          delegationId: dispatched.delegationId,
          at: startedAt,
        },
        swarm: {
          dossierId: dispatched.researchDossierId,
          runId: dispatched.runId,
          delegationId: dispatched.delegationId,
          driverVersion: 2,
          mode: "audit",
          state: "running",
          phase: "independent",
          round: 0,
          membersCount: 0,
          claimsCount: 0,
          evidenceCount: 0,
          reportState: "",
          confirmedPlanVersion: 1,
          finishRequested: false,
          startedAt,
          updatedAt: startedAt,
          error: "",
        },
      };
    });
    if (this.options.background !== false)
      this.ensurePoller(accountId, dossierId);
    return toPublicView(saved);
  }

  /**
   * 场景 3：02/03/04 单单元 / 单缺口补件（mode: "supplement"，targetId + gapKind）。
   */
  async supplementGap(
    accountId: string,
    dossierId: string,
    input: SupplementGapInput,
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    if (currentIsActive(project.scout) && !input.force) {
      return toPublicView(project);
    }
    const contract = buildSupplementContract(project, input);
    const dispatched = await this.dispatchV2Contract({
      accountId,
      dossierId,
      contract,
      mode: "supplement",
      targetId: input.targetId,
      gapKind: input.gapKind,
    });
    const startedAt = this.now().toISOString();
    const saved = await this.options.store.mutate(accountId, dossierId, (current) => {
      current.scout = {
        ...(current.scout ?? {}),
        status: "running",
        source: "reinlab-swarm-v2",
        at: startedAt,
        error: "",
        lastAction: {
          mode: "supplement",
          runId: dispatched.runId,
          delegationId: dispatched.delegationId,
          targetId: input.targetId,
          gapKind: input.gapKind,
          at: startedAt,
        },
        swarm: {
          dossierId: dispatched.researchDossierId,
          runId: dispatched.runId,
          delegationId: dispatched.delegationId,
          driverVersion: 2,
          mode: "supplement",
          state: "running",
          phase: "independent",
          round: 0,
          membersCount: 0,
          claimsCount: 0,
          evidenceCount: 0,
          reportState: "",
          confirmedPlanVersion: 1,
          finishRequested: false,
          startedAt,
          updatedAt: startedAt,
          error: "",
        },
      };
    });
    if (this.options.background !== false)
      this.ensurePoller(accountId, dossierId);
    return toPublicView(saved);
  }

  /**
   * 轮询只读快照；待 Swarm v2 发布 ContractResult + Evidence Pack 后直接入库，不做二次 LLM 规范化。
   */
  async pollScout(
    accountId: string,
    dossierId: string,
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    const binding = await this.readBinding(accountId, dossierId);
    const runId = project.scout?.swarm?.runId ?? binding?.runId;
    if (!runId)
      throw new ApiFailure("NO_SWARM", 400, "尚未派出群研。");
    const researchId =
      project.scout?.swarm?.dossierId ?? binding?.researchDossierId ?? "";
    if (project.scout?.status === "done" && project.scout.swarm?.runId === runId) {
      this.clearPoller(accountId, dossierId);
      return toPublicView(project);
    }

    const snapshot = await this.snapshotOf(accountId, runId);
    if (!snapshot) {
      const failure = await this.options.store.mutate(
        accountId,
        dossierId,
        (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.swarm = {
            ...(current.scout.swarm as ScoutSwarmState),
            error: "读取群研快照失败，稍后自动重试。",
            updatedAt: nowIso(),
          };
        },
      );
      return toPublicView(failure);
    }

    const stats = swarmStats(snapshot, project.scout?.swarm, researchId);
    const liveGaps = snapshot.gapMatrix?.cells
      ? projectGaps(snapshot.gapMatrix.cells)
      : undefined;

    const updated = await this.options.store.mutate(accountId, dossierId, (current) => {
      if (current.scout?.swarm?.runId && current.scout.swarm.runId !== runId)
        return;
      if (!current.scout) {
        current.scout = {
          status: "running",
          source: "reinlab-swarm-v2",
          at: this.now().toISOString(),
          summary: "",
          error: "",
          swarm: stats,
          ...(liveGaps ? { gaps: liveGaps } : {}),
        };
        return;
      }
      if (current.scout.status === "done") return;
      current.scout.swarm = stats;
      if (liveGaps) current.scout.gaps = liveGaps;
    });

    const terminal =
      TERMINAL_STATES.has(snapshot.run.state) ||
      (snapshot.report?.state === "final" && !ACTIVE_STATES.has(snapshot.run.state));

    // v2 发布前 archiveState 可能短暂停留 pending，等待发布事务落盘。
    if (!terminal || snapshot.archiveState === "pending") {
      if (this.options.background !== false)
        this.ensurePoller(accountId, dossierId);
      return toPublicView(updated);
    }

    this.clearPoller(accountId, dossierId);
    if (snapshot.contractResult) {
      await this.applyContractResult(accountId, dossierId, runId, snapshot);
    } else {
      await this.options.store.mutate(accountId, dossierId, (current) => {
        if (current.scout?.swarm?.runId !== runId) return;
        const failed = FAILED_STATES.has(snapshot.run.state);
        const archiveFailed = snapshot.archiveState === "failed";
        current.scout.status = "error";
        current.scout.error = archiveFailed
          ? `群研证据包发布失败（runId=${runId}），未写入材料池。`
          : `${
              failed ? "群研以失败状态结束" : "群研尚未产出结构化 ContractResult"
            }（runId=${runId}；证据 ${snapshot.evidence.length} 条、结论 ${snapshot.claims.length} 条），未生成材料。`;
        current.scout.swarm = {
          ...(current.scout.swarm as ScoutSwarmState),
          state: snapshot.run.state,
          updatedAt: nowIso(),
          error: current.scout.error,
        };
      });
    }
    return toPublicView(await this.options.store.read(accountId, dossierId));
  }

  /**
   * 显式收尾：向 SwarmDriver 发 finish 干预并唤醒一拍；若已有 ContractResult 直接入库。
   */
  async finishScout(
    accountId: string,
    dossierId: string,
  ): Promise<CurriculumPublicView> {
    const project = await this.options.store.read(accountId, dossierId);
    const binding = await this.readBinding(accountId, dossierId);
    const runId = project.scout?.swarm?.runId ?? binding?.runId;
    if (!runId)
      throw new ApiFailure("NO_SWARM", 400, "尚未派出群研。");
    if (project.scout?.status === "done" && project.scout.swarm?.runId === runId)
      return toPublicView(project);

    let snapshot = await this.snapshotOf(accountId, runId);
    let interventionError = "";
    if (snapshot && !TERMINAL_STATES.has(snapshot.run.state)) {
      try {
        await this.options.swarm.createIntervention(accountId, runId, {
          kind: "finish",
          text: FINISH_TEXT,
        });
        await this.resolveDriver()?.tick?.().catch(() => undefined);
      } catch (failure) {
        interventionError = errorText(failure);
      }
      snapshot = (await this.snapshotOf(accountId, runId)) ?? snapshot;
    }
    if (!snapshot) {
      throw new ApiFailure(
        "SWARM_SNAPSHOT_FAILED",
        502,
        `读取群研快照失败（runId=${runId}），委托仍保留，可稍后重试。`,
      );
    }

    if (snapshot.contractResult && snapshot.archiveState !== "pending") {
      this.clearPoller(accountId, dossierId);
      await this.applyContractResult(accountId, dossierId, runId, snapshot);
      return toPublicView(await this.options.store.read(accountId, dossierId));
    }

    const researchId =
      project.scout?.swarm?.dossierId ?? binding?.researchDossierId ?? snapshot.run.dossierId;
    const updated = await this.options.store.mutate(accountId, dossierId, (current) => {
      if (current.scout?.swarm?.runId && current.scout.swarm.runId !== runId) return;
      const stats = {
        ...swarmStats(snapshot, current.scout?.swarm, researchId),
        finishRequested: true,
        error: interventionError,
      };
      if (!current.scout) {
        current.scout = {
          status: "running",
          source: "reinlab-swarm-v2",
          at: this.now().toISOString(),
          summary: "",
          error: "",
          swarm: stats,
        };
      } else {
        current.scout.swarm = stats;
      }
    });
    if (this.options.background !== false)
      this.ensurePoller(accountId, dossierId);
    return toPublicView(updated);
  }

  /**
   * 消费 Swarm v2 的 ContractResult + bindings + EvidencePackManifest 入库（零二次 LLM 规范化）。
   */
  private async applyContractResult(
    accountId: string,
    dossierId: string,
    runId: string,
    snapshot: SwarmSnapshot,
  ): Promise<boolean> {
    const lockKey = `${accountId}:${dossierId}:${runId}`;
    if (this.applying.has(lockKey)) return false;
    this.applying.add(lockKey);
    try {
      const cr = snapshot.contractResult;
      if (!cr || !isRecord(cr.data)) {
        const reason = cr?.schemaErrors?.length
          ? `交付校验未通过：${cr.schemaErrors.slice(0, 3).join("；")}`
          : "ContractResult.data 为空";
        await this.options.store.mutate(accountId, dossierId, (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.status = "error";
          current.scout.error = `群研结构化交付不可用（runId=${runId}）：${reason}。`;
          if (cr?.gaps?.length) current.scout.gaps = projectGaps(cr.gaps);
        });
        return false;
      }

      const readManifestFn = this.options.readManifest ?? defaultReadManifest;
      const manifest = await readManifestFn({
        account: accountId,
        runId: cr.runId,
        version: cr.version,
      }).catch(() => null);

      const data = cr.data;
      const rawMaterials = Array.isArray(data.materials) ? data.materials : [];
      const parsedMaterials: MaterialItem[] = [];
      for (let i = 0; i < Math.min(rawMaterials.length, 120); i += 1) {
        const entry = rawMaterials[i];
        if (!isRecord(entry)) continue;
        const item = parseMaterialFromDelivery(entry, i, cr, manifest);
        if (item) parsedMaterials.push(item);
      }

      const syllabi: SyllabusEntry[] = (Array.isArray(data.syllabi) ? data.syllabi : [])
        .slice(0, 24)
        .filter(isRecord)
        .map((entry, index) => ({
          id: `S${index + 1}`,
          university: text(entry.university, 120),
          course: text(entry.course, 200),
          modules: stringList(entry.modules, 20, 160),
          url: isHttpUrl(entry.url) ? text(entry.url, 800) : "",
        }))
        .filter((s) => s.course);

      const perspectives: ScoutPerspective[] = (
        Array.isArray(data.perspectives) ? data.perspectives : []
      )
        .slice(0, 5)
        .filter(isRecord)
        .map((entry) => ({
          name: text(entry.name, 40),
          note: text(entry.note, 800),
        }))
        .filter((p) => p.name);

      const moduleAlignment: ModuleAlignmentItem[] = (
        Array.isArray(data.moduleAlignment) ? data.moduleAlignment : []
      )
        .slice(0, 24)
        .filter(isRecord)
        .map((entry) => ({
          moduleTitle: text(entry.moduleTitle, 160),
          ...(entry.levelTag && ["L1", "L2", "L3"].includes(String(entry.levelTag))
            ? { levelTag: String(entry.levelTag) as Difficulty }
            : {}),
          materialKeys: stringList(entry.materialKeys, 24, 60),
          ...(entry.notes ? { notes: text(entry.notes, 400) } : {}),
        }))
        .filter((m) => m.moduleTitle);

      const knownPitfalls: KnownPitfallItem[] = (
        Array.isArray(data.knownPitfalls) ? data.knownPitfalls : []
      )
        .slice(0, 36)
        .filter(isRecord)
        .map((entry) => ({
          topic: text(entry.topic, 120),
          misconception: text(entry.misconception, 400),
          ...(entry.levelTag && ["L1", "L2", "L3"].includes(String(entry.levelTag))
            ? { levelTag: String(entry.levelTag) as Difficulty }
            : {}),
        }))
        .filter((p) => p.topic && p.misconception);

      const gaps = projectGaps(
        cr.gaps?.length ? cr.gaps : snapshot.gapMatrix?.cells,
      );

      if (!parsedMaterials.length) {
        await this.options.store.mutate(accountId, dossierId, (current) => {
          if (current.scout?.swarm?.runId !== runId) return;
          current.scout.status = "error";
          current.scout.error = `群研交付未包含有效材料（runId=${runId}），未编造任何条目。`;
          current.scout.gaps = gaps;
        });
        return false;
      }

      await this.options.store.mutate(accountId, dossierId, (current) => {
        if (current.scout?.swarm?.runId !== runId) return;
        if (current.scout.status === "done") return;

        const mode: CurriculumSwarmMode =
          current.scout.swarm?.mode ??
          current.scout.lastAction?.mode ??
          (snapshot.contract?.mode as CurriculumSwarmMode) ??
          "discovery";

        if (mode === "audit") {
          // 02 复检深挖：按 targetIds / tempKey / URL 原地更新既有材料，保留其余材料。
          const updatedList = current.materials.map((existing) => ({ ...existing }));
          for (const incoming of parsedMaterials) {
            const matchIdx = updatedList.findIndex(
              (m) =>
                (incoming.targetIds?.includes(m.id)) ||
                (incoming.id && m.id === incoming.id) ||
                (incoming.landingUrl && normUrl(m.url) === normUrl(incoming.landingUrl)) ||
                (incoming.url && normUrl(m.url) === normUrl(incoming.url)),
            );
            if (matchIdx >= 0) {
              const prev = updatedList[matchIdx];
              updatedList[matchIdx] = {
                ...prev,
                url: incoming.url || prev.url,
                landingUrl: incoming.landingUrl ?? prev.landingUrl ?? (incoming.url && incoming.url !== prev.url ? prev.url : undefined),
                status: incoming.status,
                needsUpload: incoming.needsUpload,
                reason: incoming.reason || prev.reason,
                levelTag: incoming.levelTag ?? prev.levelTag,
                hasSolutions: incoming.hasSolutions ?? prev.hasSolutions,
                probeStatus: incoming.probeStatus ?? prev.probeStatus,
                probeDetail: incoming.probeDetail ?? prev.probeDetail,
                assetId: incoming.assetId ?? prev.assetId,
                tocDigest: incoming.tocDigest ?? prev.tocDigest,
                evidencePack: incoming.evidencePack ?? prev.evidencePack,
                bindings: incoming.bindings?.length ? incoming.bindings : prev.bindings,
              };
            }
          }
          current.materials = updatedList;
        } else if (mode === "supplement") {
          // 02/03/04 单缺口补件：追加去重，若目标对应节点 U1..U6 则自动挂载到 node.boundMaterials。
          const existing = current.materials.map((m) => ({ ...m }));
          const usedIds = new Set(existing.map((m) => m.id));
          const usedUrls = new Set(existing.map((m) => normUrl(m.url)).filter(Boolean));
          let nextNo = existing.length + 1;
          const addedIds: string[] = [];
          const nextId = (): string => {
            while (true) {
              const candidate = `M${String(nextNo).padStart(2, "0")}`;
              nextNo += 1;
              if (!usedIds.has(candidate)) {
                usedIds.add(candidate);
                return candidate;
              }
            }
          };
          for (const incoming of parsedMaterials) {
            const u = normUrl(incoming.url);
            if (u && usedUrls.has(u)) {
              const idx = existing.findIndex((m) => normUrl(m.url) === u);
              if (idx >= 0) {
                existing[idx] = {
                  ...existing[idx],
                  assetId: incoming.assetId ?? existing[idx].assetId,
                  tocDigest: incoming.tocDigest ?? existing[idx].tocDigest,
                  probeStatus: incoming.probeStatus ?? existing[idx].probeStatus,
                  evidencePack: incoming.evidencePack ?? existing[idx].evidencePack,
                  bindings: incoming.bindings?.length ? incoming.bindings : existing[idx].bindings,
                };
                if (existing[idx].status === "kept") addedIds.push(existing[idx].id);
              }
              continue;
            }
            const assignedId = nextId();
            if (u) usedUrls.add(u);
            existing.push({ ...incoming, id: assignedId, origin: "gap_swarm" });
            if (incoming.status === "kept") addedIds.push(assignedId);
          }
          current.materials = existing;
          const targetId = current.scout.lastAction?.targetId;
          if (targetId && addedIds.length) {
            const targetNode = current.nodes.find((n) => n.id === targetId);
            if (targetNode) {
              for (const mid of addedIds) {
                if (!targetNode.boundMaterials.includes(mid))
                  targetNode.boundMaterials.push(mid);
              }
            }
          }
        } else {
          // discovery：绝对保留全部用户上传原材，融合新一轮结构化藏书与 GAP 补基材料。
          const isGapMode = Boolean(
            current.gapDiagnosis?.completed && current.gapDiagnosis.useSwarmForGaps !== false,
          );
          const uploads = current.materials
            .filter((m) => m.uploaded || m.origin === "user_upload")
            .map((m) => ({ ...m, origin: "user_upload" as const }));
          const fetched = parsedMaterials.map((m) => ({
            ...m,
            origin: (isGapMode ? "gap_swarm" : "discovery") as "gap_swarm" | "discovery",
          }));
          const merged: MaterialItem[] = [...uploads, ...fetched].map(
            (material, index) => ({
              ...material,
              id:
                material.uploaded || material.origin === "user_upload"
                  ? text(material.id, 40)
                  : `M${String(index + 1).padStart(2, "0")}`,
            }),
          );
          const seen = new Set<string>();
          merged.forEach((m, index) => {
            if (seen.has(m.id)) m.id = `M${String(index + 1).padStart(2, "0")}x`;
            seen.add(m.id);
          });
          current.materials = merged;
          if (syllabi.length) current.syllabi = syllabi;
        }

        const keptUrlCount = current.materials.filter((m) => isHttpUrl(m.url)).length;
        current.scout = {
          ...(current.scout as ScoutState),
          status: "done",
          source: "reinlab-swarm-v2",
          at: nowIso(),
          error: "",
          summary: text(data.summary, 1_200) || current.scout.summary || "",
          ...(perspectives.length ? { perspectives } : {}),
          report: reportSummary(snapshot.report),
          rawCount: snapshot.evidence.length,
          urlCount: keptUrlCount,
          droppedFabricatedUrls: 0,
          gaps,
          ...(moduleAlignment.length ? { moduleAlignment } : {}),
          ...(knownPitfalls.length ? { knownPitfalls } : {}),
          bindingsCount: cr.bindings?.length ?? 0,
          evidencePack: {
            runId: cr.runId,
            version: cr.version,
            reportRef: cr.reportRef,
            itemCount: manifest?.items?.length ?? 0,
          },
          swarm: {
            ...swarmStats(
              snapshot,
              current.scout?.swarm,
              current.scout?.swarm?.dossierId ?? snapshot.run.dossierId,
            ),
            finishedAt: nowIso(),
            error: "",
          },
        };
        current.step = Math.max(current.step, 2) as CurriculumProject["step"];
      });
      return true;
    } finally {
      this.applying.delete(lockKey);
    }
  }

  /** 启动时按账户/档案复核归属，为仍在运行的课程群研恢复观察。 */
  async recoverScouts(
    verifyOwnership: (accountId: string, dossierId: string) => Promise<boolean>,
  ): Promise<number> {
    const projects = await this.options.store.listProjects();
    let recovered = 0;
    for (const stored of projects) {
      const scout = stored.project.scout;
      if (!scout?.swarm?.runId) continue;
      if (!currentIsActive(scout)) continue;
      let owned = false;
      try {
        owned = await verifyOwnership(stored.accountId, stored.dossierId);
      } catch {
        owned = false;
      }
      if (!owned) continue;
      this.ensurePoller(stored.accountId, stored.dossierId);
      recovered += 1;
    }
    return recovered;
  }

  private ensurePoller(accountId: string, dossierId: string): void {
    if (this.options.background === false || this.stopped) return;
    const key = `${accountId}:${dossierId}`;
    if (this.pollers.has(key)) return;
    const tick = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        const view = await this.pollScout(accountId, dossierId);
        const scout = view.scout;
        if (!scout || scout.status === "done" || scout.status === "error") {
          this.clearPoller(accountId, dossierId);
          return;
        }
      } catch {
        // 单轮失败继续，绝不伪造收尾。
      }
      if (!this.pollers.has(key)) return;
      const next = setTimeout(() => void tick(), this.options.pollDelayMs ?? 3_000);
      next.unref?.();
      const current = this.pollers.get(key);
      if (current) current.timer = next;
    };
    const first = setTimeout(() => void tick(), 1_500);
    first.unref?.();
    this.pollers.set(key, { timer: first });
  }

  private clearPoller(accountId: string, dossierId: string): void {
    const key = `${accountId}:${dossierId}`;
    const record = this.pollers.get(key);
    if (record) clearTimeout(record.timer);
    this.pollers.delete(key);
  }

  stop(): void {
    this.stopped = true;
    for (const record of this.pollers.values()) clearTimeout(record.timer);
    this.pollers.clear();
    this.applying.clear();
  }
}

function currentIsActive(scout: ScoutState | null | undefined): boolean {
  return scout?.status === "running" || scout?.status === "normalizing";
}

export function createCurriculumSwarm(
  options: CurriculumSwarmOptions,
): CurriculumSwarmService {
  return new CurriculumSwarmService(options);
}

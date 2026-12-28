/**
 * 定向回炉补洞（Remediation Patch）。
 *
 * 费曼复述或闭卷实战未通过时，由考官/导师依据失败概念、错因与薄弱点生成一张
 * 结构化补洞卡（讲解要点 + 具体例子 + 微练题 + 对应微课/材料锚点）。学习者完成
 * 微练并通过后，补洞卡进入 retest_ready，直接把节点送回定向复考（费曼或闭卷）。
 * 模型不可用或返回非法 JSON 时有确定性结构化兜底，绝不因补洞失败而崩溃。
 */
import { randomUUID } from "node:crypto";
import { ApiFailure } from "../api/errors";
import { buildTeachingBrief } from "./cognitive";
import type { ModelService } from "./models";
import { toPublicView, type CurriculumStore } from "./store";
import {
  ensureLearnerProfile,
  isRecord,
  nowIso,
  stringList,
  text,
  type CurriculumNode,
  type CurriculumProject,
  type CurriculumPublicView,
  type MasteryState,
  type RemediationPatch,
} from "./types";

const REMEDIATION_PATCH_SYSTEM = `你是 ReinLab 课程台的「定向补洞导师」。学习者刚刚在费曼复述或闭卷实战中未通过，你要根据失败概念、错因与薄弱点，生成一张精准、可立刻照着练的补洞卡，而不是重复整节课。

要求：
- explanation：用 2–4 句直击失败概念的本质与最容易混淆的边界，禁止堆砌空话。
- example：给一个具体、可核对的小例子（可带换数据后的数字/情境），帮学习者看清为什么错。
- exercise：出 1 道极短补洞微练（50–150 字可答），必须能验证薄弱点是否真的补齐，不要出整卷题。
- lessonNos：从给定微课目录里选 1–3 节最相关的节号（如 ["02"]），只能引用目录中真实存在的节号。
- materialIds：从给定材料 id 里选 0–3 个最相关锚点，只能引用真实材料 id。
只输出 JSON：{"explanation":"","example":"","exercise":"","lessonNos":[],"materialIds":[]}`;

const REMEDIATION_GRADE_SYSTEM = `你是 ReinLab 课程台的「补洞微练判卷老师」。请严格评判学习者对补洞微练的回答，判断其是否真正补上了薄弱概念与边界条件。

规则：
- 空白、敷衍（如「懂了」「是的」）、只背结论不解释、仍存在关键概念错误的，一律 passed=false。
- 能用自己的话讲清核心概念、给出正确例子/边界并回应补洞题要求的，passed=true。
- feedback 用 1–3 句指出对在哪里或还缺什么，不要只给冷冰冰的分数。
只输出 JSON：{"passed":true,"feedback":""}`;

function findNode(project: CurriculumProject, nodeId: string): CurriculumNode {
  const node = project.nodes.find((item) => item.id === nodeId);
  if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
  return node;
}

function lessonNoList(node: CurriculumNode): string[] {
  return (node.lessons ?? []).map((lesson) => lesson.no);
}

function lessonTitleLines(node: CurriculumNode): string {
  const lines = (node.lessons ?? [])
    .map((lesson) => `${lesson.no}《${lesson.title}》`)
    .join("；");
  return lines || "（本单元尚未规划微课目录）";
}

function availableMaterialIds(project: CurriculumProject, node: CurriculumNode): string[] {
  const bound = new Set(node.boundMaterials ?? []);
  const ordered = [
    ...project.materials.filter((material) => bound.has(material.id)),
    ...project.materials.filter(
      (material) => !bound.has(material.id) && material.status === "kept",
    ),
  ];
  const ids: string[] = [];
  for (const material of ordered) {
    if (!ids.includes(material.id)) ids.push(material.id);
    if (ids.length >= 6) break;
  }
  return ids;
}

function materialBriefForPatch(
  project: CurriculumProject,
  node: CurriculumNode,
): string {
  const bound = new Set(node.boundMaterials ?? []);
  const ordered = [
    ...project.materials.filter((material) => bound.has(material.id)),
    ...project.materials.filter(
      (material) => !bound.has(material.id) && material.status === "kept",
    ),
  ];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const material of ordered) {
    if (seen.has(material.id)) continue;
    seen.add(material.id);
    const excerpt = material.excerpt ? `｜节选：${text(material.excerpt, 700)}` : "";
    lines.push(
      `[${material.id}] (${material.type}) ${material.title} — ${material.source || ""}${excerpt}`,
    );
    if (lines.length >= 4) break;
  }
  return lines.join("\n") || "（无绑定材料）";
}

function fallbackLessonNos(
  node: CurriculumNode,
  failedConceptIds: string[],
): string[] {
  const lessons = node.lessons ?? [];
  if (!lessons.length) return [];
  const wanted = new Set(failedConceptIds);
  const matched = lessons.filter((lesson) =>
    (lesson.conceptIds ?? []).some((conceptId) => wanted.has(conceptId)),
  );
  return (matched.length ? matched : lessons).slice(0, 2).map((lesson) => lesson.no);
}

function fallbackMaterialIds(
  project: CurriculumProject,
  node: CurriculumNode,
): string[] {
  const bound = (node.boundMaterials ?? []).filter((materialId) =>
    project.materials.some((material) => material.id === materialId),
  );
  if (bound.length) return bound.slice(0, 3);
  return availableMaterialIds(project, node).slice(0, 3);
}

function conceptsLabel(failedConceptIds: string[], weakPoints: string[]): string {
  const labels = [...failedConceptIds, ...weakPoints]
    .map((item) => text(item, 80))
    .filter(Boolean);
  return labels.length ? labels.slice(0, 4).join("、") : "本单元核心概念与边界条件";
}

function clamp(vector: string[], max: number): string[] {
  return vector.slice(0, max);
}

export interface CreateRemediationPatchInput {
  models: ModelService;
  accountId: string;
  project: CurriculumProject;
  node: CurriculumNode;
  source: "teachback" | "practical";
  failedConceptIds: string[];
  errorTypes: string[];
  weakPoints: string[];
}

export async function createRemediationPatch(
  input: CreateRemediationPatchInput,
): Promise<RemediationPatch> {
  const {
    models,
    accountId,
    project,
    node,
    source,
    failedConceptIds,
    errorTypes,
    weakPoints,
  } = input;
  const concepts = stringList(failedConceptIds, 12, 160);
  const errors = stringList(errorTypes, 12, 80);
  const weak = stringList(weakPoints, 12, 200);
  const profile = ensureLearnerProfile(project);
  const allLessons = lessonNoList(node);
  const materialIdsAvailable = availableMaterialIds(project, node);
  const label = conceptsLabel(concepts, weak);

  let explanation = "";
  let example = "";
  let exercise = "";
  let lessonNos: string[] = [];
  let materialIds: string[] = [];

  try {
    const result = await models.callLLM<Record<string, unknown>>(accountId, {
      system: REMEDIATION_PATCH_SYSTEM,
      json: true,
      temperature: 0.25,
      maxTokens: 1_600,
      purpose: "remediation-patch",
      messages: [
        {
          role: "user",
          content: `学习主题：${project.subject}
${buildTeachingBrief(profile, "tutor")}
单元 ${node.id}《${node.title}》：${node.summary}
单元目标：\n${node.objectives.map((item, index) => `${index + 1}. ${item}`).join("\n")}
失败来源：${source === "teachback" ? "费曼复述未通过" : "闭卷实战未通过"}
失败概念：${concepts.join("、") || "（未单列）"}
错因：${errors.join("、") || "（未单列）"}
薄弱点：${weak.join("、") || "（未单列）"}
微课目录：${lessonTitleLines(node)}
可引用材料：\n${materialBriefForPatch(project, node)}`,
        },
      ],
    });
    const content = isRecord(result?.content) ? result.content : {};
    explanation = text(content.explanation, 2_000);
    example = text(content.example, 2_000);
    exercise = text(content.exercise, 2_000);
    const rawLessonNos = stringList(content.lessonNos, 12, 12);
    lessonNos = allLessons.length
      ? rawLessonNos.filter((no) => allLessons.includes(no))
      : [];
    const rawMaterialIds = stringList(content.materialIds, 12, 80);
    materialIds = rawMaterialIds.filter((id) => materialIdsAvailable.includes(id));
  } catch {
    // 确定性兜底在下面统一补齐；补洞绝不因模型失败而崩溃。
  }

  if (!explanation) {
    explanation = `本次卡点是「${label}」。回到 ${node.id}《${node.title}》的核心定义，先分清概念成立的前提条件与常见误解，再对照单元目标逐条自检：${node.objectives.slice(0, 2).join("；") || "能用自己的话解释并举例"}。`;
  }
  if (!example) {
    example = `以本单元最常见的情境为例：把「${label}」放进一个具体小例子中，先写出条件与结论，再故意改掉一个前提，观察结论是否仍然成立——能说清为什么失效，才算真正补上漏洞。`;
  }
  if (!exercise) {
    exercise = `请用自己的话（不少于 80 字）解释「${label}」，并给出一个具体例子或反例，说明它在什么边界条件下会失效。`;
  }
  if (!lessonNos.length) lessonNos = fallbackLessonNos(node, concepts);
  if (!materialIds.length) materialIds = fallbackMaterialIds(project, node);

  return {
    id: `rp_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    nodeId: node.id,
    source,
    failedConceptIds: concepts,
    errorTypes: errors,
    lessonNos: clamp(lessonNos, 3),
    explanation,
    example,
    exercise,
    materialIds: clamp(materialIds, 3),
    status: "ready",
    createdAt: nowIso(),
  };
}

function ensurePatchMastery(node: CurriculumNode): MasteryState {
  if (node.mastery) {
    if (!Array.isArray(node.mastery.weakConceptIds)) node.mastery.weakConceptIds = [];
    return node.mastery;
  }
  const created: MasteryState = {
    policy: "dual_gate",
    phase: "learning",
    teachbackPassed: false,
    practicalPassed: false,
    weakConceptIds: [],
  };
  node.mastery = created;
  return created;
}

function truthyPassed(value: unknown): boolean {
  if (value === true || value === 1) return true;
  const raw = text(value, 20).toLowerCase();
  return raw === "true" || raw === "pass" || raw === "passed" || raw === "通过";
}

export interface CompleteRemediationPatchInput {
  store: CurriculumStore;
  models: ModelService;
  accountId: string;
  dossierId: string;
  nodeId: string;
  patchId: string;
  answer: string;
}

export interface CompleteRemediationPatchResult {
  passed: boolean;
  feedback: string;
  patch: RemediationPatch;
  mastery: MasteryState;
  retestReady: boolean;
  project: CurriculumPublicView;
}

export async function completeRemediationPatch(
  input: CompleteRemediationPatchInput,
): Promise<CompleteRemediationPatchResult> {
  const { store, models, accountId, dossierId, nodeId, patchId } = input;
  const answer = text(input.answer, 8_000);
  const base = await store.read(accountId, dossierId);
  const node = findNode(base, nodeId);
  if (node.status === "locked")
    throw new ApiFailure(
      "NODE_LOCKED",
      409,
      "该单元尚未解锁：需先通过前置单元的严格验收。",
    );
  const patch = (base.patches ?? []).find(
    (item) => item.id === patchId && item.nodeId === nodeId,
  );
  if (!patch)
    throw new ApiFailure("PATCH_NOT_FOUND", 404, "定向回炉补丁不存在。");
  if (patch.status === "resolved")
    throw new ApiFailure("PATCH_ALREADY_RESOLVED", 409, "该补洞卡已经通过并关闭。");

  let passed = false;
  let feedback = "";
  if (answer.trim().length > 0) {
    try {
      const result = await models.callLLM<Record<string, unknown>>(accountId, {
        system: REMEDIATION_GRADE_SYSTEM,
        json: true,
        temperature: 0,
        maxTokens: 1_200,
        purpose: "remediation-grade",
        messages: [
          {
            role: "user",
            content: `单元 ${node.id}《${node.title}》定向补洞微练
失败概念：${patch.failedConceptIds.join("、") || "（未单列）"}
薄弱点/错因：${[...patch.errorTypes, ...(patch.lastFeedback ? [patch.lastFeedback] : [])].join("、") || "（未单列）"}
补洞讲解：${patch.explanation}
例子：${patch.example}
微练题：${patch.exercise}
学习者作答：\n${answer}`,
          },
        ],
      });
      const content = isRecord(result?.content) ? result.content : {};
      passed = truthyPassed(content.passed);
      feedback = text(content.feedback, 2_000);
    } catch {
      passed = answer.trim().length >= 16;
      feedback = passed
        ? "已收到你的补洞微练回答（自动兜底判为通过，可继续定向复考）。"
        : "补洞微练回答过短，请再具体解释概念与边界后重试。";
    }
  } else {
    feedback = "回答为空，请先完成补洞微练。";
  }
  if (answer.trim().length > 0 && answer.trim().length < 4) {
    passed = false;
    if (!feedback) feedback = "回答过于简短，请具体解释概念与边界后重试。";
  }
  if (!feedback) {
    feedback = passed
      ? "补洞微练通过，已解锁定向复考。"
      : "补洞微练尚未通过，请对照补洞卡再试一次。";
  }

  const applied = await store.mutateWithResult(
    accountId,
    dossierId,
    (current) => {
      const target = findNode(current, nodeId);
      const livePatch = (current.patches ?? []).find(
        (item) => item.id === patchId && item.nodeId === nodeId,
      );
      if (!livePatch)
        throw new ApiFailure("PATCH_NOT_FOUND", 404, "定向回炉补丁不存在。");
      livePatch.lastAnswer = answer;
      livePatch.lastFeedback = feedback;
      const mastery = ensurePatchMastery(target);
      mastery.activePatchId = livePatch.id;
      mastery.updatedAt = nowIso();
      if (passed) {
        livePatch.status = "retest_ready";
        mastery.phase =
          livePatch.source === "teachback" ? "teachback" : "exam_ready";
      } else {
        livePatch.status = "ready";
        mastery.phase = "remediation";
      }
      return {
        passed,
        feedback,
        patch: livePatch,
        mastery,
        retestReady: passed,
      };
    },
  );
  return {
    passed: applied.result.passed,
    feedback: applied.result.feedback,
    patch: applied.result.patch,
    mastery: applied.result.mastery,
    retestReady: applied.result.retestReady,
    project: toPublicView(applied.project),
  };
}

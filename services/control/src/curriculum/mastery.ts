/**
 * 费曼复述通关门与双门合算（Mastery / Dual Gate）。
 *
 * 第一关：学习者把本单元讲给一个带有具体典型迷思的「困惑学徒」听（最多 3 轮
 * 学习者回答），服务端按确定性 Rubric 合算判定是否通过；未通过自动生成定向
 * 补洞卡。第二关：闭卷实战（由 learning.ts 负责），两关都过才提交掌握并解锁
 * 后继单元。旧档案/旧测试节点缺失 mastery 时默认按 legacy 兼容；buildMap 新建
 * 的 v2 单元默认写入 dual_gate。
 */
import { randomUUID } from "node:crypto";
import { ApiFailure } from "../api/errors";
import { buildTeachingBrief } from "./cognitive";
import type { ModelService } from "./models";
import { createRemediationPatch } from "./remediation";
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
  type MasteryPhase,
  type MasteryPolicy,
  type MasteryState,
  type PublicTeachBackSession,
  type RemediationPatch,
  type TeachBackRubricScore,
  type TeachBackSession,
  type TeachBackTurn,
} from "./types";

const MASTERY_PHASES: readonly MasteryPhase[] = [
  "learning",
  "teachback",
  "exam_ready",
  "exam_active",
  "remediation",
  "mastered",
];

const TEACHBACK_START_SYSTEM = `你是 ReinLab 课程台的「费曼复述通关门」学徒扮演器。学习者刚学完本单元，现在必须把内容用大白话讲给你——一个带着具体典型迷思的困惑学徒——听，只有真正讲懂你才算过关。

请基于单元目标、微课目录与认知画像，构思一个具体、常见、可能来自学习者真实误区的迷思，并输出：
- menteeName：学徒昵称（2–6 个中文字符）。
- hiddenMisconception：学徒此刻持有的一句具体错误直觉/迷思（仅服务端判分使用，绝不能在 openingQuestion 里直接说出或点破）。
- openingQuestion：学徒的开场追问，1–2 句、不超过 80 字，围绕一个具体的直觉困惑、边界或反例发问；必须自然、像真没听懂，绝不能泄题或直接给答案。
- conceptIds：本局聚焦的概念 ID 或简短标签数组（1–5 个）。
只输出 JSON：{"menteeName":"","hiddenMisconception":"","openingQuestion":"","conceptIds":[]}`;

const TEACHBACK_TURN_SYSTEM = `你是 ReinLab 课程台的「困惑学徒」兼费曼复述判分记录员。学习者正在向你解释本单元内容。hiddenMisconception 是你内心的典型迷思，只能用来设计追问与判分，绝不能直接剧透或把答案告诉学习者。

严格按轮次规则输出 JSON：
- 第 1 轮：必须只给学徒的针对性追问 question（围绕直觉、边界或反例，不泄题、不提前判分），rubric 必须为 null。
- 第 2 轮：若学习者解释已足够判断真假理解，给出 rubric 评判（question 可为空）；否则再追问 1 轮（question 必填，rubric 为 null）。
- 第 3 轮：必须给出 rubric 评判结束本局（question 可为空）。
rubric 字段（严格整数）：
- coreCorrectness：0..40，核心概念是否正确；
- ownWordsExample：0..20，是否用自己的话并给出具体例子；
- misconceptionFix：0..25，是否纠正了 hiddenMisconception；
- boundaryTransfer：0..15，是否说清边界、反例或迁移；
- criticalMisconception：boolean，是否仍持有关键迷思；
- feedback：2–3 句中文反馈，指出优点与缺口；
- weakPoints：具体薄弱点字符串数组。
判分宁严勿松：学习者只回「懂了/是的/嗯」等敷衍短答必须给低分；空泛复读题干或漏掉前提条件不能通过。
只输出 JSON：{"question":"","rubric":null} 或 {"question":"","rubric":{"coreCorrectness":0,"ownWordsExample":0,"misconceptionFix":0,"boundaryTransfer":0,"criticalMisconception":false,"feedback":"","weakPoints":[]}}`;

function findNode(project: CurriculumProject, nodeId: string): CurriculumNode {
  const node = project.nodes.find((item) => item.id === nodeId);
  if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
  return node;
}

function assertUnlocked(node: CurriculumNode): void {
  if (node.status === "locked")
    throw new ApiFailure(
      "NODE_LOCKED",
      409,
      "该单元尚未解锁：需先通过前置单元的严格验收。",
    );
}

function uniqueStrings(values: unknown[], maxItems = 12, maxLength = 160): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const item of stringList(value, maxItems, maxLength)) {
      if (seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= maxItems) return out;
    }
  }
  return out;
}

/** 扫描节点掌握状态，返回正在闭卷考核中的单元 id（否则 null）。 */
export function isClosedBookActive(project: CurriculumProject): string | null {
  for (const node of project.nodes ?? []) {
    if (node.mastery?.phase === "exam_active") return node.id;
  }
  return null;
}

export function ensureNodeMastery(
  node: CurriculumNode,
  defaultPolicy: MasteryPolicy = "legacy",
): MasteryState {
  if (node.mastery) {
    const state = node.mastery;
    if (state.policy !== "legacy" && state.policy !== "dual_gate")
      state.policy = defaultPolicy;
    if (!MASTERY_PHASES.includes(state.phase)) state.phase = "learning";
    state.teachbackPassed = state.teachbackPassed === true;
    state.practicalPassed = state.practicalPassed === true;
    if (!Array.isArray(state.weakConceptIds)) state.weakConceptIds = [];
    return state;
  }
  const created: MasteryState = {
    policy: defaultPolicy,
    phase: "learning",
    teachbackPassed: false,
    practicalPassed: false,
    weakConceptIds: [],
  };
  node.mastery = created;
  return created;
}

export function publicTeachBack(
  session: TeachBackSession,
): PublicTeachBackSession {
  const { hiddenMisconception: _hiddenMisconception, ...publicSession } = session;
  return publicSession;
}

function lessonCatalog(node: CurriculumNode): string {
  const lines = (node.lessons ?? [])
    .map((lesson) => `${lesson.no}《${lesson.title}》`)
    .join("；");
  return lines || "（本单元尚未规划微课目录）";
}

function contextMaterials(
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
    lines.push(
      `[${material.id}] ${material.title}${material.excerpt ? `：${text(material.excerpt, 900)}` : ""}`,
    );
    if (lines.length >= 4) break;
  }
  return lines.join("\n") || "（无绑定材料）";
}

function defaultConceptIds(node: CurriculumNode, patch?: RemediationPatch): string[] {
  if (patch?.failedConceptIds?.length) return patch.failedConceptIds.slice(0, 8);
  if (node.conceptIds?.length) return node.conceptIds.slice(0, 8);
  const fromLessons = (node.lessons ?? []).flatMap(
    (lesson) => lesson.conceptIds ?? [],
  );
  const merged = uniqueStrings([fromLessons, node.objectives], 8, 120);
  return merged.length ? merged : ["core"];
}

function defaultOpeningQuestion(node: CurriculumNode, concepts: string[]): string {
  const focus = concepts[0] ? `「${concepts[0]}」` : `「${node.title}」`;
  return `我还是没太懂${focus}：能不能用一个具体例子讲讲它到底在解决什么问题，什么情况下会失效？`;
}

function defaultFollowUpQuestion(concepts: string[], round: number): string {
  const focus = concepts[0] ? `「${concepts[0]}」` : "这个概念";
  if (round <= 1) {
    return `你刚才讲的我还有点绕：能不能举一个具体例子说明${focus}，再说说它在什么边界条件下会失效？`;
  }
  return `如果反过来想：把${focus}的某个前提条件拿掉，结论还成立吗？为什么？`;
}

function clampScoreValue(value: unknown, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(0, Math.round(n)));
}

function buildRubricScore(
  raw: Record<string, unknown> | null,
  answer: string,
  concepts: string[],
): TeachBackRubricScore {
  const coreCorrectness = clampScoreValue(raw?.coreCorrectness, 40);
  const ownWordsExample = clampScoreValue(raw?.ownWordsExample, 20);
  const misconceptionFix = clampScoreValue(raw?.misconceptionFix, 25);
  const boundaryTransfer = clampScoreValue(raw?.boundaryTransfer, 15);
  const total =
    coreCorrectness + ownWordsExample + misconceptionFix + boundaryTransfer;
  const criticalMisconception = raw?.criticalMisconception === true;
  const dismissive = answer.trim().length < 6;
  const passed =
    !dismissive &&
    total >= 80 &&
    coreCorrectness >= 30 &&
    !criticalMisconception;
  let weakPoints = stringList(raw?.weakPoints, 10, 200);
  if (dismissive && !weakPoints.length)
    weakPoints = ["回答过于简短，未展示真实理解"];
  let feedback = text(raw?.feedback, 2_000);
  if (dismissive)
    feedback = `${feedback ? `${feedback} ` : ""}回答少于 6 字，属于敷衍作答，本轮直接不通过。`.trim();
  if (!feedback) {
    feedback = passed
      ? "复述准确，抓住了核心概念、例子与边界。"
      : `复述未达到通过标准（总分需 ≥80、核心正确性 ≥30 且无关键迷思）。薄弱点：${
          weakPoints.join("、") || concepts.join("、") || "核心概念"
        }。`;
  }
  return {
    coreCorrectness,
    ownWordsExample,
    misconceptionFix,
    boundaryTransfer,
    total,
    criticalMisconception,
    passed,
    feedback,
    weakPoints,
  };
}

function errorTypesFor(verdict: TeachBackRubricScore): string[] {
  const out: string[] = [];
  if (verdict.criticalMisconception) out.push("critical_misconception");
  if (verdict.coreCorrectness < 30) out.push("concept_gap");
  if (verdict.misconceptionFix < 20) out.push("misconception");
  if (verdict.boundaryTransfer < 12) out.push("boundary_miss");
  if (!out.length) out.push("concept_gap");
  return out;
}

export interface StartTeachBackInput {
  store: CurriculumStore;
  models: ModelService;
  accountId: string;
  dossierId: string;
  nodeId: string;
  patchId?: string;
}

export interface StartTeachBackResult {
  session: PublicTeachBackSession;
  mastery: MasteryState;
  project: CurriculumPublicView;
}

export async function startTeachBack(
  input: StartTeachBackInput,
): Promise<StartTeachBackResult> {
  const { store, models, accountId, dossierId, nodeId } = input;
  const patchId = text(input.patchId, 80) || undefined;
  const base = await store.read(accountId, dossierId);
  const node = findNode(base, nodeId);
  assertUnlocked(node);
  const patch = patchId
    ? (base.patches ?? []).find(
        (item) => item.id === patchId && item.nodeId === nodeId,
      )
    : undefined;
  if (patchId && !patch)
    throw new ApiFailure("PATCH_NOT_FOUND", 404, "定向回炉补丁不存在。");
  const profile = ensureLearnerProfile(base);
  const focusConceptIds = defaultConceptIds(node, patch);
  const modelResult = await models.callLLM<Record<string, unknown>>(accountId, {
    system: TEACHBACK_START_SYSTEM,
    json: true,
    temperature: 0.4,
    maxTokens: 1_800,
    purpose: "teachback-start",
    messages: [
      {
        role: "user",
        content: `学习主题：${base.subject}
${buildTeachingBrief(profile, "exam")}
单元 ${node.id}《${node.title}》：${node.summary}
单元目标：\n${node.objectives.map((item, index) => `${index + 1}. ${item}`).join("\n")}
微课目录：${lessonCatalog(node)}
本局聚焦概念：${focusConceptIds.join("、")}
${patch ? `定向复考补洞卡：失败概念=${patch.failedConceptIds.join("、")}；错因=${patch.errorTypes.join("、")}；上次反馈=${patch.lastFeedback || "（无）"}` : ""}
可参考材料：\n${contextMaterials(base, node)}

请构思学徒的具体迷思与开场追问。`,
      },
    ],
  });
  const content = isRecord(modelResult?.content) ? modelResult.content : {};
  const menteeName = text(content.menteeName, 40) || "小惑";
  const hiddenMisconception =
    text(content.hiddenMisconception, 1_200) ||
    `常见误解：把「${focusConceptIds[0] ?? node.title}」的条件与结论混为一谈，忽略边界条件。`;
  const openingQuestion =
    text(content.openingQuestion, 800) ||
    defaultOpeningQuestion(node, focusConceptIds);
  const modelConceptIds = stringList(content.conceptIds, 8, 120);
  const conceptIds = patch
    ? uniqueStrings([patch.failedConceptIds, modelConceptIds], 8, 120)
    : modelConceptIds.length
      ? modelConceptIds
      : focusConceptIds;

  const applied = await store.mutateWithResult(
    accountId,
    dossierId,
    (current) => {
      const target = findNode(current, nodeId);
      assertUnlocked(target);
      const livePatch = patchId
        ? (current.patches ?? []).find(
            (item) => item.id === patchId && item.nodeId === nodeId,
          )
        : undefined;
      const at = nowIso();
      const session: TeachBackSession = {
        id: `tb_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        nodeId,
        ...(livePatch ? { patchId: livePatch.id } : {}),
        menteeName,
        hiddenMisconception,
        conceptIds,
        rounds: [
          {
            id: `t_${randomUUID().slice(0, 8)}`,
            role: "mentee",
            content: openingQuestion,
            at,
          },
        ],
        learnerTurns: 0,
        status: "active",
        verdict: null,
        createdAt: at,
        updatedAt: at,
      };
      current.teachbacks = {
        ...(current.teachbacks ?? {}),
        [nodeId]: session,
      };
      const mastery = ensureNodeMastery(target, "dual_gate");
      mastery.policy = "dual_gate";
      mastery.phase = "teachback";
      mastery.teachbackPassed = false;
      mastery.weakConceptIds = livePatch
        ? [...livePatch.failedConceptIds]
        : [...focusConceptIds];
      if (livePatch) mastery.activePatchId = livePatch.id;
      delete mastery.closedBookExamId;
      mastery.updatedAt = at;
      return { session, mastery };
    },
  );
  return {
    session: publicTeachBack(applied.result.session),
    mastery: applied.result.mastery,
    project: toPublicView(applied.project),
  };
}

export interface AnswerTeachBackInput {
  store: CurriculumStore;
  models: ModelService;
  accountId: string;
  dossierId: string;
  nodeId: string;
  sessionId: string;
  answer: string;
}

export interface AnswerTeachBackResult {
  session: PublicTeachBackSession;
  question?: string;
  verdict?: TeachBackRubricScore;
  mastery: MasteryState;
  patch?: RemediationPatch;
  project: CurriculumPublicView;
}

export async function answerTeachBack(
  input: AnswerTeachBackInput,
): Promise<AnswerTeachBackResult> {
  const { store, models, accountId, dossierId, nodeId, sessionId } = input;
  const answer = text(input.answer, 8_000);
  const base = await store.read(accountId, dossierId);
  const node = findNode(base, nodeId);
  assertUnlocked(node);
  const session = base.teachbacks?.[nodeId];
  if (!session)
    throw new ApiFailure(
      "TEACHBACK_SESSION_NOT_FOUND",
      409,
      "尚未开始费曼复述，请先开启第一关。",
    );
  if (session.id !== sessionId)
    throw new ApiFailure(
      "TEACHBACK_SESSION_MISMATCH",
      409,
      "费曼复述对局编号不匹配，请刷新后重试。",
    );
  if (session.status !== "active")
    throw new ApiFailure(
      "TEACHBACK_SESSION_CLOSED",
      409,
      "本局费曼复述已结束；如需再试，请重新开始一局。",
    );
  const baseTurns = session.learnerTurns;
  const nextTurns = baseTurns + 1;
  const profile = ensureLearnerProfile(base);
  const history = session.rounds
    .map(
      (turn) =>
        `${turn.role === "mentee" ? session.menteeName : "学习者"}：${turn.content}`,
    )
    .join("\n");

  const modelResult = await models.callLLM<Record<string, unknown>>(accountId, {
    system: TEACHBACK_TURN_SYSTEM,
    json: true,
    temperature: 0.25,
    maxTokens: 2_000,
    purpose: "teachback-turn",
    messages: [
      {
        role: "user",
        content: `学习主题：${base.subject}
${buildTeachingBrief(profile, "exam")}
单元 ${node.id}《${node.title}》：${node.summary}
单元目标：\n${node.objectives.map((item, index) => `${index + 1}. ${item}`).join("\n")}
学徒昵称：${session.menteeName}
学徒内心隐藏迷思（仅你与判分可见，绝不能直接泄题）：${session.hiddenMisconception}
本局聚焦概念：${session.conceptIds.join("、")}
当前是第 ${nextTurns} 轮学习者复述（最多 3 轮）。

对局记录：\n${history || "（尚无）"}
学习者本轮复述：\n${answer || "（空白）"}

请按第 ${nextTurns} 轮规则输出 JSON。`,
      },
    ],
  });
  const content = isRecord(modelResult?.content) ? modelResult.content : {};
  const rawRubric = isRecord(content.rubric)
    ? content.rubric
    : ["coreCorrectness", "ownWordsExample", "misconceptionFix", "boundaryTransfer"].some(
          (key) => Object.prototype.hasOwnProperty.call(content, key),
        )
      ? content
      : null;
  const shouldFinish = nextTurns >= 3 || (nextTurns === 2 && rawRubric !== null);

  if (!shouldFinish) {
    const question =
      text(content.question, 1_800) ||
      defaultFollowUpQuestion(session.conceptIds, nextTurns);
    const at = nowIso();
    const learnerTurn: TeachBackTurn = {
      id: `t_${randomUUID().slice(0, 8)}`,
      role: "learner",
      content: answer,
      at,
    };
    const menteeTurn: TeachBackTurn = {
      id: `t_${randomUUID().slice(0, 8)}`,
      role: "mentee",
      content: question,
      at,
    };
    const applied = await store.mutateWithResult(
      accountId,
      dossierId,
      (current) => {
        const target = findNode(current, nodeId);
        assertUnlocked(target);
        const live = current.teachbacks?.[nodeId];
        if (!live || live.id !== sessionId)
          throw new ApiFailure(
            "TEACHBACK_SESSION_MISMATCH",
            409,
            "费曼复述对局已更新，请刷新后重试。",
          );
        if (live.status !== "active")
          throw new ApiFailure(
            "TEACHBACK_SESSION_CLOSED",
            409,
            "本局费曼复述已结束；如需再试，请重新开始一局。",
          );
        if (live.learnerTurns !== baseTurns)
          throw new ApiFailure(
            "TEACHBACK_STALE",
            409,
            "复述进度已变化，请刷新后重试。",
          );
        live.rounds.push(learnerTurn, menteeTurn);
        live.learnerTurns = nextTurns;
        live.updatedAt = at;
        const mastery = ensureNodeMastery(target, "dual_gate");
        mastery.policy = "dual_gate";
        mastery.phase = "teachback";
        mastery.updatedAt = at;
        return { session: live, mastery };
      },
    );
    return {
      session: publicTeachBack(applied.result.session),
      question,
      mastery: applied.result.mastery,
      project: toPublicView(applied.project),
    };
  }

  const verdict = buildRubricScore(rawRubric, answer, session.conceptIds);
  const sourcePatch = session.patchId
    ? (base.patches ?? []).find((item) => item.id === session.patchId)
    : undefined;
  const failedConceptIds = uniqueStrings(
    [
      sourcePatch?.failedConceptIds,
      session.conceptIds,
      node.conceptIds,
      verdict.weakPoints,
    ],
    12,
    160,
  );
  let failurePatch: RemediationPatch | undefined;
  if (!verdict.passed) {
    failurePatch = await createRemediationPatch({
      models,
      accountId,
      project: base,
      node,
      source: "teachback",
      failedConceptIds: failedConceptIds.length
        ? failedConceptIds
        : verdict.weakPoints,
      errorTypes: errorTypesFor(verdict),
      weakPoints: verdict.weakPoints.length
        ? verdict.weakPoints
        : failedConceptIds,
    });
  }

  const at = nowIso();
  const applied = await store.mutateWithResult(
    accountId,
    dossierId,
    (current) => {
      const target = findNode(current, nodeId);
      assertUnlocked(target);
      const live = current.teachbacks?.[nodeId];
      if (!live || live.id !== sessionId)
        throw new ApiFailure(
          "TEACHBACK_SESSION_MISMATCH",
          409,
          "费曼复述对局已更新，请刷新后重试。",
        );
      if (live.status !== "active")
        throw new ApiFailure(
          "TEACHBACK_SESSION_CLOSED",
          409,
          "本局费曼复述已结束；如需再试，请重新开始一局。",
        );
      if (live.learnerTurns !== baseTurns)
        throw new ApiFailure(
          "TEACHBACK_STALE",
          409,
          "复述进度已变化，请刷新后重试。",
        );
      live.rounds.push(
        {
          id: `t_${randomUUID().slice(0, 8)}`,
          role: "learner",
          content: answer,
          at,
        },
        {
          id: `t_${randomUUID().slice(0, 8)}`,
          role: "mentee",
          content: verdict.feedback,
          at,
        },
      );
      live.learnerTurns = nextTurns;
      live.status = verdict.passed ? "passed" : "failed";
      live.verdict = verdict;
      live.updatedAt = at;
      const mastery = ensureNodeMastery(target, "dual_gate");
      mastery.policy = "dual_gate";
      mastery.updatedAt = at;
      delete mastery.closedBookExamId;

      if (verdict.passed) {
        mastery.teachbackPassed = true;
        mastery.phase = "exam_ready";
        mastery.weakConceptIds = verdict.weakPoints;
        let resolvedPatch: RemediationPatch | undefined;
        const patchId =
          live.patchId ??
          (mastery.activePatchId &&
          (current.patches ?? []).some(
            (item) =>
              item.id === mastery.activePatchId && item.source === "teachback",
          )
            ? mastery.activePatchId
            : undefined);
        if (patchId) {
          resolvedPatch = (current.patches ?? []).find(
            (item) => item.id === patchId && item.nodeId === nodeId,
          );
          if (resolvedPatch) {
            resolvedPatch.status = "resolved";
            resolvedPatch.resolvedAt = at;
            if (mastery.activePatchId === resolvedPatch.id)
              delete mastery.activePatchId;
          }
        }
        return { session: live, mastery, patch: resolvedPatch };
      }

      const patch = failurePatch!;
      mastery.teachbackPassed = false;
      mastery.phase = "remediation";
      mastery.weakConceptIds = [...patch.failedConceptIds];
      mastery.activePatchId = patch.id;
      current.patches = [...(current.patches ?? []), patch];
      return { session: live, mastery, patch };
    },
  );

  return {
    session: publicTeachBack(applied.result.session),
    verdict,
    mastery: applied.result.mastery,
    ...(applied.result.patch ? { patch: applied.result.patch } : {}),
    project: toPublicView(applied.project),
  };
}

/**
 * 双门合算与解锁收口：
 * - dual_gate：费曼通过 + 闭卷实战通过且无关键失败，才提交 mastered 并解锁后继；
 * - legacy：沿用实战通过即释放后继的旧规则（不触碰无 mastery 的旧节点）。
 */
export function commitMasteryAndUnlock(
  project: CurriculumProject,
  node: CurriculumNode,
  practicalPassed: boolean,
  criticalFailure = false,
): { mastered: boolean; unlocked: string | null } {
  const isDualGate = node.mastery?.policy === "dual_gate";
  if (isDualGate) {
    const mastery = ensureNodeMastery(node, "dual_gate");
    mastery.practicalPassed = practicalPassed && !criticalFailure;
    mastery.updatedAt = nowIso();
    delete mastery.closedBookExamId;
    if (!(mastery.teachbackPassed && practicalPassed && !criticalFailure))
      return { mastered: false, unlocked: null };
    mastery.phase = "mastered";
    mastery.practicalPassed = true;
  } else {
    if (!practicalPassed || criticalFailure)
      return { mastered: false, unlocked: null };
    if (node.mastery) {
      node.mastery.practicalPassed = true;
      node.mastery.phase = "mastered";
      node.mastery.updatedAt = nowIso();
      delete node.mastery.closedBookExamId;
    }
  }
  node.status = "mastered";
  node.masteredAt = nowIso();
  const masteredIds = new Set(
    project.nodes
      .filter((item) => item.status === "mastered")
      .map((item) => item.id),
  );
  let unlocked: string | null = null;
  for (const item of project.nodes) {
    if (
      item.status === "locked" &&
      item.prerequisites.every((prerequisite) => masteredIds.has(prerequisite))
    ) {
      item.status = "learning";
      unlocked ??= item.id;
    }
  }
  return { mastered: true, unlocked };
}

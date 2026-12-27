/**
 * 课程台（CURR）的数据结构。
 *
 * 行为基线是 demos/curriculum-v3/server.mjs；这里把 demo 的 JSON 形状固化成
 * 控制面类型，同时补上分阶段交付需要的 schemaVersion / revision。导入旧 demo
 * JSON 时统一走 normalizeProject/normalizeSearchContract，旧字段 baseline /
 * universities 会映射成 background / targetUniversities。
 */

import {
  inferCognitiveProfile,
  normalizeCognitiveProfile,
} from "./cognitive";
import {
  normalizeClassroomQuality,
  normalizeVisualBlueprint,
} from "./visual";

export const CURRICULUM_SCHEMA_VERSION = 2;
export const CURRICULUM_BUDGET_CNY = 10;
export const PASS_RATIO = 0.8;
export const MAX_MATERIAL_EXCERPT = 24_000;
export const MAX_TTS_CHARS = 600;

/** 四态同台：模式 0 是既有 OpenMAIC（lesson.classroom），1~3 是原生引擎。 */
export const LESSON_ENGINES = ["studio", "live_tutor"] as const;
export type LessonEngineId = (typeof LESSON_ENGINES)[number];
export type PedagogicalMode = "worked_first" | "productive_failure" | "express";

export const MATERIAL_TYPES = [
  "syllabus",
  "textbook",
  "video",
  "github",
  "corpus",
  "exam_archive",
] as const;
export type MaterialType = (typeof MATERIAL_TYPES)[number];

export const MATERIAL_STATUSES = ["kept", "dropped", "need_upload"] as const;
export type MaterialStatus = (typeof MATERIAL_STATUSES)[number];

export const CURRICULUM_DEPTHS = ["通识欣赏", "读懂文献", "独立研究"] as const;
export type CurriculumDepth = (typeof CURRICULUM_DEPTHS)[number];

export const CURRICULUM_PATH_BIASES = [
  "理论主线",
  "双轨并重",
  "语料 / 代码实战",
] as const;
export type CurriculumPathBias = (typeof CURRICULUM_PATH_BIASES)[number];

export const DIFFICULTIES = ["L1", "L2", "L3"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export type PriorLevel = "zero" | "beginner" | "intermediate" | "advanced";
export type PreferredStyle = "platonic" | "direct" | "drill";

export const COGNITIVE_TIERS = [
  "k12_junior",
  "k12_senior",
  "general_zero",
  "undergrad",
  "practitioner",
  "researcher",
] as const;
export type CognitiveTier = (typeof COGNITIVE_TIERS)[number];

export const MATH_CEILINGS = [
  "arithmetic",
  "basic_algebra",
  "high_school",
  "undergrad",
  "advanced",
] as const;
export type MathCeiling = (typeof MATH_CEILINGS)[number];

export const EXPLANATION_STYLES = [
  "concrete_first",
  "example_first",
  "formal_first",
] as const;
export type ExplanationStyle = (typeof EXPLANATION_STYLES)[number];

export interface CognitiveProfile {
  tier: CognitiveTier;
  source: "explicit" | "inferred" | "legacy";
  confidence: number; // 0..1
  confirmed: boolean;
  mathCeiling: MathCeiling;
  allowedNotation: string[];
  deferredTerms: string[];
  analogyDomains: string[];
  explanationStyle: ExplanationStyle;
  knownConceptIds: string[];
  learningGoal: string;
  version: number;
  updatedAt?: string;
}
export type NodeStatus = "locked" | "learning" | "mastered";

export type MasteryPolicy = "legacy" | "dual_gate";
export type MasteryPhase =
  | "learning"
  | "teachback"
  | "exam_ready"
  | "exam_active"
  | "remediation"
  | "mastered";

export interface MasteryState {
  policy: MasteryPolicy;
  phase: MasteryPhase;
  teachbackPassed: boolean;
  practicalPassed: boolean;
  weakConceptIds: string[];
  activePatchId?: string;
  closedBookExamId?: string;
  updatedAt?: string;
}

export interface TeachBackTurn {
  id: string;
  role: "mentee" | "learner";
  content: string;
  at: string;
}

export interface TeachBackRubricScore {
  coreCorrectness: number; // 0..40
  ownWordsExample: number; // 0..20
  misconceptionFix: number; // 0..25
  boundaryTransfer: number; // 0..15
  total: number; // 0..100
  criticalMisconception: boolean;
  passed: boolean;
  feedback: string;
  weakPoints: string[];
}

export interface TeachBackSession {
  id: string;
  nodeId: string;
  patchId?: string;
  menteeName: string;
  /** 仅服务端保存，toPublicView 必须裁剪隐藏！ */
  hiddenMisconception: string;
  conceptIds: string[];
  rounds: TeachBackTurn[];
  learnerTurns: number;
  status: "active" | "passed" | "failed";
  verdict?: TeachBackRubricScore | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicTeachBackSession
  extends Omit<TeachBackSession, "hiddenMisconception"> {}

export interface RemediationPatch {
  id: string;
  nodeId: string;
  source: "teachback" | "practical";
  failedConceptIds: string[];
  errorTypes: string[];
  lessonNos: string[];
  explanation: string;
  example: string;
  exercise: string;
  materialIds: string[];
  status: "awaiting_material" | "ready" | "studying" | "retest_ready" | "resolved";
  lastAnswer?: string;
  lastFeedback?: string;
  createdAt: string;
  resolvedAt?: string;
}

export type ModelUsage =
  | { prompt: number; completion: number }
  | "unknown";

export type LessonGenerationStatus =
  | "idle"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "unconfirmed";

export interface CurriculumQuestionRubric {
  criterion: string;
  points: number;
}

export interface CurriculumExamQuestion {
  id: string;
  archetype: "human_benchmark" | "concept_probe" | "applied_synthesis";
  sourceOrigin: string;
  difficultyTag: Difficulty;
  prompt: string;
  objectiveRefs: number[];
  materialRefs: string[];
  rubric: CurriculumQuestionRubric[];
  max: number;
  referenceAnswer: string;
}

export interface CurriculumExamAttempt {
  at: string;
  examId: string;
  answers: Array<{ id: string; answer: string }>;
  results: Array<{
    id: string;
    score: number;
    max: number;
    errorType:
      | "mastered"
      | "concept_gap"
      | "boundary_miss"
      | "notation_slip"
      | "incomplete";
    criteria: Array<{ criterion: string; awarded: number; max: number; comment: string }>;
    comment: string;
    nudge: string;
    weakPoints: string[];
    prescription: string;
    review: string;
  }>;
  total: number;
  max: number;
  ratio: number;
  passed: boolean;
  threshold: number;
}

export interface CurriculumExamRecord {
  id: string;
  at: string;
  calibratedDifficulty: Difficulty;
  calibrationNote: string;
  questions: CurriculumExamQuestion[];
  attempts: CurriculumExamAttempt[];
  unlocked?: string | null;
  nodeStatus?: NodeStatus;
  mode?: "full" | "targeted";
  preservedScore?: number;
  preservedMax?: number;
  patchId?: string;
}

export interface PublicCurriculumExamQuestion
  extends Omit<CurriculumExamQuestion, "referenceAnswer"> {}

export interface PublicCurriculumExamRecord
  extends Omit<CurriculumExamRecord, "questions"> {
  questions: PublicCurriculumExamQuestion[];
}

export interface ClassroomSnapshot {
  id: string;
  stage: string | null;
  scenes: unknown[];
  fetchedAt: string;
  url: string;
}

export interface LessonProgress {
  page: number;
  seen: number[];
  at?: string;
}

export interface LessonGeneration {
  status: LessonGenerationStatus;
  jobId?: string;
  step?: string;
  message?: string;
  progress?: number;
  pollIntervalMs?: number;
  startedAt?: string;
  polledAt?: string;
  finishedAt?: string;
  classroomId?: string;
  scenesGenerated?: number | null;
  totalScenes?: number | null;
  error?: string;
  /** 本次启动的本地防重标识；轮询回写必须同时匹配它。 */
  requestKey?: string;
  intentAt?: string;
}

// ── 共享真实材料锚点（PRD 49 §1） ─────────────────────────────────────

export type AnchorSource = "evidence_pack" | "local_excerpt" | "public_fetch";

export interface TextbookAnchor {
  id: string;
  materialId: string;
  sourceTitle: string;
  url: string;
  /** 真实页码范围；本地书摘/网页讲义没有页码时为 null。 */
  pageRange: [number, number] | null;
  sectionTitle: string;
  /** 逐字原文（<= 2200 字），禁止改写。 */
  verbatimExcerpt: string;
  symbolTable: Record<string, string>;
  source?: AnchorSource;
  packItemId?: string;
}

export interface VideoAnchor {
  id: string;
  materialId: string;
  sourceTitle: string;
  videoId: string;
  url: string;
  startSec: number;
  endSec: number;
  /** 对应时间段的真实字幕（<= 1200 字）。 */
  transcriptSnippet: string;
  keyTakeaway: string;
  source?: AnchorSource;
  packItemId?: string;
}

export interface RepoAnchor {
  id: string;
  materialId: string;
  repo: string;
  url: string;
  filePath: string;
  lineRange: [number, number];
  /** 100% 原始未修改代码（<= 2400 字）。 */
  verbatimCode: string;
  symbolNotes: string;
  source?: AnchorSource;
  packItemId?: string;
}

export interface MaterialAnchorPack {
  extractedAt: string;
  nodeId: string;
  textbookAnchors: TextbookAnchor[];
  videoAnchors: VideoAnchor[];
  repoAnchors: RepoAnchor[];
  /** 抓取失败/跳过原因，如实展示不静默。 */
  warnings: string[];
}

// ── CoMeT 四态提示与变体 ───────────────────────────────────────────────

export interface CometState {
  level: 1 | 2 | 3 | 4;
  attempts: number;
  passed: boolean;
  takeUpCount: number;
  lastFeedback?: string;
  history: Array<{
    role: "user" | "assistant";
    text: string;
    level: 1 | 2 | 3 | 4;
    at: string;
  }>;
}

// ── 路线 1 · 精工互动课（Studio：Multi-Pass 深讲 + Brilliant 步进 + 主角交互实验） ──

export type StudioStep =
  | {
      id: string;
      kind: "hook_bet";
      title: string;
      anchorIds: string[];
      storyMd: string;
      betPrompt: string;
      options: Array<{ value: string; label: string; trapNote: string }>;
      correctValue: string;
      revealMd: string;
    }
  | {
      id: string;
      kind: "story_step";
      title: string;
      anchorIds: string[];
      bodyMd: string;
      keyInsight: string;
      dropConditionProbes: Array<{
        condition: string;
        counterexampleMd: string;
      }>;
    }
  | {
      id: string;
      kind: "hero_lab";
      title: string;
      anchorIds: string[];
      missionTitle: string;
      missionHint: string;
      html: string;
      debriefMd: string;
    }
  | {
      id: string;
      kind: "flaw_spotter";
      title: string;
      anchorIds: string[];
      introMd: string;
      lines: Array<{ no: number; text: string }>;
      flawLineNo: number;
      wrongLineFeedback: string;
      fixRevealMd: string;
    }
  | {
      id: string;
      kind: "capstone";
      title: string;
      anchorIds: string[];
      promptMd: string;
      quickChoices: Array<{
        value: string;
        label: string;
        feedback: string;
        correct: boolean;
      }>;
      voiceRecapScript: string;
      takeaways: string[];
    };

export interface StudioLessonPayload {
  title: string;
  subtitle: string;
  readingMinutes: number;
  deepScriptSummary: string;
  steps: StudioStep[];
}

// ── 路线 2 · 1v1 实时互动白板私教（Live Tutor） ─────────────────────────

export type BlackboardArtifact =
  | {
      id: string;
      kind: "formula_step";
      title: string;
      lines: Array<{ latex: string; note: string; highlight?: boolean }>;
      turnIdx: number;
    }
  | {
      id: string;
      kind: "svg_diagram";
      title: string;
      caption: string;
      svg: string;
      turnIdx: number;
    }
  | {
      id: string;
      kind: "counterexample";
      title: string;
      claim: string;
      counterexampleMd: string;
      takeaway: string;
      turnIdx: number;
    }
  | {
      id: string;
      kind: "mini_widget";
      title: string;
      prompt: string;
      html: string;
      turnIdx: number;
    }
  | {
      id: string;
      kind: "source_excerpt";
      title: string;
      anchorId: string;
      sourceLabel: string;
      quote: string;
      turnIdx: number;
    };

export interface LiveTutorMessage {
  id: string;
  role: "tutor" | "student";
  text: string;
  choices?: string[];
  artifactIds?: string[];
  at: string;
}

export interface LiveTutorBeat {
  id: "hook" | "counterexample" | "formalize" | "verify";
  label: string;
  done: boolean;
}

export interface LiveTutorSessionPayload {
  startedAt: string;
  model: string;
  beats: LiveTutorBeat[];
  artifacts: BlackboardArtifact[];
  messages: LiveTutorMessage[];
}

export interface LessonVariantRecord {
  engine: LessonEngineId;
  compiledAt: string;
  model: string;
  pedagogicalMode: PedagogicalMode;
  /** 本变体实际引用的真实锚点 ID 列表。 */
  anchorIds: string[];
  payload: StudioLessonPayload | LiveTutorSessionPayload;
  /** key = stepId / beatId。 */
  interactionState: Record<string, CometState>;
  usage?: ModelUsage;
}

export interface VisualBlueprint {
  id: string;
  conceptIds: string[];
  required: boolean;
  /** 本节最贴切的通用可视化隐喻（任意学科自由描述，如“可拨动指针的圆盘”“可折叠对比的矩形面积”“可调阻值电路回路”“概率分布直方图”） */
  visualMetaphor: string;
  objective: string;
  /** 学习者可以动手调节的控件（如 ["调节周期模数 N (2~24)", "拖动步数滑块", "重置按钮"]） */
  controls: string[];
  /** 操作后界面上实时变化的观察量 */
  observable: string;
  /** POE：先预测 */
  predict: string;
  /** POE：再观察 */
  observe: string;
  /** POE：最后解释 */
  explain: string;
  /** 教具必须遵守的确定性规律/数学或逻辑不变量 */
  invariants: string[];
}

export interface ClassroomQuality {
  interactiveRequired: boolean;
  interactiveSource: "native" | "factory" | "none";
  warnings: string[];
  unsupportedElements: string[];
  fallbackSceneIds: string[];
  repaired?: boolean;
  checkedAt: string;
  version: number;
}

export interface NodeLesson {
  no: string;
  title: string;
  points: string[];
  anchor: string;
  requirement: string;
  gen: LessonGeneration;
  classroom: ClassroomSnapshot | null;
  /** 四态引擎变体；不碰 classroom（模式 0 仍原样读取）。 */
  variants?: Partial<Record<LessonEngineId, LessonVariantRecord>>;
  progress: LessonProgress;
  /** 本节覆盖的核心概念 ID（全学科通用，不做学科枚举）。 */
  conceptIds?: string[];
  /** 课程可视化蓝图；纯引入/小结课可为 null。 */
  visualBlueprint?: VisualBlueprint | null;
  /** 课堂生成指纹：认知画像 + 需求 + 蓝图 + 材料版本摘要。 */
  generationFingerprint?: string;
  /** 课堂幻灯片静态质检与通用教具补页记录。 */
  quality?: ClassroomQuality | null;
}

export interface LessonPlanMark {
  at: string;
}

export interface CurriculumNode {
  id: string;
  title: string;
  summary: string;
  prerequisites: string[];
  boundMaterials: string[];
  materialScopes: Record<string, string>;
  objectives: string[];
  status: NodeStatus;
  lessons: NodeLesson[];
  lessonPlan: LessonPlanMark | null;
  masteredAt: string | null;
  /** 按单元缓存，同单元 12 节共享。 */
  anchors?: MaterialAnchorPack | null;
  /** GAP 融合建图时的单元类型：前置补基或原材核心。 */
  kind?: "prerequisite" | "core";
  /** 本单元覆盖的概念 ID。 */
  conceptIds?: string[];
  /** 本单元绑定的用户原材 ID。 */
  originalMaterialIds?: string[];
  /** 双门掌握状态（费曼复述 + 闭卷实战）；旧档案缺省按 legacy 兼容。 */
  mastery?: MasteryState;
}

export interface CurriculumMap {
  title: string;
  rationale: string;
  at: string;
}

export interface ClarifyMessage {
  role: "user" | "assistant";
  content: string;
  at: string;
  usage?: ModelUsage;
  /** 顾问给出的可点选快捷回答（2–4 条）。 */
  options?: string[];
}

export type IntakeMode = "explore" | "direct";
export type ProbeVerdict = "solid" | "shaky" | "missing";

export interface IntakeProbe {
  q: string;
  a: string;
  verdict: ProbeVerdict;
}

/** 01 立项阶段由教育心理顾问沉淀的学习者画像。 */
export interface LearnerIntake {
  mode: IntakeMode | null;
  /** 为什么学、在什么场景用。 */
  motivation: string;
  /** 现在能做到什么（具体可观察）。 */
  currentLevel: string;
  /** 学完希望能做到什么（具体可观察）。 */
  targetLevel: string;
  /** 主题式学习时涉及的子学科/子领域（按优先级）。 */
  themeScope: string[];
  timeBudget: string;
  /** 先修摸底小问及判读。 */
  probes: IntakeProbe[];
  updatedAt: string;
}

/** 教学导演给每条导师回复的教法记录（用户可见）。 */
export interface TeachingNote {
  persona: PreferredStyle;
  mode: string;
  hintLevel: number;
  tone: "encourage" | "steady" | "challenge";
  whiteboard: "force" | "encourage" | "neutral" | "avoid";
  rationale: string;
  override: boolean;
  suggest: { tool: "anatomy" | "game"; reason: string; concept: string } | null;
  signals: string[];
}

export type BehaviorTool = "whiteboard" | "anatomy" | "game";

export interface BehaviorEvent {
  kind:
    | "dwell"
    | "replay"
    | "game_result"
    | "tool_offer"
    | "tool_accept"
    | "tool_decline"
    | "nudge_shown"
    | "nudge_replied"
    | "nudge_dismissed";
  nodeId: string;
  lessonNo?: string;
  page?: number | null;
  sec?: number;
  tool?: BehaviorTool;
  status?: "win" | "lose";
  score?: number;
  maxScore?: number;
  detail?: string;
  at: string;
}

/** 学习行为汇总（只记行为，不推断性格）。 */
export interface LearningBehavior {
  confusionStreak: number;
  takeUpStreak: number;
  giveUpCount: number;
  recentUserChars: number[];
  dwellHotspots: Array<{ nodeId: string; lessonNo: string; page: number; sec: number }>;
  games: { win: number; lose: number; lastViolation: string };
  tools: Record<BehaviorTool, { offered: number; accepted: number; declined: number; helped: number }>;
  nudges: { shown: number; replied: number; dismissed: number; lastAt: string; mutedUntil: string };
  /** 上一轮导师用过的工具，用来判断工具是否帮上忙。 */
  lastTool: BehaviorTool | "";
  updatedAt: string;
}

export interface ClarifyState {
  messages: ClarifyMessage[];
  ready: boolean;
}

export interface SearchContract {
  depth: CurriculumDepth;
  pathBias: CurriculumPathBias;
  goal: string;
  background: string;
  constraints: string;
  targetUniversities: string[];
  materialTypes: MaterialType[];
  queries: string[];
  /** 兼容 demo 旧字段；规范化后与 background 相同。 */
  baseline?: string;
  /** 兼容 demo 旧字段；规范化后与 targetUniversities 相同。 */
  universities?: string[];
}

export interface ScoutPerspective {
  name: string;
  note: string;
}

export interface ScoutReportSummary {
  state: string;
  verified: string[];
  limits: string[];
  gaps: string[];
}

export type CurriculumGapKind =
  | "missing_prereq"
  | "missing_pdf"
  | "missing_code"
  | "missing_exam"
  | "missing_video";

export interface ScoutGapItem {
  targetId: string | null;
  dimensionId: string;
  dimensionLabel?: string;
  required: number;
  verified: number;
  state: "open" | "met" | "conflicting" | "exhausted_not_found";
  reasons: string[];
  suggestedGapKind?: CurriculumGapKind;
}

export interface ModuleAlignmentItem {
  moduleTitle: string;
  levelTag?: Difficulty;
  materialKeys: string[];
  notes?: string;
}

export interface KnownPitfallItem {
  topic: string;
  misconception: string;
  levelTag?: Difficulty;
}

export interface MaterialEvidencePackRef {
  runId: string;
  version: number;
  itemId: string;
  kind:
    | "direct_pdf"
    | "git_repo"
    | "captioned_video"
    | "high_res_image"
    | "geo_point"
    | "readable_webpage"
    | "document"
    | "receipt";
}

export interface MaterialBindingSummary {
  pointer: string;
  status: string;
  evidenceIds: string[];
  probeIds: string[];
}

export interface ScoutSwarmState {
  dossierId: string;
  runId: string;
  delegationId?: string;
  driverVersion?: number;
  mode?: "discovery" | "audit" | "supplement";
  state: string;
  phase: string;
  round: number;
  membersCount: number;
  claimsCount: number;
  evidenceCount: number;
  reportState: string;
  archiveState?: "pending" | "published" | "failed";
  evidencePackVersion?: number;
  evidencePackRef?: string;
  targetsExamined?: number;
  targetsMet?: number;
  targetsTotal?: number;
  confirmedPlanVersion: number;
  finishRequested: boolean;
  startedAt: string;
  updatedAt: string;
  error: string;
  clarifyNudges?: number;
  lastNudgeAt?: string;
  wakeCount?: number;
  finishedAt?: string;
}

export interface ScoutState {
  status: "running" | "normalizing" | "done" | "error";
  source?: string;
  at?: string;
  summary?: string;
  error?: string;
  perspectives?: ScoutPerspective[];
  report?: ScoutReportSummary | null;
  rawCount?: number;
  urlCount?: number;
  droppedFabricatedUrls?: number;
  gaps?: ScoutGapItem[];
  moduleAlignment?: ModuleAlignmentItem[];
  knownPitfalls?: KnownPitfallItem[];
  bindingsCount?: number;
  evidencePack?: {
    runId: string;
    version: number;
    reportRef?: string;
    itemCount?: number;
  } | null;
  lastAction?: {
    mode: "discovery" | "audit" | "supplement";
    runId: string;
    delegationId?: string;
    targetId?: string;
    gapKind?: CurriculumGapKind;
    at: string;
  } | null;
  swarm?: ScoutSwarmState;
}

export interface SyllabusEntry {
  id: string;
  university: string;
  course: string;
  modules: string[];
  url: string;
}

export type MaterialOrigin = "user_upload" | "gap_swarm" | "discovery";

export interface ConceptEvidenceRef {
  materialId: string;
  chunkId?: string;
  locator: string;
}

export interface ConceptNode {
  id: string;
  name: string;
  description: string;
  evidence: ConceptEvidenceRef[];
}

export interface ConceptDependencyEdge {
  /** 必须先掌握的前置概念 ID。 */
  from: string;
  /** 依赖它的后续概念 ID。 */
  to: string;
  kind: "required" | "helpful";
  reason: string;
}

export interface HiddenPrerequisite {
  conceptId: string;
  name: string;
  requiredBy: string[];
  evidence: string[];
  confidence: number;
}

export interface TargetCompetency {
  id: string;
  description: string;
  conceptIds: string[];
}

export interface ConceptGraphSummary {
  version: number;
  analyzedAt: string;
  sourceIds: string[];
  concepts: ConceptNode[];
  dependencyEdges: ConceptDependencyEdge[];
  hiddenPrerequisites: HiddenPrerequisite[];
  targetCompetencies: TargetCompetency[];
  partial?: boolean;
  coverageNote?: string;
}

export type GapLevel = "solid" | "shaky" | "missing" | "unverified";

export interface GapDiagnosisItem {
  conceptId: string;
  name: string;
  level: GapLevel;
  reason: string;
  evidenceRound?: number;
  selectedForSwarm: boolean;
}

export interface GapDiagnosisState {
  graphVersion: number;
  rounds: number;
  active: boolean;
  completed: boolean;
  goal: string;
  items: GapDiagnosisItem[];
  useSwarmForGaps: boolean;
  updatedAt: string;
}

export interface MaterialItem {
  id: string;
  type: MaterialType;
  title: string;
  source: string;
  url: string;
  landingUrl?: string;
  needsUpload: boolean;
  status: MaterialStatus;
  reason: string;
  levelTag?: Difficulty;
  targetIds?: string[];
  hasSolutions?: boolean;
  probeStatus?: string;
  probeDetail?: string;
  assetId?: string;
  tocDigest?: string;
  evidencePack?: MaterialEvidencePackRef | null;
  bindings?: MaterialBindingSummary[];
  /** 仅服务端可见；公开视图只给 excerptPreview。 */
  excerpt?: string;
  excerptChars?: number;
  totalChars?: number;
  fileName?: string;
  uploaded?: boolean;
  uploadNote?: string;
  uploadedAt?: string;
  origin?: MaterialOrigin;
  bundleSourceId?: string;
  chunkCount?: number;
  contentHash?: string;
}

export interface PublicMaterialItem extends Omit<MaterialItem, "excerpt"> {
  excerptPreview: string;
}

export type WhiteboardNodeShape = "rect" | "ellipse" | "diamond" | "note" | "text";
export type WhiteboardColor = "ink" | "accent" | "green" | "blue" | "red" | "amber";

export interface WhiteboardNode {
  id: string;
  shape: WhiteboardNodeShape;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: WhiteboardColor;
  dashed?: boolean;
}

export interface WhiteboardEdge {
  from: string;
  to: string;
  label?: string;
  color?: WhiteboardColor;
  dashed?: boolean;
}

export interface TutorWhiteboardSpec {
  id: string;
  title: string;
  reason: string;
  caption?: string;
  nodes: WhiteboardNode[];
  edges: WhiteboardEdge[];
  drawioXml?: string;
  updatedAt: string;
}

export type DisciplineLensId =
  | "math_formal"
  | "cs_systems"
  | "life_natural"
  | "humanities_lang"
  | "social_econ"
  | "general";

export interface DisciplineLens {
  id: DisciplineLensId;
  label: string;
  shortBadge: string;
  focus: string;
}

export interface TutorAnatomyArtifact {
  id: string;
  title: string;
  metaphor: string;
  concept: string;
  controlsHint: string;
  html: string;
  model: string;
  createdAt: string;
}

export interface GameVerifyCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface TutorGameArtifact {
  id: string;
  title: string;
  tagline: string;
  mechanic: string;
  objective: string;
  focusConcept: string;
  html: string;
  verify: {
    passed: boolean;
    score: number;
    total: number;
    checks: GameVerifyCheck[];
    repaired?: boolean;
  };
  model: string;
  createdAt: string;
}

export interface TutorTurn {
  role: "user" | "assistant";
  content: string;
  mode?: string;
  persona?: PreferredStyle;
  lessonNo?: string;
  slidePage?: number | null;
  citedMaterials?: string[];
  /** 伴学导师自主决定拉起的实时白板蓝图（可选，简单问答为 null/undefined）。 */
  whiteboard?: TutorWhiteboardSpec | null;
  /** 按需生成的 Anatomy 等距互动原理剖面机（可选）。 */
  anatomy?: TutorAnatomyArtifact | null;
  /** 教学导演本轮采用的教法与理由（仅导师回复）。 */
  teaching?: TeachingNote | null;
  /** 主动开口（停留过久）产生的导师轮次。 */
  proactive?: boolean;
  at: string;
  usage?: ModelUsage;
}

export interface TutorThread {
  id: string;
  title: string;
  lessonNo?: string;
  createdAt: string;
  updatedAt: string;
  turns: TutorTurn[];
}

export interface LearnerProfile {
  priorLevel: PriorLevel;
  priorSummary: string;
  targetDepth: CurriculumDepth;
  calibratedDifficulty: Difficulty;
  preferredStyle: PreferredStyle;
  masteredConcepts: string[];
  recurringBlindSpots: string[];
  manualNote: string;
  difficultyLocked: boolean;
  updatedAt: string;
  /** 按学科自动识别的教授思维魂（随课程主题自动适配，零下拉框负担）。 */
  disciplineLens?: DisciplineLens;
  /** Hermes 风格后台静默侧写：学习者偏好的直觉与讲解风格标签（最多 8 条）。 */
  cognitiveStyle?: string[];
  /** Hermes 风格近期认知突破/持久记忆摘要（最多 8 条）。 */
  recentInsights?: string[];
  /** Hermes 风格后台侧写器一句话动态总评。 */
  profilerNote?: string;
  /** 最近一次后台静默蒸馏的时间戳。 */
  lastDistilledAt?: string | null;
  /** 最近一次蒸馏处理到的 transcript 条数，避免重复蒸馏。 */
  distilledTurnCount?: number;
  /** 按 nodeId/概念 key 记录 [0.05, 0.99] 掌握度，默认 0.35。 */
  bktMastery?: Record<string, number>;
  /** 最多 16 条高频错因标签。 */
  misconceptionTags?: string[];
  pedagogicalMode?: PedagogicalMode;
  /** 按单元记录当前提示级别（CoMeT H1–H4）。 */
  hintLevelByNode?: Record<string, number>;
  /** 学习行为汇总（教学导演的感知输入）。 */
  behavior?: LearningBehavior;
  /** 认知层级与表达边界；与 calibratedDifficulty 正交解耦。 */
  cognitive?: CognitiveProfile;
}

export interface Checkpoint {
  id: string;
  at: string;
  kind: string;
  nodeId: string;
  lessonNo: string;
  slidePage: number | null;
  summary: string;
  masteredAdd: string[];
  blindSpotAdd: string[];
}

export interface CurriculumProject {
  /** 课程档案 UUID；旧 p_* 只作为导入来源标识。 */
  id: string;
  subject: string;
  createdAt: string;
  updatedAt: string;
  step: 1 | 2 | 3 | 4;
  schemaVersion: number;
  revision: number;
  clarify: ClarifyState;
  searchContract: SearchContract;
  contractConfirmed: boolean;
  scout: ScoutState | null;
  syllabi: SyllabusEntry[];
  materials: MaterialItem[];
  map: CurriculumMap | null;
  nodes: CurriculumNode[];
  tutor: Record<string, TutorTurn[]>;
  /** 按单元保存的伴学多会话线程（无损迁移旧 tutor[nodeId]）。 */
  tutorThreads?: Record<string, TutorThread[]>;
  /** 按单元记录当前激活的伴学会话 ID。 */
  activeTutorThread?: Record<string, string>;
  /** 按单元保存的 Anatomy 互动原理剖面机，刷新不丢。 */
  anatomies?: Record<string, TutorAnatomyArtifact[]>;
  /** 按单元保存的 Game-Anything 实战闯关微游戏，刷新不丢。 */
  games?: Record<string, TutorGameArtifact[]>;
  /** 01 教育心理顾问沉淀的学习者画像。 */
  intake?: LearnerIntake;
  /** 学习行为事件流（环形，最多 300 条）。 */
  behaviorLog?: BehaviorEvent[];
  exams: Record<string, CurriculumExamRecord>;
  learnerProfile: LearnerProfile | null;
  checkpoints: Checkpoint[];
  /** 导入来源（如 p_9a3883ebb8）；新档为空。 */
  sourceId?: string;
  /** 01 咨询内多源材料解构出的概念依赖图。 */
  conceptGraph?: ConceptGraphSummary | null;
  /** 01 咨询内 5–8 轮苏格拉底 GAP 诊断状态。 */
  gapDiagnosis?: GapDiagnosisState | null;
  /** 费曼复述对局（按单元保存最近一局，hiddenMisconception 仅服务端可见）。 */
  teachbacks?: Record<string, TeachBackSession>;
  /** 定向回炉补洞卡（费曼或实战失败后自动生成）。 */
  patches?: RemediationPatch[];
}

export interface CurriculumPublicView
  extends Omit<
    CurriculumProject,
    "materials" | "exams" | "learnerProfile" | "teachbacks"
  > {
  materials: PublicMaterialItem[];
  exams: Record<string, PublicCurriculumExamRecord>;
  learnerProfile: LearnerProfile;
  teachbacks: Record<string, PublicTeachBackSession>;
  patches: RemediationPatch[];
  closedBookNodeId?: string | null;
}

export interface TranscriptEntry {
  opId?: string;
  ts?: string;
  projectId?: string;
  nodeId?: string;
  threadId?: string;
  lessonNo?: string;
  slidePage?: number | null;
  persona?: string;
  mode?: string;
  selectedQuote?: string;
  userMsg?: string;
  aiReply?: string;
  citedMaterials?: string[];
  whiteboard?: TutorWhiteboardSpec | null;
  usage?: ModelUsage | null;
  [key: string]: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown, max = 2000): string {
  const raw =
    typeof value === "string"
      ? value
      : value === null || value === undefined
        ? ""
        : String(value);
  return raw.trim().slice(0, max);
}

export function stringList(
  value: unknown,
  maxItems = 12,
  maxLength = 200,
): string[] {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,，、;；]/)
      : [];
  return items
    .map((item) => text(item, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
}

export function isHttpUrl(value: unknown): boolean {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

function dialValue(constraints: string, label: string): string {
  const match = constraints.match(
    new RegExp(`【${label}】\\s*([^\\n；;]+)`),
  );
  return match ? match[1].trim() : "";
}

const isDepth = (value: unknown): value is CurriculumDepth =>
  CURRICULUM_DEPTHS.includes(value as CurriculumDepth);
const isPathBias = (value: unknown): value is CurriculumPathBias =>
  CURRICULUM_PATH_BIASES.includes(value as CurriculumPathBias);
const isDifficulty = (value: unknown): value is Difficulty =>
  DIFFICULTIES.includes(value as Difficulty);

export interface InferredProfile {
  targetDepth: CurriculumDepth;
  priorLevel: PriorLevel;
  calibratedDifficulty: Difficulty;
}

/** demo 的深度/基础推断，供契约保存和迁移补齐侧写共用。 */
export function inferDepthAndDifficulty(input: {
  searchContract?: Partial<SearchContract> | null;
}): InferredProfile {
  const contract = input.searchContract ?? {};
  const constraints = text(contract.constraints, 800);
  const goal = text(contract.goal, 800);
  const background = text(contract.background ?? contract.baseline, 800);
  const all = `${constraints}\n${goal}\n${background}`;

  let targetDepth: CurriculumDepth = "读懂文献";
  const dial = dialValue(constraints, "深度标尺");
  if (isDepth(dial)) targetDepth = dial;
  else if (isDepth(contract.depth)) targetDepth = contract.depth;
  else if (
    /通识欣赏|纯兴趣|科普|零基础/.test(all) &&
    !/独立研究|测度论级|严格证明/.test(all)
  )
    targetDepth = "通识欣赏";
  else if (/独立研究|研究生|测度论级|严格证明/.test(all))
    targetDepth = "独立研究";

  let priorLevel: PriorLevel = "beginner";
  if (/零基础|无古代语言基础|未学过|没有任何|完全不懂|零星接触/.test(background))
    priorLevel = "zero";
  else if (/进阶|熟练|多年|研究/.test(background)) priorLevel = "advanced";
  else if (/入门|一定基础|学过/.test(background)) priorLevel = "intermediate";

  const hasFoundationalGap =
    /尚未|未写过|未系统|缺.{0,8}训练|需补课|不熟|基础较弱|没接触|薄弱/.test(
      background,
    );

  let calibratedDifficulty: Difficulty = "L2";
  if (priorLevel === "zero" || targetDepth === "通识欣赏")
    calibratedDifficulty = "L1";
  else if (
    priorLevel === "advanced" ||
    (targetDepth === "独立研究" &&
      priorLevel === "intermediate" &&
      !hasFoundationalGap)
  )
    calibratedDifficulty = "L3";

  return { targetDepth, priorLevel, calibratedDifficulty };
}

/** 契约规范化：兼容 demo 的 baseline/universities，并保留双拨盘标签。 */
export function normalizeSearchContract(input: unknown): SearchContract {
  const raw = isRecord(input) ? input : {};
  const constraints = text(raw.constraints, 800);
  const inferred = inferDepthAndDifficulty({
    searchContract: {
      depth: isDepth(raw.depth) ? raw.depth : undefined,
      goal: text(raw.goal, 800),
      constraints,
      background: text(raw.background ?? raw.baseline, 800),
    },
  });

  let depth = inferred.targetDepth;
  const depthDial = dialValue(constraints, "深度标尺");
  if (isDepth(depthDial)) depth = depthDial;
  else if (isDepth(raw.depth)) depth = raw.depth;

  let pathBias: CurriculumPathBias = "双轨并重";
  const pathDial = dialValue(constraints, "路径倾向");
  if (isPathBias(pathDial)) pathBias = pathDial;
  else if (isPathBias(raw.pathBias)) pathBias = raw.pathBias;

  const background = text(raw.background ?? raw.baseline, 800);
  const targetUniversities = stringList(
    raw.targetUniversities ?? raw.universities,
    10,
    80,
  );
  const materialTypes = stringList(raw.materialTypes, 8, 60).filter(
    (item): item is MaterialType =>
      MATERIAL_TYPES.includes(item as MaterialType),
  );

  return {
    depth,
    pathBias,
    goal: text(raw.goal, 800),
    background,
    constraints,
    targetUniversities,
    materialTypes,
    queries: stringList(raw.queries, 10, 160),
    baseline: background,
    universities: targetUniversities,
  };
}

export function defaultSearchContract(): SearchContract {
  return normalizeSearchContract({});
}

export const isLessonEngine = (value: unknown): value is LessonEngineId =>
  LESSON_ENGINES.includes(value as LessonEngineId);

export const isPedagogicalMode = (value: unknown): value is PedagogicalMode =>
  ["worked_first", "productive_failure", "express"].includes(
    value as PedagogicalMode,
  );

function clampMastery(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(0.99, Math.max(0.05, n));
}

function pair(value: unknown, min: number): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const first = Math.round(Number(value[0]));
  const second = Math.round(Number(value[1]));
  if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
  if (first < min || second < first) return null;
  return [first, second];
}

function verbatim(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function symbolTable(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    const name = text(key, 80);
    if (name) out[name] = text(item, 240);
  }
  return out;
}

function normalizeCometState(raw: unknown): CometState | null {
  if (!isRecord(raw)) return null;
  const rawLevel = Math.round(Number(raw.level));
  const level = ([1, 2, 3, 4].includes(rawLevel) ? rawLevel : 1) as
    | 1
    | 2
    | 3
    | 4;
  const history: CometState["history"] = [];
  if (Array.isArray(raw.history)) {
    for (const entry of raw.history.filter(isRecord).slice(-50)) {
      const entryLevel = Math.round(Number(entry.level));
      history.push({
        role: entry.role === "assistant" ? "assistant" : "user",
        text: text(entry.text, 2_000),
        level: ([1, 2, 3, 4].includes(entryLevel) ? entryLevel : level) as
          | 1
          | 2
          | 3
          | 4,
        at: text(entry.at, 40) || nowIso(),
      });
    }
  }
  return {
    level,
    attempts: Math.max(0, Math.round(Number(raw.attempts) || 0)),
    passed: !!raw.passed,
    takeUpCount: Math.max(0, Math.round(Number(raw.takeUpCount) || 0)),
    ...(typeof raw.lastFeedback === "string"
      ? { lastFeedback: text(raw.lastFeedback, 2_000) }
      : {}),
    history,
  };
}

/** 锚点落盘/读回都过一遍；缺关键真实字段的条目直接丢弃，避免伪造扩散。 */
export function normalizeAnchorPack(
  raw: unknown,
  fallbackNodeId = "",
): MaterialAnchorPack | null {
  if (!isRecord(raw)) return null;
  const textbookAnchors: TextbookAnchor[] = [];
  if (Array.isArray(raw.textbookAnchors)) {
    for (const item of raw.textbookAnchors.filter(isRecord).slice(0, 8)) {
      const id = text(item.id, 80);
      const excerpt = verbatim(item.verbatimExcerpt, 24_000);
      if (!id || !excerpt) continue;
      const anchorSource = ["evidence_pack", "local_excerpt", "public_fetch"].includes(text(item.source, 30))
        ? (text(item.source, 30) as AnchorSource)
        : undefined;
      textbookAnchors.push({
        id,
        materialId: text(item.materialId, 80),
        sourceTitle: text(item.sourceTitle, 200),
        url: text(item.url, 800),
        pageRange: pair(item.pageRange, 1),
        sectionTitle: text(item.sectionTitle, 240),
        verbatimExcerpt: excerpt,
        symbolTable: symbolTable(item.symbolTable),
        ...(anchorSource ? { source: anchorSource } : {}),
        ...(item.packItemId ? { packItemId: text(item.packItemId, 80) } : {}),
      });
    }
  }
  const videoAnchors: VideoAnchor[] = [];
  if (Array.isArray(raw.videoAnchors)) {
    for (const item of raw.videoAnchors.filter(isRecord).slice(0, 8)) {
      const id = text(item.id, 80);
      const videoId = text(item.videoId, 20);
      const startSec = Math.max(0, Math.floor(Number(item.startSec) || 0));
      const endSec = Math.max(0, Math.floor(Number(item.endSec) || 0));
      const snippet = verbatim(item.transcriptSnippet, 24_000);
      if (!id || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
      if (endSec <= startSec || !snippet) continue;
      const anchorSource = ["evidence_pack", "local_excerpt", "public_fetch"].includes(text(item.source, 30))
        ? (text(item.source, 30) as AnchorSource)
        : undefined;
      videoAnchors.push({
        id,
        materialId: text(item.materialId, 80),
        sourceTitle: text(item.sourceTitle, 200),
        videoId,
        url: text(item.url, 800),
        startSec,
        endSec,
        transcriptSnippet: snippet,
        keyTakeaway: text(item.keyTakeaway, 400),
        ...(anchorSource ? { source: anchorSource } : {}),
        ...(item.packItemId ? { packItemId: text(item.packItemId, 80) } : {}),
      });
    }
  }
  const repoAnchors: RepoAnchor[] = [];
  if (Array.isArray(raw.repoAnchors)) {
    for (const item of raw.repoAnchors.filter(isRecord).slice(0, 4)) {
      const id = text(item.id, 80);
      const filePath = text(item.filePath, 400);
      const code = verbatim(item.verbatimCode, 24_000);
      const lineRange = pair(item.lineRange, 1);
      if (!id || !filePath || !code || !lineRange) continue;
      const anchorSource = ["evidence_pack", "local_excerpt", "public_fetch"].includes(text(item.source, 30))
        ? (text(item.source, 30) as AnchorSource)
        : undefined;
      repoAnchors.push({
        id,
        materialId: text(item.materialId, 80),
        repo: text(item.repo, 200),
        url: text(item.url, 1_000),
        filePath,
        lineRange,
        verbatimCode: code,
        symbolNotes: text(item.symbolNotes, 600),
        ...(anchorSource ? { source: anchorSource } : {}),
        ...(item.packItemId ? { packItemId: text(item.packItemId, 80) } : {}),
      });
    }
  }
  return {
    extractedAt: text(raw.extractedAt, 40) || nowIso(),
    nodeId: text(raw.nodeId, 20) || fallbackNodeId,
    textbookAnchors,
    videoAnchors,
    repoAnchors,
    warnings: stringList(raw.warnings, 24, 400),
  };
}

export function normalizeLessonVariant(raw: unknown): LessonVariantRecord | null {
  if (!isRecord(raw) || !isLessonEngine(raw.engine)) return null;
  if (!isRecord(raw.payload)) return null;
  const interactionState: Record<string, CometState> = {};
  if (isRecord(raw.interactionState)) {
    for (const [key, value] of Object.entries(raw.interactionState).slice(0, 64)) {
      const state = normalizeCometState(value);
      if (state && text(key, 120)) interactionState[text(key, 120)] = state;
    }
  }
  const usage =
    raw.usage === "unknown"
      ? ("unknown" as const)
      : isRecord(raw.usage) &&
          Number.isFinite(Number(raw.usage.prompt)) &&
          Number.isFinite(Number(raw.usage.completion))
        ? {
            prompt: Number(raw.usage.prompt),
            completion: Number(raw.usage.completion),
          }
        : undefined;
  return {
    engine: raw.engine,
    compiledAt: text(raw.compiledAt, 40) || nowIso(),
    model: text(raw.model, 160),
    pedagogicalMode: isPedagogicalMode(raw.pedagogicalMode)
      ? raw.pedagogicalMode
      : "productive_failure",
    anchorIds: stringList(raw.anchorIds, 64, 120),
    payload: raw.payload as unknown as LessonVariantRecord["payload"],
    interactionState,
    ...(usage ? { usage } : {}),
  };
}

/**
 * 侧写可选字段规范化：老档案没有 bktMastery / misconceptionTags /
 * pedagogicalMode 时保持缺省，绝不写默认值污染已有 JSON。
 */
export function normalizeProfile(profile: LearnerProfile): LearnerProfile {
  if (isRecord(profile.cognitive)) {
    profile.cognitive = normalizeCognitiveProfile(profile.cognitive);
  } else if (profile.cognitive !== undefined) {
    delete profile.cognitive;
  }
  if (isRecord(profile.bktMastery)) {
    const mastery: Record<string, number> = {};
    for (const [key, value] of Object.entries(profile.bktMastery).slice(0, 64)) {
      const name = text(key, 80);
      const p = clampMastery(value);
      if (name && p !== null) mastery[name] = p;
    }
    profile.bktMastery = mastery;
  } else if (profile.bktMastery !== undefined) {
    delete profile.bktMastery;
  }
  if (Array.isArray(profile.misconceptionTags)) {
    profile.misconceptionTags = stringList(profile.misconceptionTags, 16, 80);
  } else if (profile.misconceptionTags !== undefined) {
    delete profile.misconceptionTags;
  }
  if (!isPedagogicalMode(profile.pedagogicalMode) && profile.pedagogicalMode !== undefined)
    delete profile.pedagogicalMode;
  if (isRecord(profile.hintLevelByNode)) {
    const levels: Record<string, number> = {};
    for (const [key, value] of Object.entries(profile.hintLevelByNode).slice(0, 64)) {
      const n = Math.round(Number(value));
      if (key && n >= 1 && n <= 4) levels[text(key, 80)] = n;
    }
    profile.hintLevelByNode = levels;
  } else if (profile.hintLevelByNode !== undefined) {
    delete profile.hintLevelByNode;
  }
  if (profile.behavior !== undefined && !isRecord(profile.behavior)) delete profile.behavior;
  return profile;
}

/** 侧写规范化别名：保留并透传 cognitive，不丢任何已有字段。 */
export const normalizeLearnerProfile = normalizeProfile;

export function emptyIntake(): LearnerIntake {
  return {
    mode: null,
    motivation: "",
    currentLevel: "",
    targetLevel: "",
    themeScope: [],
    timeBudget: "",
    probes: [],
    updatedAt: nowIso(),
  };
}

export function normalizeIntake(raw: unknown): LearnerIntake {
  const r = isRecord(raw) ? raw : {};
  const mode = r.mode === "explore" || r.mode === "direct" ? r.mode : null;
  const probes = Array.isArray(r.probes)
    ? r.probes
        .filter(isRecord)
        .map((p) => ({
          q: text(p.q, 240),
          a: text(p.a, 400),
          verdict: (["solid", "shaky", "missing"].includes(String(p.verdict))
            ? p.verdict
            : "shaky") as ProbeVerdict,
        }))
        .filter((p) => p.q)
        .slice(-6)
    : [];
  return {
    mode,
    motivation: text(r.motivation, 400),
    currentLevel: text(r.currentLevel, 400),
    targetLevel: text(r.targetLevel, 400),
    themeScope: stringList(r.themeScope, 12, 60),
    timeBudget: text(r.timeBudget, 160),
    probes,
    updatedAt: text(r.updatedAt, 40) || nowIso(),
  };
}


/** demo 的侧写兜底；读接口和公开投影都会调用，不落盘。 */
function legacyCognitiveFor(
  project: CurriculumProject,
  profile: { priorLevel?: PriorLevel; targetDepth?: CurriculumDepth },
): CognitiveProfile {
  return inferCognitiveProfile(
    {
      subject: project.subject,
      searchContract: project.searchContract,
      intake: project.intake,
      priorLevel: profile.priorLevel,
      targetDepth: profile.targetDepth,
    },
    { legacy: true },
  );
}

export function ensureLearnerProfile(project: CurriculumProject): LearnerProfile {
  if (!Array.isArray(project.checkpoints)) project.checkpoints = [];
  const inferred = inferDepthAndDifficulty({ searchContract: project.searchContract });
  const existing = project.learnerProfile;

  if (!isRecord(existing)) {
    project.learnerProfile = {
      priorLevel: inferred.priorLevel,
      priorSummary:
        text(project.searchContract?.background, 400) || "未填写基础说明",
      targetDepth: inferred.targetDepth,
      calibratedDifficulty: inferred.calibratedDifficulty,
      preferredStyle: "platonic",
      masteredConcepts: [],
      recurringBlindSpots: [],
      manualNote: "",
      difficultyLocked: false,
      updatedAt: nowIso(),
      cognitive: inferCognitiveProfile(
        {
          subject: project.subject,
          searchContract: project.searchContract,
          intake: project.intake,
          priorLevel: inferred.priorLevel,
          targetDepth: inferred.targetDepth,
        },
        { legacy: true },
      ),
    };
    return project.learnerProfile;
  }

  const profile = existing as unknown as LearnerProfile;  if (!profile.priorSummary && project.searchContract?.background)
    profile.priorSummary = text(project.searchContract.background, 400);
  if (!isDepth(profile.targetDepth)) profile.targetDepth = inferred.targetDepth;
  if (!isDifficulty(profile.calibratedDifficulty))
    profile.calibratedDifficulty = inferred.calibratedDifficulty;
  if (!["platonic", "direct", "drill"].includes(profile.preferredStyle))
    profile.preferredStyle = "platonic";
  if (!Array.isArray(profile.masteredConcepts)) profile.masteredConcepts = [];
  if (!Array.isArray(profile.recurringBlindSpots))
    profile.recurringBlindSpots = [];
  if (!profile.updatedAt) profile.updatedAt = nowIso();
  if (typeof profile.manualNote !== "string") profile.manualNote = "";
  profile.difficultyLocked = !!profile.difficultyLocked;
  if (!["zero", "beginner", "intermediate", "advanced"].includes(profile.priorLevel))
    profile.priorLevel = inferred.priorLevel;
  if (!isRecord(profile.cognitive)) {
    profile.cognitive = legacyCognitiveFor(project, profile);
  } else {
    profile.cognitive = normalizeCognitiveProfile(profile.cognitive);
  }
  return normalizeProfile(profile);
}

export function createInitialProject(
  dossierId: string,
  subject = "",
): CurriculumProject {
  const at = nowIso();
  return {
    id: dossierId,
    subject,
    createdAt: at,
    updatedAt: at,
    step: 1,
    schemaVersion: CURRICULUM_SCHEMA_VERSION,
    revision: 0,
    clarify: { messages: [], ready: false },
    searchContract: defaultSearchContract(),
    contractConfirmed: false,
    scout: null,
    syllabi: [],
    materials: [],
    map: null,
    nodes: [],
    tutor: {},
    exams: {},
    learnerProfile: null,
    checkpoints: [],
  };
}

const MATERIAL_ORIGINS: readonly MaterialOrigin[] = [
  "user_upload",
  "gap_swarm",
  "discovery",
];

function normalizeMaterialOrigin(value: unknown): MaterialOrigin | undefined {
  const raw = text(value, 32);
  return MATERIAL_ORIGINS.includes(raw as MaterialOrigin)
    ? (raw as MaterialOrigin)
    : undefined;
}

function normalizeEvidenceRef(raw: unknown, fallbackMaterialId = ""): ConceptEvidenceRef | null {
  if (typeof raw === "string") {
    const locator = text(raw, 240);
    if (!locator) return null;
    return { materialId: fallbackMaterialId, locator };
  }
  if (!isRecord(raw)) return null;
  const materialId = text(raw.materialId ?? raw.material ?? raw.sourceId, 80) || fallbackMaterialId;
  const locator =
    text(raw.locator ?? raw.location ?? raw.ref ?? raw.chunkId, 240) || "全文";
  if (!materialId && !locator) return null;
  const chunkId = text(raw.chunkId ?? raw.chunk_id, 80);
  return {
    materialId,
    ...(chunkId ? { chunkId } : {}),
    locator,
  };
}

export function normalizeConceptGraph(raw: unknown): ConceptGraphSummary | null {
  if (!isRecord(raw)) return null;
  const sourceIds = stringList(raw.sourceIds, 64, 80);
  const concepts: ConceptNode[] = [];
  if (Array.isArray(raw.concepts)) {
    for (const item of raw.concepts.filter(isRecord).slice(0, 120)) {
      const id = text(item.id ?? item.conceptId, 80);
      const name = text(item.name ?? item.title ?? id, 120);
      if (!name && !id) continue;
      const evidence: ConceptEvidenceRef[] = [];
      if (Array.isArray(item.evidence)) {
        for (const ref of item.evidence.slice(0, 12)) {
          const normalized = normalizeEvidenceRef(ref, sourceIds[0] ?? "");
          if (normalized) evidence.push(normalized);
        }
      }
      concepts.push({
        id: id || name,
        name: name || id,
        description: text(item.description ?? item.summary, 400),
        evidence,
      });
    }
  }
  const dependencyEdges: ConceptDependencyEdge[] = [];
  if (Array.isArray(raw.dependencyEdges)) {
    for (const item of raw.dependencyEdges.filter(isRecord).slice(0, 200)) {
      const from = text(item.from ?? item.prerequisite, 80);
      const to = text(item.to ?? item.concept, 80);
      if (!from || !to || from === to) continue;
      dependencyEdges.push({
        from,
        to,
        kind: text(item.kind, 20) === "helpful" ? "helpful" : "required",
        reason: text(item.reason, 240),
      });
    }
  }
  const hiddenPrerequisites: HiddenPrerequisite[] = [];
  if (Array.isArray(raw.hiddenPrerequisites)) {
    for (const item of raw.hiddenPrerequisites.filter(isRecord).slice(0, 60)) {
      const name = text(item.name ?? item.title ?? item.conceptId, 120);
      const conceptId = text(item.conceptId ?? item.id, 80) || name;
      if (!name && !conceptId) continue;
      const evidence: string[] = [];
      if (Array.isArray(item.evidence)) {
        for (const ref of item.evidence.slice(0, 12)) {
          if (typeof ref === "string") {
            const value = text(ref, 240);
            if (value) evidence.push(value);
          } else if (isRecord(ref)) {
            const materialId = text(ref.materialId ?? ref.material, 80);
            const locator = text(ref.locator ?? ref.chunkId ?? ref.ref, 240);
            const value = [materialId, locator].filter(Boolean).join(" · ");
            if (value) evidence.push(value);
          }
        }
      } else if (typeof item.evidence === "string") {
        const value = text(item.evidence, 240);
        if (value) evidence.push(value);
      }
      const confidenceRaw = Number(item.confidence);
      hiddenPrerequisites.push({
        conceptId: conceptId || name,
        name: name || conceptId,
        requiredBy: stringList(item.requiredBy, 12, 80),
        evidence,
        confidence: Number.isFinite(confidenceRaw)
          ? Math.min(1, Math.max(0, confidenceRaw))
          : 0.6,
      });
    }
  }
  const targetCompetencies: TargetCompetency[] = [];
  if (Array.isArray(raw.targetCompetencies)) {
    for (const item of raw.targetCompetencies.filter(isRecord).slice(0, 24)) {
      const description = text(item.description ?? item.name ?? item.title, 300);
      if (!description) continue;
      const id = text(item.id, 80) || `T${targetCompetencies.length + 1}`;
      targetCompetencies.push({
        id,
        description,
        conceptIds: stringList(item.conceptIds, 24, 80),
      });
    }
  }
  const versionRaw = Math.floor(Number(raw.version));
  const analyzedAt = text(raw.analyzedAt, 40) || nowIso();
  return {
    version: Number.isFinite(versionRaw) && versionRaw >= 1 ? versionRaw : 1,
    analyzedAt,
    sourceIds,
    concepts,
    dependencyEdges,
    hiddenPrerequisites,
    targetCompetencies,
    ...(raw.partial === true ? { partial: true } : {}),
    ...(text(raw.coverageNote, 400)
      ? { coverageNote: text(raw.coverageNote, 400) }
      : {}),
  };
}

const GAP_LEVELS: readonly GapLevel[] = [
  "solid",
  "shaky",
  "missing",
  "unverified",
];

function normalizeGapLevel(value: unknown): GapLevel {
  const raw = text(value, 20);
  return GAP_LEVELS.includes(raw as GapLevel) ? (raw as GapLevel) : "unverified";
}

export function normalizeGapDiagnosis(raw: unknown): GapDiagnosisState | null {
  if (!isRecord(raw)) return null;
  const graphVersionRaw = Math.floor(Number(raw.graphVersion));
  const roundsRaw = Math.floor(Number(raw.rounds));
  const items: GapDiagnosisItem[] = [];
  if (Array.isArray(raw.items)) {
    for (const item of raw.items.filter(isRecord).slice(0, 80)) {
      const conceptId = text(item.conceptId ?? item.id, 80);
      const name = text(item.name ?? item.title, 120) || conceptId;
      if (!conceptId && !name) continue;
      const evidenceRoundRaw = Math.floor(Number(item.evidenceRound));
      items.push({
        conceptId: conceptId || name,
        name: name || conceptId,
        level: normalizeGapLevel(item.level),
        reason: text(item.reason, 300),
        ...(Number.isFinite(evidenceRoundRaw) && evidenceRoundRaw > 0
          ? { evidenceRound: evidenceRoundRaw }
          : {}),
        selectedForSwarm: item.selectedForSwarm !== false,
      });
    }
  }
  return {
    graphVersion:
      Number.isFinite(graphVersionRaw) && graphVersionRaw >= 1 ? graphVersionRaw : 1,
    rounds: Number.isFinite(roundsRaw) && roundsRaw > 0 ? roundsRaw : 0,
    active: !!raw.active,
    completed: !!raw.completed,
    goal: text(raw.goal, 400),
    items,
    useSwarmForGaps: raw.useSwarmForGaps !== false,
    updatedAt: text(raw.updatedAt, 40) || nowIso(),
  };
}

function normalizeMaterial(raw: unknown): MaterialItem | null {
  if (!isRecord(raw)) return null;
  const type = MATERIAL_TYPES.includes(raw.type as MaterialType)
    ? (raw.type as MaterialType)
    : "corpus";
  const status = MATERIAL_STATUSES.includes(raw.status as MaterialStatus)
    ? (raw.status as MaterialStatus)
    : "kept";
  const title = text(raw.title, 200);
  if (!title) return null;
  const levelTag = isDifficulty(raw.levelTag) ? raw.levelTag : undefined;
  const targetIds = Array.isArray(raw.targetIds)
    ? stringList(raw.targetIds, 12, 80)
    : undefined;
  const evidencePackRaw = isRecord(raw.evidencePack) ? raw.evidencePack : null;
  const evidencePack: MaterialEvidencePackRef | undefined =
    evidencePackRaw &&
    text(evidencePackRaw.runId, 64) &&
    Number.isSafeInteger(Number(evidencePackRaw.version)) &&
    Number(evidencePackRaw.version) >= 1 &&
    text(evidencePackRaw.itemId, 80)
      ? {
          runId: text(evidencePackRaw.runId, 64),
          version: Number(evidencePackRaw.version),
          itemId: text(evidencePackRaw.itemId, 80),
          kind: (text(evidencePackRaw.kind, 32) || "document") as MaterialEvidencePackRef["kind"],
        }
      : undefined;
  const bindings: MaterialBindingSummary[] | undefined = Array.isArray(raw.bindings)
    ? raw.bindings
        .filter(isRecord)
        .slice(0, 8)
        .map((b) => ({
          pointer: text(b.pointer, 160),
          status: text(b.status, 40),
          evidenceIds: stringList(b.evidenceIds, 12, 80),
          probeIds: stringList(b.probeIds, 12, 80),
        }))
        .filter((b) => b.pointer)
    : undefined;
  const origin = normalizeMaterialOrigin(raw.origin);
  const bundleSourceId = text(raw.bundleSourceId, 120);
  const chunkCountRaw = Math.floor(Number(raw.chunkCount));
  const contentHash = text(raw.contentHash, 64);
  return {
    ...(raw as unknown as MaterialItem),
    id: text(raw.id, 40),
    type,
    title,
    source: text(raw.source, 160),
    url: text(raw.url, 600),
    ...(raw.landingUrl ? { landingUrl: text(raw.landingUrl, 600) } : {}),
    needsUpload: !!raw.needsUpload,
    status,
    reason: text(raw.reason, 240),
    ...(levelTag ? { levelTag } : {}),
    ...(targetIds?.length ? { targetIds } : {}),
    ...(typeof raw.hasSolutions === "boolean" ? { hasSolutions: raw.hasSolutions } : {}),
    ...(raw.probeStatus ? { probeStatus: text(raw.probeStatus, 40) } : {}),
    ...(raw.probeDetail ? { probeDetail: text(raw.probeDetail, 300) } : {}),
    ...(raw.assetId ? { assetId: text(raw.assetId, 120) } : {}),
    ...(raw.tocDigest ? { tocDigest: text(raw.tocDigest, 400) } : {}),
    ...(evidencePack ? { evidencePack } : {}),
    ...(bindings?.length ? { bindings } : {}),
    excerpt: typeof raw.excerpt === "string" ? raw.excerpt.slice(0, MAX_MATERIAL_EXCERPT) : "",
    excerptChars: Number.isFinite(Number(raw.excerptChars))
      ? Math.max(0, Number(raw.excerptChars))
      : undefined,
    totalChars: Number.isFinite(Number(raw.totalChars))
      ? Math.max(0, Number(raw.totalChars))
      : undefined,
    fileName: raw.fileName ? text(raw.fileName, 200) : undefined,
    uploaded: !!raw.uploaded,
    uploadNote: raw.uploadNote ? text(raw.uploadNote, 200) : undefined,
    uploadedAt: raw.uploadedAt ? text(raw.uploadedAt, 40) : undefined,
    ...(origin ? { origin } : {}),
    ...(bundleSourceId ? { bundleSourceId } : {}),
    ...(Number.isFinite(chunkCountRaw) && chunkCountRaw >= 0
      ? { chunkCount: chunkCountRaw }
      : {}),
    ...(contentHash ? { contentHash } : {}),
  };
}

function normalizeGeneration(raw: unknown): LessonGeneration {
  if (!isRecord(raw)) return { status: "idle" };
  const rawStatus = text(raw.status, 30);
  if (!rawStatus)
    return { ...(raw as unknown as LessonGeneration), status: "idle" };
  const status: LessonGenerationStatus = [
    "idle",
    "queued",
    "running",
    "succeeded",
    "failed",
    "unconfirmed",
  ].includes(rawStatus)
    ? (rawStatus as LessonGenerationStatus)
    : rawStatus === "processing"
      ? "running"
      : "queued";
  const pollInterval = Number(raw.pollIntervalMs);
  return {
    ...(raw as unknown as LessonGeneration),
    status,
    jobId: raw.jobId ? text(raw.jobId, 200) : undefined,
    step: raw.step ? text(raw.step, 120) : undefined,
    message: raw.message ? text(raw.message, 300) : undefined,
    progress: Number.isFinite(Number(raw.progress)) ? Number(raw.progress) : undefined,
    pollIntervalMs: Number.isFinite(pollInterval) ? Math.max(0, pollInterval) : undefined,
    startedAt: raw.startedAt ? text(raw.startedAt, 40) : undefined,
    polledAt: raw.polledAt ? text(raw.polledAt, 40) : undefined,
    finishedAt: raw.finishedAt ? text(raw.finishedAt, 40) : undefined,
    classroomId: raw.classroomId ? text(raw.classroomId, 120) : undefined,
    scenesGenerated:
      raw.scenesGenerated === null || raw.scenesGenerated === undefined
        ? null
        : Number(raw.scenesGenerated) || 0,
    totalScenes:
      raw.totalScenes === null || raw.totalScenes === undefined
        ? null
        : Number(raw.totalScenes) || 0,
    error: raw.error ? text(raw.error, 500) : undefined,
    requestKey: raw.requestKey ? text(raw.requestKey, 120) : undefined,
    intentAt: raw.intentAt ? text(raw.intentAt, 40) : undefined,
  };
}

function normalizeLesson(raw: unknown, index: number, nodeId = ""): NodeLesson {
  const record = isRecord(raw) ? raw : {};
  const no = /^\d{2}$/.test(text(record.no, 4))
    ? text(record.no, 2)
    : String(index + 1).padStart(2, "0");
  const conceptIds = stringList(record.conceptIds, 24, 120);
  const visualBlueprint = normalizeVisualBlueprint(
    record.visualBlueprint,
    nodeId ? `${nodeId}-${no}` : no,
  );
  const quality = normalizeClassroomQuality(record.quality);
  const generationFingerprint = text(record.generationFingerprint, 128);
  const progress = isRecord(record.progress) ? record.progress : {};
  const classroom = isRecord(record.classroom)
    ? {
        ...(record.classroom as unknown as ClassroomSnapshot),
        id: text(record.classroom.id, 120),
        stage: record.classroom.stage ? text(record.classroom.stage, 80) : null,
        scenes: Array.isArray(record.classroom.scenes)
          ? (record.classroom.scenes as unknown[])
          : [],
        fetchedAt: text(record.classroom.fetchedAt, 40),
        url: text(record.classroom.url, 600),
      }
    : null;
  const variants: Partial<Record<LessonEngineId, LessonVariantRecord>> = {};
  if (isRecord(record.variants)) {
    for (const engine of LESSON_ENGINES) {
      const variant = normalizeLessonVariant(record.variants[engine]);
      if (variant) variants[engine] = variant;
    }
  }
  return {
    ...(record as unknown as NodeLesson),
    no,
    title: text(record.title, 160),
    points: stringList(record.points, 6, 200),
    anchor: text(record.anchor, 300),
    requirement: text(record.requirement, 1200),
    gen: normalizeGeneration(record.gen),
    classroom,
    ...(isRecord(record.variants) ? { variants } : {}),
    ...(Array.isArray(record.conceptIds) || conceptIds.length
      ? { conceptIds }
      : {}),
    ...(record.visualBlueprint !== undefined
      ? {
          visualBlueprint:
            record.visualBlueprint === null ? null : visualBlueprint,
        }
      : {}),
    ...(generationFingerprint ? { generationFingerprint } : {}),
    ...(record.quality !== undefined
      ? { quality: record.quality === null ? null : quality }
      : {}),
    progress: {
      page: Number.isFinite(Number(progress.page))
        ? Math.max(0, Math.round(Number(progress.page)))
        : 0,
      seen: Array.isArray(progress.seen)
        ? progress.seen
            .map(Number)
            .filter((n) => Number.isInteger(n) && n >= 0)
            .slice(0, 500)
        : [],
      at: progress.at ? text(progress.at, 40) : undefined,
    },
  };
}

const MASTERY_POLICIES: readonly MasteryPolicy[] = ["legacy", "dual_gate"];
const MASTERY_PHASES: readonly MasteryPhase[] = [
  "learning",
  "teachback",
  "exam_ready",
  "exam_active",
  "remediation",
  "mastered",
];

function clampScore(value: unknown, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(0, Math.round(n)));
}

export function normalizeMasteryState(raw: unknown): MasteryState | null {
  if (!isRecord(raw)) return null;
  const rawPolicy = text(raw.policy, 20);
  const policy: MasteryPolicy = MASTERY_POLICIES.includes(
    rawPolicy as MasteryPolicy,
  )
    ? (rawPolicy as MasteryPolicy)
    : "legacy";
  const rawPhase = text(raw.phase, 20);
  const phase: MasteryPhase = MASTERY_PHASES.includes(rawPhase as MasteryPhase)
    ? (rawPhase as MasteryPhase)
    : "learning";
  const activePatchId = text(raw.activePatchId, 80);
  const closedBookExamId = text(raw.closedBookExamId, 80);
  const updatedAt = text(raw.updatedAt, 40);
  return {
    policy,
    phase,
    teachbackPassed: raw.teachbackPassed === true,
    practicalPassed: raw.practicalPassed === true,
    weakConceptIds: stringList(raw.weakConceptIds, 32, 160),
    ...(activePatchId ? { activePatchId } : {}),
    ...(closedBookExamId ? { closedBookExamId } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function normalizeTeachBackRubric(raw: unknown): TeachBackRubricScore | null {
  if (!isRecord(raw)) return null;
  const coreCorrectness = clampScore(raw.coreCorrectness, 40);
  const ownWordsExample = clampScore(raw.ownWordsExample, 20);
  const misconceptionFix = clampScore(raw.misconceptionFix, 25);
  const boundaryTransfer = clampScore(raw.boundaryTransfer, 15);
  return {
    coreCorrectness,
    ownWordsExample,
    misconceptionFix,
    boundaryTransfer,
    total: coreCorrectness + ownWordsExample + misconceptionFix + boundaryTransfer,
    criticalMisconception: raw.criticalMisconception === true,
    passed: raw.passed === true,
    feedback: text(raw.feedback, 2_000),
    weakPoints: stringList(raw.weakPoints, 12, 200),
  };
}

function normalizeTeachBackSession(
  raw: unknown,
  fallbackNodeId: string,
): TeachBackSession | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id, 80) || `tb-${fallbackNodeId}`;
  const nodeId = text(raw.nodeId, 12) || fallbackNodeId;
  const rounds: TeachBackTurn[] = Array.isArray(raw.rounds)
    ? raw.rounds
        .filter(isRecord)
        .slice(-80)
        .map((turn, index) => ({
          id: text(turn.id, 80) || `t${index + 1}`,
          role: turn.role === "learner" ? "learner" : "mentee",
          content: text(turn.content, 4_000),
          at: text(turn.at, 40) || nowIso(),
        }))
    : [];
  const patchId = text(raw.patchId, 80);
  const rawStatus = text(raw.status, 20);
  const status: TeachBackSession["status"] =
    rawStatus === "passed" || rawStatus === "failed" ? rawStatus : "active";
  return {
    id,
    nodeId,
    ...(patchId ? { patchId } : {}),
    menteeName: text(raw.menteeName, 80) || "困惑学徒",
    hiddenMisconception: text(raw.hiddenMisconception, 2_000),
    conceptIds: stringList(raw.conceptIds, 16, 120),
    rounds,
    learnerTurns: Math.max(0, Math.round(Number(raw.learnerTurns) || 0)),
    status,
    verdict:
      raw.verdict === undefined
        ? null
        : raw.verdict === null
          ? null
          : normalizeTeachBackRubric(raw.verdict),
    createdAt: text(raw.createdAt, 40) || nowIso(),
    updatedAt: text(raw.updatedAt, 40) || nowIso(),
  };
}

const PATCH_SOURCES: readonly RemediationPatch["source"][] = [
  "teachback",
  "practical",
];
const PATCH_STATUSES: readonly RemediationPatch["status"][] = [
  "awaiting_material",
  "ready",
  "studying",
  "retest_ready",
  "resolved",
];

export function normalizeRemediationPatch(raw: unknown): RemediationPatch | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id, 80);
  const nodeId = text(raw.nodeId, 12);
  if (!id) return null;
  const source: RemediationPatch["source"] = PATCH_SOURCES.includes(
    text(raw.source, 20) as RemediationPatch["source"],
  )
    ? (text(raw.source, 20) as RemediationPatch["source"])
    : "teachback";
  const rawStatus = text(raw.status, 24);
  const status: RemediationPatch["status"] = PATCH_STATUSES.includes(
    rawStatus as RemediationPatch["status"],
  )
    ? (rawStatus as RemediationPatch["status"])
    : "ready";
  const lastAnswer = text(raw.lastAnswer, 4_000);
  const lastFeedback = text(raw.lastFeedback, 2_000);
  const resolvedAt = text(raw.resolvedAt, 40);
  return {
    id,
    nodeId,
    source,
    failedConceptIds: stringList(raw.failedConceptIds, 16, 160),
    errorTypes: stringList(raw.errorTypes, 12, 80),
    lessonNos: stringList(raw.lessonNos, 12, 12),
    explanation: text(raw.explanation, 2_000),
    example: text(raw.example, 2_000),
    exercise: text(raw.exercise, 2_000),
    materialIds: stringList(raw.materialIds, 12, 80),
    status,
    ...(lastAnswer ? { lastAnswer } : {}),
    ...(lastFeedback ? { lastFeedback } : {}),
    createdAt: text(raw.createdAt, 40) || nowIso(),
    ...(resolvedAt ? { resolvedAt } : {}),
  };
}

function normalizeNode(raw: unknown, index: number): CurriculumNode {
  const record = isRecord(raw) ? raw : {};
  const status = ["locked", "learning", "mastered"].includes(text(record.status, 20))
    ? (record.status as NodeStatus)
    : index === 0
      ? "learning"
      : "locked";
  const scopes: Record<string, string> = {};
  if (isRecord(record.materialScopes)) {
    for (const [key, value] of Object.entries(record.materialScopes))
      scopes[key] = text(value, 80);
  }
  const id = /^U\d{1,2}$/.test(text(record.id, 8))
    ? text(record.id, 8)
    : `U${index + 1}`;
  const anchors =
    record.anchors === undefined
      ? undefined
      : record.anchors === null
        ? null
        : normalizeAnchorPack(record.anchors, id);
  const kind =
    text(record.kind, 20) === "prerequisite" || text(record.kind, 20) === "core"
      ? (text(record.kind, 20) as "prerequisite" | "core")
      : undefined;
  const conceptIds = Array.isArray(record.conceptIds)
    ? stringList(record.conceptIds, 16, 80)
    : undefined;
  const originalMaterialIds = Array.isArray(record.originalMaterialIds)
    ? stringList(record.originalMaterialIds, 12, 80)
    : undefined;
  const mastery = normalizeMasteryState(record.mastery);
  const nodeRecord = { ...(record as unknown as Record<string, unknown>) };
  delete nodeRecord.mastery;
  return {
    ...(nodeRecord as unknown as CurriculumNode),
    id,
    title: text(record.title, 120),
    summary: text(record.summary, 600),
    prerequisites: stringList(record.prerequisites, 5, 4),
    boundMaterials: stringList(record.boundMaterials, 6, 8),
    materialScopes: scopes,
    objectives: stringList(record.objectives, 6, 240),
    status,
    lessons: Array.isArray(record.lessons)
      ? record.lessons.map((lesson, lessonIndex) =>
          normalizeLesson(lesson, lessonIndex, id),
        )
      : [],
    lessonPlan: isRecord(record.lessonPlan)
      ? { at: text(record.lessonPlan.at, 40) }
      : null,
    masteredAt: record.masteredAt ? text(record.masteredAt, 40) : null,
    ...(anchors !== undefined ? { anchors } : {}),
    ...(kind ? { kind } : {}),
    ...(conceptIds ? { conceptIds } : {}),
    ...(originalMaterialIds ? { originalMaterialIds } : {}),
    ...(mastery ? { mastery } : {}),
  };
}

export function tutorThreadTitleFromText(raw: string, fallback = "新对话"): string {
  const cleaned = String(raw ?? "")
    .replace(/^\/[^\s]+\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 32 ? `${cleaned.slice(0, 32)}…` : cleaned;
}

/**
 * 确保某单元存在多会话结构：若存在旧版单轨 tutor[nodeId] 则无损迁移为第 1 个历史会话。
 * 返回该单元会话数组与当前激活会话（可能为 null，表示尚未开启任何对话）。
 */
export function ensureNodeTutorThreads(
  project: CurriculumProject,
  nodeId: string,
): { threads: TutorThread[]; active: TutorThread | null } {
  project.tutorThreads ??= {};
  project.activeTutorThread ??= {};
  const existing = project.tutorThreads[nodeId];
  const legacyTurns = Array.isArray(project.tutor?.[nodeId]) ? project.tutor[nodeId] : [];
  if (!Array.isArray(existing) || existing.length === 0) {
    if (legacyTurns.length > 0) {
      const firstUser = legacyTurns.find((t) => t.role === "user");
      const createdAt = legacyTurns[0]?.at || nowIso();
      const updatedAt = legacyTurns[legacyTurns.length - 1]?.at || createdAt;
      const legacyThread: TutorThread = {
        id: `th-legacy-${nodeId}`,
        title: tutorThreadTitleFromText(firstUser?.content ?? "", "历史对话"),
        ...(firstUser?.lessonNo ? { lessonNo: firstUser.lessonNo } : {}),
        createdAt,
        updatedAt,
        turns: legacyTurns.slice(),
      };
      project.tutorThreads[nodeId] = [legacyThread];
      project.activeTutorThread[nodeId] = legacyThread.id;
      return { threads: project.tutorThreads[nodeId], active: legacyThread };
    }
    project.tutorThreads[nodeId] = [];
    return { threads: project.tutorThreads[nodeId], active: null };
  }
  const activeId = project.activeTutorThread[nodeId];
  const active = existing.find((th) => th.id === activeId) ?? existing[0] ?? null;
  if (active) project.activeTutorThread[nodeId] = active.id;
  return { threads: existing, active };
}

/**
 * 把磁盘/导入得到的 JSON 补成当前 schema。保留未知字段，避免导入时丢数据。
 * 调用方负责确认 raw 是对象；这里只做结构性兜底。
 */
export function normalizeProject(
  raw: unknown,
  dossierId: string,
): CurriculumProject {
  const record = isRecord(raw) ? raw : {};
  const base = createInitialProject(dossierId, text(record.subject, 120));
  const clarifyRaw = isRecord(record.clarify) ? record.clarify : {};
  const tutor: Record<string, TutorTurn[]> = {};
  const normTurn = (turn: Record<string, unknown>): TutorTurn => ({
    ...(turn as unknown as TutorTurn),
    role: turn.role === "assistant" ? "assistant" : "user",
    content: typeof turn.content === "string" ? turn.content : "",
    at: text(turn.at, 40) || nowIso(),
  });
  if (isRecord(record.tutor)) {
    for (const [nodeId, turns] of Object.entries(record.tutor)) {
      if (!Array.isArray(turns)) continue;
      tutor[nodeId] = turns.filter(isRecord).map(normTurn);
    }
  }
  const tutorThreads: Record<string, TutorThread[]> = {};
  if (isRecord(record.tutorThreads)) {
    for (const [nodeId, list] of Object.entries(record.tutorThreads)) {
      if (!Array.isArray(list)) continue;
      const parsed = list
        .filter(isRecord)
        .slice(0, 24)
        .map((th, idx) => {
          const turns = Array.isArray(th.turns) ? th.turns.filter(isRecord).map(normTurn) : [];
          const createdAt = text(th.createdAt, 40) || turns[0]?.at || nowIso();
          const updatedAt = text(th.updatedAt, 40) || turns[turns.length - 1]?.at || createdAt;
          return {
            id: text(th.id, 80) || `th-${nodeId}-${idx + 1}`,
            title: text(th.title, 80) || "新对话",
            ...(th.lessonNo ? { lessonNo: text(th.lessonNo, 8) } : {}),
            createdAt,
            updatedAt,
            turns,
          } satisfies TutorThread;
        });
      if (parsed.length) tutorThreads[nodeId] = parsed;
    }
  }
  const activeTutorThread: Record<string, string> = {};
  if (isRecord(record.activeTutorThread)) {
    for (const [nodeId, tid] of Object.entries(record.activeTutorThread)) {
      const cleaned = text(tid, 80);
      if (cleaned) activeTutorThread[nodeId] = cleaned;
    }
  }
  const exams: Record<string, CurriculumExamRecord> = {};
  if (isRecord(record.exams)) {
    for (const [nodeId, exam] of Object.entries(record.exams)) {
      if (!isRecord(exam) || !Array.isArray(exam.questions)) continue;
      exams[nodeId] = {
        ...(exam as unknown as CurriculumExamRecord),
        id: text(exam.id, 80),
        at: text(exam.at, 40),
        calibratedDifficulty: isDifficulty(exam.calibratedDifficulty)
          ? exam.calibratedDifficulty
          : "L2",
        calibrationNote: text(exam.calibrationNote, 240),
        questions: exam.questions.filter(isRecord).map((question, index) => ({
          ...(question as unknown as CurriculumExamQuestion),
          id: text(question.id, 4) || `Q${index + 1}`,
          archetype: ["human_benchmark", "concept_probe", "applied_synthesis"].includes(
            text(question.archetype, 40),
          )
            ? (question.archetype as CurriculumExamQuestion["archetype"])
            : "applied_synthesis",
          sourceOrigin: text(question.sourceOrigin, 180),
          difficultyTag: isDifficulty(question.difficultyTag)
            ? question.difficultyTag
            : "L2",
          prompt: text(question.prompt, 3000),
          objectiveRefs: Array.isArray(question.objectiveRefs)
            ? question.objectiveRefs.map(Number).filter(Number.isFinite).slice(0, 5)
            : [],
          materialRefs: stringList(question.materialRefs, 5, 8),
          rubric: Array.isArray(question.rubric)
            ? question.rubric.filter(isRecord).map((item) => ({
                criterion: text(item.criterion, 400),
                points: Math.max(0, Math.round(Number(item.points) || 0)),
              }))
            : [],
          max: Math.max(0, Math.round(Number(question.max) || 0)),
          referenceAnswer: text(question.referenceAnswer, 3000),
        })),
        attempts: Array.isArray(exam.attempts)
          ? (exam.attempts.filter(isRecord) as unknown as CurriculumExamAttempt[])
          : [],
        ...(exam.mode === "targeted" || exam.mode === "full"
          ? { mode: exam.mode }
          : {}),
        ...(Number.isFinite(Number(exam.preservedScore))
          ? { preservedScore: Math.max(0, Number(exam.preservedScore)) }
          : {}),
        ...(Number.isFinite(Number(exam.preservedMax))
          ? { preservedMax: Math.max(0, Number(exam.preservedMax)) }
          : {}),
        ...(text(exam.patchId, 80) ? { patchId: text(exam.patchId, 80) } : {}),
      };
    }
  }

  const teachbacks: Record<string, TeachBackSession> = {};
  if (isRecord(record.teachbacks)) {
    for (const [nodeId, rawSession] of Object.entries(record.teachbacks).slice(0, 64)) {
      const key = text(nodeId, 12) || nodeId;
      const session = normalizeTeachBackSession(rawSession, key);
      if (key && session) teachbacks[key] = session;
    }
  }
  const patches: RemediationPatch[] = [];
  if (Array.isArray(record.patches)) {
    for (const item of record.patches.slice(-200)) {
      const patch = normalizeRemediationPatch(item);
      if (patch) patches.push(patch);
    }
  }

  const normalizedSearchContract = normalizeSearchContract(record.searchContract);
  const normalizedIntake = isRecord(record.intake)
    ? normalizeIntake(record.intake)
    : undefined;
  const normalizedLearnerProfile = isRecord(record.learnerProfile)
    ? normalizeProfile(record.learnerProfile as unknown as LearnerProfile)
    : null;
  const normalizedConceptGraph = normalizeConceptGraph(record.conceptGraph);
  const normalizedGapDiagnosis = normalizeGapDiagnosis(record.gapDiagnosis);
  if (normalizedLearnerProfile && !isRecord(normalizedLearnerProfile.cognitive)) {
    normalizedLearnerProfile.cognitive = inferCognitiveProfile(
      {
        subject: text(record.subject, 120),
        searchContract: normalizedSearchContract,
        intake: normalizedIntake,
        priorLevel: normalizedLearnerProfile.priorLevel,
        targetDepth: normalizedLearnerProfile.targetDepth,
      },
      { legacy: true },
    );
  }

  return {
    ...(record as unknown as CurriculumProject),
    ...base,
    id: dossierId,
    subject: text(record.subject, 120),
    createdAt: text(record.createdAt, 40) || base.createdAt,
    updatedAt: text(record.updatedAt, 40) || base.updatedAt,
    step: ([1, 2, 3, 4].includes(Number(record.step))
      ? Number(record.step)
      : 1) as CurriculumProject["step"],
    schemaVersion: Number.isFinite(Number(record.schemaVersion))
      ? Math.max(1, Number(record.schemaVersion))
      : CURRICULUM_SCHEMA_VERSION,
    revision: Number.isFinite(Number(record.revision))
      ? Math.max(0, Math.floor(Number(record.revision)))
      : 0,
    clarify: {
      messages: Array.isArray(clarifyRaw.messages)
        ? clarifyRaw.messages.filter(isRecord).map((message) => ({
            role: message.role === "assistant" ? "assistant" : "user",
            content: text(message.content, 4000),
            at: text(message.at, 40) || nowIso(),
            usage:
              message.usage === "unknown" || isRecord(message.usage)
                ? (message.usage as ModelUsage)
                : undefined,
            ...(Array.isArray(message.options)
              ? { options: stringList(message.options, 4, 80) }
              : {}),
          }))
        : [],
      ready: !!clarifyRaw.ready,
    },
    searchContract: normalizedSearchContract,
    contractConfirmed: !!record.contractConfirmed,
    scout: isRecord(record.scout) ? (record.scout as unknown as ScoutState) : null,
    syllabi: Array.isArray(record.syllabi)
      ? record.syllabi.filter(isRecord).map((entry, index) => ({
          id: text(entry.id, 8) || `S${index + 1}`,
          university: text(entry.university, 80),
          course: text(entry.course, 160),
          modules: stringList(entry.modules, 10, 120),
          url: text(entry.url, 600),
        }))
      : [],
    materials: Array.isArray(record.materials)
      ? record.materials
          .map(normalizeMaterial)
          .filter((item): item is MaterialItem => item !== null)
      : [],
    map: isRecord(record.map)
      ? {
          title: text(record.map.title, 120),
          rationale: text(record.map.rationale, 600),
          at: text(record.map.at, 40),
        }
      : null,
    nodes: Array.isArray(record.nodes)
      ? record.nodes.map((node, index) => normalizeNode(node, index))
      : [],
    tutor,
    ...(Object.keys(tutorThreads).length ? { tutorThreads } : {}),
    ...(Object.keys(activeTutorThread).length ? { activeTutorThread } : {}),
    ...(isRecord(record.anatomies)
      ? { anatomies: record.anatomies as Record<string, TutorAnatomyArtifact[]> }
      : {}),
    ...(isRecord(record.games)
      ? { games: record.games as Record<string, TutorGameArtifact[]> }
      : {}),
    ...(isRecord(record.teachbacks) ? { teachbacks } : {}),
    ...(Array.isArray(record.patches) ? { patches } : {}),
    ...(normalizedIntake ? { intake: normalizedIntake } : {}),
    ...(Array.isArray(record.behaviorLog)
      ? { behaviorLog: (record.behaviorLog.filter(isRecord) as unknown as BehaviorEvent[]).slice(-300) }
      : {}),
    exams,
    learnerProfile: normalizedLearnerProfile,
    checkpoints: Array.isArray(record.checkpoints)
      ? (record.checkpoints.filter(isRecord) as unknown as Checkpoint[])
      : [],
    sourceId: record.sourceId ? text(record.sourceId, 80) : undefined,
    ...(record.conceptGraph === null
      ? { conceptGraph: null }
      : normalizedConceptGraph
        ? { conceptGraph: normalizedConceptGraph }
        : {}),
    ...(record.gapDiagnosis === null
      ? { gapDiagnosis: null }
      : normalizedGapDiagnosis
        ? { gapDiagnosis: normalizedGapDiagnosis }
        : {}),
  };
}

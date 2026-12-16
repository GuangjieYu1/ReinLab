/**
 * 课程台（CURR）的数据结构。
 *
 * 行为基线是 demos/curriculum-v3/server.mjs；这里把 demo 的 JSON 形状固化成
 * 控制面类型，同时补上分阶段交付需要的 schemaVersion / revision。导入旧 demo
 * JSON 时统一走 normalizeProject/normalizeSearchContract，旧字段 baseline /
 * universities 会映射成 background / targetUniversities。
 */

export const CURRICULUM_SCHEMA_VERSION = 1;
export const CURRICULUM_BUDGET_CNY = 10;
export const PASS_RATIO = 0.8;
export const MAX_MATERIAL_EXCERPT = 24_000;
export const MAX_TTS_CHARS = 600;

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
export type NodeStatus = "locked" | "learning" | "mastered";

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

export interface NodeLesson {
  no: string;
  title: string;
  points: string[];
  anchor: string;
  requirement: string;
  gen: LessonGeneration;
  classroom: ClassroomSnapshot | null;
  progress: LessonProgress;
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

export interface ScoutSwarmState {
  dossierId: string;
  runId: string;
  state: string;
  phase: string;
  round: number;
  membersCount: number;
  claimsCount: number;
  evidenceCount: number;
  reportState: string;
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
  swarm?: ScoutSwarmState;
}

export interface SyllabusEntry {
  id: string;
  university: string;
  course: string;
  modules: string[];
  url: string;
}

export interface MaterialItem {
  id: string;
  type: MaterialType;
  title: string;
  source: string;
  url: string;
  needsUpload: boolean;
  status: MaterialStatus;
  reason: string;
  /** 仅服务端可见；公开视图只给 excerptPreview。 */
  excerpt?: string;
  excerptChars?: number;
  totalChars?: number;
  fileName?: string;
  uploaded?: boolean;
  uploadNote?: string;
  uploadedAt?: string;
}

export interface PublicMaterialItem extends Omit<MaterialItem, "excerpt"> {
  excerptPreview: string;
}

export interface TutorTurn {
  role: "user" | "assistant";
  content: string;
  mode?: string;
  persona?: PreferredStyle;
  lessonNo?: string;
  slidePage?: number | null;
  citedMaterials?: string[];
  at: string;
  usage?: ModelUsage;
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
  exams: Record<string, CurriculumExamRecord>;
  learnerProfile: LearnerProfile | null;
  checkpoints: Checkpoint[];
  /** 导入来源（如 p_9a3883ebb8）；新档为空。 */
  sourceId?: string;
}

export interface CurriculumPublicView
  extends Omit<CurriculumProject, "materials" | "exams" | "learnerProfile"> {
  materials: PublicMaterialItem[];
  exams: Record<string, PublicCurriculumExamRecord>;
  learnerProfile: LearnerProfile;
}

export interface TranscriptEntry {
  opId?: string;
  ts?: string;
  projectId?: string;
  nodeId?: string;
  lessonNo?: string;
  slidePage?: number | null;
  persona?: string;
  mode?: string;
  selectedQuote?: string;
  userMsg?: string;
  aiReply?: string;
  citedMaterials?: string[];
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

/** demo 的侧写兜底；读接口和公开投影都会调用，不落盘。 */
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
    };
    return project.learnerProfile;
  }

  const profile = existing as unknown as LearnerProfile;
  if (!profile.priorSummary && project.searchContract?.background)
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
  return profile;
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
  return {
    ...(raw as unknown as MaterialItem),
    id: text(raw.id, 40),
    type,
    title,
    source: text(raw.source, 160),
    url: text(raw.url, 600),
    needsUpload: !!raw.needsUpload,
    status,
    reason: text(raw.reason, 240),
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

function normalizeLesson(raw: unknown, index: number): NodeLesson {
  const record = isRecord(raw) ? raw : {};
  const no = /^\d{2}$/.test(text(record.no, 4))
    ? text(record.no, 2)
    : String(index + 1).padStart(2, "0");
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
  return {
    ...(record as unknown as NodeLesson),
    no,
    title: text(record.title, 160),
    points: stringList(record.points, 6, 200),
    anchor: text(record.anchor, 300),
    requirement: text(record.requirement, 1200),
    gen: normalizeGeneration(record.gen),
    classroom,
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
  return {
    ...(record as unknown as CurriculumNode),
    id: /^U\d{1,2}$/.test(text(record.id, 8))
      ? text(record.id, 8)
      : `U${index + 1}`,
    title: text(record.title, 120),
    summary: text(record.summary, 600),
    prerequisites: stringList(record.prerequisites, 5, 4),
    boundMaterials: stringList(record.boundMaterials, 6, 8),
    materialScopes: scopes,
    objectives: stringList(record.objectives, 6, 240),
    status,
    lessons: Array.isArray(record.lessons)
      ? record.lessons.map((lesson, lessonIndex) => normalizeLesson(lesson, lessonIndex))
      : [],
    lessonPlan: isRecord(record.lessonPlan)
      ? { at: text(record.lessonPlan.at, 40) }
      : null,
    masteredAt: record.masteredAt ? text(record.masteredAt, 40) : null,
  };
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
  if (isRecord(record.tutor)) {
    for (const [nodeId, turns] of Object.entries(record.tutor)) {
      if (!Array.isArray(turns)) continue;
      tutor[nodeId] = turns
        .filter(isRecord)
        .map((turn) => ({
          ...(turn as unknown as TutorTurn),
          role: turn.role === "assistant" ? "assistant" : "user",
          content: typeof turn.content === "string" ? turn.content : "",
          at: text(turn.at, 40) || nowIso(),
        }));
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
      };
    }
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
          }))
        : [],
      ready: !!clarifyRaw.ready,
    },
    searchContract: normalizeSearchContract(record.searchContract),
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
    exams,
    learnerProfile: isRecord(record.learnerProfile)
      ? (record.learnerProfile as unknown as LearnerProfile)
      : null,
    checkpoints: Array.isArray(record.checkpoints)
      ? (record.checkpoints.filter(isRecord) as unknown as Checkpoint[])
      : [],
    sourceId: record.sourceId ? text(record.sourceId, 80) : undefined,
  };
}

/**
 * 认知画像（CognitiveProfile）确定性引擎。
 *
 * 认知层级（tier）描述学习者当前的认知阶段与表达边界，与 calibratedDifficulty
 * （L1/L2/L3，当前层级内的挑战档位）完全正交。本模块只做纯函数推断、归一化、
 * 合并与教学约束文本生成，不读写磁盘、不调用模型、不依赖系统时间做推断
 * （只有用户显式编辑保存时才写入 updatedAt）。
 */
import type {
  CognitiveProfile,
  CognitiveTier,
  CurriculumDepth,
  ExplanationStyle,
  LearnerIntake,
  LearnerProfile,
  MathCeiling,
  PriorLevel,
  SearchContract,
} from "./types";

export const COGNITIVE_TIER_LABELS: Record<CognitiveTier, string> = {
  k12_junior: "初中阶段",
  k12_senior: "高中阶段",
  general_zero: "零基础通识",
  undergrad: "大学本科",
  practitioner: "工程实战",
  researcher: "研究进阶",
};

const TIERS: readonly CognitiveTier[] = [
  "k12_junior",
  "k12_senior",
  "general_zero",
  "undergrad",
  "practitioner",
  "researcher",
];

const MATH_CEILING_VALUES: readonly MathCeiling[] = [
  "arithmetic",
  "basic_algebra",
  "high_school",
  "undergrad",
  "advanced",
];

const EXPLANATION_STYLE_VALUES: readonly ExplanationStyle[] = [
  "concrete_first",
  "example_first",
  "formal_first",
];

const SOURCE_VALUES = ["explicit", "inferred", "legacy"] as const;

type CognitiveDefault = Omit<
  CognitiveProfile,
  "source" | "confidence" | "confirmed" | "learningGoal" | "version" | "updatedAt"
>;

const TIER_DEFAULTS: Record<CognitiveTier, CognitiveDefault> = {
  k12_junior: {
    tier: "k12_junior",
    mathCeiling: "basic_algebra",
    allowedNotation: ["整数", "四则运算", "余数", "简单一元方程", "几何直观"],
    deferredTerms: ["群论", "商环", "抽象代数结构", "严格实分析/测度论证明"],
    analogyDomains: ["时钟", "排队分组", "分糖果", "铺瓷砖", "跳格子"],
    explanationStyle: "concrete_first",
    knownConceptIds: [],
  },
  k12_senior: {
    tier: "k12_senior",
    mathCeiling: "high_school",
    allowedNotation: [
      "函数与图像",
      "集合与逻辑量词",
      "数列与递推",
      "三角与解析几何",
      "概率与统计初步",
      "求和符号 Σ",
    ],
    deferredTerms: [
      "抽象代数结构",
      "测度论与勒贝格积分",
      "范畴/层论",
      "研究生级泛函分析",
    ],
    analogyDomains: ["运动轨迹", "电路开关", "利息复利", "地图导航", "排队系统"],
    explanationStyle: "concrete_first",
    knownConceptIds: [],
  },
  general_zero: {
    tier: "general_zero",
    mathCeiling: "arithmetic",
    allowedNotation: ["自然数与整数", "四则运算", "分数与百分比", "日常图表", "清晰文字说明"],
    deferredTerms: [
      "微积分与极限记号",
      "线性代数矩阵推导",
      "抽象代数结构",
      "严格数学证明",
      "专业黑话堆砌",
    ],
    analogyDomains: ["购物找零", "做饭配比", "出行路线", "日常记账", "排队等候"],
    explanationStyle: "example_first",
    knownConceptIds: [],
  },
  undergrad: {
    tier: "undergrad",
    mathCeiling: "undergrad",
    allowedNotation: [
      "集合与映射",
      "极限与微积分",
      "线性代数矩阵",
      "概率空间与期望",
      "求和/积分记号",
      "标准 LaTeX 公式",
    ],
    deferredTerms: [
      "未铺垫的测度论级严格证明",
      "范畴论",
      "研究生专题黑话",
    ],
    analogyDomains: ["算法流程", "物理实验", "经济模型", "工程系统", "日常决策"],
    explanationStyle: "formal_first",
    knownConceptIds: [],
  },
  practitioner: {
    tier: "practitioner",
    mathCeiling: "undergrad",
    allowedNotation: [
      "工程公式",
      "复杂度 O(n)",
      "接口/状态机",
      "日志与指标",
      "代码示例",
      "按需使用向量与矩阵",
    ],
    deferredTerms: [
      "无落地场景的纯理论术语堆砌",
      "范畴论",
      "测度论严格证明",
      "未铺垫的学术黑话",
    ],
    analogyDomains: ["生产系统", "快递分拣", "交通信号", "工厂流水线", "财务账本"],
    explanationStyle: "example_first",
    knownConceptIds: [],
  },
  researcher: {
    tier: "researcher",
    mathCeiling: "advanced",
    allowedNotation: [
      "标准数学分析/代数记号",
      "量词与证明",
      "测度/概率空间",
      "泛函与算子",
      "领域标准 LaTeX 记号",
    ],
    deferredTerms: [],
    analogyDomains: ["经典反例", "极限边界情形", "对偶结构", "物理/几何直观", "研究文献案例"],
    explanationStyle: "formal_first",
    knownConceptIds: [],
  },
};

export function defaultCognitiveForTier(tier: CognitiveTier): CognitiveDefault {
  const base = TIER_DEFAULTS[tier] ?? TIER_DEFAULTS.undergrad;
  return {
    tier: base.tier,
    mathCeiling: base.mathCeiling,
    allowedNotation: [...base.allowedNotation],
    deferredTerms: [...base.deferredTerms],
    analogyDomains: [...base.analogyDomains],
    explanationStyle: base.explanationStyle,
    knownConceptIds: [...base.knownConceptIds],
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, max = 600): string => {
  const raw =
    typeof value === "string"
      ? value
      : value === null || value === undefined
        ? ""
        : String(value);
  return raw.trim().slice(0, max);
};

const nowIso = (): string => new Date().toISOString();

const isTier = (value: unknown): value is CognitiveTier =>
  typeof value === "string" && TIERS.includes(value as CognitiveTier);

const isMathCeiling = (value: unknown): value is MathCeiling =>
  typeof value === "string" && MATH_CEILING_VALUES.includes(value as MathCeiling);

const isExplanationStyle = (value: unknown): value is ExplanationStyle =>
  typeof value === "string" &&
  EXPLANATION_STYLE_VALUES.includes(value as ExplanationStyle);

const isSource = (
  value: unknown,
): value is CognitiveProfile["source"] =>
  typeof value === "string" &&
  (SOURCE_VALUES as readonly string[]).includes(value);

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clampConfidence(value: unknown): number | null {
  const n = finiteNumber(value);
  if (n === null) return null;
  return Math.min(1, Math.max(0, n));
}

function cleanList(
  value: unknown,
  maxItems = 24,
  maxLength = 120,
): string[] | null {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,，、;；]/)
      : null;
  if (!items) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const cleaned = text(item, maxLength);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 归一化任意来源的认知画像：缺失/非法字段回退到 fallback 或该 tier 的默认边界。
 * 对完整合法的画像原样保留 source/confidence/confirmed/version/updatedAt 与各数组。
 */
export function normalizeCognitiveProfile(
  raw: unknown,
  fallback: Partial<CognitiveProfile> = {},
): CognitiveProfile {
  const r = isRecord(raw) ? raw : {};
  const fb: Partial<CognitiveProfile> = isRecord(fallback)
    ? (fallback as Partial<CognitiveProfile>)
    : {};
  const tier: CognitiveTier = isTier(r.tier)
    ? r.tier
    : isTier(fb.tier)
      ? fb.tier
      : "undergrad";
  const defaults = defaultCognitiveForTier(tier);

  const source: CognitiveProfile["source"] = isSource(r.source)
    ? r.source
    : isSource(fb.source)
      ? fb.source
      : "inferred";

  const confidence =
    clampConfidence(r.confidence) ??
    clampConfidence(fb.confidence) ??
    (source === "explicit" ? 1 : source === "legacy" ? 0.4 : 0.6);

  const confirmed =
    typeof r.confirmed === "boolean"
      ? r.confirmed
      : typeof fb.confirmed === "boolean"
        ? fb.confirmed
        : source === "explicit";

  const rawAllowed = cleanList(r.allowedNotation, 24, 80);
  const fbAllowed = Array.isArray(fb.allowedNotation)
    ? cleanList(fb.allowedNotation, 24, 80)
    : null;
  const allowedNotation = rawAllowed ?? fbAllowed ?? defaults.allowedNotation;

  const rawDeferred = cleanList(r.deferredTerms, 24, 100);
  const fbDeferred = Array.isArray(fb.deferredTerms)
    ? cleanList(fb.deferredTerms, 24, 100)
    : null;
  const deferredTerms = rawDeferred ?? fbDeferred ?? defaults.deferredTerms;

  const rawAnalogies = cleanList(r.analogyDomains, 16, 80);
  const fbAnalogies = Array.isArray(fb.analogyDomains)
    ? cleanList(fb.analogyDomains, 16, 80)
    : null;
  const analogyDomains = rawAnalogies ?? fbAnalogies ?? defaults.analogyDomains;

  const rawConcepts = cleanList(r.knownConceptIds, 64, 120);
  const fbConcepts = Array.isArray(fb.knownConceptIds)
    ? cleanList(fb.knownConceptIds, 64, 120)
    : null;
  const knownConceptIds = rawConcepts ?? fbConcepts ?? defaults.knownConceptIds;

  const mathCeiling: MathCeiling = isMathCeiling(r.mathCeiling)
    ? r.mathCeiling
    : isMathCeiling(fb.mathCeiling)
      ? fb.mathCeiling
      : defaults.mathCeiling;

  const explanationStyle: ExplanationStyle = isExplanationStyle(r.explanationStyle)
    ? r.explanationStyle
    : isExplanationStyle(fb.explanationStyle)
      ? fb.explanationStyle
      : defaults.explanationStyle;

  const learningGoal =
    typeof r.learningGoal === "string"
      ? text(r.learningGoal, 600)
      : typeof fb.learningGoal === "string"
        ? text(fb.learningGoal, 600)
        : "";

  const rawVersion = finiteNumber(r.version);
  const fbVersion = finiteNumber(fb.version);
  const version =
    rawVersion !== null && rawVersion >= 1
      ? Math.floor(rawVersion)
      : fbVersion !== null && fbVersion >= 1
        ? Math.floor(fbVersion)
        : 1;

  const updatedAt =
    typeof r.updatedAt === "string" && r.updatedAt.trim()
      ? text(r.updatedAt, 40)
      : typeof fb.updatedAt === "string" && fb.updatedAt.trim()
        ? text(fb.updatedAt, 40)
        : undefined;

  return {
    tier,
    source,
    confidence,
    confirmed,
    mathCeiling,
    allowedNotation,
    deferredTerms,
    analogyDomains,
    explanationStyle,
    knownConceptIds,
    learningGoal,
    version,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export interface CognitiveInferenceInput {
  subject?: string;
  searchContract?: Partial<SearchContract>;
  intake?: Partial<LearnerIntake>;
  priorLevel?: PriorLevel;
  targetDepth?: CurriculumDepth;
  textHint?: string;
}

/**
 * 从中文/英文文本线索与课程元信息推断认知画像。
 * 典型线索：初中/高中/零基础/工程师/研究者；无明确线索默认大学本科。
 */
export function inferCognitiveProfile(
  projectOrInput: CognitiveInferenceInput,
  opts: { legacy?: boolean } = {},
): CognitiveProfile {
  const input: CognitiveInferenceInput = isRecord(projectOrInput)
    ? (projectOrInput as CognitiveInferenceInput)
    : {};
  const contract = isRecord(input.searchContract)
    ? (input.searchContract as Partial<SearchContract>)
    : {};
  const intake = isRecord(input.intake)
    ? (input.intake as Partial<LearnerIntake>)
    : {};

  const themeScope = Array.isArray(intake.themeScope)
    ? intake.themeScope.join(" ")
    : typeof intake.themeScope === "string"
      ? intake.themeScope
      : "";
  const hint = [
    input.subject,
    contract.goal,
    contract.background,
    contract.baseline,
    contract.constraints,
    intake.motivation,
    intake.currentLevel,
    intake.targetLevel,
    intake.timeBudget,
    themeScope,
    input.textHint,
  ]
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .join("\n");
  const lower = hint.toLowerCase();

  let tier: CognitiveTier | null = null;
  const literalTier = TIERS.find((item) => lower.includes(item));
  if (literalTier) tier = literalTier;
  else if (
    /初中|初一|初二|初三|[七八九]年级|middle\s*school|junior\s*high/.test(hint) ||
    /middle\s*school|junior\s*high/.test(lower)
  )
    tier = "k12_junior";
  else if (
    /高中|高一|高二|高三|senior\s*high|high\s*school/.test(hint) ||
    /senior\s*high|high\s*school/.test(lower)
  )
    tier = "k12_senior";
  else if (
    /读论文|发论文|独立研究|博士|硕士|科研|研究员|researcher|ph\.?d|postdoc|academic\s*research/i.test(
      hint,
    )
  )
    tier = "researcher";
  else if (
    /工程师|开发者|程序员|写项目|落地|工程实战|架构师|运维|engineer|developer|programmer|\bproduction\b/i.test(
      hint,
    )
  )
    tier = "practitioner";
  else if (
    /零基础|小白|完全没学过|没学过|非专业|纯新手|beginner|from\s*scratch|zero\s*background/i.test(
      hint,
    )
  )
    tier = "general_zero";
  else if (/大学本科|本科生|大学生|undergrad|college/i.test(hint))
    tier = "undergrad";

  if (tier === null) {
    if (input.priorLevel === "zero") tier = "general_zero";
    else if (input.targetDepth === "独立研究") tier = "researcher";
    else tier = "undergrad";
  }

  const defaults = defaultCognitiveForTier(tier);
  const learningGoal = text(
    intake.targetLevel || contract.goal || contract.background || "",
    600,
  );
  const legacy = opts.legacy === true;
  const source: CognitiveProfile["source"] = legacy ? "legacy" : "inferred";
  const confidence = legacy ? 0.4 : learningGoal ? 0.75 : 0.55;

  return {
    ...defaults,
    source,
    confidence,
    confirmed: false,
    learningGoal,
    version: 1,
  };
}

const TIER_SPECIFIC_KEYS = [
  "mathCeiling",
  "allowedNotation",
  "deferredTerms",
  "analogyDomains",
  "explanationStyle",
] as const;

const RECOGNIZED_KEYS = new Set<string>([
  "tier",
  "source",
  "confidence",
  "confirmed",
  "mathCeiling",
  "allowedNotation",
  "deferredTerms",
  "analogyDomains",
  "explanationStyle",
  "knownConceptIds",
  "learningGoal",
  "version",
  "updatedAt",
]);

function hasValue(
  patch: Record<string, unknown>,
  key: string,
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(patch, key) &&
    patch[key] !== undefined
  );
}

function appendUnique(
  current: string[],
  additions: string[] | null,
  cap: number,
): string[] {
  const out = [...current];
  const seen = new Set(out);
  for (const item of additions ?? []) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  if (out.length > cap) out.splice(0, out.length - cap);
  return out;
}

/**
 * 合并认知画像补丁。
 *
 * - explicit=true（用户编辑保存）：source=explicit、confirmed=true、confidence=1，
 *   version+1 并刷新 updatedAt；tier 变更且未显式提供对应边界字段时刷新新 tier 默认值。
 * - explicit!==true（顾问/侧写自动推断）：current.confirmed=true 时严禁覆盖
 *   tier / mathCeiling / explanationStyle，只允许补充 learningGoal 或追加
 *   analogyDomains / knownConceptIds。
 */
export function mergeCognitivePatch(
  current: CognitiveProfile,
  patch: unknown,
  opts: { explicit?: boolean } = {},
): CognitiveProfile {
  const base = normalizeCognitiveProfile(current);
  const p = isRecord(patch) ? patch : {};

  if (opts.explicit === true) {
    const nextTier: CognitiveTier = isTier(p.tier) ? p.tier : base.tier;
    const tierChanged = nextTier !== base.tier;
    const defaults = defaultCognitiveForTier(nextTier);
    const raw: Record<string, unknown> = {
      tier: nextTier,
      source: "explicit",
      confidence: 1,
      confirmed: true,
      mathCeiling: hasValue(p, "mathCeiling")
        ? p.mathCeiling
        : tierChanged
          ? defaults.mathCeiling
          : base.mathCeiling,
      allowedNotation: hasValue(p, "allowedNotation")
        ? p.allowedNotation
        : tierChanged
          ? defaults.allowedNotation
          : base.allowedNotation,
      deferredTerms: hasValue(p, "deferredTerms")
        ? p.deferredTerms
        : tierChanged
          ? defaults.deferredTerms
          : base.deferredTerms,
      analogyDomains: hasValue(p, "analogyDomains")
        ? p.analogyDomains
        : tierChanged
          ? defaults.analogyDomains
          : base.analogyDomains,
      explanationStyle: hasValue(p, "explanationStyle")
        ? p.explanationStyle
        : tierChanged
          ? defaults.explanationStyle
          : base.explanationStyle,
      knownConceptIds: hasValue(p, "knownConceptIds")
        ? p.knownConceptIds
        : base.knownConceptIds,
      learningGoal:
        typeof p.learningGoal === "string"
          ? p.learningGoal
          : base.learningGoal,
      version: (base.version || 1) + 1,
      updatedAt: nowIso(),
    };
    return normalizeCognitiveProfile(raw, {
      ...defaults,
      tier: nextTier,
      source: "explicit",
      confidence: 1,
      confirmed: true,
      learningGoal: base.learningGoal,
      knownConceptIds: base.knownConceptIds,
      version: base.version || 1,
      ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
    });
  }

  const hasAny = Object.keys(p).some(
    (key) => RECOGNIZED_KEYS.has(key) && p[key] !== undefined,
  );
  if (!hasAny) return base;

  if (base.confirmed === true) {
    const next: CognitiveProfile = {
      ...base,
      allowedNotation: [...base.allowedNotation],
      deferredTerms: [...base.deferredTerms],
      analogyDomains: [...base.analogyDomains],
      knownConceptIds: [...base.knownConceptIds],
    };
    if (typeof p.learningGoal === "string" && p.learningGoal.trim())
      next.learningGoal = text(p.learningGoal, 600);
    next.analogyDomains = appendUnique(
      next.analogyDomains,
      cleanList(p.analogyDomains, 16, 80),
      16,
    );
    next.knownConceptIds = appendUnique(
      next.knownConceptIds,
      cleanList(p.knownConceptIds, 64, 120),
      64,
    );
    return next;
  }

  const rawPatchTier: CognitiveTier | null = isTier(p.tier) ? p.tier : null;
  // 已有非默认自动推断层级（如 k12_junior / general_zero）时，禁止后续中性轮次被默认兜底 undergrad 冲回。
  const preserveSpecializedTier =
    rawPatchTier === "undergrad" &&
    base.source !== "legacy" &&
    base.tier !== "undergrad";
  const nextTier: CognitiveTier =
    rawPatchTier && !preserveSpecializedTier ? rawPatchTier : base.tier;
  const tierChanged = nextTier !== base.tier;
  const defaults = defaultCognitiveForTier(nextTier);
  const patchSource = isSource(p.source) && p.source !== "explicit" ? p.source : null;
  const source: CognitiveProfile["source"] =
    patchSource ??
    (base.source === "legacy"
      ? "inferred"
      : base.source === "explicit"
        ? "inferred"
        : base.source);
  const nextConfidence =
    clampConfidence(p.confidence) ??
    base.confidence;
  const raw: Record<string, unknown> = {
    tier: nextTier,
    source,
    confidence: nextConfidence,
    confirmed: false,
    mathCeiling: hasValue(p, "mathCeiling")
      ? p.mathCeiling
      : tierChanged
        ? defaults.mathCeiling
        : base.mathCeiling,
    allowedNotation: hasValue(p, "allowedNotation")
      ? p.allowedNotation
      : tierChanged
        ? defaults.allowedNotation
        : base.allowedNotation,
    deferredTerms: hasValue(p, "deferredTerms")
      ? p.deferredTerms
      : tierChanged
        ? defaults.deferredTerms
        : base.deferredTerms,
    analogyDomains: hasValue(p, "analogyDomains")
      ? p.analogyDomains
      : tierChanged
        ? defaults.analogyDomains
        : base.analogyDomains,
    explanationStyle: hasValue(p, "explanationStyle")
      ? p.explanationStyle
      : tierChanged
        ? defaults.explanationStyle
        : base.explanationStyle,
    knownConceptIds: hasValue(p, "knownConceptIds")
      ? p.knownConceptIds
      : base.knownConceptIds,
    learningGoal:
      typeof p.learningGoal === "string" && p.learningGoal.trim()
        ? p.learningGoal
        : base.learningGoal,
    version: base.version,
    ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
  };
  return normalizeCognitiveProfile(
    raw,
    tierChanged
      ? {
          ...defaults,
          tier: nextTier,
          source,
          confidence: nextConfidence,
          confirmed: false,
          learningGoal: base.learningGoal,
          knownConceptIds: base.knownConceptIds,
          version: base.version,
          ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
        }
      : base,
  );
}

const MATH_CEILING_LABELS: Record<MathCeiling, string> = {
  arithmetic: "仅限算术与日常数量关系，不引入代数符号推导",
  basic_algebra: "基础代数（整数、四则运算、余数、简单一元方程与几何直观）",
  high_school: "高中数理（函数、数列、集合逻辑、三角与概率统计初步）",
  undergrad: "本科数理（微积分、线性代数、概率空间与标准数学记号）",
  advanced: "进阶数理（标准分析/代数/测度/泛函与严格证明）",
};

const EXPLANATION_STYLE_GUIDES: Record<ExplanationStyle, string> = {
  concrete_first:
    "具象优先（concrete_first）：先用生活实例、实物操作或画面建立直觉，再抽象出概念与记号",
  example_first:
    "例子优先（example_first）：先走通一个典型例子/案例，再归纳一般规则与符号",
  formal_first:
    "形式优先（formal_first）：先给清晰定义与结构框架，再立刻落到具体例子与反例",
};

export type TeachingBriefPurpose =
  | "clarify"
  | "scout"
  | "map"
  | "plan"
  | "classroom"
  | "tutor"
  | "exam"
  | "anatomy"
  | "game"
  | "whiteboard";

const PURPOSE_GUIDES: Record<TeachingBriefPurpose, string> = {
  clarify:
    "澄清阶段：先识别学习者年龄/认知阶段线索（初中生、高中生、零基础成人、本科生、工程师、研究者），只问可观察的事实，不要用超纲术语把入门者吓退。",
  scout:
    "取证阶段：检索与筛选材料必须贴合该认知层级；若为 k12_junior / k12_senior / general_zero，不能只找研究生或硬核本科教材，必须优先入门友好、可视化、生活化的课程、图解教材与基础公开课。",
  map: "制图阶段：起点与目标贴合认知边界，先补直觉与基础记号，再进入学科核心；不得把本科/研究生大纲直接下压到当前层级。",
  plan: "微课规划阶段：12 节课的坡度必须在该认知边界内循序渐进，先具体后抽象，概念名称与记号按 allowedNotation 的顺序出现，deferredTerms 不得作为前期核心考点。",
  classroom:
    "课堂生成阶段：先生活实例后概念符号，严禁本科大纲式堆砌，严禁超纲证明与未铺垫的黑话；按该学习者认知层级改写讲解，先具象再抽象。",
  tutor:
    "伴学答疑阶段：讲解与追问不得越过数学/符号上限，优先使用该学习者熟悉的类比域；目标学科的新概念也必须先建立直觉再命名。",
  exam: "命题与判分阶段：题面符合认知层级（措辞、情境与符号不拿超纲黑话吓人），但考核目标不放水——该掌握的直觉、推理与应用仍要严格验收。",
  anatomy:
    "原理机生成阶段：机械隐喻、交互控件与仪表标签要源自优先类比域并贴合 allowedNotation；先用可操作直观解释机制，再标注学科名称，严禁超纲证明。",
  game: "实战关卡生成阶段：关卡情境与规则优先采用熟悉的类比域，界面符号不超过数学上限，deferredTerms 延后出现，保持先直观体验再概念命名的节奏。",
  whiteboard:
    "白板绘制阶段：节点标签、图示与符号不得超过 allowedNotation / 数学上限，先用生活类比与图形搭骨架，再标注正式名称，避免 deferredTerms 与超纲推导。",
};

function resolveCognitive(
  profile: LearnerProfile | CognitiveProfile | undefined,
): CognitiveProfile {
  if (!profile) return normalizeCognitiveProfile({ source: "inferred" });
  if (isRecord(profile) && isTier(profile.tier) && isMathCeiling(profile.mathCeiling))
    return normalizeCognitiveProfile(profile);
  const learner = isRecord(profile) ? (profile as LearnerProfile) : undefined;
  if (isRecord(learner?.cognitive))
    return normalizeCognitiveProfile(learner.cognitive);
  return inferCognitiveProfile({
    priorLevel: learner?.priorLevel,
    targetDepth: learner?.targetDepth,
    textHint: learner?.priorSummary,
  });
}

/**
 * 为下游任一生成/检索/命题用途构造结构化中文教学约束。
 */
export function buildTeachingBrief(
  profile: LearnerProfile | CognitiveProfile | undefined,
  purpose: TeachingBriefPurpose,
): string {
  const cognitive = resolveCognitive(profile);
  const tierLabel = COGNITIVE_TIER_LABELS[cognitive.tier] ?? cognitive.tier;
  const ceilingLabel =
    MATH_CEILING_LABELS[cognitive.mathCeiling] ?? cognitive.mathCeiling;
  const styleGuide =
    EXPLANATION_STYLE_GUIDES[cognitive.explanationStyle] ??
    cognitive.explanationStyle;
  const allowed = cognitive.allowedNotation.length
    ? cognitive.allowedNotation.join("、")
    : "（未限定，保持与当前认知层级相称的直观表达）";
  const deferred = cognitive.deferredTerms.length
    ? cognitive.deferredTerms.join("、")
    : "（当前层级无强制延后项，但仍不得无铺垫堆砌黑话）";
  const analogies = cognitive.analogyDomains.length
    ? cognitive.analogyDomains.join("、")
    : "（优先选用贴近日常生活的实例）";
  const goalLine = cognitive.learningGoal
    ? `\n- 学习目标：${cognitive.learningGoal}`
    : "";
  const purposeGuide = PURPOSE_GUIDES[purpose] ?? PURPOSE_GUIDES.tutor;
  return `【认知画像与教学约束】
- 认知层级：${tierLabel}（tier=${cognitive.tier}，source=${cognitive.source}，confirmed=${
    cognitive.confirmed ? "true" : "false"
  }）
- 数学/符号上限：${ceilingLabel}（mathCeiling=${cognitive.mathCeiling}）；允许使用的记号与工具：${allowed}
- 讲解风格：${styleGuide}（explanationStyle=${cognitive.explanationStyle}）
- 优先生活类比域：${analogies}
- 应延后出现的超纲黑话/工具：${deferred}${goalLine}
- 核心原则：目标学科本身要学的新概念（如「同余」）允许引入，但必须先用学习者熟悉的类比或具体例子建立直觉，再给出名称与记号；不得越过数学/符号上限直接抛未铺垫的术语或严格证明。
- 本用途聚焦：${purposeGuide}`;
}

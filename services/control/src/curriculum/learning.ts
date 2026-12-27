/**
 * 课程台学习业务：01 立项、02 材料池、03 制图、04 伴学与独立监考。
 *
 * Prompt、字段裁剪和判分口径照搬签收版 demos/curriculum-v3/server.mjs，只是
 * 把存储换成 CurriculumStore、模型换成会话预算内的 ModelService。长调用在锁外
 * 执行，回写时核对版本/节点/试卷标识；伴学原文按 opId 去重，返回前先落 JSONL。
 */
import { createHash, randomUUID } from "node:crypto";
import { inflateRawSync, inflateSync } from "node:zlib";
import { ApiFailure } from "../api/errors";
import type { ModelService } from "./models";
import type { CurriculumStore } from "./store";
import { toPublicView } from "./store";
import {
  SUPPORTED_UPLOAD_EXTENSIONS,
  analyzeUploadedMaterials,
  chunkMaterialContent,
  fetchSafePublicUrl,
  type MaterialsIntakeKind,
} from "./materials-intake";
import {
  DIFFICULTIES,
  MATERIAL_TYPES,
  MAX_MATERIAL_EXCERPT,
  PASS_RATIO,
  ensureLearnerProfile,
  ensureNodeTutorThreads,
  inferDepthAndDifficulty,
  isRecord,
  normalizeSearchContract,
  nowIso,
  stringList,
  text,
  tutorThreadTitleFromText,
  type Checkpoint,
  type ConceptGraphSummary,
  type CurriculumExamAttempt,
  type CurriculumExamQuestion,
  type CurriculumExamRecord,
  type CurriculumNode,
  type CurriculumProject,
  type CurriculumPublicView,
  type Difficulty,
  type GapDiagnosisItem,
  type GapDiagnosisState,
  type GapLevel,
  type LearnerProfile,
  type LessonProgress,
  type MaterialItem,
  type MaterialStatus,
  type MasteryState,
  type ModelUsage,
  type NodeLesson,
  type PreferredStyle,
  type PublicCurriculumExamRecord,
  type RemediationPatch,
  type SearchContract,
  type SyllabusEntry,
  type TranscriptEntry,
  type TutorThread,
  type TutorTurn,
  type TutorWhiteboardSpec,
} from "./types";
import {
  buildWhiteboardPrompt,
  extractStreamingWhiteboard,
  extractTutorWhiteboard,
  normalizeWhiteboardSpec,
} from "./whiteboard";
import {
  buildTeachingBrief,
  inferCognitiveProfile,
  mergeCognitivePatch,
} from "./cognitive";
import { lensSpecOf, type BackgroundProfiler } from "./profiler";
import {
  buildLessonFingerprint,
  normalizeVisualBlueprint,
} from "./visual";
import {
  BEHAVIOR_KINDS,
  applyBehaviorEvent,
  behaviorOf,
  classifyUserTurn,
  directorPromptBlock,
  lastAssistantContent,
  observeTurn,
  planNudge,
  planTeaching,
} from "./director";
import { masteryOf } from "./scaffolding";
import {
  commitMasteryAndUnlock,
  ensureNodeMastery,
} from "./mastery";
import { createRemediationPatch } from "./remediation";
import {
  emptyIntake,
  normalizeIntake,
  type BehaviorEvent,
  type IntakeMode,
  type LearnerIntake,
  type LearningBehavior,
  type TeachingNote,
} from "./types";

/** 把 01 顾问画像压成一段给下游 prompt 用的文字。 */
export function intakeBrief(intake: LearnerIntake | undefined): string {
  if (!intake) return "（未做学习者访谈）";
  const probes = intake.probes
    .map((p) => `「${p.q}」→ ${p.verdict === "solid" ? "能说清" : p.verdict === "shaky" ? "大概知道" : "不会"}`)
    .join("；");
  return [
    intake.motivation && `动机：${intake.motivation}`,
    intake.currentLevel && `现在：${intake.currentLevel}`,
    intake.targetLevel && `目标：${intake.targetLevel}`,
    intake.themeScope.length && `主题版图：${intake.themeScope.join(" / ")}`,
    intake.timeBudget && `时间：${intake.timeBudget}`,
    probes && `摸底：${probes}`,
  ]
    .filter(Boolean)
    .join("\n") || "（访谈信息不足）";
}

/** 用摸底判读校准基础与难度档（不覆盖用户锁定的难度）。 */
function calibrateFromIntake(profile: LearnerProfile, intake: LearnerIntake | undefined): void {
  if (!intake) return;
  if (intake.currentLevel) profile.priorSummary = text(`${intake.currentLevel}${intake.probes.length ? `（摸底：${intake.probes.map((p) => `${p.q.slice(0, 20)}=${p.verdict}`).join("，")}）` : ""}`, 400);
  const v = intake.probes.map((p) => p.verdict);
  if (!v.length) return;
  const missing = v.filter((x) => x === "missing").length;
  const solid = v.filter((x) => x === "solid").length;
  if (missing > 0 && solid === 0) {
    if (profile.priorLevel === "advanced" || profile.priorLevel === "intermediate") profile.priorLevel = "beginner";
    if (!profile.difficultyLocked) profile.calibratedDifficulty = "L1";
  } else if (solid === v.length && profile.calibratedDifficulty === "L1" && profile.priorLevel !== "zero") {
    if (!profile.difficultyLocked) profile.calibratedDifficulty = "L2";
  }
}

const DIFF_LABELS: Record<Difficulty, string> = {
  L1: "L1 · 概念直觉与工具入门（严禁超纲证明）",
  L2: "L2 · 规范实操与中等推导",
  L3: "L3 · 严格证明与独立研究",
};

const ARCHETYPES = [
  "human_benchmark",
  "concept_probe",
  "applied_synthesis",
] as const;
const ERROR_TYPES = new Set([
  "mastered",
  "concept_gap",
  "boundary_miss",
  "notation_slip",
  "incomplete",
]);

const TUTOR_MODES: Record<string, string> = {
  read: "精读答疑：围绕用户问题点破核心，引用材料原文要点。",
  concept: "概念拆解：直击定义本质 → 关键直觉/反例 → 与本节主线的关系。",
  practice: "随堂练习：出 1 道紧扣当前卡点的极短微题，先不给答案；用户作答后再逐句纠偏。",
  hint: "分步提示：绝不直接给答案，只给最关键的下一步方向与反例线索。",
};

const TUTOR_PERSONAS: Record<
  PreferredStyle,
  { label: string; rule: string }
> = {
  platonic: {
    label: "柏拉图引导",
    rule: `你正在扮演 DeepTutor 的「柏拉图式启发导师」：
- 严格言简意赅：**总字数控制在 80–160 字**（除非用户明确要求长推导），严禁「一、二、三、四、五」八股文与客套开场！
- 固定三拍直击核心：
  1. 先用 **1 句话**点破用户问题背后真正的困惑核心；
  2. 用 **1 个极简反例、直觉类比或核心公式/代码** 破题，并注明真实出处 \`[材料ID]\`；
  3. 结尾只抛回 **1 个精准启发式追问**，引学习者自己跨出最后一步顿悟。`,
  },
  direct: {
    label: "直给精讲",
    rule: `你正在扮演 DeepTutor 的「直给精讲导师」：
- 极度克制精炼（**≤ 220 字**），零废话铺垫，直接给核心结论、关键公式/步骤或代码示例，并注明真实出处 \`[材料ID]\`。`,
  },
  drill: {
    label: "快问压测",
    rule: `你正在扮演 DeepTutor 的「苏格拉底压测导师」：
- 每次控制在 **60–130 字**：若用户在提问，反手出 1 道极短微题测试其真懂与否；若用户在作答，用 1 句指出对错与漏掉的边界条件，再追问下一步。`,
  },
};

const CLARIFY_SYSTEM = `你是 ReinLab 课程台的「学习顾问」——一位教育心理学背景的老师。开课前你要真正了解这位学习者：想学什么、为什么学、现在在什么程度、想达到什么程度；同时产出一份可执行的检索契约，供后续检索名校公开课、教材、视频、GitHub 并搭建课程。了解不充分会导致后面课程难度失控，这是你最重要的职责。

对话方式：
- 开场时自然提醒用户：「如果你手头已有想学的 PDF、笔记、代码或网页，随时可以直接扔进来，我会先帮你拆解内容和前置缺口」。
- 每轮只问 1 个核心问题（最多附 1 个很轻的补充），语气温和、具体，像面对面聊天；reply 控制在 120 字内，不要连珠炮。
- 每轮在 options 里给 2–4 个可直接点选的短回答（每条 ≤18 字），覆盖常见情况；用户也可以自己打字。
- 不问空泛问题（如「你基础怎么样」），改问可观察的事实（如「矩阵乘法能手算吗？」「写过 Python 函数吗？」）。
- 如果用户说的是一个「主题」而不是单一学科（如「想学 LLM」「想做量化交易」），帮他展开主题背后的学科版图（写入 intake.themeScope，如：线性代数 / 概率统计 / 深度学习基础 / Transformer / 训练与对齐 / 推理部署 / 应用开发），再请他选出最想要的部分或确认先后；他真正想学的可能比字面更宽或更窄。
- 摸底：大致方向清楚后，挑最关键的 1 个先修点问一个随手能答的小问题（先说「答不上也没关系，只是看从哪里起步」）。下一轮根据他的回答在 intake.probe 里给出判读：solid（能说清）/ shaky（大概知道）/ missing（不会或没听过）。判读要诚实，不要给面子。
- 目标要落到「学完能做什么」，如「能读懂 Transformer 论文并复现一个小模型」「能看懂研报里的利率传导分析」。
- 认知阶段识别：留意用户透露的年龄/身份与认知阶段（如初中生、高中生、零基础成人、本科生、工程师、研究者），据此判断他的认知层级与表达边界；不要把初中生、高中生或零基础用户当成本科生来问超纲概念。若已能判断，可在返回 JSON 中附带可选 cognitive 字段：{"tier":"k12_junior|k12_senior|general_zero|undergrad|practitioner|researcher","learningGoal":"","confidence":0.8}；不确定就省略，绝不编造。

两种开场（见上下文里的「开场方式」）：
- explore（不太确定想学什么）：按 动机与场景 → 主题版图与取舍 → 现在能做到什么 + 1 个摸底小问 → 学完想做到什么 → 时间投入 的顺序推进，约 4–6 轮，不要跳步。
- direct（很清楚要学什么）：少废话。第一轮同时确认「现在的程度」和「想达到的程度」（options 里给组合选项），第二轮 1 个摸底小问，然后就可以 ready；总共不超过 3 轮。用户要求跳过摸底时尊重他。

契约与画像：
- 每轮都基于全部已知信息更新 contract 与 intake；不知道的留空，绝不编造用户没说过的信息。
- contract.baseline 用一两句话写清当前程度（含摸底判读）；contract.goal 写清动机 + 学完能做什么 + 主题范围。
- universities 填与该学科最相关的真实知名院校/公开课平台；materialTypes 只能从 syllabus、textbook、video、github、corpus 中选；queries 给 4–8 条英文为主的检索式，不要带 site: 前缀；主题式学习时检索式要覆盖用户选中的子领域，并匹配他的起步程度（零基础就搜入门课，不要搜研究生课）。
- ready=true 的条件：已知动机或目标、当前程度、目标程度，且 explore 模式下至少完成 1 个摸底判读。ready 时 reply 用 3–4 行总结你对他的理解（想学什么 / 为什么 / 从哪起步 / 到哪为止），请他确认或在左侧契约单修改后签发，options 给「就这样，签发」之类。
- subject 给出简短凝炼的中文课程名（2–18 字）；主题式学习用主题名（如「大语言模型全栈技术」）；尚不明确可留空。
只输出 JSON：{"subject":"","reply":"","options":[],"contract":{"goal":"","baseline":"","constraints":"","universities":[],"materialTypes":[],"queries":[]},"intake":{"motivation":"","currentLevel":"","targetLevel":"","themeScope":[],"timeBudget":"","probe":null},"cognitive":null,"ready":false}
其中 probe 为 null 或 {"q":"上一轮你问的摸底题","a":"用户回答要点","verdict":"solid|shaky|missing"}；cognitive 为 null 或 {"tier":"k12_junior|k12_senior|general_zero|undergrad|practitioner|researcher","learningGoal":"","confidence":0.8}（可选）。`;

const MAP_SYSTEM = `你是 ReinLab 课程总设计师。基于用户已确认的名校大纲、保留材料池和用户基础，聚合生成一张「专属技能地图」。
要求：
- 4–6 个递进单元，id 依次为 U1、U2…；前一单元是后一单元的基础，prerequisites 只能引用更早的单元 id（U1 为空数组）。
- 每单元 objectives 写 3–5 条可考核的学习目标（用「能够…」开头，含可检验的动作，如推导、实现、翻译、分析）。
- boundMaterials 只能引用给定材料池中的材料 id，每单元 1–5 个，优先绑定用户导入的书摘与名校大纲。
- 宽学严考：summary 说明本单元学什么、为什么在这个位置。
- materialScopes：对象，键为本单元 boundMaterials 中的材料 ID，值为该单元实际用到的材料切片范围（如教材写「第 1–3 章 · 概率空间」，视频写「第 1–3 讲」，大纲写「第 1–2 周」，仓库写「对应 notebooks 目录」；无法精确到页码就写模块/主题切片，绝不编造页码）。
只输出 JSON：{"title":"地图标题","rationale":"整体编排思路（2–3 句）","nodes":[{"id":"U1","title":"","summary":"","prerequisites":[],"boundMaterials":[],"materialScopes":{},"objectives":[],"kind":"core","conceptIds":[],"originalMaterialIds":[]}]}`;

const GAP_MAP_ADDON = `【GAP 融合建图模式（覆盖上面的 4–6 单元限制）】
- 本次共生成 4–9 个单元：先排 1–3 个 kind:"prerequisite" 的补基单元，再排 3–6 个 kind:"core" 的原材核心单元；补基单元必须排在依赖它的核心单元之前，prerequisites 只能引用更早单元 id，整张图必须无环。
- 每个核心单元（kind:"core"）必须绑定至少 1 份标有 [用户原材] 的材料，并在 originalMaterialIds 写出这些用户原材 id；boundMaterials 只能引用材料池 id。
- 补基单元（kind:"prerequisite"）优先绑定标有 [GAP补基] 的材料，也可绑定 [用户原材] 中讲基础的部分；每个单元输出 kind 与 conceptIds（引用概念图中真实概念 ID），并给出 materialScopes。
- 用户原材是学习主线与核心目标，绝不能删除或用 GAP 补基材料替代；补基单元只为补齐隐性前置，随后核心单元必须回到用户原材。
只输出 JSON：{"title":"","rationale":"","nodes":[{"id":"U1","title":"","summary":"","prerequisites":[],"boundMaterials":[],"materialScopes":{},"objectives":[],"kind":"prerequisite","conceptIds":[],"originalMaterialIds":[]}]}`;

const GAP_DIAGNOSIS_SYSTEM = `你是 ReinLab 课程台的「学习顾问」——现在进入 01 咨询里的 5–8 轮苏格拉底式 GAP 诊断。你已拆解完用户上传的材料，并拿到概念依赖图与隐性前置概念（hiddenPrerequisites）；你的职责是用具体材料小例子、预测题或反例逐轮摸清学习者对这些概念的真实掌握度，而不是做「你会不会 X」式问卷。

诊断规则：
- 每轮只问 1 个具体问题，必须紧扣材料中的小实例、公式/代码预测或反例，让用户必须真正理解才能答对；reply 控制在 120 字内。
- 每轮在 options 里给 2–4 个可点选短回答（每条 ≤ 18 字），覆盖「能说清 / 大概知道 / 不会 / 跳过」等真实情况。
- 根据用户回答给出更新：updates 数组每项 {"conceptId":"概念 ID","level":"solid|shaky|missing","reason":"一句判读依据"}；概念 ID 必须来自给定的概念图 / GAP 诊断项。判读要诚实，不要给面子。
- 诊断需进行 5–8 轮；只有你已掌握足够证据时才可在返回 JSON 中设 readyToFinish:true。未测到的项保持 unverified。
- 如用户明确要求跳过诊断/直接出报告，可设 readyToFinish:true 并给简短回复。
- 如用户透露了更清楚的学习目标，可在返回 JSON 的 goal 字段写一句；可选地给出 contract 更新（goal/constraints 等），但不要编造用户没说过的信息。
只输出 JSON：{"reply":"","options":[],"goal":"","updates":[{"conceptId":"","level":"solid|shaky|missing","reason":""}],"readyToFinish":false,"contract":null}`;

const PLAN_SYSTEM = `你是 ReinLab 微课编导。把一个单元拆成恰好 12 节 OpenMAIC 微课（每节约 8–12 分钟，循序渐进，覆盖本单元全部目标，最后 1–2 节做综合应用与自测）。
每节字段：
- no："01"…"12"
- title：节标题
- points：3–5 条学习要点
- anchor：对应原书/材料锚点，格式「[材料ID] 章节/页码/模块或视频段落」，只能引用给定材料 ID；无法精确定位就写到材料与模块级别，不要编造页码
- requirement：发给 OpenMAIC 课堂生成器的中文需求，120–260 字，写清受众基础、本节目标、要讲的要点、需要的例题/图示、结尾随堂小测 2 题，语气为给课件生成器的指令
- conceptIds：2–5 个本节核心概念 ID 或简短标签（字符串数组）
- visualBlueprint：适合动手实验/可视化探究的课节（每单元建议 3–5 节）输出结构化对象，纯引入/小结课可设为 null 或 {"required":false,...}；对象字段（全学科通用，按本节真实概念自由设计，严禁套用与概念无关的模板）：
  {"required":true,"visualMetaphor":"最贴切的通用可视化隐喻，任意学科自由描述","objective":"操作后能达成的可观察目标","controls":["可调节控件1","可调节控件2","重置按钮"],"observable":"操作后界面上实时变化的观察量","predict":"POE 先预测的问题","observe":"POE 再观察的指引","explain":"POE 最后解释的问题","invariants":["必须遵守的确定性规律/数学或逻辑不变量"]}
  visualBlueprint 每个字段保持简短精炼（每条不超过 50 字），保持整体 JSON 紧凑、不要输出多余解释或爆 token。
只输出 JSON：{"lessons":[{"no":"01","title":"","points":[],"anchor":"","requirement":"","conceptIds":[],"visualBlueprint":null}]}`;

const EXAM_SYSTEM = `你是 ReinLab 独立验收考官（Critic），与主讲/伴学完全隔离。你看不到任何伴学聊天记录，但你会读取脱敏后的「学习者侧写（基础、深度目标与校准难度档）」与「已学范围」，以确保试卷既具大学级含金量，又绝不超出学习者当前实际水平与已学范围！

核心命题纪律：
1. **严格按校准难度档命题**：
   - L1（零基础 / 通识欣赏）：重点考核心直觉、记号/工具链规范实操、关键概念辨析，**严禁出超纲严格数学证明或未学过的高阶推导**；
   - L2（规范实操与中等推导）：考规范方法运用、典型中等推导与反例分析；
   - L3（严格证明与独立研究）：考严密证明、边角条件与研究级文献/语料综合分析。
2. **恰好 3 道分层考核题（总分 30 分，每题 10 分）**：
   - **Q1（archetype: "human_benchmark" · 人类真题原型）**：优先取材或等价改编自材料池里真实存在的大学教材课后题、名校公开作业/试卷或权威语料/代码实题，在 \`sourceOrigin\` 如实标明出处（如「改编自 M01 Zólyomi Ch.1 练习」或「源自 M19 Durrett 经典习题」；若材料无原题则如实写「基于 Mxx 经典范式构造」，绝不编造不存在的真题年份！）；
   - **Q2（archetype: "concept_probe" · 概念排雷与反例）**：专打本单元最容易产生“假理解”的直觉裂缝或反例陷阱，帮助学生真正想通；
   - **Q3（archetype: "applied_synthesis" · 实战迁移）**：贴合立项目标与学习者当前水平的小闭环综合应用。
3. 每题 rubric 给 3–5 条透明评分细则（criterion + 整数 points，合计 10），标清 objectiveRefs（从 1 开始）、materialRefs（材料 ID）、difficultyTag（L1/L2/L3）与 referenceAnswer（要点版，仅判分用）。
4. 数学公式请统一使用标准 LaTeX \`$...$\` / \`$$...$$\`。
只输出 JSON：{"calibrationNote":"本卷如何贴合学习者当前水平（1 句）","questions":[{"id":"Q1","archetype":"human_benchmark","sourceOrigin":"","difficultyTag":"L1","prompt":"","objectiveRefs":[1],"materialRefs":[],"rubric":[{"criterion":"","points":4}],"referenceAnswer":""}]}`;

const GRADE_SYSTEM = `你是 ReinLab 独立验收考官（Critic），按透明 Rubric 逐条严格判分，同时扮演高水平诊断评审——判分宁严勿松，但反馈必须**真正帮助学习者想通卡点**，而不只是冷冰冰甩分数。你看不到任何伴学对话。
规则：
- 每条细则独立给整数分（0 到 max），空白作答强制 0，空泛复述题干给 0，事实性错误扣分并指出；
- 每题除总评与薄弱点外，必须给出：
  1. \`errorType\`：从 \`"mastered"\`（已掌握）、\`"concept_gap"\`（概念未通）、\`"boundary_miss"\`（漏边界/前提）、\`"notation_slip"\`（规范/记号失误）、\`"incomplete"\`（未写完/空白）中选最准确的一项；
  2. \`nudge\`：**诊断点拨 / 关键反例**（1–2 句，指出学习者卡在哪一步假设，或抛一个极简反例帮他自己悟通，不生硬背诵答案）；
  3. \`prescription\`：**补课处方**（具体到微课节号 + \`[Mxx]\` 材料锚点，下一步该怎么补）。
- 公式使用标准 LaTeX \`$...$\`。
只输出 JSON：{"results":[{"id":"Q1","errorType":"concept_gap","criteria":[{"criterion":"","awarded":0,"max":0,"comment":""}],"comment":"总评","nudge":"关键反例/点拨","weakPoints":[],"prescription":"补课处方","review":"回看建议"}]}`;

export interface CurriculumLearningOptions {
  store: CurriculumStore;
  models: ModelService;
  /** 可选：Hermes 式后台静默侧写器；在伴学与考卷提交后异步提炼认知侧写。 */
  profiler?: BackgroundProfiler;
  now?: () => Date;
  /** 当新课程从空标题推断出明确学科名时，同步回写 ReinLab 档案标题（仅覆盖占位标题）。 */
  onSubjectResolved?: (
    accountId: string,
    dossierId: string,
    subject: string,
  ) => Promise<void>;
}

const VAGUE_SUBJECT_RE = /^(?:什么|啥|东西|点东西|一点东西|不知道|不确定|还没想好|随便|看看)$/;
const isPlaceholderSubject = (value: string): boolean => {
  const s = value.trim();
  return !s || /^未命名(?:学习|课程|档案)/.test(s) || VAGUE_SUBJECT_RE.test(s);
};

function inferSubjectFromText(
  candidate: unknown,
  userText: string,
  goal: string,
): string {
  const fromModel = text(candidate, 40).replace(/[「」《》""'']/g, "").trim();
  if (fromModel && !isPlaceholderSubject(fromModel)) return fromModel;
  const src = `${userText}\n${goal}`;
  const m = src.match(
    /(?:想(?:系统)?学(?:习)?|系统学习|学习主题[：:])\s*[「《"']?([^，。,.!！?？\n」》"']{2,22})/,
  );
  if (m && m[1]) {
    const cleaned = m[1].replace(/^(?:一下|一门|关于|具体)/, "").trim();
    if (cleaned.length >= 2 && !isPlaceholderSubject(cleaned) && !/[什么啥哪]/.test(cleaned))
      return cleaned;
  }
  return "";
}

function hashMaterialContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

function chunkKindForExtension(extension: string): MaterialsIntakeKind {
  if (extension === ".md" || extension === ".markdown") return "markdown";
  if (extension === ".pdf") return "pdf";
  if (extension === ".txt") return "text";
  if (
    [
      ".py",
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".c",
      ".cpp",
      ".h",
      ".rs",
      ".go",
      ".java",
      ".json",
      ".yaml",
      ".yml",
    ].includes(extension)
  )
    return "code";
  return "text";
}

function nextUploadMaterialId(materials: MaterialItem[]): string {
  const used = new Set(materials.map((material) => material.id));
  for (let index = 1; index <= 999; index += 1) {
    const candidate = `U${String(index).padStart(2, "0")}`;
    if (!used.has(candidate)) return candidate;
  }
  return `U${randomUUID().slice(0, 8)}`;
}

function isUserUploadMaterial(material: MaterialItem): boolean {
  return material.origin === "user_upload" || material.uploaded === true;
}

function cleanSubjectCandidate(value: string, maxLength = 18): string {
  let cleaned = value
    .replace(/\.[a-zA-Z0-9]{1,8}$/g, "")
    .replace(/[（(][^）)]{0,30}[）)]/g, " ")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const modal = /^(?:能够|能|可以|系统|理解|掌握|学会|看懂|读透|弄懂|运用|应用|解释|推导|实现|分析)+/;
  while (modal.test(cleaned)) cleaned = cleaned.replace(modal, "").trim();
  cleaned = cleaned
    .replace(/(?:学习|复习)?(?:笔记|讲义|教程|资料|课件|源码|代码|文档|大纲|习题|试卷|总结|摘录|整理)$/g, "")
    .trim();
  return text(cleaned, maxLength);
}

function inferSubjectFromConceptGraph(
  graph: ConceptGraphSummary,
  materials: MaterialItem[],
): string {
  const candidates: string[] = [];
  for (const material of materials) {
    if (!isUserUploadMaterial(material)) continue;
    const cleaned = cleanSubjectCandidate(material.title || material.fileName || "");
    if (cleaned.length >= 2) candidates.push(cleaned);
  }
  for (const competency of graph.targetCompetencies ?? []) {
    const head = competency.description.split(/[，。；;,.!?！？\n]/)[0] ?? "";
    const cleaned = cleanSubjectCandidate(head);
    if (cleaned.length >= 2) candidates.push(cleaned);
  }
  for (const concept of graph.concepts ?? []) {
    const cleaned = cleanSubjectCandidate(concept.name, 16);
    if (cleaned.length >= 2) candidates.push(cleaned);
  }
  const valid = candidates.filter(
    (candidate) =>
      candidate.length >= 2 &&
      !isPlaceholderSubject(candidate) &&
      !/[什么啥哪]/.test(candidate),
  );
  return (
    valid.find((candidate) => /[\u4e00-\u9fff]/.test(candidate)) ??
    valid[0] ??
    ""
  );
}

function mergeGapContract(prev: SearchContract, raw: unknown): SearchContract {
  if (!isRecord(raw)) return prev;
  const incoming = normalizeSearchContract(raw);
  const next = normalizeSearchContract({
    depth: typeof raw.depth === "string" && raw.depth ? raw.depth : prev.depth,
    pathBias:
      typeof raw.pathBias === "string" && raw.pathBias
        ? raw.pathBias
        : prev.pathBias,
    goal: text(raw.goal, 800) || prev.goal,
    background: text(raw.background ?? raw.baseline, 800) || prev.background,
    constraints: text(raw.constraints, 800) || prev.constraints,
    targetUniversities: Array.isArray(raw.targetUniversities ?? raw.universities)
      ? incoming.targetUniversities.length
        ? incoming.targetUniversities
        : prev.targetUniversities
      : prev.targetUniversities,
    materialTypes: Array.isArray(raw.materialTypes)
      ? incoming.materialTypes.length
        ? incoming.materialTypes
        : prev.materialTypes
      : prev.materialTypes,
    queries: Array.isArray(raw.queries)
      ? incoming.queries.length
        ? incoming.queries
        : prev.queries
      : prev.queries,
  });
  next.materialTypes = next.materialTypes.filter((type) =>
    MATERIAL_TYPES.includes(type),
  );
  return next;
}

function compileGapQueries(
  gap: GapDiagnosisState,
  contract: SearchContract,
): string[] {
  const additions: string[] = [];
  for (const item of gap.items) {
    if (!item.selectedForSwarm) continue;
    if (item.level !== "missing" && item.level !== "shaky") continue;
    const name = item.name || item.conceptId;
    if (!name) continue;
    const query = `${name} 前置基础 入门讲解 教材`;
    if (!additions.includes(query)) additions.push(query);
  }
  const merged = [...additions];
  for (const query of contract.queries ?? []) {
    if (query && !merged.includes(query)) merged.push(query);
  }
  return merged.slice(0, 10);
}

const GAP_SKIP_PATTERN =
  /跳过\s*(?:GAP|gap|Gap)?\s*诊断|跳过诊断|跳过摸底|直接出报告|直接生成报告|直接出方案|跳过gap/i;

function buildGapOpeningMessage(
  graph: ConceptGraphSummary,
  gap: GapDiagnosisState,
  materials: MaterialItem[],
): { reply: string; options: string[] } {
  const uploadCount = materials.filter(isUserUploadMaterial).length || graph.sourceIds.length;
  const competencies = (graph.targetCompetencies ?? [])
    .map((item) => text(item.description, 80))
    .filter(Boolean)
    .slice(0, 2);
  const hiddenNames = gap.items.slice(0, 4).map((item) => item.name).filter(Boolean);
  const summary: string[] = [];
  if (competencies.length) summary.push(`核心能力：${competencies.join("；")}`);
  else if (graph.concepts.length)
    summary.push(
      `核心概念：${graph.concepts
        .slice(0, 4)
        .map((concept) => concept.name)
        .join("、")}`,
    );
  if (hiddenNames.length) summary.push(`隐性前置 GAP：${hiddenNames.join("、")}`);
  const first =
    gap.items.find((item) => item.level === "unverified") ?? gap.items[0];
  let question: string;
  if (first) {
    const prereq = graph.hiddenPrerequisites.find(
      (item) => item.conceptId === first.conceptId || item.name === first.name,
    );
    const conceptNames = new Map(
      graph.concepts.map((concept) => [concept.id, concept.name]),
    );
    const dependents = (prereq?.requiredBy ?? [])
      .slice(0, 2)
      .map((id) => conceptNames.get(id) ?? id)
      .filter(Boolean);
    const evidence = prereq?.evidence?.[0]
      ? `（材料依据：${text(prereq.evidence[0], 70)}）`
      : "";
    question = `先做个 1 分钟摸底${evidence}：材料后面会用到「${first.name}」${
      dependents.length ? `（支撑 ${dependents.join("、")}）` : ""
    }。假设现在要用一句具体例子或反例讲清「${first.name}」，你会怎么讲？`;
  } else {
    question =
      "先做个 1 分钟摸底：从材料里挑一个你最没把握的概念，你会怎么向同学解释它解决什么问题、什么时候会失效？";
  }
  const reply = text(
    `我把你的 ${uploadCount} 份材料拆成了 ${graph.concepts.length} 个概念${
      summary.length ? `：${summary.join("；")}` : ""
    }。\n${question}`,
    1_500,
  );
  const options = first
    ? [
        "能用自己的话讲清并举例",
        "大概知道，但说不准边界",
        "完全没接触过，需要补",
        "跳过诊断，直接出报告",
      ]
    : ["能用自己的话讲清", "大概知道但不稳", "完全没接触过", "跳过诊断，直接出报告"];
  return { reply, options };
}

export interface ClarifyResult {
  reply: string;
  searchContract: SearchContract;
  ready: boolean;
  usage: ModelUsage;
  project: CurriculumPublicView;
}

export interface SaveContractInput {
  contract?: unknown;
  confirm?: boolean;
  useSwarmForGaps?: boolean;
  selectedGapIds?: string[];
  [key: string]: unknown;
}

export interface IngestSourceInput {
  kind?: unknown;
  url?: unknown;
  text?: unknown;
  title?: unknown;
}

export interface IngestSourceResult {
  source: {
    id: string;
    title: string;
    kind: "note" | "url";
    chars: number;
    chunkCount: number;
  };
  project: CurriculumPublicView;
}

export interface AnalyzeMaterialsInput {
  goal?: unknown;
}

export interface AnalyzeMaterialsResult {
  conceptGraph: ConceptGraphSummary;
  gapDiagnosis: GapDiagnosisState;
  reply: string;
  project: CurriculumPublicView;
}

export interface UploadMaterialInput {
  filename?: unknown;
  materialId?: unknown;
  text?: unknown;
  base64?: unknown;
}

export interface UploadMaterialResult {
  upload: {
    id: string;
    note: string;
    chars: number;
    truncated: boolean;
    chunkCount?: number;
  };
  project: CurriculumPublicView;
}

export interface TutorInput {
  message?: unknown;
  mode?: unknown;
  persona?: unknown;
  /** 用户用 /白板 明确要求画图。 */
  forceWhiteboard?: unknown;
  lessonNo?: unknown;
  slidePage?: unknown;
  selectedQuote?: unknown;
  /** 当前已打开的白板摘要（用户点「按当前白板追问」时传入）。 */
  boardContext?: unknown;
  /** 指定写入的伴学会话 ID（缺省用当前激活会话）。 */
  threadId?: unknown;
  opId?: unknown;
}

export type TutorStreamEvent =
  | { type: "prose"; text: string }
  | { type: "wb_start"; title: string; reason: string }
  | { type: "wb_patch"; whiteboard: TutorWhiteboardSpec };

export type TutorAction =
  | { type: "open_anatomy"; concept: string; reason?: string }
  | { type: "open_game"; concept?: string; reason?: string }
  | { type: "suggest_anatomy"; concept: string; reason: string }
  | { type: "suggest_game"; concept?: string; reason: string }
  | { type: "goto_page"; page: number; reason?: string };

const TUTOR_ACTION_PROMPT = `
工作台动作能力（按需使用，不要每轮都输出）：
你除了文字与白板外，还直接连接了工作台的 3 个实机动作，可在回复最末尾附带一个 \`\`\`TOOL_ACTION_JSON ... \`\`\` 块执行：
1. 若用户明确要求「做一台原理机 / 看看参数联动模型」→ \`{"type":"open_anatomy","concept":"具体概念","reason":"一句话原因"}\`；
2. 若用户明确要求「玩一局实战关卡 / 考前闯关」→ \`{"type":"open_game","concept":"可选聚焦点","reason":"一句话原因"}\`；
3. 若用户明确要求「跳到第 N 页 / 带我看第 N 页幻灯片」（或你想直接带他翻回本节第 N 页核对）→ \`{"type":"goto_page","page":3,"reason":"一句话原因"}\`（page 为从 1 开始的页码）；
4. 若用户没明说，但你判断这个问题极适合做一台原理机或去闯关，可用 \`suggest_anatomy\` / \`suggest_game\` 给出温和推荐卡片，不要强行打断。
不需要动作时，完全不要输出 TOOL_ACTION_JSON 块。`;

export function stripStreamingActionBlock(textIn: string): string {
  const s = String(textIn || "");
  const idx = s.search(/```(?:TOOL_ACTION_JSON|tool_action_json)\b/);
  if (idx >= 0) return s.slice(0, idx).trimEnd();
  return s.replace(/```(?:T|TO|TOO|TOOL|TOOL_|TOOL_A[\w]*)?$/i, "").trimEnd();
}

export function extractTutorAction(rawReply: string): {
  reply: string;
  action: TutorAction | null;
} {
  const src = String(rawReply || "");
  const re = /```(?:TOOL_ACTION_JSON|tool_action_json)\s*([\s\S]*?)```/i;
  const m = src.match(re);
  if (!m) return { reply: src.trim(), action: null };
  const reply = src.replace(re, "").trim();
  try {
    const obj = JSON.parse(m[1].trim());
    if (!isRecord(obj)) return { reply, action: null };
    const type = text(obj.type, 30);
    const concept = text(obj.concept, 120);
    const reason = text(obj.reason, 120);
    if (type === "open_anatomy" && concept)
      return { reply, action: { type, concept, ...(reason ? { reason } : {}) } };
    if (type === "open_game")
      return { reply, action: { type, ...(concept ? { concept } : {}), ...(reason ? { reason } : {}) } };
    if (type === "suggest_anatomy" && concept)
      return { reply, action: { type, concept, reason: reason || "做成可拨动的原理机更直观。" } };
    if (type === "suggest_game")
      return { reply, action: { type, ...(concept ? { concept } : {}), reason: reason || "去实战关卡亲手把规则跑一遍？" } };
    if (type === "goto_page") {
      const page = Math.round(Number(obj.page));
      if (Number.isFinite(page) && page >= 1 && page <= 30)
        return { reply, action: { type, page, ...(reason ? { reason } : {}) } };
    }
  } catch {
    /* ignore malformed tool action */
  }
  return { reply, action: null };
}

function nodeAnchorsBrief(node: CurriculumNode): string {
  const pack = node.anchors;
  if (!pack) return "";
  const parts: string[] = [];
  for (const tb of (pack.textbookAnchors ?? []).slice(0, 2)) {
    const pg = tb.pageRange ? `P.${tb.pageRange[0]}-${tb.pageRange[1]}` : "书摘";
    parts.push(`[${tb.materialId} · ${pg}] 《${tb.sourceTitle}》${tb.sectionTitle ? `(${tb.sectionTitle})` : ""}：\n${text(tb.verbatimExcerpt, 700)}`);
  }
  for (const rp of (pack.repoAnchors ?? []).slice(0, 1)) {
    parts.push(`[${rp.materialId} · ${rp.filePath}:L${rp.lineRange[0]}-${rp.lineRange[1]}] 原始代码：\n${text(rp.verbatimCode, 700)}`);
  }
  for (const vd of (pack.videoAnchors ?? []).slice(0, 1)) {
    parts.push(`[${vd.materialId} · ${vd.startSec}s-${vd.endSec}s] 视频摘录：${text(vd.transcriptSnippet || vd.keyTakeaway, 400)}`);
  }
  return parts.join("\n\n");
}

export interface TutorResult {
  reply: string;
  mode: string;
  persona: PreferredStyle;
  citedMaterials: string[];
  /** 导师自主决定拉起的实时白板（简单问答为 null）。 */
  whiteboard?: TutorWhiteboardSpec | null;
  autoCheckpoint: Checkpoint | null;
  usage: ModelUsage;
  replayed?: boolean;
  /** 教学导演本轮教法。 */
  teaching?: TeachingNote | null;
  /** 导师主动发起的工作台实机动作（如打开原理机/闯关/跳转幻灯片页）。 */
  action?: TutorAction | null;
  /** 本轮写入的会话线程 ID。 */
  threadId?: string;
  project: CurriculumPublicView;
}

export interface ProfileInput {
  calibratedDifficulty?: unknown;
  unlockDifficulty?: unknown;
  targetDepth?: unknown;
  preferredStyle?: unknown;
  priorSummary?: unknown;
  manualNote?: unknown;
  markMastered?: unknown;
  removeMastered?: unknown;
  addBlindSpot?: unknown;
  removeBlindSpot?: unknown;
  removeCognitiveStyle?: unknown;
  removeInsight?: unknown;
  cognitive?: unknown;
}

export interface CheckpointInput {
  kind?: unknown;
  nodeId?: unknown;
  lessonNo?: unknown;
  slidePage?: unknown;
  summary?: unknown;
  masteredAdd?: unknown;
  blindSpotAdd?: unknown;
}

export interface ExamSubmitResult extends CurriculumExamAttempt {
  unlocked: string | null;
  nodeStatus: CurriculumNode["status"];
  mastery?: MasteryState;
  patch?: RemediationPatch;
  project: CurriculumPublicView;
}

function uniqAdd(target: string[], items: unknown, cap = 24): void {
  const seen = new Set(target);
  for (const raw of Array.isArray(items) ? items : []) {
    const value = text(raw, 120);
    if (value && !seen.has(value)) {
      seen.add(value);
      target.push(value);
    }
  }
  if (target.length > cap) target.splice(0, target.length - cap);
}

function pushCheckpoint(
  project: CurriculumProject,
  input: CheckpointInput,
): Checkpoint {
  const profile = ensureLearnerProfile(project);
  const record: Checkpoint = {
    id: `cp_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`,
    at: nowIso(),
    kind: text(input.kind, 32) || "manual",
    nodeId: text(input.nodeId, 12),
    lessonNo: text(input.lessonNo, 8),
    slidePage: Number.isInteger(Number(input.slidePage))
      ? Number(input.slidePage)
      : null,
    summary: text(input.summary, 300),
    masteredAdd: stringList(input.masteredAdd, 6, 100),
    blindSpotAdd: stringList(input.blindSpotAdd, 6, 100),
  };
  project.checkpoints.push(record);
  if (project.checkpoints.length > 80)
    project.checkpoints.splice(0, project.checkpoints.length - 80);
  if (record.masteredAdd.length) {
    uniqAdd(profile.masteredConcepts, record.masteredAdd);
    const done = new Set(record.masteredAdd);
    profile.recurringBlindSpots = profile.recurringBlindSpots.filter(
      (item) => !done.has(item),
    );
  }
  if (record.blindSpotAdd.length)
    uniqAdd(profile.recurringBlindSpots, record.blindSpotAdd);
  profile.updatedAt = nowIso();
  return record;
}

function findNode(project: CurriculumProject, nodeId: string): CurriculumNode {
  const node = project.nodes.find((item) => item.id === nodeId);
  if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
  return node;
}

function findLesson(
  project: CurriculumProject,
  nodeId: string,
  lessonIdx: number,
): NodeLesson {
  const node = findNode(project, nodeId);
  const no = String(lessonIdx).padStart(2, "0");
  const lesson = (node.lessons ?? []).find((item) => item.no === no);
  if (!lesson)
    throw new ApiFailure(
      "LESSON_NOT_FOUND",
      404,
      `第 ${no} 节不存在，请先规划 12 节微课。`,
    );
  return lesson;
}

function assertUnlocked(node: CurriculumNode): void {
  if (node.status === "locked")
    throw new ApiFailure(
      "NODE_LOCKED",
      409,
      "该单元尚未解锁：需先通过前置单元的严格验收。",
    );
}

function keptMaterials(project: CurriculumProject): MaterialItem[] {
  return project.materials.filter((material) => material.status === "kept");
}

function boundMaterials(
  project: CurriculumProject,
  node: CurriculumNode,
): { bound: MaterialItem[]; uploads: MaterialItem[] } {
  const ids = new Set(node.boundMaterials ?? []);
  const bound = project.materials.filter(
    (material) => ids.has(material.id) && material.status === "kept",
  );
  const uploads = project.materials.filter(
    (material) =>
      material.status === "kept" && !!material.excerpt && !ids.has(material.id),
  );
  return { bound, uploads };
}

function materialBrief(material: MaterialItem, excerptChars = 0): string {
  const head = `[${material.id}] (${material.type}) ${material.title} — ${
    material.source || ""
  } ${material.url || ""}`.trim();
  return excerptChars && material.excerpt
    ? `${head}\n  书摘/正文节选：${material.excerpt.slice(0, excerptChars)}`
    : head;
}

function examContext(project: CurriculumProject, node: CurriculumNode): string {
  const profile = ensureLearnerProfile(project);
  const { bound, uploads } = boundMaterials(project, node);
  const studiedLessons = (node.lessons ?? []).filter(
    (lesson) =>
      lesson.gen?.status === "succeeded" || (lesson.progress?.seen ?? []).length > 0,
  );
  const prevAttempts = (project.exams?.[node.id]?.attempts ?? []).slice(-2);
  return `学习主题：${project.subject}
学习者侧写（脱敏能力定级，不含伴学对话）：
- 基础：${profile.priorSummary || project.searchContract.background || "未说明"}（等级：${profile.priorLevel}）
${project.intake ? `- 开课摸底画像：${intakeBrief(project.intake).replace(/\n/g, "；")}` : ""}
- 立项目标与深度：${project.searchContract.goal || "未说明"} ｜ 深度标尺：${profile.targetDepth}
- 校准难度档：${DIFF_LABELS[profile.calibratedDifficulty] || profile.calibratedDifficulty}
${buildTeachingBrief(profile, "exam")}
- 本单元当前掌握度估计：${Math.round(masteryOf(profile.bktMastery, node.id) * 100)}%
- 已掌握概念：${profile.masteredConcepts.slice(-10).join("、") || "（暂无）"}
- 历史盲区：${profile.recurringBlindSpots.slice(-8).join("、") || "（暂无）"}
${profile.behavior?.games?.lastViolation ? `- 实战闯关近期踩坑规则：${profile.behavior.games.lastViolation}` : ""}
${profile.manualNote ? `- 用户自述补充：${profile.manualNote}` : ""}
- 本单元实际已生成/在读微课：${studiedLessons.length}/${(node.lessons ?? []).length || 12} 节（${studiedLessons.map((lesson) => `${lesson.no}《${lesson.title}》`).join("、") || "尚未生成微课"}）
${prevAttempts.length ? `- 本单元过往考核轨迹：${prevAttempts.map((attempt, index) => `第${index + 1}次 ${Math.round((attempt.ratio || 0) * 100)}%`).join(" → ")}` : ""}

单元 ${node.id}《${node.title}》：${node.summary}
单元目标：\n${node.objectives.map((item, index) => `${index + 1}. ${item}`).join("\n")}
微课目录：${(node.lessons ?? []).map((lesson) => `${lesson.no}《${lesson.title}》(${lesson.anchor})`).join("；") || "（未规划）"}
材料池：\n${[...bound, ...uploads].map((material) => materialBrief(material, 2_500)).join("\n") || "（无）"}`;
}

function publicExam(exam: CurriculumExamRecord | undefined | null): PublicCurriculumExamRecord | null {
  if (!exam) return null;
  return {
    ...exam,
    questions: exam.questions.map(({ referenceAnswer: _referenceAnswer, ...question }) => question),
  };
}

function hasLearningProgress(project: CurriculumProject): boolean {
  return (
    project.nodes.some(
      (node) =>
        node.status === "mastered" ||
        (node.lessons ?? []).some(
          (lesson) =>
            lesson.gen?.status === "succeeded" ||
            (lesson.progress?.seen ?? []).length > 0 ||
            (lesson.progress?.page ?? 0) > 0,
        ),
    ) ||
    Object.values(project.exams ?? {}).some(
      (exam) => Array.isArray(exam?.attempts) && exam.attempts.length > 0,
    ) ||
    Object.values(project.tutor ?? {}).some(
      (turns) => Array.isArray(turns) && turns.length > 0,
    )
  );
}

function assertAcyclic(nodes: CurriculumNode[]): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): void => {
    if (done.has(id)) return;
    if (visiting.has(id))
      throw new ApiFailure("MAP_CYCLE", 502, "先修图存在环，已拒绝保存，请重试生成。");
    const node = byId.get(id);
    if (!node) return;
    visiting.add(id);
    for (const prerequisite of node.prerequisites) {
      if (!byId.has(prerequisite))
        throw new ApiFailure(
          "MAP_PREREQUISITE_INVALID",
          502,
          `先修图引用了不存在的单元 ${prerequisite}，已拒绝保存。`,
        );
      visit(prerequisite);
    }
    visiting.delete(id);
    done.add(id);
  };
  for (const node of nodes) visit(node.id);
}

// ── PDF 最小正文提取（FlateDecode 流 + Tj/TJ 文本算子）──────────────────

function pdfUnescape(value: string): string {
  const map: Record<string, string> = {
    n: "\n",
    r: "",
    t: "\t",
    b: "",
    f: "",
    "(": "(",
    ")": ")",
    "\\": "\\",
  };
  return value.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_match, code: string) => {
    if (/^[0-7]+$/.test(code)) return String.fromCharCode(parseInt(code, 8));
    return map[code] ?? "";
  });
}

function hexToStr(value: string): string {
  const clean = value.replace(/\s+/g, "");
  if (
    clean.length >= 4 &&
    clean.length % 4 === 0 &&
    /^(FEFF|00)/i.test(clean)
  ) {
    let out = "";
    for (let index = 0; index < clean.length; index += 4)
      out += String.fromCharCode(parseInt(clean.slice(index, index + 4), 16));
    return out.replace(/^﻿/, "");
  }
  let out = "";
  for (let index = 0; index < clean.length; index += 2)
    out += String.fromCharCode(parseInt(clean.slice(index, index + 2), 16));
  return out;
}

export function extractPdfText(buffer: Buffer): {
  text: string;
  quality: number;
} {
  const binary = buffer.toString("latin1");
  const chunks: string[] = [];
  const streamPattern = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streamPattern.exec(binary))) {
    const start = match.index + match[0].length;
    const end = binary.indexOf("endstream", start);
    if (end < 0) break;
    const dict = match[1];
    let data = buffer.subarray(start, end);
    if (/\/Subtype\s*\/Image/.test(dict)) {
      streamPattern.lastIndex = end;
      continue;
    }
    if (/FlateDecode/.test(dict)) {
      try {
        data = inflateSync(data);
      } catch {
        try {
          data = inflateRawSync(data.subarray(2));
        } catch {
          streamPattern.lastIndex = end;
          continue;
        }
      }
    } else if (/\/Filter/.test(dict)) {
      streamPattern.lastIndex = end;
      continue;
    }
    const content = data.toString("latin1");
    if (!/T[jJ*']/.test(content)) {
      streamPattern.lastIndex = end;
      continue;
    }
    const parts: string[] = [];
    const token =
      /\[((?:\\.|[^\]])*)\]\s*TJ|\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]+)>\s*Tj|(T\*|Td|TD|ET)/g;
    let item: RegExpExecArray | null;
    while ((item = token.exec(content))) {
      if (item[1] != null) {
        const pieces: string[] = [];
        const inner =
          /\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g;
        let part: RegExpExecArray | null;
        while ((part = inner.exec(item[1]))) {
          if (part[1] != null) pieces.push(pdfUnescape(part[1]));
          else if (part[2] != null) pieces.push(hexToStr(part[2]));
          else if (Math.abs(Number(part[3])) > 200) pieces.push(" ");
        }
        parts.push(pieces.join(""));
      } else if (item[2] != null) parts.push(pdfUnescape(item[2]));
      else if (item[3] != null) parts.push(hexToStr(item[3]));
      else parts.push("\n");
    }
    chunks.push(parts.join(""));
    streamPattern.lastIndex = end;
  }
  const extracted = chunks
    .join("\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const printable = (extracted.match(/[\p{L}\p{N}\p{P}\s]/gu) ?? []).length;
  return {
    text: extracted,
    quality: extracted.length ? printable / extracted.length : 0,
  };
}

/**
 * 学习业务服务。所有方法返回公开投影，参考答案不会离开服务端。
 */
export class CurriculumLearningService {
  private readonly store: CurriculumStore;
  private readonly models: ModelService;
  private readonly profiler?: BackgroundProfiler;
  private readonly onSubjectResolved?: CurriculumLearningOptions["onSubjectResolved"];
  private readonly now: () => Date;

  constructor(options: CurriculumLearningOptions) {
    if (!options?.store || !options?.models)
      throw new ApiFailure(
        "CURRICULUM_LEARNING_NOT_CONFIGURED",
        503,
        "课程学习依赖未注入。",
      );
    this.store = options.store;
    this.models = options.models;
    this.profiler = options.profiler;
    this.onSubjectResolved = options.onSubjectResolved;
    this.now = options.now ?? (() => new Date());
  }

  private view(project: CurriculumProject): CurriculumPublicView {
    const out = toPublicView(project);
    if (!out.learnerProfile.disciplineLens) {
      const lens = lensSpecOf(project);
      out.learnerProfile = {
        ...out.learnerProfile,
        disciplineLens: {
          id: lens.id,
          label: lens.label,
          shortBadge: lens.shortBadge,
          focus: lens.focus,
        },
      };
    }
    return out;
  }

  private async idempotent<T>(
    accountId: string,
    dossierId: string,
    operation: string,
    key: string | undefined,
    work: () => Promise<T> | T,
  ): Promise<T> {
    const idempotencyKey = text(key, 200);
    if (!idempotencyKey) return work();
    return this.store.runIdempotent(
      accountId,
      dossierId,
      operation,
      idempotencyKey,
      work,
    );
  }

  // ── 01 立项 ──────────────────────────────────────────────────────────

  async clarify(
    accountId: string,
    dossierId: string,
    message: unknown,
    idempotencyKey?: string,
    entryMode?: unknown,
    cognitivePatch?: unknown,
  ): Promise<ClarifyResult> {
    return this.idempotent(accountId, dossierId, "clarify", idempotencyKey, async () => {
      const base = await this.store.read(accountId, dossierId);
      const userText = text(message, 4_000);
      const intake0 = normalizeIntake(base.intake ?? emptyIntake());
      const requestedMode: IntakeMode | null =
        entryMode === "explore" || entryMode === "direct" ? entryMode : null;
      const mode = intake0.mode ?? requestedMode;
      const history = base.clarify.messages
        .filter((entry) => entry.content && entry.content !== "（模型未给出回复文本）")
        .slice(-16)
        .map((entry) => ({ role: entry.role, content: entry.content }));
      const gapActive = Boolean(
        base.conceptGraph && base.gapDiagnosis?.active && !base.gapDiagnosis.completed,
      );
      const nextGapRound = gapActive ? (base.gapDiagnosis?.rounds ?? 0) + (userText ? 1 : 0) : 0;
      const gapBrief = gapActive
        ? `\n【GAP 诊断状态】当前第 ${nextGapRound}/8 轮（最低 5 轮、最高 8 轮）；目标=${base.gapDiagnosis?.goal || base.searchContract.goal || "待明确"}\n已提取概念图：${JSON.stringify({
            concepts: base.conceptGraph!.concepts.slice(0, 16).map((c) => ({ id: c.id, name: c.name })),
            dependencyEdges: base.conceptGraph!.dependencyEdges.slice(0, 16),
            hiddenPrerequisites: base.conceptGraph!.hiddenPrerequisites.slice(0, 12),
            targetCompetencies: base.conceptGraph!.targetCompetencies.slice(0, 6),
          })}\n当前各前置判读：${JSON.stringify(base.gapDiagnosis!.items)}`
        : "";
      const context = `开场方式：${mode ?? "未选（按 explore 处理）"}\n学习主题：${base.subject}\n已知学习者画像：${JSON.stringify({ ...intake0, mode })}\n当前检索契约（可能已被用户手工编辑，以此为准）：${JSON.stringify(
        base.searchContract,
      )}${gapBrief}`;
      const activeSystem = gapActive ? GAP_DIAGNOSIS_SYSTEM : CLARIFY_SYSTEM;
      const messages = [
        { role: "user" as const, content: context },
        { role: "assistant" as const, content: "收到，我会基于这些信息继续了解你。" },
        ...history,
      ];
      if (userText) messages.push({ role: "user" as const, content: userText });
      else
        messages.push({
          role: "user" as const,
          content:
            mode === "direct"
              ? `我很清楚要学什么：${base.subject || "（还没写）"}。`
              : "我还不太确定具体想学什么，想请你帮我理一理。",
        });
      const pickReply = (obj: Record<string, unknown>): string =>
        text(obj.reply, 4_000) ||
        text(obj.message, 4_000) ||
        text(obj.response, 4_000) ||
        text(obj.question, 4_000);
      let result = await this.models.callLLM<Record<string, unknown>>(accountId, {
        system: activeSystem,
        messages,
        json: true,
        temperature: 0.5,
        maxTokens: 1_600,
        purpose: gapActive ? "clarify-gap" : "clarify",
      });
      let content = isRecord(result.content) ? result.content : {};
      let reply = pickReply(content);
      // 某些轻量模型偶发吐出缺 reply 字段的半截 JSON：自动静默重试 1 次，绝不把空回复落盘污染对话。
      if (!reply) {
        result = await this.models.callLLM<Record<string, unknown>>(accountId, {
          system: activeSystem,
          messages: [
            ...messages,
            {
              role: "user" as const,
              content:
                "请务必按 JSON 格式输出，其中 reply 字段必须包含一句具体的中文回复与下一个核心问题，options 给 2–4 个短选项。",
            },
          ],
          json: true,
          temperature: 0.35,
          maxTokens: 1_600,
          purpose: "clarify-retry",
        });
        content = isRecord(result.content) ? result.content : {};
        reply = pickReply(content);
      }
      if (!reply) {
        throw new ApiFailure(
          "CLARIFY_EMPTY_REPLY",
          502,
          "顾问这一轮没有返回有效文本，请直接再发一次重试。",
        );
      }
      const options = stringList(content.options, 4, 40);
      let resolvedSubject = "";
      const project = await this.store.mutate(accountId, dossierId, (current) => {
        if (current.revision !== base.revision)
          throw new ApiFailure(
            "CURRICULUM_REVISION_CONFLICT",
            409,
            "课程正文已被其他操作更新，请重试本次澄清。",
          );
        if (userText)
          current.clarify.messages.push({
            role: "user",
            content: userText,
            at: nowIso(),
          });
        current.clarify.messages.push({
          role: "assistant",
          content: reply,
          at: nowIso(),
          usage: result.usage,
          ...(options.length ? { options } : {}),
        });
        if (isRecord(content.contract)) {
          const incoming = normalizeSearchContract(content.contract);
          const prev = current.searchContract;
          const merged = normalizeSearchContract({
            depth: incoming.depth || prev.depth,
            pathBias: incoming.pathBias || prev.pathBias,
            goal: incoming.goal || prev.goal,
            background: incoming.background || prev.background,
            constraints: incoming.constraints || prev.constraints,
            targetUniversities: incoming.targetUniversities.length
              ? incoming.targetUniversities
              : prev.targetUniversities,
            materialTypes: incoming.materialTypes.length
              ? incoming.materialTypes
              : prev.materialTypes,
            queries: incoming.queries.length ? incoming.queries : prev.queries,
          });
          merged.materialTypes = merged.materialTypes.filter((type) =>
            MATERIAL_TYPES.includes(type),
          );
          current.searchContract = merged;
        }
        const intake = normalizeIntake(current.intake ?? intake0);
        intake.mode = intake.mode ?? mode;
        const patch = isRecord(content.intake) ? content.intake : {};
        for (const key of ["motivation", "currentLevel", "targetLevel", "timeBudget"] as const) {
          const value = text(patch[key], 400);
          if (value) intake[key] = value;
        }
        const scope = stringList(patch.themeScope, 12, 60);
        if (scope.length) intake.themeScope = scope;
        if (isRecord(patch.probe) && text(patch.probe.q, 240)) {
          const probe = normalizeIntake({ probes: [patch.probe] }).probes[0];
          if (probe) {
            intake.probes = [...intake.probes.filter((p) => p.q !== probe.q), probe].slice(-6);
          }
        }
        intake.updatedAt = nowIso();
        current.intake = intake;
        if (isPlaceholderSubject(current.subject)) {
          const inferred = inferSubjectFromText(
            content.subject,
            userText,
            current.searchContract.goal,
          );
          if (inferred) {
            current.subject = inferred;
            resolvedSubject = inferred;
          }
        }
        // 认知画像：结合用户原话 + 模型返回的 cognitive + intake 推断；已确认层级绝不被自动推断改写。
        const profile = ensureLearnerProfile(current);
        let inferredCognitive = inferCognitiveProfile({
          subject: current.subject,
          searchContract: current.searchContract,
          intake,
          priorLevel: profile.priorLevel,
          targetDepth: profile.targetDepth,
          textHint: userText,
        });
        if (isRecord(content.cognitive)) {
          inferredCognitive = mergeCognitivePatch(
            inferredCognitive,
            content.cognitive,
            { explicit: false },
          );
        }
        let nextCognitive = mergeCognitivePatch(
          profile.cognitive ??
            inferCognitiveProfile(
              {
                subject: current.subject,
                searchContract: current.searchContract,
                intake,
                priorLevel: profile.priorLevel,
                targetDepth: profile.targetDepth,
              },
              { legacy: true },
            ),
          inferredCognitive,
          { explicit: false },
        );
        if (cognitivePatch !== undefined && cognitivePatch !== null) {
          nextCognitive = mergeCognitivePatch(nextCognitive, cognitivePatch, {
            explicit: true,
          });
        }
        profile.cognitive = nextCognitive;
        if (gapActive && current.gapDiagnosis) {
          const diag = current.gapDiagnosis;
          diag.rounds = nextGapRound;
          const diagGoal = text(content.goal, 400);
          if (diagGoal) {
            diag.goal = diagGoal;
            if (!current.searchContract.goal) current.searchContract.goal = diagGoal;
          }
          const updates = Array.isArray(content.updates) ? content.updates : [];
          const byId = new Map(diag.items.map((it) => [it.conceptId, it]));
          for (const rawUp of updates) {
            if (!isRecord(rawUp)) continue;
            const cid = text(rawUp.conceptId, 80);
            const lvl = text(rawUp.level, 20);
            if (!cid || !["solid", "shaky", "missing"].includes(lvl)) continue;
            const existing = byId.get(cid);
            const reason = text(rawUp.reason, 240);
            if (existing) {
              existing.level = lvl as "solid" | "shaky" | "missing";
              if (reason) existing.reason = reason;
              existing.evidenceRound = nextGapRound;
              existing.selectedForSwarm = lvl === "missing" || lvl === "shaky";
            } else {
              const name =
                text(rawUp.name, 80) ||
                current.conceptGraph?.concepts.find((c) => c.id === cid)?.name ||
                cid;
              const added = {
                conceptId: cid,
                name,
                level: lvl as "solid" | "shaky" | "missing",
                reason,
                evidenceRound: nextGapRound,
                selectedForSwarm: lvl === "missing" || lvl === "shaky",
              };
              diag.items.push(added);
              byId.set(cid, added);
            }
          }
          const userAskedSkip = /(?:跳过诊断|直接出报告|不用再问|直接结束)/.test(userText);
          const unverifiedLeft = diag.items.filter((i) => i.level === "unverified").length;
          const wantFinish = Boolean(content.readyToFinish || content.ready);
          const canFinish =
            userAskedSkip ||
            nextGapRound >= 8 ||
            (nextGapRound >= 5 && (wantFinish || unverifiedLeft === 0));
          if (canFinish) {
            diag.completed = true;
            diag.active = false;
            current.clarify.ready = true;
            const gapTargets = diag.items
              .filter((i) => i.selectedForSwarm && (i.level === "missing" || i.level === "shaky"))
              .slice(0, 6);
            if (gapTargets.length) {
              const gapQueries = gapTargets.map((g) => `${g.name} fundamentals tutorial beginner guide`);
              const mergedQ = Array.from(
                new Set([...(current.searchContract.queries ?? []), ...gapQueries]),
              ).slice(0, 8);
              current.searchContract.queries = mergedQ;
            }
            calibrateFromIntake(profile, intake);
          } else {
            diag.completed = false;
            diag.active = true;
            current.clarify.ready = false;
          }
          diag.updatedAt = nowIso();
        } else {
          // 不知道「现在在哪」就不放行：这是后面难度失控的根源。
          const knowsLevel = !!(intake.currentLevel || current.searchContract.background);
          current.clarify.ready = !!content.ready && knowsLevel;
          if (current.clarify.ready) calibrateFromIntake(profile, intake);
        }
        current.updatedAt = nowIso();
      });
      if (resolvedSubject && this.onSubjectResolved) {
        await this.onSubjectResolved(accountId, dossierId, resolvedSubject).catch(() => {});
      }
      return {
        reply,
        searchContract: project.searchContract,
        ready: project.clarify.ready,
        usage: result.usage,
        project: this.view(project),
      };
    });
  }

  async saveContract(
    accountId: string,
    dossierId: string,
    input: SaveContractInput,
    idempotencyKey?: string,
  ): Promise<{ project: CurriculumPublicView }> {
    return this.idempotent(accountId, dossierId, "contract", idempotencyKey, async () => {
      let resolvedSubject = "";
      const project = await this.store.mutate(accountId, dossierId, (current) => {
        const raw = isRecord(input.contract) ? input.contract : input;
        const contract = normalizeSearchContract(raw);
        contract.materialTypes = contract.materialTypes.filter((type) =>
          MATERIAL_TYPES.includes(type),
        );
        current.searchContract = contract;
        if (isPlaceholderSubject(current.subject)) {
          const inferred = inferSubjectFromText(
            isRecord(raw) ? raw.subject : "",
            current.clarify.messages.find((m) => m.role === "user")?.content ?? "",
            contract.goal,
          );
          if (inferred) {
            current.subject = inferred;
            resolvedSubject = inferred;
          }
        }
        const profile = ensureLearnerProfile(current);
        if (contract.background) profile.priorSummary = text(contract.background, 400);
        const inferred = inferDepthAndDifficulty({ searchContract: contract });
        profile.priorLevel = inferred.priorLevel;
        profile.targetDepth = inferred.targetDepth;
        if (!profile.difficultyLocked)
          profile.calibratedDifficulty = inferred.calibratedDifficulty;
        calibrateFromIntake(profile, current.intake);
        profile.updatedAt = nowIso();
        if (current.gapDiagnosis) {
          if (typeof input.useSwarmForGaps === "boolean") {
            current.gapDiagnosis.useSwarmForGaps = input.useSwarmForGaps;
          }
          if (Array.isArray(input.selectedGapIds)) {
            const chosen = new Set(input.selectedGapIds.map((x) => text(x, 80)).filter(Boolean));
            current.gapDiagnosis.items = current.gapDiagnosis.items.map((it) => ({
              ...it,
              selectedForSwarm: chosen.has(it.conceptId),
            }));
          }
          current.gapDiagnosis.updatedAt = nowIso();
        }
        if (input.confirm) {
          const skipSwarmWithUploads =
            current.gapDiagnosis?.useSwarmForGaps === false &&
            keptMaterials(current).some((m) => m.origin === "user_upload" || m.uploaded);
          if (!contract.goal || (!contract.queries.length && !skipSwarmWithUploads))
            throw new ApiFailure(
              "CONTRACT_INCOMPLETE",
              400,
              "确认前至少需要填写「目标」和 1 条检索式。",
            );
          current.contractConfirmed = true;
          current.step = Math.max(current.step, 2) as CurriculumProject["step"];
        }
      });
      if (resolvedSubject && this.onSubjectResolved) {
        await this.onSubjectResolved(accountId, dossierId, resolvedSubject).catch(() => {});
      }
      return { project: this.view(project) };
    });
  }

  // ── 02 材料池 ────────────────────────────────────────────────────────

  async patchMaterial(
    accountId: string,
    dossierId: string,
    materialId: string,
    status: unknown,
    idempotencyKey?: string,
  ): Promise<{ project: CurriculumPublicView }> {
    return this.idempotent(
      accountId,
      dossierId,
      `material:${materialId}`,
      idempotencyKey,
      async () => {
        const project = await this.store.mutate(accountId, dossierId, (current) => {
          const material = current.materials.find(
            (item) => item.id === materialId,
          );
          if (!material)
            throw new ApiFailure("MATERIAL_NOT_FOUND", 404, "材料不存在。");
          if (!["kept", "dropped", "need_upload"].includes(text(status, 20)))
            throw new ApiFailure(
              "BAD_STATUS",
              400,
              "status 只能是 kept / dropped / need_upload。",
            );
          const next = text(status, 20) as MaterialStatus;
          if (
            next === "kept" &&
            material.needsUpload &&
            !material.uploaded &&
            !material.url
          )
            throw new ApiFailure(
              "NEEDS_UPLOAD",
              400,
              "该教材没有可读链接，请先导入本地文件再保留。",
            );
          material.status = next;
        });
        return { project: this.view(project) };
      },
    );
  }

  async uploadMaterial(
    accountId: string,
    dossierId: string,
    input: UploadMaterialInput,
    idempotencyKey?: string,
  ): Promise<UploadMaterialResult> {
    return this.idempotent(
      accountId,
      dossierId,
      "material-upload",
      idempotencyKey,
      async () => {
        await this.store.read(accountId, dossierId);
        const filename = text(input.filename, 200) || "upload.txt";
        const extension = (filename.match(/\.[^.]+$/) ?? [""])[0].toLowerCase();
        if (!(SUPPORTED_UPLOAD_EXTENSIONS as readonly string[]).includes(extension))
          throw new ApiFailure(
            "BAD_FILE_TYPE",
            400,
            `暂不支持该文件格式（支持 ${SUPPORTED_UPLOAD_EXTENSIONS.join(" / ")}）。`,
          );
        let content = "";
        let note = "";
        let chunkKind: MaterialsIntakeKind = "text";
        if (extension === ".pdf") {
          chunkKind = "pdf";
          const raw = text(input.base64, 40 * 1024 * 1024).replace(
            /^data:[^,]+,/,
            "",
          );
          if (!raw)
            throw new ApiFailure("EMPTY_FILE", 400, "PDF 内容为空。");
          const buffer = Buffer.from(raw, "base64");
          if (!buffer.subarray(0, 5).toString("latin1").startsWith("%PDF-"))
            throw new ApiFailure("NOT_PDF", 400, "文件不是有效的 PDF。");
          const extracted = extractPdfText(buffer);
          content = extracted.text;
          if (content.length < 200 || extracted.quality < 0.6)
            throw new ApiFailure(
              "PDF_TEXT_UNREADABLE",
              422,
              `未能从该 PDF 中提取到可读正文（提取 ${
                content.length
              } 字符，可读率 ${(extracted.quality * 100).toFixed(
                0,
              )}%）。可能是扫描件或使用了自定义字体编码，请导出为 TXT/MD 后再导入。`,
            );
          note = `PDF 正文提取 ${content.length} 字符`;
        } else {
          content = typeof input.text === "string" ? input.text : "";
          if (!content.trim())
            throw new ApiFailure("EMPTY_FILE", 400, "文件内容为空。");
          chunkKind =
            extension === ".md" || extension === ".markdown"
              ? "markdown"
              : extension === ".txt"
                ? "text"
                : "code";
          note = `${chunkKind === "code" ? `代码(${extension.slice(1)})` : "文本"} ${content.length} 字符`;
        }
        const excerpt = content.slice(0, MAX_MATERIAL_EXCERPT);
        const contentHash = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
        const chunks = chunkMaterialContent(content, chunkKind, filename);
        const materialId = text(input.materialId, 40);
        const bundleSourceId = materialId || `src-${contentHash}`;
        await this.store.writeSourceChunks(accountId, dossierId, bundleSourceId, chunks);
        const result = await this.store.mutateWithResult(
          accountId,
          dossierId,
          (current) => {
            const target = materialId
              ? current.materials.find((item) => item.id === materialId)
              : null;
            if (materialId && !target)
              throw new ApiFailure(
                "MATERIAL_NOT_FOUND",
                404,
                "要挂接的材料条目不存在。",
              );
            const record: MaterialItem =
              target ??
              ({
                id: `U${String(
                  current.materials.filter((item) => item.uploaded || item.origin === "user_upload").length + 1,
                ).padStart(2, "0")}`,
                type: chunkKind === "code" ? "github" : "corpus",
                title: filename,
                source: "用户本地导入",
                url: "",
                needsUpload: false,
                status: "kept",
                reason: "",
              } satisfies MaterialItem);
            Object.assign(record, {
              excerpt,
              excerptChars: excerpt.length,
              totalChars: content.length,
              fileName: filename,
              uploaded: true,
              needsUpload: false,
              status: "kept",
              origin: "user_upload",
              bundleSourceId,
              chunkCount: chunks.length,
              contentHash,
              uploadNote: `${note} · ${chunks.length} 片`,
              uploadedAt: nowIso(),
            } satisfies Partial<MaterialItem>);
            if (!target) current.materials.unshift(record);
            return {
              id: record.id,
              note: `${note} · ${chunks.length} 片`,
              chars: content.length,
              truncated: content.length > excerpt.length,
              chunkCount: chunks.length,
            };
          },
        );
        return { upload: result.result, project: this.view(result.project) };
      },
    );
  }

  async ingestSource(
    accountId: string,
    dossierId: string,
    input: { kind?: unknown; url?: unknown; text?: unknown; title?: unknown },
    idempotencyKey?: string,
  ): Promise<{
    source: { id: string; title: string; kind: "url" | "note"; chars: number; chunkCount: number };
    project: CurriculumPublicView;
  }> {
    return this.idempotent(accountId, dossierId, "material-ingest", idempotencyKey, async () => {
      await this.store.read(accountId, dossierId);
      const kind = input.kind === "url" ? "url" : input.kind === "note" ? "note" : null;
      if (!kind)
        throw new ApiFailure("INVALID_INPUT", 400, "kind 必须是 url 或 note。");
      let title = text(input.title, 200);
      let content = "";
      let sourceUrl = "";
      if (kind === "url") {
        const rawUrl = text(input.url, 2_000);
        if (!rawUrl) throw new ApiFailure("INVALID_INPUT", 400, "请提供公开网页地址。");
        const fetched = await fetchSafePublicUrl(rawUrl);
        content = fetched.text;
        sourceUrl = fetched.finalUrl;
        if (!title) title = fetched.title || fetched.finalUrl;
      } else {
        content = typeof input.text === "string" ? input.text.trim() : "";
        if (!content) throw new ApiFailure("EMPTY_FILE", 400, "笔记内容不能为空。");
        if (!title) title = content.split(/\r?\n/)[0].slice(0, 48) || "用户粘贴笔记";
      }
      const excerpt = content.slice(0, MAX_MATERIAL_EXCERPT);
      const contentHash = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
      const bundleSourceId = `src-${contentHash}`;
      const chunks = chunkMaterialContent(content, kind, title);
      await this.store.writeSourceChunks(accountId, dossierId, bundleSourceId, chunks);
      const out = await this.store.mutateWithResult(accountId, dossierId, (current) => {
        const id = `U${String(
          current.materials.filter((item) => item.uploaded || item.origin === "user_upload").length + 1,
        ).padStart(2, "0")}`;
        const record: MaterialItem = {
          id,
          type: "corpus",
          title,
          source: kind === "url" ? "用户投放网页" : "用户粘贴笔记",
          url: sourceUrl,
          needsUpload: false,
          status: "kept",
          reason: kind === "url" ? "用户在 01 咨询投放的网页资料" : "用户在 01 咨询粘贴的零散笔记",
          excerpt,
          excerptChars: excerpt.length,
          totalChars: content.length,
          fileName: title,
          uploaded: true,
          origin: "user_upload",
          bundleSourceId,
          chunkCount: chunks.length,
          contentHash,
          uploadNote: `${kind === "url" ? "网页" : "笔记"} ${content.length} 字符 · ${chunks.length} 片`,
          uploadedAt: nowIso(),
        };
        current.materials.unshift(record);
        return {
          id,
          title,
          kind,
          chars: content.length,
          chunkCount: chunks.length,
        };
      });
      return { source: out.result, project: this.view(out.project) };
    });
  }

  async analyzeMaterials(
    accountId: string,
    dossierId: string,
    input: { goal?: unknown } = {},
    idempotencyKey?: string,
  ): Promise<{
    conceptGraph: NonNullable<CurriculumProject["conceptGraph"]>;
    gapDiagnosis: NonNullable<CurriculumProject["gapDiagnosis"]>;
    reply: string;
    project: CurriculumPublicView;
  }> {
    return this.idempotent(accountId, dossierId, "material-analyze", idempotencyKey, async () => {
      const base = await this.store.read(accountId, dossierId);
      const goal = text(input.goal, 600) || base.searchContract.goal || "";
      const graph = await analyzeUploadedMaterials({
        store: this.store,
        models: this.models,
        accountId,
        dossierId,
        project: base,
        goal,
      });
      const hidden = graph.hiddenPrerequisites;
      const items = hidden.map((hp) => ({
        conceptId: hp.conceptId,
        name: hp.name,
        level: "unverified" as const,
        reason: hp.evidence[0] || `支撑 ${hp.requiredBy.slice(0, 2).join("、")}`,
        selectedForSwarm: true,
      }));
      const topNames = hidden.slice(0, 4).map((h) => `「${h.name}」`).join("、");
      const firstTarget = hidden[0]?.name || graph.concepts[0]?.name || "核心概念";
      const openingReply = hidden.length
        ? `我已经把你扔进来的 ${graph.sourceIds.length} 份资料拆解完了，识别出 ${graph.concepts.length} 个核心概念和 ${hidden.length} 项「材料默认你懂但未解释的前置概念」（例如 ${topNames}）。接下来我们用 5–8 个具体小问题快速定位你的真实起点。\n\n先聊第 1 题（答不上也没关系）：你最终最想用这些资料做到什么程度？另外，看到资料里提到的「${firstTarget}」，你脑中第一反应是什么？`
        : `我已经把你投放的 ${graph.sourceIds.length} 份资料拆解完毕，共梳理出 ${graph.concepts.length} 个核心概念。接下来我们通过几轮简短对话确认你的现有基础和最终目标，再决定要不要额外补材料。\n\n你最希望学完这些资料后能够独立完成什么？`;
      const options = [
        "完全零基础，想从头搞懂并能独立应用",
        `大致听过「${firstTarget.slice(0, 10)}」但不会实战`,
        "能看懂基础部分，想补齐关键前置漏洞",
      ];
      let resolvedSubject = "";
      const project = await this.store.mutate(accountId, dossierId, (current) => {
        const nextVersion = (current.conceptGraph?.version ?? 0) + 1;
        current.conceptGraph = { ...graph, version: nextVersion };
        current.gapDiagnosis = {
          graphVersion: nextVersion,
          rounds: 0,
          active: true,
          completed: false,
          goal: goal || current.searchContract.goal || "",
          items,
          useSwarmForGaps: true,
          updatedAt: nowIso(),
        };
        if (goal && !current.searchContract.goal) current.searchContract.goal = goal;
        if (isPlaceholderSubject(current.subject)) {
          const cand =
            graph.targetCompetencies[0]?.description?.slice(0, 16) ||
            graph.concepts[0]?.name?.slice(0, 16) ||
            "";
          if (cand) {
            current.subject = cand;
            resolvedSubject = cand;
          }
        }
        current.clarify.ready = false;
        current.clarify.messages.push({
          role: "assistant",
          content: openingReply,
          at: nowIso(),
          options,
        });
        current.updatedAt = nowIso();
      });
      if (resolvedSubject && this.onSubjectResolved) {
        await this.onSubjectResolved(accountId, dossierId, resolvedSubject).catch(() => {});
      }
      return {
        conceptGraph: project.conceptGraph!,
        gapDiagnosis: project.gapDiagnosis!,
        reply: openingReply,
        project: this.view(project),
      };
    });
  }

  // ── 03 制图与微课规划 ────────────────────────────────────────────────

  async buildMap(
    accountId: string,
    dossierId: string,
    input: { confirmReset?: boolean } = {},
    idempotencyKey?: string,
  ): Promise<{ project: CurriculumPublicView }> {
    return this.idempotent(accountId, dossierId, "map", idempotencyKey, async () => {
      const base = await this.store.read(accountId, dossierId);
      const kept = keptMaterials(base);
      if (!kept.length)
        throw new ApiFailure(
          "NO_KEPT_MATERIALS",
          400,
          "材料池中没有「保留」状态的材料，请先保留或导入至少 1 份材料。",
        );
      if (hasLearningProgress(base) && !input.confirmReset)
        throw new ApiFailure(
          "MAP_RESET_CONFIRM_REQUIRED",
          409,
          "这门课已有学习进度。重建技能地图会重置现有地图、单元、伴学对话与试卷（检查点、侧写和已上传材料保留），请确认后重试。",
          {
            requiresConfirm: true,
            willReset: ["map", "nodes", "tutor", "exams"],
          },
        );
      const mapProfile = ensureLearnerProfile(base);
      const userUploads = kept.filter((m) => m.origin === "user_upload" || m.uploaded);
      const gapItems = (base.gapDiagnosis?.items ?? []).filter(
        (it) => it.level === "missing" || it.level === "shaky",
      );
      const fusedGapMode = gapItems.length > 0 || (userUploads.length > 0 && kept.some((m) => m.origin === "gap_swarm"));
      const gapContext = fusedGapMode
        ? `\n【非标杂料 + GAP 零断层缝合要求】\n` +
          `- 已诊断出需先补的前置 GAP：${gapItems.map((it) => `${it.name}(${it.level}: ${it.reason})`).join("；") || "（按前置材料补齐）"}\n` +
          `- 请先排 1–3 个 kind="prerequisite" 的前置补基单元（优先绑定 [GAP补基] 材料），再排 3–6 个 kind="core" 的核心单元（总计可 4–9 个单元），每个 core 单元必须绑定至少 1 份 [用户原材] 材料并注明 originalMaterialIds。\n` +
          (base.conceptGraph
            ? `- 概念依赖摘要：目标能力=${base.conceptGraph.targetCompetencies.map((t) => t.description).join(" / ")}；关键依赖边=${base.conceptGraph.dependencyEdges.slice(0, 12).map((e) => `${e.from}->${e.to}`).join(", ")}\n`
            : "")
        : "";
      const result = await this.models.callLLM<Record<string, unknown>>(accountId, {
        system: fusedGapMode
          ? `${MAP_SYSTEM}\n注意：本次为杂料补基缝合模式，允许输出 4–9 个单元；每个节点请额外提供 "kind":"prerequisite"|"core"、"conceptIds":[]、"originalMaterialIds":[]，确保全部 prerequisite 单元排在依赖它的 core 单元之前。`
          : MAP_SYSTEM,
        json: true,
        temperature: 0.3,
        maxTokens: 4_200,
        purpose: "skill-map",
        messages: [
          {
            role: "user",
            content: `学习主题：${base.subject}\n学习者画像（单元起点与坡度必须匹配；摸底为「不会」的先修要在 U1 补上）：\n${intakeBrief(base.intake)}\n认知画像与教学约束（起点与目标贴合认知边界）：\n${buildTeachingBrief(mapProfile, "map")}${gapContext}\n检索契约：${JSON.stringify(
              base.searchContract,
            )}\n\n名校大纲：\n${
              base.syllabi
                .map(
                  (syllabus) =>
                    `- [${syllabus.id}] ${syllabus.university}《${syllabus.course}》模块：${syllabus.modules.join(
                      " / ",
                    )}`,
                )
                .join("\n") || "（无）"
            }\n\n保留材料池：\n${kept
              .map((material) => {
                const tag =
                  material.origin === "user_upload" || material.uploaded
                    ? "[用户原材] "
                    : material.origin === "gap_swarm"
                      ? "[GAP补基] "
                      : "";
                return `${tag}${materialBrief(material, 600)}`;
              })
              .join("\n")}`,
          },
        ],
      });
      return this.applyMap(accountId, dossierId, base, result.content, fusedGapMode);
    });
  }

  private async applyMap(
    accountId: string,
    dossierId: string,
    base: CurriculumProject,
    content: Record<string, unknown>,
    fusedGapMode = false,
  ): Promise<{ project: CurriculumPublicView }> {
    const kept = keptMaterials(base);
    const keptIds = new Set(kept.map((material) => material.id));
    const userUploadIds = kept
      .filter((m) => m.origin === "user_upload" || m.uploaded)
      .map((m) => m.id);
    const userUploadSet = new Set(userUploadIds);
    const maxNodes = fusedGapMode ? 9 : 6;
    const raw = (Array.isArray(content.nodes) ? content.nodes : []).slice(0, maxNodes);
    if (raw.length < 4)
      throw new ApiFailure(
        "MAP_TOO_SMALL",
        502,
        `模型只给出了 ${raw.length} 个单元（需要至少 4 个），请重试。`,
      );
    const orderedRaw = fusedGapMode
      ? [
          ...raw.filter((e) => isRecord(e) && e.kind === "prerequisite"),
          ...raw.filter((e) => !isRecord(e) || e.kind !== "prerequisite"),
        ]
      : raw;
    const nodes: CurriculumNode[] = orderedRaw.map((entry, index) => {
      const item = isRecord(entry) ? entry : {};
      const id = `U${index + 1}`;
      const earlier = new Set(
        Array.from({ length: index }, (_, offset) => `U${offset + 1}`),
      );
      const kind: "prerequisite" | "core" | undefined = fusedGapMode
        ? item.kind === "prerequisite"
          ? "prerequisite"
          : "core"
        : undefined;
      const bound = stringList(item.boundMaterials, 6, 8).filter((materialId) =>
        keptIds.has(materialId),
      );
      if (fusedGapMode && kind === "core" && userUploadIds.length > 0 && !bound.some((mid) => userUploadSet.has(mid))) {
        bound.unshift(userUploadIds[0]);
      }
      const scopes: Record<string, string> = {};
      if (isRecord(item.materialScopes)) {
        for (const materialId of bound) {
          const scope = text(item.materialScopes[materialId], 80);
          if (scope) scopes[materialId] = scope;
        }
      }
      const rawPrerequisites = stringList(item.prerequisites, 5, 4);
      const prerequisites = rawPrerequisites.filter((candidate) =>
        earlier.has(candidate),
      );
      if (index > 0 && !rawPrerequisites.some((candidate) => earlier.has(candidate)))
        prerequisites.push(`U${index}`);
      const originalMaterialIds = fusedGapMode
        ? stringList(item.originalMaterialIds, 6, 8).filter((mid) => userUploadSet.has(mid))
        : [];
      if (fusedGapMode && kind === "core" && !originalMaterialIds.length) {
        for (const mid of bound) {
          if (userUploadSet.has(mid)) originalMaterialIds.push(mid);
        }
      }
      return {
        id,
        title: text(item.title, 120),
        summary: text(item.summary, 600),
        prerequisites,
        boundMaterials: bound,
        materialScopes: scopes,
        objectives: stringList(item.objectives, 6, 240),
        status: index === 0 ? "learning" : "locked",
        lessons: [],
        lessonPlan: null,
        masteredAt: null,
        mastery: {
          policy: "dual_gate",
          phase: "learning",
          teachbackPassed: false,
          practicalPassed: false,
          weakConceptIds: [],
        },
        ...(kind ? { kind } : {}),
        ...(stringList(item.conceptIds, 12, 80).length ? { conceptIds: stringList(item.conceptIds, 12, 80) } : {}),
        ...(originalMaterialIds.length ? { originalMaterialIds } : {}),
      } satisfies CurriculumNode;
    });
    assertAcyclic(nodes);
    const map = {
      title: text(content.title, 120) || `${base.subject} · 专属技能地图`,
      rationale: text(content.rationale, 600),
      at: nowIso(),
    };
    const project = await this.store.mutate(accountId, dossierId, (current) => {
      if (current.revision !== base.revision)
        throw new ApiFailure(
          "CURRICULUM_REVISION_CONFLICT",
          409,
          "生成地图期间课程正文已更新，请重试。",
        );
      current.map = map;
      current.nodes = nodes;
      current.tutor = {};
      current.exams = {};
      current.step = Math.max(current.step, 3) as CurriculumProject["step"];
    });
    return { project: this.view(project) };
  }

  async planLessons(
    accountId: string,
    dossierId: string,
    nodeId: string,
    idempotencyKey?: string,
  ): Promise<{ project: CurriculumPublicView }> {
    return this.idempotent(
      accountId,
      dossierId,
      `plan:${nodeId}`,
      idempotencyKey,
      async () => {
        const base = await this.store.read(accountId, dossierId);
        const node = findNode(base, nodeId);
        assertUnlocked(node);
        const existingIds = new Set(base.materials.map((material) => material.id));
        const missing = (node.boundMaterials ?? []).filter(
          (materialId) => !existingIds.has(materialId),
        );
        if (missing.length)
          throw new ApiFailure(
            "BOUND_MATERIAL_MISSING",
            409,
            `单元绑定的材料不存在：${missing.join("、")}。请重新生成地图或补回材料。`,
          );
        const { bound, uploads } = boundMaterials(base, node);
        const profile = ensureLearnerProfile(base);
        const basePlanAt = node.lessonPlan?.at ?? "";
        const result = await this.models.callLLM<Record<string, unknown>>(accountId, {
          system: PLAN_SYSTEM,
          json: true,
          temperature: 0.3,
          maxTokens: 5_200,
          purpose: `plan-lessons:${node.id}`,
          messages: [
            {
              role: "user",
              content: `学习主题：${base.subject}\n学习者基础：${
                base.searchContract.background || "未说明"
              }\n校准难度档：${DIFF_LABELS[profile.calibratedDifficulty] || profile.calibratedDifficulty}\n${buildTeachingBrief(profile, "plan")}\n${
                base.intake ? `开课访谈画像（微课坡度与先修补课必须对齐）：\n${intakeBrief(base.intake)}\n` : ""
              }${
                profile.recurringBlindSpots.length ? `近期高频卡点：${profile.recurringBlindSpots.slice(-6).join("、")}\n` : ""
              }约束：${base.searchContract.constraints || "未说明"}\n单元 ${
                node.id
              }《${node.title}》：${node.summary}\n单元目标：\n${node.objectives
                .map((objective, index) => `${index + 1}. ${objective}`)
                .join("\n")}\n\n绑定材料：\n${
                bound
                  .map((material) => materialBrief(material, 1_500))
                  .join("\n") || "（无）"
              }\n其他用户书摘：\n${
                uploads
                  .map((material) => materialBrief(material, 600))
                  .join("\n") || "（无）"
              }`,
            },
          ],
        });
        const lessonsRaw = Array.isArray(result.content.lessons)
          ? result.content.lessons
          : [];
        if (lessonsRaw.length < 12)
          throw new ApiFailure(
            "PLAN_INCOMPLETE",
            502,
            `模型只规划了 ${lessonsRaw.length} 节（需要 12 节），请重试。`,
          );
        const project = await this.store.mutate(accountId, dossierId, (current) => {
          const target = findNode(current, nodeId);
          if ((target.lessonPlan?.at ?? "") !== basePlanAt)
            throw new ApiFailure(
              "CURRICULUM_REVISION_CONFLICT",
              409,
              "生成规划期间该单元的课表已更新，请重试。",
            );
          const previous = new Map(
            (target.lessons ?? []).map((lesson) => [lesson.no, lesson]),
          );
          target.lessons = lessonsRaw.slice(0, 12).map((entry, index) => {
            const item = isRecord(entry) ? entry : {};
            const no = String(index + 1).padStart(2, "0");
            const keep = previous.get(no);
            const title = text(item.title, 160);
            const points = stringList(item.points, 6, 200);
            const requirement = text(item.requirement, 1_200);
            const conceptIds = stringList(item.conceptIds, 16, 80);
            const visualBlueprint = normalizeVisualBlueprint(
              item.visualBlueprint,
              `${nodeId}-${no}`,
            );
            const fingerprint = buildLessonFingerprint(current, target, {
              no,
              title,
              requirement,
              visualBlueprint,
            });
            const legacyReuse = keep?.requirement === requirement;
            const reuse =
              keep?.gen?.status === "succeeded" &&
              (keep.generationFingerprint
                ? keep.generationFingerprint === fingerprint
                : legacyReuse);
            return {
              no,
              title,
              points,
              anchor: text(item.anchor, 300),
              requirement,
              conceptIds,
              visualBlueprint,
              generationFingerprint: fingerprint,
              gen: reuse ? keep!.gen : { status: "idle" },
              classroom: reuse ? keep!.classroom : null,
              quality: reuse ? keep!.quality ?? null : null,
              progress: reuse ? keep!.progress : { page: 0, seen: [] },
            } satisfies NodeLesson;
          });
          target.lessonPlan = { at: nowIso() };
          current.step = 4;
        });
        return { project: this.view(project) };
      },
    );
  }

  /**
   * 播放进度：只按当前课节的场景范围合并 page/seen，迟到或越界页码不写坏记录。
   * 与 demo 的 PUT L/progress 行为一致，不触发任何模型调用。
   */
  async saveLessonProgress(
    accountId: string,
    dossierId: string,
    nodeId: string,
    lessonIdx: number,
    input: { page?: unknown; seen?: unknown },
    idempotencyKey?: string,
  ): Promise<{ progress: LessonProgress; project: CurriculumPublicView }> {
    return this.idempotent(
      accountId,
      dossierId,
      `lesson-progress:${nodeId}:${lessonIdx}`,
      idempotencyKey,
      async () => {
        const result = await this.store.mutateWithResult(
          accountId,
          dossierId,
          (current) => {
            const lesson = findLesson(current, nodeId, lessonIdx);
            const total = lesson.classroom?.scenes?.length ?? 0;
            const page = Math.max(
              0,
              Math.min(
                Math.max(0, total - 1),
                Math.round(Number(input.page) || 0),
              ),
            );
            const seen = new Set<number>(
              [
                ...(lesson.progress?.seen ?? []),
                ...(Array.isArray(input.seen) ? input.seen : []),
                page,
              ]
                .map(Number)
                .filter(
                  (value) =>
                    Number.isInteger(value) &&
                    value >= 0 &&
                    value < Math.max(total, 1),
                ),
            );
            lesson.progress = {
              page,
              seen: [...seen].sort((left, right) => left - right),
              at: nowIso(),
            };
            return lesson.progress;
          },
        );
        return {
          progress: result.result,
          project: this.view(result.project),
        };
      },
    );
  }

  // ── 04 伴学 ──────────────────────────────────────────────────────────

  async tutor(
    accountId: string,
    dossierId: string,
    nodeId: string,
    input: TutorInput,
    options?: { onStream?: (event: TutorStreamEvent) => void; signal?: AbortSignal },
  ): Promise<TutorResult> {
    const opId = text(input.opId, 120);
    return this.idempotent(
      accountId,
      dossierId,
      `tutor:${nodeId}`,
      opId,
      async () => {
        if (opId) {
          const replayed = await this.replayTutor(accountId, dossierId, nodeId, opId);
          if (replayed) return replayed;
        }
        const base = await this.store.read(accountId, dossierId);
        const node = findNode(base, nodeId);
        assertUnlocked(node);
        const message = text(input.message, 4_000);
        if (!message)
          throw new ApiFailure("EMPTY_MESSAGE", 400, "请输入问题。");
        const profile = ensureLearnerProfile(base);
        const rawMode = text(input.mode, 20);
        const rawPersona = text(input.persona, 20) as PreferredStyle;
        const requestedThreadId = text(input.threadId, 80);
        const { threads: baseThreads, active: baseActive } = ensureNodeTutorThreads(base, node.id);
        const chosenBaseThread =
          (requestedThreadId ? baseThreads.find((th) => th.id === requestedThreadId) : null) ??
          baseActive;
        const activeThreadId =
          chosenBaseThread?.id || `th-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
        const nodeTurns = chosenBaseThread?.turns ?? [];
        const sig = classifyUserTurn(message, lastAssistantContent(nodeTurns));
        const observed = observeTurn(profile, node.id, sig, nowIso());
        const { bound, uploads } = boundMaterials(base, node);
        const lessonNo = input.lessonNo
          ? String(text(input.lessonNo, 8)).padStart(2, "0")
          : "";
        const slidePage =
          input.slidePage !== null &&
          input.slidePage !== undefined &&
          Number.isInteger(Number(input.slidePage))
            ? Number(input.slidePage)
            : null;
        const selectedQuote = text(input.selectedQuote, 400);
        const boardContext = text(input.boardContext, 1_200);
        const lesson = lessonNo
          ? (node.lessons ?? []).find((item) => item.no === lessonNo) ?? null
          : null;
        const lens = lensSpecOf(base);
        const teaching = planTeaching({
          sig,
          hintLevel: observed.hintLevel,
          mastery: observed.mastery,
          priorLevel: profile.priorLevel,
          behavior: observed.behavior,
          override: {
            ...(TUTOR_PERSONAS[rawPersona] ? { persona: rawPersona } : {}),
            ...(rawMode && rawMode in TUTOR_MODES ? { mode: rawMode } : {}),
            ...(input.forceWhiteboard === true ? { forceWhiteboard: true } : {}),
          },
          hasHistory: nodeTurns.length > 0,
          anatomyCount: (base.anatomies?.[node.id] ?? []).length,
          gameCount: (base.games?.[node.id] ?? []).length,
          concept: (selectedQuote || lesson?.title || node.title).slice(0, 80),
        });
        const mode = teaching.mode in TUTOR_MODES ? teaching.mode : "read";
        const personaKey: PreferredStyle = TUTOR_PERSONAS[teaching.persona] ? teaching.persona : "platonic";
        const persona = TUTOR_PERSONAS[personaKey];
        const system = `你是 ReinLab 的 DeepTutor 伴学导师，陪学习者学习「${base.subject}」单元 ${node.id}《${node.title}》。
${lens.professorRule}
${persona.rule}

${directorPromptBlock(teaching)}

当前学习者动态侧写（Hermes 后台持续提炼，务必据此校准深浅与直觉通道，绝不讲超纲废话）：
- 基础：${profile.priorSummary || base.searchContract.background || "未说明"}
- 开课访谈：${intakeBrief(base.intake).replace(/\n/g, "；")}
- 深度目标：${profile.targetDepth} · 当前校准难度：${
          DIFF_LABELS[profile.calibratedDifficulty] || profile.calibratedDifficulty
        }
- 认知偏好：${(profile.cognitiveStyle ?? []).join("、") || "（持续观察中）"}
- 已掌握概念：${profile.masteredConcepts.slice(-8).join("、") || "（暂无）"}
- 近期卡点：${profile.recurringBlindSpots.slice(-6).join("、") || "（暂无）"}
${(profile.recentInsights ?? []).length ? `- 近期关键突破：${profile.recentInsights!.slice(-3).join("；")}` : ""}
${profile.profilerNote ? `- 后台侧写建议：${profile.profilerNote}` : ""}

${buildTeachingBrief(profile, "tutor")}

单元目标：\n${node.objectives
          .map((objective, index) => `${index + 1}. ${objective}`)
          .join("\n")}
${
  lesson
    ? `当前所在微课：第 ${lesson.no} 节《${lesson.title}》${
        slidePage != null ? `第 ${slidePage + 1} 页` : ""
      }，要点：${lesson.points.join("；")}；锚点：${lesson.anchor}`
    : ""
}
${boardContext ? `当前屏幕白板状态（可在此基础上更新重画，也可仅用文字回答）：\n${boardContext}` : ""}
本轮辅助模式：${TUTOR_MODES[mode]}
材料（只能据此和公认学科知识讲解；引用时直接写 \`[M01]\` 这类真实材料编号；未覆盖处明说「通用学科补充」）：
${bound.map((material) => materialBrief(material, 3_000)).join("\n") || "（单元未绑定材料）"}
${
  uploads.length
    ? `用户导入书摘：\n${uploads
        .map((material) => materialBrief(material, 2_000))
        .join("\n")}`
    : ""
}
${(() => {
  const ab = nodeAnchorsBrief(node);
  return ab ? `\n本单元已核验真实原书/代码锚点（可直接引用页码、原文与行号）：\n${ab}` : "";
})()}

排版纪律：
- 数学公式务必使用标准 LaTeX：行内用 \`$...$\`，独立公式用 \`$$...$$\`；
- 代码使用带语言标记的围栏代码块（如 \`\`\`python）；
- 对比信息可用标准 Markdown 表格；小众文字/古文字/音标保持原样 Unicode；
- 不要泄露考核题，也不要替用户完成验收。
${buildWhiteboardPrompt(profile)}
${TUTOR_ACTION_PROMPT}`;
        const history = nodeTurns
          .slice(-12)
          .map((turn) => ({ role: turn.role, content: turn.content }));
        const streamBoardId = `wb-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
        const onStream = options?.onStream;
        let streamedRaw = "";
        let lastProse = "";
        let emittedWbStart = false;
        let lastWbSig = "";
        const handleDelta = onStream
          ? (delta: string) => {
              streamedRaw += delta;
              const snap = extractStreamingWhiteboard(streamedRaw, streamBoardId);
              const cleanProse = stripStreamingActionBlock(snap.prose);
              if (cleanProse !== lastProse) {
                lastProse = cleanProse;
                onStream({ type: "prose", text: cleanProse });
              }
              if (snap.boardStarted && !emittedWbStart) {
                emittedWbStart = true;
                onStream({
                  type: "wb_start",
                  title: snap.spec?.title || "导师正在绘制白板…",
                  reason: snap.spec?.reason || "边讲边画梳理当前概念结构",
                });
              }
              if (snap.spec) {
                const sig = `${snap.spec.title}|${snap.spec.nodes.length}|${snap.spec.edges.length}`;
                if (sig !== lastWbSig) {
                  lastWbSig = sig;
                  onStream({ type: "wb_patch", whiteboard: snap.spec });
                }
              }
            }
          : undefined;
        const result = await this.models.callLLM<unknown>(accountId, {
          system,
          messages: [...history, { role: "user", content: message }],
          temperature: 0.45,
          maxTokens: 1_800,
          preferStrong: true,
          ...(handleDelta ? { onDelta: handleDelta } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
          purpose: `tutor:${node.id}:${personaKey}:${mode}`,
        });
        const rawReply =
          typeof result.content === "string" ? result.content : String(result.content ?? "");
        const at = nowIso();
        const extracted = extractTutorWhiteboard(rawReply, at);
        const actionParsed = extractTutorAction(extracted.reply);
        const reply = actionParsed.reply;
        const action = actionParsed.action;
        if (action && (action.type === "suggest_anatomy" || action.type === "suggest_game") && !teaching.suggest) {
          teaching.suggest = {
            tool: action.type === "suggest_anatomy" ? "anatomy" : "game",
            concept: action.concept || (selectedQuote || lesson?.title || node.title).slice(0, 80),
            reason: action.reason,
          };
        }
        const whiteboard = extracted.whiteboard
          ? { ...extracted.whiteboard, id: streamBoardId }
          : null;
        const citedMaterials = [
          ...new Set(
            (reply.match(/\b[MU]\d{2}\b/g) ?? []).filter((id) =>
              base.materials.some((material) => material.id === id),
            ),
          ),
        ];
        const entry: TranscriptEntry = {
          ...(opId ? { opId } : {}),
          ts: at,
          projectId: dossierId,
          nodeId,
          threadId: activeThreadId,
          lessonNo,
          slidePage,
          persona: personaKey,
          mode,
          selectedQuote: selectedQuote || undefined,
          userMsg: message,
          aiReply: reply,
          citedMaterials,
          ...(whiteboard ? { whiteboard } : {}),
          usage: result.usage,
        };
        // 先落 JSONL：即使随后项目正文回写失败，同一 opId 重试也能据此补齐，不再重复计费。
        await this.store.appendTranscript(accountId, dossierId, entry);
        const applied = await this.store.mutateWithResult(
          accountId,
          dossierId,
          (current) => {
            const target = findNode(current, nodeId);
            assertUnlocked(target);
            const currentProfile = ensureLearnerProfile(current);
            const { threads } = ensureNodeTutorThreads(current, nodeId);
            let thread = threads.find((th) => th.id === activeThreadId) ?? null;
            if (!thread) {
              thread = {
                id: activeThreadId,
                title: tutorThreadTitleFromText(message),
                ...(lessonNo ? { lessonNo } : {}),
                createdAt: at,
                updatedAt: at,
                turns: [],
              };
              threads.unshift(thread);
              if (threads.length > 24) threads.splice(24);
            }
            const log = thread.turns;
            log.push({
              role: "user",
              content: message,
              mode,
              persona: personaKey,
              lessonNo,
              slidePage,
              at,
            } satisfies TutorTurn);
            log.push({
              role: "assistant",
              content: reply,
              mode,
              persona: personaKey,
              lessonNo,
              slidePage,
              citedMaterials,
              ...(whiteboard ? { whiteboard } : {}),
              teaching,
              at,
              usage: result.usage,
            } satisfies TutorTurn);
            if (log.length > 120) log.splice(0, log.length - 120);
            if (!thread.title || thread.title === "新对话") {
              thread.title = tutorThreadTitleFromText(message);
            }
            if (lessonNo && !thread.lessonNo) thread.lessonNo = lessonNo;
            thread.updatedAt = at;
            const idx = threads.indexOf(thread);
            if (idx > 0) {
              threads.splice(idx, 1);
              threads.unshift(thread);
            }
            current.activeTutorThread ??= {};
            current.activeTutorThread[nodeId] = thread.id;
            current.tutor[nodeId] = thread.turns.slice();
            const behavior: LearningBehavior = observed.behavior;
            behavior.lastTool = whiteboard ? "whiteboard" : "";
            if (whiteboard) behavior.tools.whiteboard.offered += 1;
            if (teaching.suggest) behavior.tools[teaching.suggest.tool].offered += 1;
            currentProfile.behavior = behavior;
            currentProfile.bktMastery = { ...(currentProfile.bktMastery || {}), [nodeId]: observed.mastery };
            currentProfile.hintLevelByNode = { ...(currentProfile.hintLevelByNode || {}), [nodeId]: teaching.hintLevel };
            currentProfile.disciplineLens = {
              id: lens.id,
              label: lens.label,
              shortBadge: lens.shortBadge,
              focus: lens.focus,
            };
            currentProfile.updatedAt = nowIso();
            const userTurns = log.filter((turn) => turn.role === "user").length;
            let autoCheckpoint: Checkpoint | null = null;
            if (userTurns > 0 && userTurns % 3 === 0) {
              const topicHint = lesson
                ? `第 ${lesson.no} 节《${lesson.title}》`
                : target.title;
              autoCheckpoint = pushCheckpoint(current, {
                kind: "auto_tutor",
                nodeId: target.id,
                lessonNo,
                slidePage,
                summary: `在 ${topicHint} 完成第 ${userTurns} 轮「${
                  persona.label
                }」伴学（焦点：${message.replace(/\s+/g, " ").slice(0, 48)}）`,
              });
            }
            return { autoCheckpoint };
          },
        );
        // 异步触发 Hermes 式后台静默侧写（不阻塞当前伴学返回）
        this.profiler?.scheduleDistill(accountId, dossierId);
        return {
          reply,
          mode,
          persona: personaKey,
          citedMaterials,
          whiteboard,
          autoCheckpoint: applied.result.autoCheckpoint,
          usage: result.usage,
          teaching,
          ...(action ? { action } : {}),
          threadId: activeThreadId,
          project: this.view(applied.project),
        };
      },
    );
  }

  /** 在指定单元新建一个干净的伴学会话（自动保留旧会话并无损迁移历史）。 */
  async createTutorThread(
    accountId: string,
    dossierId: string,
    nodeId: string,
    input: { title?: unknown; lessonNo?: unknown } = {},
  ): Promise<{
    thread: TutorThread;
    threads: TutorThread[];
    activeThreadId: string;
    project: CurriculumPublicView;
  }> {
    const title = text(input.title, 60) || "新对话";
    const lessonNo = input.lessonNo ? String(text(input.lessonNo, 8)).padStart(2, "0") : "";
    const at = nowIso();
    const created = await this.store.mutateWithResult(accountId, dossierId, (current) => {
      const target = findNode(current, nodeId);
      assertUnlocked(target);
      const { threads, active } = ensureNodeTutorThreads(current, nodeId);
      if (active && active.turns.length === 0) {
        if (lessonNo && !active.lessonNo) active.lessonNo = lessonNo;
        active.updatedAt = at;
        current.activeTutorThread ??= {};
        current.activeTutorThread[nodeId] = active.id;
        current.tutor[nodeId] = [];
        return active;
      }
      const thread: TutorThread = {
        id: `th-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
        title,
        ...(lessonNo ? { lessonNo } : {}),
        createdAt: at,
        updatedAt: at,
        turns: [],
      };
      threads.unshift(thread);
      if (threads.length > 24) threads.splice(24);
      current.activeTutorThread ??= {};
      current.activeTutorThread[nodeId] = thread.id;
      current.tutor[nodeId] = [];
      return thread;
    });
    const view = this.view(created.project);
    const list = view.tutorThreads?.[nodeId] ?? [created.result];
    return {
      thread: created.result,
      threads: list,
      activeThreadId: created.result.id,
      project: view,
    };
  }

  /** 切换指定单元的当前伴学历史会话，并同步镜像到 project.tutor[nodeId]。 */
  async selectTutorThread(
    accountId: string,
    dossierId: string,
    nodeId: string,
    threadId: string,
  ): Promise<{
    thread: TutorThread;
    threads: TutorThread[];
    activeThreadId: string;
    project: CurriculumPublicView;
  }> {
    const tid = text(threadId, 80);
    if (!tid) throw new ApiFailure("THREAD_NOT_FOUND", 404, "伴学会话不存在。");
    const switched = await this.store.mutateWithResult(accountId, dossierId, (current) => {
      const target = findNode(current, nodeId);
      assertUnlocked(target);
      const { threads } = ensureNodeTutorThreads(current, nodeId);
      const found = threads.find((th) => th.id === tid);
      if (!found) throw new ApiFailure("THREAD_NOT_FOUND", 404, "找不到指定的历史伴学会话。");
      current.activeTutorThread ??= {};
      current.activeTutorThread[nodeId] = found.id;
      current.tutor[nodeId] = found.turns.slice();
      return found;
    });
    const view = this.view(switched.project);
    const list = view.tutorThreads?.[nodeId] ?? [switched.result];
    return {
      thread: switched.result,
      threads: list,
      activeThreadId: switched.result.id,
      project: view,
    };
  }

  // ── 教学导演：学习行为信号与主动开口 ──

  async recordSignals(
    accountId: string,
    dossierId: string,
    events: unknown,
  ): Promise<{ behavior: LearningBehavior | null; accepted: number }> {
    const list = Array.isArray(events) ? events.filter(isRecord).slice(0, 40) : [];
    let accepted = 0;
    const project = await this.store.mutate(accountId, dossierId, (current) => {
      const profile = ensureLearnerProfile(current);
      const log = (current.behaviorLog ??= []);
      for (const raw of list) {
        const kind = text(raw.kind, 30) as BehaviorEvent["kind"];
        const nodeId = text(raw.nodeId, 40);
        if (!BEHAVIOR_KINDS.has(kind) || !nodeId) continue;
        const tool = ["whiteboard", "anatomy", "game"].includes(String(raw.tool))
          ? (raw.tool as BehaviorEvent["tool"])
          : undefined;
        const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : undefined);
        const ev: BehaviorEvent = {
          kind,
          nodeId,
          at: nowIso(),
          ...(raw.lessonNo ? { lessonNo: text(raw.lessonNo, 8) } : {}),
          ...(num(raw.page) !== undefined ? { page: Math.round(num(raw.page)!) } : {}),
          ...(num(raw.sec) !== undefined ? { sec: Math.min(3_600, Math.max(0, num(raw.sec)!)) } : {}),
          ...(tool ? { tool } : {}),
          ...(raw.status === "win" || raw.status === "lose" ? { status: raw.status } : {}),
          ...(num(raw.score) !== undefined ? { score: num(raw.score) } : {}),
          ...(num(raw.maxScore) !== undefined ? { maxScore: num(raw.maxScore) } : {}),
          ...(raw.detail ? { detail: text(raw.detail, 160) } : {}),
        };
        log.push(ev);
        applyBehaviorEvent(profile, ev);
        accepted += 1;
      }
      if (log.length > 300) log.splice(0, log.length - 300);
    });
    return { behavior: project.learnerProfile?.behavior ?? null, accepted };
  }

  async nudge(
    accountId: string,
    dossierId: string,
    nodeId: string,
    input: { lessonNo?: unknown; page?: unknown; dwellSec?: unknown; pageTitle?: unknown },
  ): Promise<{ speak: boolean; text: string; options: string[]; reason: string }> {
    const base = await this.store.read(accountId, dossierId);
    const node = findNode(base, nodeId);
    const lessonNo = input.lessonNo ? String(text(input.lessonNo, 8)).padStart(2, "0") : "";
    const lesson = lessonNo ? (node.lessons ?? []).find((l) => l.no === lessonNo) ?? null : null;
    const profile = ensureLearnerProfile(base);
    const decision = planNudge({
      behavior: behaviorOf(profile, nowIso()),
      dwellSec: Number(input.dwellSec) || 0,
      now: this.now(),
      pageTitle: text(input.pageTitle, 80),
      points: lesson?.points ?? [],
    });
    if (decision.speak) {
      await this.recordSignals(accountId, dossierId, [
        {
          kind: "nudge_shown",
          nodeId,
          lessonNo,
          page: input.page,
          sec: input.dwellSec,
        },
      ]);
    }
    return decision;
  }

  private async replayTutor(
    accountId: string,
    dossierId: string,
    nodeId: string,
    opId: string,
  ): Promise<TutorResult | null> {
    const entries = await this.store.readTranscript(accountId, dossierId);
    const entry = entries.find((item) => item.opId === opId);
    if (!entry) return null;
    const persona = ["platonic", "direct", "drill"].includes(String(entry.persona))
      ? (entry.persona as PreferredStyle)
      : "platonic";
    const mode = typeof entry.mode === "string" ? entry.mode : "read";
    const at = typeof entry.ts === "string" ? entry.ts : nowIso();
    const whiteboard = entry.whiteboard
      ? normalizeWhiteboardSpec(entry.whiteboard, at)
      : null;
    const project = await this.store.mutate(accountId, dossierId, (current) => {
      const target = findNode(current, nodeId);
      const { threads, active } = ensureNodeTutorThreads(current, nodeId);
      const tid = text(entry.threadId, 80) || active?.id || `th-replay-${nodeId}`;
      let thread = threads.find((th) => th.id === tid) ?? null;
      if (!thread) {
        thread = {
          id: tid,
          title: tutorThreadTitleFromText(String(entry.userMsg ?? ""), "历史对话"),
          ...(entry.lessonNo ? { lessonNo: String(entry.lessonNo) } : {}),
          createdAt: at,
          updatedAt: at,
          turns: [],
        };
        threads.unshift(thread);
      }
      const log = thread.turns;
      const already = log.some(
        (turn) => turn.role === "user" && turn.at === at && turn.content === entry.userMsg,
      );
      if (!already) {
        log.push({
          role: "user",
          content: String(entry.userMsg ?? ""),
          mode,
          persona,
          lessonNo: String(entry.lessonNo ?? ""),
          slidePage: entry.slidePage ?? null,
          at,
        } satisfies TutorTurn);
        log.push({
          role: "assistant",
          content: String(entry.aiReply ?? ""),
          mode,
          persona,
          lessonNo: String(entry.lessonNo ?? ""),
          slidePage: entry.slidePage ?? null,
          citedMaterials: Array.isArray(entry.citedMaterials)
            ? entry.citedMaterials.map(String)
            : [],
          ...(whiteboard ? { whiteboard } : {}),
          at,
          usage: (entry.usage as ModelUsage | null) ?? "unknown",
        } satisfies TutorTurn);
        if (log.length > 120) log.splice(0, log.length - 120);
        thread.updatedAt = at;
        current.activeTutorThread ??= {};
        current.activeTutorThread[nodeId] = thread.id;
        current.tutor[nodeId] = thread.turns.slice();
        const profile = ensureLearnerProfile(current);
        profile.updatedAt = nowIso();
      }
      void target;
    });
    return {
      reply: String(entry.aiReply ?? ""),
      mode,
      persona,
      citedMaterials: Array.isArray(entry.citedMaterials)
        ? entry.citedMaterials.map(String)
        : [],
      whiteboard,
      autoCheckpoint: null,
      usage: (entry.usage as ModelUsage | null) ?? "unknown",
      replayed: true,
      project: this.view(project),
    };
  }

  async updateProfile(
    accountId: string,
    dossierId: string,
    input: ProfileInput,
    idempotencyKey?: string,
  ): Promise<{ learnerProfile: LearnerProfile; project: CurriculumPublicView }> {
    return this.idempotent(
      accountId,
      dossierId,
      "profile",
      idempotencyKey,
      async () => {
        const project = await this.store.mutate(accountId, dossierId, (current) => {
          const profile = ensureLearnerProfile(current);
          if (DIFFICULTIES.includes(text(input.calibratedDifficulty, 4) as Difficulty)) {
            profile.calibratedDifficulty = text(
              input.calibratedDifficulty,
              4,
            ) as Difficulty;
            profile.difficultyLocked = true;
          }
          if (input.unlockDifficulty) profile.difficultyLocked = false;
          if (["通识欣赏", "读懂文献", "独立研究"].includes(text(input.targetDepth, 20)))
            profile.targetDepth = text(
              input.targetDepth,
              20,
            ) as LearnerProfile["targetDepth"];
          if (
            ["platonic", "direct", "drill"].includes(text(input.preferredStyle, 20))
          )
            profile.preferredStyle = text(
              input.preferredStyle,
              20,
            ) as PreferredStyle;
          if (typeof input.priorSummary === "string")
            profile.priorSummary = text(input.priorSummary, 400);
          if (typeof input.manualNote === "string")
            profile.manualNote = text(input.manualNote, 400);
          if (typeof input.markMastered === "string" && input.markMastered.trim()) {
            const concept = text(input.markMastered, 120);
            uniqAdd(profile.masteredConcepts, [concept]);
            profile.recurringBlindSpots = profile.recurringBlindSpots.filter(
              (item) => item !== concept,
            );
          }
          if (typeof input.removeMastered === "string")
            profile.masteredConcepts = profile.masteredConcepts.filter(
              (item) => item !== input.removeMastered,
            );
          if (
            typeof input.addBlindSpot === "string" &&
            input.addBlindSpot.trim()
          )
            uniqAdd(profile.recurringBlindSpots, [input.addBlindSpot]);
          if (typeof input.removeBlindSpot === "string")
            profile.recurringBlindSpots = profile.recurringBlindSpots.filter(
              (item) => item !== input.removeBlindSpot,
            );
          if (typeof input.removeCognitiveStyle === "string")
            profile.cognitiveStyle = (profile.cognitiveStyle ?? []).filter(
              (item) => item !== input.removeCognitiveStyle,
            );
          if (typeof input.removeInsight === "string")
            profile.recentInsights = (profile.recentInsights ?? []).filter(
              (item) => item !== input.removeInsight,
            );
          if (input.cognitive !== undefined && input.cognitive !== null) {
            profile.cognitive = mergeCognitivePatch(
              profile.cognitive ??
                inferCognitiveProfile(
                  {
                    subject: current.subject,
                    searchContract: current.searchContract,
                    intake: current.intake,
                    priorLevel: profile.priorLevel,
                    targetDepth: profile.targetDepth,
                  },
                  { legacy: true },
                ),
              input.cognitive,
              { explicit: true },
            );
          }
          profile.updatedAt = nowIso();
        });
        return {
          learnerProfile: ensureLearnerProfile(project),
          project: this.view(project),
        };
      },
    );
  }

  async saveCheckpoint(
    accountId: string,
    dossierId: string,
    input: CheckpointInput,
    idempotencyKey?: string,
  ): Promise<{ checkpoint: Checkpoint; project: CurriculumPublicView }> {
    return this.idempotent(
      accountId,
      dossierId,
      "checkpoint",
      idempotencyKey,
      async () => {
        const result = await this.store.mutateWithResult(
          accountId,
          dossierId,
          (current) => {
            const summary = text(input.summary, 300);
            if (!summary)
              throw new ApiFailure(
                "EMPTY_CHECKPOINT",
                400,
                "检查点摘要不能为空。",
              );
            return pushCheckpoint(current, {
              kind: text(input.kind, 32) || "tutor_insight",
              nodeId: text(input.nodeId, 12),
              lessonNo: text(input.lessonNo, 8),
              slidePage: Number.isInteger(Number(input.slidePage))
                ? Number(input.slidePage)
                : null,
              summary,
              masteredAdd: input.masteredAdd,
              blindSpotAdd: input.blindSpotAdd,
            });
          },
        );
        return {
          checkpoint: result.result,
          project: this.view(result.project),
        };
      },
    );
  }

  async getTranscript(
    accountId: string,
    dossierId: string,
  ): Promise<{
    transcript: {
      count: number;
      entries: TranscriptEntry[];
      file: string;
    };
  }> {
    await this.store.read(accountId, dossierId);
    return {
      transcript: await this.store.readTranscriptMeta(accountId, dossierId),
    };
  }

  // ── 独立监考 ─────────────────────────────────────────────────────────

  async generateExam(
    accountId: string,
    dossierId: string,
    nodeId: string,
    idempotencyKey?: string,
    opts?: { mode?: "full" | "targeted"; patchId?: string; dualGate?: boolean },
  ): Promise<{ exam: PublicCurriculumExamRecord }> {
    const mode: "full" | "targeted" =
      opts?.mode === "targeted" ? "targeted" : "full";
    const patchIdOpt = text(opts?.patchId, 80);
    const operation =
      mode === "targeted"
        ? `exam-generate:${nodeId}:targeted`
        : `exam-generate:${nodeId}`;
    return this.idempotent(accountId, dossierId, operation, idempotencyKey, async () => {
      const base = await this.store.read(accountId, dossierId);
      const node = findNode(base, nodeId);
      assertUnlocked(node);
      // 向后兼容：节点缺失 mastery（旧档案/旧测试手建节点）按 legacy 放行；
      // 只有 dual_gate 节点或显式传入 dualGate:true 才强制先过费曼复述。
      const dualGateRequired =
        node.mastery?.policy === "dual_gate" || opts?.dualGate === true;
      if (dualGateRequired && node.mastery?.teachbackPassed !== true) {
        throw new ApiFailure(
          "TEACHBACK_REQUIRED",
          409,
          "请先通过第一关「费曼复述」再开启闭卷实战考核。",
        );
      }
      const profile = ensureLearnerProfile(base);
      const baseExamId = base.exams[node.id]?.id ?? "";
      const targeted = mode === "targeted";
      const priorExam = base.exams[node.id];
      const lastAttempt = priorExam?.attempts?.slice(-1)[0];

      let targetPatch: RemediationPatch | undefined;
      if (targeted) {
        if (patchIdOpt) {
          targetPatch = (base.patches ?? []).find(
            (item) => item.id === patchIdOpt && item.nodeId === nodeId,
          );
          if (!targetPatch)
            throw new ApiFailure(
              "PATCH_NOT_FOUND",
              404,
              "定向回炉补丁不存在。",
            );
        } else {
          targetPatch = (base.patches ?? [])
            .filter((item) => item.nodeId === nodeId && item.status !== "resolved")
            .slice(-1)[0];
        }
      }

      // 定向复考只重考薄弱点；此前已通过题目作为原证据保留计分。
      let preservedScore = 0;
      let preservedMax = 0;
      if (targeted && priorExam?.mode === "targeted") {
        preservedScore = Math.max(0, Number(priorExam.preservedScore) || 0);
        preservedMax = Math.max(0, Number(priorExam.preservedMax) || 0);
      }
      if (targeted && lastAttempt) {
        for (const item of lastAttempt.results ?? []) {
          const itemMax = Math.max(0, Number(item.max) || 0);
          const itemScore = Math.max(0, Number(item.score) || 0);
          const passedItem =
            item.errorType === "mastered" ||
            (itemMax > 0 && itemScore / itemMax >= PASS_RATIO);
          if (passedItem) {
            preservedScore += itemScore;
            preservedMax += itemMax;
          }
        }
      }

      const weakTargets: string[] = [];
      const addWeak = (items: unknown) => {
        for (const value of stringList(items, 12, 200)) {
          if (!weakTargets.includes(value)) weakTargets.push(value);
        }
      };
      if (targeted) {
        addWeak(targetPatch?.failedConceptIds);
        addWeak(targetPatch?.errorTypes);
        if (targetPatch?.lastFeedback) addWeak([targetPatch.lastFeedback]);
        for (const item of lastAttempt?.results ?? []) {
          const itemMax = Math.max(0, Number(item.max) || 0);
          const itemScore = Math.max(0, Number(item.score) || 0);
          const passedItem =
            item.errorType === "mastered" ||
            (itemMax > 0 && itemScore / itemMax >= PASS_RATIO);
          if (!passedItem) {
            addWeak(item.weakPoints);
            if (item.prescription) addWeak([item.prescription]);
          }
        }
        addWeak(node.mastery?.weakConceptIds);
        if (!weakTargets.length) addWeak(node.conceptIds);
        if (!weakTargets.length) {
          addWeak(node.objectives);
          addWeak([node.title]);
        }
      }

      const system = targeted
        ? `${EXAM_SYSTEM}

【定向复考模式（覆盖上面的“恰好 3 道”限制）】
- 本次是不过关后的定向复考：只针对给定薄弱点出 1–2 道新题，严禁照抄上次原题，必须换数据或换情境，但考核同一薄弱概念/边界。
- 每题仍给透明 rubric（合计 10 分）与仅供判分的 referenceAnswer，只输出 JSON。`
        : EXAM_SYSTEM;
      const userContent = targeted
        ? `${examContext(base, node)}

【定向复考】请只针对以下薄弱点出 1–2 道换数据/换情境的新题，帮助学习者验证补洞是否真正生效：
- 补洞卡失败概念：${(targetPatch?.failedConceptIds ?? []).join("、") || "（见薄弱点）"}
- 上次薄弱点：${weakTargets.join("、") || "（薄弱点）"}
- 已通过并保留的原题证据得分：${preservedScore}/${preservedMax}（定向复考将按原权重与本卷新题合算）`
        : examContext(base, node);
      const result = await this.models.callLLM<Record<string, unknown>>(accountId, {
        system,
        json: true,
        temperature: 0.35,
        maxTokens: 3_600,
        purpose: `exam-generate:${node.id}`,
        messages: [{ role: "user", content: userContent }],
      });
      const maxQuestions = targeted ? 2 : 3;
      const minQuestions = targeted ? 1 : 3;
      const questions: CurriculumExamQuestion[] = (
        Array.isArray(result.content.questions) ? result.content.questions : []
      )
        .slice(0, maxQuestions)
        .map((entry, index) => {
          const item = isRecord(entry) ? entry : {};
          const rubric = (Array.isArray(item.rubric) ? item.rubric : [])
            .slice(0, 6)
            .map((criterion) => {
              const rule = isRecord(criterion) ? criterion : {};
              return {
                criterion: text(rule.criterion, 400),
                points: Math.max(0, Math.round(Number(rule.points) || 0)),
              };
            })
            .filter((rule) => rule.criterion && rule.points > 0);
          const archetype = ARCHETYPES.includes(
            text(item.archetype, 40) as (typeof ARCHETYPES)[number],
          )
            ? (text(item.archetype, 40) as CurriculumExamQuestion["archetype"])
            : ARCHETYPES[index] ?? "applied_synthesis";
          const difficulty = DIFFICULTIES.includes(
            text(item.difficultyTag, 4) as Difficulty,
          )
            ? (text(item.difficultyTag, 4) as Difficulty)
            : profile.calibratedDifficulty;
          return {
            id: `Q${index + 1}`,
            archetype,
            sourceOrigin: text(item.sourceOrigin, 180),
            difficultyTag: difficulty,
            prompt: text(item.prompt, 3_000),
            objectiveRefs: (Array.isArray(item.objectiveRefs)
              ? item.objectiveRefs
              : []
            )
              .map(Number)
              .filter(Number.isFinite)
              .slice(0, 5),
            materialRefs: stringList(item.materialRefs, 5, 8),
            rubric,
            max: rubric.reduce((sum, rule) => sum + rule.points, 0),
            referenceAnswer: text(item.referenceAnswer, 3_000),
          };
        })
        .filter((question) => question.prompt && question.rubric.length);
      if (questions.length < minQuestions)
        throw new ApiFailure(
          "EXAM_INCOMPLETE",
          502,
          targeted
            ? `考官只给出 ${questions.length} 道有效定向复考题（需要 1–2 道），请重试。`
            : `考官只给出 ${questions.length} 道有效题目（需要 3 道），请重试。`,
        );
      const exam = await this.store.mutateWithResult(
        accountId,
        dossierId,
        (current) => {
          const target = findNode(current, nodeId);
          assertUnlocked(target);
          const latest = current.exams[node.id];
          if ((latest?.id ?? "") !== baseExamId)
            throw new ApiFailure(
              "EXAM_STALE",
              409,
              "生成试卷期间已产生新试卷，请刷新后重试。",
            );
          const record: CurriculumExamRecord = {
            id: `E${Date.now().toString(36)}`,
            at: nowIso(),
            calibratedDifficulty: profile.calibratedDifficulty,
            calibrationNote:
              text(result.content.calibrationNote, 240) ||
              `已按学习者侧写（${profile.calibratedDifficulty} · ${profile.targetDepth}）校准命题`,
            questions,
            attempts: latest?.attempts ?? [],
            mode,
            ...(targeted
              ? {
                  preservedScore,
                  preservedMax,
                  ...(targetPatch ? { patchId: targetPatch.id } : {}),
                }
              : {}),
          };
          // 只要节点有 mastery（或显式 dualGate）开考即进入 exam_active 闭卷隔离；
          // 无 mastery 的 legacy 旧节点/旧测试不强加闭卷副作用。
          if (target.mastery || opts?.dualGate === true) {
            const mastery = ensureNodeMastery(
              target,
              opts?.dualGate === true
                ? "dual_gate"
                : (target.mastery?.policy ?? "legacy"),
            );
            if (opts?.dualGate === true) mastery.policy = "dual_gate";
            mastery.phase = "exam_active";
            mastery.closedBookExamId = record.id;
            mastery.updatedAt = nowIso();
          }
          current.exams[node.id] = record;
          return record;
        },
      );
      return { exam: publicExam(exam.result)! };
    });
  }

  async submitExam(
    accountId: string,
    dossierId: string,
    nodeId: string,
    answers: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<{
    result: ExamSubmitResult;
    project: CurriculumPublicView;
    mastery?: MasteryState;
    patch?: RemediationPatch;
  }> {
    return this.idempotent(
      accountId,
      dossierId,
      `exam-submit:${nodeId}`,
      idempotencyKey,
      async () => {
        const base = await this.store.read(accountId, dossierId);
        const node = findNode(base, nodeId);
        assertUnlocked(node);
        const exam = base.exams[node.id];
        if (!exam)
          throw new ApiFailure("NO_EXAM", 400, "请先生成验收卷。");
        const answerMap = isRecord(answers) ? answers : {};
        const submitted = exam.questions.map((question) => ({
          id: question.id,
          answer: text(answerMap[question.id], 8_000),
        }));
        const sheet = exam.questions
          .map(
            (question, index) =>
              `### ${question.id}（满分 ${question.max} · ${
                question.archetype || "综合"
              } · ${question.sourceOrigin || ""}）\n题目：${question.prompt}\n评分细则：\n${question.rubric
                .map(
                  (rule, ruleIndex) =>
                    `  ${ruleIndex + 1}. [${rule.points} 分] ${rule.criterion}`,
                )
                .join("\n")}\n参考答案要点（仅供判分）：${
                question.referenceAnswer
              }\n学习者作答：\n${submitted[index].answer || "（空白，未作答）"}`,
          )
          .join("\n\n");
        const result = await this.models.callLLM<Record<string, unknown>>(accountId, {
          system: GRADE_SYSTEM,
          json: true,
          temperature: 0,
          maxTokens: 3_600,
          purpose: `exam-grade:${node.id}`,
          messages: [
            {
              role: "user",
              content: `${examContext(base, node)}\n\n${sheet}`,
            },
          ],
        });
        const byId = new Map(
          (Array.isArray(result.content.results) ? result.content.results : [])
            .filter(isRecord)
            .map((item) => [text(item.id, 4), item]),
        );
        // 确定性计分：只信任每条细则上限内的整数分，空白作答强制 0。
        const graded = exam.questions.map((question, index) => {
          const grade = byId.get(question.id) ?? {};
          const provided = Array.isArray(grade.criteria) ? grade.criteria : [];
          const criteria = question.rubric.map((rule, ruleIndex) => {
            const entry = isRecord(provided[ruleIndex]) ? provided[ruleIndex] : {};
            const awarded = submitted[index].answer
              ? Math.min(
                  rule.points,
                  Math.max(0, Math.round(Number(entry.awarded) || 0)),
                )
              : 0;
            return {
              criterion: rule.criterion,
              awarded,
              max: rule.points,
              comment: text(entry.comment, 400),
            };
          });
          const score = criteria.reduce((sum, item) => sum + item.awarded, 0);
          const errorType = !submitted[index].answer
            ? "incomplete"
            : ERROR_TYPES.has(text(grade.errorType, 30))
              ? (text(grade.errorType, 30) as CurriculumExamAttempt["results"][number]["errorType"])
              : score >= question.max * 0.8
                ? "mastered"
                : "concept_gap";
          const prescription = text(grade.prescription, 500) || text(grade.review, 500);
          return {
            id: question.id,
            score,
            max: question.max,
            errorType,
            criteria,
            comment:
              text(grade.comment, 800) ||
              (byId.has(question.id) ? "" : "考官未返回该题评语，按 0 分计"),
            nudge: text(grade.nudge, 500),
            weakPoints: stringList(grade.weakPoints, 6, 200),
            prescription,
            review: text(grade.review, 500) || prescription,
          };
        });
        // 定向复考按原权重合算：保留已通过题目的原证据得分，不能拿局部满分冒充整卷满分。
        const gradedTotal = graded.reduce((sum, item) => sum + item.score, 0);
        const gradedMax = graded.reduce((sum, item) => sum + item.max, 0);
        const preservedScore = Math.max(0, Number(exam.preservedScore) || 0);
        const preservedMax = Math.max(0, Number(exam.preservedMax) || 0);
        const total = preservedScore + gradedTotal;
        const max = preservedMax + gradedMax;
        const ratio = max ? total / max : 0;
        const passed = max > 0 && ratio >= PASS_RATIO;
        const attempt: CurriculumExamAttempt = {
          at: nowIso(),
          examId: exam.id,
          answers: submitted,
          results: graded,
          total,
          max,
          ratio: Math.round(ratio * 1_000) / 1_000,
          passed,
          threshold: PASS_RATIO,
        };
        const dualGateNode = node.mastery?.policy === "dual_gate";
        let failurePatch: RemediationPatch | undefined;
        if (dualGateNode && !passed) {
          const failedConceptIds: string[] = [];
          const addConcept = (items: unknown) => {
            for (const value of stringList(items, 12, 200)) {
              if (!failedConceptIds.includes(value))
                failedConceptIds.push(value);
            }
          };
          const activePatch = (base.patches ?? []).find(
            (item) =>
              item.nodeId === nodeId &&
              item.id === (exam.patchId ?? node.mastery?.activePatchId),
          );
          addConcept(activePatch?.failedConceptIds);
          for (const item of graded) {
            const itemPassed =
              item.errorType === "mastered" ||
              (item.max > 0 && item.score / item.max >= PASS_RATIO);
            if (!itemPassed) {
              addConcept(item.weakPoints);
              if (item.prescription) addConcept([item.prescription]);
            }
          }
          addConcept(node.mastery?.weakConceptIds);
          if (!failedConceptIds.length) addConcept(node.conceptIds);
          if (!failedConceptIds.length) addConcept(node.objectives);
          const errorTypes: string[] = [];
          const addError = (value: string) => {
            if (value && !errorTypes.includes(value)) errorTypes.push(value);
          };
          for (const item of graded) {
            if (item.errorType && item.errorType !== "mastered")
              addError(item.errorType);
          }
          for (const value of activePatch?.errorTypes ?? []) addError(value);
          if (!errorTypes.length) addError("concept_gap");
          const weakPoints = [
            ...new Set(graded.flatMap((item) => item.weakPoints)),
          ].slice(0, 12);
          failurePatch = await createRemediationPatch({
            models: this.models,
            accountId,
            project: base,
            node,
            source: "practical",
            failedConceptIds: failedConceptIds.length
              ? failedConceptIds
              : weakPoints,
            errorTypes,
            weakPoints: weakPoints.length ? weakPoints : failedConceptIds,
          });
        }
        const applied = await this.store.mutateWithResult(
          accountId,
          dossierId,
          (current) => {
            const target = findNode(current, nodeId);
            assertUnlocked(target);
            const liveExam = current.exams[node.id];
            if (!liveExam || liveExam.id !== exam.id)
              throw new ApiFailure(
                "EXAM_STALE",
                409,
                "提交期间试卷已更新，请重新拆封后再答。",
              );
            liveExam.attempts.push(attempt);
            const profile = ensureLearnerProfile(current);
            {
              const prevP = masteryOf(profile.bktMastery, target.id);
              profile.bktMastery = {
                ...(profile.bktMastery || {}),
                [target.id]: Math.min(0.99, Math.max(0.05, prevP * 0.4 + ratio * 0.6)),
              };
            }
            const allWeak = graded.flatMap((item) => item.weakPoints).slice(0, 6);
            const masteredAdd = passed
              ? [
                  target.title,
                  ...target.objectives
                    .slice(0, 2)
                    .map((objective) => objective.slice(0, 42)),
                ]
              : [];
            pushCheckpoint(current, {
              kind: "exam",
              nodeId: target.id,
              summary: `${target.id} 独立验收得分 ${total}/${max}（${Math.round(
                ratio * 100,
              )}% · ${passed ? "通过" : "待补强"}）`,
              masteredAdd,
              blindSpotAdd: passed ? [] : allWeak,
            });
            // 自适应升档只调 calibratedDifficulty；cognitive.tier 是认知边界，绝不被升档改写。
            if (!profile.difficultyLocked) {
              if (
                passed &&
                ratio >= 0.92 &&
                profile.calibratedDifficulty === "L1"
              )
                profile.calibratedDifficulty = "L2";
              else if (
                passed &&
                ratio >= 0.92 &&
                profile.calibratedDifficulty === "L2" &&
                profile.targetDepth === "独立研究"
              )
                profile.calibratedDifficulty = "L3";
              else if (
                !passed &&
                ratio < 0.45 &&
                profile.calibratedDifficulty === "L3"
              )
                profile.calibratedDifficulty = "L2";
            }
            let unlocked: string | null = null;
            let resultPatch: RemediationPatch | undefined;
            let masteryOut: MasteryState | undefined;
            const isDualGate = target.mastery?.policy === "dual_gate";
            if (isDualGate) {
              const mastery = ensureNodeMastery(target, "dual_gate");
              masteryOut = mastery;
              if (passed) {
                const outcome = commitMasteryAndUnlock(
                  current,
                  target,
                  true,
                  false,
                );
                unlocked = outcome.unlocked;
                masteryOut = target.mastery ?? mastery;
                if (!outcome.mastered) {
                  masteryOut.phase = masteryOut.teachbackPassed
                    ? "exam_ready"
                    : "teachback";
                  delete masteryOut.closedBookExamId;
                  masteryOut.updatedAt = nowIso();
                }
                let patchToResolve = (current.patches ?? []).find(
                  (item) =>
                    item.nodeId === nodeId &&
                    item.id === (liveExam.patchId ?? masteryOut!.activePatchId),
                );
                if (!patchToResolve) {
                  patchToResolve = (current.patches ?? [])
                    .filter(
                      (item) =>
                        item.nodeId === nodeId && item.status !== "resolved",
                    )
                    .slice(-1)[0];
                }
                if (patchToResolve) {
                  patchToResolve.status = "resolved";
                  patchToResolve.resolvedAt = nowIso();
                  if (masteryOut.activePatchId === patchToResolve.id)
                    delete masteryOut.activePatchId;
                  resultPatch = patchToResolve;
                }
              } else {
                const patch = failurePatch!;
                commitMasteryAndUnlock(current, target, false, false);
                masteryOut = target.mastery ?? mastery;
                masteryOut.phase = "remediation";
                masteryOut.practicalPassed = false;
                masteryOut.weakConceptIds = [...patch.failedConceptIds];
                masteryOut.activePatchId = patch.id;
                masteryOut.updatedAt = nowIso();
                delete masteryOut.closedBookExamId;
                current.patches = [...(current.patches ?? []), patch];
                resultPatch = patch;
              }
            } else {
              const outcome = commitMasteryAndUnlock(
                current,
                target,
                passed,
                false,
              );
              unlocked = outcome.unlocked;
              if (target.mastery) {
                masteryOut = target.mastery;
                delete masteryOut.closedBookExamId;
                if (!passed && masteryOut.phase === "exam_active")
                  masteryOut.phase = "exam_ready";
                if (!passed) masteryOut.updatedAt = nowIso();
                if (passed && masteryOut.activePatchId) {
                  const patchToResolve = (current.patches ?? []).find(
                    (item) =>
                      item.id === masteryOut!.activePatchId &&
                      item.nodeId === nodeId,
                  );
                  if (patchToResolve) {
                    patchToResolve.status = "resolved";
                    patchToResolve.resolvedAt = nowIso();
                    delete masteryOut.activePatchId;
                    resultPatch = patchToResolve;
                  }
                }
              }
            }
            liveExam.unlocked = unlocked;
            liveExam.nodeStatus = target.status;
            return {
              ...attempt,
              unlocked,
              nodeStatus: target.status,
              ...(masteryOut ? { mastery: masteryOut } : {}),
              ...(resultPatch ? { patch: resultPatch } : {}),
            } satisfies Omit<ExamSubmitResult, "project">;
          },
        );
        // 考卷交卷后强制触发一次 Hermes 后台侧写，同步考场薄弱点与认知建议
        this.profiler?.scheduleDistill(accountId, dossierId, { force: true });
        const view = this.view(applied.project);
        return {
          result: { ...applied.result, project: view },
          project: view,
          ...(applied.result.mastery
            ? { mastery: applied.result.mastery }
            : {}),
          ...(applied.result.patch ? { patch: applied.result.patch } : {}),
        };
      },
    );
  }

  /** 退出闭卷考核状态：恢复 exam_ready 并清空 closedBookExamId。 */
  async abandonExam(
    accountId: string,
    dossierId: string,
    nodeId: string,
  ): Promise<{ mastery: MasteryState | null; project: CurriculumPublicView }> {
    const applied = await this.store.mutateWithResult(
      accountId,
      dossierId,
      (current) => {
        const target = findNode(current, nodeId);
        if (!target.mastery)
          return { mastery: null as MasteryState | null };
        const mastery = ensureNodeMastery(target);
        mastery.phase = "exam_ready";
        delete mastery.closedBookExamId;
        mastery.updatedAt = nowIso();
        return { mastery };
      },
    );
    return {
      mastery: applied.result.mastery,
      project: this.view(applied.project),
    };
  }

  /** 导入/前台只读辅助：按节点取公开试卷。 */
  getPublicExam(
    project: CurriculumProject,
    nodeId: string,
  ): PublicCurriculumExamRecord | null {
    return publicExam(project.exams[nodeId]);
  }

  /** 旧的 demo 视图辅助：把 syllabi 映射成公开结构（不新增字段）。 */
  publicSyllabi(project: CurriculumProject): SyllabusEntry[] {
    return project.syllabi;
  }
}

export function createCurriculumLearning(
  options: CurriculumLearningOptions,
): CurriculumLearningService {
  return new CurriculumLearningService(options);
}

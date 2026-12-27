/**
 * 学科自动教授魂（Discipline Lens）+ Hermes 式后台静默侧写器（Background Profiler）。
 *
 * 1) 学科教授魂：根据课程主题与单元目标自动识别学科维度，将对应领域的教授思维习惯
 *    注入伴学系统提示（零额外按钮负担；与「柏拉图/直给/压测」+「L1/L2/L3」正交叠加）。
 * 2) Hermes 式后台侧写：借鉴 Hermes Agent 的 USER.md / MEMORY.md + 后台反思蒸馏闭环，
 *    每次伴学或交卷后异步轻量化提炼「认知偏好 / 顽固盲区 / 已稳固概念 / 近期突破 / 一句话总评」，
 *    落盘进 learnerProfile 并在「侧写」弹窗中全透明展示与允许用户手动删改。
 */
import type { ModelService } from "./models";
import type { CurriculumStore } from "./store";
import { toPublicView } from "./store";
import {
  ensureLearnerProfile,
  isRecord,
  nowIso,
  stringList,
  text,
  type CurriculumProject,
  type CurriculumPublicView,
  type DisciplineLens,
  type DisciplineLensId,
  type LearnerProfile,
} from "./types";
import { intakeBrief } from "./learning";
import { buildTeachingBrief, mergeCognitivePatch } from "./cognitive";

export interface DisciplineLensSpec extends DisciplineLens {
  professorRule: string;
  anatomyMetaphorHint: string;
}

const LENS_SPECS: Record<DisciplineLensId, DisciplineLensSpec> = {
  math_formal: {
    id: "math_formal",
    label: "数学 · 反例猎手",
    shortBadge: "数学魂",
    focus: "前提边界、量词顺序与极端反例检验",
    professorRule:
      "【学科教授魂 · 数学/形式化】讲解定理或定义时，第一时间盯紧前提条件与量词顺序；善用退化边界或经典反例（如 0、∞、空集、不可测集、交换极限/量词）戳穿似是而非的直觉，再落回严谨记号。",
    anatomyMetaphorHint:
      "精密黄铜/玻璃实验台仪器（如刻度滑轨、概率落球/分布仪、极限夹逼标尺、滤网分选台），用机械刻度与指针实时反映参数变化与边界断裂。",
  },
  cs_systems: {
    id: "cs_systems",
    label: "计算机 · 状态机架构",
    shortBadge: "系统魂",
    focus: "状态转移、边界竞态、时序异常与实证代码",
    professorRule:
      "【学科教授魂 · 计算机/系统】把抽象协议或算法落成明确的状态机、数据流与不变量；追问时优先抛工程边界条件（网络分区、宕机重连、竞态、复杂度拐点或最小反例输入），避免空谈概念名词。",
    anatomyMetaphorHint:
      "透明剖面工程控制台 / 机械中继器（如带状态指示灯、脉冲导轨、日志槽位卡匣、断路拨杆与时钟指针的桌面实验机），拨动开关可观察信号脉冲、故障隔离与提交门槛。",
  },
  life_natural: {
    id: "life_natural",
    label: "自然科学 · 机理对照",
    shortBadge: "机理魂",
    focus: "分子/物理因果链、正负反馈与突变对照",
    professorRule:
      "【学科教授魂 · 生命/自然科学】讲清从分子/物理实体到宏观现象的因果链与正负反馈开关；习惯用「敲除/突变体/单变量干预」对照实验来检验学生是否真正理解机制，而不是死背名词。",
    anatomyMetaphorHint:
      "桌面生物/物理精密剖面实验装置（如双阀锁钥操纵台、配体插槽、浓度旋钮、流体/信号导管与转录速率表盘），旋动浓度/温度开关即可直观看到构象卡合与速率指针联动。",
  },
  humanities_lang: {
    id: "humanities_lang",
    label: "人文语言 · 语料训诂",
    shortBadge: "语料魂",
    focus: "原始语料、形态/结构对照与历史语境",
    professorRule:
      "【学科教授魂 · 人文/古文字/语言学】紧扣原始语料、转写记号、形态词缀或原典文本证据；通过跨语言/跨时代结构对照揭示错位与演变逻辑，保留原样 Unicode 符号与变音符，绝不套用现代常识臆测。",
    anatomyMetaphorHint:
      "桌面机械排字/词素对齐器（如刻有原始字符与词缀槽位的金属滑块轨道、体貌切换拨杆、机械连杆指示器），切换语法体貌或角色拨杆即可看到对齐连杆实时翻转。",
  },
  social_econ: {
    id: "social_econ",
    label: "社科经管 · 激励传导",
    shortBadge: "传导魂",
    focus: "代理人激励、传导路径、反馈环与失灵边界",
    professorRule:
      "【学科教授魂 · 社科/经济学】把宏微观现象拆回参与人的激励约束、价格/利率传导链与正负反馈环；善用反事实推演与极端政策失灵边界（如流动性陷阱、信息不对称）检验直觉。",
    anatomyMetaphorHint:
      "桌面液压/气压传导实验台（类似菲利普斯货币机械仪：政策利率主阀、预期压力表、汇率溢流管、零下限止挡销），调节阀门即可看到压力传导、正负反馈与触底卡死状态。",
  },
  general: {
    id: "general",
    label: "通识 · 第一性原理",
    shortBadge: "通识魂",
    focus: "核心定义、典型反例与跨场景迁移",
    professorRule:
      "【学科教授魂 · 跨学科导师】先抓概念的第一性原理与核心矛盾，再用一个具体可验证的例子或反例落地，绝不堆砌空泛术语。",
    anatomyMetaphorHint:
      "桌面精密演示实验机（带输入旋钮、透明传动结构、状态指针表盘与实时读数铭牌），让抽象因果变成可亲手拨动的机械联动。",
  },
};

export function inferDisciplineLens(
  subject: string,
  extraText = "",
): DisciplineLensSpec {
  const hay = `${subject} ${extraText}`.toLowerCase();
  if (
    /苏美尔|楔形文字|拉丁语|古希腊|甲骨|语言学|语文学|历史|哲学|文学|考古|艺术史|美学|sumerian|cuneiform|linguistics|ergative|philology|history|philosophy/.test(
      hay,
    )
  ) {
    return LENS_SPECS.humanities_lang;
  }
  if (
    /分布式|raft|paxos|操作系统|编译|数据库|计算机|算法|数据结构|网络协议|深度学习|神经网络|transformer|体系结构|gpu|linux|rust|kernel|distributed|consensus|compiler|system/.test(
      hay,
    )
  ) {
    return LENS_SPECS.cs_systems;
  }
  if (
    /生物|细胞|基因|分子|操纵子|crispr|蛋白|神经科学|免疫|医学|生理|化学|有机化学|热力学|量子|物理|电磁|optics|biology|operon|genetics|chemistry|physics|quantum/.test(
      hay,
    )
  ) {
    return LENS_SPECS.life_natural;
  }
  if (
    /经济|金融|货币|财政|宏观|微观|博弈|法学|社会学|政治|市场|通胀|is-lm|macro|micro|economics|monetary|finance|game theory/.test(
      hay,
    )
  ) {
    return LENS_SPECS.social_econ;
  }
  if (
    /数学|数论|概率|统计|测度|代数|微积分|实分析|复分析|拓扑|几何|逻辑|证明|线性代数|微分方程|math|number theory|probability|measure|calculus|algebra|topology|proof/.test(
      hay,
    )
  ) {
    return LENS_SPECS.math_formal;
  }
  return LENS_SPECS.general;
}

export function lensSpecOf(project: Pick<CurriculumProject, "subject" | "nodes" | "learnerProfile">): DisciplineLensSpec {
  const savedId = project.learnerProfile?.disciplineLens?.id;
  if (savedId && savedId in LENS_SPECS) return LENS_SPECS[savedId];
  const extra = (project.nodes ?? [])
    .slice(0, 3)
    .map((n) => `${n.title} ${n.summary}`)
    .join(" ");
  return inferDisciplineLens(project.subject || "", extra);
}

const PROFILER_SYSTEM = `你是 ReinLab 的 Hermes 式后台学习者侧写蒸馏器（Background Cognitive Profiler）。
你的任务是静默阅读学习者最近的伴学原对话、检查点与历史考卷错因，提炼出**高密度、长期复用**的学习者认知侧写增量，供后续伴学导师与考官精准适配（但绝不泄露对话原文）。
认知上限纪律：所有侧写建议都必须落在当前学习者的认知层级与数学/符号上限之内；若认知画像已确认（confirmed=true），只能在既有认知边界内补充观察，绝不覆盖或改写其 tier / mathCeiling / explanationStyle。

输出严格 JSON（仅保留有真实证据支持的条目，宁缺毋滥，严禁编造）：
{
  "cognitiveStyleAdd": ["1~2条极短认知偏好标签，如「偏爱图示/板书优先」「喜欢边界反例检验」「擅长代码类比」"],
  "masteredAdd": ["学习者在对话/考卷中明确表现出已真正吃透的概念（<=16字）"],
  "blindSpotAdd": ["反复卡壳或存在误解的概念盲区（<=20字）"],
  "blindSpotResolved": ["已有历史盲区中，本轮已确认攻克可移出的原字符串"],
  "recentInsight": "一句话记录最近一次关键顿悟或思维突破（<=48字，无则空字符串）",
  "profilerNote": "一句话动态总评当前学习状态与下阶段讲解策略建议（<=72字）",
  "cognitivePatch": null
}
其中 cognitivePatch 可选，仅在发现明确认知阶段证据时给 {"tier":"...","learningGoal":"","knownConceptIds":[],"analogyDomains":[]}；若侧写中已标明 confirmed=true，严禁改写其 tier / mathCeiling / explanationStyle，宁可不返回该字段。`;

function uniqMerge(base: string[], add: string[], cap: number): string[] {
  const out = [...base];
  const seen = new Set(out);
  for (const item of add) {
    const clean = text(item, 80);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  if (out.length > cap) out.splice(0, out.length - cap);
  return out;
}

export interface BackgroundProfiler {
  distillNow: (
    accountId: string,
    dossierId: string,
    options?: { force?: boolean },
  ) => Promise<{
    updated: boolean;
    reason?: string;
    learnerProfile: LearnerProfile;
    project: CurriculumPublicView;
  }>;
  scheduleDistill: (
    accountId: string,
    dossierId: string,
    options?: { force?: boolean },
  ) => void;
}

export function createBackgroundProfiler(deps: {
  store: CurriculumStore;
  models: ModelService;
}): BackgroundProfiler {
  const inflight = new Set<string>();

  const distillNow: BackgroundProfiler["distillNow"] = async (
    accountId,
    dossierId,
    options,
  ) => {
    const base = await deps.store.read(accountId, dossierId);
    const lens = lensSpecOf(base);
    const transcript = await deps.store.readTranscript(accountId, dossierId);
    const currentProfile = ensureLearnerProfile(base);
    const prevCount = Number(currentProfile.distilledTurnCount ?? 0);
    const turnCount = transcript.length;

    // 非强制模式下：至少有 1 条对话且距离上次蒸馏新增 >= 2 条（或首次有对话）才蒸馏
    if (!options?.force) {
      if (turnCount === 0) {
        return {
          updated: false,
          reason: "no_transcript",
          learnerProfile: currentProfile,
          project: toPublicView(base),
        };
      }
      if (prevCount > 0 && turnCount - prevCount < 2) {
        return {
          updated: false,
          reason: "cadence_skip",
          learnerProfile: currentProfile,
          project: toPublicView(base),
        };
      }
    }

    const recentTurns = transcript.slice(-8);
    const examWeak: string[] = [];
    for (const exam of Object.values(base.exams ?? {})) {
      const last = exam?.attempts?.[exam.attempts.length - 1];
      if (!last) continue;
      for (const r of last.results ?? []) {
        for (const w of r.weakPoints ?? []) examWeak.push(w);
      }
    }

    const b = currentProfile.behavior;
    const behaviorLines = b
      ? [
          `- 连续卡住：${b.confusionStreak} 轮 · 连续接住：${b.takeUpStreak} 轮 · 要直接答案：${b.giveUpCount} 次`,
          `- 实战闯关：${b.games.win} 胜 ${b.games.lose} 负${b.games.lastViolation ? `（最近违例：${b.games.lastViolation}）` : ""}`,
          `- 工具偏好：白板(推${b.tools.whiteboard.offered}/用${b.tools.whiteboard.accepted}/帮上忙${b.tools.whiteboard.helped})、原理机(推${b.tools.anatomy.offered}/用${b.tools.anatomy.accepted}/跳${b.tools.anatomy.declined})、闯关(推${b.tools.game.offered}/用${b.tools.game.accepted}/跳${b.tools.game.declined})`,
          b.dwellHotspots.length
            ? `- 停留最久页面：${b.dwellHotspots.slice(0, 3).map((h) => `${h.nodeId}第${h.lessonNo}节P${h.page + 1}(${Math.round(h.sec / 60)}m)`).join("、")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n")
      : "";

    const cognitiveBrief = buildTeachingBrief(currentProfile, "tutor");
    const userPrompt = `学科：${base.subject}（学科教授魂：${lens.label}）
现有侧写：
- 难度档：${currentProfile.calibratedDifficulty} · 目标：${currentProfile.targetDepth}
- 基础：${currentProfile.priorSummary || "未填"}
- 认知层级：${currentProfile.cognitive?.tier || "undergrad"}（confirmed=${
      currentProfile.cognitive?.confirmed ? "true" : "false"
    }；${currentProfile.cognitive?.confirmed ? "已由用户确认，严禁改写 tier / mathCeiling / explanationStyle" : "尚未确认，可仅根据明确证据补充"}）
${cognitiveBrief}
- 认知上限声明：以上「认知画像与教学约束」是本次侧写不可逾越的表达上限；若 confirmed=true，绝不能在 cognitivePatch 中覆盖 tier / mathCeiling / explanationStyle。
${base.intake ? `- 开课访谈画像：${intakeBrief(base.intake).replace(/\n/g, "；")}` : ""}
- 已有认知偏好：${(currentProfile.cognitiveStyle ?? []).join("、") || "（暂无）"}
- 已有已掌握：${currentProfile.masteredConcepts.slice(-10).join("、") || "（暂无）"}
- 已有盲区：${currentProfile.recurringBlindSpots.slice(-10).join("、") || "（暂无）"}
- 近期考试薄弱点：${[...new Set(examWeak)].slice(0, 8).join("、") || "（暂无）"}
${behaviorLines ? `\n学习行为数据：\n${behaviorLines}` : ""}

最近 ${recentTurns.length} 轮伴学记录：
${
  recentTurns.length
    ? recentTurns
        .map(
          (t, i) =>
            `[${i + 1}] (${t.nodeId || ""}) 问：${text(t.userMsg, 200)}\n    答：${text(t.aiReply, 240)}`,
        )
        .join("\n")
    : "（暂无伴学记录，请根据基础背景与考试薄弱点做初始侧写）"
}`;

    const llmRes = await deps.models.callLLM<Record<string, unknown>>(accountId, {
      system: PROFILER_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
      json: true,
      temperature: 0.25,
      maxTokens: 700,
      preferStrong: false,
      purpose: `hermes-profiler:${dossierId.slice(0, 8)}`,
    });

    const out = isRecord(llmRes.content) ? llmRes.content : {};
    const styleAdd = stringList(out.cognitiveStyleAdd, 3, 40);
    const masteredAdd = stringList(out.masteredAdd, 4, 48);
    const blindAdd = stringList(out.blindSpotAdd, 4, 60);
    const resolved = new Set(stringList(out.blindSpotResolved, 6, 60));
    const insight = text(out.recentInsight, 120);
    const note = text(out.profilerNote, 180);
    const at = nowIso();

    const saved = await deps.store.mutate(accountId, dossierId, (current) => {
      const lp = ensureLearnerProfile(current);
      lp.disciplineLens = {
        id: lens.id,
        label: lens.label,
        shortBadge: lens.shortBadge,
        focus: lens.focus,
      };
      lp.cognitiveStyle = uniqMerge(lp.cognitiveStyle ?? [], styleAdd, 8);
      lp.masteredConcepts = uniqMerge(lp.masteredConcepts, masteredAdd, 24);
      const clearedSet = new Set([...resolved, ...masteredAdd]);
      const keptBlind = lp.recurringBlindSpots.filter((item) => !clearedSet.has(item));
      lp.recurringBlindSpots = uniqMerge(keptBlind, blindAdd, 24);
      if (insight) {
        lp.recentInsights = uniqMerge(lp.recentInsights ?? [], [insight], 8);
      }
      if (note) lp.profilerNote = note;
      const cognitivePatch = isRecord(out.cognitivePatch)
        ? out.cognitivePatch
        : isRecord(out.cognitive)
          ? out.cognitive
          : null;
      if (cognitivePatch) {
        lp.cognitive = mergeCognitivePatch(
          lp.cognitive ??
            (ensureLearnerProfile(current).cognitive as NonNullable<
              LearnerProfile["cognitive"]
            >),
          cognitivePatch,
          { explicit: false },
        );
      }
      lp.lastDistilledAt = at;
      lp.distilledTurnCount = turnCount;
      lp.updatedAt = at;
    });

    return {
      updated: true,
      learnerProfile: ensureLearnerProfile(saved),
      project: toPublicView(saved),
    };
  };

  const scheduleDistill: BackgroundProfiler["scheduleDistill"] = (
    accountId,
    dossierId,
    options,
  ) => {
    const key = `${accountId}:${dossierId}`;
    if (inflight.has(key)) return;
    inflight.add(key);
    void distillNow(accountId, dossierId, options)
      .catch(() => {
        /* 后台静默侧写失败绝不影响主对话链路 */
      })
      .finally(() => {
        inflight.delete(key);
      });
  };

  return { distillNow, scheduleDistill };
}

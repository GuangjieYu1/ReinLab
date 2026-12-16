/**
 * 教学导演（Teaching Director）：感知学习行为 → 决定本轮教法。
 *
 * 纯函数，不读盘、不调模型。每轮伴学先 observe（评估学习者对上一轮的回应），
 * 再 plan（选人格/模式/提示级别/语气/白板倾向/是否推荐原理机或闯关）。
 * 只记录学习行为，不推断性格。
 */
import { masteryOf, updateBkt } from "./scaffolding";
import type {
  BehaviorEvent,
  BehaviorTool,
  LearnerProfile,
  LearningBehavior,
  PreferredStyle,
  TeachingNote,
  TutorTurn,
} from "./types";

export interface TurnSignals {
  confusion: boolean;
  giveUp: boolean;
  /** 用户实质性接住了导师上一轮的追问。 */
  takeUp: boolean;
  /** 只说「懂了/好的」之类，未给出证据。 */
  claimOnly: boolean;
  /** 追问「为什么/那如果/证明」等深挖信号。 */
  curious: boolean;
  /** 问题带参数联动/因果语气，适合原理机。 */
  causal: boolean;
  chars: number;
}

const CONFUSION_RE =
  /(不懂|没懂|不明白|没明白|看不懂|听不懂|还是不|没看懂|啥意思|什么意思|太难了|好难|晕了|不会|不太理解|理解不了|搞不清|一头雾水|confus|[?？]{2,})/i;
const GIVEUP_RE = /(算了|直接(告诉|给)我|给我答案|不想想了|跳过|直接讲)/;
const CLAIM_RE = /^(好的?|嗯+|懂了|明白了?|理解了|知道了|ok|okay|got it|可以|行)[。.!！~～]*$/i;
const CURIOUS_RE = /(为什么|为啥|那如果|假如|证明|严格|反例|边界|推广|本质|更深)/;
const CAUSAL_RE =
  /((变大|变小|增加|减少|提高|降低|调高|调低|升高|下降)|会怎样|会怎么样|影响|随着|关系|联动|传导|如果.{0,12}(那么|会))/;

const plainLen = (s: string) => s.replace(/\s+/g, "").length;

export function classifyUserTurn(message: string, prevAssistant: string): TurnSignals {
  const msg = String(message || "").replace(/（当前正在看第[^）]*）/g, "").trim();
  const chars = plainLen(msg);
  const confusion = CONFUSION_RE.test(msg);
  const giveUp = GIVEUP_RE.test(msg);
  const claimOnly = !confusion && CLAIM_RE.test(msg);
  const tail = String(prevAssistant || "").trim().slice(-160);
  const tutorAsked = /[?？]\s*$|[?？][^?？]{0,30}$/.test(tail);
  const takeUp = tutorAsked && !confusion && !giveUp && !claimOnly && chars >= 8;
  return {
    confusion,
    giveUp,
    takeUp,
    claimOnly,
    curious: !confusion && CURIOUS_RE.test(msg) && chars >= 8,
    causal: CAUSAL_RE.test(msg),
    chars,
  };
}

export function emptyBehavior(at: string): LearningBehavior {
  const tool = () => ({ offered: 0, accepted: 0, declined: 0, helped: 0 });
  return {
    confusionStreak: 0,
    takeUpStreak: 0,
    giveUpCount: 0,
    recentUserChars: [],
    dwellHotspots: [],
    games: { win: 0, lose: 0, lastViolation: "" },
    tools: { whiteboard: tool(), anatomy: tool(), game: tool() },
    nudges: { shown: 0, replied: 0, dismissed: 0, lastAt: "", mutedUntil: "" },
    lastTool: "",
    updatedAt: at,
  };
}

export function behaviorOf(profile: LearnerProfile, at: string): LearningBehavior {
  const base = emptyBehavior(at);
  const b = profile.behavior;
  if (!b || typeof b !== "object") return base;
  return {
    ...base,
    ...b,
    games: { ...base.games, ...(b.games || {}) },
    tools: {
      whiteboard: { ...base.tools.whiteboard, ...(b.tools?.whiteboard || {}) },
      anatomy: { ...base.tools.anatomy, ...(b.tools?.anatomy || {}) },
      game: { ...base.tools.game, ...(b.tools?.game || {}) },
    },
    nudges: { ...base.nudges, ...(b.nudges || {}) },
    recentUserChars: Array.isArray(b.recentUserChars) ? b.recentUserChars.slice(-8) : [],
    dwellHotspots: Array.isArray(b.dwellHotspots) ? b.dwellHotspots.slice(0, 8) : [],
  };
}

export interface ObserveResult {
  behavior: LearningBehavior;
  hintLevel: number;
  mastery: number;
}

/** 根据用户本轮回应更新行为汇总、提示级别与单元掌握度。 */
export function observeTurn(
  profile: LearnerProfile,
  nodeId: string,
  sig: TurnSignals,
  at: string,
): ObserveResult {
  const behavior = behaviorOf(profile, at);
  const prevLevel = Math.min(4, Math.max(1, Math.round(Number(profile.hintLevelByNode?.[nodeId]) || 1)));
  let hintLevel = prevLevel;
  let mastery = masteryOf(profile.bktMastery, nodeId);

  if (sig.confusion || sig.giveUp) {
    behavior.confusionStreak += 1;
    behavior.takeUpStreak = 0;
    hintLevel = Math.min(4, prevLevel + 1);
    mastery = updateBkt(mastery, false, prevLevel);
    if (sig.giveUp) behavior.giveUpCount += 1;
  } else if (sig.takeUp) {
    behavior.takeUpStreak += 1;
    behavior.confusionStreak = 0;
    hintLevel = 1;
    mastery = updateBkt(mastery, true, prevLevel);
    if (behavior.lastTool) behavior.tools[behavior.lastTool].helped += 1;
  } else if (!sig.claimOnly) {
    behavior.confusionStreak = 0;
  }
  behavior.recentUserChars = [...behavior.recentUserChars, sig.chars].slice(-8);
  behavior.updatedAt = at;
  return { behavior, hintLevel, mastery };
}

export interface PlanOverride {
  persona?: PreferredStyle;
  mode?: string;
  forceWhiteboard?: boolean;
}

export interface PlanInput {
  sig: TurnSignals;
  hintLevel: number;
  mastery: number;
  priorLevel: string;
  behavior: LearningBehavior;
  override: PlanOverride;
  /** 本单元是否已有伴学历史。 */
  hasHistory: boolean;
  /** 本单元已存原理机/关卡数。 */
  anatomyCount: number;
  gameCount: number;
  concept: string;
}

const declinedTooMuch = (b: LearningBehavior, tool: BehaviorTool) =>
  b.tools[tool].declined >= 2 && b.tools[tool].declined > b.tools[tool].accepted;

const shrinking = (b: LearningBehavior) => {
  const xs = b.recentUserChars;
  if (xs.length < 3) return false;
  const [a, c, d] = xs.slice(-3);
  return a > c && c > d && d <= 10;
};

/** 决定本轮教法；规则顺序即优先级。 */
export function planTeaching(input: PlanInput): TeachingNote {
  const { sig, mastery, behavior: b, override } = input;
  const signals: string[] = [];
  if (sig.confusion) signals.push("说没懂");
  if (sig.giveUp) signals.push("想要直接答案");
  if (sig.takeUp) signals.push("接住了上一问");
  if (sig.curious) signals.push("在深挖");
  if (b.confusionStreak >= 2) signals.push(`连续 ${b.confusionStreak} 轮卡住`);
  if (shrinking(b)) signals.push("回答越来越短");
  signals.push(`掌握度 ${Math.round(mastery * 100)}%`);

  const wbHelped = b.tools.whiteboard.helped >= 2;
  let whiteboard: TeachingNote["whiteboard"] = wbHelped ? "encourage" : "neutral";
  if (declinedTooMuch(b, "whiteboard")) whiteboard = "avoid";

  let persona: PreferredStyle = "platonic";
  let mode = "read";
  let hintLevel = input.hintLevel;
  let tone: TeachingNote["tone"] = "steady";
  let rationale = "按常规节奏：先抓核心，再把下一步交还给你。";

  if (sig.giveUp) {
    persona = "direct";
    mode = "concept";
    hintLevel = 4;
    rationale = "你想直接看思路：这次给出做了一半的样例，最后一步留给你。";
  } else if (b.confusionStreak >= 2 || (sig.confusion && input.hintLevel >= 3) || shrinking(b)) {
    persona = "direct";
    mode = "concept";
    tone = "encourage";
    if (whiteboard !== "avoid") whiteboard = "encourage";
    rationale = `你已经卡了 ${Math.max(2, b.confusionStreak)} 轮，换个讲法：先画图，再用一句话说结论。`;
  } else if (sig.confusion) {
    persona = "platonic";
    mode = "hint";
    tone = "encourage";
    rationale = `你说没懂：先给 H${hintLevel} 级提示（${HINT_SHORT[hintLevel]}），不直接给答案。`;
  } else if (sig.takeUp && mastery >= 0.75) {
    persona = "drill";
    mode = "practice";
    tone = "challenge";
    rationale = "你连着接住了，掌握度已经不低，加点压力出道小题。";
  } else if (sig.takeUp) {
    persona = "platonic";
    rationale = "你接住了这一步，提示退回最轻，下一步交还给你。";
  } else if (mastery <= 0.4 && (!input.hasHistory || input.priorLevel === "zero")) {
    persona = "direct";
    mode = "concept";
    hintLevel = Math.max(hintLevel, 3);
    tone = "encourage";
    rationale = "这块还在打地基：先看一个完整例子，再挖空让你补。";
  } else if (sig.curious && mastery >= 0.5) {
    persona = "platonic";
    mode = "concept";
    tone = "challenge";
    rationale = "你在深挖本质：用反例和边界条件陪你往下推。";
  }

  let overridden = false;
  if (override.persona) { persona = override.persona; overridden = true; }
  if (override.mode) { mode = override.mode; overridden = true; }
  if (override.forceWhiteboard) { whiteboard = "force"; overridden = true; }
  if (overridden) rationale = `按你的指令（${[override.persona && PERSONA_LABEL[override.persona], override.mode && MODE_LABEL[override.mode], override.forceWhiteboard && "白板"].filter(Boolean).join("·")}）；${rationale}`;

  let suggest: TeachingNote["suggest"] = null;
  if (
    sig.causal &&
    (sig.confusion || sig.curious) &&
    !declinedTooMuch(b, "anatomy") &&
    input.anatomyCount < 3
  ) {
    suggest = {
      tool: "anatomy",
      concept: input.concept,
      reason: "这是参数联动的问题，做一台原理机亲手拨一拨更直观。",
    };
  } else if (
    sig.takeUp &&
    b.takeUpStreak >= 2 &&
    mastery >= 0.7 &&
    !declinedTooMuch(b, "game") &&
    input.gameCount === 0
  ) {
    suggest = {
      tool: "game",
      concept: input.concept,
      reason: "你已经连续接住两步，去实战关卡里把规则跑一遍？",
    };
  }

  return {
    persona,
    mode,
    hintLevel,
    tone,
    whiteboard,
    rationale,
    override: overridden,
    suggest,
    signals,
  };
}

const HINT_SHORT: Record<number, string> = {
  1: "只点方向",
  2: "指出子目标",
  3: "给结构框架",
  4: "给半步样例",
};
const PERSONA_LABEL: Record<string, string> = { platonic: "柏拉图", direct: "直给", drill: "压测" };
const MODE_LABEL: Record<string, string> = { read: "问答", concept: "精讲", practice: "练习", hint: "提示" };

const HINT_RULE: Record<number, string> = {
  1: "H1 元认知线索：只问一个能让他自己发现方向的问题，绝不露出方法和结论。",
  2: "H2 子目标：明确指出当前只需解决的那一个小步骤及其已知/待求，不给做法。",
  3: "H3 结构框架：给出解题骨架/伪代码/推导模板，关键一步留空让他填。",
  4: "H4 半步样例：完整演示一个同构小例子的前半步，最后一步由他补完并说明理由。",
};
const TONE_RULE: Record<TeachingNote["tone"], string> = {
  encourage: "语气放缓、先肯定他已经对的部分，句子短，少术语，可以用生活类比。",
  steady: "语气平稳专业，直击核心。",
  challenge: "语气带一点挑战，主动抛反例或边界条件让他应对。",
};
const WB_RULE: Record<TeachingNote["whiteboard"], string> = {
  force: "本轮必须输出白板（用户明确要求）。",
  encourage: "本轮优先用白板把结构/对比画出来，再配一两句话。",
  neutral: "是否画白板由你判断。",
  avoid: "本轮不要画白板（他多次跳过），用文字讲清。",
};

export function directorPromptBlock(note: TeachingNote): string {
  const maxChars = note.tone === "encourage" ? 220 : note.mode === "practice" ? 160 : 300;
  return [
    "本轮教学导演指令（优先级高于人格默认设定，务必遵守）：",
    `- 提示级别：${HINT_RULE[note.hintLevel] || HINT_RULE[1]}`,
    `- 语气：${TONE_RULE[note.tone]}`,
    `- 篇幅：正文约 ${maxChars} 字以内（白板 JSON 不计）。`,
    `- 白板：${WB_RULE[note.whiteboard]}`,
    `- 依据的学习信号：${note.signals.join("、")}`,
  ].join("\n");
}

/** 学习者停留过久时是否主动开口（模板化，不调模型）。 */
export function planNudge(input: {
  behavior: LearningBehavior;
  dwellSec: number;
  now: Date;
  pageTitle: string;
  points: string[];
}): { speak: boolean; text: string; options: string[]; reason: string } {
  const { behavior: b, dwellSec, now } = input;
  const no = { speak: false, text: "", options: [], reason: "" };
  if (dwellSec < 150) return { ...no, reason: "停留未超过 150 秒" };
  if (b.nudges.mutedUntil && Date.parse(b.nudges.mutedUntil) > now.getTime())
    return { ...no, reason: "你最近两次关掉了主动提醒，暂时静音" };
  if (b.nudges.lastAt && now.getTime() - Date.parse(b.nudges.lastAt) < 6 * 60_000)
    return { ...no, reason: "6 分钟内已提醒过" };
  const mins = Math.max(2, Math.round(dwellSec / 60));
  const title = input.pageTitle ? `《${input.pageTitle}》` : "这页";
  const options = input.points.filter(Boolean).slice(0, 2).map((p) => `我卡在「${p.slice(0, 28)}」`);
  options.push("没卡，在慢慢看");
  return {
    speak: true,
    text: `${title}已经看了 ${mins} 分钟。卡在哪一步了？点一下我就从那里讲。`,
    options,
    reason: `停留 ${mins} 分钟`,
  };
}

/** 把行为事件并入汇总（signals 端点与闯关战报共用）。 */
export function applyBehaviorEvent(
  profile: LearnerProfile,
  ev: BehaviorEvent,
): void {
  const b = behaviorOf(profile, ev.at);
  if (ev.kind === "dwell" && ev.lessonNo && typeof ev.page === "number" && (ev.sec ?? 0) >= 20) {
    const key = `${ev.nodeId}|${ev.lessonNo}|${ev.page}`;
    const list = b.dwellHotspots.filter((h) => `${h.nodeId}|${h.lessonNo}|${h.page}` !== key);
    const prev = b.dwellHotspots.find((h) => `${h.nodeId}|${h.lessonNo}|${h.page}` === key);
    list.push({ nodeId: ev.nodeId, lessonNo: ev.lessonNo, page: ev.page, sec: Math.round((prev?.sec ?? 0) + (ev.sec ?? 0)) });
    b.dwellHotspots = list.sort((x, y) => y.sec - x.sec).slice(0, 8);
  } else if (ev.kind === "game_result") {
    if (ev.status === "win") b.games.win += 1;
    else b.games.lose += 1;
    if (ev.detail) b.games.lastViolation = ev.detail.slice(0, 120);
    const p = masteryOf(profile.bktMastery, ev.nodeId);
    profile.bktMastery = { ...(profile.bktMastery || {}), [ev.nodeId]: updateBkt(p, ev.status === "win", 1) };
    if (ev.status === "lose" && ev.detail) {
      const tags = new Set(profile.misconceptionTags || []);
      tags.add(ev.detail.slice(0, 60));
      profile.misconceptionTags = [...tags].slice(-16);
    }
  } else if (ev.tool && (ev.kind === "tool_offer" || ev.kind === "tool_accept" || ev.kind === "tool_decline")) {
    const t = b.tools[ev.tool];
    if (ev.kind === "tool_offer") t.offered += 1;
    if (ev.kind === "tool_accept") { t.accepted += 1; b.lastTool = ev.tool; }
    if (ev.kind === "tool_decline") t.declined += 1;
  } else if (ev.kind === "nudge_shown") {
    b.nudges.shown += 1;
    b.nudges.lastAt = ev.at;
  } else if (ev.kind === "nudge_replied") {
    b.nudges.replied += 1;
  } else if (ev.kind === "nudge_dismissed") {
    b.nudges.dismissed += 1;
    const last = b.nudges.lastAt ? Date.parse(b.nudges.lastAt) : 0;
    // 30 分钟内第二次关掉 → 静音 30 分钟
    if (b.nudges.dismissed % 2 === 0 && Date.parse(ev.at) - last < 30 * 60_000)
      b.nudges.mutedUntil = new Date(Date.parse(ev.at) + 30 * 60_000).toISOString();
  }
  b.updatedAt = ev.at;
  profile.behavior = b;
}

export const BEHAVIOR_KINDS = new Set<BehaviorEvent["kind"]>([
  "dwell",
  "replay",
  "game_result",
  "tool_offer",
  "tool_accept",
  "tool_decline",
  "nudge_shown",
  "nudge_replied",
  "nudge_dismissed",
]);

export function lastAssistantContent(turns: TutorTurn[]): string {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === "assistant") return turns[i].content;
  }
  return "";
}

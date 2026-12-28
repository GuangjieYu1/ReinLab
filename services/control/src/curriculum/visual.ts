/**
 * 全学科通用视觉教学编译与静态质检（v1.1 Batch 2）。
 *
 * 这里不绑定任何具体学科：VisualBlueprint 只是「隐喻 + 控件 + 可观察量 +
 * POE + 不变量」的通用结构，编译成 OpenMAIC 课堂需求；同时用纯静态、
 * 确定性的 HTML 检查拦截静态假图、截断脚本与外链阻塞脚本。
 */
import { createHash } from "node:crypto";
import {
  buildTeachingBrief,
  inferCognitiveProfile,
  normalizeCognitiveProfile,
} from "./cognitive";
import type {
  ClassroomQuality,
  CognitiveProfile,
  CurriculumNode,
  CurriculumProject,
  NodeLesson,
  VisualBlueprint,
} from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 2000): string {
  const raw =
    typeof value === "string"
      ? value
      : value === null || value === undefined
        ? ""
        : String(value);
  return raw.trim().slice(0, max);
}

function stringList(value: unknown, maxItems = 12, maxLength = 200): string[] {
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

function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeVisualBlueprint(
  raw: unknown,
  fallbackId?: string,
): VisualBlueprint | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id, 120) || text(fallbackId, 120) || "visual";
  const conceptIds = stringList(raw.conceptIds, 16, 80);
  const visualMetaphor = text(raw.visualMetaphor, 300);
  const objective = text(raw.objective, 300);
  const controls = stringList(raw.controls, 12, 160);
  const observable = text(raw.observable, 300);
  const predict = text(raw.predict, 300);
  const observe = text(raw.observe, 300);
  const explain = text(raw.explain, 400);
  const invariants = stringList(raw.invariants, 12, 240);
  const hasContent = Boolean(
    visualMetaphor ||
      objective ||
      controls.length ||
      observable ||
      predict ||
      observe ||
      explain ||
      invariants.length ||
      conceptIds.length,
  );
  if (!hasContent) return null;
  return {
    id,
    conceptIds,
    required: typeof raw.required === "boolean" ? raw.required : true,
    visualMetaphor,
    objective,
    controls,
    observable,
    predict,
    observe,
    explain,
    invariants,
  };
}

export function normalizeClassroomQuality(
  raw: unknown,
): ClassroomQuality | null {
  if (!isRecord(raw)) return null;
  const source = raw.interactiveSource;
  const interactiveSource: ClassroomQuality["interactiveSource"] =
    source === "native" || source === "factory" || source === "none"
      ? source
      : "none";
  const version = Math.floor(Number(raw.version));
  return {
    interactiveRequired: !!raw.interactiveRequired,
    interactiveSource,
    warnings: stringList(raw.warnings, 24, 400),
    unsupportedElements: stringList(raw.unsupportedElements, 32, 80),
    fallbackSceneIds: stringList(raw.fallbackSceneIds, 24, 120),
    ...(typeof raw.repaired === "boolean" ? { repaired: raw.repaired } : {}),
    checkedAt: text(raw.checkedAt, 40) || nowIso(),
    version: Number.isFinite(version) && version >= 1 ? version : 1,
  };
}

export function resolveProjectCognitive(
  project: CurriculumProject,
): CognitiveProfile {
  const profile = project.learnerProfile;
  if (profile?.cognitive) return normalizeCognitiveProfile(profile.cognitive);
  return inferCognitiveProfile({
    subject: project.subject,
    searchContract: project.searchContract,
    intake: project.intake,
    priorLevel: profile?.priorLevel,
    targetDepth: profile?.targetDepth,
    textHint: profile?.priorSummary,
  });
}

/**
 * 课堂复用指纹：认知画像关键边界 + 本节需求 + 可视蓝图 + 单元绑定材料版本/摘要长度。
 * 任一维度变化都会让旧课堂失效，避免重排课表后把旧课堂张冠李戴。
 */
export function buildLessonFingerprint(
  project: CurriculumProject,
  node: CurriculumNode,
  lesson: Pick<
    NodeLesson,
    "no" | "title" | "requirement" | "visualBlueprint"
  >,
): string {
  const cognitive = resolveProjectCognitive(project);
  const blueprint =
    normalizeVisualBlueprint(lesson.visualBlueprint, `${node.id}-${lesson.no}`) ??
    null;
  const materials = (node.boundMaterials ?? []).map((materialId) => {
    const material = (project.materials ?? []).find(
      (item) => item.id === materialId,
    );
    if (!material) return { id: materialId, missing: true };
    const excerptLength =
      typeof material.excerpt === "string"
        ? material.excerpt.length
        : Number(material.excerptChars) || 0;
    return {
      id: materialId,
      version: material.evidencePack?.version ?? 0,
      digest: material.tocDigest ?? "",
      excerptLength,
      totalChars: Number(material.totalChars) || excerptLength,
    };
  });
  const payload = {
    nodeId: node.id,
    lesson: {
      no: lesson.no,
      title: lesson.title,
      requirement: lesson.requirement,
      visualBlueprint: blueprint,
    },
    cognitive: {
      tier: cognitive.tier,
      mathCeiling: cognitive.mathCeiling,
      explanationStyle: cognitive.explanationStyle,
      version: cognitive.version,
    },
    materials,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function classroomRoleGuidance(cognitive: CognitiveProfile): string {
  const young =
    cognitive.tier === "k12_junior" ||
    cognitive.tier === "k12_senior" ||
    cognitive.tier === "general_zero";
  if (young) {
    return "师生角色与互动风格：采用耐心、短句、生活化的节奏；设置一位会问出典型直觉疑问的同龄同学角色（先按直觉猜错、再由教师顺势拆解纠正），教师先肯定直觉再分步引导，多用具体例子、图示与反问，避免一次抛出过多术语或超长段落。";
  }
  return "师生角色与互动风格：采用严谨、凝练的高阶讨论风格；教师负责定义、推理、边界条件与反例检验，学生角色提出有深度的追问或质疑，双方围绕不变量与适用条件展开辨析，可使用标准记号与简证，但不得无铺垫跳步或堆砌黑话。";
}

/**
 * 把轻量 requirement + 认知约束 + 可视化蓝图编译为 OpenMAIC 课堂生成指令。
 * 全学科通用，所有具体内容只来自传入的 project/node/lesson，不写死任何学科模板。
 */
export function compileClassroomRequirement(
  project: CurriculumProject,
  node: CurriculumNode,
  lesson: NodeLesson,
  anchorBrief?: string,
): string {
  const cognitive = resolveProjectCognitive(project);
  const profile = project.learnerProfile;
  const blueprint =
    normalizeVisualBlueprint(lesson.visualBlueprint, `${node.id}-${lesson.no}`) ??
    null;
  const blindSpots = (profile?.recurringBlindSpots ?? []).slice(-5);
  const learnerFacts = [
    profile?.calibratedDifficulty
      ? `校准难度档：${profile.calibratedDifficulty}`
      : "",
    profile?.targetDepth ? `目标深度：${profile.targetDepth}` : "",
    profile?.priorSummary
      ? `学习者基础：${profile.priorSummary}`
      : project.searchContract?.background
        ? `学习者基础：${project.searchContract.background}`
        : "",
    blindSpots.length ? `近期高频卡点：${blindSpots.join("、")}` : "",
    project.intake?.currentLevel
      ? `开课画像当前水平：${project.intake.currentLevel}`
      : "",
    project.intake?.targetLevel
      ? `开课画像目标：${project.intake.targetLevel}`
      : "",
  ]
    .filter(Boolean)
    .join("；");

  const sections: string[] = [];
  sections.push(
    [
      "【本节微课任务】",
      `学科：${project.subject || "未命名课程"} · ${node.id}《${node.title}》第 ${lesson.no}/12 节《${lesson.title}》`,
      lesson.points.length
        ? `学习要点：${lesson.points.join("；")}`
        : "学习要点：以本节需求为准。",
      lesson.conceptIds?.length
        ? `核心概念：${lesson.conceptIds.join("、")}`
        : "",
      `材料锚点：${lesson.anchor || "（未指定，请依据给定材料）"}`,
      learnerFacts ? `学习者校准：${learnerFacts}` : "",
      "",
      "原始需求：",
      lesson.requirement || "（无额外 requirement，请按本节标题与要点展开。）",
    ]
      .filter(Boolean)
      .join("\n"),
  );

  sections.push(
    [
      "【认知边界与讲解口径】",
      buildTeachingBrief(cognitive, "classroom"),
    ].join("\n"),
  );

  sections.push(
    [
      "【视觉排版规范】",
      "- 每页只聚焦 1 个核心结论，标题短促明确；严禁大段密文、空泛大纲或整页纯文字堆砌。",
      "- 善用结构化卡片（由 shape.text 承载要点/步骤/公式）、对比表（table 呈现易混概念、边界条件与常见误区）与数据图（chart 呈现趋势或数量关系）。",
      "- 关键推导拆成分步例题，并紧邻给出常见误区对比；公式统一使用标准 LaTeX，重要结论用强调色或卡片突出。",
      "- 每页文字保持可一眼扫读，留给教师口播（actions.speech）解释细节。",
    ].join("\n"),
  );

  sections.push(classroomRoleGuidance(cognitive));

  if (blueprint?.required) {
    sections.push(
      [
        "【必须产出的交互教具（interactive 场景）】",
        "- 至少产出 1 个独立的 interactive 场景，与普通讲解页分离；该场景必须是零外链、单文件自包含的 HTML + SVG/Canvas + JS，严禁引用任何外部 CDN、外部字体、外部脚本或外部图片。",
        "- 教具必须完整实现下列视觉蓝图（所有字段都要落到界面与交互逻辑中）：",
        `  - id: ${blueprint.id}`,
        `  - conceptIds: ${blueprint.conceptIds.join("、") || "（无）"}`,
        `  - visualMetaphor（视觉隐喻）: ${blueprint.visualMetaphor}`,
        `  - objective（学习目标）: ${blueprint.objective}`,
        `  - controls（用户可动手调节的控件）: ${blueprint.controls.join("；") || "请设计可拖动/点击控件与重置按钮"}`,
        `  - observable（操作后实时变化的观察量）: ${blueprint.observable}`,
        `  - predict（POE 先预测）: ${blueprint.predict}`,
        `  - observe（POE 再观察）: ${blueprint.observe}`,
        `  - explain（POE 最后解释）: ${blueprint.explain}`,
        `  - invariants（必须遵守的确定性规律/不变量）: ${blueprint.invariants.join("；") || "由你定义并保持确定性不变量"}`,
        "- 教具必须由纯 JS 做确定性实时计算驱动，支持拖动/点击/滑块调节、步进演示（如有）与重置按钮，实时数值与图形联动；严禁写死静态假图。",
        '- 教具脚本内必须监听 window.addEventListener("message", ...)，支持 HIGHLIGHT_ELEMENT / SET_WIDGET_STATE / ANNOTATE_ELEMENT / REVEAL_ELEMENT 指令；就绪后调用 window.parent.postMessage({ type: "WIDGET_READY", controls: [...] }, "*")，关键控件变更时发送 { type: "WIDGET_EVENT", action, summary, state }。',
        "- 教具视觉：暖白纸面 #fbfaf6、墨黑线条 #1a1a1a、强调橙 #d95d1e、深青 #0f766e，清晰读数面板，100% 自适应宽高且无滚动溢出。",
      ].join("\n"),
    );
  } else if (blueprint) {
    sections.push(
      [
        "【可视化参考（非强制交互页）】",
        `- 视觉隐喻：${blueprint.visualMetaphor}`,
        `- 目标：${blueprint.objective}`,
        `- 可调控件参考：${blueprint.controls.join("；") || "（无）"}`,
        `- 实时观察量：${blueprint.observable}`,
        `- 不变量参考：${blueprint.invariants.join("；") || "（无）"}`,
        "- 若本节适合动手操作可制作独立 interactive 场景；若以概念引入为主，则用结构化卡片与对比表讲清即可，不强制交互页。",
      ].join("\n"),
    );
  }

  sections.push(
    [
      "【真实材料与引用】",
      "请优先依据 pdfContent 中给出的真实教材/讲义原文、视频讲授字幕与代码片段展开讲解，尽量复用其中的真实案例、数据与符号，并在关键定义、例题或结论旁保留 [Mxx] 材料引用标号，不要脱离参考资料泛泛而谈。",
      anchorBrief?.trim()
        ? `本节真实原材片段摘要：\n${anchorBrief.trim().slice(0, 2500)}`
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );

  return sections.join("\n\n");
}

function countScriptTags(src: string): { open: number; close: number; inline: string[] } {
  const open = (src.match(/<script\b[^>]*>/gi) ?? []).length;
  const close = (src.match(/<\/script\s*>/gi) ?? []).length;
  const inline: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    const attrs = match[1] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const body = match[2] ?? "";
    if (body.trim()) inline.push(body);
  }
  return { open, close, inline };
}

function analyzeScriptBalance(code: string): {
  braces: number;
  parens: number;
  unclosed: string | null;
} {
  let braces = 0;
  let parens = 0;
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < n - 1) {
        if (code[i] === "*" && code[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { braces, parens, unclosed: "块注释" };
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < n) {
        const current = code[i];
        if (current === "\\") {
          i += 2;
          continue;
        }
        if (current === quote) {
          i += 1;
          closed = true;
          break;
        }
        if (current === "\n") break;
        i += 1;
      }
      if (!closed) return { braces, parens, unclosed: "字符串字面量" };
      continue;
    }
    if (ch === "`") {
      i += 1;
      let closed = false;
      while (i < n) {
        const current = code[i];
        if (current === "\\") {
          i += 2;
          continue;
        }
        if (current === "`") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { braces, parens, unclosed: "模板字符串" };
      continue;
    }
    if (ch === "/") {
      const before = code.slice(Math.max(0, i - 12), i);
      const prev = before.trimEnd().slice(-1);
      const keywordBefore =
        /(?:return|typeof|case|in|of|new|delete|void|throw|else|yield|await)\s*$/.test(
          before,
        );
      const regexStart =
        !prev || /[({[=,:;!&|?+\-*%^~<>]/.test(prev) || keywordBefore;
      if (regexStart) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const current = code[j];
          if (current === "\\") {
            j += 2;
            continue;
          }
          if (current === "\n") break;
          if (current === "[") inClass = true;
          else if (current === "]") inClass = false;
          else if (current === "/" && !inClass) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (closed) {
          while (j < n && /[a-z]/i.test(code[j])) j += 1;
          i = j;
          continue;
        }
      }
    }
    if (ch === "{") braces += 1;
    else if (ch === "}") braces -= 1;
    else if (ch === "(") parens += 1;
    else if (ch === ")") parens -= 1;
    i += 1;
  }
  return { braces, parens, unclosed: null };
}

/** 纯静态确定性校验：不执行任何脚本，不使用 eval / Function / node:vm。 */
export function validateManipulativeHtml(html: unknown): {
  ok: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const src = typeof html === "string" ? html : "";
  const trimmed = src.trim();
  if (!trimmed) {
    return { ok: false, issues: ["HTML 为空。"] };
  }
  if (trimmed.length < 400) {
    issues.push(`HTML 长度不足 400 字符（当前 ${trimmed.length} 字符）。`);
  }
  const { open, close, inline } = countScriptTags(src);
  if (open === 0) {
    issues.push("缺少 <script> 交互脚本。");
  } else if (open !== close) {
    issues.push(
      `<script> 标签未配对闭合（开始 ${open} 个，结束 ${close} 个）。`,
    );
  }

  const hasSvg = /<svg\b/i.test(src);
  const hasCanvas = /<canvas\b/i.test(src);
  const hasStructuredLayout =
    /<(?:div|section|main|table|figure|g)\b[^>]*\b(?:id|class|data-[\w-]+|role)\s*=/i.test(
      src,
    );
  if (!hasSvg && !hasCanvas && !hasStructuredLayout) {
    issues.push("缺少可视化载体（需要 <svg>、<canvas> 或结构化可交互布局）。");
  }

  const hasControls =
    /<(?:input|button|select)\b/i.test(src) ||
    /\btype\s*=\s*["']?range\b/i.test(src) ||
    /\b(?:pointerdown|mousedown|draggable)\b/i.test(src);
  if (!hasControls) {
    issues.push(
      "缺少真实交互控件（需要 <input>/<button>/<select>/range/pointerdown/mousedown/draggable）。",
    );
  }

  const hasEvents =
    /addEventListener\s*\(/i.test(src) ||
    /\bon(?:input|click|change|pointerdown|mousedown)\s*=/i.test(src);
  if (!hasEvents) {
    issues.push(
      "缺少事件响应（需要 addEventListener 或 oninput=/onclick=/onchange=）。",
    );
  }

  for (let index = 0; index < inline.length; index += 1) {
    const balance = analyzeScriptBalance(inline[index] ?? "");
    if (balance.unclosed) {
      issues.push(
        `第 ${index + 1} 段内联脚本存在未闭合的${balance.unclosed}（疑似被截断）。`,
      );
    } else if (balance.braces !== 0 || balance.parens !== 0) {
      issues.push(
        `第 ${index + 1} 段内联脚本括号不平衡（花括号差值 ${balance.braces}，圆括号差值 ${balance.parens}，疑似被截断）。`,
      );
    }
  }

  const externalScriptRe =
    /<script\b[^>]*\bsrc\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*'|https?:\/\/[^\s>]+)[^>]*>/i;
  if (externalScriptRe.test(src)) {
    issues.push("检测到阻塞式外链脚本（<script src=\"http...\">），必须零外链自包含。");
  }

  return { ok: issues.length === 0, issues };
}

const BRIDGE_MARKER = "reinlab-widget-bridge";
const BRIDGE_TOKENS = [
  "WIDGET_READY",
  "WIDGET_EVENT",
  "HIGHLIGHT_ELEMENT",
  "SET_WIDGET_STATE",
  "ANNOTATE_ELEMENT",
  "REVEAL_ELEMENT",
];

const WIDGET_BRIDGE_SHIM = `<script>
/* ${BRIDGE_MARKER} */
(() => {
  const send = (payload) => {
    try {
      window.parent.postMessage(payload, "*");
    } catch (_) {}
  };
  const findTarget = (data) => {
    const id = data && (data.elementId || data.id || data.target);
    if (!id) return null;
    const key = String(id);
    return (
      document.getElementById(key) ||
      document.querySelector('[data-widget-id="' + key.replace(/"/g, "") + '"]')
    );
  };
  const onMessage = (ev) => {
    const data = ev && ev.data;
    if (!data || typeof data !== "object") return;
    const type = String(data.type || "");
    if (type === "HIGHLIGHT_ELEMENT") {
      const target = findTarget(data);
      if (target && target.style) {
        target.style.outline = "2.5px solid #d95d1e";
        target.style.outlineOffset = "3px";
        try {
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
        } catch (_) {}
        setTimeout(() => {
          try {
            target.style.outline = "";
          } catch (_) {}
        }, 2400);
      }
    } else if (type === "ANNOTATE_ELEMENT") {
      const target = findTarget(data);
      if (target) {
        const note = String(data.annotation || data.text || data.note || "");
        if (note && target.appendChild) {
          let tag = target.querySelector
            ? target.querySelector(".reinlab-widget-note")
            : null;
          if (!tag) {
            tag = document.createElement("span");
            tag.className = "reinlab-widget-note";
            tag.style.cssText =
              "display:block;margin-top:4px;font-size:11px;color:#d95d1e;font-weight:600";
            target.appendChild(tag);
          }
          tag.textContent = note;
        }
        if (target.style) target.style.outline = "2px dashed #0f766e";
      }
    } else if (type === "REVEAL_ELEMENT") {
      const target = findTarget(data);
      if (target && target.style) {
        target.style.display = "";
        target.style.visibility = "visible";
        target.style.opacity = "1";
      }
    } else if (type === "SET_WIDGET_STATE") {
      const state = data.state;
      try {
        window.dispatchEvent(
          new CustomEvent("reinlab:set-widget-state", { detail: state }),
        );
      } catch (_) {}
      if (state && typeof state === "object") {
        Object.keys(state).forEach((key) => {
          const input = document.getElementById(key);
          if (input && "value" in input) {
            input.value = String(state[key]);
            try {
              input.dispatchEvent(new Event("input", { bubbles: true }));
              input.dispatchEvent(new Event("change", { bubbles: true }));
            } catch (_) {}
          }
        });
      }
    }
    try {
      window.dispatchEvent(
        new CustomEvent("reinlab-widget-message", { detail: data }),
      );
    } catch (_) {}
  };
  window.addEventListener("message", onMessage);
  const postReady = () => {
    const controls = [];
    const nodes = document.querySelectorAll(
      "button, input, select, [role='button']",
    );
    for (let i = 0; i < nodes.length && controls.length < 12; i += 1) {
      const node = nodes[i];
      controls.push(
        node.id ||
          node.getAttribute("aria-label") ||
          String(node.tagName || "").toLowerCase(),
      );
    }
    send({ type: "WIDGET_READY", controls: controls });
  };
  let lastAt = 0;
  const postEvent = (ev) => {
    const now = Date.now();
    if (now - lastAt < 240) return;
    lastAt = now;
    const el = ev && ev.target;
    if (!el || !el.tagName) return;
    const tag = String(el.tagName).toLowerCase();
    if (tag !== "input" && tag !== "button" && tag !== "select") return;
    const action = el.id || el.getAttribute("aria-label") || tag;
    const value = "value" in el ? String(el.value || "") : "";
    const summary = value ? action + " = " + value : "操作了 " + action;
    send({
      type: "WIDGET_EVENT",
      action: action,
      summary: summary,
      state: value
        ? (() => {
            const state = {};
            state[action] = value;
            return state;
          })()
        : {},
    });
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", postReady);
  } else {
    setTimeout(postReady, 40);
  }
  document.addEventListener("input", postEvent, true);
  document.addEventListener("change", postEvent, true);
  document.addEventListener("click", postEvent, true);
})();
</script>`;

/** 剥离外链阻塞脚本/样式，补全离线单文件骨架并注入轻量 postMessage 桥接垫片。 */
export function sanitizeManipulativeHtml(html: unknown): string {
  let src = typeof html === "string" ? html.trim() : "";
  if (!src) return "";
  const fenced = src.match(/```(?:html|HTML)?\s*([\s\S]*?)```/);
  if (fenced && /<(?:!doctype|html|script|svg|canvas|div|body)/i.test(fenced[1])) {
    src = fenced[1].trim();
  } else {
    const docIndex = src.search(/<!doctype\s+html|<html[\s>]/i);
    if (docIndex > 0) src = src.slice(docIndex);
  }
  src = src
    .replace(/^```[a-zA-Z]*\s*/, "")
    .replace(/\s*```$/, "")
    .trim();

  src = src.replace(
    /<script\b[^>]*\bsrc\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*'|https?:\/\/[^\s>]+)[^>]*>\s*<\/script>/gi,
    "",
  );
  src = src.replace(
    /<script\b[^>]*\bsrc\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*'|https?:\/\/[^\s>]+)[^>]*\/>/gi,
    "",
  );
  src = src.replace(
    /<link\b[^>]*\bhref\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*'|https?:\/\/[^\s>]+)[^>]*\/?>/gi,
    "",
  );

  if (!/<html[\s>]/i.test(src)) {
    src = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#fbfaf6">${src}</body></html>`;
  }

  const hasBridge =
    src.includes(BRIDGE_MARKER) ||
    (src.includes("postMessage") &&
      BRIDGE_TOKENS.every((token) => src.includes(token)));
  if (!hasBridge) {
    if (/<\/body>/i.test(src)) {
      src = src.replace(/<\/body>/i, () => `${WIDGET_BRIDGE_SHIM}\n</body>`);
    } else if (/<\/head>/i.test(src)) {
      src = src.replace(/<\/head>/i, () => `${WIDGET_BRIDGE_SHIM}\n</head>`);
    } else if (/<\/html>/i.test(src)) {
      src = src.replace(/<\/html>/i, () => `${WIDGET_BRIDGE_SHIM}\n</html>`);
    } else {
      src = `${src}\n${WIDGET_BRIDGE_SHIM}`;
    }
  }
  return src.slice(0, 160_000);
}

const SUPPORTED_ELEMENT_TYPES = new Set([
  "text",
  "shape",
  "line",
  "chart",
  "table",
  "latex",
  "image",
  "code",
]);

function sceneIsInteractive(scene: Record<string, unknown>): boolean {
  const content = isRecord(scene.content) ? scene.content : {};
  return scene.type === "interactive" || content.type === "interactive";
}

/**
 * 课堂静态质检：规范场景稳定 id，校验原生 interactive 场景 HTML，
 * 记录暂不支持的元素类型；蓝图要求交互但缺合格原生场景时标记 needsFactory。
 */
export function inspectClassroomQuality(
  scenes: unknown[],
  blueprint?: VisualBlueprint | null,
): {
  scenes: unknown[];
  quality: ClassroomQuality;
  needsFactory: boolean;
  nativeInteractiveIdx: number;
} {
  const list = Array.isArray(scenes) ? scenes : [];
  const usedIds = new Set<string>();
  const normalized: Record<string, unknown>[] = list.map((raw, index) => {
    const base: Record<string, unknown> = isRecord(raw)
      ? { ...raw }
      : { type: "unknown", content: { value: raw } };
    const existingId = text(base.id, 120);
    const candidateId = existingId || `scene-${String(index + 1).padStart(2, "0")}`;
    let uniqueId = candidateId;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${candidateId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(uniqueId);
    base.id = uniqueId;
    if (isRecord(base.content)) base.content = { ...base.content };
    return base;
  });

  const unsupported = new Set<string>();
  const scanElements = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const type = text(item.type, 60).toLowerCase();
      if (!type) continue;
      if (!SUPPORTED_ELEMENT_TYPES.has(type)) unsupported.add(type);
    }
  };
  for (const scene of normalized) {
    scanElements(scene.elements);
    const content = isRecord(scene.content) ? scene.content : {};
    scanElements(content.elements);
    const canvas = isRecord(content.canvas) ? content.canvas : {};
    scanElements(canvas.elements);
  }

  const warnings: string[] = [];
  const invalidInteractiveIds: string[] = [];
  let nativeInteractiveIdx = -1;
  normalized.forEach((scene, index) => {
    if (!sceneIsInteractive(scene)) return;
    const content = isRecord(scene.content) ? scene.content : {};
    const html =
      typeof content.html === "string"
        ? content.html
        : typeof scene.html === "string"
          ? scene.html
          : "";
    const check = validateManipulativeHtml(html);
    if (check.ok) {
      if (nativeInteractiveIdx < 0) nativeInteractiveIdx = index;
    } else {
      invalidInteractiveIds.push(String(scene.id ?? ""));
      warnings.push(
        `第 ${index + 1} 页交互场景（${String(scene.id ?? "")}）静态校验未通过：${check.issues.join("；")}`,
      );
    }
  });

  const required = !!blueprint?.required;
  const needsFactory = required && nativeInteractiveIdx < 0;
  if (needsFactory) {
    warnings.push(
      invalidInteractiveIds.length
        ? "原生 interactive 场景校验失败，需要通用教具工厂原地替换修复。"
        : "缺少必需的 interactive 交互教具场景，需要通用教具工厂补页。",
    );
  }
  if (unsupported.size > 0) {
    warnings.push(
      `存在暂不支持渲染的元素类型：${[...unsupported].join("、")}。`,
    );
  }

  const quality: ClassroomQuality = {
    interactiveRequired: required,
    interactiveSource: nativeInteractiveIdx >= 0 ? "native" : "none",
    warnings,
    unsupportedElements: [...unsupported],
    fallbackSceneIds: invalidInteractiveIds,
    checkedAt: nowIso(),
    version: 1,
  };
  return {
    scenes: normalized,
    quality,
    needsFactory,
    nativeInteractiveIdx,
  };
}

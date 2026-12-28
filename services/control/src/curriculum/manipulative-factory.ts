/**
 * 全学科通用交互教具工厂（v1.1 Batch 2）。
 *
 * 不包含任何单学科教具模板：只把任意学科的 VisualBlueprint + CognitiveProfile
 * + 真实原材片段编译成强约束 Prompt，让模型生成零外链单文件自包含 HTML，
 * 再经静态质检（最多 1 次带失败项的修复调用）封装为 OpenMAIC 兼容的
 * interactive scene。稳定 scene.id 保证重复回写幂等。
 */
import { createHash } from "node:crypto";
import { ApiFailure } from "../api/errors";
import { buildTeachingBrief } from "./cognitive";
import type { ModelService } from "./models";
import {
  isRecord,
  text,
  type CurriculumNode,
  type CurriculumProject,
  type NodeLesson,
  type VisualBlueprint,
} from "./types";
import {
  normalizeVisualBlueprint,
  resolveProjectCognitive,
  sanitizeManipulativeHtml,
  validateManipulativeHtml,
} from "./visual";

const MANIPULATIVE_FACTORY_SYSTEM = `你是 ReinLab 全学科通用交互教具工厂的资深前端与教学可视化工程师。你可以为任意学科（数理、工程、自然、人文、金融等）把抽象概念编译成一个可直接在浏览器 iframe 中运行的零外链、单文件、自包含 HTML/CSS/SVG/Canvas/JS 交互教具。

绝对硬性要求：
1. 只输出一个完整 HTML 文档（可放在 \`\`\`html 代码块中），不要输出解释、markdown 说明或元信息；文件长度不少于 400 字符，所有标签与脚本必须完整闭合。
2. 零外链：严禁任何 http(s) 外部脚本、样式、字体、图片或 CDN；所有样式与逻辑内联；必须有 <svg> 或 <canvas> 主视觉、至少 1 个真实交互控件（input/button/select/range/拖动），并有事件响应（addEventListener 或 onclick/oninput/onchange）。
3. 视觉规范：暖白纸面背景 #fbfaf6、墨黑线条 #1a1a1a、强调橙 #d95d1e、深青 #0f766e；布局清晰卡片化，含明确读数面板；html,body{margin:0;width:100%;height:100%;overflow:hidden} 自适应 100% 宽高，不出现滚动溢出，不裁切按钮。
4. 真实可算：必须用纯 JS 做确定性实时计算驱动图形与读数，随控件操作实时更新，严禁写死静态假图或只播放预设动画；支持拖动/点击/滑块调节、步进演示（如有）与重置按钮，实时数值与图形联动，并严格满足蓝图中的不变量。
5. 交互协议：初始化后必须调用 window.parent.postMessage({ type: "WIDGET_READY", controls: [...] }, "*") 上报可用控件；在关键控件变更时发送 window.parent.postMessage({ type: "WIDGET_EVENT", action, summary, state }, "*")；并在脚本内用 window.addEventListener("message", function(ev) { ... }) 监听并响应 HIGHLIGHT_ELEMENT / SET_WIDGET_STATE / ANNOTATE_ELEMENT / REVEAL_ELEMENT 指令（高亮/标注/显示/设置状态对应元素）。
6. 所有 JS 放在 <script> 内且大括号/圆括号配对完整，不要截断；可用 IIFE 隔离作用域；几乎零依赖，不得引入外部库。
7. 教具必须直接实现下面给定的 visualMetaphor / controls / observable / predict / observe / explain / invariants，不能套用与当前概念无关的通用模板；所有读数、标签与例子必须紧扣本节主题与真实材料。`;

export function safeSlug(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase();
  const ascii = raw
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii) return ascii;
  const hash = createHash("sha1").update(raw || "lab").digest("hex").slice(0, 8);
  return `visual-${hash}`;
}

export function factorySceneId(
  blueprint: VisualBlueprint,
  lesson: Pick<NodeLesson, "no">,
): string {
  return `factory-lab-${safeSlug(blueprint.id || lesson.no)}`;
}

function extractHtmlFromContent(content: unknown): string {
  if (isRecord(content)) {
    if (typeof content.html === "string") return content.html;
    if (typeof content.content === "string") return content.content;
  }
  const raw = typeof content === "string" ? content : "";
  if (!raw) return "";
  const fenced = raw.match(/```(?:html|HTML)?\s*([\s\S]*?)```/);
  if (fenced && /<(?:!doctype|html|script|svg|canvas|div|body)/i.test(fenced[1])) {
    return fenced[1].trim();
  }
  const docIndex = raw.search(
    /<!doctype\s+html|<html[\s>]|<svg[\s>]|<canvas[\s>]|<div[\s>]/i,
  );
  if (docIndex >= 0) {
    return raw
      .slice(docIndex)
      .replace(/```[\s\S]*$/, "")
      .trim();
  }
  return raw.trim();
}

function extractAnchorIds(anchor: string | undefined): Set<string> {
  const out = new Set<string>();
  const raw = String(anchor ?? "");
  for (const match of raw.matchAll(/\b(M\d{2}[a-z]?)\b/gi)) {
    out.add(match[1].toUpperCase());
  }
  return out;
}

function materialContext(
  project: CurriculumProject,
  node: CurriculumNode,
  lesson: NodeLesson,
  anchorBrief: string,
): string {
  const parts: string[] = [];
  const bound = new Set(node.boundMaterials ?? []);
  const anchors = extractAnchorIds(lesson.anchor);
  const rank = (materialId: string, excerpt: string): number =>
    (anchors.has(materialId.toUpperCase()) ? 4 : 0) +
    (bound.has(materialId) ? 2 : 0) +
    (excerpt.includes(lesson.title.slice(0, 4)) ? 1 : 0);

  const candidates = (project.materials ?? [])
    .filter(
      (material) =>
        material.status === "kept" &&
        typeof material.excerpt === "string" &&
        material.excerpt.trim().length > 0,
    )
    .map((material) => ({
      material,
      excerpt: String(material.excerpt ?? ""),
      score: rank(material.id, String(material.excerpt ?? "")),
    }))
    .sort((left, right) => right.score - left.score)
    .slice(0, 4);

  for (const item of candidates) {
    parts.push(
      `【材料 [${item.material.id}] · ${item.material.title}】\n${item.excerpt.slice(0, 1_200)}`,
    );
  }

  const pack = node.anchors;
  if (pack) {
    for (const tb of (pack.textbookAnchors ?? []).slice(0, 2)) {
      const body = String(tb.verbatimExcerpt ?? "").trim();
      if (!body) continue;
      parts.push(
        `【教材锚点 [${tb.materialId}] · ${tb.sourceTitle}${tb.sectionTitle ? ` / ${tb.sectionTitle}` : ""}】\n${body.slice(0, 900)}`,
      );
    }
    for (const video of (pack.videoAnchors ?? []).slice(0, 1)) {
      const snippet = String(video.transcriptSnippet || video.keyTakeaway || "").trim();
      if (!snippet) continue;
      parts.push(
        `【视频锚点 [${video.materialId}] · ${video.sourceTitle}】\n${snippet.slice(0, 700)}`,
      );
    }
    for (const repo of (pack.repoAnchors ?? []).slice(0, 1)) {
      const code = String(repo.verbatimCode ?? "").trim();
      if (!code) continue;
      parts.push(
        `【代码锚点 [${repo.materialId}] · ${repo.repo}/${repo.filePath}】\n${code.slice(0, 700)}`,
      );
    }
  }
  if (anchorBrief.trim()) {
    parts.push(`【本节锚点摘要】\n${anchorBrief.trim().slice(0, 1_200)}`);
  }
  return parts.join("\n\n").slice(0, 5_500);
}

function buildFactoryPrompt(input: {
  project: CurriculumProject;
  node: CurriculumNode;
  lesson: NodeLesson;
  blueprint: VisualBlueprint;
  anchorBrief?: string;
  reason?: string;
  repairIssues?: string[];
}): string {
  const { project, node, lesson, blueprint } = input;
  const cognitive = resolveProjectCognitive(project);
  const cognitiveBrief = buildTeachingBrief(cognitive, "classroom");
  const material = materialContext(
    project,
    node,
    lesson,
    input.anchorBrief ?? "",
  );
  const repairBlock = input.repairIssues?.length
    ? `\n【上次输出未通过静态质检，请完整修复并重新输出整个单文件 HTML（不要只给补丁）】\n- ${input.repairIssues.join("\n- ")}\n`
    : "";
  return [
    `学科主题：${project.subject || "未命名课程"}`,
    `单元：${node.id}《${node.title}》`,
    node.objectives?.length
      ? `单元目标：${node.objectives.slice(0, 4).join("；")}`
      : "",
    `本节：第 ${lesson.no} 节《${lesson.title}》`,
    lesson.points?.length ? `学习要点：${lesson.points.join("；")}` : "",
    `本节原需求：${lesson.requirement || "（无）"}`,
    `材料锚点：${lesson.anchor || "（未指定）"}`,
    input.reason ? `本次生成原因：${text(input.reason, 300)}` : "",
    "",
    cognitiveBrief,
    "",
    "【本次必须实现的交互教具视觉蓝图】",
    `- id: ${blueprint.id}`,
    `- conceptIds: ${blueprint.conceptIds.join("、") || "（无）"}`,
    `- visualMetaphor（视觉隐喻）: ${blueprint.visualMetaphor || "请围绕本节主题设计直观可操作的通用隐喻"}`,
    `- objective（学习目标）: ${blueprint.objective || lesson.title}`,
    `- controls（用户可动手调节的控件）: ${blueprint.controls.join("；") || "请设计可拖动/点击控件、步进与重置按钮"}`,
    `- observable（操作后实时变化的观察量）: ${blueprint.observable || "图形与读数随控件实时联动"}`,
    `- predict（POE 先预测）: ${blueprint.predict || "动手前先预测参数改变会带来什么变化"}`,
    `- observe（POE 再观察）: ${blueprint.observe || "调节控件并对比至少 2 组结果"}`,
    `- explain（POE 最后解释）: ${blueprint.explain || "用自己的话解释规律并说明不变量"}`,
    `- invariants（必须遵守的确定性规律/不变量）:\n${blueprint.invariants.length ? blueprint.invariants.map((item) => `  * ${item}`).join("\n") : "  * 所有读数与图形由同一套确定性实时计算驱动，重置后回到初始状态"}`,
    "",
    material
      ? `【真实原材片段（请复用其中真实术语、数据与例子，不要编造）】\n${material}`
      : "【真实原材片段】（当前没有可用书摘；请严格围绕本节概念与蓝图设计真实可算的交互，不要虚构外部事实）",
    repairBlock,
    "请直接输出完整、零外链、单文件自包含 HTML（可用 ```html 包裹），确保包含 SVG/Canvas 主视觉、真实控件与事件、重置按钮、确定性实时计算、WIDGET_READY / WIDGET_EVENT 及 message 指令监听。",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildSpeech(
  blueprint: VisualBlueprint,
  lesson: NodeLesson,
): string {
  const controlsSummary = blueprint.controls.slice(0, 3).join("；");
  const textOut = [
    `我们来动手验证「${lesson.title || blueprint.objective || "本节核心规律"}」。`,
    blueprint.predict ? `先预测：${blueprint.predict}` : "",
    controlsSummary ? `试着操作：${controlsSummary}。` : "",
    blueprint.observable ? `留意观察：${blueprint.observable}` : "",
    blueprint.invariants[0] ? `记住不变量：${blueprint.invariants[0]}` : "",
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 360);
  return textOut || "请动手操作控件，观察实时读数与图形变化，并尝试解释背后的规律。";
}

export async function generateInteractiveManipulative(input: {
  models: ModelService;
  accountId: string;
  project: CurriculumProject;
  node: CurriculumNode;
  lesson: NodeLesson;
  blueprint: VisualBlueprint;
  anchorBrief?: string;
  reason?: string;
}): Promise<{
  scene: Record<string, unknown>;
  html: string;
  repaired: boolean;
  warnings: string[];
}> {
  const blueprint =
    normalizeVisualBlueprint(
      input.blueprint,
      `${input.node.id}-${input.lesson.no}`,
    ) ?? input.blueprint;
  const warnings: string[] = [];
  const userPrompt = buildFactoryPrompt({
    project: input.project,
    node: input.node,
    lesson: input.lesson,
    blueprint,
    anchorBrief: input.anchorBrief,
    reason: input.reason,
  });

  const first = await input.models.callLLM<unknown>(input.accountId, {
    system: MANIPULATIVE_FACTORY_SYSTEM,
    messages: [{ role: "user", content: userPrompt }],
    json: false,
    temperature: 0.35,
    maxTokens: 6_000,
    preferFastInteractive: true,
    purpose: "manipulative-factory",
  });
  const firstRaw = extractHtmlFromContent(first.content);
  if (/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(firstRaw)) {
    warnings.push("已自动剥离外链阻塞脚本，保持零外链自包含。");
  }
  let html = sanitizeManipulativeHtml(firstRaw);
  let check = validateManipulativeHtml(html);
  let repaired = false;

  if (!check.ok) {
    const initialIssues = [...check.issues];
    const repair = await input.models.callLLM<unknown>(input.accountId, {
      system: MANIPULATIVE_FACTORY_SYSTEM,
      messages: [
        { role: "user", content: userPrompt },
        {
          role: "assistant",
          content: (typeof first.content === "string"
            ? first.content
            : firstRaw
          ).slice(0, 16_000),
        },
        {
          role: "user",
          content: `上面的交互教具未通过静态质检，请针对下列失败项完整修复并重新输出整个单文件 HTML（不要只给补丁或解释）：\n- ${initialIssues.join("\n- ")}\n必须保持零外链、包含 SVG/Canvas 主视觉、真实交互控件、事件响应、完整配对的 <script> 与括号，并实现全部蓝图的控件/观察量/不变量与 WIDGET_READY / WIDGET_EVENT / message 指令监听。`,
        },
      ],
      json: false,
      temperature: 0.2,
      maxTokens: 6_000,
      preferFastInteractive: true,
      purpose: "manipulative-factory-repair",
    });
    const fixedRaw = extractHtmlFromContent(repair.content);
    const fixedHtml = sanitizeManipulativeHtml(fixedRaw);
    const fixedCheck = validateManipulativeHtml(fixedHtml);
    if (!fixedCheck.ok) {
      throw new ApiFailure(
        "MANIPULATIVE_GENERATION_FAILED",
        502,
        `通用教具工厂未能通过静态质检：${fixedCheck.issues.join("；")}`,
      );
    }
    html = fixedHtml;
    check = fixedCheck;
    repaired = true;
    warnings.push(`已按静态质检问题自动修复：${initialIssues.join("；")}`);
    if (/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(fixedRaw)) {
      warnings.push("修复稿中的外链阻塞脚本已自动剥离。");
    }
  }

  const scene: Record<string, unknown> = {
    id: factorySceneId(blueprint, input.lesson),
    type: "interactive",
    title: blueprint.objective || input.lesson.title || "交互教具",
    content: {
      type: "interactive",
      html,
      blueprint,
    },
    actions: [
      {
        type: "speech",
        text: buildSpeech(blueprint, input.lesson),
      },
    ],
  };

  return {
    scene,
    html,
    repaired,
    warnings,
  };
}

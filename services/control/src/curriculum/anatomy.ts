/**
 * Anatomy 互动原理剖面机服务（汲取 wheresryan22/anatomy SKILL.md 工程范式）。
 *
 * 将抽象概念转译为一台「桌面等距精密机械实验装置」（Interactive Isometric Working Machine）：
 * - 真实实体零件隐喻（厚底座脚垫、刻度导轨、拨杆/旋钮/滑块、透明剖面窗、指针表盘、弹簧/阀门）；
 * - 莱茵生命暖纸四阶明暗等距投影（30° iso(x,y,z)、#faf9f5 纸底、#18181b 轮廓、#ff5500 信号橙）；
 * - 单一纯 JS 物理/机制状态模型同时驱动 SVG 零件平稳缓动与实时数值/因果读数；
 * - 采用「极短 JSON 元信息块 + 原始 HTML 代码块」非转义输出，避免 JSON 转义长 HTML 导致慢或解析失败；
 * - 100% 自包含单文件 HTML（零外部 CDN 脚本/样式阻塞，运行于 sandbox="allow-scripts" iframe）。
 */
import { randomUUID } from "node:crypto";
import { ApiFailure } from "../api/errors";
import type { ModelService } from "./models";
import { lensSpecOf } from "./profiler";
import type { CurriculumStore } from "./store";
import { toPublicView } from "./store";
import {
  ensureLearnerProfile,
  isRecord,
  nowIso,
  text,
  type CurriculumProject,
  type CurriculumPublicView,
  type TutorAnatomyArtifact,
} from "./types";

const ANATOMY_SYSTEM = `你是 ReinLab 的 Anatomy 互动原理剖面机工程师（遵循 wheresryan22/anatomy 规范）。
把抽象概念做成一个**精炼、可亲手拨动的桌面等距机械实验装置**（单文件 HTML，严格控制在 150~220 行内，高效优雅、绝不啰嗦）。

视觉与工程铁律：
1. **等距实体仪器感（莱茵生命暖纸风）**：
   - 背景 \`#faf9f5\`，线条 \`#18181b\`（1.5px），四阶立体明暗：顶面 \`#fffdf8\`、左面 \`#ede8dc\`、右面 \`#dad3c3\`、信号橙 \`#ff5500\`、通过绿 \`#16a34a\`、阻断红 \`#dc2626\`、冷蓝 \`#2563eb\`。
   - 用一个极简 JS 函数 \`iso(x,y,z)\`（30°等距投影）和 \`box(x,y,z,w,d,h,top,left,right)\` 拼装出厚底座、刻度导轨、活动滑块/阀门/插槽/指针表盘（总零件数 12~24 个，按 x+y 画家顺序渲染，层次立体干净）。
2. **单一状态模型驱动一切**：
   - 底部或顶部配 2~3 个清晰的交互控件（滑块或拨档开关）+ 实时读数卡片（Live Readout）+ 一句实时因果解释；
   - 控件变化时，用 \`requestAnimationFrame\` 平滑缓动（lerp）更新 SVG 零件位置/颜色/指针角度/流光脉冲，且所有实时读数由同一 \`state\` 算出。
3. **100% 离线自包含与隔离作用域**：禁止任何外部 http(s) 脚本/样式/字体链接；\`html,body{margin:0;height:100%;overflow:hidden;background:#faf9f5}\`，主画布自适应居中填满容器；**所有 JS 必须包在 \`(() => { ... })();\` IIFE 内并用 \`addEventListener\` 绑定控件事件，绝不在全局声明 \`top\` / \`name\` / \`status\` 等与 \`window\` 冲突的标识符**。

请严格按以下两段格式输出（不要输出任何其他前后缀说明）：
\`\`\`json
{"title":"仪器名(<=16字)","metaphor":"物理机械隐喻(<=18字)","controlsHint":"一句话操作指引(<=42字)"}
\`\`\`
\`\`\`html
<!doctype html>
<html lang="zh-CN">...完整自包含可运行代码...</html>
\`\`\``;

/** 剥离外部脚本/样式外链，确保沙盒 iframe 零网络阻塞、离线秒开。 */
export function sanitizeAnatomyHtml(rawHtml: string): string {
  let html = String(rawHtml || "").trim();
  const fenced = html.match(/```html\s*([\s\S]*?)```/i);
  if (fenced) html = fenced[1].trim();
  html = html.replace(
    /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\/[^"']*["'][^>]*>\s*<\/script>/gi,
    "",
  );
  html = html.replace(
    /<link\b[^>]*\bhref\s*=\s*["']https?:\/\/[^"']*["'][^>]*\/?>/gi,
    "",
  );
  // 若无 HTML 内联属性 on*="..."，自动把裸 <script> 包进 IIFE，彻底根治 const top / name / status 与 window 全局重名报错
  if (!/<[^>]+\s+on(?:click|change|input)\s*=\s*["']/i.test(html)) {
    html = html.replace(
      /<script(?![^>]*\b(?:src|type\s*=\s*["'](?:module|application\/json)["']))([^>]*)>([\s\S]*?)<\/script>/gi,
      (_m, attrs: string, code: string) => {
        const trimmed = String(code || "").trim();
        if (!trimmed || /^\(?function\s*\(|^\(\s*\(\s*\)\s*=>/.test(trimmed)) {
          return `<script${attrs}>${code}</script>`;
        }
        return `<script${attrs}>\n(() => {\n${trimmed}\n})();\n</script>`;
      },
    );
  }
  if (!/<html[\s>]/i.test(html)) {
    html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#faf9f5">${html}</body></html>`;
  }
  return html.slice(0, 60_000);
}

/** 解析非转义双块输出（```json ...``` + ```html ...```），同时兼容直接返回 JSON 对象。 */
export function parseAnatomyOutput(raw: unknown): {
  title: string;
  metaphor: string;
  controlsHint: string;
  html: string;
} {
  if (isRecord(raw)) {
    return {
      title: text(raw.title, 80),
      metaphor: text(raw.metaphor, 80),
      controlsHint: text(raw.controlsHint, 160),
      html: typeof raw.html === "string" ? raw.html : "",
    };
  }
  const s = String(raw ?? "");
  let meta: Record<string, unknown> = {};
  const jsonMatch = s.match(/```json\s*([\s\S]*?)```/i);
  if (jsonMatch) {
    try {
      const p = JSON.parse(jsonMatch[1].trim());
      if (isRecord(p)) meta = p;
    } catch {
      /* ignore */
    }
  }
  const htmlMatch = s.match(/```html\s*([\s\S]*?)```/i);
  let html = htmlMatch ? htmlMatch[1].trim() : "";
  if (!html) {
    const docIdx = s.search(/<!doctype\s+html|<html[\s>]/i);
    if (docIdx >= 0) html = s.slice(docIdx).replace(/```\s*$/, "").trim();
  }
  return {
    title: text(meta.title, 80),
    metaphor: text(meta.metaphor, 80),
    controlsHint: text(meta.controlsHint, 160),
    html,
  };
}

export interface AnatomyGenerateInput {
  concept: string;
  contextText?: string;
  turnAt?: string;
  force?: boolean;
}

export interface AnatomyService {
  generate: (
    accountId: string,
    dossierId: string,
    nodeId: string,
    input: AnatomyGenerateInput,
  ) => Promise<{
    artifact: TutorAnatomyArtifact;
    project: CurriculumPublicView;
  }>;
}

export function createAnatomyService(deps: {
  store: CurriculumStore;
  models: ModelService;
}): AnatomyService {
  const generate: AnatomyService["generate"] = async (
    accountId,
    dossierId,
    nodeId,
    input,
  ) => {
    const base: CurriculumProject = await deps.store.read(accountId, dossierId);
    const node = base.nodes.find((n) => n.id === nodeId);
    if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
    if (node.status === "locked")
      throw new ApiFailure("NODE_LOCKED", 409, "该单元尚未解锁。");

    const concept = text(input.concept, 400);
    if (!concept)
      throw new ApiFailure("EMPTY_CONCEPT", 400, "请说明要制作原理剖面机的概念。");

    const contextText = text(input.contextText, 1_200);
    const lens = lensSpecOf(base);
    const profile = ensureLearnerProfile(base);

    const boundIds = new Set(node.boundMaterials ?? []);
    const excerpts = base.materials
      .filter((m) => m.status === "kept" && (boundIds.has(m.id) || !!m.excerpt))
      .slice(0, 2)
      .map((m) => `[${m.id}] ${m.title}${m.excerpt ? `\n${m.excerpt.slice(0, 700)}` : ""}`)
      .join("\n\n");

    const userPrompt = `学科：${base.subject}（${lens.label}）
当前单元：${node.id}《${node.title}》 · 难度档：${profile.calibratedDifficulty}
推荐物理仪器隐喻：${lens.anatomyMetaphorHint}

要做成桌面等距机械原理剖面机的核心概念：
${concept}
${contextText ? `\n伴学背景：\n${contextText}` : ""}
${excerpts ? `\n课程材料锚点：\n${excerpts}` : ""}

请用紧凑优雅的 150~220 行单文件 HTML 实现这台桌面等距机械装置（2~3 个交互控件 + 平滑联动动画 + 实时仪表读数）。`;

    const res = await deps.models.callLLM<unknown>(accountId, {
      system: ANATOMY_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
      json: false,
      temperature: 0.4,
      maxTokens: 4_500,
      preferStrong: true,
      purpose: `anatomy:${nodeId}`,
    });

    const parsed = parseAnatomyOutput(res.content);
    if (!parsed.html || parsed.html.length < 120) {
      throw new ApiFailure(
        "ANATOMY_GENERATION_FAILED",
        502,
        "原理剖面机生成内容不完整，请重试。",
      );
    }

    const artifact: TutorAnatomyArtifact = {
      id: `anat-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
      title: parsed.title || `${concept.slice(0, 14)} · 原理机`,
      metaphor: parsed.metaphor || "等距机械剖面实验台",
      concept,
      controlsHint:
        parsed.controlsHint || "拖动控制滑块或拨动开关，观察仪表读数与内部零件联动。",
      html: sanitizeAnatomyHtml(parsed.html),
      model: res.model,
      createdAt: nowIso(),
    };

    const saved = await deps.store.mutate(accountId, dossierId, (current) => {
      const bucket = (current.anatomies ??= {});
      const list = (bucket[nodeId] ??= []);
      list.push(artifact);
      if (list.length > 12) list.splice(0, list.length - 12);
      if (input.turnAt) {
        const turns = current.tutor[nodeId] ?? [];
        const hit = [...turns]
          .reverse()
          .find((t) => t.role === "assistant" && t.at === input.turnAt);
        if (hit) hit.anatomy = artifact;
      }
    });

    return {
      artifact,
      project: toPublicView(saved),
    };
  };

  return { generate };
}

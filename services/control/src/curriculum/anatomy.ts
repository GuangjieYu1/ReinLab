/**
 * Anatomy 互动原理剖面机服务（汲取 wheresryan22/anatomy SKILL.md 工程范式）。
 *
 * 将抽象概念转译为一台「桌面等距精密机械实验装置」（Interactive Isometric Working Machine）：
 * - 真实实体零件隐喻（厚底座脚垫、刻度导轨、拨杆/旋钮/滑块、透明剖面窗、指针表盘、弹簧/阀门）；
 * - 莱茵生命暖纸四阶明暗等距投影（30° iso(x,y,z)、#faf9f5 纸底、#18181b 轮廓、#ff5500 信号橙）；
 * - 内置精简等距绘制骨架与引线标注规范（callout），减少冗余样板代码、显著提速并避免斜面压字；
 * - 支持 SSE 实时流式阶段回调（构思机械隐喻 → 绘制等距零件 → 编写交互状态模型 → 沙盒封装）；
 * - 100% 自包含单文件 HTML（零外部 CDN 脚本/样式阻塞，裸脚本自动隔离 IIFE，运行于 sandbox="allow-scripts" iframe）。
 */
import { randomUUID } from "node:crypto";
import { ApiFailure } from "../api/errors";
import type { ModelService } from "./models";
import { lensSpecOf } from "./profiler";
import { buildTeachingBrief } from "./cognitive";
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
把抽象概念做成一个**精炼、可亲手拨动的桌面等距机械实验装置**（单文件 HTML，严格控制在 120~185 行内，紧凑高效、秒级生成）。

视觉与工程铁律：
1. **等距实体仪器感（莱茵生命暖纸风）**：
   - 背景 \`#faf9f5\`，线条 \`#18181b\`（1.5px），四阶立体明暗：顶面 \`#fffdf8\`、左面 \`#ede8dc\`、右面 \`#dad3c3\`、信号橙 \`#ff5500\`、通过绿 \`#16a34a\`、阻断红 \`#dc2626\`、冷蓝 \`#2563eb\`。
   - 直接复用下列极简辅助思路写内联 JS（切勿手写几百行死坐标）：
     - \`const iso=(x,y,z)=>[ox+(x-y)*0.866, oy+(x+y)*0.5-z]\`（30°等距投影）；
     - \`box(x,y,z,w,d,h,cTop,cLeft,cRight)\`：按画家顺序（x+y 从小到大、z 从底到顶）画厚底座、导轨、滑块、阀门、指示灯与指针表盘（10~18 个核心立体零件即可）；
     - **文字防压线铁律**：零件标注尽量用外侧水平引线（\`callout(px,py,lx,ly,label)\`：从零件点拉一根细线到空白处再放水平中文标签）或放在平直底栏/读数卡中，严禁把长中文直接硬压在狭小等距斜面上！
2. **单一状态模型驱动一切**：
   - 控件区放 2~3 个清晰控件（滑块/开关/按钮）+ 右侧或底部「LIVE READOUT」实时数值与一句因果解释；
   - 控件变化时，用 \`requestAnimationFrame\` 平滑缓动（lerp）更新 SVG 零件位置/颜色/指针角度，所有读数由同一 \`state\` 算出。
3. **100% 离线自包含与隔离作用域**：禁止任何外部 http(s) 链接；\`html,body{margin:0;height:100%;overflow:hidden;background:#faf9f5}\`；**全部 JS 包在 \`(() => { ... })();\` IIFE 内并用 \`addEventListener\` 绑定事件，绝不声明全局 \`top/name/status\`**。

请严格按以下两段格式输出（不要输出任何额外说明）：
\`\`\`json
{"title":"仪器名(<=16字)","metaphor":"物理机械隐喻(<=18字)","controlsHint":"一句话操作指引(<=42字)"}
\`\`\`
\`\`\`html
<!doctype html>
<html lang="zh-CN">...完整自包含可运行代码...</html>
\`\`\``;

/** 剥离外部脚本/样式外链，并对裸内联脚本做 IIFE 作用域隔离。 */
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

export interface AnatomyProgressEvent {
  stage: "metaphor" | "geometry" | "interactive" | "sanitize";
  label: string;
  pct: number;
  chars: number;
  title?: string;
  metaphor?: string;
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
    options?: { onProgress?: (event: AnatomyProgressEvent) => void; signal?: AbortSignal },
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
    options,
  ) => {
    const base: CurriculumProject = await deps.store.read(accountId, dossierId);
    const node = base.nodes.find((n) => n.id === nodeId);
    if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
    if (node.status === "locked")
      throw new ApiFailure("NODE_LOCKED", 409, "该单元尚未解锁。");

    const concept = text(input.concept, 400);
    if (!concept)
      throw new ApiFailure("EMPTY_CONCEPT", 400, "请说明要制作原理剖面机的概念。");

    const contextText = text(input.contextText, 1_100);
    const lens = lensSpecOf(base);
    const profile = ensureLearnerProfile(base);

    const boundIds = new Set(node.boundMaterials ?? []);
    const excerpts = base.materials
      .filter((m) => m.status === "kept" && (boundIds.has(m.id) || !!m.excerpt))
      .slice(0, 2)
      .map((m) => `[${m.id}] ${m.title}${m.excerpt ? `\n${m.excerpt.slice(0, 600)}` : ""}`)
      .join("\n\n");

    const userPrompt = `学科：${base.subject}（${lens.label}）
当前单元：${node.id}《${node.title}》 · 难度档：${profile.calibratedDifficulty}
推荐物理仪器隐喻：${lens.anatomyMetaphorHint}
${buildTeachingBrief(profile, "anatomy")}

要做成桌面等距机械原理剖面机的核心概念：
${concept}
${contextText ? `\n伴学背景：\n${contextText}` : ""}
${excerpts ? `\n课程材料锚点：\n${excerpts}` : ""}

请用紧凑优雅的 120~185 行单文件 HTML 实现这台桌面等距机械装置（2~3 个交互控件 + 平滑联动动画 + 外侧引线防压字标签 + 实时仪表读数）。`;

    const onProgress = options?.onProgress;
    onProgress?.({
      stage: "metaphor",
      label: "正在构思物理机械隐喻与等距结构…",
      pct: 12,
      chars: 0,
    });

    let acc = "";
    let lastEmitAt = 0;
    let lastStage: AnatomyProgressEvent["stage"] = "metaphor";
    let detectedTitle = "";
    let detectedMetaphor = "";

    const handleDelta = onProgress
      ? (delta: string) => {
          acc += delta;
          if (!detectedTitle) {
            const tm = acc.match(/"title"\s*:\s*"([^"]{2,40})"/);
            if (tm) detectedTitle = tm[1];
          }
          if (!detectedMetaphor) {
            const mm = acc.match(/"metaphor"\s*:\s*"([^"]{2,40})"/);
            if (mm) detectedMetaphor = mm[1];
          }

          const hasScript = /<script[\s>]/i.test(acc);
          const hasHtml = /<!doctype\s+html|<html[\s>]|<svg[\s>]/i.test(acc);
          const stage: AnatomyProgressEvent["stage"] = hasScript
            ? "interactive"
            : hasHtml
              ? "geometry"
              : "metaphor";

          const now = Date.now();
          const stageChanged = stage !== lastStage;
          if (!stageChanged && now - lastEmitAt < 320) return;
          lastEmitAt = now;
          lastStage = stage;
          const label =
            stage === "interactive"
              ? "正在编写单一状态物理模型与联动读数…"
              : stage === "geometry"
                ? "正在构建 30° 等距机械零件与表盘…"
                : "正在构思物理机械隐喻与控制面板…";
          const pct = Math.min(
            92,
            stage === "interactive"
              ? 62 + Math.round(Math.min(30, (acc.length - 3000) / 140))
              : stage === "geometry"
                ? 30 + Math.round(Math.min(30, acc.length / 110))
                : 15 + Math.round(Math.min(14, acc.length / 40)),
          );
          onProgress({
            stage,
            label,
            pct: Math.max(14, pct),
            chars: acc.length,
            ...(detectedTitle ? { title: detectedTitle } : {}),
            ...(detectedMetaphor ? { metaphor: detectedMetaphor } : {}),
          });
        }
      : undefined;

    const res = await deps.models.callLLM<unknown>(accountId, {
      system: ANATOMY_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
      json: false,
      temperature: 0.38,
      maxTokens: 3_600,
      preferFastInteractive: true,
      ...(handleDelta ? { onDelta: handleDelta } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      purpose: `anatomy:${nodeId}`,
    });

    onProgress?.({
      stage: "sanitize",
      label: "正在校验沙盒安全并封装独立运行环境…",
      pct: 96,
      chars: acc.length,
      ...(detectedTitle ? { title: detectedTitle } : {}),
      ...(detectedMetaphor ? { metaphor: detectedMetaphor } : {}),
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

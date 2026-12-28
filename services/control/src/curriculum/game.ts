/**
 * Game-Anything 单元实战微游戏引擎（汲取 HKUDS/Game-Anything 范式）。
 *
 * 核心原则：
 * 1. 「学科规则即游戏机制」（Rule-IS-Mechanic）：严禁做成选择题/抽认卡套皮，必须把本单元的
 *    真实公理/协议/因果机制编译成一个可交互、有明确胜负与实时反馈的浏览器微游戏；
 * 2. 莱茵生命视觉与 100% 离线单文件沙盒（无外部 CDN，IIFE 作用域隔离，注入运行时异常哨兵）；
 * 3. 内置 6 项 `ga verify` 自动验收门禁（含 Node vm.Script 真语法编译检验），不达标自动触发
 *    1 轮定向修复重编译，确保交给用户的关卡开箱可玩；
 * 4. SSE 实时流式 4 阶段编译进度 + 胜负战报回流伴学与后台侧写闭环。
 */
import { randomUUID } from "node:crypto";
import vm from "node:vm";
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
  type CurriculumNode,
  type CurriculumProject,
  type CurriculumPublicView,
  type DisciplineLensId,
  type GameVerifyCheck,
  type TutorGameArtifact,
} from "./types";

const DISCIPLINE_GAME_ARCHETYPE: Record<DisciplineLensId, string> = {
  cs_systems:
    "实时状态机/协议调度值班台：展示节点拓扑、网络分区剪断/恢复开关、心跳/报文流与任期计数器，玩家通过手动切换分区/节点故障/触发选举或提交日志，在 3 个递增任务中守住系统安全不变量（Safety/Liveness）。",
  social_econ:
    "宏观传导与政策稳压调度台：展示实时仪表盘（通胀/产出缺口/名义利率/实际利率/下限约束）与多季度冲击波，玩家每季度拨动利率/预期引导阀门，在 6~8 季度内抵御外生冲击并避免掉入零利率陷阱或失控滞胀。",
  math_formal:
    "集合/公理闭包装配实验台：给出可点击切换的样本空间分区、集合族槽位或概率质量分配滑块，实时校验公理（如 σ-代数补集与并集封闭、Kolmogorov 非负规范可加性、反例构造），完成 3 关逐步升级的构造挑战。",
  life_natural:
    "细胞调控/代谢流水线调度台：可视化上游底物/信号波、阻遏蛋白/激活蛋白结合位点与下游酶/ATP 产线，面对 3 轮环境突变或基因突变事件，玩家调控开关或信号分子维持细胞稳态与能量红线。",
  humanities_lang:
    "语料/语法槽位译码工坊：展示真实词干/符号/语素卡与语法格位/词序轨道，玩家点击或排列词素块完成 3 份递增难度的铭文/句法解码任务，实时标出格位/人称/形态一致性的物理校验灯。",
  general:
    "规则驱动因果实验沙盒：把本单元最核心的 2~3 条规则映射为可操控的图形部件与指标表盘，通过 3 个递增任务亲手触发正负反馈并避免违例。",
};

const GAME_SYSTEM = `你是 ReinLab 的 Game-Anything 学科实战游戏总设计师（借鉴 HKUDS/Game-Anything 原则）。
你的任务是把当前学习单元的核心规则，编译成一个**真正可玩、紧凑、高完成度**的单文件 HTML5 浏览器实战小游戏（严格控制在 160~240 行内，不要写冗余废话）。

绝对铁律：
1. **学科规则即核心机制（严格禁止做成 A/B/C/D 选择题或问答卡片！）**：
   - 玩家必须通过**直接操控舞台物件**（点击节点/切分区/拼装集合或语素块/拨动阀门/推演回合）来触发真实的学科因果机制。
   - 舞台必须有主视觉 <svg> 或 <canvas>（宽敞清晰、居中展示），配顶部 HUD（当前关卡/进度、核心指标/HP、重开按钮）和底部/右侧操作控制台。
   - 必须有 **3 个递增小任务/回合（或 6 回合稳态挑战）**、清晰的 **通关（WIN）与违例失败（LOSE）** 判定，以及一键 **重开本关 / 重新挑战** 按钮。
2. **莱茵生命工业仪器美学**：
   - 暖纸底 #faf9f5、墨黑线 #18181b（1.5px）、卡片 #fffdf8、信号橙 #ff5500、通过绿 #16a34a、告警红 #dc2626、信息蓝 #2563eb；
   - html,body{margin:0;height:100%;overflow:hidden;background:#faf9f5;color:#18181b;font-family:system-ui,-apple-system,sans-serif}，布局在 860×560 视口内一屏完整呈现，不裁切按钮，不产生页面外滚动。
3. **100% 离线自包含 + 隔离作用域 + 战报回传**：
   - 禁止任何外部 http(s) 脚本/字体/样式；
   - 所有 JS 包在 (() => { ... })(); IIFE 内，用 addEventListener 绑定事件，严禁声明全局 top/name/status；
   - 当玩家**通关**或**失败**时，必须调用：
     try { window.parent.postMessage({ type: 'reinlab:game-result', status: 'win'|'lose', score: Number, maxScore: Number, roundsCleared: Number, ruleViolated: String, mistakeSummary: String }, '*'); } catch (_) {}
     同时在游戏界面内也清晰显示胜负结语与「再玩一次」按钮。

请严格按以下两段格式输出（不要输出任何额外解释）：
\`\`\`json
{"title":"关卡名(<=14字)","tagline":"一句话卖点(<=22字)","mechanic":"核心规则如何变成操作机制(<=36字)","objective":"通关条件与简明操作指引(<=48字)"}
\`\`\`
\`\`\`html
<!doctype html>
<html lang="zh-CN">...完整自包含可运行游戏代码...</html>
\`\`\``;

const RUNTIME_SENTINEL_SCRIPT = `<script>
(() => {
  const send = (payload) => { try { window.parent.postMessage(payload, '*'); } catch (_) {} };
  window.addEventListener('error', (ev) => {
    send({ type: 'reinlab:game-error', message: String(ev.message || '运行时异常') });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    send({ type: 'reinlab:game-error', message: String(ev.reason?.message || ev.reason || '异步异常') });
  });
  window.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      const hasStage = !!document.querySelector('svg, canvas');
      const controls = document.querySelectorAll('button, input, select, [role="button"]').length;
      send({ type: 'reinlab:game-ready', hasStage, controls });
    }, 80);
  });
})();
</script>`;

/** 剥离外部脚本/样式、隔离裸脚本作用域，并注入轻量运行时错误哨兵。 */
export function sanitizeGameHtml(rawHtml: string): string {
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
  if (!html.includes("reinlab:game-ready")) {
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `${RUNTIME_SENTINEL_SCRIPT}\n</head>`);
    } else if (/<body[\s>]/i.test(html)) {
      html = html.replace(/<body([^>]*)>/i, `<body$1>\n${RUNTIME_SENTINEL_SCRIPT}`);
    } else {
      html = `${RUNTIME_SENTINEL_SCRIPT}\n${html}`;
    }
  }
  return html.slice(0, 75_000);
}

/** 6 项 `ga verify` 自动验收门禁：零外链、视觉舞台、JS 真语法编译、反选择题套皮、胜负重开闭环、战报桥接。 */
export function verifyGameHtml(html: string): {
  passed: boolean;
  score: number;
  total: number;
  checks: GameVerifyCheck[];
  hardFailures: string[];
} {
  const src = String(html || "");
  const checks: GameVerifyCheck[] = [];

  // 1. 零外链离线沙盒
  const hasExternal = /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']https?:\/\//i.test(src);
  checks.push({
    id: "offline_sandbox",
    label: "离线零外链",
    ok: !hasExternal && src.length > 400,
    detail: hasExternal ? "检测到外部 CDN 脚本或样式" : "100% 单文件离线自包含",
  });

  // 2. 可交互视觉舞台（SVG/Canvas + 控件）
  const hasVisual = /<(?:svg|canvas)\b/i.test(src);
  const hasInteractive =
    /<(?:button|input|select)\b/i.test(src) ||
    /addEventListener\s*\(\s*['"](?:click|pointerdown|mousedown|input|change|keydown)/i.test(src);
  checks.push({
    id: "playable_stage",
    label: "图形舞台与控件",
    ok: hasVisual && hasInteractive,
    detail:
      hasVisual && hasInteractive
        ? "包含主图形舞台与实时交互控件"
        : !hasVisual
          ? "缺少 <svg> 或 <canvas> 图形舞台"
          : "缺少可交互按钮/滑块或事件绑定",
  });

  // 3. Node vm.Script 真实 JS 语法校验
  const scriptMatches = [
    ...src.matchAll(
      /<script(?![^>]*\b(?:src|type\s*=\s*["'](?:module|application\/json)["']))[^>]*>([\s\S]*?)<\/script>/gi,
    ),
  ];
  let syntaxOk = scriptMatches.length > 0;
  let syntaxDetail = `已编译校验 ${scriptMatches.length} 段内联脚本`;
  for (let i = 0; i < scriptMatches.length; i += 1) {
    const code = scriptMatches[i][1].trim();
    if (!code) continue;
    try {
      new vm.Script(code, { filename: `game-script-${i}.js` });
    } catch (err) {
      syntaxOk = false;
      syntaxDetail = `JS 语法错误：${err instanceof Error ? err.message : String(err)}`;
      break;
    }
  }
  if (!scriptMatches.length) syntaxDetail = "缺少游戏逻辑 <script>";
  checks.push({
    id: "js_syntax",
    label: "脚本语法编译",
    ok: syntaxOk,
    detail: syntaxDetail,
  });

  // 4. 反选择题套皮检测
  const radioCount = (src.match(/type\s*=\s*["']radio["']/gi) || []).length;
  const quizSkin =
    radioCount >= 3 ||
    (/下一题|单选题|正确答案是/i.test(src) && !/requestAnimationFrame|setInterval|<canvas|viewBox/i.test(src));
  checks.push({
    id: "rule_is_mechanic",
    label: "规则即机制（非选择题）",
    ok: !quizSkin,
    detail: quizSkin ? "疑似选择题套皮而非规则驱动机制" : "通过学科机制交互检测",
  });

  // 5. 胜负判定 + 重开闭环
  const hasWinLose =
    /(?:win|victory|cleared|通关|成功|达成)/i.test(src) &&
    /(?:lose|fail|gameover|违例|失败|崩溃|超限|重置|重开|restart|reset)/i.test(src);
  const hasReset = /(?:restart|reset|重开|再玩|重置)/i.test(src);
  checks.push({
    id: "win_lose_loop",
    label: "胜负与重开闭环",
    ok: hasWinLose && hasReset,
    detail:
      hasWinLose && hasReset
        ? "具备清晰胜负条件与一键重开逻辑"
        : "缺少明确的胜负判定或重开机制",
  });

  // 6. 战报回传伴学桥接
  const hasTelemetry = /reinlab:game-result/i.test(src) && /postMessage/i.test(src);
  checks.push({
    id: "telemetry_bridge",
    label: "战报回流伴学",
    ok: hasTelemetry,
    detail: hasTelemetry ? "已接入 reinlab:game-result 战报协议" : "未检测到战报回传（不影响本地试玩）",
  });

  const score = checks.filter((c) => c.ok).length;
  const hardIds = new Set(["offline_sandbox", "playable_stage", "js_syntax", "rule_is_mechanic", "win_lose_loop"]);
  const hardFailures = checks.filter((c) => hardIds.has(c.id) && !c.ok).map((c) => `${c.label}：${c.detail}`);
  return {
    passed: hardFailures.length === 0,
    score,
    total: checks.length,
    checks,
    hardFailures,
  };
}

export function parseGameOutput(raw: unknown): {
  title: string;
  tagline: string;
  mechanic: string;
  objective: string;
  html: string;
} {
  if (isRecord(raw)) {
    return {
      title: text(raw.title, 40),
      tagline: text(raw.tagline, 60),
      mechanic: text(raw.mechanic, 120),
      objective: text(raw.objective, 160),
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
    title: text(meta.title, 40),
    tagline: text(meta.tagline, 60),
    mechanic: text(meta.mechanic, 120),
    objective: text(meta.objective, 160),
    html,
  };
}

export interface GameProgressEvent {
  stage: "design" | "stage" | "loop" | "verify";
  label: string;
  pct: number;
  chars: number;
  title?: string;
  mechanic?: string;
}

export interface GameGenerateInput {
  focusConcept?: string;
  force?: boolean;
}

export interface GameService {
  generate: (
    accountId: string,
    dossierId: string,
    nodeId: string,
    input: GameGenerateInput,
    options?: { onProgress?: (event: GameProgressEvent) => void; signal?: AbortSignal },
  ) => Promise<{
    artifact: TutorGameArtifact;
    project: CurriculumPublicView;
  }>;
}

function summarizeNodeAnchors(node: CurriculumNode): string {
  const pack = node.anchors;
  if (!pack) return "";
  const lines: string[] = [];
  for (const tb of (pack.textbookAnchors || []).slice(0, 2)) {
    lines.push(`- 教材《${tb.sourceTitle}》${tb.sectionTitle ? `(${tb.sectionTitle})` : ""}：${text(tb.verbatimExcerpt, 180)}`);
  }
  for (const rp of (pack.repoAnchors || []).slice(0, 1)) {
    lines.push(`- 代码 ${rp.repo}/${rp.filePath}：${text(rp.symbolNotes || rp.verbatimCode, 160)}`);
  }
  return lines.join("\n");
}

export function createGameService(deps: {
  store: CurriculumStore;
  models: ModelService;
}): GameService {
  const generate: GameService["generate"] = async (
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

    const existing = base.games?.[nodeId] ?? [];
    const focusConcept = text(input.focusConcept, 200);
    if (!input.force && !focusConcept && existing.length > 0) {
      return {
        artifact: existing[existing.length - 1],
        project: toPublicView(base),
      };
    }

    const lens = lensSpecOf(base);
    const profile = ensureLearnerProfile(base);
    const archetype = DISCIPLINE_GAME_ARCHETYPE[lens.id] || DISCIPLINE_GAME_ARCHETYPE.general;
    const anchorSummary = summarizeNodeAnchors(node);
    const lessonTitles = (node.lessons || [])
      .slice(0, 6)
      .map((l) => `${l.no} ${l.title}`)
      .join("；");
    const blindSpots = (profile.recurringBlindSpots || []).slice(0, 4).join("、");

    const userPrompt = [
      `学科主题：${base.subject}`,
      `学科思维魂：${lens.label}（${lens.focus}）`,
      `推荐游戏机制原型：${archetype}`,
      `当前单元：${node.id} · ${node.title}`,
      node.objectives?.length ? `单元学习目标：${node.objectives.slice(0, 4).join("；")}` : "",
      lessonTitles ? `本单元核心微课：${lessonTitles}` : "",
      focusConcept ? `本次特别聚焦概念/错因：${focusConcept}` : "",
      `学习者档位：${profile.calibratedDifficulty}${blindSpots ? `；近期高频盲点（可设计进关卡陷阱中）：${blindSpots}` : ""}`,
      buildTeachingBrief(profile, "game"),
      anchorSummary ? `真实原书/代码参考片段：\n${anchorSummary}` : "",
      "请直接输出 ```json 元信息 + ```html 完整可运行微游戏（紧凑 160~240 行，确保零语法错误、一屏可玩、有趣且硬核）。",
    ]
      .filter(Boolean)
      .join("\n");

    const onProgress = options?.onProgress;
    onProgress?.({
      stage: "design",
      label: "正在将单元公理转译为可玩游戏机制…",
      pct: 10,
      chars: 0,
    });

    let acc = "";
    let lastEmitAt = 0;
    let lastStage: GameProgressEvent["stage"] = "design";
    let detectedTitle = "";
    let detectedMechanic = "";

    const handleDelta = onProgress
      ? (delta: string) => {
          acc += delta;
          if (!detectedTitle) {
            const tm = acc.match(/"title"\s*:\s*"([^"]{2,36})"/);
            if (tm) detectedTitle = tm[1];
          }
          if (!detectedMechanic) {
            const mm = acc.match(/"mechanic"\s*:\s*"([^"]{2,60})"/);
            if (mm) detectedMechanic = mm[1];
          }
          const hasScript = /<script[\s>]/i.test(acc);
          const hasHtml = /<!doctype\s+html|<html[\s>]|<(?:svg|canvas)[\s>]/i.test(acc);
          const stage: GameProgressEvent["stage"] = hasScript
            ? "loop"
            : hasHtml
              ? "stage"
              : "design";
          const now = Date.now();
          const changed = stage !== lastStage;
          if (!changed && now - lastEmitAt < 320) return;
          lastEmitAt = now;
          lastStage = stage;

          const label =
            stage === "loop"
              ? "正在编写核心规则校验与胜负循环…"
              : stage === "stage"
                ? "正在构建交互图形舞台与 HUD 控制台…"
                : "正在设计学科规则与关卡机制…";
          const pct = Math.min(
            88,
            stage === "loop"
              ? 56 + Math.round(Math.min(32, Math.max(0, acc.length - 3200) / 140))
              : stage === "stage"
                ? 28 + Math.round(Math.min(26, acc.length / 130))
                : 14 + Math.round(Math.min(12, acc.length / 40)),
          );
          onProgress({
            stage,
            label,
            pct: Math.max(12, pct),
            chars: acc.length,
            ...(detectedTitle ? { title: detectedTitle } : {}),
            ...(detectedMechanic ? { mechanic: detectedMechanic } : {}),
          });
        }
      : undefined;

    const res = await deps.models.callLLM<unknown>(accountId, {
      system: GAME_SYSTEM,
      messages: [{ role: "user", content: userPrompt }],
      json: false,
      temperature: 0.42,
      maxTokens: 5_200,
      preferFastInteractive: true,
      ...(handleDelta ? { onDelta: handleDelta } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      purpose: `game:${nodeId}`,
    });

    let parsed = parseGameOutput(res.content);
    let html = sanitizeGameHtml(parsed.html);

    onProgress?.({
      stage: "verify",
      label: "正在执行 6 项 ga verify 门禁（含 JS 语法编译校验）…",
      pct: 91,
      chars: acc.length,
      ...(parsed.title ? { title: parsed.title } : {}),
      ...(parsed.mechanic ? { mechanic: parsed.mechanic } : {}),
    });

    let v = verifyGameHtml(html);
    let repaired = false;

    // 1 轮自动修复：若有硬门禁未过（如 JS 语法错或缺少图形舞台/胜负闭环），直接回炉修一次
    if (!v.passed) {
      onProgress?.({
        stage: "verify",
        label: `ga verify 发现 ${v.hardFailures.length} 项硬问题，正在自动修复重编译…`,
        pct: 94,
        chars: acc.length,
        ...(parsed.title ? { title: parsed.title } : {}),
      });
      const repairRes = await deps.models.callLLM<unknown>(accountId, {
        system: GAME_SYSTEM,
        messages: [
          { role: "user", content: userPrompt },
          { role: "assistant", content: String(res.content ?? "").slice(0, 12_000) },
          {
            role: "user",
            content: `上面的关卡代码未通过 ga verify 自动门禁：\n- ${v.hardFailures.join("\n- ")}\n请直接输出修复后的完整 \`\`\`json + \`\`\`html，确保所有内联 JS 语法严格合法且包含图形舞台、胜负判定与重开按钮。`,
          },
        ],
        json: false,
        temperature: 0.25,
        maxTokens: 5_200,
        preferFastInteractive: true,
        ...(options?.signal ? { signal: options.signal } : {}),
        purpose: `game-repair:${nodeId}`,
      });
      const fixed = parseGameOutput(repairRes.content);
      const fixedHtml = sanitizeGameHtml(fixed.html);
      const fixedV = verifyGameHtml(fixedHtml);
      if (fixedV.score >= v.score) {
        parsed = {
          title: fixed.title || parsed.title,
          tagline: fixed.tagline || parsed.tagline,
          mechanic: fixed.mechanic || parsed.mechanic,
          objective: fixed.objective || parsed.objective,
          html: fixedHtml,
        };
        html = fixedHtml;
        v = fixedV;
        repaired = true;
      }
    }

    if (!html || !/<(?:svg|canvas)/i.test(html)) {
      throw new ApiFailure(
        "GAME_GENERATION_FAILED",
        502,
        "实战关卡未能生成有效的交互图形舞台，请重试。",
      );
    }

    const artifact: TutorGameArtifact = {
      id: `gm_${randomUUID().slice(0, 8)}`,
      title: parsed.title || `${node.title.slice(0, 10)}实战关卡`,
      tagline: parsed.tagline || "把核心学科规则亲手跑通的考前实战沙盒",
      mechanic: parsed.mechanic || "规则驱动实时交互机制",
      objective: parsed.objective || "操控控制台在限定回合内守住核心学科不变量并通关。",
      focusConcept: focusConcept || node.title,
      html,
      verify: {
        passed: v.passed,
        score: v.score,
        total: v.total,
        checks: v.checks,
        ...(repaired ? { repaired: true } : {}),
      },
      model: res.model,
      createdAt: nowIso(),
    };

    const updated = await deps.store.mutate(accountId, dossierId, (draft) => {
      if (!draft.games) draft.games = {};
      const list = draft.games[nodeId] ?? [];
      list.push(artifact);
      draft.games[nodeId] = list.slice(-5);
    });

    return {
      artifact,
      project: toPublicView(updated),
    };
  };

  return { generate };
}

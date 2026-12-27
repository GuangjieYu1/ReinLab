/**
 * 伴学 AI 自主白板蓝图解析、中文自动撑宽防撞字布局、增量流式解析与 draw.io XML 编译。
 *
 * 伴学导师回答时可自主决定是否附带 ```whiteboard-json ... ``` 代码块：
 * - 简单问答不附带（零打扰）；
 * - 需要几何直觉、状态机、因果环、对比矩阵、集合关系或反例对照时，
 *   AI 输出结构化蓝图（nodes + edges）。
 * - 后端支持：
 *   1) 流式阶段增量提取已生成的完整 node/edge，驱动前端 Excalidraw 边生成边「一笔一画」执笔；
 *   2) 按中文字宽自动撑宽/撑高节点框 + 自动扩距防拥挤（含箭线标签留白），杜绝文字贴边与撞字；
 *   3) 确定性编译标准 draw.io `<mxfile>` XML，供 Excalidraw 顶栏一键导出 .drawio。
 */
import { buildTeachingBrief } from "./cognitive";
import {
  isRecord,
  text,
  type CognitiveProfile,
  type LearnerProfile,
  type TutorWhiteboardSpec,
  type WhiteboardColor,
  type WhiteboardEdge,
  type WhiteboardNode,
  type WhiteboardNodeShape,
} from "./types";

const SHAPES: readonly WhiteboardNodeShape[] = [
  "rect",
  "ellipse",
  "diamond",
  "note",
  "text",
];
const COLORS: readonly WhiteboardColor[] = [
  "ink",
  "accent",
  "green",
  "blue",
  "red",
  "amber",
];

const DRAWIO_PALETTE: Record<
  WhiteboardColor,
  { fill: string; stroke: string; font: string }
> = {
  ink: { fill: "#faf9f5", stroke: "#18181b", font: "#18181b" },
  accent: { fill: "#fff1eb", stroke: "#ff5500", font: "#18181b" },
  green: { fill: "#f0fdf4", stroke: "#16a34a", font: "#14532d" },
  blue: { fill: "#eff6ff", stroke: "#2563eb", font: "#1e3a8a" },
  red: { fill: "#fef2f2", stroke: "#dc2626", font: "#7f1d1d" },
  amber: { fill: "#fffbeb", stroke: "#d97706", font: "#78350f" },
};

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 估算字符串在 14px 手绘字体下的像素宽度（区分 CJK 全角与 ASCII 半角）。 */
export function estimateTextPx(s: string, fontSize = 14): number {
  let units = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide =
      cp > 0x2e7f ||
      (cp >= 0x12000 && cp <= 0x1254f); // CJK + Cuneiform 等宽字符
    units += isWide ? 1.05 : 0.6;
  }
  return Math.ceil(units * fontSize);
}

/** 按文字实际宽度自动撑大节点框，防止中文长标签在 Excalidraw 中贴边或被裁切。 */
export function fitNodeBox(node: WhiteboardNode): WhiteboardNode {
  const lines = node.label.split(/\r?\n/).filter(Boolean);
  const rawMaxLinePx = Math.max(
    60,
    ...lines.map((line) => estimateTextPx(line, node.shape === "text" ? 15 : 14)),
  );
  if (node.shape === "text") {
    return {
      ...node,
      w: Math.max(node.w, Math.min(360, rawMaxLinePx + 20)),
      h: Math.max(node.h, lines.length * 24 + 12),
    };
  }
  // 优先允许自然折成 2 行，避免框过宽的同时保证不贴边
  const padX = node.shape === "diamond" ? 56 : node.shape === "ellipse" ? 48 : 38;
  const maxBoxW = 300;
  let targetW = Math.max(node.w, Math.min(maxBoxW, rawMaxLinePx + padX));
  if (rawMaxLinePx + padX > maxBoxW) targetW = maxBoxW;
  const innerW = Math.max(100, targetW - padX);
  let totalLines = 0;
  for (const line of lines) {
    const px = estimateTextPx(line, 14);
    totalLines += Math.max(1, Math.ceil(px / innerW));
  }
  const padY = node.shape === "diamond" ? 42 : 28;
  const targetH = Math.max(node.h, Math.min(220, totalLines * 22 + padY));
  return {
    ...node,
    w: Math.round(targetW),
    h: Math.round(targetH),
  };
}

/**
 * 确定性防撞字与箭线留白布局松弛：
 * - 先对每个节点做中文字宽自动撑框；
 * - 若任意两节点间距过窄，或带标签连线的两端节点距离不足以容纳箭线标签，
 *   则沿原有相对拓扑方向平滑推开（保持左→右 / 上→下结构不乱）。
 */
export function layoutWhiteboardSpec(
  rawNodes: WhiteboardNode[],
  edges: WhiteboardEdge[],
): WhiteboardNode[] {
  if (!rawNodes.length) return [];
  const nodes = rawNodes.map((n) => fitNodeBox({ ...n }));
  const indexById = new Map<string, number>(nodes.map((n, i) => [n.id, i]));

  // 计算每对节点之间所需的最小额外间隙（带箭线标签 / 双向边给足呼吸空间）
  const pairSet = new Set<string>(edges.map((e) => `${e.from}->${e.to}`));
  const pairGap = new Map<string, { gx: number; gy: number }>();
  for (const e of edges) {
    const a = indexById.get(e.from);
    const b = indexById.get(e.to);
    if (a === undefined || b === undefined) continue;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const isBidi = pairSet.has(`${e.to}->${e.from}`);
    const labelPx = e.label ? estimateTextPx(e.label, 12) : 0;
    const wantX = Math.max(68, labelPx > 0 ? Math.min(210, labelPx + 36) : 68);
    const wantY = Math.max(58, isBidi ? 92 : labelPx > 0 ? 78 : 58);
    const prev = pairGap.get(key);
    pairGap.set(key, {
      gx: Math.max(prev?.gx ?? 0, wantX),
      gy: Math.max(prev?.gy ?? 0, wantY),
    });
  }

  // 18 轮确定性松弛：推开任何重叠或间隙不足的节点对
  for (let iter = 0; iter < 18; iter += 1) {
    let moved = false;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i];
        const b = nodes[j];
        const special = pairGap.get(`${i}:${j}`);
        const minGapX = special?.gx ?? 44;
        const minGapY = special?.gy ?? 40;

        const acx = a.x + a.w / 2;
        const acy = a.y + a.h / 2;
        const bcx = b.x + b.w / 2;
        const bcy = b.y + b.h / 2;
        const dx = bcx - acx;
        const dy = bcy - acy;

        const needX = (a.w + b.w) / 2 + minGapX;
        const needY = (a.h + b.h) / 2 + minGapY;
        const penX = needX - Math.abs(dx);
        const penY = needY - Math.abs(dy);

        if (penX > 0 && penY > 0) {
          moved = true;
          // 按主导分离轴推开：横向排布的继续横向拉开，纵向排布的继续纵向拉开
          const pushHorizontal =
            Math.abs(dx) >= Math.abs(dy) * 0.85 || (dx === 0 && dy === 0);
          if (pushHorizontal) {
            const dir = dx >= 0 ? 1 : -1;
            const shift = Math.ceil(penX / 2) + 1;
            a.x -= dir * shift;
            b.x += dir * shift;
          } else {
            const dir = dy >= 0 ? 1 : -1;
            const shift = Math.ceil(penY / 2) + 1;
            a.y -= dir * shift;
            b.y += dir * shift;
          }
        }
      }
    }
    if (!moved) break;
  }

  // 平移回正坐标（左上留白 40px）
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const offX = minX < 40 ? 40 - minX : 0;
  const offY = minY < 40 ? 40 - minY : 0;
  return nodes.map((n) => ({
    ...n,
    x: Math.round(n.x + offX),
    y: Math.round(n.y + offY),
  }));
}

/** 将结构化 nodes + edges 确定性编译为标准 draw.io `<mxfile>` XML（供一键导出 .drawio）。 */
export function buildDrawioXml(spec: {
  title: string;
  nodes: WhiteboardNode[];
  edges: WhiteboardEdge[];
}): string {
  const idMap = new Map<string, string>();
  const cells: string[] = [
    '<mxCell id="0"/>',
    '<mxCell id="1" parent="0"/>',
  ];

  let seq = 2;
  for (const n of spec.nodes) {
    const cid = `n${seq++}`;
    idMap.set(n.id, cid);
    const pal = DRAWIO_PALETTE[n.color ?? "ink"] ?? DRAWIO_PALETTE.ink;
    let style = "";
    if (n.shape === "ellipse") {
      style = `ellipse;whiteSpace=wrap;html=1;fillColor=${pal.fill};strokeColor=${pal.stroke};fontColor=${pal.font};strokeWidth=2;fontSize=13;`;
    } else if (n.shape === "diamond") {
      style = `rhombus;whiteSpace=wrap;html=1;fillColor=${pal.fill};strokeColor=${pal.stroke};fontColor=${pal.font};strokeWidth=2;fontSize=13;`;
    } else if (n.shape === "note") {
      style = `shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;fillColor=#fffbeb;strokeColor=#d97706;fontColor=#18181b;strokeWidth=1.5;fontSize=12;`;
    } else if (n.shape === "text") {
      style = `text;html=1;strokeColor=none;fillColor=none;align=left;verticalAlign=middle;whiteSpace=wrap;fontColor=${pal.font};fontSize=14;fontStyle=1;`;
    } else {
      style = `rounded=1;whiteSpace=wrap;html=1;fillColor=${pal.fill};strokeColor=${pal.stroke};fontColor=${pal.font};strokeWidth=2;fontSize=13;`;
    }
    if (n.dashed && n.shape !== "text") style += "dashed=1;";
    const label = escXml(n.label).replace(/\n/g, "&lt;br&gt;");
    cells.push(
      `<mxCell id="${cid}" value="${label}" style="${style}" vertex="1" parent="1"><mxGeometry x="${Math.round(n.x)}" y="${Math.round(n.y)}" width="${Math.round(n.w)}" height="${Math.round(n.h)}" as="geometry"/></mxCell>`,
    );
  }

  for (const e of spec.edges) {
    const src = idMap.get(e.from);
    const tgt = idMap.get(e.to);
    if (!src || !tgt) continue;
    const cid = `e${seq++}`;
    const pal = DRAWIO_PALETTE[e.color ?? "ink"] ?? DRAWIO_PALETTE.ink;
    let style = `edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;endArrow=classic;strokeColor=${pal.stroke};fontColor=${pal.font};strokeWidth=2;fontSize=12;`;
    if (e.dashed) style += "dashed=1;";
    const label = e.label ? escXml(e.label) : "";
    cells.push(
      `<mxCell id="${cid}" value="${label}" style="${style}" edge="1" parent="1" source="${src}" target="${tgt}"><mxGeometry relative="1" as="geometry"/></mxCell>`,
    );
  }

  const title = escXml(spec.title || "Whiteboard");
  return `<mxfile host="reinlab" modified="${new Date().toISOString()}"><diagram id="wb-1" name="${title}"><mxGraphModel dx="1200" dy="760" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1280" pageHeight="800" math="1" shadow="0"><root>${cells.join("")}</root></mxGraphModel></diagram></mxfile>`;
}

function normalizeNodeList(rawNodes: unknown[]): WhiteboardNode[] {
  const nodes: WhiteboardNode[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawNodes.length && nodes.length < 14; i += 1) {
    const item = rawNodes[i];
    if (!isRecord(item)) continue;
    const id = text(item.id, 60) || `n${i + 1}`;
    if (seen.has(id)) continue;
    const label = text(item.label ?? item.text, 240);
    if (!label) continue;
    seen.add(id);
    const shapeRaw = text(item.shape ?? item.type, 24);
    const shape: WhiteboardNodeShape = SHAPES.includes(
      shapeRaw as WhiteboardNodeShape,
    )
      ? (shapeRaw as WhiteboardNodeShape)
      : "rect";
    const colorRaw = text(item.color, 24);
    const color: WhiteboardColor = COLORS.includes(colorRaw as WhiteboardColor)
      ? (colorRaw as WhiteboardColor)
      : "ink";
    const col = nodes.length % 3;
    const row = Math.floor(nodes.length / 3);
    const x = Number.isFinite(Number(item.x))
      ? Math.max(20, Math.min(1400, Math.round(Number(item.x))))
      : 60 + col * 290;
    const y = Number.isFinite(Number(item.y))
      ? Math.max(20, Math.min(1000, Math.round(Number(item.y))))
      : 50 + row * 165;
    const w = Number.isFinite(Number(item.w ?? item.width))
      ? Math.max(96, Math.min(420, Math.round(Number(item.w ?? item.width))))
      : shape === "text"
        ? 220
        : 200;
    const h = Number.isFinite(Number(item.h ?? item.height))
      ? Math.max(38, Math.min(260, Math.round(Number(item.h ?? item.height))))
      : shape === "text"
        ? 44
        : 78;
    nodes.push({
      id,
      shape,
      label,
      x,
      y,
      w,
      h,
      color,
      ...(item.dashed ? { dashed: true } : {}),
    });
  }
  return nodes;
}

function normalizeEdgeList(
  rawEdges: unknown[],
  validNodeIds: Set<string>,
): WhiteboardEdge[] {
  const edges: WhiteboardEdge[] = [];
  for (const item of rawEdges.slice(0, 22)) {
    if (!isRecord(item)) continue;
    const from = text(item.from ?? item.source, 60);
    const to = text(item.to ?? item.target, 60);
    if (!from || !to || !validNodeIds.has(from) || !validNodeIds.has(to) || from === to)
      continue;
    const colorRaw = text(item.color, 24);
    const color: WhiteboardColor = COLORS.includes(colorRaw as WhiteboardColor)
      ? (colorRaw as WhiteboardColor)
      : "ink";
    edges.push({
      from,
      to,
      ...(text(item.label, 80) ? { label: text(item.label, 80) } : {}),
      color,
      ...(item.dashed ? { dashed: true } : {}),
    });
  }
  return edges;
}

export function normalizeWhiteboardSpec(
  raw: unknown,
  at = new Date().toISOString(),
): TutorWhiteboardSpec | null {
  if (!isRecord(raw)) return null;
  if (raw.needed === false) return null;
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const baseNodes = normalizeNodeList(rawNodes);
  if (!baseNodes.length) return null;

  const seen = new Set(baseNodes.map((n) => n.id));
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  const edges = normalizeEdgeList(rawEdges, seen);

  // 自动撑宽中文框 + 防撞字/箭线留白松弛
  const nodes = layoutWhiteboardSpec(baseNodes, edges);

  const title = text(raw.title, 140) || "导师草稿白板";
  const reason = text(raw.reason, 220) || "用图示直观展开当前概念结构";
  const caption = text(raw.caption, 320);
  const id = text(raw.id, 80) || `wb-${Date.now().toString(36)}`;
  const drawioXml =
    typeof raw.drawioXml === "string" && raw.drawioXml.includes("<mxfile")
      ? raw.drawioXml.slice(0, 32_000)
      : buildDrawioXml({ title, nodes, edges });

  return {
    id,
    title,
    reason,
    ...(caption ? { caption } : {}),
    nodes,
    edges,
    drawioXml,
    updatedAt: text(raw.updatedAt, 40) || at,
  };
}

/**
 * 从伴学回复文本中提取可选的 ```whiteboard-json ... ``` 块，并把纯回答正文剥离干净。
 */
export function extractTutorWhiteboard(
  rawReply: string,
  at = new Date().toISOString(),
): { reply: string; whiteboard: TutorWhiteboardSpec | null } {
  const re = /```whiteboard-json\s*([\s\S]*?)```/i;
  const match = rawReply.match(re);
  if (!match) return { reply: rawReply.trim(), whiteboard: null };

  const cleanReply = rawReply.replace(re, "").replace(/\n{3,}/g, "\n\n").trim();
  try {
    const parsed = JSON.parse(match[1].trim()) as unknown;
    const wb = normalizeWhiteboardSpec(parsed, at);
    return { reply: cleanReply, whiteboard: wb };
  } catch {
    return { reply: cleanReply, whiteboard: null };
  }
}

/** 在未闭合的 JSON 数组片段中扫描所有已完整的顶层 `{...}` 对象。 */
function scanCompletedArrayObjects(fragment: string, arrayKey: string): unknown[] {
  const keyRe = new RegExp(`"${arrayKey}"\\s*:\\s*\\[`);
  const m = keyRe.exec(fragment);
  if (!m) return [];
  const start = m.index + m[0].length;
  const out: unknown[] = [];
  let inStr = false;
  let escape = false;
  let depth = 0;
  let objStart = -1;

  for (let i = start; i < fragment.length; i += 1) {
    const ch = fragment[i];
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{" ) {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && objStart !== -1) {
        try {
          out.push(JSON.parse(fragment.slice(objStart, i + 1)));
        } catch {
          /* ignore malformed fragment */
        }
        objStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  return out;
}

function scanJsonStringField(fragment: string, key: string): string {
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(fragment);
  if (!m) return "";
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

export interface StreamingWhiteboardState {
  prose: string;
  boardStarted: boolean;
  spec: TutorWhiteboardSpec | null;
}

/**
 * 在 SSE 流式吐字阶段实时拆分「纯讲解正文」与「正在逐个吐出的白板节点/连线」，
 * 绝不让用户看到原始 JSON 代码块，同时每流完一个节点/箭线就能驱动 Excalidraw 立刻执笔绘制。
 */
export function extractStreamingWhiteboard(
  rawSoFar: string,
  boardId: string,
  at = new Date().toISOString(),
): StreamingWhiteboardState {
  const fenceMatch = /```whiteboard-json/i.exec(rawSoFar);
  if (!fenceMatch) {
    // 防止流末尾刚吐出半截 "```whiteboard" 时闪进正文
    const trailingFence = rawSoFar.search(/`{1,3}(?:w(?:h(?:i(?:t(?:e(?:b(?:o(?:a(?:r(?:d(?:-j(?:s(?:o(?:n)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i);
    const prose = trailingFence >= 0 ? rawSoFar.slice(0, trailingFence) : rawSoFar;
    return { prose: prose.trimEnd(), boardStarted: false, spec: null };
  }

  const prose = rawSoFar.slice(0, fenceMatch.index).trimEnd();
  const afterFence = rawSoFar.slice(fenceMatch.index + fenceMatch[0].length);
  const closeIdx = afterFence.indexOf("```");
  const jsonPart = closeIdx >= 0 ? afterFence.slice(0, closeIdx) : afterFence;

  const title = text(scanJsonStringField(jsonPart, "title"), 140) || "导师正在绘制白板…";
  const reason = text(scanJsonStringField(jsonPart, "reason"), 220) || "边讲边画梳理当前概念结构";
  const caption = text(scanJsonStringField(jsonPart, "caption"), 320);

  const rawNodes = scanCompletedArrayObjects(jsonPart, "nodes");
  const baseNodes = normalizeNodeList(rawNodes);
  if (!baseNodes.length) {
    return { prose, boardStarted: true, spec: null };
  }
  const seen = new Set(baseNodes.map((n) => n.id));
  const rawEdges = scanCompletedArrayObjects(jsonPart, "edges");
  const edges = normalizeEdgeList(rawEdges, seen);
  const nodes = layoutWhiteboardSpec(baseNodes, edges);

  return {
    prose,
    boardStarted: true,
    spec: {
      id: boardId,
      title,
      reason,
      ...(caption ? { caption } : {}),
      nodes,
      edges,
      drawioXml: buildDrawioXml({ title, nodes, edges }),
      updatedAt: at,
    },
  };
}

export const TUTOR_WHITEBOARD_PROMPT = `
自主白板判断（完全由你自己决定，不要每轮都开）：
- 简单事实问答、查一条定义、简短追问 → **不要起白板**，只输出简洁文字回答。
- 当你判断**光靠文字不够直观**（如几何直觉、数轴/区间、集合包含与分割、状态机迁移、生物通路、因果反馈环、反例对照、或学习者要求画图/明显卡壳）→ 在回答末尾附一个 \`\`\`whiteboard-json\`\`\` 代码块（先输出 title/reason，再按讲解顺序输出 nodes，最后输出 edges，方便前端边生成边一笔一画呈现）：
\`\`\`whiteboard-json
{
  "title": "简短图题（<=16字）",
  "reason": "一句话说明为什么画这张图",
  "caption": "底部图注",
  "nodes": [
    {"id":"a","shape":"rect","label":"简明中文+符号（<=22字）","x":60,"y":60,"w":220,"h":76,"color":"ink"},
    {"id":"b","shape":"ellipse","label":"关键对象","x":390,"y":60,"w":210,"h":76,"color":"accent"},
    {"id":"c","shape":"note","label":"反例/警示","x":390,"y":230,"w":220,"h":80,"color":"red","dashed":true}
  ],
  "edges": [
    {"from":"a","to":"b","label":"推出","color":"ink"},
    {"from":"b","to":"c","label":"互换崩溃","color":"red","dashed":true}
  ]
}
\`\`\`
排版要求：
- 相邻节点水平中心距至少 300px、垂直中心距至少 150px，绝不紧贴；
- **edges 的 label 务必极简（2~8 字短词）**，长解释写进节点或 caption，避免箭线撞字；
- 可用 shape：rect / ellipse / diamond / note / text；可用 color：ink / accent / green / blue / red / amber。`;


/** 将认知画像约束注入自主白板生成提示（与伴学导师共用同一套认知边界）。 */
export function buildWhiteboardPrompt(
  profile?: LearnerProfile | CognitiveProfile,
): string {
  return `${TUTOR_WHITEBOARD_PROMPT}

${buildTeachingBrief(profile, "whiteboard")}`;
}

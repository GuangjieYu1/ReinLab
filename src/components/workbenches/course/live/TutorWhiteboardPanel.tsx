import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  TutorWhiteboardEdge,
  TutorWhiteboardNode,
  TutorWhiteboardSpec,
} from './runtime';

interface TutorWhiteboardPanelProps {
  spec: TutorWhiteboardSpec;
  streaming?: boolean;
  onClose: () => void;
  onAskFollowUp: (prompt: string, boardContext: string) => void;
  onBuildAnatomy?: (concept: string, boardContext: string) => void;
}

const EXCALIDRAW_PALETTE: Record<string, { stroke: string; bg: string }> = {
  ink: { stroke: '#18181b', bg: '#faf9f5' },
  accent: { stroke: '#ff5500', bg: '#fff1eb' },
  green: { stroke: '#16a34a', bg: '#f0fdf4' },
  blue: { stroke: '#2563eb', bg: '#eff6ff' },
  red: { stroke: '#dc2626', bg: '#fef2f2' },
  amber: { stroke: '#d97706', bg: '#fffbeb' },
};

const NODE_STROKE_MS = 230;
const EDGE_STROKE_MS = 240;

/** 估算节点在 14px 字体下的中文安全宽高（兜底历史旧数据不贴边）。 */
function safeNodeDims(n: TutorWhiteboardNode): TutorWhiteboardNode {
  const lines = String(n.label || '').split(/\r?\n/).filter(Boolean);
  let maxPx = 60;
  for (const line of lines) {
    let u = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0) ?? 0;
      u += cp > 0x2e7f || (cp >= 0x12000 && cp <= 0x1254f) ? 1.05 : 0.6;
    }
    maxPx = Math.max(maxPx, Math.ceil(u * 14));
  }
  if (n.shape === 'text') return { ...n, w: Math.max(n.w, Math.min(360, maxPx + 18)) };
  const padX = n.shape === 'diamond' ? 56 : n.shape === 'ellipse' ? 48 : 38;
  const targetW = Math.max(n.w, Math.min(300, maxPx + padX));
  const innerW = Math.max(100, targetW - padX);
  let lineCount = 0;
  for (const line of lines) {
    let u = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0) ?? 0;
      u += cp > 0x2e7f || (cp >= 0x12000 && cp <= 0x1254f) ? 1.05 : 0.6;
    }
    lineCount += Math.max(1, Math.ceil((u * 14) / innerW));
  }
  const padY = n.shape === 'diamond' ? 42 : 28;
  return {
    ...n,
    w: Math.round(targetW),
    h: Math.round(Math.max(n.h, Math.min(220, lineCount * 22 + padY))),
  };
}

/** 兜底迭代排斥重叠节点（兼容旧记录与撑宽后的中文节点，保证节点间与带标签连线留白充足）。 */
function relaxWhiteboardNodes(
  rawNodes: TutorWhiteboardNode[],
  edges: TutorWhiteboardEdge[],
): TutorWhiteboardNode[] {
  const nodes = rawNodes.map((n) => safeNodeDims(n));
  if (nodes.length < 2) return nodes;
  const labeledPairs = new Set<string>();
  for (const e of edges || []) {
    if (!e.label) continue;
    labeledPairs.add(`${e.from}|${e.to}`);
    labeledPairs.add(`${e.to}|${e.from}`);
  }
  for (let pass = 0; pass < 14; pass += 1) {
    let moved = false;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i];
        const b = nodes[j];
        const hasLbl = labeledPairs.has(`${a.id}|${b.id}`);
        const gapX = hasLbl ? 96 : 52;
        const gapY = hasLbl ? 76 : 48;
        const acx = a.x + a.w / 2;
        const acy = a.y + a.h / 2;
        const bcx = b.x + b.w / 2;
        const bcy = b.y + b.h / 2;
        const ox = (a.w + b.w) / 2 + gapX - Math.abs(bcx - acx);
        const oy = (a.h + b.h) / 2 + gapY - Math.abs(bcy - acy);
        if (ox > 0 && oy > 0) {
          if (ox <= oy) {
            const dir = bcx >= acx ? 1 : -1;
            const shift = ox / 2 + 2;
            a.x -= dir * shift;
            b.x += dir * shift;
          } else {
            const dir = bcy >= acy ? 1 : -1;
            const shift = oy / 2 + 2;
            a.y -= dir * shift;
            b.y += dir * shift;
          }
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const dx = minX < 24 ? 24 - minX : 0;
  const dy = minY < 24 ? 24 - minY : 0;
  return nodes.map((n) => ({
    ...n,
    x: Math.round(n.x + dx),
    y: Math.round(n.y + dy),
  }));
}

/** 计算两矩形边界之间的连线起止点，并支持双向边垂直法向偏移（弧线错开，永不重叠）。 */
function computeEdgeGeometry(
  a: TutorWhiteboardNode,
  b: TutorWhiteboardNode,
  curveOffset = 0,
): { x1: number; y1: number; x2: number; y2: number; mx: number; my: number } {
  const ax = a.x + a.w / 2;
  const ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2;
  const by = b.y + b.h / 2;
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  // 单位法向量（垂直于 A->B）
  const nx = -dy / len;
  const ny = dx / len;

  const clip = (cx: number, cy: number, hw: number, hh: number, vx: number, vy: number) => {
    if (Math.abs(vx) < 0.001 && Math.abs(vy) < 0.001) return { x: cx, y: cy };
    const sx = Math.abs(vx) > 0.001 ? hw / Math.abs(vx) : Infinity;
    const sy = Math.abs(vy) > 0.001 ? hh / Math.abs(vy) : Infinity;
    const t = Math.min(sx, sy);
    return { x: cx + vx * t, y: cy + vy * t };
  };

  // 双向边端点也沿法线微微错开 12px，进出边框清晰分离
  const endShift = curveOffset !== 0 ? Math.sign(curveOffset) * 14 : 0;
  const p1 = clip(ax + nx * endShift, ay + ny * endShift, a.w / 2 + 5, a.h / 2 + 5, dx, dy);
  const p2 = clip(bx + nx * endShift, by + ny * endShift, b.w / 2 + 7, b.h / 2 + 7, -dx, -dy);

  const mx = (p1.x + p2.x) / 2 + nx * curveOffset;
  const my = (p1.y + p2.y) / 2 + ny * curveOffset;
  return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, mx, my };
}

/** 沿折线轨迹按进度 t ∈ (0, 1] 采样，用于一笔一画勾勒外框轮廓。 */
function samplePolyline(pts: Array<[number, number]>, t: number): Array<[number, number]> {
  if (pts.length < 2) return pts;
  const segLens: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    segLens.push(l);
    total += l;
  }
  const target = Math.max(4, total * Math.min(1, Math.max(0.03, t)));
  const out: Array<[number, number]> = [pts[0]];
  let acc = 0;
  for (let i = 0; i < segLens.length; i += 1) {
    const seg = segLens[i];
    if (acc + seg >= target) {
      const ratio = seg > 0 ? (target - acc) / seg : 1;
      out.push([
        pts[i][0] + (pts[i + 1][0] - pts[i][0]) * ratio,
        pts[i][1] + (pts[i + 1][1] - pts[i][1]) * ratio,
      ]);
      break;
    }
    out.push(pts[i + 1]);
    acc += seg;
  }
  return out;
}

/** 生成节点外框的手绘轮廓轨迹（相对节点左上角）。 */
function perimeterPath(n: TutorWhiteboardNode): Array<[number, number]> {
  const { w, h, shape } = n;
  if (shape === 'diamond') {
    return [
      [w / 2, 0],
      [w, h / 2],
      [w / 2, h],
      [0, h / 2],
      [w / 2, 0],
    ];
  }
  if (shape === 'ellipse') {
    const pts: Array<[number, number]> = [];
    const steps = 20;
    for (let i = 0; i <= steps; i += 1) {
      const ang = -Math.PI / 2 + (i / steps) * Math.PI * 2;
      pts.push([w / 2 + (w / 2) * Math.cos(ang), h / 2 + (h / 2) * Math.sin(ang)]);
    }
    return pts;
  }
  return [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
    [0, 0],
  ];
}

/** 构造已完成的原生可编辑 Excalidraw 节点骨架。 */
function buildNodeSkeleton(n: TutorWhiteboardNode): any {
  const pal = EXCALIDRAW_PALETTE[n.color || 'ink'] || EXCALIDRAW_PALETTE.ink;
  if (n.shape === 'text') {
    return {
      type: 'text',
      id: `node_${n.id}`,
      x: n.x,
      y: n.y,
      text: n.label,
      fontSize: 15,
      strokeColor: pal.stroke,
    };
  }
  const type =
    n.shape === 'ellipse'
      ? 'ellipse'
      : n.shape === 'diamond'
        ? 'diamond'
        : 'rectangle';
  return {
    type,
    id: `node_${n.id}`,
    x: n.x,
    y: n.y,
    width: n.w,
    height: n.h,
    strokeColor: pal.stroke,
    backgroundColor: n.shape === 'note' ? '#fffbeb' : pal.bg,
    fillStyle: 'solid',
    strokeWidth: 2,
    strokeStyle: n.dashed ? 'dashed' : 'solid',
    roughness: 1.2,
    roundness: type === 'rectangle' ? { type: 3 } : null,
    label: {
      text: n.label,
      fontSize: 14,
      strokeColor: '#18181b',
    },
  };
}

/** 构造正在「一笔一画」勾勒中的节点轮廓线骨架（t ∈ (0, 1)）。 */
function buildNodeDrawingSkeleton(n: TutorWhiteboardNode, t: number): any {
  const pal = EXCALIDRAW_PALETTE[n.color || 'ink'] || EXCALIDRAW_PALETTE.ink;
  if (n.shape === 'text') {
    return {
      type: 'text',
      id: `node_draw_${n.id}`,
      x: n.x,
      y: n.y,
      text: n.label.slice(0, Math.max(1, Math.ceil(n.label.length * t))),
      fontSize: 15,
      strokeColor: pal.stroke,
    };
  }
  const sampled = samplePolyline(perimeterPath(n), t);
  const base = sampled[0] ?? [0, 0];
  return {
    type: 'line',
    id: `node_draw_${n.id}`,
    x: n.x + base[0],
    y: n.y + base[1],
    points: sampled.map(([px, py]) => [px - base[0], py - base[1]]),
    strokeColor: pal.stroke,
    strokeWidth: 2.2,
    strokeStyle: n.dashed ? 'dashed' : 'solid',
    roughness: 1.4,
  };
}

/** 构造箭线骨架（支持双向边弯曲弧线 + progress ∈ (0, 1] 伸展动画）。 */
function buildEdgeSkeleton(
  e: TutorWhiteboardEdge,
  idx: number,
  byId: Map<string, TutorWhiteboardNode>,
  curveOffset: number,
  progress = 1,
): any | null {
  const a = byId.get(e.from);
  const b = byId.get(e.to);
  if (!a || !b) return null;
  const pal = EXCALIDRAW_PALETTE[e.color || 'ink'] || EXCALIDRAW_PALETTE.ink;
  const { x1, y1, x2, y2, mx, my } = computeEdgeGeometry(a, b, curveOffset);
  const p = Math.min(1, Math.max(0.06, progress));

  let points: Array<[number, number]>;
  if (Math.abs(curveOffset) > 2) {
    // 沿二次贝塞尔曲线 (p1 -> ctrl -> p2) 采样伸展
    const steps = 8;
    const maxS = Math.max(1, Math.ceil(steps * p));
    points = [];
    for (let s = 0; s <= maxS; s += 1) {
      const u = (s / steps) * p / (maxS / steps);
      const uu = Math.min(p, u);
      const omt = 1 - uu;
      const cx = omt * omt * x1 + 2 * omt * uu * mx + uu * uu * x2;
      const cy = omt * omt * y1 + 2 * omt * uu * my + uu * uu * y2;
      points.push([cx - x1, cy - y1]);
    }
  } else {
    points = [
      [0, 0],
      [(x2 - x1) * p, (y2 - y1) * p],
    ];
  }

  return {
    type: 'arrow',
    id: `edge_${idx}_${e.from}_${e.to}`,
    x: x1,
    y: y1,
    points,
    strokeColor: pal.stroke,
    strokeWidth: 2,
    strokeStyle: e.dashed ? 'dashed' : 'solid',
    roughness: 1.2,
    endArrowhead: p >= 0.82 ? 'arrow' : null,
    ...(p >= 0.98 && e.label
      ? { label: { text: e.label, fontSize: 12, strokeColor: pal.stroke } }
      : {}),
  };
}

function buildBoardSummary(spec: TutorWhiteboardSpec): string {
  const nodes = spec.nodes.map((n) => `[${n.id}:${n.shape}] ${n.label}`).join('；');
  const edges = spec.edges
    .map((e) => `${e.from}→${e.to}${e.label ? `(${e.label})` : ''}`)
    .join('；');
  return `白板《${spec.title}》（原因：${spec.reason}）\n节点：${nodes}\n连线：${edges || '无'}`;
}

export default function TutorWhiteboardPanel({
  spec,
  streaming = false,
  onClose,
  onAskFollowUp,
  onBuildAnatomy,
}: TutorWhiteboardPanelProps) {
  const [mod, setMod] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wide, setWide] = useState(false);
  const [followUp, setFollowUp] = useState('');
  const [replayNonce, setReplayNonce] = useState(0);
  const [progressInfo, setProgressInfo] = useState({ drawn: 0, total: 0, animating: false });

  const apiRef = useRef<any>(null);
  const animRef = useRef<{
    boardId: string;
    nonce: number;
    completedCount: number;
    stepStartAt: number;
    skipToEnd: boolean;
    fittedCount: number;
    rafId: number | null;
  }>({
    boardId: '',
    nonce: -1,
    completedCount: 0,
    stepStartAt: 0,
    skipToEnd: false,
    fittedCount: 0,
    rafId: null,
  });

  useEffect(() => {
    let alive = true;
    Promise.all([
      import('@excalidraw/excalidraw'),
      import('@excalidraw/excalidraw/index.css'),
    ])
      .then(([m]) => {
        if (alive) setMod(m);
      })
      .catch((e) => {
        if (alive) setErr(e?.message || 'Excalidraw 加载失败');
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const safeNodes = useMemo(
    () => relaxWhiteboardNodes(spec.nodes || [], spec.edges || []),
    [spec.nodes, spec.edges],
  );
  const nodeMap = useMemo(
    () => new Map<string, TutorWhiteboardNode>(safeNodes.map((n) => [n.id, n])),
    [safeNodes],
  );

  // 识别双向边（A->B 与 B->A 同时存在）：因反向边局部法向量 (nx, ny) 本身反向，
  // 两者同取正偏移 +44px 即天然向相反两侧鼓出（拉开约 88px，永不撞字）！
  const edgeCurves = useMemo(() => {
    const edges = spec.edges || [];
    const dirSet = new Set(edges.map((e) => `${e.from}->${e.to}`));
    return edges.map((e) => (dirSet.has(`${e.to}->${e.from}`) ? 44 : 0));
  }, [spec.edges]);

  // 有序绘制步骤表：先逐个画节点，再逐条拉箭线
  const drawSteps = useMemo(() => {
    const steps: Array<
      | { kind: 'node'; node: TutorWhiteboardNode }
      | { kind: 'edge'; edge: TutorWhiteboardEdge; idx: number; curve: number }
    > = [];
    for (const n of safeNodes) steps.push({ kind: 'node', node: n });
    (spec.edges || []).forEach((e, idx) => {
      if (nodeMap.has(e.from) && nodeMap.has(e.to)) {
        steps.push({ kind: 'edge', edge: e, idx, curve: edgeCurves[idx] ?? 0 });
      }
    });
    return steps;
  }, [safeNodes, spec.edges, nodeMap, edgeCurves]);

  const stepsRef = useRef(drawSteps);
  const nodeMapRef = useRef(nodeMap);
  const modRef = useRef(mod);
  const streamingRef = useRef(streaming);
  stepsRef.current = drawSteps;
  nodeMapRef.current = nodeMap;
  modRef.current = mod;
  streamingRef.current = streaming;

  const renderFrame = useCallback((completed: number, activeProgress: number) => {
    const api = apiRef.current;
    const m = modRef.current;
    const steps = stepsRef.current;
    const nMap = nodeMapRef.current;
    if (!api || !m?.convertToExcalidrawElements) return;

    const skeletons: any[] = [];
    for (let i = 0; i < Math.min(completed, steps.length); i += 1) {
      const s = steps[i];
      if (s.kind === 'node') {
        skeletons.push(buildNodeSkeleton(s.node));
      } else {
        const sk = buildEdgeSkeleton(s.edge, s.idx, nMap, s.curve, 1);
        if (sk) skeletons.push(sk);
      }
    }
    if (completed < steps.length && activeProgress > 0) {
      const cur = steps[completed];
      if (cur.kind === 'node') {
        skeletons.push(buildNodeDrawingSkeleton(cur.node, activeProgress));
      } else {
        const sk = buildEdgeSkeleton(cur.edge, cur.idx, nMap, cur.curve, activeProgress);
        if (sk) skeletons.push(sk);
      }
    }

    try {
      const elements = m.convertToExcalidrawElements(skeletons, { regenerateIds: false });
      api.updateScene({ elements });
      const st = animRef.current;
      // 首次落笔、每增加 3 个元素、以及全部画完时自动温和居中视野
      if (
        elements.length > 0 &&
        (st.fittedCount === 0 ||
          completed >= steps.length ||
          completed - st.fittedCount >= 3)
      ) {
        st.fittedCount = Math.max(1, completed);
        try {
          api.scrollToContent(elements, { fitToContent: true, animate: false });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  // 启动/续跑 60fps 一笔一画执笔循环（流式到达新节点时无缝续画，不闪烁不重置）
  const kickAnimator = useCallback(() => {
    const st = animRef.current;
    if (st.rafId !== null) return;

    const tick = (now: number) => {
      const steps = stepsRef.current;
      if (!apiRef.current || !modRef.current) {
        st.rafId = window.requestAnimationFrame(tick);
        return;
      }
      if (st.skipToEnd) {
        st.completedCount = steps.length;
        st.skipToEnd = false;
        renderFrame(steps.length, 0);
        setProgressInfo({ drawn: steps.length, total: steps.length, animating: false });
        st.rafId = null;
        return;
      }
      if (st.completedCount >= steps.length) {
        // 已画完当前已到达的全部元素
        renderFrame(steps.length, 0);
        setProgressInfo({ drawn: steps.length, total: steps.length, animating: false });
        st.rafId = null;
        return;
      }
      if (!st.stepStartAt) st.stepStartAt = now;
      const cur = steps[st.completedCount];
      const dur = cur.kind === 'node' ? NODE_STROKE_MS : EDGE_STROKE_MS;
      const elapsed = now - st.stepStartAt;
      const rawT = Math.min(1, elapsed / dur);
      // ease-out cubic：起笔干脆、收笔轻缓
      const eased = 1 - Math.pow(1 - rawT, 3);

      if (rawT >= 1) {
        st.completedCount += 1;
        st.stepStartAt = now;
        renderFrame(st.completedCount, 0);
        setProgressInfo({
          drawn: st.completedCount,
          total: steps.length,
          animating: st.completedCount < steps.length,
        });
      } else {
        renderFrame(st.completedCount, eased);
      }
      st.rafId = window.requestAnimationFrame(tick);
    };

    st.rafId = window.requestAnimationFrame(tick);
  }, [renderFrame]);

  useEffect(() => {
    const st = animRef.current;
    // 1) 新白板且处于流式生成中，或用户主动点击「▶ 重放板书」→ 逐笔 60fps 执笔绘制；
    // 2) 直接点开历史已落盘白板（非流式且未点重放）→ 秒开全图零等待，想看动画点「▶ 重放板书」！
    if (st.boardId !== spec.id || st.nonce !== replayNonce) {
      const shouldInstant = !streaming && replayNonce === 0 && drawSteps.length > 0;
      st.boardId = spec.id;
      st.nonce = replayNonce;
      st.completedCount = shouldInstant ? drawSteps.length : 0;
      st.stepStartAt = 0;
      st.skipToEnd = shouldInstant;
      st.fittedCount = 0;
    }
    setProgressInfo({
      drawn: Math.min(st.completedCount, drawSteps.length),
      total: drawSteps.length,
      animating: st.completedCount < drawSteps.length,
    });
    if (drawSteps.length > 0) kickAnimator();
  }, [spec.id, replayNonce, streaming, drawSteps.length, kickAnimator]);

  useEffect(() => {
    return () => {
      if (animRef.current.rafId !== null) {
        window.cancelAnimationFrame(animRef.current.rafId);
        animRef.current.rafId = null;
      }
    };
  }, []);

  const handleSkip = () => {
    animRef.current.skipToEnd = true;
    kickAnimator();
  };

  const handleReplay = () => {
    setReplayNonce((n) => n + 1);
  };

  const handleExportDrawio = () => {
    const xml = spec.drawioXml || '';
    if (!xml) return;
    const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(spec.title || 'whiteboard').replace(/[\\/:*?"<>|]/g, '_')}.drawio`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleSend = () => {
    const q = followUp.trim();
    if (!q) return;
    onAskFollowUp(q, buildBoardSummary(spec));
    setFollowUp('');
  };

  const isLiveDrawing = streaming || progressInfo.animating;
  const ExcalidrawComp = mod?.Excalidraw;

  return (
    <section
      className="curr-wb-panel"
      data-wide={wide ? '1' : '0'}
      data-live={isLiveDrawing ? '1' : '0'}
      aria-label={`伴学自主白板：${spec.title}`}
    >
      <header className="curr-wb-bar">
        <div className="curr-wb-title">
          <span className="curr-wb-kicker">EXCALIDRAW 白板</span>
          <b title={spec.reason}>{spec.title}</b>
          {isLiveDrawing ? (
            <span className="curr-wb-live-pill">
              <i aria-hidden="true" />
              {drawSteps.length
                ? `导师执笔绘制中 ${progressInfo.drawn}/${progressInfo.total}`
                : '导师正在构思并落笔…'}
            </span>
          ) : (
            <small title={spec.reason}>{spec.reason}</small>
          )}
        </div>

        <div className="curr-wb-ctrls">
          {progressInfo.animating && (
            <button
              type="button"
              className="curr-wb-btn curr-wb-btn-accent"
              onClick={handleSkip}
              title="跳过绘制动画立即展示全图"
            >
              ⚡ 立即画完
            </button>
          )}
          {!streaming && drawSteps.length > 0 && (
            <button
              type="button"
              className="curr-wb-btn"
              onClick={handleReplay}
              title="重新播放一笔一画板书动画"
            >
              ▶ 重放板书
            </button>
          )}
          {!streaming && onBuildAnatomy && (
            <button
              type="button"
              className="curr-wb-btn"
              onClick={() => onBuildAnatomy(spec.title, buildBoardSummary(spec))}
              title="按 wheresryan22/anatomy 规范把当前概念做成可拨动的等距机械剖面机"
            >
              ⚙ 原理剖面机
            </button>
          )}
          {spec.drawioXml && !streaming && (
            <button
              type="button"
              className="curr-wb-btn"
              onClick={handleExportDrawio}
              title="导出标准 .drawio 文件"
            >
              导出 .drawio
            </button>
          )}
          <button
            type="button"
            className="curr-wb-btn"
            onClick={() => setWide((v) => !v)}
            title={wide ? '恢复与右侧伴学并排对照' : '展开全宽画布'}
          >
            {wide ? '对照伴学' : '全宽'}
          </button>
          <button
            type="button"
            className="curr-wb-close"
            onClick={onClose}
            aria-label="关闭白板"
            title="关闭白板（Esc）"
          >
            ×
          </button>
        </div>
      </header>

      <div className="curr-wb-stage">
        {err ? (
          <div className="curr-wb-state curr-wb-err">{err}</div>
        ) : !ExcalidrawComp ? (
          <div className="curr-wb-state">正在展开 Excalidraw 画布…</div>
        ) : (
          <div className="curr-wb-canvas-fill">
            <ExcalidrawComp
              key={spec.id}
              excalidrawAPI={(api: any) => {
                apiRef.current = api;
                if (api && stepsRef.current.length > 0) kickAnimator();
              }}
              initialData={{
                elements: [],
                appState: {
                  viewBackgroundColor: '#faf9f5',
                  currentItemFontFamily: 1,
                },
              }}
              langCode="zh-CN"
              UIOptions={{
                canvasActions: {
                  loadScene: false,
                  export: { saveFileToDisk: true },
                  toggleTheme: true,
                },
              }}
            />
            {streaming && drawSteps.length === 0 && (
              <div className="curr-wb-drafting-badge">
                <i aria-hidden="true" />
                <span>导师正在白板上起草结构，首笔即将落下…</span>
              </div>
            )}
          </div>
        )}
      </div>

      <footer className="curr-wb-foot">
        <div className="curr-wb-note">
          <b>板书图注</b>
          <span>{spec.caption || '可直接在画布上拖拽、缩放或手绘批注；右侧可继续追问。'}</span>
        </div>
        <div className="curr-wb-ask">
          <input
            type="text"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder="对这张图追问（如：帮我把反例分支再画细一点）…"
          />
          <button type="button" onClick={handleSend} disabled={!followUp.trim() || streaming}>
            按图追问 ↗
          </button>
        </div>
      </footer>
    </section>
  );
}

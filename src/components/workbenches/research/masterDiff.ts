/**
 * 客户端定稿正文对比（55a §2）：
 * 按章节（## 标题）→ 段落 → 中文友好分句 → 词级（Intl.Segmenter('zh', { granularity: 'word' })）
 * 做四级精准 LCS 对比，避免整篇文档退化为整块红删绿增，也避免展示原始 Markdown `#`/`##` 符号。
 * 引文锚点 `[^c1]` 视作不可拆分的单 token，并按底层 sourceKeys 对齐，避免仅因编号重排产生误报。
 */
import type { Research } from "../../../../packages/contracts/src/index";

export type DiffSeg = { type: "equal" | "insert" | "delete"; text: string };

export type DiffSectionBlock = {
  heading: string;
  status: "equal" | "modified" | "insert" | "delete";
  paragraphs: Array<{
    status: "equal" | "modified" | "insert" | "delete";
    segments: DiffSeg[];
  }>;
};

const MAX_CELLS = 1_000_000;
const ANCHOR_RE = /(\[\^[A-Za-z0-9_-]+\])/g;
const SENT_END = new Set(["。", "！", "？", "!", "?"]);
const CLOSERS = new Set(["”", "’", "」", "』", "）", ")", "]", "】", "》", '"', "'", "…"]);

type WordToken = { raw: string; key: string };

function buildAnchorMap(citations?: Research.Citation[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of citations ?? []) {
    const sig = [...new Set(c.sourceKeys ?? [])].sort().join("|");
    if (sig) m.set(`[^${c.id}]`, `ANCHOR:${sig}`);
  }
  return m;
}

function splitSentences(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      if (buf) { out.push(buf); buf = ""; }
      out.push("\n");
      continue;
    }
    buf += ch;
    if (SENT_END.has(ch)) {
      while (i + 1 < text.length && CLOSERS.has(text[i + 1])) {
        buf += text[++i];
      }
      while (text.slice(i + 1).startsWith("[^")) {
        const close = text.indexOf("]", i + 3);
        if (close < 0) break;
        buf += text.slice(i + 1, close + 1);
        i = close;
      }
      out.push(buf);
      buf = "";
    }
  }
  if (buf) out.push(buf);
  return out;
}

function tokenizeWords(text: string, anchorMap: Map<string, string>): WordToken[] {
  if (!text) return [];
  const pieces = text.split(ANCHOR_RE).filter(Boolean);
  const seg =
    typeof Intl !== "undefined" && typeof (Intl as unknown as { Segmenter?: unknown }).Segmenter === "function"
      ? new Intl.Segmenter("zh", { granularity: "word" })
      : null;
  const out: WordToken[] = [];
  for (const piece of pieces) {
    if (/^\[\^[A-Za-z0-9_-]+\]$/.test(piece)) {
      out.push({ raw: piece, key: anchorMap.get(piece) ?? piece });
      continue;
    }
    if (seg) {
      for (const item of seg.segment(piece)) {
        out.push({ raw: item.segment, key: item.segment });
      }
    } else {
      for (const cp of Array.from(piece)) {
        out.push({ raw: cp, key: cp });
      }
    }
  }
  return out;
}

function lcsDiff<T>(a: T[], b: T[], keyOf: (x: T) => string): Array<{ type: "equal" | "delete" | "insert"; a?: T; b?: T }> {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((x) => ({ type: "insert", b: x }));
  if (m === 0) return a.map((x) => ({ type: "delete", a: x }));
  if (n * m > MAX_CELLS) {
    return [
      ...a.map((x) => ({ type: "delete" as const, a: x })),
      ...b.map((x) => ({ type: "insert" as const, b: x })),
    ];
  }
  const ak = a.map(keyOf);
  const bk = b.map(keyOf);
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (ak[i] === bk[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * cols + j];
        const right = dp[i * cols + (j + 1)];
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }
  const ops: Array<{ type: "equal" | "delete" | "insert"; a?: T; b?: T }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ak[i] === bk[j]) {
      ops.push({ type: "equal", a: a[i], b: b[j] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      ops.push({ type: "delete", a: a[i++] });
    } else {
      ops.push({ type: "insert", b: b[j++] });
    }
  }
  while (i < n) ops.push({ type: "delete", a: a[i++] });
  while (j < m) ops.push({ type: "insert", b: b[j++] });
  return ops;
}

function mergeSegments(segs: DiffSeg[]): DiffSeg[] {
  const out: DiffSeg[] = [];
  for (const s of segs) {
    if (!s.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.type === s.type) prev.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

function canonicalSentence(sentence: string, anchorMap: Map<string, string>): string {
  return sentence.replace(ANCHOR_RE, (m) => anchorMap.get(m) ?? m);
}

/** 对两段正文生成句级→词级精准 diff 片段。 */
export function diffMarkdownText(
  previousText: string,
  currentText: string,
  previousCitations?: Research.Citation[],
  currentCitations?: Research.Citation[],
): DiffSeg[] {
  const oldMap = buildAnchorMap(previousCitations);
  const newMap = buildAnchorMap(currentCitations);
  const oldSents = splitSentences(previousText);
  const newSents = splitSentences(currentText);

  const sentOps = lcsDiff(
    oldSents.map((raw) => ({ raw, key: canonicalSentence(raw, oldMap) })),
    newSents.map((raw) => ({ raw, key: canonicalSentence(raw, newMap) })),
    (x) => x.key,
  );

  const rawSegs: DiffSeg[] = [];
  let delBuf = "";
  let insBuf = "";
  const flushChangeBlock = () => {
    if (!delBuf && !insBuf) return;
    if (!delBuf) {
      rawSegs.push({ type: "insert", text: insBuf });
    } else if (!insBuf) {
      rawSegs.push({ type: "delete", text: delBuf });
    } else {
      const oldToks = tokenizeWords(delBuf, oldMap);
      const newToks = tokenizeWords(insBuf, newMap);
      const wordOps = lcsDiff(oldToks, newToks, (t) => t.key);
      for (const op of wordOps) {
        if (op.type === "equal") rawSegs.push({ type: "equal", text: op.b!.raw });
        else if (op.type === "delete") rawSegs.push({ type: "delete", text: op.a!.raw });
        else rawSegs.push({ type: "insert", text: op.b!.raw });
      }
    }
    delBuf = "";
    insBuf = "";
  };

  for (const op of sentOps) {
    if (op.type === "equal") {
      flushChangeBlock();
      rawSegs.push({ type: "equal", text: op.b!.raw });
    } else if (op.type === "delete") {
      delBuf += op.a!.raw;
    } else {
      insBuf += op.b!.raw;
    }
  }
  flushChangeBlock();
  return mergeSegments(rawSegs);
}

/** 剥离文末自动生成的「来源索引 / 脚注定义」块，只对比正文主体与争议边界。 */
export function stripFootnoteSection(md: string): string {
  const idx = md.search(/\n\[\^[A-Za-z0-9_-]+\]:/);
  return idx >= 0 ? md.slice(0, idx).trimEnd() : md.trimEnd();
}

type ParsedSec = { heading: string; paragraphs: string[] };

function parseMarkdownToSections(md: string): ParsedSec[] {
  const cleaned = stripFootnoteSection(md);
  const sections: ParsedSec[] = [];
  let current: ParsedSec | null = null;
  let paraBuf: string[] = [];
  const flushPara = () => {
    const text = paraBuf.join("\n").trim();
    paraBuf = [];
    if (!text) return;
    if (!current) {
      current = { heading: "", paragraphs: [] };
      sections.push(current);
    }
    current.paragraphs.push(text);
  };
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#\s+/.test(line)) {
      // 顶层文档标题（已由 rc-paper-head h1 展示）
      flushPara();
      continue;
    }
    const h2 = line.match(/^#{2,6}\s+(.+)$/);
    if (h2) {
      flushPara();
      current = { heading: h2[1].trim(), paragraphs: [] };
      sections.push(current);
      continue;
    }
    if (!line) {
      flushPara();
      continue;
    }
    paraBuf.push(line);
  }
  flushPara();
  return sections;
}

/** 按章节与段落精准对齐生成可渲染的正文 Diff 块（不暴露原始 `#` / `##` 符号，不因全文过长退化为整篇替换）。 */
export function diffMarkdownSections(
  previousMd: string,
  currentMd: string,
  previousCitations?: Research.Citation[],
  currentCitations?: Research.Citation[],
): DiffSectionBlock[] {
  const oldMap = buildAnchorMap(previousCitations);
  const newMap = buildAnchorMap(currentCitations);
  const oldSecs = parseMarkdownToSections(previousMd);
  const newSecs = parseMarkdownToSections(currentMd);

  const secOps = lcsDiff(oldSecs, newSecs, (s) => s.heading);
  const blocks: DiffSectionBlock[] = [];

  for (const sop of secOps) {
    if (sop.type === "delete" && sop.a) {
      blocks.push({
        heading: sop.a.heading,
        status: "delete",
        paragraphs: sop.a.paragraphs.map((p) => ({
          status: "delete",
          segments: [{ type: "delete", text: p }],
        })),
      });
      continue;
    }
    if (sop.type === "insert" && sop.b) {
      blocks.push({
        heading: sop.b.heading,
        status: "insert",
        paragraphs: sop.b.paragraphs.map((p) => ({
          status: "insert",
          segments: [{ type: "insert", text: p }],
        })),
      });
      continue;
    }
    if (sop.type === "equal" && sop.a && sop.b) {
      const oldParas = sop.a.paragraphs.map((raw) => ({ raw, key: canonicalSentence(raw, oldMap) }));
      const newParas = sop.b.paragraphs.map((raw) => ({ raw, key: canonicalSentence(raw, newMap) }));
      const pOps = lcsDiff(oldParas, newParas, (x) => x.key);

      const paragraphs: DiffSectionBlock["paragraphs"] = [];
      let delQueue: string[] = [];
      let insQueue: string[] = [];
      const flushQueues = () => {
        const pairCount = Math.min(delQueue.length, insQueue.length);
        for (let k = 0; k < pairCount; k++) {
          const segs = diffMarkdownText(delQueue[k], insQueue[k], previousCitations, currentCitations);
          const changed = segs.some((s) => s.type !== "equal");
          paragraphs.push({ status: changed ? "modified" : "equal", segments: segs });
        }
        for (let k = pairCount; k < delQueue.length; k++) {
          paragraphs.push({ status: "delete", segments: [{ type: "delete", text: delQueue[k] }] });
        }
        for (let k = pairCount; k < insQueue.length; k++) {
          paragraphs.push({ status: "insert", segments: [{ type: "insert", text: insQueue[k] }] });
        }
        delQueue = [];
        insQueue = [];
      };

      for (const pop of pOps) {
        if (pop.type === "equal" && pop.b) {
          flushQueues();
          paragraphs.push({ status: "equal", segments: [{ type: "equal", text: pop.b.raw }] });
        } else if (pop.type === "delete" && pop.a) {
          delQueue.push(pop.a.raw);
        } else if (pop.type === "insert" && pop.b) {
          insQueue.push(pop.b.raw);
        }
      }
      flushQueues();

      const secChanged = paragraphs.some((p) => p.status !== "equal");
      blocks.push({
        heading: sop.b.heading,
        status: secChanged ? "modified" : "equal",
        paragraphs,
      });
    }
  }
  return blocks;
}

/**
 * 研究台定稿 Diff 纯函数（55a §2 阅读与下载 / §4）。
 *
 * 中文友好分句（句号、问叹号、换行）→ 句子 LCS → 变动块用
 * `Intl.Segmenter('zh', { granularity: 'word' })` 分词后再做词级 LCS
 * （不支持 Segmenter 时回落 Unicode 码点）。引文锚点（如 `[^c1]`）
 * 视作单个 token，不会被拆开。超过 100 万格的 DP 直接降级整块替换。
 *
 * 前后端共用：只做纯计算，不碰 DOM / Node 专属 API。
 */

export type DiffSegmentType = "equal" | "insert" | "delete";

export type DiffSegment = {
  type: DiffSegmentType;
  text: string;
};

export type LcsOp<T> = {
  type: "equal" | "delete" | "insert";
  oldValue?: T;
  newValue?: T;
  oldIndex?: number;
  newIndex?: number;
};

export type ParagraphDiff = {
  sectionId: string | null;
  oldParagraphId: string | null;
  newParagraphId: string | null;
  oldId: string | null;
  newId: string | null;
  oldText: string;
  newText: string;
  changed: boolean;
  segments: DiffSegment[];
};

export type SectionDiff = {
  sectionId: string | null;
  oldHeading: string | null;
  newHeading: string | null;
  headingChanged: boolean;
  changed: boolean;
  paragraphs: ParagraphDiff[];
};

export type MasterDiff = {
  changed: boolean;
  segments: DiffSegment[];
  sections: SectionDiff[];
};

export type DiffParagraphInput = {
  id?: string;
  text?: string;
  paragraphId?: string;
  citationIds?: string[];
};

export type DiffSectionInput = {
  id?: string;
  heading?: string;
  paragraphs?: DiffParagraphInput[];
};

export type MasterLike =
  | string
  | {
      markdown?: string;
      structuredData?: { sections?: DiffSectionInput[] };
      sections?: DiffSectionInput[];
    }
  | null;

/** DP 矩阵上限：超过则降级整块替换，避免卡死页面。 */
export const MAX_LCS_CELLS = 1_000_000;

const SENTENCE_ENDERS = new Set(["。", "！", "？", "!", "?"]);
const CLOSERS = new Set([
  "”",
  "’",
  "」",
  "』",
  "）",
  ")",
  "]",
  "】",
  "》",
  '"',
  "'",
  "…",
  "｡",
  "．",
]);

/**
 * 中文友好分句：在 `。！？!?` 与换行处切分，保留句末标点及紧随的闭引号/括号。
 * 返回的句子不含换行分隔符；空串返回 []。
 */
export function splitSentences(text: string): string[] {
  if (typeof text !== "string" || !text) return [];
  return splitSentencesPreserveNewlines(text).filter(
    (sentence) => sentence.length > 0 && sentence !== "\n",
  );
}

function isAsciiPeriodBoundary(text: string, index: number): boolean {
  if (text[index] !== ".") return false;
  const prev = text[index - 1] ?? "";
  const next = text[index + 1] ?? "";
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  if (next !== "" && !/\s/.test(next)) return false;
  return true;
}

/** 内部分句：换行作为单独 token 保留，供 diffText 精确还原原文。 */
function splitSentencesPreserveNewlines(text: string): string[] {
  if (typeof text !== "string" || !text) return [];
  const out: string[] = [];
  let current = "";
  const pushCurrent = () => {
    if (current) {
      out.push(current);
      current = "";
    }
  };
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (ch === "\n") {
      pushCurrent();
      out.push("\n");
      continue;
    }
    if (ch === "\r") {
      pushCurrent();
      continue;
    }
    current += ch;
    if (SENTENCE_ENDERS.has(ch) || isAsciiPeriodBoundary(text, index)) {
      // 连续标点、闭引号、闭括号跟随当前句。
      let cursor = index + 1;
      while (cursor < text.length) {
        const next = text[cursor]!;
        if (SENTENCE_ENDERS.has(next) || CLOSERS.has(next)) {
          current += next;
          cursor += 1;
          continue;
        }
        break;
      }
      index = cursor - 1;
      pushCurrent();
    }
  }
  pushCurrent();
  return out;
}

const ANCHOR_AT_START =
  /^(?:\[\^[^\]\s]+\]|\[\[[^\]\s]+\]\]|⟦[^⟧]+⟧)/;

function segmentChunk(chunk: string): string[] {
  if (!chunk) return [];
  try {
    const Segmenter = (
      Intl as unknown as {
        Segmenter?: new (
          locale: string,
          options: { granularity: "word" | "grapheme" | "sentence" },
        ) => { segment(input: string): Iterable<{ segment: string }> };
      }
    ).Segmenter;
    if (typeof Segmenter === "function") {
      const segmenter = new Segmenter("zh", { granularity: "word" });
      const tokens: string[] = [];
      for (const part of segmenter.segment(chunk)) {
        if (part.segment) tokens.push(part.segment);
      }
      if (tokens.join("") === chunk) return tokens;
    }
  } catch {
    // 回落 Unicode 码点，保证任何运行时都能工作。
  }
  return Array.from(chunk);
}

/**
 * 中文友好分词：优先 `Intl.Segmenter('zh', { granularity: 'word' })`，
 * 引文锚点（`[^c1]` / `[[c1]]` / `⟦c1⟧`）保持为单个 token。
 */
export function segmentWords(text: string): string[] {
  if (typeof text !== "string" || !text) return [];
  const tokens: string[] = [];
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    tokens.push(...segmentChunk(buffer));
    buffer = "";
  };
  let index = 0;
  while (index < text.length) {
    if (text[index] === "[" || text[index] === "⟦") {
      const rest = text.slice(index);
      const match = ANCHOR_AT_START.exec(rest);
      if (match) {
        flush();
        tokens.push(match[0]);
        index += match[0].length;
        continue;
      }
    }
    buffer += text[index]!;
    index += 1;
  }
  flush();
  return tokens;
}

export const tokenizeWords = segmentWords;
export const wordSegments = segmentWords;

/** 通用 LCS 差分；超过 100 万格降级为整块替换（删旧 + 插新）。 */
export function lcsDiff<T>(
  oldItems: readonly T[],
  newItems: readonly T[],
  equals: (oldValue: T, newValue: T, oldIndex: number, newIndex: number) => boolean = (a, b) =>
    Object.is(a, b),
): LcsOp<T>[] {
  const n = oldItems.length;
  const m = newItems.length;
  if (n === 0 && m === 0) return [];
  if (n === 0)
    return newItems.map((value, newIndex) => ({ type: "insert", newValue: value, newIndex }));
  if (m === 0)
    return oldItems.map((value, oldIndex) => ({ type: "delete", oldValue: value, oldIndex }));
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...oldItems.map((value, oldIndex) => ({ type: "delete" as const, oldValue: value, oldIndex })),
      ...newItems.map((value, newIndex) => ({ type: "insert" as const, newValue: value, newIndex })),
    ];
  }
  const cols = m + 1;
  const table = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const value = equals(oldItems[i]!, newItems[j]!, i, j)
        ? table[(i + 1) * cols + (j + 1)]! + 1
        : Math.max(table[(i + 1) * cols + j]!, table[i * cols + (j + 1)]!);
      table[i * cols + j] = value;
    }
  }
  const ops: LcsOp<T>[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equals(oldItems[i]!, newItems[j]!, i, j)) {
      ops.push({
        type: "equal",
        oldValue: oldItems[i]!,
        newValue: newItems[j]!,
        oldIndex: i,
        newIndex: j,
      });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * cols + j]! >= table[i * cols + (j + 1)]!) {
      ops.push({ type: "delete", oldValue: oldItems[i]!, oldIndex: i });
      i += 1;
    } else {
      ops.push({ type: "insert", newValue: newItems[j]!, newIndex: j });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: "delete", oldValue: oldItems[i]!, oldIndex: i });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: "insert", newValue: newItems[j]!, newIndex: j });
    j += 1;
  }
  return ops;
}

function pushSegment(
  segments: DiffSegment[],
  type: DiffSegmentType,
  text: string,
): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === type) last.text += text;
  else segments.push({ type, text });
}

/** 纯词级 LCS 差分。 */
export function diffWords(oldText: string, newText: string): DiffSegment[] {
  const oldTokens = segmentWords(oldText);
  const newTokens = segmentWords(newText);
  const segments: DiffSegment[] = [];
  for (const op of lcsDiff(oldTokens, newTokens)) {
    if (op.type === "equal")
      pushSegment(segments, "equal", newTokens[op.newIndex!] ?? oldTokens[op.oldIndex!] ?? "");
    else if (op.type === "delete") pushSegment(segments, "delete", op.oldValue ?? "");
    else pushSegment(segments, "insert", op.newValue ?? "");
  }
  return segments;
}

/** 句子级 LCS 原始操作（不进入词级细化）。 */
export function sentenceLcsDiff(oldText: string, newText: string): LcsOp<string>[] {
  return lcsDiff(
    splitSentencesPreserveNewlines(oldText),
    splitSentencesPreserveNewlines(newText),
  );
}

/**
 * 主 Diff 函数：句子 LCS 对齐，变动块做词级 LCS 细化。
 * 返回的 segments 顺序覆盖完整 newText 并保留被删的 oldText 片段。
 */
export function diffText(oldText: string, newText: string): DiffSegment[] {
  const oldRaw = typeof oldText === "string" ? oldText : "";
  const newRaw = typeof newText === "string" ? newText : "";
  if (oldRaw === newRaw) {
    return oldRaw ? [{ type: "equal", text: oldRaw }] : [];
  }
  const oldSentences = splitSentencesPreserveNewlines(oldRaw);
  const newSentences = splitSentencesPreserveNewlines(newRaw);
  const ops = lcsDiff(oldSentences, newSentences);
  const segments: DiffSegment[] = [];
  let blockOld = "";
  let blockNew = "";
  const flushBlock = () => {
    if (!blockOld && !blockNew) return;
    if (!blockOld) pushSegment(segments, "insert", blockNew);
    else if (!blockNew) pushSegment(segments, "delete", blockOld);
    else {
      for (const segment of diffWords(blockOld, blockNew)) {
        pushSegment(segments, segment.type, segment.text);
      }
    }
    blockOld = "";
    blockNew = "";
  };
  for (const op of ops) {
    if (op.type === "equal") {
      flushBlock();
      pushSegment(segments, "equal", op.newValue ?? "");
    } else if (op.type === "delete") {
      blockOld += op.oldValue ?? "";
    } else {
      blockNew += op.newValue ?? "";
    }
  }
  flushBlock();
  return segments;
}

export const computeTextDiff = diffText;
export const diffSentences = diffText;
export const diffMarkdownText = diffText;

function normalizeParagraphs(section: DiffSectionInput | undefined): Array<{
  id: string;
  text: string;
}> {
  const list = Array.isArray(section?.paragraphs) ? section!.paragraphs! : [];
  return list.map((paragraph, index) => ({
    id: String(paragraph.paragraphId ?? paragraph.id ?? `p${index + 1}`),
    text: typeof paragraph.text === "string" ? paragraph.text : "",
  }));
}

function normalizeSections(master: MasterLike): Array<{
  id: string;
  heading: string;
  paragraphs: Array<{ id: string; text: string }>;
}> {
  if (!master) return [];
  if (typeof master === "string") {
    const sections: Array<{
      id: string;
      heading: string;
      paragraphs: Array<{ id: string; text: string }>;
    }> = [];
    let current: (typeof sections)[number] | null = null;
    for (const rawLine of master.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
      if (headingMatch) {
        if (current) sections.push(current);
        current = {
          id: `s${sections.length + 1}`,
          heading: headingMatch[2]!.trim(),
          paragraphs: [],
        };
        continue;
      }
      if (!current) {
        if (!line.trim()) continue;
        current = { id: "s1", heading: "", paragraphs: [] };
      }
      if (line.trim()) {
        current.paragraphs.push({
          id: `p${current.paragraphs.length + 1}`,
          text: line,
        });
      }
    }
    if (current) sections.push(current);
    return sections;
  }
  const sectionsInput =
    (Array.isArray(master.structuredData?.sections) && master.structuredData!.sections) ||
    (Array.isArray(master.sections) && master.sections) ||
    [];
  if (!sectionsInput.length && typeof master.markdown === "string" && master.markdown.trim()) {
    return normalizeSections(master.markdown);
  }
  return sectionsInput.map((section, index) => ({
    id: String(section?.id ?? `s${index + 1}`),
    heading: String(section?.heading ?? ""),
    paragraphs: normalizeParagraphs(section),
  }));
}

function alignParagraphs(
  oldSection: { id: string; heading: string; paragraphs: Array<{ id: string; text: string }> } | null,
  newSection: { id: string; heading: string; paragraphs: Array<{ id: string; text: string }> } | null,
  sectionId: string | null,
): ParagraphDiff[] {
  const oldParagraphs = oldSection?.paragraphs ?? [];
  const newParagraphs = newSection?.paragraphs ?? [];
  if (!oldParagraphs.length && !newParagraphs.length) return [];
  const oldIds = oldParagraphs.map((entry) => entry.id);
  const newIds = newParagraphs.map((entry) => entry.id);
  const idOverlap = new Set(oldIds).size > 0 && oldIds.some((id) => newIds.includes(id));
  let ops: LcsOp<{ id: string; text: string }>[];
  if (idOverlap) {
    ops = lcsDiff(oldParagraphs, newParagraphs, (a, b) => a.id === b.id);
  } else {
    // 没有稳定段落 ID 时按文本对齐，避免把已删除段落的 ID 强配到新段。
    ops = [];
    const oldTexts = oldParagraphs.map((entry) => entry.text);
    const newTexts = newParagraphs.map((entry) => entry.text);
    const textOps = lcsDiff(oldTexts, newTexts);
    for (const op of textOps) {
      if (op.type === "equal") {
        ops.push({
          type: "equal",
          oldValue: oldParagraphs[op.oldIndex!]!,
          newValue: newParagraphs[op.newIndex!]!,
          oldIndex: op.oldIndex,
          newIndex: op.newIndex,
        });
      } else if (op.type === "delete") {
        ops.push({ type: "delete", oldValue: oldParagraphs[op.oldIndex!]!, oldIndex: op.oldIndex });
      } else {
        ops.push({ type: "insert", newValue: newParagraphs[op.newIndex!]!, newIndex: op.newIndex });
      }
    }
  }
  // 段落被改文案但 ID 稳定时，按 ID 对齐后仍是 equal 配对；需要重新算文本差异。
  const diffs: ParagraphDiff[] = [];
  let cursor = 0;
  while (cursor < ops.length) {
    const op = ops[cursor]!;
    if (op.type === "equal") {
      const oldP = op.oldValue!;
      const newP = op.newValue!;
      const segments = diffText(oldP.text, newP.text);
      const changed = oldP.text !== newP.text;
      diffs.push({
        sectionId,
        oldParagraphId: oldP.id,
        newParagraphId: newP.id,
        oldId: oldP.id,
        newId: newP.id,
        oldText: oldP.text,
        newText: newP.text,
        changed,
        segments,
      });
      cursor += 1;
      continue;
    }
    const removed: Array<{ id: string; text: string }> = [];
    const added: Array<{ id: string; text: string }> = [];
    while (cursor < ops.length && ops[cursor]!.type !== "equal") {
      const current = ops[cursor]!;
      if (current.type === "delete" && current.oldValue) removed.push(current.oldValue);
      else if (current.type === "insert" && current.newValue) added.push(current.newValue);
      cursor += 1;
    }
    const max = Math.max(removed.length, added.length);
    for (let index = 0; index < max; index += 1) {
      const oldP = removed[index] ?? null;
      const newP = added[index] ?? null;
      const oldText = oldP?.text ?? "";
      const newText = newP?.text ?? "";
      diffs.push({
        sectionId,
        oldParagraphId: oldP?.id ?? null,
        newParagraphId: newP?.id ?? null,
        oldId: oldP?.id ?? null,
        newId: newP?.id ?? null,
        oldText,
        newText,
        changed: true,
        segments: oldText === "" && newText === ""
          ? []
          : diffText(oldText, newText),
      });
    }
  }
  // 如果未走到这里（理论上不会），保持空差异也无妨。
  return diffs;
}

/** 结构化定稿 Diff：按章节、段落对齐，段内做句子/词两级 Diff。 */
export function diffMaster(previous: MasterLike, current: MasterLike): MasterDiff {
  const oldSections = normalizeSections(previous);
  const newSections = normalizeSections(current);
  const sectionOps = lcsDiff(
    oldSections,
    newSections,
    (a, b) => (a.id && b.id && a.id === b.id) || (a.heading !== "" && a.heading === b.heading),
  );
  const sections: SectionDiff[] = [];
  let cursor = 0;
  const emitSection = (
    oldSection: (typeof oldSections)[number] | null,
    newSection: (typeof newSections)[number] | null,
  ) => {
    const headingChanged = (oldSection?.heading ?? "") !== (newSection?.heading ?? "");
    const sectionId = newSection?.id ?? oldSection?.id ?? null;
    const paragraphs = alignParagraphs(oldSection, newSection, sectionId);
    const changed = headingChanged || paragraphs.some((paragraph) => paragraph.changed);
    sections.push({
      sectionId,
      oldHeading: oldSection?.heading ?? null,
      newHeading: newSection?.heading ?? null,
      headingChanged,
      changed,
      paragraphs,
    });
  };
  while (cursor < sectionOps.length) {
    const op = sectionOps[cursor]!;
    if (op.type === "equal") {
      emitSection(op.oldValue!, op.newValue!);
      cursor += 1;
      continue;
    }
    const removed: Array<(typeof oldSections)[number]> = [];
    const added: Array<(typeof newSections)[number]> = [];
    while (cursor < sectionOps.length && sectionOps[cursor]!.type !== "equal") {
      const currentOp = sectionOps[cursor]!;
      if (currentOp.type === "delete" && currentOp.oldValue) removed.push(currentOp.oldValue);
      else if (currentOp.type === "insert" && currentOp.newValue) added.push(currentOp.newValue);
      cursor += 1;
    }
    const max = Math.max(removed.length, added.length);
    for (let index = 0; index < max; index += 1) {
      emitSection(removed[index] ?? null, added[index] ?? null);
    }
  }
  const flatten = (source: MasterLike): string => {
    if (typeof source === "string") return source;
    const normalized = normalizeSections(source);
    return normalized
      .map((section) => {
        const heading = section.heading ? `# ${section.heading}` : "";
        const paragraphs = section.paragraphs.map((p) => p.text).join("\n");
        return [heading, paragraphs].filter(Boolean).join("\n");
      })
      .join("\n\n");
  };
  const oldText = flatten(previous);
  const newText = flatten(current);
  const segments = diffText(oldText, newText);
  const changed =
    sections.some((section) => section.changed) ||
    (typeof previous === "string" && typeof current === "string"
      ? previous !== current
      : oldText !== newText);
  return { changed, segments, sections };
}

export const diffStructured = diffMaster;
export const diffMasterDocuments = diffMaster;
export const computeMasterDiff = diffMaster;
export const diffParagraph = (oldText: string, newText: string): DiffSegment[] =>
  diffText(oldText, newText);

/** 将 segments 拼接成旧/新文本片段（用于测试与导出）。 */
export function segmentsToTexts(segments: readonly DiffSegment[]): {
  oldText: string;
  newText: string;
} {
  let oldText = "";
  let newText = "";
  for (const segment of segments) {
    if (segment.type === "equal") {
      oldText += segment.text;
      newText += segment.text;
    } else if (segment.type === "delete") oldText += segment.text;
    else newText += segment.text;
  }
  return { oldText, newText };
}

/**
 * 01 咨询内多源材料投放、安全网页抓取、分片全文与两阶段概念图解构。
 *
 * 代码/文本只做文本切片与语义分析，绝不执行用户上传的代码；网页抓取先做
 * 公网 SSRF 校验（复用 preview 的私网/回环拦截思路），正文超 200k 截断。
 */
import { isIP } from "node:net";
import { ApiFailure } from "../api/errors";
import { assertPublicUrl, isPublicAddress } from "./media";
import type { ModelService } from "./models";
import type { CurriculumStore, StoredSourceChunk } from "./store";
import {
  isRecord,
  nowIso,
  stringList,
  text,
  type ConceptDependencyEdge,
  type ConceptEvidenceRef,
  type ConceptGraphSummary,
  type ConceptNode,
  type CurriculumProject,
  type HiddenPrerequisite,
  type MaterialItem,
  type TargetCompetency,
} from "./types";

export const SUPPORTED_UPLOAD_EXTENSIONS = [
  ".txt",
  ".md",
  ".markdown",
  ".pdf",
  ".py",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".c",
  ".cpp",
  ".h",
  ".rs",
  ".go",
  ".java",
  ".json",
  ".yaml",
  ".yml",
] as const;

export type SupportedUploadExtension = (typeof SUPPORTED_UPLOAD_EXTENSIONS)[number];

export type MaterialsIntakeKind =
  | "pdf"
  | "markdown"
  | "code"
  | "text"
  | "url"
  | "note";

const CHUNK_TARGET_MAX = 4_200;
const CHUNK_UNIT_MAX = 3_600;
const CHUNK_OVERLAP = 360;
const MAX_SOURCE_CHUNKS = 24;
const MAX_HTML_CHARS = 200_000;
const STAGE1_WINDOW_CHARS = 12_000;

interface SourceBlock {
  text: string;
  start: number;
  end: number;
  lineStart: number;
  lineEnd: number;
  heading?: string;
  sectionNo?: number;
}

interface DraftChunk {
  text: string;
  first: SourceBlock;
  last: SourceBlock;
}

function lineStartsOf(raw: string): number[] {
  const starts = [0];
  for (let index = 0; index < raw.length; index += 1) {
    if (raw.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumberAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid]! <= offset) low = mid + 1;
    else high = mid - 1;
  }
  return Math.max(1, high + 1);
}

function makeBlock(
  raw: string,
  starts: number[],
  startIn: number,
  endIn: number,
  extra: { heading?: string; sectionNo?: number } = {},
): SourceBlock | null {
  let start = Math.max(0, startIn);
  let end = Math.min(raw.length, endIn);
  while (start < end && /\s/.test(raw[start]!)) start += 1;
  while (end > start && /\s/.test(raw[end - 1]!)) end -= 1;
  if (start >= end) return null;
  return {
    text: raw.slice(start, end),
    start,
    end,
    lineStart: lineNumberAt(starts, start),
    lineEnd: lineNumberAt(starts, end - 1),
    ...(extra.heading ? { heading: extra.heading } : {}),
    ...(extra.sectionNo ? { sectionNo: extra.sectionNo } : {}),
  };
}

function splitBlockIntoUnits(
  raw: string,
  starts: number[],
  block: SourceBlock,
  extra: { heading?: string; sectionNo?: number },
  out: SourceBlock[],
): void {
  if (block.text.length <= CHUNK_UNIT_MAX) {
    out.push({ ...block, ...extra });
    return;
  }
  let cursor = block.start;
  while (cursor < block.end) {
    const remaining = block.end - cursor;
    if (remaining <= CHUNK_UNIT_MAX) {
      const tail = makeBlock(raw, starts, cursor, block.end, extra);
      if (tail) out.push(tail);
      break;
    }
    const limit = cursor + CHUNK_UNIT_MAX;
    const floor = cursor + Math.floor(CHUNK_UNIT_MAX * 0.6);
    let splitAt = -1;
    for (let index = limit; index >= floor; index -= 1) {
      const ch = raw[index] ?? "";
      if (ch === "\n" || ch === "。" || ch === "！" || ch === "？" || ch === "." || ch === ";" || ch === "；") {
        splitAt = index + 1;
        break;
      }
    }
    if (splitAt <= cursor) splitAt = limit;
    const piece = makeBlock(raw, starts, cursor, splitAt, extra);
    if (piece) out.push(piece);
    cursor = splitAt;
  }
}

function pushParagraphBlocks(
  raw: string,
  starts: number[],
  start: number,
  end: number,
  extra: { heading?: string; sectionNo?: number },
  out: SourceBlock[],
): void {
  const slice = raw.slice(start, end);
  const ranges: Array<[number, number]> = [];
  const separator = /\n[ \t]*\n+/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = separator.exec(slice))) {
    ranges.push([start + cursor, start + match.index]);
    cursor = match.index + match[0].length;
  }
  if (cursor < slice.length) ranges.push([start + cursor, end]);
  if (!ranges.length) ranges.push([start, end]);
  for (const [from, to] of ranges) {
    const block = makeBlock(raw, starts, from, to, extra);
    if (!block) continue;
    splitBlockIntoUnits(raw, starts, block, extra, out);
  }
}

function buildMarkdownBlocks(raw: string, starts: number[]): SourceBlock[] {
  const headingPattern = /^#{1,6}[ \t]+.+$/gm;
  const headings: Array<{ index: number; title: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = headingPattern.exec(raw))) {
    const title = text(match[0].replace(/^#+\s*/, ""), 60);
    headings.push({ index: match.index, title: title || `第 ${headings.length + 1} 节` });
  }
  const blocks: SourceBlock[] = [];
  if (!headings.length) {
    pushParagraphBlocks(raw, starts, 0, raw.length, {}, blocks);
    return blocks;
  }
  if (headings[0]!.index > 0) {
    pushParagraphBlocks(raw, starts, 0, headings[0]!.index, {}, blocks);
  }
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]!;
    const end = headings[index + 1]?.index ?? raw.length;
    pushParagraphBlocks(
      raw,
      starts,
      heading.index,
      end,
      { heading: heading.title, sectionNo: index + 1 },
      blocks,
    );
  }
  return blocks;
}

function isCodeDeclarationLine(line: string): boolean {
  return /^(?:export\s+|default\s+|pub\s+|async\s+)?(?:class|function|def|struct|fn|func|interface|type|enum|impl|trait|public|private|protected|static)\b/.test(
    line,
  );
}

function buildCodeBlocks(raw: string, starts: number[]): SourceBlock[] {
  const lines = raw.split("\n");
  const blocks: SourceBlock[] = [];
  const flushGroup = (startLine: number, endLineExclusive: number): void => {
    const startOffset = starts[startLine] ?? 0;
    const endOffset =
      endLineExclusive < lines.length ? (starts[endLineExclusive] ?? raw.length) : raw.length;
    const block = makeBlock(raw, starts, startOffset, endOffset);
    if (block) splitBlockIntoUnits(raw, starts, block, {}, blocks);
  };
  let groupStart: number | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const blank = !line.trim();
    const declaration = isCodeDeclarationLine(line);
    if (groupStart === null) {
      if (blank) continue;
      groupStart = index;
      continue;
    }
    if (index > groupStart && declaration && !blank) {
      flushGroup(groupStart, index);
      groupStart = index;
      continue;
    }
    if (blank && index > groupStart) {
      flushGroup(groupStart, index);
      groupStart = null;
    }
  }
  if (groupStart !== null) flushGroup(groupStart, lines.length);
  return blocks;
}

function buildTextBlocks(raw: string, starts: number[]): SourceBlock[] {
  const blocks: SourceBlock[] = [];
  pushParagraphBlocks(raw, starts, 0, raw.length, {}, blocks);
  return blocks;
}

function packBlocks(blocks: SourceBlock[]): DraftChunk[] {
  const drafts: DraftChunk[] = [];
  let current = "";
  let first: SourceBlock | null = null;
  let last: SourceBlock | null = null;
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed && first && last) drafts.push({ text: trimmed, first, last });
    current = "";
    first = null;
    last = null;
  };
  for (const block of blocks) {
    const blockText = block.text.trim();
    if (!blockText) continue;
    if (blockText.length > CHUNK_TARGET_MAX) {
      flush();
      const step = Math.max(1, CHUNK_TARGET_MAX - CHUNK_OVERLAP);
      for (let offset = 0; offset < blockText.length; offset += step) {
        const piece = blockText.slice(offset, offset + CHUNK_TARGET_MAX).trim();
        if (piece) drafts.push({ text: piece, first: block, last: block });
        if (offset + CHUNK_TARGET_MAX >= blockText.length) break;
      }
      continue;
    }
    if (!current) {
      current = blockText;
      first = block;
      last = block;
      continue;
    }
    const separator = "\n";
    if (current.length + separator.length + blockText.length <= CHUNK_TARGET_MAX) {
      current = `${current}${separator}${blockText}`;
      last = block;
      continue;
    }
    const previous = current;
    flush();
    const allowedOverlap = CHUNK_TARGET_MAX - blockText.length - 1;
    const overlapLength = Math.min(CHUNK_OVERLAP, Math.max(0, allowedOverlap));
    const overlap =
      overlapLength > 0
        ? previous.slice(Math.max(0, previous.length - overlapLength))
        : "";
    const combined = overlap ? `${overlap}\n${blockText}` : blockText;
    current = combined.length <= CHUNK_TARGET_MAX ? combined : blockText;
    first = block;
    last = block;
  }
  flush();
  return drafts;
}

function chunkLocator(
  kind: MaterialsIntakeKind,
  draft: DraftChunk,
  index: number,
  total: number,
): string {
  const first = draft.first;
  const last = draft.last;
  if (kind === "markdown" && first.heading && first.sectionNo) {
    if (last.sectionNo && last.sectionNo > first.sectionNo) {
      return `第 ${first.sectionNo}-${last.sectionNo} 节 · ${first.heading}`;
    }
    return `第 ${first.sectionNo} 节 · ${first.heading}`;
  }
  if (kind === "code") {
    return `行 ${first.lineStart}-${last.lineEnd}`;
  }
  return `片段 ${index + 1}/${total} · 行 ${first.lineStart}-${last.lineEnd}`;
}

/** 把材料正文按自然边界切分为 3,200–4,200 字符、约 10% 重叠的分片（最多 24 片）。 */
export function chunkMaterialContent(
  textIn: string,
  kind: MaterialsIntakeKind,
  _title: string,
): StoredSourceChunk[] {
  const raw = String(textIn ?? "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) return [];
  const starts = lineStartsOf(raw);
  let blocks: SourceBlock[];
  if (kind === "markdown") blocks = buildMarkdownBlocks(raw, starts);
  else if (kind === "code") blocks = buildCodeBlocks(raw, starts);
  else blocks = buildTextBlocks(raw, starts);
  let drafts = packBlocks(blocks);
  if (!drafts.length) return [];
  if (drafts.length > MAX_SOURCE_CHUNKS) {
    drafts = [
      ...drafts.slice(0, MAX_SOURCE_CHUNKS - 1),
      drafts[drafts.length - 1]!,
    ];
  }
  const total = drafts.length;
  return drafts.map((draft, index) => ({
    chunkId: `chunk-${String(index + 1).padStart(3, "0")}`,
    index,
    locator: chunkLocator(kind, draft, index, total),
    text: draft.text,
    chars: draft.text.length,
  }));
}

// ── 安全网页抓取 ───────────────────────────────────────────────────────

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  copy: "©",
  reg: "®",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#([0-9]+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g,
    (whole, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec) {
        const code = Number.parseInt(dec, 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return " ";
          }
        }
        return whole;
      }
      if (hex) {
        const code = Number.parseInt(hex, 16);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return " ";
          }
        }
        return whole;
      }
      return HTML_NAMED_ENTITIES[String(named ?? "").toLowerCase()] ?? whole;
    },
  );
}

function extractHtml(raw: string): { title: string; text: string } {
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let title = titleMatch
    ? decodeHtmlEntities(titleMatch[1]!.replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim()
    : "";
  if (!title) {
    const h1 = raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1) {
      title = decodeHtmlEntities(h1[1]!.replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
    }
  }
  let cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(
      /<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)>/gi,
      "\n",
    )
    .replace(/<[^>]+>/g, " ");
  cleaned = decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length > MAX_HTML_CHARS) cleaned = cleaned.slice(0, MAX_HTML_CHARS);
  return { title: text(title, 200), text: cleaned };
}

function badUrl(message: string): never {
  throw new ApiFailure("BAD_URL", 400, message);
}

function normalizeHostname(raw: string): string {
  return raw
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "")
    .toLowerCase();
}

function assertSafePublicUrlSync(raw: string): URL {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input || input.length > 4_096) badUrl("仅支持公开的 http/https 链接。");
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    badUrl("仅支持公开的 http/https 链接。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    badUrl("仅支持公开的 http/https 链接。");
  if (parsed.username || parsed.password) badUrl("链接不能包含用户名或密码。");
  const host = normalizeHostname(parsed.hostname);
  if (!host || host.includes("%")) badUrl("仅支持公开的 http/https 链接。");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".intranet")
  ) {
    badUrl("链接指向本机或内网地址，已拒绝。");
  }
  const family = isIP(host);
  if (family) {
    if (!isPublicAddress(host))
      badUrl("链接指向私网、回环或保留地址，已拒绝。");
  } else if (!host.includes(".")) {
    badUrl("仅支持公开的 http/https 链接。");
  }
  return parsed;
}

async function assertPublicUrlWithDns(url: URL): Promise<void> {
  try {
    await assertPublicUrl(url.href);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    badUrl("无法解析该链接的域名。");
  }
}

/** 抓取公网网页并提取标题与去标签正文（拒绝 localhost/私网，正文截断 200k）。 */
export async function fetchSafePublicUrl(
  rawUrl: string,
  fetchImpl?: typeof fetch,
): Promise<{ title: string; text: string; finalUrl: string }> {
  const first = assertSafePublicUrlSync(rawUrl);
  if (!fetchImpl) await assertPublicUrlWithDns(first);
  const doFetch: typeof fetch = fetchImpl ?? fetch;
  const maxRedirects = 5;
  let current = first;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const init: RequestInit = {
      method: "GET",
      redirect: "manual",
      headers: {
        accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        "user-agent": "ReinLab-Materials/1.0",
      },
    };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(15_000);
    }
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await doFetch(current.href, init);
    } catch (error) {
      if (error instanceof ApiFailure) throw error;
      const detail = error instanceof Error ? error.message : String(error ?? "");
      throw new ApiFailure(
        "URL_FETCH_FAILED",
        502,
        `抓取网页失败：${text(detail, 200) || "网络不可用"}。`,
      );
    }
    const status = Number(response.status) || 0;
    if (status >= 300 && status < 400) {
      const location =
        typeof response.headers?.get === "function"
          ? response.headers.get("location") ?? ""
          : "";
      if (!location)
        throw new ApiFailure("URL_FETCH_FAILED", 502, `抓取网页失败：HTTP ${status} 缺少跳转地址。`);
      if (hop === maxRedirects)
        throw new ApiFailure("URL_TOO_MANY_REDIRECTS", 502, "网页跳转次数过多。");
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        badUrl("网页跳转地址不合法。");
      }
      const checkedNext = assertSafePublicUrlSync(next.href);
      if (!fetchImpl) await assertPublicUrlWithDns(checkedNext);
      current = checkedNext;
      continue;
    }
    const ok =
      typeof response.ok === "boolean"
        ? response.ok
        : status >= 200 && status < 300;
    if (!ok)
      throw new ApiFailure(
        "URL_FETCH_FAILED",
        502,
        `抓取网页失败（HTTP ${status || "未知"}）。`,
      );
    let raw = "";
    try {
      raw = await response.text();
    } catch {
      throw new ApiFailure("URL_FETCH_FAILED", 502, "读取网页正文失败。");
    }
    if (raw.length > 2_000_000) raw = raw.slice(0, 2_000_000);
    let finalUrl = current.href;
    if (typeof response.url === "string" && response.url) {
      try {
        finalUrl = assertSafePublicUrlSync(response.url).href;
      } catch {
        finalUrl = current.href;
      }
    }
    const extracted = extractHtml(raw);
    const fallbackTitle = current.hostname.replace(/^www\./i, "") || "网页材料";
    const title = extracted.title || fallbackTitle;
    if (!extracted.text)
      throw new ApiFailure("URL_EMPTY_TEXT", 422, "该网页未提取到可读正文。");
    return { title, text: extracted.text, finalUrl };
  }
  throw new ApiFailure("URL_TOO_MANY_REDIRECTS", 502, "网页跳转次数过多。");
}

// ── 两阶段概念图解构 ────────────────────────────────────────────────────

const MATERIAL_CHUNK_EXTRACT_SYSTEM = `你是 ReinLab 课程材料解构器。你只做文本语义分析，绝不执行材料里的代码。
请从给定材料的这一批分片中抽取概念依赖信息，只输出 JSON：
{"introducedConcepts":[{"name":"","description":"","locator":"","chunkId":""}],"assumedConcepts":[{"name":"","description":"","locator":"","chunkId":""}],"dependencies":[{"from":"","to":"","kind":"required|helpful","reason":""}],"targetSkills":["能够…"],"locators":[{"concept":"","locator":"","chunkId":""}]}
规则：
- introducedConcepts：本段材料明确解释、定义或引入的概念。
- assumedConcepts：本段材料默认读者已经掌握、但没有给出基础解释的前置概念。
- dependencies 使用概念名；from 是必须先掌握的前置概念，to 是依赖它的后续概念。
- locator 与 chunkId 必须来自给定分片，禁止编造；不能确定就留空，由系统回填默认分片。
- targetSkills 用「能够…」写可观察能力，1–4 条。`;

const MATERIAL_GRAPH_MERGE_SYSTEM = `你是 ReinLab 跨材料概念依赖图合并器。请把多份用户材料的抽取结果合并为一张规范化概念图，只输出 JSON：
{"concepts":[{"id":"","name":"","description":"","evidence":[{"materialId":"","chunkId":"","locator":""}]}],"dependencyEdges":[{"from":"","to":"","kind":"required|helpful","reason":""}],"hiddenPrerequisites":[{"conceptId":"","name":"","requiredBy":[],"evidence":["materialId · locator"],"confidence":0.8}],"targetCompetencies":[{"id":"","description":"","conceptIds":[]}]}
规则：
- concepts.id 用稳定短 ID；dependencyEdges.from/to 引用 concepts.id 或概念名；每条证据保留真实 materialId、chunkId 与 locator。
- 重点识别 hiddenPrerequisites：后续材料实际依赖、但全部上传材料都没有给出基础解释的隐性前置概念。evidence 必须引用抽取结果中的真实 locator/chunk，requiredBy 写依赖它的后续概念或材料 ID，confidence 取 0–1。
- targetCompetencies 写 2–6 条可考核目标能力（用「能够…」），conceptIds 引用概念 ID。
- 不编造材料中不存在的概念或来源；没有证据就少写。`;

interface ExtractedConcept {
  name: string;
  description: string;
  evidence: ConceptEvidenceRef[];
}

interface Stage1Dependency {
  from: string;
  to: string;
  kind: "required" | "helpful";
  reason: string;
}

interface Stage1Extraction {
  materialId: string;
  materialTitle: string;
  introducedConcepts: ExtractedConcept[];
  assumedConcepts: ExtractedConcept[];
  dependencies: Stage1Dependency[];
  targetSkills: string[];
}

interface MergeContext {
  sourceIds: string[];
  stage1: Stage1Extraction[];
  goal: string;
  version: number;
  partial: boolean;
  coverageNote?: string;
}

function parseModelObject(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    const cleaned = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();
    if (!cleaned) return {};
    try {
      const parsed: unknown = JSON.parse(cleaned);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function nameKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function uniqueStrings(values: string[], maxItems: number, maxLength: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const cleaned = text(value, maxLength);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractStringArray(raw: unknown, maxItems: number, maxLength: number): string[] {
  if (typeof raw === "string") {
    return stringList(raw, maxItems, maxLength);
  }
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  for (const item of raw.slice(0, maxItems * 2)) {
    if (typeof item === "string") values.push(item);
    else if (isRecord(item)) {
      const value = text(
        item.name ?? item.id ?? item.conceptId ?? item.concept ?? item.title,
        maxLength,
      );
      if (value) values.push(value);
    }
  }
  return uniqueStrings(values, maxItems, maxLength);
}

function normalizeStage1Concepts(
  raw: unknown,
  materialId: string,
  windowChunks: StoredSourceChunk[],
): ExtractedConcept[] {
  const out: ExtractedConcept[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw.slice(0, 32)) {
    let name = "";
    let description = "";
    let locator = "";
    let chunkId = "";
    if (typeof item === "string") {
      name = text(item, 80);
    } else if (isRecord(item)) {
      name = text(
        item.name ?? item.concept ?? item.term ?? item.title ?? item.id,
        80,
      );
      description = text(
        item.description ?? item.desc ?? item.summary ?? item.definition,
        300,
      );
      locator = text(item.locator ?? item.location ?? item.ref, 180);
      chunkId = text(item.chunkId ?? item.chunk_id, 80);
    }
    if (!name) continue;
    let chosenChunk = chunkId
      ? windowChunks.find((chunk) => chunk.chunkId === chunkId)
      : undefined;
    if (!chosenChunk && locator) {
      chosenChunk = windowChunks.find(
        (chunk) =>
          chunk.locator === locator ||
          locator.includes(chunk.locator) ||
          chunk.locator.includes(locator),
      );
    }
    if (!chunkId && chosenChunk) chunkId = chosenChunk.chunkId;
    if (!chosenChunk && chunkId) {
      chosenChunk = windowChunks.find((chunk) => chunk.chunkId === chunkId);
    }
    if (!locator) locator = chosenChunk?.locator ?? windowChunks[0]?.locator ?? "全文";
    if (!chunkId && chosenChunk) chunkId = chosenChunk.chunkId;
    if (!chunkId && windowChunks.length === 1) chunkId = windowChunks[0]!.chunkId;
    out.push({
      name,
      description,
      evidence: [
        {
          materialId,
          ...(chunkId ? { chunkId } : {}),
          locator,
        },
      ],
    });
  }
  return out;
}

function normalizeStage1Dependencies(raw: unknown): Stage1Dependency[] {
  if (!Array.isArray(raw)) return [];
  const out: Stage1Dependency[] = [];
  for (const item of raw.filter(isRecord).slice(0, 80)) {
    const from = text(item.from ?? item.prerequisite ?? item.source, 80);
    const to = text(item.to ?? item.target ?? item.concept, 80);
    if (!from || !to || from === to) continue;
    out.push({
      from,
      to,
      kind: text(item.kind, 20) === "helpful" ? "helpful" : "required",
      reason: text(item.reason ?? item.why, 240),
    });
  }
  return out;
}

function normalizeStage1Skills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  for (const item of raw.slice(0, 12)) {
    if (typeof item === "string") values.push(item);
    else if (isRecord(item)) {
      const value = text(
        item.description ?? item.name ?? item.skill ?? item.title,
        200,
      );
      if (value) values.push(value);
    }
  }
  return uniqueStrings(values, 8, 200);
}

function normalizeStage1LocatorMap(raw: unknown): Map<string, { locator: string; chunkId?: string }> {
  const map = new Map<string, { locator: string; chunkId?: string }>();
  if (!Array.isArray(raw)) return map;
  for (const item of raw.filter(isRecord).slice(0, 60)) {
    const key = nameKey(
      text(item.concept ?? item.name ?? item.conceptName ?? item.term, 80),
    );
    const locator = text(item.locator ?? item.location ?? item.ref, 180);
    if (!key || !locator) continue;
    const chunkId = text(item.chunkId ?? item.chunk_id, 80);
    map.set(key, { locator, ...(chunkId ? { chunkId } : {}) });
  }
  return map;
}

function groupChunksForWindows(chunks: StoredSourceChunk[]): StoredSourceChunk[][] {
  const windows: StoredSourceChunk[][] = [];
  let current: StoredSourceChunk[] = [];
  let chars = 0;
  for (const chunk of chunks) {
    const length = chunk.text.length;
    if (
      current.length &&
      (chars + length > STAGE1_WINDOW_CHARS || current.length >= 4)
    ) {
      windows.push(current);
      current = [];
      chars = 0;
    }
    current.push(chunk);
    chars += length;
  }
  if (current.length) windows.push(current);
  return windows;
}

function buildStage1Prompt(
  material: MaterialItem,
  windowChunks: StoredSourceChunk[],
  goal: string,
): string {
  const header = [
    `材料 ID：${material.id}`,
    `材料标题：${material.title}`,
    goal ? `学习目标：${goal}` : "",
    `分片窗口（共 ${windowChunks.length} 片）：`,
  ]
    .filter(Boolean)
    .join("\n");
  const body = windowChunks
    .map(
      (chunk) =>
        `--- [${chunk.chunkId}] ${chunk.locator} ---\n${chunk.text}`,
    )
    .join("\n\n");
  return `${header}\n${body}`;
}

function isBudgetError(error: unknown): boolean {
  if (!(error instanceof ApiFailure)) return false;
  return (
    error.code === "BUDGET_EXCEEDED" ||
    /BUDGET|预算/i.test(error.code) ||
    /预算|硬上限/.test(error.message)
  );
}

function evidenceFromString(value: string, sourceIds: string[]): ConceptEvidenceRef | null {
  const cleaned = text(value, 240);
  if (!cleaned) return null;
  for (const sourceId of sourceIds) {
    if (cleaned === sourceId) return { materialId: sourceId, locator: "全文" };
    if (cleaned.startsWith(`${sourceId}:`) || cleaned.startsWith(`${sourceId} ·`) || cleaned.startsWith(`${sourceId} `)) {
      const locator = text(cleaned.slice(sourceId.length).replace(/^[:·\s]+/, ""), 200) || "全文";
      return { materialId: sourceId, locator };
    }
  }
  const separator = cleaned.indexOf(" · ");
  if (separator > 0) {
    const maybeId = cleaned.slice(0, separator).trim();
    if (sourceIds.includes(maybeId)) {
      return {
        materialId: maybeId,
        locator: text(cleaned.slice(separator + 3), 200) || "全文",
      };
    }
  }
  return {
    materialId: sourceIds[0] ?? "",
    locator: cleaned,
  };
}

function normalizeGraphEvidence(
  raw: unknown,
  sourceIds: string[],
): ConceptEvidenceRef[] {
  const out: ConceptEvidenceRef[] = [];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of list.slice(0, 12)) {
    let ref: ConceptEvidenceRef | null = null;
    if (typeof entry === "string") {
      ref = evidenceFromString(entry, sourceIds);
    } else if (isRecord(entry)) {
      const materialId =
        text(entry.materialId ?? entry.material ?? entry.sourceId ?? entry.material_id, 80) ||
        sourceIds[0] ||
        "";
      const chunkId = text(entry.chunkId ?? entry.chunk_id, 80);
      const locator =
        text(
          entry.locator ?? entry.location ?? entry.ref ?? entry.section ?? entry.chunkId,
          240,
        ) || "全文";
      ref = {
        materialId,
        ...(chunkId ? { chunkId } : {}),
        locator,
      };
    }
    if (!ref || (!ref.materialId && !ref.locator)) continue;
    const duplicate = out.some(
      (item) =>
        item.materialId === ref!.materialId &&
        (item.chunkId ?? "") === (ref!.chunkId ?? "") &&
        item.locator === ref!.locator,
    );
    if (!duplicate) out.push(ref);
  }
  return out;
}

function slugifyConceptId(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function buildFallbackGraph(ctx: MergeContext): ConceptGraphSummary {
  const conceptMap = new Map<
    string,
    {
      id: string;
      name: string;
      description: string;
      evidence: ConceptEvidenceRef[];
      introduced: boolean;
      materialIds: Set<string>;
    }
  >();
  const nameToId = new Map<string, string>();
  let counter = 0;
  const addConcept = (
    concept: ExtractedConcept,
    introduced: boolean,
    materialId: string,
  ): string => {
    const key = nameKey(concept.name);
    const existing = conceptMap.get(key);
    if (existing) {
      if (introduced) existing.introduced = true;
      if (!existing.description && concept.description) existing.description = concept.description;
      existing.materialIds.add(materialId);
      for (const ref of concept.evidence) {
        if (
          !existing.evidence.some(
            (item) =>
              item.materialId === ref.materialId &&
              (item.chunkId ?? "") === (ref.chunkId ?? "") &&
              item.locator === ref.locator,
          ) &&
          existing.evidence.length < 8
        ) {
          existing.evidence.push(ref);
        }
      }
      return existing.id;
    }
    counter += 1;
    const id = slugifyConceptId(concept.name, `c${counter}`);
    const uniqueId = conceptMap.has(id) ? `${id}-${counter}` : id;
    conceptMap.set(key, {
      id: uniqueId,
      name: concept.name,
      description: concept.description,
      evidence: [...concept.evidence].slice(0, 8),
      introduced,
      materialIds: new Set([materialId]),
    });
    nameToId.set(key, uniqueId);
    nameToId.set(nameKey(uniqueId), uniqueId);
    return uniqueId;
  };

  for (const stage of ctx.stage1) {
    for (const concept of stage.introducedConcepts) {
      addConcept(concept, true, stage.materialId);
    }
    for (const concept of stage.assumedConcepts) {
      addConcept(concept, false, stage.materialId);
    }
  }

  const edges: ConceptDependencyEdge[] = [];
  const edgeSeen = new Set<string>();
  for (const stage of ctx.stage1) {
    for (const dependency of stage.dependencies) {
      const fromId =
        nameToId.get(nameKey(dependency.from)) ??
        slugifyConceptId(dependency.from, `c${conceptMap.size + 1}`);
      const toId =
        nameToId.get(nameKey(dependency.to)) ??
        slugifyConceptId(dependency.to, `c${conceptMap.size + 2}`);
      if (!fromId || !toId || fromId === toId) continue;
      const composite = `${fromId}|${toId}|${dependency.kind}`;
      if (edgeSeen.has(composite)) continue;
      edgeSeen.add(composite);
      edges.push({
        from: fromId,
        to: toId,
        kind: dependency.kind,
        reason: dependency.reason,
      });
    }
  }

  const hidden: HiddenPrerequisite[] = [];
  for (const entry of conceptMap.values()) {
    if (entry.introduced) continue;
    const requiredBy: string[] = [];
    for (const edge of edges) {
      if (edge.from === entry.id) requiredBy.push(edge.to);
    }
    for (const materialId of entry.materialIds) requiredBy.push(materialId);
    const evidence = entry.evidence.map((ref) =>
      [ref.materialId, ref.locator].filter(Boolean).join(" · "),
    );
    if (!evidence.length && ctx.sourceIds[0]) {
      evidence.push(`${ctx.sourceIds[0]} · 全文`);
    }
    hidden.push({
      conceptId: entry.id,
      name: entry.name,
      requiredBy: uniqueStrings(requiredBy, 8, 120),
      evidence: uniqueStrings(evidence, 8, 240),
      confidence: 0.8,
    });
  }

  const concepts: ConceptNode[] = [...conceptMap.values()].map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    evidence: entry.evidence,
  }));
  const targetCompetencies: TargetCompetency[] = [];
  const allSkills = uniqueStrings(
    ctx.stage1.flatMap((stage) => stage.targetSkills),
    8,
    220,
  );
  if (allSkills.length) {
    allSkills.forEach((skill, index) => {
      const matchedIds = concepts
        .filter((concept) => nameKey(skill).includes(nameKey(concept.name)))
        .map((concept) => concept.id);
      targetCompetencies.push({
        id: `T${index + 1}`,
        description: skill,
        conceptIds: matchedIds.slice(0, 8),
      });
    });
  } else if (concepts.length) {
    const top = concepts.slice(0, 4);
    targetCompetencies.push({
      id: "T1",
      description: `能够理解并运用 ${top.map((concept) => concept.name).join("、")}`,
      conceptIds: top.map((concept) => concept.id),
    });
  }
  return {
    version: ctx.version,
    analyzedAt: nowIso(),
    sourceIds: ctx.sourceIds,
    concepts,
    dependencyEdges: edges,
    hiddenPrerequisites: hidden,
    targetCompetencies,
    ...(ctx.partial ? { partial: true } : {}),
    ...(ctx.coverageNote ? { coverageNote: ctx.coverageNote } : {}),
  };
}

function normalizeMergedGraph(
  rawContent: unknown,
  ctx: MergeContext,
): ConceptGraphSummary {
  const fallback = buildFallbackGraph(ctx);
  const parsed = parseModelObject(rawContent);
  const rawGraph = isRecord(parsed.graph) ? parsed.graph : parsed;
  const hasGraphShape =
    Array.isArray(rawGraph.concepts) ||
    Array.isArray(rawGraph.dependencyEdges) ||
    Array.isArray(rawGraph.hiddenPrerequisites) ||
    Array.isArray(rawGraph.targetCompetencies);
  if (!hasGraphShape) return fallback;

  const nameToId = new Map<string, string>();
  const stageEvidenceByName = new Map<string, ConceptEvidenceRef[]>();
  for (const stage of ctx.stage1) {
    for (const concept of [
      ...stage.introducedConcepts,
      ...stage.assumedConcepts,
    ]) {
      const key = nameKey(concept.name);
      const prev = stageEvidenceByName.get(key) ?? [];
      for (const ref of concept.evidence) {
        if (!prev.some((item) => item.materialId === ref.materialId && item.locator === ref.locator)) {
          prev.push(ref);
        }
      }
      stageEvidenceByName.set(key, prev);
    }
  }

  const concepts: ConceptNode[] = [];
  const usedIds = new Set<string>();
  const rawConcepts = Array.isArray(rawGraph.concepts) ? rawGraph.concepts : [];
  for (const item of rawConcepts.slice(0, 120)) {
    if (!isRecord(item)) continue;
    const name = text(item.name ?? item.title ?? item.id ?? item.conceptId, 120);
    let id = text(item.id ?? item.conceptId, 80);
    if (!id && name) id = slugifyConceptId(name, `c${concepts.length + 1}`);
    if (!name && !id) continue;
    if (!id) id = slugifyConceptId(name, `c${concepts.length + 1}`);
    let uniqueId = id;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${id}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(uniqueId);
    id = uniqueId;
    const displayName = name || id;
    nameToId.set(nameKey(id), id);
    nameToId.set(nameKey(displayName), id);
    let evidence = normalizeGraphEvidence(
      item.evidence ?? item.evidenceRefs ?? item.sources,
      ctx.sourceIds,
    );
    if (!evidence.length) {
      evidence = (stageEvidenceByName.get(nameKey(displayName)) ?? []).slice(0, 8);
    }
    if (!evidence.length && ctx.sourceIds[0]) {
      evidence = [{ materialId: ctx.sourceIds[0], locator: "全文" }];
    }
    concepts.push({
      id,
      name: displayName,
      description: text(
        item.description ?? item.summary ?? item.definition,
        400,
      ),
      evidence,
    });
  }

  const resolveEndpoint = (value: string): string => {
    const direct = nameToId.get(nameKey(value));
    if (direct) return direct;
    const rawId = text(value, 80);
    return rawId;
  };

  const dependencyEdges: ConceptDependencyEdge[] = [];
  const edgeSeen = new Set<string>();
  const rawEdges = Array.isArray(rawGraph.dependencyEdges)
    ? rawGraph.dependencyEdges
    : Array.isArray(rawGraph.dependencies)
      ? rawGraph.dependencies
      : Array.isArray(rawGraph.edges)
        ? rawGraph.edges
        : null;
  if (rawEdges) {
    for (const item of rawEdges.filter(isRecord).slice(0, 240)) {
      const from = resolveEndpoint(
        text(item.from ?? item.prerequisite ?? item.source, 80),
      );
      const to = resolveEndpoint(text(item.to ?? item.target ?? item.concept, 80));
      if (!from || !to || from === to) continue;
      const kind = text(item.kind, 20) === "helpful" ? "helpful" : "required";
      const composite = `${from}|${to}|${kind}`;
      if (edgeSeen.has(composite)) continue;
      edgeSeen.add(composite);
      dependencyEdges.push({
        from,
        to,
        kind,
        reason: text(item.reason ?? item.why, 240),
      });
    }
  } else {
    dependencyEdges.push(...fallback.dependencyEdges);
  }

  let hiddenPrerequisites: HiddenPrerequisite[];
  if (Array.isArray(rawGraph.hiddenPrerequisites)) {
    hiddenPrerequisites = [];
    let hiddenCounter = 0;
    for (const item of rawGraph.hiddenPrerequisites.filter(isRecord).slice(0, 60)) {
      hiddenCounter += 1;
      let name = text(item.name ?? item.concept ?? item.title, 120);
      let conceptId = text(item.conceptId ?? item.id, 80);
      if (!conceptId && name) {
        conceptId = nameToId.get(nameKey(name)) ?? slugifyConceptId(name, `hidden-${hiddenCounter}`);
      }
      if (!name && conceptId) name = conceptId;
      if (!conceptId && name) conceptId = slugifyConceptId(name, `hidden-${hiddenCounter}`);
      if (!name && !conceptId) continue;
      const rawRequired = extractStringArray(item.requiredBy ?? item.required_by, 12, 120);
      const requiredBy = uniqueStrings(
        rawRequired.map((entry) => resolveEndpoint(entry)),
        12,
        120,
      );
      let evidence: string[] = [];
      const rawEvidence = item.evidence;
      if (Array.isArray(rawEvidence)) {
        for (const ref of rawEvidence.slice(0, 12)) {
          if (typeof ref === "string") {
            const value = text(ref, 240);
            if (value) evidence.push(value);
          } else if (isRecord(ref)) {
            const materialId = text(ref.materialId ?? ref.material ?? ref.sourceId, 80);
            const chunkId = text(ref.chunkId, 80);
            const locator = text(ref.locator ?? ref.location ?? ref.ref, 200);
            const value = [materialId, chunkId, locator].filter(Boolean).join(" · ");
            if (value) evidence.push(value);
          }
        }
      } else if (typeof rawEvidence === "string") {
        const value = text(rawEvidence, 240);
        if (value) evidence.push(value);
      }
      evidence = uniqueStrings(evidence, 12, 260);
      if (!evidence.length) {
        const stageRefs =
          stageEvidenceByName.get(nameKey(name)) ??
          (conceptId ? stageEvidenceByName.get(nameKey(conceptId)) : undefined) ??
          [];
        for (const ref of stageRefs) {
          evidence.push([ref.materialId, ref.chunkId, ref.locator].filter(Boolean).join(" · "));
        }
        const concept = concepts.find(
          (entry) => entry.id === conceptId || nameKey(entry.name) === nameKey(name),
        );
        if (!evidence.length && concept) {
          for (const ref of concept.evidence) {
            evidence.push([ref.materialId, ref.chunkId, ref.locator].filter(Boolean).join(" · "));
          }
        }
        evidence = uniqueStrings(evidence, 12, 260);
      }
      if (!evidence.length && ctx.sourceIds[0]) {
        evidence.push(`${ctx.sourceIds[0]} · 全文`);
      }
      const confidenceRaw = Number(item.confidence);
      hiddenPrerequisites.push({
        conceptId: conceptId || name,
        name: name || conceptId,
        requiredBy,
        evidence,
        confidence: Number.isFinite(confidenceRaw)
          ? Math.min(1, Math.max(0, confidenceRaw))
          : 0.75,
      });
    }
  } else {
    hiddenPrerequisites = fallback.hiddenPrerequisites;
  }

  let targetCompetencies: TargetCompetency[];
  const rawCompetencies = Array.isArray(rawGraph.targetCompetencies)
    ? rawGraph.targetCompetencies
    : Array.isArray(rawGraph.competencies)
      ? rawGraph.competencies
      : null;
  if (rawCompetencies) {
    targetCompetencies = [];
    let index = 0;
    for (const item of rawCompetencies.slice(0, 24)) {
      index += 1;
      let id = "";
      let description = "";
      let rawConceptIds: unknown = [];
      if (typeof item === "string") {
        description = text(item, 300);
      } else if (isRecord(item)) {
        id = text(item.id, 80);
        description = text(item.description ?? item.name ?? item.title, 300);
        rawConceptIds = item.conceptIds ?? item.concepts ?? [];
      }
      if (!description) continue;
      const conceptIds = uniqueStrings(
        stringList(rawConceptIds, 24, 80).map((entry) => resolveEndpoint(entry)),
        24,
        80,
      );
      targetCompetencies.push({
        id: id || `T${index}`,
        description,
        conceptIds,
      });
    }
  } else {
    targetCompetencies = fallback.targetCompetencies;
  }

  const partial = ctx.partial || rawGraph.partial === true || parsed.partial === true;
  const coverageNote =
    text(rawGraph.coverageNote ?? parsed.coverageNote, 400) ||
    ctx.coverageNote ||
    undefined;
  const analyzedAt = text(rawGraph.analyzedAt ?? parsed.analyzedAt, 40);
  return {
    version: ctx.version,
    analyzedAt: analyzedAt || nowIso(),
    sourceIds: ctx.sourceIds,
    concepts,
    dependencyEdges,
    hiddenPrerequisites,
    targetCompetencies,
    ...(partial ? { partial: true } : {}),
    ...(coverageNote ? { coverageNote } : {}),
  };
}

/**
 * 两阶段概念图解构：先逐窗口抽取材料概念/假设前置/依赖，再跨材料合并并识别
 * 材料默认读者已懂但未解释的 hiddenPrerequisites。预算不足时保留已完成结果并标记 partial。
 */
export async function analyzeUploadedMaterials(input: {
  store: CurriculumStore;
  models: ModelService;
  accountId: string;
  dossierId: string;
  project: CurriculumProject;
  goal?: string;
}): Promise<ConceptGraphSummary> {
  const { store, models, accountId, dossierId, project } = input;
  const goal = text(input.goal, 400) || text(project.searchContract?.goal, 400);
  const sources = (project.materials ?? []).filter(
    (material) =>
      material.origin === "user_upload" || material.uploaded === true,
  );
  if (!sources.length) {
    throw new ApiFailure(
      "NO_UPLOADED_MATERIALS",
      400,
      "还没有可分析的用户材料，请先上传文件、投放网页或粘贴笔记。",
    );
  }

  const sourceTexts: Array<{ material: MaterialItem; chunks: StoredSourceChunk[] }> = [];
  for (const material of sources) {
    let chunks: StoredSourceChunk[] = [];
    if (material.bundleSourceId) {
      chunks = await store
        .readSourceChunks(accountId, dossierId, material.bundleSourceId)
        .catch(() => []);
    }
    const usable = chunks.filter(
      (chunk) => typeof chunk.text === "string" && chunk.text.trim().length > 0,
    );
    if (usable.length) {
      sourceTexts.push({ material, chunks: usable });
      continue;
    }
    const excerpt = typeof material.excerpt === "string" ? material.excerpt.trim() : "";
    if (excerpt) {
      sourceTexts.push({
        material,
        chunks: [
          {
            chunkId: `${material.id}-excerpt`,
            index: 0,
            locator: "摘录",
            text: excerpt,
            chars: excerpt.length,
          },
        ],
      });
    }
  }
  if (!sourceTexts.length) {
    throw new ApiFailure(
      "NO_UPLOADED_TEXT",
      400,
      "用户材料没有可读正文（缺少分片与摘录），请重新上传。",
    );
  }

  const stage1: Stage1Extraction[] = [];
  let budgetExhausted = false;
  let coverageNote = "";
  for (const source of sourceTexts) {
    if (budgetExhausted) break;
    const windows = groupChunksForWindows(source.chunks);
    for (const windowChunks of windows) {
      if (budgetExhausted) break;
      try {
        const result = await models.callLLM<Record<string, unknown>>(accountId, {
          system: MATERIAL_CHUNK_EXTRACT_SYSTEM,
          messages: [
            {
              role: "user",
              content: buildStage1Prompt(source.material, windowChunks, goal),
            },
          ],
          json: true,
          temperature: 0.2,
          maxTokens: 1_800,
          purpose: "material-chunk-extract",
        });
        const parsed = parseModelObject(result.content);
        const locatorMap = normalizeStage1LocatorMap(
          parsed.locators ?? parsed.conceptLocators,
        );
        const withLocators = (raw: unknown, materialId: string): ExtractedConcept[] => {
          const concepts = normalizeStage1Concepts(raw, materialId, windowChunks);
          for (const concept of concepts) {
            const mapped = locatorMap.get(nameKey(concept.name));
            if (!mapped) continue;
            const ref = concept.evidence[0];
            if (!ref) continue;
            if (mapped.locator) ref.locator = mapped.locator;
            if (mapped.chunkId && windowChunks.some((chunk) => chunk.chunkId === mapped.chunkId)) {
              ref.chunkId = mapped.chunkId;
            }
            const matched = windowChunks.find(
              (chunk) => chunk.locator === ref.locator,
            );
            if (matched) ref.chunkId = matched.chunkId;
          }
          return concepts;
        };
        stage1.push({
          materialId: source.material.id,
          materialTitle: source.material.title,
          introducedConcepts: withLocators(
            parsed.introducedConcepts ?? parsed.introduced,
            source.material.id,
          ),
          assumedConcepts: withLocators(
            parsed.assumedConcepts ?? parsed.assumed,
            source.material.id,
          ),
          dependencies: normalizeStage1Dependencies(
            parsed.dependencies ?? parsed.edges,
          ),
          targetSkills: normalizeStage1Skills(
            parsed.targetSkills ?? parsed.skills,
          ),
        });
      } catch (error) {
        if (!isBudgetError(error)) throw error;
        budgetExhausted = true;
        coverageNote = `模型预算不足，已完成 ${stage1.length} 个材料窗口抽取，剩余窗口未分析。`;
        break;
      }
    }
  }

  const version = Math.max(1, Math.floor(Number(project.conceptGraph?.version) || 0) + 1);
  const sourceIds = sources.map((material) => material.id);
  const ctx: MergeContext = {
    sourceIds,
    stage1,
    goal,
    version,
    partial: budgetExhausted,
    ...(coverageNote ? { coverageNote } : {}),
  };

  if (budgetExhausted) {
    return normalizeMergedGraph(null, ctx);
  }

  const payload = {
    goal,
    materials: sourceTexts.map((source) => ({
      id: source.material.id,
      title: source.material.title,
      origin: source.material.origin ?? "user_upload",
      chunks: source.chunks.length,
      chars: source.material.totalChars ?? source.material.excerptChars ?? undefined,
    })),
    extractions: stage1.map((stage) => ({
      materialId: stage.materialId,
      title: stage.materialTitle,
      introducedConcepts: stage.introducedConcepts.map((concept) => ({
        name: concept.name,
        description: concept.description,
        locator: concept.evidence[0]?.locator ?? "",
        chunkId: concept.evidence[0]?.chunkId ?? "",
      })),
      assumedConcepts: stage.assumedConcepts.map((concept) => ({
        name: concept.name,
        description: concept.description,
        locator: concept.evidence[0]?.locator ?? "",
        chunkId: concept.evidence[0]?.chunkId ?? "",
      })),
      dependencies: stage.dependencies,
      targetSkills: stage.targetSkills,
    })),
  };
  try {
    const result = await models.callLLM<Record<string, unknown>>(accountId, {
      system: MATERIAL_GRAPH_MERGE_SYSTEM,
      messages: [
        {
          role: "user",
          content: `请合并以下多源材料抽取结果（JSON）：\n${JSON.stringify(payload)}`,
        },
      ],
      json: true,
      temperature: 0.2,
      maxTokens: 3_600,
      purpose: "material-graph-merge",
    });
    return normalizeMergedGraph(result.content, ctx);
  } catch (error) {
    if (!isBudgetError(error)) throw error;
    ctx.partial = true;
    ctx.coverageNote = "跨材料合并阶段模型预算不足，已用已完成抽取结果生成部分概念图。";
    return normalizeMergedGraph(null, ctx);
  }
}

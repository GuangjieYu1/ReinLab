/**
 * 共享真实材料锚点抽取（PRD 49 §2）。
 *
 * 教材 / YouTube / GitHub 三模态都只搬运真实字节：书摘逐字切分、PDF 用
 * pdfinfo/pdftotext 定位真实页窗、视频用 yt-dlp 抓真实字幕并选真实时间区间、
 * 仓库用 GitHub API 取树与 raw 原文。任何单源失败只写 warnings 并继续；
 * 绝不调用模型补页码、时间戳、代码或 URL。
 *
 * 网络出口统一走 assertPublicUrl 逐跳校验 + curl（不经过 shell），二进制
 * 下载限 15MB / 15s；子进程参数数组直传，临时目录在 finally 清理。
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApiFailure } from "../api/errors";
import type {
  EvidencePackItem,
  EvidencePackManifest,
  EvidencePackSidecar,
} from "@reinlab/contracts";
import {
  openPackItem as defaultOpenPackItem,
  readManifest as defaultReadManifest,
} from "../swarm/archive";
import {
  assertPublicUrl,
  parseYoutubeUrl,
  type ResolvedAddress,
  type ValidatedPublicUrl,
} from "./media";
import type { CurriculumStore } from "./store";
import {
  isRecord,
  nowIso,
  text,
  type CurriculumNode,
  type MaterialEvidencePackRef,
  type MaterialItem,
  type MaterialAnchorPack,
  type RepoAnchor,
  type TextbookAnchor,
  type VideoAnchor,
} from "./types";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const MAX_PDF_BYTES = 200 * 1024 * 1024;
const MAX_REPO_BYTES = 120 * 1024;
const MAX_TEXTBOOK_CHARS = 2_200;
const MAX_TRANSCRIPT_CHARS = 1_200;
const MAX_CODE_CHARS = 2_400;
const MAX_REDIRECTS = 4;
const COMMAND_TIMEOUT_MS = 15_000;
const TOTAL_BUDGET_MS = 25_000;

export interface AnchorFetchInit {
  headers?: Record<string, string>;
  maxBytes?: number;
  maxTimeSec?: number;
  addresses?: ReadonlyArray<ResolvedAddress>;
}

export interface AnchorFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  finalUrl: string;
  /** curl 网络/超时/超限错误；HTTP 4xx/5xx 不算。 */
  error?: string;
}

export type AnchorFetch = (
  url: URL,
  init?: AnchorFetchInit,
) => Promise<AnchorFetchResponse>;

export interface AnchorExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  cwd?: string;
}

export interface AnchorExecResult {
  stdout: Buffer;
  stderr: Buffer;
}

/** 只暴露 file + argv 数组，测试可完整替换；生产实现不经过 shell。 */
export type AnchorExec = (
  file: string,
  args: string[],
  options?: AnchorExecOptions,
) => Promise<AnchorExecResult>;

export type AnchorUrlResolver = (raw: string) => Promise<ValidatedPublicUrl>;

export interface AnchorEvidencePackReader {
  readManifest: (key: {
    account: string;
    runId: string;
    version: number;
  }) => Promise<EvidencePackManifest | null>;
  readSidecarText: (
    key: { account: string; runId: string; version: number },
    itemId: string,
    sidecar: EvidencePackSidecar["name"],
  ) => Promise<string | null>;
}

export interface AnchorServiceOptions {
  store: CurriculumStore;
  fetch?: AnchorFetch;
  exec?: AnchorExec;
  resolvePublicUrl?: AnchorUrlResolver;
  /** 可选覆盖 Evidence Pack 读取器；默认直读 Swarm v2 本机归档。 */
  evidencePack?: AnchorEvidencePackReader;
  now?: () => Date;
  /** 测试可指定临时目录根。 */
  tmpRoot?: string;
  maxTotalMs?: number;
}

export interface AnchorService {
  extractNodeAnchors: (
    accountId: string,
    dossierId: string,
    nodeId: string,
    options?: { force?: boolean },
  ) => Promise<MaterialAnchorPack>;
}

interface Cue {
  start: number;
  end: number;
  text: string;
}

function parseCurlHeaders(buffer: Buffer): {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
} {
  const crlf = buffer.indexOf(Buffer.from("\r\n\r\n"));
  const lf = buffer.indexOf(Buffer.from("\n\n"));
  const headerEnd = crlf >= 0 ? crlf : lf;
  const bodyStart = headerEnd >= 0 ? headerEnd + (headerEnd === crlf ? 4 : 2) : -1;
  const headerText = buffer
    .subarray(0, headerEnd >= 0 ? headerEnd : buffer.length)
    .toString("latin1");
  let status = 0;
  const headers: Record<string, string> = {};
  for (const line of headerText.split(/\r?\n/)) {
    const statusMatch = line.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
    if (statusMatch) {
      status = Number(statusMatch[1]);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key) headers[key] = value;
  }
  return {
    status,
    headers,
    body: bodyStart >= 0 ? buffer.subarray(bodyStart) : Buffer.alloc(0),
  };
}

const defaultExec: AnchorExec = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: "buffer",
        timeout: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        killSignal: "SIGKILL",
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as Error & { code?: string | number };
          const suffix = stderr ? ` ${stderr.toString("utf8").slice(0, 300)}` : "";
          reject(new Error(`${file} 失败：${failure.message}${suffix}`));
          return;
        }
        resolve({
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? "")),
          stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr ?? "")),
        });
      },
    );
  });

function defaultFetchFactory(): AnchorFetch {
  return async (target, init = {}) => {
    const maxBytes = Math.max(1, init.maxBytes ?? MAX_PDF_BYTES);
    const maxTime = Math.max(1, init.maxTimeSec ?? 15);
    const args = [
      "-q",
      "-sS",
      "--proto",
      "=http,https",
      "--max-time",
      String(maxTime),
      "--connect-timeout",
      "5",
      "--compressed",
      "--globoff",
      "--noproxy",
      "*",
      "-A",
      UA,
      "--max-filesize",
      String(maxBytes),
      "-i",
    ];
    for (const [key, value] of Object.entries(init.headers ?? {}))
      args.push("-H", `${key}: ${value}`);
    const host = target.hostname.replace(/^\[/, "").replace(/\]$/, "");
    if (!host.includes(":") && !/^\d+(?:\.\d+){3}$/.test(host)) {
      const port = target.port || (target.protocol === "https:" ? "443" : "80");
      for (const record of init.addresses ?? [])
        args.push(
          "--resolve",
          `${host}:${port}:${record.family === 6 ? `[${record.address}]` : record.address}`,
        );
    }
    args.push(target.href);
    return new Promise((resolve) => {
      execFile(
        "curl",
        args,
        {
          encoding: "buffer",
          maxBuffer: maxBytes + 1024 * 1024,
          timeout: (maxTime + 3) * 1000,
          killSignal: "SIGKILL",
        },
        (error, stdout) => {
          const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
          const parsed = parseCurlHeaders(buffer);
          const body = parsed.body.subarray(0, maxBytes);
          resolve({
            status: parsed.status,
            headers: parsed.headers,
            body,
            finalUrl: target.href,
            ...(error ? { error: error.message.slice(0, 300) } : {}),
          });
        },
      );
    });
  };
}

function withScheme(raw: string): string {
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

function isPdfUrl(raw: string): boolean {
  try {
    const url = new URL(withScheme(raw));
    return /\.pdf$/i.test(url.pathname) || /\.pdf(?:$|[&#])/i.test(url.search);
  } catch {
    return false;
  }
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "able",
  "能够",
  "理解",
  "掌握",
  "本节",
  "单元",
  "课程",
  "学习",
  "解释",
  "应用",
  "分析",
]);

const ZH_EN_GLOSSARY: Array<[RegExp, string[]]> = [
  [/命题|逻辑|真值|蕴含|等价/, ["logic", "statement", "conditional", "truth", "implication"]],
  [/量词|全称|存在|否定/, ["quantifier", "negation", "universal", "existential"]],
  [/证明|反证|归纳|直接证明|逆否/, ["proof", "contradiction", "induction", "contrapositive", "direct"]],
  [/数论|整除|素数|质数|公约数|欧几里得/, ["divisibility", "prime", "euclidean", "gcd", "integer", "number theory"]],
  [/同余|模算术|费马|欧拉|剩余/, ["congruence", "modular", "fermat", "euler", "residue", "totient"]],
  [/群|环|域|代数|同态/, ["group", "ring", "field", "homomorphism", "algebra"]],
  [/测度|σ-代数|可测|概率空间|公理/, ["measure", "sigma", "algebra", "probability", "measurable", "axiom"]],
  [/随机变量|期望|方差|分布|极限|收敛/, ["random", "variable", "expectation", "variance", "distribution", "convergence"]],
  [/矩阵|特征|线性|向量|空间/, ["matrix", "eigenvalue", "linear", "vector", "subspace"]],
  [/微积分|导数|积分|连续|极限/, ["calculus", "derivative", "integral", "continuity", "limit"]],
  [/苏美尔|楔形|语法|动词|名词/, ["sumerian", "cuneiform", "grammar", "ergative", "verb", "noun"]],
];

/** 从单元标题/目标/材料切片生成真实检索词（附双语学科词扩展）；只用于定位，不写回正文。 */
function keywordsFor(...parts: Array<string | undefined>): string[] {
  const source = parts.filter(Boolean).join("\n");
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (word: string) => {
    const cleaned = word.trim().toLowerCase();
    if (cleaned.length < 2 || STOP_WORDS.has(cleaned) || seen.has(cleaned))
      return;
    seen.add(cleaned);
    out.push(cleaned);
  };
  for (const [pattern, enTerms] of ZH_EN_GLOSSARY) {
    if (pattern.test(source)) {
      for (const term of enTerms) add(term);
    }
  }
  for (const match of source.matchAll(/[\u4e00-\u9fff]+|[A-Za-z][A-Za-z0-9_-]{2,}/g)) {
    const token = match[0];
    if (/^[\u4e00-\u9fff]+$/.test(token)) {
      if (token.length <= 6) add(token);
      else {
        for (let size = 2; size <= 4; size += 1)
          for (let i = 0; i + size <= token.length; i += 1)
            add(token.slice(i, i + size));
      }
    } else add(token);
    if (out.length >= 64) return out;
  }
  return out;
}

/** 从 PDF 前几页目录中解析「标题 → 印刷页码」，并自动估算正文第 1 页偏移量。 */
function parsePdfTocTargets(
  frontPages: string[],
  totalPages: number,
  keywords: string[],
): Array<[number, number]> {
  const tocEntries: Array<{ title: string; printedPage: number; score: number }> = [];
  let printedOnePdfPage: number | null = null;
  for (let i = 0; i < frontPages.length; i += 1) {
    const raw = frontPages[i];
    if (
      printedOnePdfPage === null &&
      i >= 2 &&
      /\b(?:chapter\s+1\b|part\s+i\b|1\.1\s+[A-Z])/i.test(raw) &&
      !/table of contents|contents\s*\n/i.test(raw)
    ) {
      printedOnePdfPage = i + 1;
    }
    if (!/\bcontents\b|目录/i.test(raw) && !/\.{3,}\s*\d+/.test(raw)) continue;
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:chapter\s+\d+|section\s+\d+|\d+(?:\.\d+)?)\s+(.{3,90}?)\s*(?:\.{2,}|\s{3,})(\d{1,4})\s*$/i);
      if (!m) continue;
      const title = m[1].replace(/\.+$/, "").trim();
      const printedPage = Number(m[2]);
      if (!Number.isFinite(printedPage) || printedPage < 1 || printedPage > totalPages) continue;
      const score = scoreText(title, keywords);
      if (score > 0) tocEntries.push({ title, printedPage, score });
    }
  }
  if (!tocEntries.length) return [];
  const offset = printedOnePdfPage !== null ? Math.max(0, printedOnePdfPage - 1) : Math.min(12, Math.floor(totalPages * 0.04));
  const out: Array<[number, number]> = [];
  for (const entry of tocEntries.sort((a, b) => b.score - a.score || a.printedPage - b.printedPage)) {
    const pdfStart = Math.max(1, Math.min(totalPages, entry.printedPage + offset));
    if (out.some(([s, e]) => pdfStart >= s && pdfStart <= e)) continue;
    const pdfEnd = Math.min(totalPages, pdfStart + 4);
    out.push([pdfStart, pdfEnd]);
    if (out.length >= 2) break;
  }
  return out;
}

function scoreText(value: string, keywords: string[]): number {
  const haystack = value.toLowerCase();
  let score = 0;
  for (const keyword of keywords) {
    let index = haystack.indexOf(keyword, 0);
    let hits = 0;
    while (index >= 0 && hits < 8) {
      score += Math.min(3, keyword.length);
      hits += 1;
      index = haystack.indexOf(keyword, index + keyword.length);
    }
  }
  return score;
}

function ruleSymbolTable(excerpt: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = excerpt.split(/\r?\n/).slice(0, 500);
  for (const line of lines) {
    if (Object.keys(out).length >= 12) break;
    const clean = line.trim();
    if (!clean || clean.length > 200) continue;
    const assign = clean.match(
      /^([A-Za-z][A-Za-z0-9_]{0,23})\s*(?::=|≡|=|:=)\s*(.{1,120})$/,
    );
    if (assign && !/^[A-Za-z]$/.test(assign[1])) {
      out[assign[1]] = assign[2].trim();
      continue;
    }
    const defined = clean.match(
      /^(?:设|令|记|定义)\s*([A-Za-z][A-Za-z0-9_]{0,23})\s*(?:为|表示|记作|:=|＝|=)\s*(.{1,120})$/,
    );
    if (defined) {
      out[defined[1]] = defined[2].trim();
      continue;
    }
    const where = clean.match(
      /^(?:where|denote|let)\s+([A-Za-z][A-Za-z0-9_]{0,23})\s+(?:be|denote|is|表示|为)\s+(.{1,120})$/i,
    );
    if (where) out[where[1]] = where[2].trim();
  }
  return out;
}

function cleanPageText(value: string): string {
  return value
    .replace(/\f/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function parseTimestamp(raw: string): number | null {
  const match = raw
    .trim()
    .match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number((match[4] ?? "0").padEnd(3, "0"));
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/** 解析 VTT；只保留带真实起止时间的文本 cue。 */
export function parseVtt(raw: string): Cue[] {
  const cues: Cue[] = [];
  let previous = "";
  for (const block of raw.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n").map((line) => line.trimEnd());
    const stampIndex = lines.findIndex((line) => line.includes("-->"));
    if (stampIndex < 0) continue;
    const [startRaw, endRaw] = lines[stampIndex].split("-->");
    const start = parseTimestamp(startRaw);
    const end = parseTimestamp((endRaw ?? "").trim().split(/\s+/)[0] ?? "");
    if (start === null || end === null || end <= start) continue;
    const body = lines
      .slice(stampIndex + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const decoded = decodeEntities(body);
    if (!decoded || decoded === previous) continue;
    previous = decoded;
    cues.push({ start, end, text: decoded });
    if (cues.length >= 2_000) break;
  }
  return cues;
}

function selectSegments(
  cues: Cue[],
  keywords: string[],
  max: number,
): Array<{ start: number; end: number; text: string; takeaway: string }> {
  if (!cues.length) return [];
  const cueScore = cues.map((cue) => scoreText(cue.text, keywords));
  interface Candidate {
    from: number;
    to: number;
    score: number;
    start: number;
    end: number;
  }
  const candidates: Candidate[] = [];
  const limit = Math.min(cues.length, 800);
  for (let from = 0; from < limit; from += 1) {
    let score = 0;
    for (let to = from; to < limit; to += 1) {
      const duration = cues[to].end - cues[from].start;
      if (duration > 210) break;
      score += cueScore[to];
      if (duration >= 60)
        candidates.push({
          from,
          to,
          score,
          start: cues[from].start,
          end: cues[to].end,
        });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  const chosen: Candidate[] = [];
  for (const candidate of candidates) {
    if (chosen.length >= max) break;
    const overlap = chosen.some(
      (item) => candidate.start < item.end && candidate.end > item.start,
    );
    if (!overlap) chosen.push(candidate);
  }
  if (!chosen.length) {
    const end = cues[limit - 1].end;
    if (end - cues[0].start >= 5)
      chosen.push({
        from: 0,
        to: limit - 1,
        score: cueScore.reduce((a, b) => a + b, 0),
        start: cues[0].start,
        end,
      });
  }
  chosen.sort((a, b) => a.start - b.start);
  return chosen.map((candidate) => {
    let text = "";
    let best = -1;
    let bestScore = -1;
    for (let i = candidate.from; i <= candidate.to; i += 1) {
      text += `${cues[i].text}\n`;
      if (cueScore[i] > bestScore) {
        bestScore = cueScore[i];
        best = i;
      }
    }
    const takeaway =
      (best >= 0 ? cues[best].text : cues[candidate.from].text).slice(0, 160) ||
      cues[candidate.from].text.slice(0, 160);
    return {
      start: Math.floor(candidate.start),
      end: Math.ceil(candidate.end),
      text: text.trim().slice(0, MAX_TRANSCRIPT_CHARS),
      takeaway,
    };
  });
}

export function normalizeRepoRef(
  raw: string,
): { owner: string; repo: string } | null {
  let url: URL;
  try {
    url = new URL(withScheme(raw));
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const segments = url.pathname.split("/").filter(Boolean);
  let owner = "";
  let repo = "";
  if (host === "github.com" && segments.length >= 2) {
    owner = segments[0];
    repo = segments[1];
  } else if (
    host === "api.github.com" &&
    segments[0]?.toLowerCase() === "repos" &&
    segments.length >= 3
  ) {
    owner = segments[1];
    repo = segments[2];
  } else if (host === "raw.githubusercontent.com" && segments.length >= 2) {
    owner = segments[0];
    repo = segments[1];
  } else {
    return null;
  }
  repo = repo.replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo))
    return null;
  return { owner, repo };
}

function chooseCodeWindow(
  content: string,
  keywords: string[],
): { lineRange: [number, number]; verbatimCode: string } | null {
  const lines = content.split("\n");
  if (!lines.length) return null;
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const definition = /^\s*(?:def|class|function|const|let|var|async function|theorem|lemma|#)\b/.test(
      line,
    )
      ? 4
      : 0;
    const score = scoreText(line, keywords) + definition;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  let start = Math.max(1, best + 1 - 5);
  let end = Math.min(lines.length, start + 59);
  let code = lines.slice(start - 1, end).join("\n");
  while (code.length > MAX_CODE_CHARS && end > start) {
    end -= 1;
    code = lines.slice(start - 1, end).join("\n");
  }
  if (!code.trim() || code.length > MAX_CODE_CHARS) return null;
  return { lineRange: [start, end], verbatimCode: code };
}

function gitHubBlobUrl(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
  lineRange: [number, number],
): string {
  const safePath = filePath.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(branch)}/${safePath}#L${lineRange[0]}-L${lineRange[1]}`;
}

const MAX_SIDECAR_BYTES = 8 * 1024 * 1024;

async function readStreamUtf8(
  body: ReadableStream<Uint8Array>,
  maxBytes = MAX_SIDECAR_BYTES,
): Promise<string> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      if (take > 0) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, take));
        total += take;
      }
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function defaultEvidencePackReader(): AnchorEvidencePackReader {
  return {
    readManifest: async (key) => {
      try {
        return await defaultReadManifest(key);
      } catch {
        return null;
      }
    },
    readSidecarText: async (key, itemId, sidecar) => {
      try {
        const opened = await defaultOpenPackItem(key, itemId, sidecar);
        return await readStreamUtf8(opened.body);
      } catch {
        return null;
      }
    },
  };
}

function normHttpUrl(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!/^https?:\/\//i.test(s)) return "";
  return s.replace(/\/+$/, "");
}

export function createAnchorService(options: AnchorServiceOptions): AnchorService {
  const store = options.store;
  const fetcher = options.fetch ?? defaultFetchFactory();
  const exec = options.exec ?? defaultExec;
  const resolveUrl: AnchorUrlResolver =
    options.resolvePublicUrl ?? ((raw) => assertPublicUrl(raw));
  const packReader: AnchorEvidencePackReader =
    options.evidencePack ?? defaultEvidencePackReader();
  const now = options.now ?? (() => new Date());
  const maxTotalMs = options.maxTotalMs ?? TOTAL_BUDGET_MS;

  const fetchWithRedirects = async (
    raw: string,
    init: AnchorFetchInit = {},
  ): Promise<AnchorFetchResponse> => {
    let current = raw;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const checked = await resolveUrl(current);
      const response = await fetcher(checked.url, {
        ...init,
        addresses: checked.addresses,
      });
      if (response.error && response.status === 0)
        throw new Error(response.error);
      const location = response.headers.location;
      if (
        response.status >= 300 &&
        response.status < 400 &&
        location &&
        hop < MAX_REDIRECTS
      ) {
        current = new URL(location, checked.url).href;
        continue;
      }
      return { ...response, finalUrl: checked.url.href };
    }
    throw new Error("重定向次数过多");
  };

  const extractNodeAnchors = async (
    accountId: string,
    dossierId: string,
    nodeId: string,
    extractOptions: { force?: boolean } = {},
  ): Promise<MaterialAnchorPack> => {
    const project = await store.read(accountId, dossierId);
    const node = project.nodes.find((item) => item.id === nodeId);
    if (!node) throw new ApiFailure("NODE_NOT_FOUND", 404, "单元节点不存在。");
    const cached = node.anchors;
    if (
      !extractOptions.force &&
      cached &&
      cached.textbookAnchors.length +
        cached.videoAnchors.length +
        cached.repoAnchors.length >
        0
    )
      return cached;

    const root = await mkdtemp(
      path.join(options.tmpRoot ?? tmpdir(), "reinlab-anchors-"),
    );
    const deadline = Date.now() + maxTotalMs;
    const remaining = () => deadline - Date.now();
    const warnings: string[] = [];
    const textbooks: TextbookAnchor[] = [];
    const videos: VideoAnchor[] = [];
    const repos: RepoAnchor[] = [];

    const materials = project.materials.filter(
      (material) => material.status === "kept",
    );
    const bound = new Set(node.boundMaterials);
    const pick = (types: string[], limit: number): MaterialItem[] => {
      const chosen: MaterialItem[] = [];
      const seen = new Set<string>();
      for (const material of materials) {
        if (seen.has(material.id)) continue;
        if (!bound.has(material.id)) continue;
        if (!types.includes(material.type)) continue;
        seen.add(material.id);
        chosen.push(material);
        if (chosen.length >= limit) return chosen;
      }
      // 只有该模态完全未绑定时，才补同项目 kept 的同类材料。
      if (chosen.length) return chosen;
      for (const material of materials) {
        if (seen.has(material.id)) continue;
        if (!types.includes(material.type)) continue;
        seen.add(material.id);
        chosen.push(material);
        if (chosen.length >= limit) break;
      }
      return chosen;
    };

    const keywordSource = (material: MaterialItem): string[] =>
      keywordsFor(
        node.title,
        node.summary,
        ...node.objectives,
        node.materialScopes[material.id],
        material.title,
      );

    const textbookCandidates = pick(["textbook", "corpus", "syllabus", "exam_archive"], 2);
    const videoCandidates = pick(["video"], 2);
    const repoCandidates = pick(["github"], 1);

    const manifestCache = new Map<string, EvidencePackManifest | null>();
    const loadManifest = async (
      runId: string,
      version: number,
    ): Promise<EvidencePackManifest | null> => {
      const key = `${runId}:${version}`;
      if (manifestCache.has(key)) return manifestCache.get(key) ?? null;
      const manifest = await packReader
        .readManifest({ account: accountId, runId, version })
        .catch(() => null);
      manifestCache.set(key, manifest);
      return manifest;
    };

    const resolvePackTarget = async (
      material: MaterialItem,
    ): Promise<{
      key: { account: string; runId: string; version: number };
      itemId: string;
      kind: MaterialEvidencePackRef["kind"];
      manifestItem: EvidencePackItem | null;
    } | null> => {
      if (material.evidencePack) {
        const ref = material.evidencePack;
        const manifest = await loadManifest(ref.runId, ref.version);
        const manifestItem =
          manifest?.items?.find((i) => i.itemId === ref.itemId) ?? null;
        return {
          key: { account: accountId, runId: ref.runId, version: ref.version },
          itemId: ref.itemId,
          kind: manifestItem?.kind ?? ref.kind,
          manifestItem,
        };
      }
      const scoutPack = project.scout?.evidencePack;
      if (!scoutPack?.runId || !scoutPack?.version) return null;
      const manifest = await loadManifest(scoutPack.runId, scoutPack.version);
      if (!manifest?.items?.length) return null;
      const urlNorm = normHttpUrl(material.url);
      const landingNorm = normHttpUrl(material.landingUrl);
      const matched = manifest.items.find(
        (item) =>
          (material.assetId && (item.itemId === material.assetId || item.sha256 === material.assetId)) ||
          (urlNorm &&
            (normHttpUrl(item.finalUrl) === urlNorm ||
              normHttpUrl(item.sourceUrl) === urlNorm ||
              normHttpUrl(item.landingUrl) === urlNorm)) ||
          (landingNorm && normHttpUrl(item.landingUrl) === landingNorm),
      );
      if (!matched) return null;
      return {
        key: { account: accountId, runId: scoutPack.runId, version: scoutPack.version },
        itemId: matched.itemId,
        kind: matched.kind,
        manifestItem: matched,
      };
    };

    const extractTextbookFromPack = async (
      material: MaterialItem,
      index: number,
      keywords: string[],
    ): Promise<TextbookAnchor[] | null> => {
      const target = await resolvePackTarget(material);
      if (!target) return null;
      const id = `tb-${node.id}-${String(index + 1).padStart(2, "0")}`;

      if (target.kind === "direct_pdf") {
        const [tocRaw, pagesRaw] = await Promise.all([
          packReader.readSidecarText(target.key, target.itemId, "toc"),
          packReader.readSidecarText(target.key, target.itemId, "pages.jsonl"),
        ]);
        if (!pagesRaw) return null;
        const pageMap = new Map<number, string>();
        let maxPage = 0;
        for (const line of pagesRaw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as { page?: unknown; text?: unknown };
            const page = Number(parsed.page);
            const body = typeof parsed.text === "string" ? cleanPageText(parsed.text) : "";
            if (Number.isSafeInteger(page) && page >= 1 && body) {
              pageMap.set(page, body);
              if (page > maxPage) maxPage = page;
            }
          } catch {
            // 跳过坏行
          }
        }
        if (!pageMap.size) return null;

        // 优先结合 toc 标题打分与正文页打分挑页窗
        const tocEntries: Array<{ title: string; page: number; score: number }> = [];
        if (tocRaw) {
          try {
            const parsedToc = JSON.parse(tocRaw) as unknown;
            if (Array.isArray(parsedToc)) {
              for (const entry of parsedToc) {
                if (!isRecord(entry)) continue;
                const page = Number(entry.page);
                const title = text(entry.title, 160);
                if (!Number.isSafeInteger(page) || page < 1 || !title) continue;
                const sc = scoreText(title, keywords);
                if (sc > 0) tocEntries.push({ title, page, score: sc });
              }
            }
          } catch {
            // 忽略非法 toc JSON
          }
        }
        const windows: Array<{ start: number; end: number; title?: string }> = [];
        for (const entry of tocEntries.sort((a, b) => b.score - a.score || a.page - b.page)) {
          if (windows.length >= 2) break;
          if (windows.some((w) => entry.page >= w.start && entry.page <= w.end)) continue;
          const start = entry.page;
          const end = Math.min(maxPage, start + 4);
          windows.push({ start, end, title: entry.title });
        }
        if (!windows.length) {
          const frontMatterRe = /\b(?:table of contents|copyright|isbn|preface|acknowledgments|all rights reserved)\b/i;
          const scored = [...pageMap.entries()].map(([page, body]) => {
            const isFront = (maxPage > 25 && page <= 5) || frontMatterRe.test(body);
            const density = body.length >= 600 ? 4 : body.length >= 250 ? 2 : -2;
            return { page, score: scoreText(body, keywords) + density - (isFront ? 10 : 0) };
          });
          for (const entry of scored.sort((a, b) => b.score - a.score || a.page - b.page)) {
            if (windows.length >= 2) break;
            if (windows.some((w) => entry.page >= w.start && entry.page <= w.end)) continue;
            const start = entry.page;
            const end = Math.min(maxPage, start + 4);
            windows.push({ start, end });
          }
        }
        const found: TextbookAnchor[] = [];
        for (const win of windows) {
          const parts: string[] = [];
          for (let p = win.start; p <= win.end; p += 1) {
            const pgText = pageMap.get(p);
            if (pgText) parts.push(pgText);
          }
          const body = parts.join("\n\n").slice(0, MAX_TEXTBOOK_CHARS).trim();
          if (!body) continue;
          const firstLine =
            win.title ||
            body
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.length >= 2 && l.length <= 120) ||
            text(material.title, 240);
          found.push({
            id: windows.length > 1 ? `${id}-${win.start}` : id,
            materialId: material.id,
            sourceTitle: text(material.title, 200),
            url: text(material.url, 800),
            pageRange: [win.start, win.end],
            sectionTitle: text(firstLine, 240),
            verbatimExcerpt: body,
            symbolTable: ruleSymbolTable(body),
            source: "evidence_pack",
            packItemId: target.itemId,
          });
        }
        return found.length ? found : null;
      }

      if (target.kind === "readable_webpage") {
        const [contentMd, headingsRaw] = await Promise.all([
          packReader.readSidecarText(target.key, target.itemId, "content.md"),
          packReader.readSidecarText(target.key, target.itemId, "headings"),
        ]);
        const markdown = typeof contentMd === "string" ? contentMd.trim() : "";
        if (!markdown) return null;
        let headings: Array<{ title: string; charOffset: number }> = [];
        if (headingsRaw) {
          try {
            const parsed = JSON.parse(headingsRaw) as unknown;
            if (Array.isArray(parsed)) {
              headings = parsed
                .filter(isRecord)
                .map((h) => ({
                  title: text(h.title, 200),
                  charOffset: Math.max(0, Math.floor(Number(h.charOffset) || 0)),
                }))
                .filter((h) => h.title);
            }
          } catch {
            // 忽略非法 headings JSON
          }
        }
        let bestOffset = 0;
        let bestTitle = text(material.title, 240);
        if (headings.length) {
          let bestScore = -1;
          for (let i = 0; i < headings.length; i += 1) {
            const cur = headings[i];
            const nextOffset =
              i + 1 < headings.length
                ? Math.max(cur.charOffset, headings[i + 1].charOffset)
                : markdown.length;
            const sectionSlice = markdown.slice(
              cur.charOffset,
              Math.min(nextOffset, cur.charOffset + MAX_TEXTBOOK_CHARS),
            );
            const sc = scoreText(cur.title, keywords) * 3 + scoreText(sectionSlice, keywords);
            if (sc > bestScore) {
              bestScore = sc;
              bestOffset = cur.charOffset;
              bestTitle = cur.title;
            }
          }
        } else {
          // 按段落窗选最高相关段
          const step = 600;
          let bestScore = -1;
          for (let offset = 0; offset < Math.min(markdown.length, 48_000); offset += step) {
            const sc = scoreText(markdown.slice(offset, offset + MAX_TEXTBOOK_CHARS), keywords);
            if (sc > bestScore) {
              bestScore = sc;
              bestOffset = offset;
            }
          }
        }
        const body = markdown.slice(bestOffset, bestOffset + MAX_TEXTBOOK_CHARS).trim();
        if (!body) return null;
        return [
          {
            id,
            materialId: material.id,
            sourceTitle: text(material.title, 200),
            url: text(material.url, 800),
            pageRange: null,
            sectionTitle: text(bestTitle, 240),
            verbatimExcerpt: body,
            symbolTable: ruleSymbolTable(body),
            source: "evidence_pack",
            packItemId: target.itemId,
          },
        ];
      }

      return null;
    };

    const extractVideoFromPack = async (
      material: MaterialItem,
      anchorIndex: number,
    ): Promise<VideoAnchor[] | null> => {
      const target = await resolvePackTarget(material);
      if (!target || target.kind !== "captioned_video") return null;
      const rawTranscript = await packReader.readSidecarText(
        target.key,
        target.itemId,
        "transcript",
      );
      if (!rawTranscript) return null;
      let cues: Cue[] = [];
      try {
        const parsed = JSON.parse(rawTranscript) as unknown;
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!isRecord(entry)) continue;
            const start = Number(entry.start);
            const end = Number(entry.end);
            const body = text(entry.text, 600);
            if (Number.isFinite(start) && Number.isFinite(end) && end > start && body) {
              cues.push({ start, end, text: body });
            }
          }
        }
      } catch {
        cues = parseVtt(rawTranscript);
      }
      if (!cues.length) return null;

      const parsedUrl = parseYoutubeUrl(withScheme(material.url));
      const measuredVid = text(target.manifestItem?.measurements?.videoId, 20);
      const videoId =
        parsedUrl.videoId ||
        (/^[A-Za-z0-9_-]{11}$/.test(measuredVid) ? measuredVid : "");
      if (!videoId) return null;

      const keywords = keywordSource(material);
      const segments = selectSegments(cues, keywords, 2);
      return segments.map((segment, index) => ({
        id: `yt-${node.id}-${String(anchorIndex + index + 1).padStart(2, "0")}`,
        materialId: material.id,
        sourceTitle: text(material.title, 200),
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}&t=${segment.start}s`,
        startSec: segment.start,
        endSec: segment.end,
        transcriptSnippet: segment.text,
        keyTakeaway: segment.takeaway,
        source: "evidence_pack",
        packItemId: target.itemId,
      }));
    };

    const extractRepoFromPack = async (
      material: MaterialItem,
      index: number,
    ): Promise<RepoAnchor | null> => {
      const target = await resolvePackTarget(material);
      if (!target || target.kind !== "git_repo") return null;
      const [metaRaw, treeRaw, snippetsRaw] = await Promise.all([
        packReader.readSidecarText(target.key, target.itemId, "meta"),
        packReader.readSidecarText(target.key, target.itemId, "tree"),
        packReader.readSidecarText(target.key, target.itemId, "snippets"),
      ]);
      if (!snippetsRaw) return null;
      let meta: Record<string, unknown> = {};
      if (metaRaw) {
        try {
          const parsed = JSON.parse(metaRaw);
          if (isRecord(parsed)) meta = parsed;
        } catch {
          // 忽略
        }
      }
      let treeFileCount = 0;
      if (treeRaw) {
        try {
          const parsed = JSON.parse(treeRaw);
          if (isRecord(parsed) && Array.isArray(parsed.entries))
            treeFileCount = parsed.entries.length;
        } catch {
          // 忽略
        }
      }
      let snippets: Array<{ path: string; startLine: number; endLine: number; text: string }> = [];
      try {
        const parsed = JSON.parse(snippetsRaw) as unknown;
        if (Array.isArray(parsed)) {
          snippets = parsed
            .filter(isRecord)
            .map((s) => ({
              path: text(s.path, 500),
              startLine: Math.max(1, Math.floor(Number(s.startLine) || 1)),
              endLine: Math.max(1, Math.floor(Number(s.endLine) || 1)),
              text: typeof s.text === "string" ? s.text : "",
            }))
            .filter((s) => s.path && s.text.trim());
        }
      } catch {
        return null;
      }
      if (!snippets.length) return null;

      const keywords = keywordSource(material);
      const ranked = [...snippets]
        .map((snippet) => ({
          snippet,
          score:
            scoreText(snippet.path, keywords) * 3 +
            scoreText(snippet.text.slice(0, 4000), keywords),
        }))
        .sort((a, b) => b.score - a.score);
      const chosen = ranked[0].snippet;
      const win = chooseCodeWindow(chosen.text, keywords);
      if (!win) return null;
      const offset = chosen.startLine - 1;
      const lineRange: [number, number] = [
        win.lineRange[0] + offset,
        win.lineRange[1] + offset,
      ];

      const canonicalRepo =
        text(meta.canonicalRepo, 200) ||
        (() => {
          const parsed = normalizeRepoRef(material.url);
          return parsed ? `${parsed.owner}/${parsed.repo}` : "";
        })();
      const [owner, repo] = canonicalRepo.split("/");
      const refSeg = text(meta.commitSha, 80) || text(meta.defaultBranch, 120) || "main";
      const blobUrl =
        owner && repo
          ? gitHubBlobUrl(owner, repo, refSeg, chosen.path, lineRange)
          : text(material.url, 1_000);
      const symbols = [
        ...new Set(
          win.verbatimCode
            .split(/\r?\n/)
            .map(
              (line) =>
                line.match(
                  /^\s*(?:def|class|function|async function|const|let|var|theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_]*)/,
                )?.[1] ?? "",
            )
            .filter(Boolean),
        ),
      ].slice(0, 6);

      return {
        id: `gh-${node.id}-${String(index + 1).padStart(2, "0")}`,
        materialId: material.id,
        repo: canonicalRepo || text(material.source, 200),
        url: blobUrl,
        filePath: chosen.path,
        lineRange,
        verbatimCode: win.verbatimCode,
        symbolNotes: [
          `Evidence Pack 快照 ${chosen.path} 第 ${lineRange[0]}-${lineRange[1]} 行`,
          treeFileCount ? `仓库树 ${treeFileCount} 项` : "",
          symbols.length ? `关键符号：${symbols.join("、")}` : "",
        ]
          .filter(Boolean)
          .join("；")
          .slice(0, 600),
        source: "evidence_pack",
        packItemId: target.itemId,
      };
    };

    const extractTextbooks = async () => {
      for (let index = 0; index < textbookCandidates.length; index += 1) {
        const material = textbookCandidates[index];
        try {
          if (remaining() <= 500) throw new Error("总耗时预算用尽");
          const found = await extractTextbook(material, index);
          for (const anchor of found) {
            textbooks.push(anchor);
            if (textbooks.length >= 3) return;
          }
        } catch (error) {
          warnings.push(
            `教材《${text(material.title, 80)}》抽取失败：${(error as Error).message.slice(0, 240)}`,
          );
        }
      }
    };

    const extractTextbook = async (
      material: MaterialItem,
      index: number,
    ): Promise<TextbookAnchor[]> => {
      const id = `tb-${node.id}-${String(index + 1).padStart(2, "0")}`;
      const keywords = keywordSource(material);
      const excerpt =
        typeof material.excerpt === "string" ? material.excerpt.trim() : "";
      if (excerpt) {
        const body = excerpt.slice(0, MAX_TEXTBOOK_CHARS);
        return [
          {
            id,
            materialId: material.id,
            sourceTitle: text(material.title, 200),
            url: text(material.url, 800),
            pageRange: null,
            sectionTitle: text(material.title, 240),
            verbatimExcerpt: body,
            symbolTable: ruleSymbolTable(body),
            source: "local_excerpt",
          },
        ];
      }
      // 优先读取 Swarm v2 Evidence Pack 本机快照（direct_pdf 的 toc+pages.jsonl 或 readable_webpage 的 content.md+headings）
      const fromPack = await extractTextbookFromPack(material, index, keywords);
      if (fromPack?.length) return fromPack;
      if (!isPdfUrl(material.url)) {
        warnings.push(
          `教材《${text(material.title, 80)}》没有书摘或 Evidence Pack 快照，也不是公网 PDF，已跳过。`,
        );
        return [];
      }
      const response = await fetchWithRedirects(withScheme(material.url), {
        maxBytes: MAX_PDF_BYTES,
        maxTimeSec: Math.max(1, Math.min(15, Math.floor(remaining() / 1000))),
      });
      if (response.status < 200 || response.status >= 300)
        throw new Error(`PDF 下载返回 HTTP ${response.status || "超时"}`);
      if (response.error) throw new Error(response.error);
      const bytes = response.body;
      if (!bytes.length || bytes.subarray(0, 5).toString("latin1") !== "%PDF-")
        throw new Error("响应不是 PDF 文件");
      if (bytes.length > MAX_PDF_BYTES) throw new Error("PDF 超过 200MB");
      const file = path.join(root, `textbook-${index}.pdf`);
      await writeFile(file, bytes);

      const info = await exec("pdfinfo", [file], {
        timeoutMs: Math.max(1_000, Math.min(COMMAND_TIMEOUT_MS, remaining())),
      });
      const pages = Number(
        (info.stdout.toString("utf8").match(/^Pages:\s+(\d+)/m) ?? [])[1],
      );
      if (!Number.isFinite(pages) || pages < 1)
        throw new Error("pdfinfo 未返回有效页数");

      const tocEnd = Math.min(32, pages);
      const toc = await exec(
        "pdftotext",
        ["-f", "1", "-l", String(tocEnd), "-layout", file, "-"],
        {
          timeoutMs: Math.max(1_000, Math.min(COMMAND_TIMEOUT_MS, remaining())),
        },
      );
      const pageTexts = toc.stdout.toString("utf8").split("\f");
      const windows: Array<[number, number]> = parsePdfTocTargets(
        pageTexts,
        pages,
        keywords,
      );
      if (!windows.length) {
        const frontMatterRe = /\b(?:table of contents|copyright|isbn|preface|acknowledgments|gnu free documentation|all rights reserved)\b/i;
        const scored = pageTexts.map((pageText, pageIndex) => {
          const page = pageIndex + 1;
          const cleanLen = pageText.replace(/\s+/g, " ").trim().length;
          const isCoverOrToc = (pages > 25 && page <= 5) || frontMatterRe.test(pageText);
          const densityBonus = cleanLen >= 600 ? 4 : cleanLen >= 250 ? 2 : -4;
          const rawScore = scoreText(pageText, keywords) + densityBonus - (isCoverOrToc ? 12 : 0);
          return { page, score: rawScore };
        });
        for (const entry of [...scored].sort(
          (a, b) => b.score - a.score || a.page - b.page,
        )) {
          if (windows.length >= 2) break;
          if (entry.score <= 0) continue;
          if (windows.some(([start, end]) => entry.page >= start && entry.page <= end))
            continue;
          let start = Math.max(pages > 25 ? 6 : 1, entry.page);
          let end = Math.min(pages, start + 4);
          if (end - start < 4) start = Math.max(1, end - 4);
          windows.push([start, end]);
        }
      }
      if (!windows.length && pages > 0) {
        const fallbackStart = pages > 25 ? Math.min(10, pages) : 1;
        windows.push([fallbackStart, Math.min(pages, fallbackStart + 4)]);
      }

      const found: TextbookAnchor[] = [];
      for (const [start, end] of windows) {
        if (remaining() <= 500) throw new Error("总耗时预算用尽");
        const window = await exec(
          "pdftotext",
          ["-f", String(start), "-l", String(end), "-layout", file, "-"],
          {
            timeoutMs: Math.max(
              1_000,
              Math.min(COMMAND_TIMEOUT_MS, remaining()),
            ),
          },
        );
        const body = cleanPageText(window.stdout.toString("utf8")).slice(
          0,
          MAX_TEXTBOOK_CHARS,
        );
        if (!body.trim()) continue;
        const firstLine =
          body
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length >= 2 && line.length <= 120) ?? "";
        found.push({
          id: windows.length > 1 ? `${id}-${start}` : id,
          materialId: material.id,
          sourceTitle: text(material.title, 200),
          url: text(material.url, 800),
          pageRange: [start, end],
          sectionTitle: firstLine || text(material.title, 240),
          verbatimExcerpt: body,
          symbolTable: ruleSymbolTable(body),
          source: "public_fetch",
        });
        if (found.length >= 2) break;
      }
      if (found.length) return found;
      throw new Error("PDF 相关页窗口没有可提取文本");
    };

    const extractVideos = async () => {
      let created = 0;
      for (let index = 0; index < videoCandidates.length; index += 1) {
        const material = videoCandidates[index];
        if (created >= 2) return;
        try {
          if (remaining() <= 500) throw new Error("总耗时预算用尽");
          const fromPack = await extractVideoFromPack(material, created);
          if (fromPack?.length) {
            for (const anchor of fromPack) {
              videos.push(anchor);
              created += 1;
              if (created >= 2) return;
            }
            continue;
          }
          const refs = await videoRefs(material);
          for (const ref of refs) {
            if (created >= 2) return;
            const anchors = await extractVideo(material, ref, index, created);
            for (const anchor of anchors) {
              videos.push(anchor);
              created += 1;
              if (created >= 2) return;
            }
          }
        } catch (error) {
          warnings.push(
            `视频《${text(material.title, 80)}》抽取失败：${(error as Error).message.slice(0, 240)}`,
          );
        }
      }
    };

    const videoRefs = async (
      material: MaterialItem,
    ): Promise<Array<{ videoId: string; title: string }>> => {
      const parsed = parseYoutubeUrl(withScheme(material.url));
      if (!parsed.isYoutube)
        throw new Error("不是 YouTube 链接");
      if (parsed.videoId)
        return [{ videoId: parsed.videoId, title: text(material.title, 200) }];
      if (!parsed.listId) throw new Error("链接中没有视频或播放列表 ID");
      const result = await exec(
        "yt-dlp",
        [
          "--flat-playlist",
          "--playlist-items",
          "1-3",
          "--dump-single-json",
          "--no-warnings",
          withScheme(material.url),
        ],
        {
          timeoutMs: Math.max(1_000, Math.min(COMMAND_TIMEOUT_MS, remaining())),
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const parsedJson = JSON.parse(result.stdout.toString("utf8")) as unknown;
      const entries = isRecord(parsedJson) && Array.isArray(parsedJson.entries)
        ? parsedJson.entries
        : [];
      const out: Array<{ videoId: string; title: string }> = [];
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const videoId = text(entry.id, 20);
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
        out.push({
          videoId,
          title: text(entry.title, 200) || text(material.title, 200),
        });
        if (out.length >= 2) break;
      }
      if (!out.length) throw new Error("播放列表没有返回真实视频 ID");
      return out;
    };

    const extractVideo = async (
      material: MaterialItem,
      ref: { videoId: string; title: string },
      materialIndex: number,
      anchorIndex: number,
    ): Promise<VideoAnchor[]> => {
      const directory = path.join(
        root,
        `yt-${materialIndex}-${ref.videoId}`,
      );
      await mkdir(directory, { recursive: true });
      try {
        await exec(
          "yt-dlp",
          [
            "--skip-download",
            "--write-auto-subs",
            "--write-subs",
            "--sub-langs",
            "en.*,zh.*",
            "--sub-format",
            "vtt",
            "--no-playlist",
            "--no-warnings",
            "-o",
            path.join(directory, "%(id)s.%(ext)s"),
            `https://www.youtube.com/watch?v=${ref.videoId}`,
          ],
          {
            timeoutMs: Math.max(
              1_000,
              Math.min(COMMAND_TIMEOUT_MS, remaining()),
            ),
            maxBuffer: 4 * 1024 * 1024,
          },
        );
      } catch (error) {
        warnings.push(
          `视频 ${ref.videoId} 字幕抓取失败：${(error as Error).message.slice(0, 200)}`,
        );
        return [];
      }
      const files = (await readdir(directory).catch(() => []))
        .filter((name) => name.toLowerCase().endsWith(".vtt"))
        .slice(0, 4);
      if (!files.length) {
        warnings.push(`视频 ${ref.videoId} 没有可用字幕（en/zh）。`);
        return [];
      }
      const keywords = keywordSource(material);
      let cues: Cue[] = [];
      for (const file of files) {
        const parsed = parseVtt(await readFile(path.join(directory, file), "utf8"));
        if (parsed.length > cues.length) cues = parsed;
      }
      if (!cues.length) {
        warnings.push(`视频 ${ref.videoId} 字幕为空或无法解析。`);
        return [];
      }
      const segments = selectSegments(cues, keywords, 2);
      return segments.map((segment, index) => ({
        id: `yt-${node.id}-${String(anchorIndex + index + 1).padStart(2, "0")}`,
        materialId: material.id,
        sourceTitle: ref.title,
        videoId: ref.videoId,
        url: `https://www.youtube.com/watch?v=${ref.videoId}&t=${segment.start}s`,
        startSec: segment.start,
        endSec: segment.end,
        transcriptSnippet: segment.text,
        keyTakeaway: segment.takeaway,
        source: "public_fetch",
      }));
    };

    const extractRepos = async () => {
      for (const material of repoCandidates) {
        try {
          if (remaining() <= 500) throw new Error("总耗时预算用尽");
          const anchor = await extractRepo(material, 0);
          if (anchor) repos.push(anchor);
        } catch (error) {
          warnings.push(
            `仓库《${text(material.title, 80)}》抽取失败：${(error as Error).message.slice(0, 240)}`,
          );
        }
      }
    };

    const extractRepo = async (
      material: MaterialItem,
      index: number,
    ): Promise<RepoAnchor | null> => {
      const fromPack = await extractRepoFromPack(material, index);
      if (fromPack) return fromPack;
      const ref = normalizeRepoRef(material.url);
      if (!ref) throw new Error("不是标准 GitHub 仓库链接");
      const headers = {
        "user-agent": "ReinLab-CURR-Control",
        accept: "application/vnd.github+json",
      };
      const repoResponse = await fetchWithRedirects(
        `https://api.github.com/repos/${ref.owner}/${ref.repo}`,
        {
          headers,
          maxBytes: 200_000,
          maxTimeSec: Math.max(1, Math.min(15, Math.floor(remaining() / 1000))),
        },
      );
      if (repoResponse.status < 200 || repoResponse.status >= 300)
        throw new Error(`GitHub 仓库 API 返回 HTTP ${repoResponse.status}`);
      const repoJson = JSON.parse(repoResponse.body.toString("utf8")) as unknown;
      const branch =
        (isRecord(repoJson) && text(repoJson.default_branch, 120)) || "main";
      const treeResponse = await fetchWithRedirects(
        `https://api.github.com/repos/${ref.owner}/${ref.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
        {
          headers,
          maxBytes: 4 * 1024 * 1024,
          maxTimeSec: Math.max(1, Math.min(15, Math.floor(remaining() / 1000))),
        },
      );
      if (treeResponse.status < 200 || treeResponse.status >= 300)
        throw new Error(`GitHub Tree API 返回 HTTP ${treeResponse.status}`);
      const treeJson = JSON.parse(treeResponse.body.toString("utf8")) as unknown;
      const entries =
        isRecord(treeJson) && Array.isArray(treeJson.tree) ? treeJson.tree : [];
      const keywords = keywordSource(material);
      const repoNoiseRe = /(?:^|\/)(?:conftest\.py|setup\.py|__init__\.py|conf\.py|readme(?:\.[^/]+)?|license(?:\.[^/]+)?|changelog(?:\.[^/]+)?|contributing(?:\.[^/]+)?|code_of_conduct(?:\.[^/]+)?)$/i;
      const files = entries
        .filter(isRecord)
        .filter((entry) => entry.type === "blob")
        .map((entry) => ({
          path: text(entry.path, 500),
          size: Number(entry.size) || 0,
        }))
        .filter(
          (entry) =>
            /\.(?:py|ts|sage|md)$/i.test(entry.path) &&
            !repoNoiseRe.test(entry.path) &&
            entry.size > 0 &&
            entry.size <= MAX_REPO_BYTES,
        )
        .map((entry) => {
          const isCode = /\.(?:py|ts|sage)$/i.test(entry.path);
          const topicScore = scoreText(entry.path, keywords);
          return {
            ...entry,
            topicScore,
            score:
              topicScore * 3 +
              (isCode ? 4 : 0) -
              entry.path.split("/").length * 0.15,
          };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 8);
      if (!files.length) throw new Error("仓库没有与本单元相关的源码文件（已过滤配置/README）");
      for (const file of files) {
        const rawPath = file.path.split("/").map(encodeURIComponent).join("/");
        const rawResponse = await fetchWithRedirects(
          `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${branch}/${rawPath}`,
          {
            maxBytes: MAX_REPO_BYTES + 1,
            maxTimeSec: Math.max(
              1,
              Math.min(15, Math.floor(remaining() / 1000)),
            ),
          },
        );
        if (rawResponse.status < 200 || rawResponse.status >= 300) continue;
        if (rawResponse.body.length > MAX_REPO_BYTES) continue;
        const content = rawResponse.body.toString("utf8");
        if (!content.trim() || content.includes("\u0000")) continue;
        if (file.topicScore <= 0 && scoreText(content.slice(0, 4000), keywords) < 6)
          continue;
        const window = chooseCodeWindow(content, keywords);
        if (!window) continue;
        const symbols = [
          ...new Set(
            window.verbatimCode
              .split(/\r?\n/)
              .map(
                (line) =>
                  line.match(
                    /^\s*(?:def|class|function|async function|const|let|var|theorem|lemma)\s+([A-Za-z_][A-Za-z0-9_]*)/,
                  )?.[1] ?? "",
              )
              .filter(Boolean),
          ),
        ].slice(0, 6);
        return {
          id: `gh-${node.id}-${String(index + 1).padStart(2, "0")}`,
          materialId: material.id,
          repo: `${ref.owner}/${ref.repo}`,
          url: gitHubBlobUrl(
            ref.owner,
            ref.repo,
            branch,
            file.path,
            window.lineRange,
          ),
          filePath: file.path,
          lineRange: window.lineRange,
          verbatimCode: window.verbatimCode,
          symbolNotes: [
            `真实文件 ${file.path} 第 ${window.lineRange[0]}-${window.lineRange[1]} 行`,
            symbols.length ? `关键符号：${symbols.join("、")}` : "",
          ]
            .filter(Boolean)
            .join("；")
            .slice(0, 600),
          source: "public_fetch",
        };
      }
      throw new Error("没有可读取的源码原文");
    };

    try {
      await Promise.all([
        extractTextbooks().catch((error: unknown) => {
          warnings.push(`教材抽取失败：${(error as Error).message.slice(0, 240)}`);
        }),
        extractVideos().catch((error: unknown) => {
          warnings.push(`视频抽取失败：${(error as Error).message.slice(0, 240)}`);
        }),
        extractRepos().catch((error: unknown) => {
          warnings.push(`仓库抽取失败：${(error as Error).message.slice(0, 240)}`);
        }),
      ]);

      let pack: MaterialAnchorPack = {
        extractedAt: now().toISOString(),
        nodeId: node.id,
        textbookAnchors: textbooks,
        videoAnchors: videos,
        repoAnchors: repos,
        warnings: [...new Set(warnings)].slice(0, 24),
      };

      const saved = await store.mutate(accountId, dossierId, (current) => {
        const target = current.nodes.find((item) => item.id === node.id);
        if (!target) return;
        const previous = target.anchors;
        const previousCount = previous
          ? previous.textbookAnchors.length +
            previous.videoAnchors.length +
            previous.repoAnchors.length
          : 0;
        const nextCount =
          pack.textbookAnchors.length +
          pack.videoAnchors.length +
          pack.repoAnchors.length;
        if (!nextCount && previousCount > 0 && previous) {
          pack = {
            ...previous,
            warnings: [
              ...new Set([...previous.warnings, ...pack.warnings]),
            ].slice(0, 24),
          };
        }
        target.anchors = pack;
      });
      const latest = saved.nodes.find((item) => item.id === node.id);
      return latest?.anchors ?? pack;
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  };

  return { extractNodeAnchors };
}

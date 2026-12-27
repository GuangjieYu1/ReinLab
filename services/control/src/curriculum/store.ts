/**
 * 课程正文、伴学原文和 TTS 缓存的本地持久化。
 *
 * 课程正文：<kernelHome>/curriculum/<accountId>/<dossierId>.json
 * 伴学原文：<kernelHome>/transcripts/<accountId>/<dossierId>.jsonl
 * TTS 缓存：<kernelHome>/curriculum/_tts-cache/...
 *
 * 路径组件只接受服务端已验证的 UUID；写入一律同目录临时文件 + rename，同一份
 * 档案的读改写用进程内 promise 链串行。缺失正文返回空立项单，但不落盘；损坏
 * 的 JSON 明确报错且绝不覆盖原件。
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, lstat } from "node:fs/promises";
import path from "node:path";
import { ApiFailure } from "../api/errors";
import {
  CURRICULUM_SCHEMA_VERSION,
  createInitialProject,
  ensureLearnerProfile,
  isRecord,
  normalizeProject,
  nowIso,
  type CurriculumProject,
  type CurriculumPublicView,
  type MaterialItem,
  type PublicMaterialItem,
  type TranscriptEntry,
} from "./types";
import { isClosedBookActive, publicTeachBack } from "./mastery";

export const UUID_PATH_RE = /^[0-9a-f-]{36}$/;
const SAFE_PART_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UUID_FILE_RE = /^([0-9a-f-]{36})\.json$/;

export function assertUuidSegment(value: string, label = "档案标识"): string {
  if (typeof value !== "string" || !UUID_PATH_RE.test(value))
    throw new ApiFailure(
      "CURRICULUM_ID_INVALID",
      400,
      `${label}格式不正确。`,
    );
  return value;
}

function assertSafePart(value: string, label = "缓存路径"): string {
  if (
    typeof value !== "string" ||
    !SAFE_PART_RE.test(value) ||
    value === "." ||
    value === ".."
  )
    throw new ApiFailure(
      "CURRICULUM_PATH_INVALID",
      400,
      `${label}包含不合法字符。`,
    );
  return value;
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

export interface StoredSourceChunk {
  chunkId: string;
  index: number;
  locator: string;
  text: string;
  chars: number;
}

export interface CurriculumStore {
  readonly kernelHome: string;
  curriculumPath: (accountId: string, dossierId: string) => string;
  transcriptPath: (accountId: string, dossierId: string) => string;
  ttsCachePath: (...parts: string[]) => string;
  /** 原子写入材料分片全文：<root>/bundles/<account>/<dossier>/<source>/chunks.jsonl */
  writeSourceChunks: (
    accountId: string,
    dossierId: string,
    sourceId: string,
    chunks: StoredSourceChunk[],
  ) => Promise<void>;
  /** 读取材料分片全文；文件不存在时返回空数组。 */
  readSourceChunks: (
    accountId: string,
    dossierId: string,
    sourceId: string,
  ) => Promise<StoredSourceChunk[]>;
  read: (accountId: string, dossierId: string, subject?: string) => Promise<CurriculumProject>;
  exists: (accountId: string, dossierId: string) => Promise<boolean>;
  /** 同档串行读改写，返回落盘后的课程。 */
  mutate: (
    accountId: string,
    dossierId: string,
    fn: (project: CurriculumProject) => void | Promise<void>,
  ) => Promise<CurriculumProject>;
  /** 需要把闭包结果一起带出来时用这个，锁与 mutate 相同。 */
  mutateWithResult: <T>(
    accountId: string,
    dossierId: string,
    fn: (project: CurriculumProject) => T | Promise<T>,
  ) => Promise<{ project: CurriculumProject; result: T }>;
  /** 外部已构造完整课程时使用；默认要求 revision 与磁盘一致。 */
  write: (
    accountId: string,
    dossierId: string,
    project: CurriculumProject,
    options?: { expectedRevision?: number },
  ) => Promise<CurriculumProject>;
  save: CurriculumStore["write"];
  listProjects: () => Promise<StoredCurriculum[]>;
  appendTranscript: (
    accountId: string,
    dossierId: string,
    entry: TranscriptEntry,
  ) => Promise<TranscriptAppendResult>;
  readTranscript: (accountId: string, dossierId: string) => Promise<TranscriptEntry[]>;
  readTranscriptMeta: (
    accountId: string,
    dossierId: string,
  ) => Promise<{ count: number; entries: TranscriptEntry[]; file: string }>;
  runIdempotent: <T>(
    accountId: string,
    dossierId: string,
    op: string,
    idempotencyKey: string,
    fn: () => Promise<T> | T,
  ) => Promise<T>;
  /** 仅测试/诊断用：清空进程内幂等与锁表。 */
  resetInProcessState: () => void;
}

export interface StoredCurriculum {
  accountId: string;
  dossierId: string;
  project: CurriculumProject;
}

export interface TranscriptAppendResult {
  entry: TranscriptEntry;
  appended: boolean;
  count: number;
}

type NodeError = Error & { code?: string };

const isNodeError = (error: unknown): error is NodeError =>
  error instanceof Error && "code" in error;

function corrupt(dossierId: string): ApiFailure {
  return new ApiFailure(
    "CURRICULUM_CORRUPT",
    500,
    `课程正文（${dossierId}）不是合法 JSON，已保留原件；请从备份恢复或重新导入后再打开。`,
  );
}

/**
 * 教材只回传 400 字预览，试卷逐题移除 referenceAnswer。公开投影也用于导入
 * 回读和错误后的重读，避免任何入口把全文或标准答案带出去。
 */
export function toPublicView(project: CurriculumProject): CurriculumPublicView {
  // anchors、lesson.variants 与 lesson.classroom 都是公开渲染所需字段：整档
  // 深拷贝原样保留，只裁剪材料全文、试卷标准答案与费曼隐藏迷思；闭卷考核
  // 进行中返回最小投影，绝不通过 GET D 泄露讲稿/原材答案。
  const clone = JSON.parse(JSON.stringify(project)) as CurriculumProject;
  const profile = ensureLearnerProfile(clone);
  const closedBookNodeId = isClosedBookActive(clone);
  const closed = closedBookNodeId !== null;
  const materials: PublicMaterialItem[] = clone.materials.map((material) => {
    const { excerpt, ...rest } = material as MaterialItem;
    return {
      ...rest,
      excerptPreview:
        !closed && typeof excerpt === "string" ? excerpt.slice(0, 400) : "",
    };
  });
  const exams: CurriculumPublicView["exams"] = {};
  for (const [nodeId, exam] of Object.entries(clone.exams ?? {})) {
    exams[nodeId] = {
      ...exam,
      questions: (exam.questions ?? []).map((question) => {
        const { referenceAnswer: _referenceAnswer, ...publicQuestion } = question;
        return publicQuestion;
      }),
    };
  }
  const teachbacks: CurriculumPublicView["teachbacks"] = {};
  for (const [nodeId, session] of Object.entries(clone.teachbacks ?? {})) {
    teachbacks[nodeId] = publicTeachBack(session);
  }
  const patches = Array.isArray(clone.patches) ? clone.patches : [];
  const nodes = closed
    ? clone.nodes.map((node) =>
        node.id === closedBookNodeId
          ? {
              ...node,
              lessons: (node.lessons ?? []).map((lesson) => ({
                ...lesson,
                classroom: null,
              })),
            }
          : node,
      )
    : clone.nodes;
  return {
    ...clone,
    ...(closed ? { tutor: {}, tutorThreads: {}, nodes } : {}),
    learnerProfile: profile,
    materials,
    exams,
    teachbacks,
    patches,
    closedBookNodeId,
  };
}

export function createCurriculumStore(kernelHome: string): CurriculumStore {
  if (typeof kernelHome !== "string" || !path.isAbsolute(kernelHome))
    throw new ApiFailure(
      "CURRICULUM_STORAGE_INVALID",
      503,
      "课程存储目录必须使用绝对路径。",
    );

  const curriculumRoot = path.join(kernelHome, "curriculum");
  const bundlesRoot = path.join(curriculumRoot, "bundles");
  const transcriptRoot = path.join(kernelHome, "transcripts");
  const ttsRoot = path.join(curriculumRoot, "_tts-cache");
  const locks = new Map<string, Promise<void>>();
  const inflightIdempotency = new Map<string, Promise<unknown>>();
  const completedIdempotency = new Map<string, unknown>();

  const curriculumPath = (accountId: string, dossierId: string): string => {
    assertUuidSegment(accountId, "账户标识");
    assertUuidSegment(dossierId);
    const directory = path.join(curriculumRoot, accountId);
    const target = path.join(directory, `${dossierId}.json`);
    if (!within(curriculumRoot, target))
      throw new ApiFailure("CURRICULUM_PATH_INVALID", 400, "课程路径越界。");
    return target;
  };

  const transcriptPath = (accountId: string, dossierId: string): string => {
    assertUuidSegment(accountId, "账户标识");
    assertUuidSegment(dossierId);
    const directory = path.join(transcriptRoot, accountId);
    const target = path.join(directory, `${dossierId}.jsonl`);
    if (!within(transcriptRoot, target))
      throw new ApiFailure("CURRICULUM_PATH_INVALID", 400, "转录路径越界。");
    return target;
  };

  const ttsCachePath = (...parts: string[]): string => {
    if (!parts.length)
      throw new ApiFailure("CURRICULUM_PATH_INVALID", 400, "TTS 缓存路径为空。");
    const safe = parts.map((part) => assertSafePart(part));
    const target = path.join(ttsRoot, ...safe);
    if (!within(ttsRoot, target))
      throw new ApiFailure("CURRICULUM_PATH_INVALID", 400, "TTS 缓存路径越界。");
    return target;
  };

  const sourceChunksPath = (
    accountId: string,
    dossierId: string,
    sourceId: string,
  ): string => {
    assertUuidSegment(accountId, "账户标识");
    assertUuidSegment(dossierId);
    const safeSourceId = assertSafePart(sourceId, "材料分片标识");
    const target = path.join(
      bundlesRoot,
      accountId,
      dossierId,
      safeSourceId,
      "chunks.jsonl",
    );
    if (!within(bundlesRoot, target))
      throw new ApiFailure("CURRICULUM_PATH_INVALID", 400, "材料分片路径越界。");
    return target;
  };

  const withLock = async <T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => gate);
    locks.set(key, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    }
  };

  const readUnlocked = async (
    dossierId: string,
    accountId: string,
    subject?: string,
  ): Promise<CurriculumProject> => {
    const file = curriculumPath(accountId, dossierId);
    const raw = await readFile(file, "utf8").catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return null;
      throw error;
    });
    if (raw === null) return createInitialProject(dossierId, subject ?? "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt(dossierId);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw corrupt(dossierId);
    return normalizeProject(parsed, dossierId);
  };

  const writeAtomic = async (file: string, body: string): Promise<void> => {
    const directory = path.dirname(file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(
      directory,
      `.${path.basename(file)}.${randomUUID()}.tmp`,
    );
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file).catch(async (error) => {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    });
  };

  const writeSourceChunks = async (
    accountId: string,
    dossierId: string,
    sourceId: string,
    chunks: StoredSourceChunk[],
  ): Promise<void> => {
    const file = sourceChunksPath(accountId, dossierId, sourceId);
    const lines = (Array.isArray(chunks) ? chunks : [])
      .filter((chunk) => chunk && typeof chunk.text === "string")
      .map((chunk) =>
        JSON.stringify({
          chunkId: String(chunk.chunkId ?? ""),
          index: Number.isFinite(Number(chunk.index)) ? Number(chunk.index) : 0,
          locator: String(chunk.locator ?? ""),
          text: chunk.text,
          chars:
            Number.isFinite(Number(chunk.chars)) && Number(chunk.chars) >= 0
              ? Math.floor(Number(chunk.chars))
              : chunk.text.length,
        } satisfies StoredSourceChunk),
      );
    const body = lines.length ? `${lines.join("\n")}\n` : "";
    await withLock(`chunks:${file}`, async () => {
      await writeAtomic(file, body);
    });
  };

  const readSourceChunks = async (
    accountId: string,
    dossierId: string,
    sourceId: string,
  ): Promise<StoredSourceChunk[]> => {
    const file = sourceChunksPath(accountId, dossierId, sourceId);
    const raw = await readFile(file, "utf8").catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return null;
      throw error;
    });
    if (raw === null) return [];
    const chunks: StoredSourceChunk[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!isRecord(parsed)) continue;
        const chunkText = typeof parsed.text === "string" ? parsed.text : "";
        if (!chunkText && !parsed.chunkId) continue;
        chunks.push({
          chunkId: String(parsed.chunkId ?? ""),
          index: Number.isFinite(Number(parsed.index))
            ? Math.max(0, Math.floor(Number(parsed.index)))
            : chunks.length,
          locator: String(parsed.locator ?? ""),
          text: chunkText,
          chars:
            Number.isFinite(Number(parsed.chars)) && Number(parsed.chars) >= 0
              ? Math.floor(Number(parsed.chars))
              : chunkText.length,
        });
      } catch {
        // 跳过损坏行，其余可读分片仍可恢复。
      }
    }
    return chunks;
  };

  const writeUnlocked = async (
    accountId: string,
    project: CurriculumProject,
  ): Promise<void> => {
    project.schemaVersion = CURRICULUM_SCHEMA_VERSION;
    project.updatedAt = nowIso();
    await writeAtomic(
      curriculumPath(accountId, project.id),
      `${JSON.stringify(project, null, 2)}\n`,
    );
  };

  const read = async (
    accountId: string,
    dossierId: string,
    subject?: string,
  ): Promise<CurriculumProject> =>
    readUnlocked(dossierId, accountId, subject);

  const exists = async (
    accountId: string,
    dossierId: string,
  ): Promise<boolean> => {
    const info = await lstat(curriculumPath(accountId, dossierId)).catch(
      () => null,
    );
    return !!info?.isFile();
  };

  const mutateWithResult = async <T>(
    accountId: string,
    dossierId: string,
    fn: (project: CurriculumProject) => T | Promise<T>,
  ): Promise<{ project: CurriculumProject; result: T }> => {
    const file = curriculumPath(accountId, dossierId);
    return withLock(file, async () => {
      const project = await readUnlocked(dossierId, accountId);
      const baseRevision = project.revision;
      const result = await fn(project);
      project.revision = baseRevision + 1;
      project.schemaVersion = CURRICULUM_SCHEMA_VERSION;
      await writeUnlocked(accountId, project);
      return { project, result };
    });
  };

  const mutate = async (
    accountId: string,
    dossierId: string,
    fn: (project: CurriculumProject) => void | Promise<void>,
  ): Promise<CurriculumProject> =>
    (await mutateWithResult(accountId, dossierId, fn)).project;

  const write = async (
    accountId: string,
    dossierId: string,
    project: CurriculumProject,
    options?: { expectedRevision?: number },
  ): Promise<CurriculumProject> => {
    assertUuidSegment(accountId, "账户标识");
    assertUuidSegment(dossierId);
    if (typeof project !== "object" || project === null)
      throw new ApiFailure("CURRICULUM_INVALID", 400, "课程内容不合法。");
    const file = curriculumPath(accountId, dossierId);
    return withLock(file, async () => {
      const current = await readUnlocked(dossierId, accountId);
      const expected = options?.expectedRevision ?? project.revision;
      if (current.revision !== expected)
        throw new ApiFailure(
          "CURRICULUM_REVISION_CONFLICT",
          409,
          "课程正文已被其他操作更新，请基于最新版本重试。",
          { latest: toPublicView(current) },
        );
      const next = normalizeProject(project, dossierId);
      next.revision = current.revision + 1;
      next.schemaVersion = CURRICULUM_SCHEMA_VERSION;
      await writeUnlocked(accountId, next);
      return next;
    });
  };

  const listProjects = async (): Promise<StoredCurriculum[]> => {
    const accountEntries = await readdir(curriculumRoot, {
      withFileTypes: true,
    }).catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return [];
      throw error;
    });
    const out: StoredCurriculum[] = [];
    for (const accountEntry of accountEntries) {
      if (
        !accountEntry.isDirectory() ||
        accountEntry.name.startsWith("_") ||
        !UUID_PATH_RE.test(accountEntry.name)
      )
        continue;
      const accountId = accountEntry.name;
      const directory = path.join(curriculumRoot, accountId);
      const files = await readdir(directory, { withFileTypes: true }).catch(
        () => [],
      );
      for (const fileEntry of files) {
        if (!fileEntry.isFile()) continue;
        const match = fileEntry.name.match(UUID_FILE_RE);
        if (!match) continue;
        try {
          const project = await readUnlocked(match[1], accountId);
          out.push({ accountId, dossierId: match[1], project });
        } catch {
          // 扫描恢复不能因为一份损坏正文拖垮其它课程；打开该档时仍会明确报错。
        }
      }
    }
    return out;
  };

  const appendTranscript = async (
    accountId: string,
    dossierId: string,
    entry: TranscriptEntry,
  ): Promise<TranscriptAppendResult> => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      throw new ApiFailure("TRANSCRIPT_INVALID", 400, "转录记录不合法。");
    const file = transcriptPath(accountId, dossierId);
    return withLock(`transcript:${file}`, async () => {
      const existing = await readFile(file, "utf8").catch((error: unknown) => {
        if (isNodeError(error) && error.code === "ENOENT") return "";
        throw error;
      });
      const entries: TranscriptEntry[] = [];
      const opIds = new Set<string>();
      for (const line of existing.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            const record = parsed as TranscriptEntry;
            entries.push(record);
            if (typeof record.opId === "string" && record.opId)
              opIds.add(record.opId);
          }
        } catch {
          // 单行损坏不影响追加；原文件不在这里覆盖。
        }
      }
      const opId = typeof entry.opId === "string" ? entry.opId : "";
      if (opId && opIds.has(opId))
        return { entry, appended: false, count: entries.length };

      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const handle = await open(file, "a", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(entry)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return { entry, appended: true, count: entries.length + 1 };
    });
  };

  const readTranscriptEntries = async (
    accountId: string,
    dossierId: string,
  ): Promise<TranscriptEntry[]> => {
    const file = transcriptPath(accountId, dossierId);
    const raw = await readFile(file, "utf8").catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return "";
      throw error;
    });
    const entries: TranscriptEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
          entries.push(parsed as TranscriptEntry);
      } catch {
        // 跳过损坏行，调用方仍能看到其余可读记录。
      }
    }
    return entries;
  };

  const readTranscriptMeta = async (
    accountId: string,
    dossierId: string,
  ): Promise<{ count: number; entries: TranscriptEntry[]; file: string }> => {
    const entries = await readTranscriptEntries(accountId, dossierId);
    return {
      count: entries.length,
      entries,
      file: `transcripts/${accountId}/${dossierId}.jsonl`,
    };
  };

  const runIdempotent = async <T>(
    accountId: string,
    dossierId: string,
    op: string,
    idempotencyKey: string,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    assertUuidSegment(accountId, "账户标识");
    assertUuidSegment(dossierId);
    const operation = typeof op === "string" ? op.trim() : "";
    const key = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
    if (!operation || !key) return fn();
    const composite = [accountId, dossierId, operation, key].join("\u0000");
    if (completedIdempotency.has(composite))
      return completedIdempotency.get(composite) as T;
    const running = inflightIdempotency.get(composite);
    if (running) return running as Promise<T>;

    const promise = (async () => {
      const result = await fn();
      completedIdempotency.set(composite, result);
      return result;
    })();
    inflightIdempotency.set(composite, promise);
    try {
      return (await promise) as T;
    } finally {
      if (inflightIdempotency.get(composite) === promise)
        inflightIdempotency.delete(composite);
    }
  };

  return {
    kernelHome,
    curriculumPath,
    transcriptPath,
    ttsCachePath,
    writeSourceChunks,
    readSourceChunks,
    read,
    exists,
    mutate,
    mutateWithResult,
    write,
    save: write,
    listProjects,
    appendTranscript,
    readTranscript: readTranscriptEntries,
    readTranscriptMeta,
    runIdempotent,
    resetInProcessState() {
      locks.clear();
      inflightIdempotency.clear();
      completedIdempotency.clear();
    },
  };
}

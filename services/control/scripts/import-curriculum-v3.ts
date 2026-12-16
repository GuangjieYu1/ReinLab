/**
 * 课程台两份真实课程的一次性导入 CLI（PRD 48 §2「两份真实课程的一次性导入」）。
 *
 * 只接受本机验证账号和固定两份 demo 原件：
 *   - p_9a3883ebb8.json（古苏美尔语）
 *   - p_1b5decc85c.json + transcripts/p_1b5decc85c.jsonl（数理统计与概率论）
 *
 * 导入按 (account_id, source_id) 唯一映射到 curriculum/learning 档案；映射与建档
 * 同事务，先 pending，原子写 JSON/JSONL 并回读核对后标 ready。中断后重跑沿原 UUID
 * 补齐；ready 重跑跳过，绝不覆盖用户后续学习。只读 demo 原件。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { Database } from "../src/db/database";
import { readRuntimeConfiguration } from "../src/configuration";
import { localPaths } from "../../../tooling/local/paths";
import { createDossier } from "../src/dossier/service";
import {
  createCurriculumStore,
  type CurriculumStore,
} from "../src/curriculum/store";
import {
  ensureLearnerProfile,
  isRecord,
  normalizeProject,
  text,
  type CurriculumProject,
  type TranscriptEntry,
} from "../src/curriculum/types";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_FILE_MAX = 8 * 1024 * 1024;
const SOURCE_LINE_MAX = 2 * 1024 * 1024;

interface SourceSpec {
  sourceId: string;
  projectFile: string;
  transcriptFile: string | null;
}

const SOURCES: readonly SourceSpec[] = Object.freeze([
  {
    sourceId: "p_9a3883ebb8",
    projectFile: "p_9a3883ebb8.json",
    transcriptFile: null,
  },
  {
    sourceId: "p_1b5decc85c",
    projectFile: "p_1b5decc85c.json",
    transcriptFile: "transcripts/p_1b5decc85c.jsonl",
  },
]);

export interface CurriculumImportOptions {
  accountId: string;
  kernelHome: string;
  database: Database;
  /** 默认仓库内 demos/curriculum-v3/.data；CLI 不开放这个参数。 */
  demoRoot?: string;
}

export interface CurriculumImportItem {
  sourceId: string;
  subject: string;
  dossierId: string;
  status: "imported" | "skipped";
}

export interface CurriculumImportResult {
  accountId: string;
  kernelHome: string;
  items: CurriculumImportItem[];
}

function fail(message: string): never {
  throw new Error(`CURRICULUM_IMPORT_INVALID: ${message}`);
}

function assertUuid(value: string, label: string): string {
  if (!UUID_RE.test(String(value ?? "")))
    throw new Error(`CURRICULUM_IMPORT_INVALID: ${label}格式不正确`);
  return value;
}

async function readSmallFile(file: string): Promise<string> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) fail(`缺少固定原件 ${path.basename(file)}`);
  if (info.size <= 0 || info.size > SOURCE_FILE_MAX)
    fail(`固定原件 ${path.basename(file)} 大小不合法`);
  return readFile(file, "utf8");
}

async function readProjectRaw(file: string): Promise<Record<string, unknown>> {
  const raw = await readSmallFile(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail(`${path.basename(file)} 不是合法 JSON`);
  }
  if (!isRecord(parsed)) fail(`${path.basename(file)} 顶层必须是对象`);
  return parsed;
}

function materialIdsOf(record: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const materials = Array.isArray(record.materials) ? record.materials : [];
  for (const entry of materials) {
    if (!isRecord(entry)) fail("材料条目必须是对象");
    const id = text(entry.id, 40);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) fail(`材料 id 不合法：${id || "(空)"}`);
    if (ids.has(id)) fail(`材料 id 重复：${id}`);
    ids.add(id);
  }
  return ids;
}

function nodeMapOf(
  record: Record<string, unknown>,
  materialIds: Set<string>,
): Map<string, Set<string>> {
  const nodes = Array.isArray(record.nodes) ? record.nodes : [];
  if (!nodes.length) fail("课程缺少年单元节点");
  const order: string[] = [];
  const lessonsByNode = new Map<string, Set<string>>();
  for (const entry of nodes) {
    if (!isRecord(entry)) fail("节点条目必须是对象");
    const id = text(entry.id, 8);
    if (!/^U\d{1,2}$/.test(id)) fail(`节点 id 不合法：${id || "(空)"}`);
    if (lessonsByNode.has(id)) fail(`节点 id 重复：${id}`);
    const allowedEarlier = new Set(order);
    const prerequisites = Array.isArray(entry.prerequisites)
      ? entry.prerequisites.map((item) => text(item, 8)).filter(Boolean)
      : [];
    for (const prerequisite of prerequisites)
      if (!allowedEarlier.has(prerequisite))
        fail(`节点 ${id} 的先修 ${prerequisite} 不是更早的节点`);
    const bound = Array.isArray(entry.boundMaterials)
      ? entry.boundMaterials.map((item) => text(item, 40)).filter(Boolean)
      : [];
    for (const materialId of bound)
      if (!materialIds.has(materialId))
        fail(`节点 ${id} 绑定了不存在的材料 ${materialId}`);
    if (isRecord(entry.materialScopes))
      for (const materialId of Object.keys(entry.materialScopes))
        if (!materialIds.has(materialId))
          fail(`节点 ${id} 的材料切片引用了不存在的材料 ${materialId}`);
    const lessonNos = new Set<string>();
    const lessons = Array.isArray(entry.lessons) ? entry.lessons : [];
    for (const lesson of lessons) {
      if (!isRecord(lesson)) fail(`节点 ${id} 的课节必须是对象`);
      const no = text(lesson.no, 4);
      if (!/^\d{2}$/.test(no) || lessonNos.has(no))
        fail(`节点 ${id} 的课节序号不合法或重复：${no || "(空)"}`);
      lessonNos.add(no);
    }
    lessonsByNode.set(id, lessonNos);
    order.push(id);
  }
  return lessonsByNode;
}

function validateReferences(
  record: Record<string, unknown>,
  sourceId: string,
  lessonsByNode: Map<string, Set<string>>,
  materialIds: Set<string>,
): void {
  if (text(record.id, 40) !== sourceId)
    fail(`源 id 不是 ${sourceId}`);
  if (!text(record.subject, 120)) fail("课程主题为空");
  for (const key of ["tutor", "exams"] as const) {
    if (!isRecord(record[key])) continue;
    for (const [nodeId, value] of Object.entries(
      record[key] as Record<string, unknown>,
    )) {
      if (!lessonsByNode.has(nodeId)) fail(`${key} 引用了不存在的节点 ${nodeId}`);
      if (key === "exams" && isRecord(value)) {
        const questions = Array.isArray(value.questions) ? value.questions : [];
        for (const question of questions) {
          if (!isRecord(question)) continue;
          for (const materialId of Array.isArray(question.materialRefs)
            ? question.materialRefs
            : []) {
            const id = text(materialId, 40);
            if (id && !materialIds.has(id))
              fail(`试卷 ${nodeId} 引用了不存在的材料 ${id}`);
          }
        }
      }
      if (key === "tutor" && Array.isArray(value)) {
        for (const turn of value) {
          if (!isRecord(turn)) continue;
          for (const materialId of Array.isArray(turn.citedMaterials)
            ? turn.citedMaterials
            : []) {
            const id = text(materialId, 40);
            if (id && !materialIds.has(id))
              fail(`伴学 ${nodeId} 引用了不存在的材料 ${id}`);
          }
        }
      }
    }
  }
  if (Array.isArray(record.checkpoints)) {
    for (const checkpoint of record.checkpoints) {
      if (!isRecord(checkpoint)) continue;
      const nodeId = text(checkpoint.nodeId, 8);
      if (nodeId && !lessonsByNode.has(nodeId))
        fail(`检查点引用了不存在的节点 ${nodeId}`);
      const lessonNo = text(checkpoint.lessonNo, 4);
      if (nodeId && lessonNo && !lessonsByNode.get(nodeId)?.has(lessonNo))
        fail(`检查点引用了 ${nodeId} 不存在的课节 ${lessonNo}`);
    }
  }
  if (Array.isArray(record.tutor)) fail("tutor 必须是按节点分组的对象");
}

async function readTranscript(
  file: string,
  sourceId: string,
  lessonsByNode: Map<string, Set<string>>,
): Promise<TranscriptEntry[]> {
  const raw = await readSmallFile(file);
  const entries: TranscriptEntry[] = [];
  const opIds = new Set<string>();
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    if (Buffer.byteLength(line, "utf8") > SOURCE_LINE_MAX)
      fail(`转录第 ${index + 1} 行过长`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      fail(`转录第 ${index + 1} 行不是合法 JSON`);
    }
    if (!isRecord(parsed)) fail(`转录第 ${index + 1} 行必须是对象`);
    const projectId = text(parsed.projectId, 40);
    if (projectId && projectId !== sourceId)
      fail(`转录第 ${index + 1} 行引用了其他源 ${projectId}`);
    const nodeId = text(parsed.nodeId, 8);
    if (nodeId && !lessonsByNode.has(nodeId))
      fail(`转录第 ${index + 1} 行引用了不存在的节点 ${nodeId}`);
    const lessonNo = text(parsed.lessonNo, 4);
    if (nodeId && lessonNo && !lessonsByNode.get(nodeId)?.has(lessonNo))
      fail(`转录第 ${index + 1} 行引用了 ${nodeId} 不存在的课节 ${lessonNo}`);
    const opId = text(parsed.opId, 120);
    if (opId) {
      if (opIds.has(opId)) fail(`转录 opId 重复：${opId}`);
      opIds.add(opId);
    }
    entries.push(parsed as TranscriptEntry);
  }
  return entries;
}

function retarget<T>(value: T, from: string, to: string): T {
  if (typeof value === "string") return (value === from ? to : value) as T;
  if (Array.isArray(value)) return value.map((item) => retarget(item, from, to)) as T;
  if (isRecord(value)) {
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      next[key] = retarget(item, from, to);
    return next as T;
  }
  return value;
}

async function writeTranscriptAtomic(
  store: CurriculumStore,
  accountId: string,
  dossierId: string,
  entries: TranscriptEntry[],
): Promise<void> {
  const file = store.transcriptPath(accountId, dossierId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomUUID()}.tmp`,
  );
  const handle = await open(temporary, "w", 0o600);
  try {
    const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
    await handle.writeFile(body ? `${body}\n` : "", "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  });
}

async function ensureBinding(
  options: CurriculumImportOptions,
  spec: SourceSpec,
  subject: string,
): Promise<{ dossierId: string; status: "pending" | "ready" }> {
  const { accountId } = options;
  return options.database.withAccount(accountId, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `curriculum-import:${accountId}:${spec.sourceId}`,
    ]);
    const existing = await client.query(
      "select dossier_id,status from curriculum_import_binding where account_id=$1 and source_id=$2",
      [accountId, spec.sourceId],
    );
    if (existing.rowCount) {
      const row = existing.rows[0] as { dossier_id: string; status: string };
      if (row.status === "ready")
        return { dossierId: row.dossier_id, status: "ready" as const };
      const usable = await client.query(
        "select id from dossier where account_id=$1 and id=$2 and bench='curriculum' and deletion='none'",
        [accountId, row.dossier_id],
      );
      if (usable.rowCount)
        return { dossierId: row.dossier_id, status: "pending" as const };
    }

    const created = await createDossier(
      client,
      accountId,
      {
        bench: "curriculum",
        kind: "learning",
        title: subject,
        intent: `课程台导入 · ${spec.sourceId}`,
      },
      "agent",
    );
    if (existing.rowCount)
      await client.query(
        "update curriculum_import_binding set dossier_id=$1,status='pending',updated_at=now() where account_id=$2 and source_id=$3",
        [created.id, accountId, spec.sourceId],
      );
    else
      await client.query(
        "insert into curriculum_import_binding(account_id,source_id,dossier_id,status) values($1,$2,$3,'pending')",
        [accountId, spec.sourceId, created.id],
      );
    return { dossierId: created.id, status: "pending" as const };
  });
}

async function markReady(
  options: CurriculumImportOptions,
  spec: SourceSpec,
  dossierId: string,
): Promise<void> {
  await options.database.withAccount(options.accountId, async (client) => {
    const updated = await client.query(
      "update curriculum_import_binding set status='ready',updated_at=now() where account_id=$1 and source_id=$2 and dossier_id=$3",
      [options.accountId, spec.sourceId, dossierId],
    );
    if (!updated.rowCount)
      throw new Error(
        `CURRICULUM_IMPORT_INVALID: 找不到 ${spec.sourceId} 的导入映射`,
      );
  });
}

async function importOne(
  options: CurriculumImportOptions,
  store: CurriculumStore,
  spec: SourceSpec,
  demoRoot: string,
): Promise<CurriculumImportItem> {
  const projectFile = path.join(demoRoot, spec.projectFile);
  const raw = await readProjectRaw(projectFile);
  const materialIds = materialIdsOf(raw);
  const lessonsByNode = nodeMapOf(raw, materialIds);
  validateReferences(raw, spec.sourceId, lessonsByNode, materialIds);
  const subject = text(raw.subject, 120);
  const transcript = spec.transcriptFile
    ? await readTranscript(
        path.join(demoRoot, spec.transcriptFile),
        spec.sourceId,
        lessonsByNode,
      )
    : [];

  const binding = await ensureBinding(options, spec, subject);
  if (binding.status === "ready")
    return {
      sourceId: spec.sourceId,
      subject,
      dossierId: binding.dossierId,
      status: "skipped",
    };

  const { dossierId } = binding;
  const project = normalizeProject(
    retarget(raw, spec.sourceId, dossierId),
    dossierId,
  );
  project.id = dossierId;
  project.sourceId = spec.sourceId;
  ensureLearnerProfile(project);
  if (!Array.isArray(project.checkpoints)) project.checkpoints = [];

  const current = await store.read(options.accountId, dossierId, subject);
  project.revision = current.revision;
  const written = await store.write(options.accountId, dossierId, project, {
    expectedRevision: current.revision,
  });
  if (written.id !== dossierId || written.sourceId !== spec.sourceId)
    fail(`${spec.sourceId} 回写后的档案标识不一致`);

  const entries = transcript.map(
    (entry) =>
      retarget(entry, spec.sourceId, dossierId) as TranscriptEntry,
  );
  await writeTranscriptAtomic(store, options.accountId, dossierId, entries);

  // 回读核对：正文、材料/节点/大纲数量、导出视图与转录都必须对得上。
  const read = await store.read(options.accountId, dossierId, subject);
  if (
    read.id !== dossierId ||
    read.sourceId !== spec.sourceId ||
    read.subject !== subject ||
    read.materials.length !== project.materials.length ||
    read.nodes.length !== project.nodes.length ||
    read.syllabi.length !== project.syllabi.length
  )
    fail(`${spec.sourceId} 回读核对失败`);
  const readTranscriptEntries = await store.readTranscript(
    options.accountId,
    dossierId,
  );
  if (readTranscriptEntries.length !== entries.length)
    fail(`${spec.sourceId} 转录回读条数不一致`);
  for (const entry of readTranscriptEntries)
    if (entry.projectId && entry.projectId !== dossierId)
      fail(`${spec.sourceId} 转录仍引用旧项目标识`);

  await markReady(options, spec, dossierId);
  return {
    sourceId: spec.sourceId,
    subject,
    dossierId,
    status: "imported",
  };
}

/** 供 CLI 与测试共用；调用方负责提供已验证角色的 Database。 */
export async function importCurriculumV3(
  options: CurriculumImportOptions,
): Promise<CurriculumImportResult> {
  const accountId = assertUuid(options.accountId, "账户 id");
  if (!path.isAbsolute(options.kernelHome))
    throw new Error("CURRICULUM_IMPORT_INVALID: kernelHome 必须是绝对路径");
  const demoRoot = path.resolve(
    options.demoRoot ?? "demos/curriculum-v3/.data",
  );
  const found = await options.database.withAccount(accountId, (client) =>
    client.query("select id from account where id=$1", [accountId]),
  );
  if (!found.rowCount)
    throw new Error("CURRICULUM_IMPORT_INVALID: 目标账户不存在");

  const store = createCurriculumStore(options.kernelHome);
  const items: CurriculumImportItem[] = [];
  for (const spec of SOURCES)
    items.push(await importOne(options, store, spec, demoRoot));
  return { accountId, kernelHome: options.kernelHome, items };
}

// ── CLI ──────────────────────────────────────────────────────────────────

function runtimeCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.REINLAB_RUNTIME_CONFIG_FILE)
    candidates.push(process.env.REINLAB_RUNTIME_CONFIG_FILE);
  candidates.push(path.join(homedir(), ".config/reinlab/local.env"));
  try {
    candidates.push(localPaths({ root: process.cwd() }).runtime);
  } catch {
    // 没有仓库上下文时只靠显式配置或 ~/.config。
  }
  candidates.push(path.join(homedir(), ".local/state/reinlab/runtime.env"));
  return [...new Set(candidates.filter(Boolean))];
}

function loadRuntime() {
  for (const candidate of runtimeCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      const values = readRuntimeConfiguration(path.resolve(candidate));
      if (values.DATABASE_URL_APP)
        return { file: candidate, values };
    } catch {
      // 受保护文件权限不合格就换下一个候选，绝不打印内容。
    }
  }
  throw new Error(
    "CONFIG_MISSING: 需要受保护的运行时配置（DATABASE_URL_APP），请设置 REINLAB_RUNTIME_CONFIG_FILE",
  );
}

function kernelHomeDefault(config: Readonly<Record<string, string>>): string {
  return (
    config.REINLAB_KERNEL_HOME ??
    process.env.REINLAB_KERNEL_HOME ??
    path.join(homedir(), ".local/state/reinlab/kernel")
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "account-id": { type: "string" },
      "kernel-home": { type: "string" },
    },
    strict: true,
  });
  const accountId = assertUuid(values["account-id"] ?? "", "账户 id");
  const runtime = loadRuntime();
  const databaseUrl = runtime.values.DATABASE_URL_APP;
  if (!databaseUrl)
    throw new Error("CONFIG_MISSING: 运行时配置缺少 DATABASE_URL_APP");
  const kernelHome = path.resolve(
    values["kernel-home"] ?? kernelHomeDefault(runtime.values),
  );
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 2,
  });
  try {
    const database = new Database(pool);
    await database.assertSafeRole();
    const result = await importCurriculumV3({
      accountId,
      kernelHome,
      database,
    });
    console.log(
      JSON.stringify({
        code: "CURRICULUM_IMPORT_OK",
        accountId: result.accountId,
        items: result.items,
      }),
    );
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
)
  void main().catch((error) => {
    console.error(
      JSON.stringify({
        code: "CURRICULUM_IMPORT_FAILED",
        message: String((error as Error)?.message ?? error).slice(0, 300),
      }),
    );
    process.exitCode = 1;
  });

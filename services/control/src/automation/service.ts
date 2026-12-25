import type pg from "pg";
import { randomUUID } from "node:crypto";
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import type { Database } from "../db/database";
import { ApiFailure, denied } from "../api/errors";
import {
  canonicalJson,
  decodeCursor,
  encodeCursor,
  hashCanonical,
  isUuid,
  pageLimit,
  riskDeepLink,
  sha256Hex,
  type AutomationRow,
} from "./common";
import {
  applyPatchOps,
  assertValidDraft,
  compileForExecution,
  laneOf,
  validateFlowIr,
} from "./ir/compiler";
import {
  assertFlowPublishableState,
  computeCurrentBasisOn,
} from "./replay/replay";
import { createDossier } from "../dossier/service";
import { weekdayOfDate, leadBucketOf, built_in_aviation_scenario_v1 } from "./templates/aviation-pack";
import { nextCronSlot } from "./worker/cron";
import {
  publicTemplateBySlug,
  type PublicTemplateDefinition,
  type PublicTemplateSlug,
} from "./templates/public-templates";
import { datasetKeyForConnector } from "./connectors/public-feeds";
import { sourceRecordUid, type DatasetRecord } from "./engine/engine";
import { profileFlowExecution } from "./cockpit/profiler";
import { validateBlueprintClosed } from "./cockpit/closed-schema";
import {
  applyBlueprintPatch,
  compileCockpitBlueprint,
  loadCachedBlueprint,
  saveCachedBlueprint,
} from "./cockpit/compiler";
import { projectCockpitFrame } from "./cockpit/binding-resolver";
import {
  acquireCockpitLiveSession,
  advanceCockpitLiveTick,
  invalidateCockpitLiveSessionsForDossier,
  releaseCockpitLiveSession,
  type CockpitLiveSession,
  type LiveTickResult,
} from "./cockpit/live-stream";
import {
  EVAL_ARENA_DATASET,
  runSequentialModelEval,
  type EvalRunSummary,
} from "./cockpit/eval-runner";
import type { MagpieJsonPort } from "./assistant/oncall";

export type FlowContext = {
  accountId: string;
  dossierId: string;
  title: string;
  bench: string;
  deletion: string;
  kind: "user" | "template" | "system";
  slug: string | null;
  activeVersion: number | null;
  headRev: number;
  labelEpoch: number;
  historySeq: number;
  nextRunSeq: number;
  readonly: boolean;
  createdAt: string;
};

export type RevisionRow = {
  rev: number;
  baseVersion: number | null;
  ops: unknown;
  ir: Automation.FlowIR;
  hash: string;
  createdAt: string;
};

function isoOfDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  return new Date().toISOString();
}

export async function loadFlowContext(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  options: { lock?: boolean; createFlow?: boolean } = {},
): Promise<FlowContext> {
  if (!isUuid(dossierId)) throw denied();
  const dossierRow = (
    await client.query(
      `select id,account_id,bench,title,deletion from dossier where account_id=$1 and id=$2`,
      [accountId, dossierId],
    )
  ).rows[0];
  if (!dossierRow || dossierRow.bench !== "automation") throw denied();
  if (dossierRow.deletion !== "none")
    throw new ApiFailure("DOSSIER_DELETED", 410, "这份档案已删除或正在删除。");
  let flow = (
    await client.query(
      `select dossier_id,kind,slug,active_version,head_rev,label_epoch,history_seq,
              next_run_seq,readonly,created_at
         from auto_flow where account_id=$1 and dossier_id=$2
         ${options.lock ? "for update" : ""}`,
      [accountId, dossierId],
    )
  ).rows[0];
  if (!flow && options.createFlow !== false) {
    await client.query(
      `insert into auto_flow(account_id,dossier_id,kind) values($1,$2,'user')
       on conflict(account_id,dossier_id) do nothing`,
      [accountId, dossierId],
    );
    flow = (
      await client.query(
        `select dossier_id,kind,slug,active_version,head_rev,label_epoch,history_seq,
                next_run_seq,readonly,created_at
           from auto_flow where account_id=$1 and dossier_id=$2
           ${options.lock ? "for update" : ""}`,
        [accountId, dossierId],
      )
    ).rows[0];
  }
  if (!flow) throw denied();
  return {
    accountId,
    dossierId,
    title: String(dossierRow.title),
    bench: String(dossierRow.bench),
    deletion: String(dossierRow.deletion),
    kind: flow.kind,
    slug: flow.slug ?? null,
    activeVersion: flow.active_version === null ? null : Number(flow.active_version),
    headRev: Number(flow.head_rev ?? 0),
    labelEpoch: Number(flow.label_epoch ?? 0),
    historySeq: Number(flow.history_seq ?? 0),
    nextRunSeq: Number(flow.next_run_seq ?? 0),
    readonly: Boolean(flow.readonly),
    createdAt: isoOfDate(flow.created_at),
  };
}

export function assertFlowWritable(flow: FlowContext): void {
  if (flow.kind === "system" || flow.readonly || flow.slug === "sys-000")
    throw new ApiFailure(
      "READONLY_SYSTEM_FLOW",
      403,
      "SYS-000 全平台脉络为常驻只读系统流，禁止修改、归档或删除。",
    );
}

export async function getRevisionRow(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  rev: number,
): Promise<RevisionRow | null> {
  const row = (
    await client.query(
      `select rev,base_version,ops,ir,hash,created_at
         from auto_revision where account_id=$1 and dossier_id=$2 and rev=$3`,
      [accountId, dossierId, rev],
    )
  ).rows[0];
  if (!row) return null;
  return {
    rev: Number(row.rev),
    baseVersion: row.base_version === null ? null : Number(row.base_version),
    ops: row.ops,
    ir: row.ir as Automation.FlowIR,
    hash: String(row.hash),
    createdAt: isoOfDate(row.created_at),
  };
}

export async function ensureInitialRevision(
  client: pg.PoolClient,
  accountId: string,
  flow: FlowContext,
): Promise<RevisionRow> {
  if (flow.headRev > 0) {
    const existing = await getRevisionRow(client, accountId, flow.dossierId, flow.headRev);
    if (existing) return existing;
  }
  const ir = Automation.FlowIR.parse({
    schemaVersion: 1,
    nodes: [],
    edges: [],
    triggers: [],
    taps: [],
    suppressedSentinels: [],
  });
  const hash = hashCanonical(ir);
  const inserted = (
    await client.query(
      `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
       values($1,$2,1,$3,'[]'::jsonb,$4::jsonb,$5)
       on conflict(account_id,dossier_id,rev) do nothing
       returning rev,base_version,ops,ir,hash,created_at`,
      [accountId, flow.dossierId, flow.activeVersion, JSON.stringify(ir), hash],
    )
  ).rows[0];
  const row =
    inserted ??
    (
      await client.query(
        `select rev,base_version,ops,ir,hash,created_at
           from auto_revision where account_id=$1 and dossier_id=$2 and rev=1`,
        [accountId, flow.dossierId],
      )
    ).rows[0];
  await client.query(
    `update auto_flow set head_rev=greatest(head_rev,1) where account_id=$1 and dossier_id=$2`,
    [accountId, flow.dossierId],
  );
  flow.headRev = Math.max(flow.headRev, 1);
  return {
    rev: Number(row.rev),
    baseVersion: row.base_version === null ? null : Number(row.base_version),
    ops: row.ops,
    ir: row.ir as Automation.FlowIR,
    hash: String(row.hash),
    createdAt: isoOfDate(row.created_at),
  };
}

export type FlowCreateInput = { title: string } | { existingDossierId: string };

export async function createAutomationFlowTx(
  client: pg.PoolClient,
  accountId: string,
  input: FlowCreateInput,
): Promise<{ status: 200 | 201; body: { dossierId: string; rev: number; hash: string } }> {
  let dossierId: string;
  let status: 200 | 201 = 201;
  if ("existingDossierId" in input) {
    if (!isUuid(input.existingDossierId)) throw denied();
    const existing = await loadFlowContext(client, accountId, input.existingDossierId, {
      lock: true,
      createFlow: true,
    });
    assertFlowWritable(existing);
    dossierId = existing.dossierId;
    status = 200;
    const rev = await ensureInitialRevision(client, accountId, existing);
    return { status, body: { dossierId, rev: rev.rev, hash: rev.hash } };
  }
  const title = input.title.trim().slice(0, 200);
  if (!title) throw new ApiFailure("INVALID_INPUT", 400, "流程标题不能为空。");
  const dossier = await createDossier(
    client,
    accountId,
    { bench: "automation", title, kind: "workspace", intent: "AUTO 自动化流程" },
    "page",
  );
  dossierId = String(dossier.id);
  const flow = await loadFlowContext(client, accountId, dossierId, {
    lock: true,
    createFlow: true,
  });
  const rev = await ensureInitialRevision(client, accountId, flow);
  return { status, body: { dossierId, rev: rev.rev, hash: rev.hash } };
}

export type FlowDetailResponse = {
  dossierId: string;
  title: string;
  kind: "user" | "template" | "system";
  slug: string | null;
  readonly: boolean;
  activeVersion: number | null;
  rev: number;
  baseVersion: number | null;
  hash: string;
  ir: Automation.FlowIR;
  issues: Automation.Issue[];
  capabilities: Record<string, boolean>;
};

export async function getFlowDetail(
  db: Database,
  accountId: string,
  dossierId: string,
  query: { ver?: string; rev?: string },
): Promise<FlowDetailResponse> {
  const parseVersion = (raw: string | undefined, name: string): number | undefined => {
    if (raw === undefined || raw === "") return undefined;
    if (!/^[1-9]\d*$/.test(raw))
      throw new ApiFailure("INVALID_INPUT", 400, `${name} 必须是正整数。`);
    return Number(raw);
  };
  const ver = parseVersion(query.ver, "ver");
  const revWanted = parseVersion(query.rev, "rev");
  if (ver !== undefined && revWanted !== undefined)
    throw new ApiFailure("INVALID_INPUT", 400, "ver 与 rev 不能同时指定。");
  return db.withAccount(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: true });
    let revRow: RevisionRow | null = null;
    let baseVersion: number | null = null;
    let readonly = flow.readonly;
    if (ver !== undefined) {
      const row = (
        await client.query(
          `select v.version,v.rev,v.hash,rev.ir
             from auto_version v
             join auto_revision rev
               on rev.account_id=v.account_id and rev.dossier_id=v.dossier_id and rev.rev=v.rev
            where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
          [accountId, dossierId, ver],
        )
      ).rows[0];
      if (!row) throw new ApiFailure("VERSION_NOT_FOUND", 404, "找不到该流程版本。");
      revRow = {
        rev: Number(row.rev),
        baseVersion: ver > 1 ? ver - 1 : null,
        ops: [],
        ir: row.ir as Automation.FlowIR,
        hash: String(row.hash),
        createdAt: new Date().toISOString(),
      };
      baseVersion = revRow.baseVersion;
      readonly = true;
    } else if (revWanted !== undefined) {
      revRow = await getRevisionRow(client, accountId, dossierId, revWanted);
      if (!revRow) throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到该流程修订。");
      baseVersion = revRow.baseVersion;
      readonly = flow.readonly || revWanted !== flow.headRev;
    } else {
      revRow = await ensureInitialRevision(client, accountId, flow);
      baseVersion = flow.activeVersion;
      readonly = flow.readonly;
    }
    const validation = validateFlowIr(revRow.ir);
    const issues = [...validation.hard, ...validation.soft];
    return {
      dossierId,
      title: flow.title,
      kind: flow.kind,
      slug: flow.slug,
      readonly,
      activeVersion: flow.activeVersion,
      rev: revRow.rev,
      baseVersion,
      hash: revRow.hash,
      ir: revRow.ir,
      issues,
      capabilities: {
        dryRun: !readonly,
        replay: !readonly,
        publish: !readonly,
        labels: !readonly,
        ingest: !readonly,
        chat: !readonly,
        execution: !readonly,
        cron: !readonly && flow.activeVersion !== null,
        system: flow.kind === "system",
      },
    };
  });
}

export type PatchResponse = {
  rev: number;
  hash: string;
  changedIds: string[];
  issues: Automation.Issue[];
};

export async function applyFlowPatchTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: Automation.Patch,
): Promise<PatchResponse> {
  const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
  assertFlowWritable(flow);
  if (flow.headRev === 0) await ensureInitialRevision(client, accountId, flow);
  if (input.baseVersion !== flow.activeVersion)
    throw new ApiFailure("BASE_VERSION_CONFLICT", 409, "流程活动版本已变化，请刷新后重试。", {
      activeVersion: flow.activeVersion,
      headRev: flow.headRev,
    });
  if (input.expectedRev !== flow.headRev)
    throw new ApiFailure("REVISION_CONFLICT", 409, "草稿修订已变化，请刷新后重试。", {
      rev: flow.headRev,
      hash: (
        await getRevisionRow(client, accountId, dossierId, flow.headRev)
      )?.hash,
    });
  const current = await getRevisionRow(client, accountId, dossierId, flow.headRev);
  if (!current) throw new ApiFailure("REVISION_NOT_FOUND", 404, "当前修订不存在。");
  let identityBaseIr: Automation.FlowIR | null = current.ir;
  if (flow.activeVersion !== null) {
    const activeRow = (
      await client.query(
        `select rev.ir from auto_version v
           join auto_revision rev
             on rev.account_id=v.account_id and rev.dossier_id=v.dossier_id and rev.rev=v.rev
          where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
        [accountId, dossierId, flow.activeVersion],
      )
    ).rows[0];
    if (activeRow) identityBaseIr = activeRow.ir as Automation.FlowIR;
  }
  const applied = applyPatchOps(current.ir, input.ops, { identityBaseIr });
  const nextRev = current.rev + 1;
  await client.query(
    `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
     values($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)`,
    [
      accountId,
      dossierId,
      nextRev,
      flow.activeVersion,
      JSON.stringify(input.ops),
      JSON.stringify(applied.ir),
      applied.hash,
    ],
  );
  await client.query(
    `update auto_flow set head_rev=$3 where account_id=$1 and dossier_id=$2`,
    [accountId, dossierId, nextRev],
  );
  return { rev: nextRev, hash: applied.hash, changedIds: applied.changedIds, issues: applied.issues };
}

export async function listFlowVersions(
  db: Database,
  accountId: string,
  dossierId: string,
  query: { cursor?: string; limit?: string },
): Promise<{ items: { version: number; hash: string; at: string }[]; nextCursor: string | null }> {
  const limit = pageLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  return db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const params: unknown[] = [accountId, dossierId];
    let where = "account_id=$1 and dossier_id=$2";
    if (cursor !== undefined) {
      if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 1)
        throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
      params.push(cursor);
      where += ` and version < $${params.length}`;
    }
    params.push(limit + 1);
    const rows = (
      await client.query(
        `select version,hash,published_at from auto_version
          where ${where} order by version desc limit $${params.length}`,
        params,
      )
    ).rows;
    const pages = rows.slice(0, limit);
    return {
      items: pages.map((r) => ({
        version: Number(r.version),
        hash: String(r.hash),
        at: isoOfDate(r.published_at),
      })),
      nextCursor:
        rows.length > limit ? encodeCursor(Number(pages[pages.length - 1]!.version)) : null,
    };
  });
}

export async function listFlowRuns(
  db: Database,
  accountId: string,
  dossierId: string,
  query: { cursor?: string; limit?: string },
): Promise<{ items: Automation.Run[]; nextCursor: string | null }> {
  const limit = pageLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  return db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const params: unknown[] = [accountId, dossierId];
    let where = "r.account_id=$1 and r.dossier_id=$2";
    if (cursor !== undefined) {
      if (
        !Array.isArray(cursor) ||
        cursor.length !== 2 ||
        typeof cursor[0] !== "string" ||
        typeof cursor[1] !== "string" ||
        Number.isNaN(new Date(cursor[0]).getTime())
      )
        throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
      params.push(cursor[0], cursor[1]);
      where += ` and (r.started_at, r.run_id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    const rows = (
      await client.query(
        `select r.run_id,r.dossier_id,r.mode,r.version,r.rev,r.ir_hash,r.state,
                r.started_at,r.ended_at,r.issues
           from auto_run r where ${where}
          order by r.started_at desc, r.run_id desc limit $${params.length}`,
        params,
      )
    ).rows;
    const pages = rows.slice(0, limit);
    return {
      items: pages.map(mapRunRow),
      nextCursor:
        rows.length > limit
          ? encodeCursor([
              isoOfDate(pages[pages.length - 1]!.started_at),
              String(pages[pages.length - 1]!.run_id),
            ])
          : null,
    };
  });
}

export function mapRunRow(row: Record<string, any>): Automation.Run {
  return {
    runId: String(row.run_id ?? row.runId),
    dossierId: String(row.dossier_id ?? row.dossierId),
    mode: row.mode,
    flowVersion: row.version === null || row.version === undefined ? null : Number(row.version),
    rev: Number(row.rev),
    irHash: String(row.ir_hash ?? row.irHash),
    state: row.state,
    startedAt: isoOfDate(row.started_at ?? row.startedAt),
    endedAt:
      row.ended_at === null || row.ended_at === undefined
        ? null
        : isoOfDate(row.ended_at),
    issues: Array.isArray(row.issues) ? (row.issues as Automation.Issue[]) : [],
  };
}

export type OverlayStatsRow = {
  node_id?: string;
  nodeId?: string;
  health: string;
  sketch: unknown;
  sentinels: unknown;
  edge_counts?: unknown;
  edgeCounts?: unknown;
  trace_index_cas?: string | null;
  traceIndexCas?: string | null;
};

export type OverlayTapRow = {
  node_id?: string;
  nodeId?: string;
  tap_id?: string;
  tapId?: string;
  state: string;
  dropped_rows?: number;
  droppedRows?: number;
};

export function buildExecutionOverlay(input: {
  dossierId: string;
  ir: Automation.FlowIR;
  irHash: string;
  asOf: string;
  seq: number;
  statsRows: OverlayStatsRow[];
  tapRows: OverlayTapRow[];
  mode: Automation.CanvasExecutionOverlay["mode"];
  issues?: Automation.Issue[];
  traceCounts?: Record<string, number>;
}): Automation.CanvasExecutionOverlay {
  const statsByNode = new Map<
    string,
    {
      health: string;
      sketch: Automation.NodeStatsSketch | null;
      sentinels: Automation.SentinelView[];
      edgeCounts: Record<string, unknown>;
    }
  >();
  for (const row of input.statsRows) {
    const nodeId = String(row.nodeId ?? row.node_id);
    const sketchParsed = Automation.NodeStatsSketch.safeParse(row.sketch);
    const sentinels = Array.isArray(row.sentinels)
      ? (row.sentinels as unknown[])
          .map((s) => Automation.SentinelView.safeParse(s))
          .filter((p): p is { success: true; data: Automation.SentinelView } => p.success)
          .map((p) => p.data)
      : [];
    const edgeCountsRaw = row.edgeCounts ?? row.edge_counts;
    statsByNode.set(nodeId, {
      health: String(row.health ?? "unknown"),
      sketch: sketchParsed.success ? sketchParsed.data : null,
      sentinels,
      edgeCounts:
        edgeCountsRaw && typeof edgeCountsRaw === "object"
          ? (edgeCountsRaw as Record<string, unknown>)
          : {},
    });
  }
  const nodes: Automation.NodeView[] = input.ir.nodes
    .sort((a, b) => {
      const la = laneOf(a.kind);
      const lb = laneOf(b.kind);
      return la !== lb ? la.localeCompare(lb) : a.id.localeCompare(b.id);
    })
    .map((node) => {
      const stats = statsByNode.get(node.id);
      const taps = input.tapRows
        .filter((t) => String(t.nodeId ?? t.node_id) === node.id)
        .map((t) => {
          const id = String(t.tapId ?? t.tap_id);
          return {
            id,
            state: String(t.state),
            uri: `tap://${(input.mode as any).runId ?? ""}/${node.id}/${id}`,
            droppedRows: Number(t.droppedRows ?? t.dropped_rows ?? 0),
          };
        });
      return {
        id: node.id,
        health: (stats?.health ?? "idle") as Automation.NodeView["health"],
        sketch: stats?.sketch ?? null,
        trend: [],
        sentinels: stats?.sentinels ?? [],
        taps,
        traceCount: input.traceCounts?.[node.id] ?? 0,
      };
    });
  const edges: Automation.EdgeView[] = input.ir.edges
    .map((edge) => {
      const counts = statsByNode.get(edge.from)?.edgeCounts;
      const entry = counts?.[edge.id] as
        | { rows?: number; rowsPerSec?: number | null; lastAt?: string | null }
        | undefined;
      return {
        id: edge.id,
        rows: entry && typeof entry.rows === "number" ? entry.rows : null,
        rowsPerSec: entry && typeof entry.rowsPerSec === "number" ? entry.rowsPerSec : null,
        lastAt: entry && typeof entry.lastAt === "string" ? entry.lastAt : null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    schemaVersion: 1,
    dossierId: input.dossierId,
    irHash: input.irHash,
    asOf: input.asOf,
    seq: input.seq,
    nodes,
    edges,
    issues: input.issues ?? [],
    mode: input.mode,
  };
}

export async function getRunDetail(
  db: Database,
  cas: { getJson: <T>(hash: string) => Promise<T> } | null,
  accountId: string,
  dossierId: string,
  runId: string,
): Promise<Record<string, unknown>> {
  if (!isUuid(runId)) throw denied();
  const data = await db.withAccountSnapshot(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const row = (
      await client.query(
        `select r.run_id,r.dossier_id,r.mode,r.version,r.rev,r.ir_hash,r.state,
                r.started_at,r.ended_at,r.issues,r.job_id,r.run_seq,r.seed,r.as_of,
                r.input_manifest_cas,r.result_cas,rev.ir
           from auto_run r
           left join auto_revision rev
             on rev.account_id=r.account_id and rev.dossier_id=r.dossier_id and rev.rev=r.rev
          where r.account_id=$1 and r.dossier_id=$2 and r.run_id=$3`,
        [accountId, dossierId, runId],
      )
    ).rows[0];
    if (!row) throw denied();
    const stats = (
      await client.query(
        `select node_id,health,sketch,sentinels,edge_counts,coverage,trace_index_cas
           from auto_node_stats where account_id=$1 and run_id=$2 order by node_id`,
        [accountId, runId],
      )
    ).rows;
    const taps = (
      await client.query(
        `select node_id,tap_id,state,dropped_rows,manifest_cas,expires_at
           from auto_tap where account_id=$1 and run_id=$2 order by node_id,tap_id`,
        [accountId, runId],
      )
    ).rows;
    return { flow, row, stats, taps };
  });
  const { flow, row, stats, taps } = data;
  const ir = (row.ir ?? Automation.EMPTY_IR) as Automation.FlowIR;
  const traceCounts: Record<string, number> = {};
  for (const stat of stats) {
    const hash = stat.trace_index_cas ? String(stat.trace_index_cas) : null;
    if (!hash || !cas) continue;
    try {
      const index = await cas.getJson<{ entries?: unknown[] }>(hash);
      traceCounts[String(stat.node_id)] = Array.isArray(index.entries)
        ? index.entries.length
        : 0;
    } catch {
      traceCounts[String(stat.node_id)] = 0;
    }
  }
  const runDto = mapRunRow(row);
  const flowVersion = row.version ?? 1;
  const mode: Automation.CanvasExecutionOverlay["mode"] =
    row.mode === "dry_run"
      ? { mode: "dry_run", runId, rev: Number(row.rev) }
      : {
          mode: "historical_run",
          runId,
          flowVersion: Math.max(1, Number(flowVersion)),
        };
  const overlay = buildExecutionOverlay({
    dossierId,
    ir,
    irHash: String(row.ir_hash),
    asOf: isoOfDate(row.as_of),
    seq: Number(row.run_seq ?? 0),
    statsRows: stats.map((s) => ({ ...s, nodeId: s.node_id })),
    tapRows: taps.map((t) => ({ ...t, nodeId: t.node_id, tapId: t.tap_id })),
    mode,
    issues: runDto.issues,
    traceCounts,
  });
  return {
    ...runDto,
    overlay,
    manifestStatus: row.input_manifest_cas ? "frozen" : "missing",
    coverage: {
      nodes: stats.length,
      traces: Object.values(traceCounts).reduce((a, b) => a + b, 0),
    },
  };
}

export async function listNodeTraces(
  db: Database,
  cas: { getJson: <T>(hash: string) => Promise<T> } | null,
  accountId: string,
  dossierId: string,
  runId: string,
  nodeId: string,
  query: { entityKey?: string; uid?: string; cursor?: string; limit?: string },
): Promise<{ items: { trace: Automation.TraceRef; steps: Automation.CellTransformStep[] }[]; nextCursor: string | null }> {
  if (!isUuid(runId)) throw denied();
  const limit = pageLimit(query.limit, 30, 100);
  const offsetRaw = decodeCursor(query.cursor);
  const offset =
    offsetRaw === undefined
      ? 0
      : typeof offsetRaw === "number" && Number.isSafeInteger(offsetRaw) && offsetRaw >= 0
        ? offsetRaw
        : (() => {
            throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
          })();
  const traceCas = await db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const row = (
      await client.query(
        `select ns.trace_index_cas
           from auto_node_stats ns join auto_run r
             on r.account_id=ns.account_id and r.run_id=ns.run_id
          where ns.account_id=$1 and ns.run_id=$2 and ns.node_id=$3 and r.dossier_id=$4`,
        [accountId, runId, nodeId, dossierId],
      )
    ).rows[0];
    if (!row) throw new ApiFailure("RUN_NODE_NOT_FOUND", 404, "找不到该运行的节点统计。");
    return row.trace_index_cas ? String(row.trace_index_cas) : null;
  });
  let entries: { trace: Automation.TraceRef; steps: Automation.CellTransformStep[] }[] = [];
  if (traceCas && cas) {
    try {
      const index = await cas.getJson<{ entries?: unknown[] }>(traceCas);
      entries = (Array.isArray(index.entries) ? index.entries : [])
        .map((e) => {
          const rec = e as { trace?: unknown; steps?: unknown };
          const trace = Automation.TraceRef.safeParse(rec.trace);
          const steps = Array.isArray(rec.steps)
            ? (rec.steps as unknown[])
                .map((s) => Automation.CellTransformStep.safeParse(s))
                .filter((p): p is { success: true; data: Automation.CellTransformStep } => p.success)
                .map((p) => p.data)
            : [];
          return trace.success ? { trace: trace.data, steps } : null;
        })
        .filter((e): e is { trace: Automation.TraceRef; steps: Automation.CellTransformStep[] } => e !== null);
    } catch {
      throw new ApiFailure("CAS_CORRUPTED", 503, "轨迹索引不可用。");
    }
  }
  const filtered = entries.filter(
    (e) =>
      (!query.entityKey || e.trace.entityKey === query.entityKey) &&
      (!query.uid || e.trace.uid === query.uid),
  );
  filtered.sort((a, b) => {
    if (a.trace.tier !== b.trace.tier) return a.trace.tier === "A" ? -1 : 1;
    return a.trace.uid.localeCompare(b.trace.uid);
  });
  const page = filtered.slice(offset, offset + limit);
  return {
    items: page,
    nextCursor:
      offset + limit < filtered.length ? encodeCursor(offset + limit) : null,
  };
}

export async function readTap(
  db: Database,
  cas: { getJson: <T>(hash: string) => Promise<T> } | null,
  accountId: string,
  dossierId: string,
  runId: string,
  nodeId: string,
  tapId: string,
  query: { cursor?: string; limit?: string },
): Promise<{ state: string; droppedRows: number; page: { items: Automation.Row[]; nextCursor: string | null } }> {
  if (!isUuid(runId)) throw denied();
  const limit = pageLimit(query.limit, 30, 100);
  const offsetRaw = decodeCursor(query.cursor);
  const offset =
    offsetRaw === undefined
      ? 0
      : typeof offsetRaw === "number" && Number.isSafeInteger(offsetRaw) && offsetRaw >= 0
        ? offsetRaw
        : (() => {
            throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
          })();
  const tapRow = await db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const row = (
      await client.query(
        `select t.state,t.manifest_cas,t.dropped_rows,t.expires_at
           from auto_tap t join auto_run r
             on r.account_id=t.account_id and r.run_id=t.run_id
          where t.account_id=$1 and t.run_id=$2 and t.node_id=$3 and t.tap_id=$4
            and r.dossier_id=$5`,
        [accountId, runId, nodeId, tapId, dossierId],
      )
    ).rows[0];
    if (!row) throw new ApiFailure("TAP_NOT_FOUND", 404, "找不到该 Side-Tap。");
    return row;
  });
  const state = String(tapRow.state);
  const droppedRows = Number(tapRow.dropped_rows ?? 0);
  const expiresMs = new Date(tapRow.expires_at).getTime();
  if (state === "expired" || (Number.isFinite(expiresMs) && expiresMs < Date.now())) {
    return { state: "expired", droppedRows, page: { items: [], nextCursor: null } };
  }
  if (!tapRow.manifest_cas || !cas) {
    return { state, droppedRows, page: { items: [], nextCursor: null } };
  }
  const manifest = await cas
    .getJson<{ chunks?: { hash: string; rows: number }[] }>(String(tapRow.manifest_cas))
    .catch(() => {
      throw new ApiFailure("CAS_CORRUPTED", 503, "Tap 清单损坏。");
    });
  const chunks = Array.isArray(manifest.chunks) ? manifest.chunks : [];
  let skipped = 0;
  const items: Automation.Row[] = [];
  for (const chunk of chunks) {
    if (skipped + chunk.rows <= offset) {
      skipped += chunk.rows;
      continue;
    }
    const data = await cas.getJson<{ rows?: unknown[] }>(chunk.hash);
    const rows = Array.isArray(data.rows) ? data.rows : [];
    for (let i = 0; i < rows.length; i += 1) {
      const globalIndex = skipped + i;
      if (globalIndex < offset) continue;
      if (items.length >= limit) break;
      const parsed = Automation.Row.safeParse(rows[i]);
      if (parsed.success) items.push(parsed.data);
    }
    skipped += chunk.rows;
    if (items.length >= limit) break;
  }
  const totalRows = chunks.reduce((sum, c) => sum + c.rows, 0);
  return {
    state,
    droppedRows,
    page: {
      items,
      nextCursor: offset + items.length < totalRows ? encodeCursor(offset + items.length) : null,
    },
  };
}

export async function createRunRequestTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input:
    | { mode: "dry_run"; rev: number; sampleRunId?: string; limit?: number }
    | { mode: "live"; version: number },
): Promise<{
  status: 202;
  body: { jobId: string; dossierId: string; state: "queued"; runId: string };
}> {
  const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
  assertFlowWritable(flow);
  let revRow: RevisionRow;
  let mode: "dry_run" | "live";
  let version: number | null = null;
  let runSeed: string;
  let limit: number | undefined;
  if (input.mode === "dry_run") {
    mode = "dry_run";
    revRow = (await getRevisionRow(client, accountId, dossierId, input.rev)) ?? (() => {
      throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到该草稿修订。");
    })();
    if (!revRow.ir.nodes.length)
      throw new ApiFailure("FLOW_EMPTY", 422, "空草稿不能试跑。");
    compileForExecution(revRow.ir);
    limit = input.limit ?? 200;
  } else {
    mode = "live";
    if (flow.activeVersion === null)
      throw new ApiFailure("FLOW_NOT_PUBLISHED", 409, "流程尚未发布，不能执行正式 live。");
    if (input.version !== flow.activeVersion)
      throw new ApiFailure("VERSION_NOT_ACTIVE", 409, "只能对当前 active 版本执行 live。");
    const row = (
      await client.query(
        `select v.version,v.rev,v.hash,rev.ir
           from auto_version v
           join auto_revision rev
             on rev.account_id=v.account_id and rev.dossier_id=v.dossier_id and rev.rev=v.rev
          where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
        [accountId, dossierId, input.version],
      )
    ).rows[0];
    if (!row) throw new ApiFailure("VERSION_NOT_FOUND", 404, "找不到该流程版本。");
    version = Number(row.version);
    revRow = {
      rev: Number(row.rev),
      baseVersion: version > 1 ? version - 1 : null,
      ops: [],
      ir: row.ir as Automation.FlowIR,
      hash: String(row.hash),
      createdAt: new Date().toISOString(),
    };
    compileForExecution(revRow.ir);
  }
  const jobId = randomUUID();
  const runId = randomUUID();
  const seqRow = (
    await client.query(
      `update auto_flow set next_run_seq=next_run_seq+1
        where account_id=$1 and dossier_id=$2 returning next_run_seq`,
      [accountId, dossierId],
    )
  ).rows[0];
  const runSeq = Number(seqRow.next_run_seq);
  runSeed = hashCanonical({ accountId, dossierId, runId, runSeq });
  const payload = {
    runId,
    mode,
    rev: revRow.rev,
    ...(version !== null ? { version } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(input.mode === "dry_run" && input.sampleRunId ? { sampleRunId: input.sampleRunId } : {}),
  };
  await client.query(
    `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state)
     values($1,$2,$3,'run',$4::jsonb,'queued')`,
    [accountId, jobId, dossierId, JSON.stringify(payload)],
  );
  const runRow = (
    await client.query(
      `insert into auto_run(account_id,run_id,dossier_id,run_seq,job_id,mode,version,rev,ir_hash,seed,as_of,state,issues)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now(),'queued','[]'::jsonb)
       returning started_at`,
      [
        accountId,
        runId,
        dossierId,
        runSeq,
        jobId,
        mode,
        version,
        revRow.rev,
        revRow.hash,
        runSeed,
      ],
    )
  ).rows[0];
  void runRow;
  return {
    status: 202,
    body: { jobId, dossierId, state: "queued", runId },
  };
}

export async function createReplayRequestTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: {
    rev: number;
    baseVersion: number | null;
    target?: { runId: string; ruleId: string; entityKey: string };
  },
): Promise<{ status: 202; body: { jobId: string; dossierId: string; state: "queued"; diffId: string } }> {
  const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
  assertFlowWritable(flow);
  if (input.baseVersion !== flow.activeVersion)
    throw new ApiFailure("BASE_VERSION_CONFLICT", 409, "baseVersion 与当前活动版本不一致。", {
      activeVersion: flow.activeVersion,
    });
  const revision = await getRevisionRow(client, accountId, dossierId, input.rev);
  if (!revision) throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到该草稿修订。");
  if (input.target) {
    const targetRun = (
      await client.query(
        `select 1 from auto_run where account_id=$1 and dossier_id=$2 and run_id=$3`,
        [accountId, dossierId, input.target.runId],
      )
    ).rowCount;
    if (!targetRun)
      throw new ApiFailure("TARGET_RUN_NOT_FOUND", 404, "目标运行不存在。");
  }
  const jobId = randomUUID();
  const diffId = randomUUID();
  const placeholderBasis = hashCanonical({
    rev: revision.rev,
    draftHash: revision.hash,
    baseVersion: input.baseVersion,
    labelEpoch: flow.labelEpoch,
  });
  const payload = {
    diffId,
    rev: input.rev,
    baseVersion: input.baseVersion,
    ...(input.target ? { target: input.target } : {}),
  };
  await client.query(
    `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state)
     values($1,$2,$3,'replay_diff',$4::jsonb,'queued')`,
    [accountId, jobId, dossierId, JSON.stringify(payload)],
  );
  await client.query(
    `insert into auto_replay(account_id,diff_id,dossier_id,job_id,base_version,rev,draft_hash,basis_hash,matrix,gate,state)
     values($1,$2,$3,$4,$5,$6,$7,$8,'[]'::jsonb,'{}'::jsonb,'queued')`,
    [
      accountId,
      diffId,
      dossierId,
      jobId,
      input.baseVersion,
      input.rev,
      revision.hash,
      placeholderBasis,
    ],
  );
  return {
    status: 202,
    body: { jobId, dossierId, state: "queued", diffId },
  };
}

export async function getReplaySummary(
  db: Database,
  accountId: string,
  dossierId: string,
  diffId: string,
): Promise<{ summary: Automation.ReplayDiff }> {
  if (!isUuid(diffId)) throw denied();
  return db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const row = (
      await client.query(
        `select diff_id,base_version,rev,draft_hash,matrix,gate,state
           from auto_replay where account_id=$1 and dossier_id=$2 and diff_id=$3`,
        [accountId, dossierId, diffId],
      )
    ).rows[0];
    if (!row) throw denied();
    const gateObj = (row.gate ?? {}) as Record<string, unknown>;
    const releaseGate: Automation.ReleaseGate = parseStoredGate(gateObj);
    const targetParsed =
      gateObj.target === null || gateObj.target === undefined
        ? null
        : Automation.Transition.safeParse(gateObj.target);
    const matrixParsed = Automation.ReplayDiff.shape.matrix.safeParse(row.matrix);
    return {
      summary: {
        diffId: String(row.diff_id),
        baseVersion: row.base_version === null ? null : Number(row.base_version),
        draftHash: String(row.draft_hash),
        runCount: Number(gateObj.runCount ?? 0),
        matrix: matrixParsed.success ? matrixParsed.data : [],
        target: targetParsed && targetParsed.success ? targetParsed.data : null,
        releaseGate,
      },
    };
  });
}

export async function listReplayEntities(
  db: Database,
  accountId: string,
  dossierId: string,
  diffId: string,
  query: { before?: string; after?: string; cursor?: string; limit?: string },
): Promise<{ items: Automation.Transition[]; nextCursor: string | null }> {
  if (!isUuid(diffId)) throw denied();
  const limit = pageLimit(query.limit);
  const before = query.before
    ? Automation.Verdict.safeParse(query.before)
    : null;
  const after = query.after ? Automation.Verdict.safeParse(query.after) : null;
  if (before && !before.success)
    throw new ApiFailure("INVALID_INPUT", 400, "before 判定值无效。");
  if (after && !after.success)
    throw new ApiFailure("INVALID_INPUT", 400, "after 判定值无效。");
  const cursor = decodeCursor(query.cursor);
  return db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const exists = await client.query(
      `select 1 from auto_replay where account_id=$1 and dossier_id=$2 and diff_id=$3`,
      [accountId, dossierId, diffId],
    );
    if (!exists.rowCount) throw denied();
    const params: unknown[] = [accountId, diffId];
    let where = "account_id=$1 and diff_id=$2";
    if (before?.success) {
      params.push(before.data);
      where += ` and before=$${params.length}`;
    }
    if (after?.success) {
      params.push(after.data);
      where += ` and after=$${params.length}`;
    }
    if (cursor !== undefined) {
      if (
        !Array.isArray(cursor) ||
        cursor.length !== 3 ||
        cursor.some((x) => typeof x !== "string")
      )
        throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
      params.push(cursor[0], cursor[1], cursor[2]);
      where += ` and (run_id,rule_id,entity_key) > ($${params.length - 2}::uuid,$${params.length - 1},$${params.length})`;
    }
    params.push(limit + 1);
    const rows = (
      await client.query(
        `select run_id,rule_id,entity_key,before,after,old_score,new_score,why,trace_refs
           from auto_transition where ${where}
          order by run_id,rule_id,entity_key limit $${params.length}`,
        params,
      )
    ).rows;
    const pages = rows.slice(0, limit);
    return {
      items: pages.map((r) => ({
        runId: String(r.run_id),
        ruleId: String(r.rule_id),
        entityKey: String(r.entity_key),
        before: r.before,
        after: r.after,
        oldScore: r.old_score === null ? null : Number(r.old_score),
        newScore: r.new_score === null ? null : Number(r.new_score),
        why: String(r.why),
        traceRefs: Array.isArray(r.trace_refs) ? (r.trace_refs as string[]) : [],
      })),
      nextCursor:
        rows.length > limit
          ? encodeCursor([
              String(pages[pages.length - 1]!.run_id),
              String(pages[pages.length - 1]!.rule_id),
              String(pages[pages.length - 1]!.entity_key),
            ])
          : null,
    };
  });
}

export function parseStoredGate(raw: unknown): Automation.ReleaseGate {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const parsed = Automation.ReleaseGate.safeParse(obj);
  if (parsed.success) return parsed.data;
  return {
    status:
      obj.status === "PASS" ||
      obj.status === "BLOCKED_TP_REGRESSION" ||
      obj.status === "BLOCKED_INCOMPLETE" ||
      obj.status === "STALE"
        ? obj.status
        : "BLOCKED_INCOMPLETE",
    goldenTpTotal: Number(obj.goldenTpTotal ?? 0),
    goldenTpMissed: Number(obj.goldenTpMissed ?? 0),
    missing: Array.isArray(obj.missing) ? (obj.missing as string[]) : [],
    basisHash: String(obj.basisHash ?? ""),
  };
}

export async function syncFlowScheduleTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  ir: Automation.FlowIR,
  publishedAt: string,
): Promise<void> {
  const cronTrigger = ir.triggers.find(
    (trigger): trigger is Extract<Automation.Trigger, { kind: "cron" }> => trigger.kind === "cron",
  );
  const existing = (
    await client.query(
      `select enabled,utc from auto_schedule where account_id=$1 and dossier_id=$2`,
      [accountId, dossierId],
    )
  ).rows[0];
  if (!cronTrigger) {
    if (existing) {
      await client.query(
        `update auto_schedule
            set enabled=false, next_at=null, active_job_id=null, lease_until=null
          where account_id=$1 and dossier_id=$2`,
        [accountId, dossierId],
      );
    }
    return;
  }
  const enabled = Boolean(cronTrigger.enabled);
  const baseTime = new Date(publishedAt);
  const next = enabled ? nextCronSlot(cronTrigger.utc, baseTime) : null;
  await client.query(
    `insert into auto_schedule(account_id,dossier_id,utc,enabled,next_at)
     values($1,$2,$3,$4,$5::timestamptz)
     on conflict(account_id,dossier_id) do update
       set utc=excluded.utc,
           enabled=excluded.enabled,
           next_at=excluded.next_at,
           last_slot=case
             when auto_schedule.enabled is distinct from excluded.enabled
               or auto_schedule.utc is distinct from excluded.utc then null
             else auto_schedule.last_slot end,
           active_job_id=case when excluded.enabled then auto_schedule.active_job_id else null end,
           lease_until=case when excluded.enabled then auto_schedule.lease_until else null end`,
    [accountId, dossierId, cronTrigger.utc, enabled, next ? next.toISOString() : null],
  );
}

export async function publishFlowTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: {
    rev: number;
    baseVersion: number | null;
    diffId: string;
    draftHash: string;
  },
): Promise<{
  status: 201;
  body: { flowVersion: number; hash: string; publishedAt: string };
}> {
  const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
  assertFlowWritable(flow);
  const revision = await getRevisionRow(client, accountId, dossierId, input.rev);
  if (!revision) throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到该草稿修订。");
  const replay = (
    await client.query(
      `select diff_id,dossier_id,base_version,rev,draft_hash,gate,state
         from auto_replay where account_id=$1 and dossier_id=$2 and diff_id=$3`,
      [accountId, dossierId, input.diffId],
    )
  ).rows[0];
  if (!replay) throw new ApiFailure("REPLAY_NOT_FOUND", 404, "找不到对应的回放结果。");
  const gateObj = (replay.gate ?? {}) as Record<string, unknown>;
  const storedGate = parseStoredGate(gateObj);
  const target =
    gateObj.target &&
    typeof gateObj.target === "object" &&
    typeof (gateObj.target as any).runId === "string" &&
    typeof (gateObj.target as any).ruleId === "string" &&
    typeof (gateObj.target as any).entityKey === "string"
      ? {
          runId: String((gateObj.target as any).runId),
          ruleId: String((gateObj.target as any).ruleId),
          entityKey: String((gateObj.target as any).entityKey),
        }
      : null;
  const basis = await computeCurrentBasisOn(client, accountId, dossierId, {
    draftHash: input.draftHash,
    baseVersion: input.baseVersion,
    rev: input.rev,
    target,
  });
  if (replay.state !== "succeeded") {
    if (storedGate.status === "BLOCKED_TP_REGRESSION")
      throw new ApiFailure("BLOCKED_TP_REGRESSION", 409, "回放门禁未通过，禁止发布。", {
        gate: storedGate,
      });
    throw new ApiFailure("BLOCKED_INCOMPLETE", 409, "回放尚未完成或未通过，禁止发布。", {
      gate: storedGate,
    });
  }
  assertFlowPublishableState({
    revisionHash: revision.hash,
    draftHash: input.draftHash,
    baseVersion: input.baseVersion,
    activeVersion: flow.activeVersion,
    headRev: flow.headRev,
    rev: input.rev,
    storedGate,
    recomputedBasisHash: basis.basisHash,
    replayDraftHash: String(replay.draft_hash),
    replayRev: Number(replay.rev),
    replayBaseVersion:
      replay.base_version === null ? null : Number(replay.base_version),
  });
  const existingRevVersion = (
    await client.query(
      `select version from auto_version
        where account_id=$1 and dossier_id=$2 and rev=$3`,
      [accountId, dossierId, input.rev],
    )
  ).rows[0];
  if (existingRevVersion) {
    throw new ApiFailure(
      "ALREADY_PUBLISHED",
      409,
      `当前草稿 rev ${input.rev} 已发布为 v${existingRevVersion.version}，请先应用参数或结构变更再发布新版本。`,
    );
  }
  const version = (flow.activeVersion ?? 0) + 1;
  const inserted = (
    await client.query(
      `insert into auto_version(account_id,dossier_id,version,rev,hash,diff_id)
       values($1,$2,$3,$4,$5,$6) returning published_at`,
      [accountId, dossierId, version, input.rev, revision.hash, input.diffId],
    )
  ).rows[0];
  await client.query(
    `update auto_flow set active_version=$3 where account_id=$1 and dossier_id=$2`,
    [accountId, dossierId, version],
  );
  await syncFlowScheduleTx(
    client,
    accountId,
    dossierId,
    revision.ir,
    isoOfDate(inserted.published_at),
  );
  return {
    status: 201,
    body: {
      flowVersion: version,
      hash: revision.hash,
      publishedAt: isoOfDate(inserted.published_at),
    },
  };
}

export async function createLabelTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: {
    runId: string;
    ruleId: string;
    entityKey: string;
    label: "golden_tp" | "fp" | "positive" | "negative";
    reason: string;
    evidenceRef: string;
    expectedRevision?: number;
  },
): Promise<{ status: 201; body: { revision: number; labelEpoch: number } }> {
  const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
  assertFlowWritable(flow);
  const outcome = (
    await client.query(
      `select hit from auto_outcome
        where account_id=$1 and dossier_id=$2 and run_id=$3 and rule_id=$4 and entity_key=$5`,
      [accountId, dossierId, input.runId, input.ruleId, input.entityKey],
    )
  ).rows[0];
  if (!outcome) throw new ApiFailure("OUTCOME_NOT_FOUND", 404, "找不到对应的原始运行结果。");
  if (input.label === "golden_tp" && outcome.hit !== true)
    throw new ApiFailure("GOLDEN_TP_NOT_HIT", 422, "golden_tp 必须原本命中。");
  if (input.label === "golden_tp" && !input.reason.trim())
    throw new ApiFailure("GOLDEN_REASON_REQUIRED", 422, "Golden TP 必须有正例依据与理由。");
  const currentRevRow = (
    await client.query(
      `select coalesce(max(revision),0)::int rev from auto_label
        where account_id=$1 and dossier_id=$2 and run_id=$3 and rule_id=$4 and entity_key=$5`,
      [accountId, dossierId, input.runId, input.ruleId, input.entityKey],
    )
  ).rows[0];
  const currentRev = Number(currentRevRow.rev ?? 0);
  if (
    input.expectedRevision !== undefined &&
    input.expectedRevision !== currentRev &&
    input.expectedRevision !== flow.labelEpoch
  ) {
    throw new ApiFailure("LABEL_CONFLICT", 409, "标注修订已变化，请刷新后重试。", {
      revision: currentRev,
      labelEpoch: flow.labelEpoch,
    });
  }
  const nextRevision = currentRev + 1;
  await client.query(
    `insert into auto_label(account_id,dossier_id,run_id,rule_id,entity_key,revision,label,reason,evidence_ref)
     values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      accountId,
      dossierId,
      input.runId,
      input.ruleId,
      input.entityKey,
      nextRevision,
      input.label,
      input.reason,
      input.evidenceRef,
    ],
  );
  const updated = (
    await client.query(
      `update auto_flow set label_epoch=label_epoch+1
        where account_id=$1 and dossier_id=$2 returning label_epoch`,
      [accountId, dossierId],
    )
  ).rows[0];
  return {
    status: 201,
    body: { revision: nextRevision, labelEpoch: Number(updated.label_epoch) },
  };
}

export type JobDto = {
  jobId: string;
  dossierId: string;
  state: "queued" | "running" | "succeeded" | "failed";
  runId?: string;
  diffId?: string;
  issues?: Automation.Issue[];
  result?: unknown;
};

export function jobDtoFromRow(row: Record<string, any>): JobDto {
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  const result = row.result && typeof row.result === "object" ? (row.result as Record<string, unknown>) : null;
  const runId =
    typeof result?.runId === "string"
      ? result.runId
      : typeof payload.runId === "string"
        ? payload.runId
        : undefined;
  const diffId =
    typeof result?.diffId === "string"
      ? result.diffId
      : typeof payload.diffId === "string"
        ? payload.diffId
        : undefined;
  const issues = Array.isArray(row.issues) ? (row.issues as Automation.Issue[]) : [];
  return {
    jobId: String(row.job_id),
    dossierId: String(row.dossier_id),
    state: row.state,
    ...(runId ? { runId } : {}),
    ...(diffId ? { diffId } : {}),
    ...(issues.length ? { issues } : {}),
    ...(row.result !== null && row.result !== undefined ? { result: row.result } : {}),
  };
}

export async function getJob(
  db: Database,
  accountId: string,
  jobId: string,
): Promise<JobDto> {
  if (!isUuid(jobId)) throw denied();
  return db.withAccountSnapshot(accountId, async (client) => {
    const row = (
      await client.query(
        `select job_id,dossier_id,kind,payload,state,result,issues
           from auto_job where account_id=$1 and job_id=$2`,
        [accountId, jobId],
      )
    ).rows[0];
    if (!row) throw denied();
    return jobDtoFromRow(row);
  });
}

export async function ensureAviationTemplateTx(
  client: pg.PoolClient,
  accountId: string,
): Promise<{
  status: 200 | 202;
  body:
    | { dossierId: string; version: number }
    | { jobId: string; dossierId: string; state: "queued" };
}> {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `auto-template:${accountId}:aviation-risk`,
  ]);
  const existing = (
    await client.query(
      `select f.dossier_id,f.active_version,f.head_rev,d.title
         from auto_flow f join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
        where f.account_id=$1 and f.slug='aviation-risk'`,
      [accountId],
    )
  ).rows[0];
  if (existing) {
    if (existing.active_version !== null) {
      const job = (
        await client.query(
          `select job_id from auto_job
            where account_id=$1 and dossier_id=$2 and kind='template_ensure'
              and payload->>'slug'='aviation-risk' and state='succeeded'
            order by created_at desc limit 1`,
          [accountId, existing.dossier_id],
        )
      ).rows[0];
      void job;
      return {
        status: 200,
        body: { dossierId: String(existing.dossier_id), version: Number(existing.active_version) },
      };
    }
    const pending = (
      await client.query(
        `select job_id from auto_job
          where account_id=$1 and dossier_id=$2 and kind='template_ensure'
            and state in ('queued','running')
          order by created_at desc limit 1`,
        [accountId, existing.dossier_id],
      )
    ).rows[0];
    if (pending) {
      return {
        status: 202,
        body: {
          jobId: String(pending.job_id),
          dossierId: String(existing.dossier_id),
          state: "queued",
        },
      };
    }
  }
  const pack = built_in_aviation_scenario_v1;
  let dossierId: string;
  if (!existing) {
    const dossier = await createDossier(
      client,
      accountId,
      {
        bench: "automation",
        title: pack.title,
        kind: "workspace",
        intent: "航空运行与收益风控监测（内建模板）",
      },
      "page",
    );
    dossierId = String(dossier.id);
    await client.query(
      `insert into auto_flow(account_id,dossier_id,kind,slug,head_rev)
       values($1,$2,'template','aviation-risk',1)
       on conflict(account_id,dossier_id) do update
         set kind='template',slug='aviation-risk',head_rev=greatest(auto_flow.head_rev,1)`,
      [accountId, dossierId],
    );
    const ir = pack.ir;
    const hash = hashCanonical(ir);
    await client.query(
      `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
       values($1,$2,1,null,'[]'::jsonb,$3::jsonb,$4)
       on conflict(account_id,dossier_id,rev) do nothing`,
      [accountId, dossierId, JSON.stringify(ir), hash],
    );
  } else {
    dossierId = String(existing.dossier_id);
    if (Number(existing.head_rev) === 0) {
      await client.query(
        `update auto_flow set head_rev=1,kind='template',slug='aviation-risk'
          where account_id=$1 and dossier_id=$2`,
        [accountId, dossierId],
      );
      await client.query(
        `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
         values($1,$2,1,null,'[]'::jsonb,$3::jsonb,$4)
         on conflict(account_id,dossier_id,rev) do nothing`,
        [accountId, dossierId, JSON.stringify(pack.ir), hashCanonical(pack.ir)],
      );
    }
  }
  const jobId = randomUUID();
  await client.query(
    `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state)
     values($1,$2,$3,'template_ensure',$4::jsonb,'queued')`,
    [
      accountId,
      jobId,
      dossierId,
      JSON.stringify({
        slug: "aviation-risk",
        packId: pack.id,
        templateDigest: pack.templateDigest,
        packDigest: pack.packDigest,
      }),
    ],
  );
  return {
    status: 202,
    body: { jobId, dossierId, state: "queued" },
  };
}

export async function ensurePublicTemplateTx(
  client: pg.PoolClient,
  accountId: string,
  slug: PublicTemplateSlug,
): Promise<{
  status: 200 | 202;
  body:
    | { dossierId: string; version: number }
    | { jobId: string; dossierId: string; state: "queued" };
}> {
  const def: PublicTemplateDefinition | null = publicTemplateBySlug(slug);
  if (!def) throw new ApiFailure("TEMPLATE_NOT_FOUND", 404, "找不到该内建模板。");
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `auto-template:${accountId}:${slug}`,
  ]);
  const existing = (
    await client.query(
      `select f.dossier_id,f.active_version,f.head_rev,d.title
         from auto_flow f join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
        where f.account_id=$1 and f.slug=$2`,
      [accountId, slug],
    )
  ).rows[0];
  if (existing) {
    if (existing.active_version !== null) {
      return {
        status: 200,
        body: {
          dossierId: String(existing.dossier_id),
          version: Number(existing.active_version),
        },
      };
    }
    const pending = (
      await client.query(
        `select job_id from auto_job
          where account_id=$1 and dossier_id=$2 and kind='template_ensure'
            and state in ('queued','running')
          order by created_at desc limit 1`,
        [accountId, existing.dossier_id],
      )
    ).rows[0];
    if (pending) {
      return {
        status: 202,
        body: {
          jobId: String(pending.job_id),
          dossierId: String(existing.dossier_id),
          state: "queued",
        },
      };
    }
  }
  let dossierId: string;
  if (!existing) {
    const dossier = await createDossier(
      client,
      accountId,
      {
        bench: "automation",
        title: def.title,
        kind: "workspace",
        intent: def.intent,
      },
      "page",
    );
    dossierId = String(dossier.id);
    await client.query(
      `insert into auto_flow(account_id,dossier_id,kind,slug,head_rev)
       values($1,$2,'template',$3,1)
       on conflict(account_id,dossier_id) do update
         set kind='template',slug=excluded.slug,head_rev=greatest(auto_flow.head_rev,1)`,
      [accountId, dossierId, slug],
    );
    await client.query(
      `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
       values($1,$2,1,null,'[]'::jsonb,$3::jsonb,$4)
       on conflict(account_id,dossier_id,rev) do nothing`,
      [accountId, dossierId, JSON.stringify(def.ir), def.templateDigest],
    );
  } else {
    dossierId = String(existing.dossier_id);
    if (Number(existing.head_rev) === 0) {
      await client.query(
        `update auto_flow set head_rev=1,kind='template',slug=$3
          where account_id=$1 and dossier_id=$2`,
        [accountId, dossierId, slug],
      );
      await client.query(
        `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
         values($1,$2,1,null,'[]'::jsonb,$3::jsonb,$4)
         on conflict(account_id,dossier_id,rev) do nothing`,
        [accountId, dossierId, JSON.stringify(def.ir), def.templateDigest],
      );
    }
  }
  const jobId = randomUUID();
  await client.query(
    `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state)
     values($1,$2,$3,'template_ensure',$4::jsonb,'queued')`,
    [
      accountId,
      jobId,
      dossierId,
      JSON.stringify({
        slug,
        packId: def.packId,
        templateDigest: def.templateDigest,
      }),
    ],
  );
  return {
    status: 202,
    body: { jobId, dossierId, state: "queued" },
  };
}

function normalizeObservationForIngest(obs: Automation.Observation) {
  const dataset = "aviation_flight_ops";
  const weekday = weekdayOfDate(obs.flightDate);
  const leadBucket = leadBucketOf(obs.leadMinutes);
  const contentHash = hashCanonical({ dataset, ...obs });
  return {
    dataset,
    sourceKey: obs.sourceKey,
    revision: obs.revision,
    eventTime: obs.eventTime,
    entityKey: obs.entityKey,
    metric: obs.metric,
    value: obs.value,
    unit: obs.unit,
    payload: {
      route: obs.route,
      flightDate: obs.flightDate,
      flightNo: obs.flightNo,
      leadMinutes: obs.leadMinutes,
      weekday,
      leadBucket,
      ...(obs.cabinMix ? { cabinMix: obs.cabinMix } : {}),
      rawEvidence: obs.rawEvidence,
    },
    contentHash,
  };
}

export async function ingestObservationsTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: { batchId: string; records: Automation.Observation[] },
  idempotencyKey: string,
): Promise<{
  status: 200 | 202;
  body: Record<string, unknown>;
}> {
  if (input.batchId !== idempotencyKey)
    throw new ApiFailure(
      "BATCH_ID_MISMATCH",
      400,
      "batchId 必须与 Idempotency-Key 请求头一致。",
    );
  const flow = await loadFlowContext(client, accountId, dossierId, { lock: true });
  assertFlowWritable(flow);
  for (const obs of input.records) {
    const expectedUnit = obs.metric === "depart_delay_min" ? "min" : "CNY/ASK";
    if (obs.unit !== expectedUnit)
      throw new ApiFailure("UNIT_MISMATCH", 422, `metric=${obs.metric} 需要 unit=${expectedUnit}。`);
    if (obs.eventTime && Number.isNaN(new Date(obs.eventTime).getTime()))
      throw new ApiFailure("INVALID_INPUT", 400, "eventTime 不是合法时间。");
    if (obs.flightDate && Number.isNaN(new Date(`${obs.flightDate}T00:00:00Z`).getTime()))
      throw new ApiFailure("INVALID_INPUT", 400, "flightDate 不是合法日期。");
  }
  const sorted = [...input.records].sort((a, b) => {
    if (a.eventTime !== b.eventTime) return a.eventTime < b.eventTime ? -1 : 1;
    if (a.sourceKey !== b.sourceKey) return a.sourceKey < b.sourceKey ? -1 : 1;
    return a.revision - b.revision;
  });
  const requestHash = hashCanonical({
    batchId: input.batchId,
    records: sorted,
  });
  const existingBatch = (
    await client.query(
      `select request_hash,run_id,receipt
         from auto_ingest_batch where account_id=$1 and dossier_id=$2 and batch_id=$3`,
      [accountId, dossierId, input.batchId],
    )
  ).rows[0];
  if (existingBatch) {
    if (String(existingBatch.request_hash) !== requestHash)
      throw new ApiFailure("IDEMPOTENCY_CONFLICT", 409, "同一 batchId 的请求内容不同。");
    const receipt = (existingBatch.receipt ?? {}) as Record<string, unknown>;
    const runIds = existingBatch.run_id ? [String(existingBatch.run_id)] : [];
    return {
      status: 200,
      body: {
        ...receipt,
        runIds,
        accepted: 0,
        duplicates: input.records.length,
        state: "succeeded",
      },
    };
  }
  const normalized = sorted.map(normalizeObservationForIngest);
  const sourceKeys = [...new Set(normalized.map((r) => r.sourceKey))];
  const existingRows = (
    await client.query(
      `select source_key,revision,content_hash,ingest_run_id
         from auto_timeseries_record
        where account_id=$1 and dossier_id=$2 and dataset='aviation_flight_ops'
          and source_key = any($3::text[])`,
      [accountId, dossierId, sourceKeys],
    )
  ).rows;
  const existingMap = new Map<string, { contentHash: string; ingestRunId: string | null }>();
  for (const row of existingRows)
    existingMap.set(`${row.source_key}:${row.revision}`, {
      contentHash: String(row.content_hash),
      ingestRunId: row.ingest_run_id ? String(row.ingest_run_id) : null,
    });
  let duplicates = 0;
  const newRecords: typeof normalized = [];
  const existingRunIds = new Set<string>();
  for (const rec of normalized) {
    const found = existingMap.get(`${rec.sourceKey}:${rec.revision}`);
    if (found) {
      if (found.contentHash !== rec.contentHash)
        throw new ApiFailure(
          "SOURCE_KEY_CONFLICT",
          409,
          `sourceKey=${rec.sourceKey} revision=${rec.revision} 已存在但内容不同；更正须递增 revision。`,
        );
      duplicates += 1;
      if (found.ingestRunId) existingRunIds.add(found.ingestRunId);
    } else {
      newRecords.push(rec);
    }
  }
  if (newRecords.length === 0) {
    const runIds = [...existingRunIds];
    const body = {
      runIds,
      accepted: 0,
      duplicates,
      state: "succeeded",
      ...(runIds[0] ? { runId: runIds[0] } : {}),
    };
    await client.query(
      `insert into auto_ingest_batch(account_id,dossier_id,batch_id,request_hash,run_id,receipt)
       values($1,$2,$3,$4,$5,$6::jsonb)
       on conflict(account_id,dossier_id,batch_id) do nothing`,
      [
        accountId,
        dossierId,
        input.batchId,
        requestHash,
        runIds[0] ?? null,
        JSON.stringify(body),
      ],
    );
    return { status: 200, body };
  }
  if (flow.activeVersion === null)
    throw new ApiFailure("FLOW_NOT_PUBLISHED", 409, "流程尚未发布，不能接入观测。");
  const active = (
    await client.query(
      `select v.version,v.rev,v.hash
         from auto_version v
        where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
      [accountId, dossierId, flow.activeVersion],
    )
  ).rows[0];
  if (!active)
    throw new ApiFailure("FLOW_NOT_PUBLISHED", 409, "活动版本不存在。");
  const jobId = randomUUID();
  const runId = randomUUID();
  const seqRow = (
    await client.query(
      `update auto_flow set next_run_seq=next_run_seq+1
        where account_id=$1 and dossier_id=$2 returning next_run_seq`,
      [accountId, dossierId],
    )
  ).rows[0];
  const runSeq = Number(seqRow.next_run_seq);
  const observationKeys = newRecords.map((r) => ({
    sourceKey: r.sourceKey,
    revision: r.revision,
    uid: hashCanonical(["aviation_flight_ops", r.sourceKey, r.revision]),
  }));
  const responseBody = {
    jobId,
    runId,
    accepted: newRecords.length,
    duplicates,
    state: "queued",
  };
  await client.query(
    `insert into auto_job(account_id,job_id,dossier_id,kind,payload,state)
     values($1,$2,$3,'ingest_run',$4::jsonb,'queued')`,
    [
      accountId,
      jobId,
      dossierId,
      JSON.stringify({
        runId,
        batchId: input.batchId,
        observationKeys,
      }),
    ],
  );
  const runRow = (
    await client.query(
      `insert into auto_run(account_id,run_id,dossier_id,run_seq,job_id,mode,version,rev,ir_hash,seed,as_of,state,issues)
       values($1,$2,$3,$4,$5,'live',$6,$7,$8,$9,now(),'queued','[]'::jsonb)
       returning as_of`,
      [
        accountId,
        runId,
        dossierId,
        runSeq,
        jobId,
        Number(active.version),
        Number(active.rev),
        String(active.hash),
        hashCanonical({ accountId, dossierId, runId, runSeq }),
      ],
    )
  ).rows[0];
  for (const rec of newRecords) {
    await client.query(
      `insert into auto_timeseries_record(account_id,dossier_id,dataset,source_key,revision,
         event_time,available_at,entity_key,metric,value,unit,payload,content_hash,ingest_run_id)
       values($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11,$12::jsonb,$13,$14)`,
      [
        accountId,
        dossierId,
        rec.dataset,
        rec.sourceKey,
        rec.revision,
        rec.eventTime,
        isoOfDate(runRow.as_of),
        rec.entityKey,
        rec.metric,
        rec.value,
        rec.unit,
        JSON.stringify(rec.payload),
        rec.contentHash,
        runId,
      ],
    );
  }
  await client.query(
    `insert into auto_ingest_batch(account_id,dossier_id,batch_id,request_hash,run_id,receipt)
     values($1,$2,$3,$4,$5,$6::jsonb)`,
    [accountId, dossierId, input.batchId, requestHash, runId, JSON.stringify(responseBody)],
  );
  return { status: 202, body: responseBody };
}

export async function queryBaseline(
  db: Database,
  accountId: string,
  dossierId: string,
  query: {
    metric?: string;
    route?: string;
    at?: string;
    leadMinutes?: string;
    leadBucket?: string;
    flightDate?: string;
  },
): Promise<Automation.BaselineResponse | null> {
  const metric = query.metric;
  if (metric !== "depart_delay_min" && metric !== "net_rask_cny")
    throw new ApiFailure("INVALID_INPUT", 400, "metric 必须是 depart_delay_min 或 net_rask_cny。");
  const route = (query.route ?? "").trim();
  if (!route) throw new ApiFailure("INVALID_INPUT", 400, "route 必填。");
  const atIso = query.at ? isoOfDate(query.at) : new Date().toISOString();
  if (Number.isNaN(new Date(atIso).getTime()))
    throw new ApiFailure("INVALID_INPUT", 400, "at 不是合法时间。");
  let weekday: string;
  if (query.flightDate) {
    if (Number.isNaN(new Date(`${query.flightDate}T00:00:00Z`).getTime()))
      throw new ApiFailure("INVALID_INPUT", 400, "flightDate 不是合法日期。");
    weekday = weekdayOfDate(query.flightDate);
  } else {
    weekday = weekdayOfDate(atIso.slice(0, 10));
  }
  let leadBucket = query.leadBucket;
  if (leadBucket === undefined && query.leadMinutes !== undefined) {
    if (!/^\d+$/.test(query.leadMinutes))
      throw new ApiFailure("INVALID_INPUT", 400, "leadMinutes 必须是非负整数。");
    leadBucket = leadBucketOf(Number(query.leadMinutes));
  }
  if (leadBucket !== "short" && leadBucket !== "standard")
    leadBucket = "standard";
  const dataset =
    metric === "depart_delay_min" ? "aviation_baseline_delay" : "aviation_baseline_revenue";
  return db.withAccountSnapshot(accountId, async (client) => {
    await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    const row = (
      await client.query(
        `select event_time,value,unit,payload
           from auto_timeseries_record
          where account_id=$1 and dossier_id=$2 and dataset=$3
            and payload->>'route'=$4 and payload->>'weekday'=$5
            and payload->>'leadBucket'=$6
            and event_time <= $7::timestamptz and available_at <= $7::timestamptz
          order by event_time desc, revision desc limit 1`,
        [accountId, dossierId, dataset, route, weekday, leadBucket, atIso],
      )
    ).rows[0];
    if (!row) return null;
    const eventTime = isoOfDate(row.event_time);
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    return {
      keys: [route, weekday, leadBucket],
      asOf: eventTime,
      value: Number(row.value),
      unit: String(row.unit),
      sampleCount: Number(payload.sampleCount ?? 0),
      expiresAt: new Date(new Date(eventTime).getTime() + 604_800_000).toISOString(),
    };
  });
}

export function observationToRow(obs: Automation.Observation): {
  dataset: string;
  sourceKey: string;
  revision: number;
  eventTime: string;
  entityKey: string;
  metric: string;
  value: number;
  unit: string;
  payload: Record<string, unknown>;
  contentHash: string;
} {
  const n = normalizeObservationForIngest(obs);
  return {
    dataset: n.dataset,
    sourceKey: n.sourceKey,
    revision: n.revision,
    eventTime: n.eventTime,
    entityKey: n.entityKey,
    metric: n.metric,
    value: n.value,
    unit: n.unit,
    payload: n.payload,
    contentHash: n.contentHash,
  };
}

export function assertDraftComplete(ir: Automation.FlowIR): void {
  assertValidDraft(ir);
  compileForExecution(ir);
}

export function draftHashOf(ir: Automation.FlowIR): string {
  return hashCanonical(ir);
}

export function simpleHash(value: string): string {
  return sha256Hex(value);
}

export function observationRowUid(input: {
  sourceKey: string;
  revision: number;
  metric: string;
  value: number;
  entityKey: string;
  eventTime: string;
}): string {
  return hashCanonical(["aviation_flight_ops", input.sourceKey, input.revision]);
}

export function normalizeEntityKeyForStorage(value: string): string {
  return value.trim();
}

// ── Operations Cockpit Factory helpers (compile / frame / patch) ──────────

function datasetKeysForIr(ir: Automation.FlowIR): string[] {
  const keys = new Set<string>();
  for (const node of ir.nodes) {
    if (node.kind === "source_table" || node.kind === "lookup_baseline") {
      keys.add(node.config.dataset);
    } else if (node.kind === "source_http") {
      keys.add(datasetKeyForConnector(node.config.connector));
    }
  }
  return [...keys].sort();
}

async function loadCockpitContextTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  query: { runId?: string; ver?: string; rev?: string } = {},
): Promise<{
  title: string;
  ir: Automation.FlowIR;
  flowDigest: string;
  asOf: string;
  runId: string;
  clockMode: "live" | "replay";
  datasets: Record<string, DatasetRecord[]>;
}> {
  const parsePosInt = (raw: string | undefined, name: string): number | undefined => {
    if (raw === undefined || raw === "") return undefined;
    if (!/^[1-9]\d*$/.test(raw))
      throw new ApiFailure("INVALID_INPUT", 400, `${name} 必须是正整数。`);
    return Number(raw);
  };
  const ver = parsePosInt(query.ver, "ver");
  const revWanted = parsePosInt(query.rev, "rev");
  if (ver !== undefined && revWanted !== undefined) {
    throw new ApiFailure("INVALID_INPUT", 400, "ver 与 rev 不能同时指定。");
  }

  const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: true });
  let ir: Automation.FlowIR;
  let flowDigest: string;
  let asOf = new Date().toISOString();
  let runId: string;
  let clockMode: "live" | "replay" = "live";

  if (query.runId) {
    if (!isUuid(query.runId)) throw denied();
    const runRow = (
      await client.query(
        `select r.run_id,r.ir_hash,r.as_of,rev.ir
           from auto_run r
           left join auto_revision rev
             on rev.account_id=r.account_id and rev.dossier_id=r.dossier_id and rev.rev=r.rev
          where r.account_id=$1 and r.dossier_id=$2 and r.run_id=$3`,
        [accountId, dossierId, query.runId],
      )
    ).rows[0];
    if (!runRow) throw denied();
    ir = (runRow.ir ?? Automation.EMPTY_IR) as Automation.FlowIR;
    flowDigest = String(runRow.ir_hash ?? hashCanonical(ir));
    asOf = isoOfDate(runRow.as_of);
    runId = String(runRow.run_id);
    clockMode = "replay";
  } else {
    let revRow: RevisionRow | null = null;
    if (ver !== undefined) {
      const row = (
        await client.query(
          `select v.rev,v.hash,rev.ir
             from auto_version v
             join auto_revision rev
               on rev.account_id=v.account_id and rev.dossier_id=v.dossier_id and rev.rev=v.rev
            where v.account_id=$1 and v.dossier_id=$2 and v.version=$3`,
          [accountId, dossierId, ver],
        )
      ).rows[0];
      if (!row) throw new ApiFailure("VERSION_NOT_FOUND", 404, "找不到该流程版本。");
      revRow = {
        rev: Number(row.rev),
        baseVersion: ver > 1 ? ver - 1 : null,
        ops: [],
        ir: row.ir as Automation.FlowIR,
        hash: String(row.hash),
        createdAt: asOf,
      };
    } else if (revWanted !== undefined) {
      revRow = await getRevisionRow(client, accountId, dossierId, revWanted);
      if (!revRow) throw new ApiFailure("REVISION_NOT_FOUND", 404, "找不到该草稿修订。");
    } else if (flow.headRev > 0) {
      revRow = await getRevisionRow(client, accountId, dossierId, flow.headRev);
    }
    ir = revRow?.ir ?? Automation.EMPTY_IR;
    flowDigest = revRow?.hash ?? hashCanonical(ir);
    const latestRun = (
      await client.query(
        `select run_id,as_of from auto_run
          where account_id=$1 and dossier_id=$2 and state='succeeded'
          order by run_seq desc limit 1`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (latestRun) {
      runId = String(latestRun.run_id);
      asOf = isoOfDate(latestRun.as_of);
    } else {
      runId = `cockpit-dry-${flowDigest.slice(0, 12)}`;
    }
  }

  const datasetNames = datasetKeysForIr(ir);
  const datasets: Record<string, DatasetRecord[]> = {};
  if (datasetNames.length > 0) {
    const rows = (
      clockMode === "replay"
        ? await client.query(
            `select dataset,source_key,revision,event_time,available_at,entity_key,metric,value,unit,payload,content_hash
               from auto_timeseries_record
              where account_id=$1 and dossier_id=$2 and dataset = any($3::text[])
                and available_at <= $4::timestamptz
              order by event_time asc, source_key asc, revision asc
              limit 20000`,
            [accountId, dossierId, datasetNames, asOf],
          )
        : await client.query(
            `select dataset,source_key,revision,event_time,available_at,entity_key,metric,value,unit,payload,content_hash
               from auto_timeseries_record
              where account_id=$1 and dossier_id=$2 and dataset = any($3::text[])
              order by event_time asc, source_key asc, revision asc
              limit 20000`,
            [accountId, dossierId, datasetNames],
          )
    ).rows;
    for (const row of rows) {
      const ds = String(row.dataset);
      const sourceKey = String(row.source_key);
      const revision = Number(row.revision);
      const payload =
        row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : {};
      const list = datasets[ds] ?? [];
      list.push({
        dataset: ds,
        sourceKey,
        revision,
        eventTime: isoOfDate(row.event_time),
        availableAt: isoOfDate(row.available_at),
        entityKey: String(row.entity_key),
        metric: String(row.metric),
        value: Number(row.value),
        unit: String(row.unit),
        payload,
        contentHash: String(row.content_hash),
        uid: sourceRecordUid(ds, sourceKey, revision),
      });
      datasets[ds] = list;
    }
    // Keep only the latest revision for append-only synthetic seed:* and eval:* rows so re-running replaces cleanly
    for (const [ds, list] of Object.entries(datasets)) {
      const latestTrackedRev = new Map<string, number>();
      const isTracked = (sk: string) => sk.startsWith("seed:") || sk.startsWith("eval:");
      for (const rec of list) {
        if (!isTracked(rec.sourceKey)) continue;
        const prev = latestTrackedRev.get(rec.sourceKey) ?? -1;
        if (rec.revision > prev) latestTrackedRev.set(rec.sourceKey, rec.revision);
      }
      if (latestTrackedRev.size > 0) {
        // For eval:* batches, also keep only records matching the latest overall eval revision
        let maxEvalRev = -1;
        for (const [sk, rev] of latestTrackedRev) {
          if (sk.startsWith("eval:") && rev > maxEvalRev) maxEvalRev = rev;
        }
        datasets[ds] = list.filter((rec) => {
          if (rec.sourceKey.startsWith("eval:")) {
            return rec.revision === maxEvalRev;
          }
          if (rec.sourceKey.startsWith("seed:")) {
            return latestTrackedRev.get(rec.sourceKey) === rec.revision;
          }
          return true;
        });
      }
    }
  }

  return {
    title: flow.title,
    ir,
    flowDigest,
    asOf,
    runId,
    clockMode,
    datasets,
  };
}

export async function compileFlowCockpitTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: AutomationCockpit.CompileCockpitRequest,
  options: { kernelHome?: string } = {},
): Promise<AutomationCockpit.CompileCockpitResponse> {
  const ctx = await loadCockpitContextTx(client, accountId, dossierId);
  if (ctx.ir.nodes.length === 0) {
    throw new ApiFailure("FLOW_EMPTY", 422, "空流程无法编译驾驶舱蓝图。");
  }
  const profiled = await profileFlowExecution({
    ir: ctx.ir,
    datasets: ctx.datasets,
    asOf: ctx.asOf,
    runId: ctx.runId,
    flowDigest: ctx.flowDigest,
  });

  const hasExplicitOverride = Boolean(
    input.forceRecompile ||
      input.preferTheme ||
      input.polarity ||
      input.accentMood ||
      input.density ||
      input.motion,
  );
  if (!hasExplicitOverride) {
    const cached = await loadCachedBlueprint({
      accountId,
      dossierId,
      flowDigest: ctx.flowDigest,
      kernelHome: options.kernelHome,
    });
    if (cached && validateBlueprintClosed(cached, profiled.profile, ctx.ir).ok) {
      return { blueprint: cached, profile: profiled.profile, cached: true };
    }
  }

  const blueprint = compileCockpitBlueprint({
    ir: ctx.ir,
    profile: profiled.profile,
    options: {
      ...input,
      title: ctx.title,
    },
  });
  await saveCachedBlueprint({
    accountId,
    dossierId,
    flowDigest: ctx.flowDigest,
    blueprint,
    kernelHome: options.kernelHome,
  });
  return { blueprint, profile: profiled.profile, cached: false };
}

export async function getFlowCockpitFrame(
  db: Database,
  accountId: string,
  dossierId: string,
  query: { runId?: string; entityKey?: string; ver?: string; rev?: string },
  options: { kernelHome?: string } = {},
): Promise<AutomationCockpit.CockpitFrameResponse> {
  const ctx = await db.withAccountSnapshot(accountId, (client) =>
    loadCockpitContextTx(client, accountId, dossierId, query),
  );
  if (ctx.ir.nodes.length === 0) {
    throw new ApiFailure("FLOW_EMPTY", 422, "空流程暂无驾驶舱遥测帧。");
  }
  const profiled = await profileFlowExecution({
    ir: ctx.ir,
    datasets: ctx.datasets,
    asOf: ctx.asOf,
    runId: ctx.runId,
    flowDigest: ctx.flowDigest,
  });

  let blueprint = await loadCachedBlueprint({
    accountId,
    dossierId,
    flowDigest: ctx.flowDigest,
    kernelHome: options.kernelHome,
  });
  if (!blueprint || !validateBlueprintClosed(blueprint, profiled.profile, ctx.ir).ok) {
    blueprint = compileCockpitBlueprint({
      ir: ctx.ir,
      profile: profiled.profile,
      options: { title: ctx.title },
    });
    await saveCachedBlueprint({
      accountId,
      dossierId,
      flowDigest: ctx.flowDigest,
      blueprint,
      kernelHome: options.kernelHome,
    });
  }

  const frame = projectCockpitFrame({
    ir: ctx.ir,
    profile: profiled.profile,
    blueprint,
    engineResult: profiled.engineResult,
    asOf: profiled.asOf,
    runId: profiled.runId,
    focusedEntityKey: query.entityKey?.trim() || null,
    clockMode: ctx.clockMode,
  });

  return {
    blueprint,
    profile: profiled.profile,
    frame,
    ir: ctx.ir,
  };
}

export async function patchFlowCockpitBlueprintTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  patch: AutomationCockpit.PatchBlueprintRequest,
  options: { kernelHome?: string } = {},
): Promise<{
  blueprint: AutomationCockpit.CockpitBlueprint;
  profile: AutomationCockpit.DryRunProfile;
}> {
  const ctx = await loadCockpitContextTx(client, accountId, dossierId);
  if (ctx.ir.nodes.length === 0) {
    throw new ApiFailure("FLOW_EMPTY", 422, "空流程无法更新驾驶舱蓝图。");
  }
  const profiled = await profileFlowExecution({
    ir: ctx.ir,
    datasets: ctx.datasets,
    asOf: ctx.asOf,
    runId: ctx.runId,
    flowDigest: ctx.flowDigest,
  });

  let current = await loadCachedBlueprint({
    accountId,
    dossierId,
    flowDigest: ctx.flowDigest,
    kernelHome: options.kernelHome,
  });
  if (!current || !validateBlueprintClosed(current, profiled.profile, ctx.ir).ok) {
    current = compileCockpitBlueprint({
      ir: ctx.ir,
      profile: profiled.profile,
      options: { title: ctx.title },
    });
  }

  const updated = applyBlueprintPatch({
    blueprint: current,
    patch,
    profile: profiled.profile,
    ir: ctx.ir,
  });
  await saveCachedBlueprint({
    accountId,
    dossierId,
    flowDigest: ctx.flowDigest,
    blueprint: updated,
    kernelHome: options.kernelHome,
  });
  return { blueprint: updated, profile: profiled.profile };
}

export async function openFlowCockpitStream(
  db: Database,
  accountId: string,
  dossierId: string,
  query: { entityKey?: string; ver?: string; rev?: string },
  options: { kernelHome?: string } = {},
): Promise<{
  session: CockpitLiveSession;
  initialTick: LiveTickResult;
  nextTick: () => Promise<LiveTickResult>;
  close: () => void;
}> {
  const ctx = await db.withAccountSnapshot(accountId, (client) =>
    loadCockpitContextTx(client, accountId, dossierId, query),
  );
  if (ctx.ir.nodes.length === 0) {
    throw new ApiFailure("FLOW_EMPTY", 422, "空流程无法开启实时驾驶舱流。");
  }
  const focusedEntityKey = query.entityKey?.trim() || null;
  const session = await acquireCockpitLiveSession({
    accountId,
    dossierId,
    title: ctx.title,
    ir: ctx.ir,
    flowDigest: ctx.flowDigest,
    datasets: ctx.datasets,
    asOf: new Date().toISOString(),
    kernelHome: options.kernelHome,
  });
  const initialTick = await advanceCockpitLiveTick(session, {
    focusedEntityKey,
    kernelHome: options.kernelHome,
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    releaseCockpitLiveSession(session);
  };

  const nextTick = async (): Promise<LiveTickResult> => {
    let freshDbDatasets: Record<string, DatasetRecord[]> | undefined;
    try {
      const latest = await db.withAccountSnapshot(accountId, (client) =>
        loadCockpitContextTx(client, accountId, dossierId, query),
      );
      freshDbDatasets = latest.datasets;
    } catch {
      /* keep evolving existing session datasets if transient DB read fails */
    }
    return advanceCockpitLiveTick(session, {
      focusedEntityKey,
      freshDbDatasets,
      kernelHome: options.kernelHome,
    });
  };

  return { session, initialTick, nextTick, close };
}

export async function seedFlowCockpitDatasetTx(
  client: pg.PoolClient,
  accountId: string,
  dossierId: string,
  input: AutomationCockpit.SeedCockpitDatasetRequest,
): Promise<{ dataset: string; inserted: number }> {
  const flow = await loadFlowContext(client, accountId, dossierId, {
    lock: true,
    createFlow: false,
  });
  assertFlowWritable(flow);

  const nowMs = Date.now();
  const availableAt = new Date(nowMs).toISOString();
  let inserted = 0;

  // auto_timeseries_record grants SELECT + INSERT only (append-only under reinlab_app RLS):
  // increment revision cleanly instead of DELETE / UPDATE!
  const maxRevRow = (
    await client.query(
      `select coalesce(max(revision), 0)::int rev
         from auto_timeseries_record
        where account_id=$1 and dossier_id=$2 and dataset=$3`,
      [accountId, dossierId, input.dataset],
    )
  ).rows[0];
  const nextRevision = Number(maxRevRow?.rev ?? 0) + 1;

  for (let idx = 0; idx < input.rows.length; idx += 1) {
    const row = input.rows[idx]!;
    const eventTime = new Date(nowMs - (input.rows.length - idx) * 15_000).toISOString();
    const sourceKey = `seed:${input.dataset}:${row.entityKey}`;
    const payload: Record<string, unknown> = {
      ...(row.extra ?? {}),
      entityKey: row.entityKey,
      [input.metric]: row.value,
      ...(row.label ? { label: row.label, name: row.label } : {}),
      ...(row.sublabel ? { sublabel: row.sublabel, region: row.sublabel } : {}),
      ...(row.baseline !== undefined ? { baseline: row.baseline } : {}),
      rawEvidence: JSON.stringify({
        entity: row.label ?? row.entityKey,
        metric: input.metric,
        value: row.value,
        unit: input.unit,
      }),
      raw_evidence: JSON.stringify({
        entity: row.label ?? row.entityKey,
        metric: input.metric,
        value: row.value,
        unit: input.unit,
      }),
    };
    const contentHash = hashCanonical({
      dataset: input.dataset,
      sourceKey,
      revision: nextRevision,
      value: row.value,
      payload,
    });
    await client.query(
      `insert into auto_timeseries_record(
         account_id,dossier_id,dataset,source_key,revision,
         event_time,available_at,entity_key,metric,value,unit,payload,content_hash,ingest_run_id
       )
       values($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11,$12::jsonb,$13,null)
       on conflict(account_id,dossier_id,dataset,source_key,revision) do nothing`,
      [
        accountId,
        dossierId,
        input.dataset,
        sourceKey,
        nextRevision,
        eventTime,
        availableAt,
        row.entityKey,
        input.metric,
        row.value,
        input.unit,
        JSON.stringify(payload),
        contentHash,
      ],
    );
    inserted += 1;
  }

  invalidateCockpitLiveSessionsForDossier(accountId, dossierId);
  return { dataset: input.dataset, inserted };
}

export async function runFlowModelEval(
  db: Database,
  accountId: string,
  dossierId: string,
  input: {
    caseLimit?: number;
    promptHint?: string;
    cooldownMs?: number;
  },
  deps: {
    magpieChatJson?: MagpieJsonPort;
  } = {},
): Promise<EvalRunSummary & { dossierId: string; inserted: number }> {
  // Verify flow exists and determine next append-only revision outside the LLM call
  const nextRevision = await db.withAccountSnapshot(accountId, async (client) => {
    const flow = await loadFlowContext(client, accountId, dossierId, { createFlow: false });
    assertFlowWritable(flow);
    const maxRevRow = (
      await client.query(
        `select coalesce(max(revision), 0)::int rev
           from auto_timeseries_record
          where account_id=$1 and dossier_id=$2 and dataset=$3`,
        [accountId, dossierId, EVAL_ARENA_DATASET],
      )
    ).rows[0];
    return Number(maxRevRow?.rev ?? 0) + 1;
  });

  const asOf = new Date().toISOString();
  const evalResult = await runSequentialModelEval({
    magpieChatJson: deps.magpieChatJson,
    caseLimit: input.caseLimit,
    promptHint: input.promptHint,
    cooldownMs: input.cooldownMs,
    asOf,
    revision: nextRevision,
  });

  // Persist strictly append-only (SELECT + INSERT only under reinlab_app RLS)
  let inserted = 0;
  await db.withAccount(accountId, async (client) => {
    for (const rec of evalResult.records) {
      await client.query(
        `insert into auto_timeseries_record(
           account_id,dossier_id,dataset,source_key,revision,
           event_time,available_at,entity_key,metric,value,unit,payload,content_hash,ingest_run_id
         )
         values($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11,$12::jsonb,$13,null)
         on conflict(account_id,dossier_id,dataset,source_key,revision) do nothing`,
        [
          accountId,
          dossierId,
          rec.dataset,
          rec.sourceKey,
          rec.revision,
          rec.eventTime,
          rec.availableAt,
          rec.entityKey,
          rec.metric,
          rec.value,
          rec.unit,
          JSON.stringify(rec.payload),
          rec.contentHash,
        ],
      );
      inserted += 1;
    }
  });

  invalidateCockpitLiveSessionsForDossier(accountId, dossierId);
  return {
    ...evalResult.summary,
    dossierId,
    inserted,
  };
}

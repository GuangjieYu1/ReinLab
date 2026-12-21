/**
 * 56 · AUTO SYS-000 · ReinLab 全平台脉络（Batch 2）。
 *
 * 常驻只读系统档案按账号唯一 slug=sys-000；拓扑只做数据库观察投影，
 * 读取本身不写 event/run/flow，不产生被观察流量。真实跨台边来自
 * delegation / research_case / dossier->run->swarm_run / auto_run / event。
 */
import type pg from "pg";
import { Automation } from "@reinlab/contracts";
import type { Database } from "../../db/database";
import { ApiFailure, denied } from "../../api/errors";
import {
  decodeCursor,
  encodeCursor,
  hashCanonical,
  isUuid,
  isoOf,
  pageLimit,
  uuidFromSeed,
} from "../common";

export const SYS_DOSSIER_TITLE = "SYS-000 · ReinLab 全平台脉络";
export const SYS_SLUG = "sys-000";

export const SYS_BENCHES = [
  { bench: "research", title: "研究台 · Research" },
  { bench: "curriculum", title: "学习台 · Curriculum" },
  { bench: "exploration", title: "探索台 · Exploration" },
  { bench: "creative", title: "创作台 · Creative" },
  { bench: "engineering", title: "工程台 · Engineering" },
  { bench: "automation", title: "自动化台 · Automation" },
] as const;

export type SysNode = {
  id: string;
  kind: string;
  title: string;
  dossierId?: string;
  bench?: string;
  [extra: string]: unknown;
};

export type SysEdge = {
  id: string;
  from: string;
  to: string;
  kind: string;
  [extra: string]: unknown;
};

export type SysGraph = { nodes: SysNode[]; edges: SysEdge[] };

export type SysPacket = {
  id: string;
  kind: string;
  at: string;
  sourceTable: string;
  sourceKey: string;
  action: string;
  state?: string;
  dossierId: string;
  bench: string;
  runId?: string;
  summary: string;
  href?: string;
};

type Row = Record<string, any>;
type DossierMeta = { id: string; bench: string; title: string; deletion: string };

function sysDossierIdFor(accountId: string): string {
  return uuidFromSeed(`sys-000:${accountId}`);
}

export async function ensureSystemTopologyTx(
  client: pg.PoolClient,
  accountId: string,
): Promise<{ dossierId: string }> {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `auto-system:${accountId}`,
  ]);
  const existing = (
    await client.query(
      `select f.dossier_id,f.kind,f.slug,d.title,d.bench,d.deletion
         from auto_flow f
         join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
        where f.account_id=$1 and (f.slug=$2 or f.kind='system')
        order by case when f.slug=$2 then 0 else 1 end, f.created_at asc
        limit 1`,
      [accountId, SYS_SLUG],
    )
  ).rows[0];
  if (existing) {
    const dossierId = String(existing.dossier_id);
    await client.query(
      `update auto_flow
          set kind='system', slug=$3, readonly=true, head_rev=greatest(head_rev,1)
        where account_id=$1 and dossier_id=$2`,
      [accountId, dossierId, SYS_SLUG],
    );
    await client.query(
      `update dossier
          set title=$3, bench='automation', lifecycle='active'
        where account_id=$1 and id=$2`,
      [accountId, dossierId, SYS_DOSSIER_TITLE],
    );
    const ir = Automation.EMPTY_IR;
    const hash = hashCanonical(ir);
    await client.query(
      `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
       values($1,$2,1,null,'[]'::jsonb,$3::jsonb,$4)
       on conflict(account_id,dossier_id,rev) do nothing`,
      [accountId, dossierId, JSON.stringify(ir), hash],
    );
    return { dossierId };
  }
  const dossierId = sysDossierIdFor(accountId);
  await client.query(
    `insert into dossier(id,account_id,bench,title,workspace_path,bench_version,
        kind,intent,name_source,lifecycle,deletion,version,last_activity_at)
     values($1,$2,'automation',$3,$4,'2.0.0','workspace',$5,'user','active','none',1,now())
     on conflict(id) do nothing`,
    [
      dossierId,
      accountId,
      SYS_DOSSIER_TITLE,
      `/data/dossiers/${dossierId}`,
      "SYS-000 ReinLab 全平台只读脉络",
    ],
  );
  await client.query(
    `insert into auto_flow(account_id,dossier_id,kind,slug,readonly,head_rev)
     values($1,$2,'system',$3,true,1)
     on conflict(account_id,dossier_id) do update
       set kind='system',slug=$3,readonly=true,head_rev=greatest(auto_flow.head_rev,1)`,
    [accountId, dossierId, SYS_SLUG],
  );
  const ir = Automation.EMPTY_IR;
  const hash = hashCanonical(ir);
  await client.query(
    `insert into auto_revision(account_id,dossier_id,rev,base_version,ops,ir,hash)
     values($1,$2,1,null,'[]'::jsonb,$3::jsonb,$4)
     on conflict(account_id,dossier_id,rev) do nothing`,
    [accountId, dossierId, JSON.stringify(ir), hash],
  );
  return { dossierId };
}

function parseWindowSec(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 900;
  if (!/^\d+$/.test(raw))
    throw new ApiFailure("INVALID_INPUT", 400, "windowSec 必须是正整数。");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 86_400)
    throw new ApiFailure("INVALID_INPUT", 400, "windowSec 必须在 1 到 86400 秒之间。");
  return value;
}

type TopologyData = {
  sysDossierId: string;
  graph: SysGraph;
  edgeLastAt: Map<string, string>;
  nowIso: string;
  windowSec: number;
};

async function projectTopology(
  client: pg.PoolClient,
  accountId: string,
  windowSec: number,
): Promise<TopologyData> {
  const now = new Date();
  const nowIso = now.toISOString();
  const from = new Date(now.getTime() - windowSec * 1000).toISOString();

  const systemRows = (
    await client.query(
      `select dossier_id from auto_flow
        where account_id=$1 and (kind='system' or slug=$2)`,
      [accountId, SYS_SLUG],
    )
  ).rows;
  const systemDossiers = new Set(systemRows.map((r) => String(r.dossier_id)));
  let sysDossierId = sysDossierIdFor(accountId);
  const sysMeta = (
    await client.query(
      `select dossier_id,created_at from auto_flow
        where account_id=$1 and (kind='system' or slug=$2) limit 1`,
      [accountId, SYS_SLUG],
    )
  ).rows[0];
  if (sysMeta) sysDossierId = String(sysMeta.dossier_id);

  const delegationRows = (
    await client.query(
      `select id,from_dossier,from_run,from_bench,to_bench,to_dossier,to_run,state,created_at
         from delegation
        where account_id=$1
          and (created_at >= $2::timestamptz
               or (to_dossier is null and state not in ('done','completed','failed','cancelled','rejected','expired')))
        order by created_at desc, id limit 500`,
      [accountId, from],
    )
  ).rows as Row[];

  const researchRows = (
    await client.query(
      `select dossier_id,bench,case_kind,upstream_bench,upstream_dossier_id,upstream_title,
              canonical_id,active_master_version,updated_at
         from research_case
        where account_id=$1 and updated_at >= $2::timestamptz
        order by updated_at desc, dossier_id limit 500`,
      [accountId, from],
    )
  ).rows as Row[];

  const eventRows = (
    await client.query(
      `select seq,dossier_id,run_id,at,kind,action,role_id,risk
         from event
        where account_id=$1 and at >= $2::timestamptz
        order by at desc, seq desc limit 2000`,
      [accountId, from],
    )
  ).rows as Row[];

  const runIdSeed = new Set<string>();
  for (const row of delegationRows) {
    if (row.from_run) runIdSeed.add(String(row.from_run));
    if (row.to_run) runIdSeed.add(String(row.to_run));
  }
  for (const row of eventRows) if (row.run_id) runIdSeed.add(String(row.run_id));
  const seedRunIds = [...runIdSeed];

  const runRows = (
    await client.query(
      `select r.id,r.dossier_id,d.bench,r.role_id,r.state,r.mode,r.created_at,r.ended_at,r.parent_run_id
         from run r
         join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
        where r.account_id=$1
          and (r.created_at >= $2::timestamptz
               or r.ended_at >= $2::timestamptz
               or r.state in ('queued','running','waiting')
               or r.id = any($3::uuid[]))
        order by r.created_at desc, r.id limit 1000`,
      [accountId, from, seedRunIds],
    )
  ).rows as Row[];

  const swarmRows = (
    await client.query(
      `select sr.run_id,sr.dossier_id,d.bench,sr.state,sr.phase,sr.round,sr.members_used,
              sr.created_at,sr.updated_at,sr.ended_at
         from swarm_run sr
         join dossier d on d.account_id=sr.account_id and d.id=sr.dossier_id
        where sr.account_id=$1
          and (sr.created_at >= $2::timestamptz
               or sr.updated_at >= $2::timestamptz
               or sr.ended_at >= $2::timestamptz
               or sr.state not in ('done','partial','unresolved','cancelled','failed')
               or sr.run_id = any($3::uuid[]))
        order by sr.updated_at desc, sr.run_id limit 1000`,
      [accountId, from, seedRunIds],
    )
  ).rows as Row[];

  const autoRunRows = (
    await client.query(
      `select ar.run_id,ar.dossier_id,d.bench,ar.mode,ar.version,ar.rev,ar.state,
              ar.started_at,ar.ended_at
         from auto_run ar
         join dossier d on d.account_id=ar.account_id and d.id=ar.dossier_id
        where ar.account_id=$1
          and (ar.started_at >= $2::timestamptz
               or ar.ended_at >= $2::timestamptz
               or ar.state in ('queued','running'))
        order by ar.started_at desc, ar.run_id limit 500`,
      [accountId, from],
    )
  ).rows as Row[];

  const autoFlowRows = (
    await client.query(
      `select f.dossier_id,f.kind,f.slug,f.active_version,f.head_rev,f.readonly,f.created_at,
              d.bench,d.title,d.deletion,d.last_activity_at
         from auto_flow f
         join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
        where f.account_id=$1
          and f.kind <> 'system' and f.slug is distinct from $3
          and (f.created_at >= $2::timestamptz or d.last_activity_at >= $2::timestamptz)
        order by f.created_at desc, f.dossier_id limit 500`,
      [accountId, from, SYS_SLUG],
    )
  ).rows as Row[];

  const dossierIds = new Set<string>();
  const addDossierId = (value: unknown) => {
    if (typeof value !== "string" || !isUuid(value)) return;
    if (systemDossiers.has(value)) return;
    dossierIds.add(value);
  };
  for (const row of delegationRows) {
    addDossierId(row.from_dossier);
    addDossierId(row.to_dossier);
  }
  for (const row of researchRows) {
    addDossierId(row.dossier_id);
    addDossierId(row.upstream_dossier_id);
    addDossierId(row.canonical_id);
  }
  for (const row of runRows) addDossierId(row.dossier_id);
  for (const row of swarmRows) addDossierId(row.dossier_id);
  for (const row of eventRows) addDossierId(row.dossier_id);
  for (const row of autoRunRows) addDossierId(row.dossier_id);
  for (const row of autoFlowRows) addDossierId(row.dossier_id);

  const dossierRows = dossierIds.size
    ? (
        await client.query(
          `select id,bench,title,deletion,lifecycle,created_at,last_activity_at
             from dossier where account_id=$1 and id = any($2::uuid[])`,
          [accountId, [...dossierIds]],
        )
      ).rows as Row[]
    : [];
  const dossierMap = new Map<string, Row>();
  for (const row of dossierRows) {
    if (systemDossiers.has(String(row.id))) continue;
    dossierMap.set(String(row.id), row);
  }
  // 事件/委派引用的档案若已不存在于 dossierMap，则只保留仍然存在的节点。
  const validDossier = (id: string) => dossierMap.has(id);

  const nodes = new Map<string, SysNode>();
  const edges = new Map<string, SysEdge>();
  const edgeLastAt = new Map<string, string>();
  for (const bench of SYS_BENCHES) {
    nodes.set(`bench:${bench.bench}`, {
      id: `bench:${bench.bench}`,
      kind: "bench",
      title: bench.title,
      bench: bench.bench,
    });
  }
  const addDossierNode = (id: string): string | null => {
    if (!validDossier(id)) return null;
    const nodeId = `dossier:${id}`;
    if (!nodes.has(nodeId)) {
      const row = dossierMap.get(id)!;
      nodes.set(nodeId, {
        id: nodeId,
        kind: "dossier",
        title: String(row.title ?? "未命名档案"),
        dossierId: id,
        bench: String(row.bench ?? "automation"),
      });
    }
    return nodeId;
  };
  const sortedDossierIds = [...dossierMap.keys()].sort();
  for (const id of sortedDossierIds) addDossierNode(id);

  const addEdge = (edge: SysEdge, at?: unknown) => {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) return;
    if (edge.from === edge.to) return;
    if (!edges.has(edge.id)) edges.set(edge.id, edge);
    if (at) edgeLastAt.set(edge.id, isoOf(at as any));
  };

  // dossier → run → swarm_run
  for (const row of runRows) {
    const dossierId = String(row.dossier_id);
    if (systemDossiers.has(dossierId)) continue;
    const from = addDossierNode(dossierId);
    if (!from) continue;
    const runId = String(row.id);
    const runNodeId = `run:${runId}`;
    if (!nodes.has(runNodeId)) {
      nodes.set(runNodeId, {
        id: runNodeId,
        kind: "run",
        title: `运行 · ${String(row.role_id ?? row.mode ?? "run")} · ${String(row.state ?? "unknown")}`,
        dossierId,
        bench: String(row.bench ?? dossierMap.get(dossierId)?.bench ?? "research"),
      });
    }
    addEdge(
      {
        id: `dossier_run:${runId}`,
        from,
        to: runNodeId,
        kind: "run",
        state: String(row.state ?? ""),
      },
      row.created_at,
    );
  }
  for (const row of swarmRows) {
    const dossierId = String(row.dossier_id);
    if (systemDossiers.has(dossierId)) continue;
    const runId = String(row.run_id);
    const runNodeId = `run:${runId}`;
    if (!nodes.has(runNodeId)) {
      const dossierNode = addDossierNode(dossierId);
      if (!dossierNode) continue;
      nodes.set(runNodeId, {
        id: runNodeId,
        kind: "run",
        title: `运行 · ${String(row.state ?? "swarm")}`,
        dossierId,
        bench: String(row.bench ?? "research"),
      });
      addEdge(
        {
          id: `dossier_run:${runId}`,
          from: dossierNode,
          to: runNodeId,
          kind: "run",
          state: String(row.state ?? ""),
        },
        row.created_at,
      );
    }
    const swarmNodeId = `swarm_run:${runId}`;
    if (!nodes.has(swarmNodeId)) {
      nodes.set(swarmNodeId, {
        id: swarmNodeId,
        kind: "swarm_run",
        title: `群研 · ${String(row.state ?? "unknown")} · 轮次 ${Number(row.round ?? 0)}`,
        dossierId,
        bench: String(row.bench ?? "research"),
      });
    }
    addEdge(
      {
        id: `run_swarm:${runId}`,
        from: runNodeId,
        to: swarmNodeId,
        kind: "swarm_run",
        state: String(row.state ?? ""),
      },
      row.updated_at ?? row.created_at,
    );
  }
  // auto_flow + auto_run
  for (const row of autoRunRows) {
    const dossierId = String(row.dossier_id);
    if (systemDossiers.has(dossierId)) continue;
    const from = addDossierNode(dossierId);
    if (!from) continue;
    const runId = String(row.run_id);
    const nodeId = `auto_run:${runId}`;
    if (!nodes.has(nodeId)) {
      nodes.set(nodeId, {
        id: nodeId,
        kind: "auto_run",
        title: `自动化运行 · ${String(row.mode ?? "run")} · ${String(row.state ?? "unknown")}`,
        dossierId,
        bench: String(row.bench ?? "automation"),
      });
    }
    addEdge(
      {
        id: `dossier_auto_run:${runId}`,
        from,
        to: nodeId,
        kind: "auto_run",
        state: String(row.state ?? ""),
      },
      row.started_at,
    );
  }

  // delegation
  for (const row of delegationRows) {
    const fromDossier = String(row.from_dossier);
    const fromNode = addDossierNode(fromDossier) ?? (fromDossier && systemDossiers.has(fromDossier)
      ? null
      : null);
    if (!fromNode) continue;
    let toNode: string | null = null;
    if (row.to_dossier) {
      const toId = String(row.to_dossier);
      if (systemDossiers.has(toId)) continue;
      toNode = addDossierNode(toId);
    }
    if (!toNode) {
      const targetBench = SYS_BENCHES.some((b) => b.bench === String(row.to_bench))
        ? String(row.to_bench)
        : "automation";
      toNode = `bench:${targetBench}`;
    }
    addEdge(
      {
        id: `delegation:${String(row.id)}`,
        from: fromNode,
        to: toNode,
        kind: "delegation",
        state: String(row.state ?? ""),
        waiting: !row.to_dossier,
      },
      row.created_at,
    );
  }

  // research_case upstream / canonical
  for (const row of researchRows) {
    const dossierId = String(row.dossier_id);
    if (systemDossiers.has(dossierId)) continue;
    const targetNode = addDossierNode(dossierId);
    if (!targetNode) continue;
    if (row.upstream_dossier_id) {
      const upstreamId = String(row.upstream_dossier_id);
      if (systemDossiers.has(upstreamId)) continue;
      const upstreamNode =
        addDossierNode(upstreamId) ??
        (SYS_BENCHES.some((b) => b.bench === String(row.upstream_bench))
          ? `bench:${String(row.upstream_bench)}`
          : "bench:research");
      addEdge(
        {
          id: `research_case:${dossierId}:upstream`,
          from: upstreamNode,
          to: targetNode,
          kind: "research_case",
          relation: "upstream",
          ...(row.upstream_title ? { title: String(row.upstream_title) } : {}),
        },
        row.updated_at,
      );
    }
    if (row.canonical_id) {
      const canonicalId = String(row.canonical_id);
      if (!systemDossiers.has(canonicalId)) {
        const canonicalNode = addDossierNode(canonicalId);
        if (canonicalNode)
          addEdge(
            {
              id: `research_case:${dossierId}:canonical`,
              from: targetNode,
              to: canonicalNode,
              kind: "research_case",
              relation: "canonical",
            },
            row.updated_at,
          );
      }
    }
  }

  // event：按 dossier + action 聚合吞吐，追踪到真实 run（不凭时间建因果）
  const eventGroups = new Map<string, Row[]>();
  for (const row of eventRows) {
    const dossierId = String(row.dossier_id);
    if (!validDossier(dossierId)) continue;
    const action = String(row.action ?? row.kind ?? "event");
    const key = `${dossierId}\u0000${action}`;
    const list = eventGroups.get(key) ?? [];
    list.push(row);
    eventGroups.set(key, list);
  }
  let eventEdgeCount = 0;
  for (const [key, rows] of [...eventGroups.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (eventEdgeCount >= 200) break;
    const [dossierId, action] = key.split("\u0000");
    const fromNode = addDossierNode(dossierId);
    if (!fromNode) continue;
    const bench = String(dossierMap.get(dossierId)?.bench ?? "automation");
    const toNode = `bench:${SYS_BENCHES.some((b) => b.bench === bench) ? bench : "automation"}`;
    const latest = rows
      .map((r) => isoOf(r.at))
      .sort()
      .slice(-1)[0];
    addEdge(
      {
        id: `event:${dossierId}:${encodeURIComponent(action)}`,
        from: fromNode,
        to: toNode,
        kind: "event",
        action,
        count: rows.length,
        runIds: [...new Set(rows.map((r) => r.run_id).filter(Boolean).map(String))].slice(0, 8),
      },
      latest,
    );
    eventEdgeCount += 1;
  }

  const nodeList = [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id));
  const edgeList = [...edges.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    sysDossierId,
    graph: { nodes: nodeList, edges: edgeList },
    edgeLastAt,
    nowIso,
    windowSec,
  };
}

type CursorPayload = {
  v: 1;
  a: string;
  w: number;
  at: string;
  exp: number;
  k?: [string, string][];
  h?: string;
};

function snapshotForCursor(graph: SysGraph): { map: Map<string, string>; hash: string } {
  const map = new Map<string, string>();
  for (const node of graph.nodes) map.set(node.id, hashCanonical(node));
  for (const edge of graph.edges) map.set(edge.id, hashCanonical(edge));
  return { map, hash: hashCanonical([...map.entries()].sort(([a], [b]) => a.localeCompare(b))) };
}

function buildOverlay(
  data: TopologyData,
  cursor: string,
  seq: number,
): Automation.CanvasExecutionOverlay {
  const incident = new Set<string>();
  for (const edge of data.graph.edges) {
    incident.add(edge.from);
    incident.add(edge.to);
  }
  const nodes: Automation.NodeView[] = data.graph.nodes.map((node) => ({
    id: node.id,
    health:
      node.kind === "bench"
        ? incident.has(node.id)
          ? "ok"
          : "idle"
        : "ok",
    sketch: null,
    trend: [],
    sentinels: [],
    taps: [],
    traceCount: incident.has(node.id) ? 1 : 0,
  }));
  const edges: Automation.EdgeView[] = data.graph.edges.map((edge) => ({
    id: edge.id,
    rows:
      typeof edge.count === "number"
        ? Number(edge.count)
        : typeof edge.waiting === "boolean" && edge.waiting
          ? 0
          : 1,
    rowsPerSec: null,
    lastAt: data.edgeLastAt.get(edge.id) ?? data.nowIso,
  }));
  return {
    schemaVersion: 1,
    dossierId: data.sysDossierId,
    irHash: hashCanonical(data.graph),
    asOf: data.nowIso,
    seq,
    nodes,
    edges,
    issues: [],
    mode: { mode: "live_sys_topology", cursor, readonly: true },
  };
}

export async function getSystemTopology(
  db: Database,
  accountId: string,
  query: { since?: string; windowSec?: string },
): Promise<{
  graph: SysGraph;
  overlay: Automation.CanvasExecutionOverlay;
  reset: boolean;
  upserts?: Array<SysNode | SysEdge>;
  removedIds?: string[];
}> {
  const windowSec = parseWindowSec(query.windowSec);
  const data = await db.withAccountSnapshot(accountId, (client) =>
    projectTopology(client, accountId, windowSec),
  );
  const snapshot = snapshotForCursor(data.graph);
  const nowMs = Date.now();
  const sinceRaw = query.since?.trim() ?? "";
  let reset = sinceRaw ? true : false;
  let upserts: Array<SysNode | SysEdge> | undefined;
  let removedIds: string[] | undefined;
  if (sinceRaw) {
    let parsed: unknown;
    try {
      parsed = decodeCursor(sinceRaw);
    } catch {
      parsed = null;
    }
    const cursor = parsed as Partial<CursorPayload> | null;
    if (
      cursor &&
      cursor.v === 1 &&
      cursor.a === accountId &&
      cursor.w === windowSec &&
      typeof cursor.exp === "number" &&
      cursor.exp >= nowMs &&
      (Array.isArray(cursor.k) || typeof cursor.h === "string")
    ) {
      reset = false;
      upserts = [];
      removedIds = [];
      if (Array.isArray(cursor.k)) {
        const oldMap = new Map<string, string>();
        for (const entry of cursor.k) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string")
            oldMap.set(entry[0], entry[1]);
        }
        for (const node of data.graph.nodes) {
          if (oldMap.get(node.id) !== hashCanonical(node)) upserts.push(node);
        }
        for (const edge of data.graph.edges) {
          if (oldMap.get(edge.id) !== hashCanonical(edge)) upserts.push(edge);
        }
        for (const id of oldMap.keys()) {
          if (!snapshot.map.has(id)) removedIds.push(id);
        }
      } else if (cursor.h === snapshot.hash) {
        // 快照过大时只比较整体哈希：无变化即增量空集；有变化保守全刷。
      } else {
        reset = true;
        upserts = undefined;
        removedIds = undefined;
      }
    }
  }
  const exp = nowMs + Math.max(windowSec * 2, 900) * 1000;
  let cursorPayload: CursorPayload;
  const entries = [...snapshot.map.entries()].sort(([a], [b]) => a.localeCompare(b));
  const compact: CursorPayload = {
    v: 1,
    a: accountId,
    w: windowSec,
    at: data.nowIso,
    exp,
    k: entries,
  };
  let cursor = encodeCursor(compact);
  if (cursor.length > 3900) {
    cursorPayload = { v: 1, a: accountId, w: windowSec, at: data.nowIso, exp, h: snapshot.hash };
    cursor = encodeCursor(cursorPayload);
  } else {
    cursorPayload = compact;
  }
  const overlay = buildOverlay(data, cursor, Date.now());
  const response: {
    graph: SysGraph;
    overlay: Automation.CanvasExecutionOverlay;
    reset: boolean;
    upserts?: Array<SysNode | SysEdge>;
    removedIds?: string[];
  } = { graph: data.graph, overlay, reset };
  if (sinceRaw) {
    response.upserts = reset ? [] : (upserts ?? []);
    response.removedIds = reset ? [] : (removedIds ?? []);
  }
  return response;
}

// ── Packets ─────────────────────────────────────────────────────────

const PACKET_LIMIT_DEFAULT = 30;

function hrefFor(dossierId: string, bench: string, meta: Map<string, DossierMeta>): string | undefined {
  const info = meta.get(dossierId);
  if (!info || info.deletion !== "none") return undefined;
  const params = new URLSearchParams();
  params.set("preview", "workbench");
  params.set("studio", info.bench || bench);
  params.set("dossier", dossierId);
  return `/?${params.toString()}`;
}

function truncate(value: string, max = 280): string {
  const s = value.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function buildPacket(
  table: string,
  row: Row,
  meta: Map<string, DossierMeta>,
): SysPacket | null {
  const dossierId = String(
    row.dossier_id ??
      row.from_dossier ??
      row.to_dossier ??
      row.id ??
      "",
  );
  if (!isUuid(dossierId)) return null;
  const mk = (input: Omit<SysPacket, "dossierId" | "bench" | "href"> & { bench?: string; dossierId?: string }) => {
    const id = isUuid(input.dossierId ?? dossierId) ? String(input.dossierId ?? dossierId) : dossierId;
    const info = meta.get(id);
    const bench = input.bench ?? info?.bench ?? "automation";
    const href = hrefFor(id, bench, meta);
    const packet: SysPacket = {
      id: input.id,
      kind: input.kind,
      at: input.at,
      sourceTable: input.sourceTable,
      sourceKey: input.sourceKey,
      action: input.action,
      ...(input.state !== undefined ? { state: input.state } : {}),
      dossierId: id,
      bench,
      ...(input.runId ? { runId: input.runId } : {}),
      summary: input.summary,
      ...(href ? { href } : {}),
    };
    return packet;
  };
  switch (table) {
    case "dossier": {
      const at = isoOf(row.last_activity_at ?? row.created_at ?? new Date());
      return mk({
        id: `dossier:${String(row.id)}`,
        kind: "dossier",
        at,
        sourceTable: "dossier",
        sourceKey: String(row.id),
        action:
          row.deletion !== "none"
            ? String(row.deletion)
            : row.lifecycle === "archived"
              ? "archived"
              : "active",
        state: String(row.lifecycle ?? "active"),
        dossierId: String(row.id),
        bench: String(row.bench ?? "automation"),
        summary: truncate(
          `档案《${String(row.title ?? "未命名")}》 · ${String(row.bench ?? "")} · ${String(row.lifecycle ?? "active")}`,
        ),
      });
    }
    case "run": {
      const dossier = String(row.dossier_id);
      const at = isoOf(row.ended_at ?? row.created_at ?? new Date());
      return mk({
        id: `run:${String(row.id)}`,
        kind: "run",
        at,
        sourceTable: "run",
        sourceKey: String(row.id),
        action: String(row.state ?? "run"),
        state: String(row.state ?? ""),
        dossierId: dossier,
        bench: String(row.bench ?? meta.get(dossier)?.bench ?? "research"),
        runId: String(row.id),
        summary: truncate(
          `运行 · ${String(row.role_id ?? row.mode ?? "run")} · ${String(row.state ?? "unknown")}`,
        ),
      });
    }
    case "swarm_run": {
      const dossier = String(row.dossier_id);
      const at = isoOf(row.updated_at ?? row.ended_at ?? row.created_at ?? new Date());
      return mk({
        id: `swarm_run:${String(row.run_id)}`,
        kind: "swarm_run",
        at,
        sourceTable: "swarm_run",
        sourceKey: String(row.run_id),
        action: "swarm",
        state: String(row.state ?? ""),
        dossierId: dossier,
        bench: String(row.bench ?? meta.get(dossier)?.bench ?? "research"),
        runId: String(row.run_id),
        summary: truncate(
          `群研运行 · ${String(row.state ?? "unknown")} · 轮次 ${Number(row.round ?? 0)} · 队员 ${Number(row.members_used ?? 0)}`,
        ),
      });
    }
    case "delegation": {
      const fromDossier = String(row.from_dossier);
      const at = isoOf(row.created_at ?? new Date());
      return mk({
        id: `delegation:${String(row.id)}`,
        kind: "delegation",
        at,
        sourceTable: "delegation",
        sourceKey: String(row.id),
        action: row.to_dossier ? "delegate" : "delegate_waiting",
        state: String(row.state ?? ""),
        dossierId: fromDossier,
        bench: String(row.from_bench ?? meta.get(fromDossier)?.bench ?? "research"),
        ...(row.from_run ? { runId: String(row.from_run) } : {}),
        summary: truncate(
          `跨台委派 ${String(row.from_bench ?? meta.get(fromDossier)?.bench ?? "")} → ${String(row.to_bench ?? "")} · ${String(row.state ?? "unknown")}${row.to_dossier ? "" : " · 等待目标落地"}`,
        ),
      });
    }
    case "research_case": {
      const dossier = String(row.dossier_id);
      const at = isoOf(row.updated_at ?? new Date());
      const rootId = row.canonical_id ? String(row.canonical_id) : dossier;
      return mk({
        id: `research_case:${dossier}`,
        kind: "research_case",
        at,
        sourceTable: "research_case",
        sourceKey: dossier,
        action: row.upstream_dossier_id
          ? "aggregate_upstream"
          : row.canonical_id
            ? "canonical_alias"
            : "case",
        state: String(row.case_kind ?? "standalone"),
        dossierId: rootId,
        bench: String(meta.get(rootId)?.bench ?? row.bench ?? "research"),
        summary: truncate(
          row.upstream_dossier_id
            ? `研究案卷 · 来源 ${String(row.upstream_bench ?? "?")}「${String(row.upstream_title ?? "").slice(0, 80)}」归并`
            : row.canonical_id
              ? `研究案卷 · 别名归并到根案卷`
              : `研究案卷 · ${String(row.case_kind ?? "standalone")}`,
        ),
      });
    }
    case "event": {
      const dossier = String(row.dossier_id);
      const at = isoOf(row.at ?? new Date());
      const action = String(row.action ?? row.kind ?? "event");
      return mk({
        id: `event:${String(row.seq)}`,
        kind: "event",
        at,
        sourceTable: "event",
        sourceKey: String(row.seq),
        action,
        state: String(row.kind ?? ""),
        dossierId: dossier,
        bench: String(meta.get(dossier)?.bench ?? "automation"),
        ...(row.run_id ? { runId: String(row.run_id) } : {}),
        summary: truncate(
          `事件 ${String(row.kind ?? "event")}${row.action ? ` · ${action}` : ""}${row.risk ? ` · risk=${row.risk}` : ""}`,
        ),
      });
    }
    case "auto_flow": {
      const dossier = String(row.dossier_id);
      const at = isoOf(row.created_at ?? new Date());
      return mk({
        id: `auto_flow:${dossier}`,
        kind: "auto_flow",
        at,
        sourceTable: "auto_flow",
        sourceKey: dossier,
        action: row.active_version !== null && row.active_version !== undefined
          ? `published_v${Number(row.active_version)}`
          : "draft",
        state: row.readonly ? "readonly" : "writable",
        dossierId: dossier,
        bench: String(row.bench ?? "automation"),
        summary: truncate(
          `自动化流程 · ${row.active_version ? `v${Number(row.active_version)}` : "草稿"} · ${row.slug ? `模板 ${String(row.slug)}` : String(row.kind ?? "user")}`,
        ),
      });
    }
    case "auto_run": {
      const dossier = String(row.dossier_id);
      const at = isoOf(row.started_at ?? new Date());
      return mk({
        id: `auto_run:${String(row.run_id)}`,
        kind: "auto_run",
        at,
        sourceTable: "auto_run",
        sourceKey: String(row.run_id),
        action: String(row.mode ?? "run"),
        state: String(row.state ?? ""),
        dossierId: dossier,
        bench: String(row.bench ?? meta.get(dossier)?.bench ?? "automation"),
        runId: String(row.run_id),
        summary: truncate(
          `自动化运行 · ${String(row.mode ?? "run")} · ${String(row.state ?? "unknown")}${row.version ? ` · v${Number(row.version)}` : ""}`,
        ),
      });
    }
    default:
      return null;
  }
}

type RawPacketRow = { table: string; row: Row };

function addAll(target: RawPacketRow[], table: string, rows: Row[]): void {
  for (const row of rows) target.push({ table, row });
}

async function collectPacketRows(
  client: pg.PoolClient,
  accountId: string,
  elementId: string,
): Promise<RawPacketRow[]> {
  const out: RawPacketRow[] = [];
  const isSystemDossierQuery = `not exists (select 1 from auto_flow f where f.account_id=d.account_id and f.dossier_id=d.id and (f.kind='system' or f.slug='sys-000'))`;

  if (elementId.startsWith("bench:")) {
    const bench = elementId.slice("bench:".length);
    if (!SYS_BENCHES.some((b) => b.bench === bench)) return [];
    const dossiers = (
      await client.query(
        `select d.id,d.bench,d.title,d.lifecycle,d.deletion,d.created_at,d.last_activity_at
           from dossier d
          where d.account_id=$1 and d.bench=$2 and d.deletion='none' and ${isSystemDossierQuery}
          order by d.last_activity_at desc, d.id limit 100`,
        [accountId, bench],
      )
    ).rows as Row[];
    addAll(out, "dossier", dossiers);
    const ids = dossiers.map((r) => String(r.id));
    if (ids.length) {
      addAll(
        out,
        "delegation",
        (
          await client.query(
            `select * from delegation
              where account_id=$1
                and (from_dossier = any($2::uuid[]) or to_dossier = any($2::uuid[]))
              order by created_at desc, id limit 100`,
            [accountId, ids],
          )
        ).rows as Row[],
      );
      addAll(
        out,
        "run",
        (
          await client.query(
            `select r.*,d.bench from run r join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
              where r.account_id=$1 and r.dossier_id = any($2::uuid[])
              order by r.created_at desc, r.id limit 100`,
            [accountId, ids],
          )
        ).rows as Row[],
      );
      addAll(
        out,
        "swarm_run",
        (
          await client.query(
            `select sr.*,d.bench from swarm_run sr join dossier d on d.account_id=sr.account_id and d.id=sr.dossier_id
              where sr.account_id=$1 and sr.dossier_id = any($2::uuid[])
              order by sr.updated_at desc, sr.run_id limit 100`,
            [accountId, ids],
          )
        ).rows as Row[],
      );
      addAll(
        out,
        "event",
        (
          await client.query(
            `select * from event
              where account_id=$1 and dossier_id = any($2::uuid[])
              order by at desc, seq desc limit 200`,
            [accountId, ids],
          )
        ).rows as Row[],
      );
      addAll(
        out,
        "auto_flow",
        (
          await client.query(
            `select f.*,d.bench from auto_flow f join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
              where f.account_id=$1 and f.dossier_id = any($2::uuid[])
                and f.kind<>'system' and f.slug is distinct from 'sys-000'
              order by f.created_at desc limit 100`,
            [accountId, ids],
          )
        ).rows as Row[],
      );
      addAll(
        out,
        "auto_run",
        (
          await client.query(
            `select ar.*,d.bench from auto_run ar join dossier d on d.account_id=ar.account_id and d.id=ar.dossier_id
              where ar.account_id=$1 and ar.dossier_id = any($2::uuid[])
              order by ar.started_at desc limit 100`,
            [accountId, ids],
          )
        ).rows as Row[],
      );
    }
    if (bench === "research") {
      addAll(
        out,
        "research_case",
        (
          await client.query(
            `select rc.*,d.bench from research_case rc join dossier d on d.account_id=rc.account_id and d.id=rc.dossier_id
              where rc.account_id=$1 and d.deletion='none'
              order by rc.updated_at desc, rc.dossier_id limit 100`,
            [accountId],
          )
        ).rows as Row[],
      );
    }
    return out;
  }

  if (elementId.startsWith("dossier:")) {
    const dossierId = elementId.slice("dossier:".length);
    if (!isUuid(dossierId)) return [];
    const dossier = (
      await client.query(
        `select d.id,d.bench,d.title,d.lifecycle,d.deletion,d.created_at,d.last_activity_at
           from dossier d where d.account_id=$1 and d.id=$2 and ${isSystemDossierQuery}`,
        [accountId, dossierId],
      )
    ).rows[0];
    if (dossier) addAll(out, "dossier", [dossier]);
    addAll(
      out,
      "delegation",
      (
        await client.query(
          `select * from delegation
            where account_id=$1 and (from_dossier=$2 or to_dossier=$2)
            order by created_at desc, id limit 100`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "run",
      (
        await client.query(
          `select r.*,d.bench from run r join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
            where r.account_id=$1 and r.dossier_id=$2
            order by r.created_at desc, r.id limit 100`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "swarm_run",
      (
        await client.query(
          `select sr.*,d.bench from swarm_run sr join dossier d on d.account_id=sr.account_id and d.id=sr.dossier_id
            where sr.account_id=$1 and sr.dossier_id=$2
            order by sr.updated_at desc limit 100`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "event",
      (
        await client.query(
          `select * from event where account_id=$1 and dossier_id=$2
            order by at desc, seq desc limit 200`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "research_case",
      (
        await client.query(
          `select rc.*,d.bench from research_case rc join dossier d on d.account_id=rc.account_id and d.id=rc.dossier_id
            where rc.account_id=$1 and (rc.dossier_id=$2 or rc.upstream_dossier_id=$2 or rc.canonical_id=$2)
            order by rc.updated_at desc limit 50`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "auto_flow",
      (
        await client.query(
          `select f.*,d.bench from auto_flow f join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
            where f.account_id=$1 and f.dossier_id=$2
              and f.kind<>'system' and f.slug is distinct from 'sys-000'`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "auto_run",
      (
        await client.query(
          `select ar.*,d.bench from auto_run ar join dossier d on d.account_id=ar.account_id and d.id=ar.dossier_id
            where ar.account_id=$1 and ar.dossier_id=$2
            order by ar.started_at desc limit 100`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    return out;
  }

  if (elementId.startsWith("run:") || elementId.startsWith("dossier_run:") || elementId.startsWith("run_swarm:")) {
    const runId = elementId.slice(elementId.indexOf(":") + 1);
    if (!isUuid(runId)) return [];
    const run = (
      await client.query(
        `select r.*,d.bench from run r join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
          where r.account_id=$1 and r.id=$2`,
        [accountId, runId],
      )
    ).rows[0];
    if (run) addAll(out, "run", [run]);
    addAll(
      out,
      "swarm_run",
      (
        await client.query(
          `select sr.*,d.bench from swarm_run sr join dossier d on d.account_id=sr.account_id and d.id=sr.dossier_id
            where sr.account_id=$1 and sr.run_id=$2`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "event",
      (
        await client.query(
          `select * from event where account_id=$1 and run_id=$2 order by at desc, seq desc limit 200`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "delegation",
      (
        await client.query(
          `select * from delegation where account_id=$1 and (from_run=$2 or to_run=$2)
            order by created_at desc, id limit 50`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    return out;
  }

  if (elementId.startsWith("swarm_run:")) {
    const runId = elementId.slice("swarm_run:".length);
    if (!isUuid(runId)) return [];
    addAll(
      out,
      "swarm_run",
      (
        await client.query(
          `select sr.*,d.bench from swarm_run sr join dossier d on d.account_id=sr.account_id and d.id=sr.dossier_id
            where sr.account_id=$1 and sr.run_id=$2`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "run",
      (
        await client.query(
          `select r.*,d.bench from run r join dossier d on d.account_id=r.account_id and d.id=r.dossier_id
            where r.account_id=$1 and r.id=$2`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    addAll(
      out,
      "event",
      (
        await client.query(
          `select * from event where account_id=$1 and run_id=$2 order by at desc, seq desc limit 200`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    return out;
  }

  if (elementId.startsWith("auto_run:") || elementId.startsWith("dossier_auto_run:")) {
    const runId = elementId.slice(elementId.indexOf(":") + 1);
    if (!isUuid(runId)) return [];
    addAll(
      out,
      "auto_run",
      (
        await client.query(
          `select ar.*,d.bench from auto_run ar join dossier d on d.account_id=ar.account_id and d.id=ar.dossier_id
            where ar.account_id=$1 and ar.run_id=$2`,
          [accountId, runId],
        )
      ).rows as Row[],
    );
    const ar = out.find((entry) => entry.table === "auto_run")?.row;
    if (ar?.dossier_id) {
      addAll(
        out,
        "auto_flow",
        (
          await client.query(
            `select f.*,d.bench from auto_flow f join dossier d on d.account_id=f.account_id and d.id=f.dossier_id
              where f.account_id=$1 and f.dossier_id=$2 and f.kind<>'system' and f.slug is distinct from 'sys-000'`,
            [accountId, ar.dossier_id],
          )
        ).rows as Row[],
      );
    }
    return out;
  }

  if (elementId.startsWith("delegation:")) {
    const id = elementId.slice("delegation:".length);
    if (!isUuid(id)) return [];
    addAll(
      out,
      "delegation",
      (
        await client.query(`select * from delegation where account_id=$1 and id=$2`, [
          accountId,
          id,
        ])
      ).rows as Row[],
    );
    return out;
  }

  if (elementId.startsWith("research_case:")) {
    const parts = elementId.split(":");
    const dossierId = parts[1] ?? "";
    if (!isUuid(dossierId)) return [];
    addAll(
      out,
      "research_case",
      (
        await client.query(
          `select rc.*,d.bench from research_case rc join dossier d on d.account_id=rc.account_id and d.id=rc.dossier_id
            where rc.account_id=$1 and (rc.dossier_id=$2 or rc.upstream_dossier_id=$2 or rc.canonical_id=$2)
            order by rc.updated_at desc limit 50`,
          [accountId, dossierId],
        )
      ).rows as Row[],
    );
    return out;
  }

  if (elementId.startsWith("event:")) {
    const parts = elementId.split(":");
    const dossierId = parts[1] ?? "";
    if (!isUuid(dossierId)) return [];
    const action = parts.length > 2 ? decodeURIComponent(parts.slice(2).join(":")) : null;
    const rows = (
      await client.query(
        `select * from event where account_id=$1 and dossier_id=$2
          order by at desc, seq desc limit 500`,
        [accountId, dossierId],
      )
    ).rows as Row[];
    addAll(
      out,
      "event",
      action ? rows.filter((row) => String(row.action ?? row.kind ?? "event") === action) : rows,
    );
    return out;
  }

  return [];
}

export async function getSystemPackets(
  db: Database,
  accountId: string,
  query: { elementId?: string; cursor?: string; limit?: string },
): Promise<{ items: SysPacket[]; nextCursor: string | null }> {
  const elementId = (query.elementId ?? "").trim();
  if (!elementId || elementId.length > 300 || /[\u0000-\u001f\u007f]/.test(elementId))
    throw new ApiFailure("INVALID_INPUT", 400, "elementId 不能为空且长度不超过 300。");
  const limit = pageLimit(query.limit, PACKET_LIMIT_DEFAULT, 100);
  let cursor: [string, string] | null = null;
  if (query.cursor !== undefined && query.cursor !== "") {
    const decoded = decodeCursor(query.cursor);
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 2 ||
      typeof decoded[0] !== "string" ||
      typeof decoded[1] !== "string"
    )
      throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
    cursor = [decoded[0], decoded[1]];
  }
  const { raw, meta } = await db.withAccountSnapshot(accountId, async (client) => {
    const rawRows = await collectPacketRows(client, accountId, elementId);
    const dossierIds = new Set<string>();
    for (const entry of rawRows) {
      const row = entry.row;
      for (const key of ["dossier_id", "from_dossier", "to_dossier", "upstream_dossier_id", "canonical_id", "id"]) {
        const value = row[key];
        if (typeof value === "string" && isUuid(value)) {
          if (key === "id" && entry.table !== "dossier") continue;
          dossierIds.add(value);
        }
      }
    }
    const metaMap = new Map<string, DossierMeta>();
    if (dossierIds.size) {
      const rows = (
        await client.query(
          `select id,bench,title,deletion from dossier where account_id=$1 and id = any($2::uuid[])`,
          [accountId, [...dossierIds]],
        )
      ).rows as Row[];
      for (const row of rows)
        metaMap.set(String(row.id), {
          id: String(row.id),
          bench: String(row.bench ?? "automation"),
          title: String(row.title ?? ""),
          deletion: String(row.deletion ?? "none"),
        });
    }
    // 对 delegation/research_case 可能有目标/根档案未出现在行里，补查一次。
    const extraIds = new Set<string>();
    for (const entry of rawRows) {
      if (entry.table === "research_case" && entry.row.canonical_id)
        extraIds.add(String(entry.row.canonical_id));
    }
    const missing = [...extraIds].filter((id) => isUuid(id) && !metaMap.has(id));
    if (missing.length) {
      const rows = (
        await client.query(
          `select id,bench,title,deletion from dossier where account_id=$1 and id = any($2::uuid[])`,
          [accountId, missing],
        )
      ).rows as Row[];
      for (const row of rows)
        metaMap.set(String(row.id), {
          id: String(row.id),
          bench: String(row.bench ?? "automation"),
          title: String(row.title ?? ""),
          deletion: String(row.deletion ?? "none"),
        });
    }
    return { raw: rawRows, meta: metaMap };
  });

  const packets = new Map<string, SysPacket>();
  for (const entry of raw) {
    const packet = buildPacket(entry.table, entry.row, meta);
    if (packet) packets.set(packet.id, packet);
  }
  let items = [...packets.values()].sort((a, b) => {
    if (a.at !== b.at) return a.at < b.at ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  if (cursor) {
    const [at, id] = cursor;
    items = items.filter((p) => p.at < at || (p.at === at && p.id < id));
  }
  const page = items.slice(0, limit);
  const nextCursor =
    items.length > limit
      ? encodeCursor([page[page.length - 1]!.at, page[page.length - 1]!.id])
      : null;
  return { items: page, nextCursor };
}

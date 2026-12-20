/**
 * 研究案卷目录、详情与首次打开懒编译入口（55a §1 / §2）。
 *
 * 唯一业务主键是 (account_id, dossier_id)；别名一跳指向根案卷，
 * 读集合 = 根 + 未删除别名。所有行都按 RLS 账户上下文读取。
 */
import type pg from "pg";
import type { BenchId, Research, SwarmRun, SwarmRunState } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import { summaryOf } from "../dossier/service";
import {
  assertUuidParam,
  base64UrlCursor,
  isUuid,
  isoOf,
  pageLimit,
  parseCursor,
  parseJsonObject,
  withResearchClient,
  type DbOrClient,
} from "./common";

export type CaseRow = {
  account_id: string;
  dossier_id: string;
  bench: string;
  case_kind: "standalone" | "delegation_aggregate";
  upstream_bench: string | null;
  upstream_dossier_id: string | null;
  upstream_title: string | null;
  canonical_id: string | null;
  skill_slug: string | null;
  deliverable_blueprint: unknown;
  interview: unknown;
  active_master_version: number | null;
  compile_seq: string | number;
  applied_seq: string | number;
  pending_trigger: string | null;
  next_at: Date | string;
  updated_at: Date | string;
  dossier_deletion?: string;
  dossier_lifecycle?: string;
  dossier_title?: string;
};

export type ResolvedCase = {
  dossierId: string;
  rootDossierId: string;
  rootId: string;
  canonicalId: string;
  requestedDossierId: string;
  isAlias: boolean;
  memberDossierIds: string[];
  caseKind: "standalone" | "delegation_aggregate";
  upstreamBench: string | null;
  upstreamDossierId: string | null;
  upstreamTitle: string | null;
  skillSlug: string | null;
  deliverableBlueprint: Research.Blueprint | null;
  interview: Research.Interview;
  activeMasterVersion: number | null;
  compileSeq: string;
  appliedSeq: string;
  pendingTrigger: string | null;
  nextAt: string;
  updatedAt: string;
  deletion: string;
  row: CaseRow;
  caseRow: CaseRow;
};

function asBigintString(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return String(value);
  return String(value ?? "0");
}

export function normalizeInterview(
  raw: unknown,
  skillSlug?: string | null,
): Research.Interview {
  const stored = parseJsonObject(raw) ?? {};
  const messages = Array.isArray(stored.messages)
    ? stored.messages
        .map((entry) => parseJsonObject(entry))
        .filter((entry): entry is Record<string, unknown> => Boolean(entry))
        .filter((entry) => entry.role === "user" || entry.role === "assistant")
        .map((entry) => ({
          role: entry.role as "user" | "assistant",
          text: typeof entry.text === "string" ? entry.text : "",
        }))
    : [];
  const blueprintRaw = parseJsonObject(stored.blueprintSample);
  const blueprintSample =
    blueprintRaw && blueprintRaw.contract && typeof blueprintRaw.sampleId === "string"
      ? (blueprintRaw as unknown as Research.Blueprint)
      : null;
  const revisionRaw = Number(stored.revision ?? 0);
  const interview: Research.Interview = {
    revision: Number.isSafeInteger(revisionRaw) && revisionRaw >= 0 ? revisionRaw : 0,
    messages,
    blueprintSample,
  };
  if (typeof stored.skillSlug === "string" || stored.skillSlug === null)
    interview.skillSlug = stored.skillSlug as string | null;
  else if (typeof skillSlug === "string") interview.skillSlug = skillSlug;
  if (typeof stored.brief === "string") interview.brief = stored.brief;
  return interview;
}

export function blueprintOf(raw: unknown): Research.Blueprint | null {
  const object = parseJsonObject(raw);
  return object && object.contract && typeof object.sampleId === "string"
    ? (object as unknown as Research.Blueprint)
    : null;
}

async function loadCaseRow(
  client: pg.PoolClient,
  account: string,
  dossierId: string,
): Promise<CaseRow | undefined> {
  const rows = (
    await client.query(
      `select c.*, d.deletion as dossier_deletion, d.lifecycle as dossier_lifecycle,
              d.title as dossier_title
         from research_case c
         join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
        where c.account_id=$1 and c.dossier_id=$2`,
      [account, dossierId],
    )
  ).rows;
  return rows[0] as CaseRow | undefined;
}

/**
 * 别名一跳解析到根案卷，并返回根 + 全部未删除别名。
 * 找不到 research_case 行时抛 404 DOSSIER_NOT_FOUND。
 */
export async function resolveCanonicalCase(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
): Promise<ResolvedCase> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const requested = await loadCaseRow(client, account, dossierId);
      if (!requested)
        throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
      let rootRow = requested;
      if (requested.canonical_id && requested.canonical_id !== requested.dossier_id) {
        const root = await loadCaseRow(client, account, requested.canonical_id);
        if (!root)
          throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到关联根案卷。");
        rootRow = root;
      }
      const rootId = rootRow.dossier_id;
      const aliasRows = (
        await client.query(
          `select c.dossier_id
             from research_case c
             join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
            where c.account_id=$1 and c.canonical_id=$2 and d.deletion <> 'deleted'
            order by c.dossier_id asc`,
          [account, rootId],
        )
      ).rows as Array<{ dossier_id: string }>;
      const memberDossierIds = [
        rootId,
        ...aliasRows
          .map((row) => String(row.dossier_id))
          .filter((id) => id !== rootId)
          .filter((id, index, all) => all.indexOf(id) === index),
      ];
      const resolved: ResolvedCase = {
        dossierId: rootId,
        rootDossierId: rootId,
        rootId,
        canonicalId: rootId,
        requestedDossierId: dossierId,
        isAlias: rootId !== dossierId,
        memberDossierIds,
        caseKind: rootRow.case_kind,
        upstreamBench: rootRow.upstream_bench,
        upstreamDossierId: rootRow.upstream_dossier_id,
        upstreamTitle: rootRow.upstream_title,
        skillSlug: rootRow.skill_slug,
        deliverableBlueprint: blueprintOf(rootRow.deliverable_blueprint),
        interview: normalizeInterview(rootRow.interview, rootRow.skill_slug),
        activeMasterVersion:
          rootRow.active_master_version === null || rootRow.active_master_version === undefined
            ? null
            : Number(rootRow.active_master_version),
        compileSeq: asBigintString(rootRow.compile_seq),
        appliedSeq: asBigintString(rootRow.applied_seq),
        pendingTrigger: rootRow.pending_trigger ?? null,
        nextAt: isoOf(rootRow.next_at) ?? new Date(0).toISOString(),
        updatedAt: isoOf(rootRow.updated_at) ?? new Date(0).toISOString(),
        deletion: rootRow.dossier_deletion ?? "none",
        row: rootRow,
        caseRow: rootRow,
      };
      return resolved;
    },
    { snapshot: true },
  );
}

export type CaseListQuery = { cursor?: string; limit?: number | string };

/** 是否已有可参与编译的发布源（旧 v0 终态或已发布 v2 delivery，或已授权完成的 Lab）。 */
export async function caseHasCompilableSources(
  client: pg.PoolClient,
  account: string,
  memberDossierIds: string[],
): Promise<boolean> {
  if (!memberDossierIds.length) return false;
  const row = (
    await client.query(
      `select (
         exists(
           select 1 from swarm_run sr
            where sr.account_id=$1 and sr.dossier_id = any($2::uuid[])
              and sr.state in ('done','partial','unresolved')
              and (
                exists(
                  select 1 from swarm_delivery d
                   where d.account_id=sr.account_id and d.run_id=sr.run_id
                     and d.archive_state='published'
                )
                or not (
                  sr.driver_version >= 2
                  and coalesce(sr.contract->>'version', '') = '2'
                )
              )
         )
         or exists(
           select 1 from research_auto_lab_run l
            where l.account_id=$1 and l.dossier_id = any($2::uuid[])
              and l.state='completed'
              and (l.auto_fuse_master or l.fuse_requested)
         )
       ) as has_sources`,
      [account, memberDossierIds],
    )
  ).rows[0] as { has_sources?: boolean } | undefined;
  return Boolean(row?.has_sources);
}

type CaseListRow = CaseRow & {
  cursor_ts: string;
  d_id: string;
  d_bench: string;
  d_kind: string;
  d_title: string;
  d_name_source: string;
  d_intent: string | null;
  d_lifecycle: string;
  d_deletion: string;
  d_created_at: Date | string;
  d_last_activity_at: Date | string;
  d_version: number;
};

async function upstreamOf(
  client: pg.PoolClient,
  account: string,
  row: CaseRow,
): Promise<Research.Row["upstream"]> {
  if (row.case_kind !== "delegation_aggregate" || !row.upstream_dossier_id) return null;
  const upstream = (
    await client.query(
      `select bench, title, deletion from dossier where account_id=$1 and id=$2`,
      [account, row.upstream_dossier_id],
    )
  ).rows[0] as { bench?: string; title?: string; deletion?: string } | undefined;
  const bench = (upstream?.bench ?? row.upstream_bench ?? "research") as BenchId;
  const available = Boolean(
    upstream &&
      upstream.deletion === "none" &&
      upstream.bench === row.upstream_bench,
  );
  return {
    bench,
    dossierId: String(row.upstream_dossier_id),
    title: String(upstream?.title ?? row.upstream_title ?? ""),
    available,
  };
}

function parseCursorTuple(cursor: string): { ts: string; id: string } {
  const parsed = parseCursor(cursor);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== "string" ||
    typeof parsed[1] !== "string" ||
    !Number.isFinite(Date.parse(parsed[0])) ||
    !isUuid(parsed[1])
  )
    throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
  return { ts: parsed[0], id: parsed[1] };
}

/**
 * 案卷目录：只列 canonical_id 为空且档案未删除的行；按 updatedAt、id 倒序分页。
 * 上游标题实时 join 上游档案，快照仅作兜底；上游已删除或对不上台时 available=false。
 */
export async function listResearchCases(
  dbOrClient: DbOrClient,
  account: string,
  query: CaseListQuery = {},
): Promise<Research.Page<Research.Row>> {
  const limit = pageLimit(query.limit, 30, 100);
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const params: unknown[] = [account];
      let where = `c.account_id=$1 and c.canonical_id is null and d.deletion='none'`;
      if (query.cursor) {
        const cursor = parseCursorTuple(query.cursor);
        params.push(cursor.ts, cursor.id);
        where += ` and (c.updated_at, c.dossier_id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      params.push(limit + 1);
      const rows = (
        await client.query(
          `select c.*,
                  to_char(c.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_ts,
                  d.deletion as dossier_deletion, d.lifecycle as dossier_lifecycle,
                  d.title as dossier_title,
                  d.id as d_id, d.bench as d_bench, d.kind as d_kind, d.title as d_title,
                  d.name_source as d_name_source, d.intent as d_intent,
                  d.lifecycle as d_lifecycle, d.deletion as d_deletion,
                  d.created_at as d_created_at, d.last_activity_at as d_last_activity_at,
                  d.version as d_version
             from research_case c
             join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
            where ${where}
            order by c.updated_at desc, c.dossier_id desc
            limit $${params.length}`,
          params,
        )
      ).rows as CaseListRow[];
      const pageRows = rows.slice(0, limit);
      const items: Research.Row[] = [];
      for (const row of pageRows) {
        const summary = await summaryOf(client, account, {
          id: row.d_id,
          bench: row.d_bench,
          kind: row.d_kind,
          title: row.d_title,
          name_source: row.d_name_source,
          intent: row.d_intent,
          lifecycle: row.d_lifecycle,
          deletion: row.d_deletion,
          created_at: row.d_created_at,
          updated_at: row.updated_at ?? row.d_created_at,
          last_activity_at: row.d_last_activity_at,
          version: row.d_version,
        });
        items.push({
          dossier: summary as Research.Row["dossier"],
          caseKind: row.case_kind,
          upstream: await upstreamOf(client, account, row),
          activeMasterVersion:
            row.active_master_version === null || row.active_master_version === undefined
              ? null
              : Number(row.active_master_version),
          updatedAt: isoOf(row.updated_at) ?? new Date(0).toISOString(),
        });
      }
      const next =
        rows.length > limit && pageRows.length
          ? base64UrlCursor([
              pageRows[pageRows.length - 1]!.cursor_ts,
              pageRows[pageRows.length - 1]!.dossier_id,
            ])
          : null;
      return { items, next };
    },
    { snapshot: true },
  );
}

type SwarmRunDetailRow = Record<string, any> & { dossier_id: string; contract?: unknown };

async function caseRuns(
  client: pg.PoolClient,
  account: string,
  memberDossierIds: string[],
): Promise<Array<SwarmRun & { mode: Research.Mode | null }>> {
  if (!memberDossierIds.length) return [];
  const rows = (
    await client.query(
      `select s.run_id, s.dossier_id, s.question, s.state, s.phase, s.round, s.plan_version,
              s.limit_rounds, s.limit_minutes, s.active_ms, s.active_since, s.members_used,
              s.state_reason, s.end_reason, s.started_at, s.ended_at, s.created_at, s.delegation,
              s.contract, s.driver_version, s.contract_revision, s.barrier_crossed_at,
              s.finish_reason, s.finish_deadline,
              coalesce(u.unknown_requests,0)::int unknown_requests,
              coalesce(u.requests,0)::int requests,
              u.known_cny::text known_cny,
              u.in_tokens, u.out_tokens, u.unknown_tokens
         from swarm_run s
         left join lateral (
           select count(*)::int requests,
                  count(*) filter (where not known)::int unknown_requests,
                  sum(cost_cny) known_cny,
                  sum(input_tokens)::bigint in_tokens,
                  sum(output_tokens)::bigint out_tokens,
                  count(*) filter (where input_tokens is null or output_tokens is null)::int unknown_tokens
             from usage_record where run_id = s.run_id
         ) u on true
        where s.account_id=$1 and s.dossier_id = any($2::uuid[])
        order by s.created_at desc, s.run_id desc`,
      [account, memberDossierIds],
    )
  ).rows as SwarmRunDetailRow[];
  const timed = new Set(["running", "near_limit", "finishing"]);
  const now = Date.now();
  return rows.map((row) => {
    const requests = Number(row.requests);
    const known =
      requests > 0 && Number(row.unknown_requests) === 0 && row.known_cny !== null;
    const tokens =
      requests > 0 && Number(row.unknown_tokens) === 0
        ? Number(row.in_tokens ?? 0) + Number(row.out_tokens ?? 0)
        : null;
    const activeBase = Number(row.active_ms ?? 0);
    const activeMs =
      row.active_since && timed.has(String(row.state))
        ? activeBase + Math.max(0, now - new Date(row.active_since).getTime())
        : activeBase;
    const contract = parseJsonObject(row.contract);
    const modeRaw = contract?.mode;
    const mode =
      modeRaw === "discovery" || modeRaw === "audit" || modeRaw === "supplement"
        ? (modeRaw as Research.Mode)
        : null;
    const delegationRaw = parseJsonObject(row.delegation);
    const run: SwarmRun & { mode: Research.Mode | null } = {
      id: String(row.run_id),
      dossierId: String(row.dossier_id),
      question: String(row.question ?? ""),
      state: row.state as SwarmRunState,
      phase: row.phase === "cross" || Number(row.round) >= 3 ? "cross" : "independent",
      round: Number(row.round ?? 0),
      planVersion: Number(row.plan_version ?? 0),
      limits: {
        rounds: Number(row.limit_rounds ?? 4),
        minutes: Number(row.limit_minutes ?? 30),
      },
      used: {
        rounds: Number(row.round ?? 0),
        activeMs,
        cost: { value: known ? Number(row.known_cny) : null, known },
        tokens,
      },
      members: { used: Number(row.members_used ?? 0), max: 16 },
      ...(row.state_reason ? { stateReason: String(row.state_reason) } : {}),
      ...(row.end_reason ? { endReason: row.end_reason as SwarmRun["endReason"] } : {}),
      ...(delegationRaw
        ? {
            delegation: {
              id: String(delegationRaw.id ?? ""),
              fromBench: String(delegationRaw.fromBench ?? "research") as BenchId,
              fromDossierId: String(delegationRaw.fromDossierId ?? ""),
            },
          }
        : {}),
      startedAt: isoOf(row.started_at),
      endedAt: isoOf(row.ended_at),
      driverVersion: Number(row.driver_version ?? 0),
      contractRevision: Number(row.contract_revision ?? 0),
      barrierCrossedAt: isoOf(row.barrier_crossed_at),
      finishReason: row.finish_reason ?? null,
      finishDeadline: isoOf(row.finish_deadline),
      mode,
    };
    return run;
  });
}

/** 案卷详情：别名返回根；runs 聚合根及未删除别名下全部物理 run 并带 mode。 */
export async function getResearchCaseDetail(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
): Promise<Research.Detail> {
  assertUuidParam(dossierId);
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const dossierRow = (
        await client.query(
          `select id,bench,kind,title,name_source,intent,lifecycle,deletion,created_at,
                  last_activity_at,version,created_at as updated_at
             from dossier where account_id=$1 and id=$2`,
          [account, resolved.rootDossierId],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      if (!dossierRow)
        throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
      const summary = await summaryOf(client, account, dossierRow);
      const runs = await caseRuns(client, account, resolved.memberDossierIds);
      const hasSources = await caseHasCompilableSources(
        client,
        account,
        resolved.memberDossierIds,
      );
      return {
        dossier: summary as Research.Detail["dossier"],
        caseKind: resolved.caseKind,
        upstream: await upstreamOf(client, account, resolved.row),
        activeMasterVersion: resolved.activeMasterVersion,
        updatedAt: resolved.updatedAt,
        interview: resolved.interview,
        deliverableBlueprint: resolved.deliverableBlueprint,
        runs,
        compileSeq: resolved.compileSeq,
        appliedSeq: resolved.appliedSeq,
        hasSources,
      };
    },
    { snapshot: true },
  );
}

export type LazyOpenResult = {
  triggered: boolean;
  marked: boolean;
  reason: "TRIGGERED" | "NOT_CASE" | "CASE_DELETED" | "HAS_MASTER" | "PENDING" | "NO_SOURCES";
  compileSeq?: string;
  appliedSeq?: string;
};

/**
 * POST /v1/dossiers/:id/open 提交后调用：仅当 active_master_version 为空、
 * 无待编译（compile_seq <= applied_seq）且存在已发布/旧终态来源时标 lazy 触发编译。
 * 空案无输入不建空版本；非研究案卷安全跳过。
 */
export async function ensureLazyMasterOnOpen(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
): Promise<LazyOpenResult> {
  if (!isUuid(dossierId)) return { triggered: false, marked: false, reason: "NOT_CASE" };
  return withResearchClient(dbOrClient, account, async (client) => {
    const requested = await loadCaseRow(client, account, dossierId);
    if (!requested) return { triggered: false, marked: false, reason: "NOT_CASE" };
    const rootId = requested.canonical_id ?? requested.dossier_id;
    const root = (
      await client.query(
        `select c.*, d.deletion as dossier_deletion, d.lifecycle as dossier_lifecycle
           from research_case c
           join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
          where c.account_id=$1 and c.dossier_id=$2
          for update of c`,
        [account, rootId],
      )
    ).rows[0] as CaseRow | undefined;
    if (!root) return { triggered: false, marked: false, reason: "NOT_CASE" };
    if ((root.dossier_deletion ?? "none") !== "none")
      return { triggered: false, marked: false, reason: "CASE_DELETED" };
    if (root.active_master_version !== null && root.active_master_version !== undefined)
      return { triggered: false, marked: false, reason: "HAS_MASTER" };
    if (Number(root.compile_seq) > Number(root.applied_seq))
      return { triggered: false, marked: false, reason: "PENDING" };
    const aliasRows = (
      await client.query(
        `select c.dossier_id
           from research_case c
           join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
          where c.account_id=$1 and c.canonical_id=$2 and d.deletion <> 'deleted'`,
        [account, rootId],
      )
    ).rows as Array<{ dossier_id: string }>;
    const memberDossierIds = [
      rootId,
      ...aliasRows.map((row) => String(row.dossier_id)).filter((id) => id !== rootId),
    ];
    const hasSources = await caseHasCompilableSources(client, account, memberDossierIds);
    if (!hasSources) return { triggered: false, marked: false, reason: "NO_SOURCES" };
    const updated = (
      await client.query(
        `update research_case
            set compile_seq=compile_seq+1, pending_trigger='lazy', next_at=now(), updated_at=now()
          where account_id=$1 and dossier_id=$2
          returning compile_seq, applied_seq`,
        [account, rootId],
      )
    ).rows[0] as { compile_seq: unknown; applied_seq: unknown } | undefined;
    return {
      triggered: true,
      marked: true,
      reason: "TRIGGERED",
      compileSeq: asBigintString(updated?.compile_seq ?? Number(root.compile_seq) + 1),
      appliedSeq: asBigintString(updated?.applied_seq ?? root.applied_seq),
    };
  });
}

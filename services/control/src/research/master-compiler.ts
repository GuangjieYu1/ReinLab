/**
 * 研究案卷定稿编译器（55a §2 / §4 共用来源投影）。
 *
 * - loadCaseSources：统一加载根 + 未删别名下所有已完成发布 Swarm run 的实证，
 *   以及已授权融合的 completed Lab run；
 * - markCaseDirty / notifySourcePublished：持久通知与短事务标脏；
 * - compileResearchMaster：Magpie 融合编译 + 确定性兜底模板，严格校验来源键、
 *   数字可追溯与证据状态，只追加写入版本链并推进 active_master_version / applied_seq；
 * - restoreMasterVersion：复制目标快照成新版本；
 * - listMasterVersions / getMasterReading：版本列表与正文（带上一版供 Diff）；
 * - createMasterCompileWorker：每 5s 扫描 due_accounts，FOR UPDATE SKIP LOCKED 异步编译。
 */
import type pg from "pg";
import { createHash } from "node:crypto";
import type {
  Claim,
  ContractResult,
  Evidence,
  EvidencePackItem,
  Research,
  Review,
  SwarmContract,
  SwarmReport,
  SwarmRunState,
} from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import {
  buildReport,
  claimRow,
  evidenceRow,
  loadEvidence,
  reviewRow,
} from "../swarm/blackboard";
import { magpieChatJson, parseMagpieJsonContent } from "./magpie";
import { diffMaster } from "./master-diff";
import {
  blueprintOf,
  caseHasCompilableSources,
  normalizeInterview,
  resolveCanonicalCase,
} from "./cases";
import {
  asString,
  base64UrlCursor,
  canonicalJson,
  decodeSourceKey,
  isoOf,
  pageLimit,
  parseCursor,
  parseJsonArray,
  parseJsonObject,
  isUuid,
  sha256Hex,
  sourceKeyOf,
  withResearchClient,
  type DbOrClient,
} from "./common";

export const COMPILER_REVISION = "research-master-compiler@1";
export const DISPUTES_HEADING = "争议与未知边界";
export const DEFAULT_MASTER_SECTIONS = ["结论", "依据", "局限"] as const;
export const MAX_MODEL_INPUT_CHARS = 48_000;

export type ClaimGroup = "verified" | "disputed" | "other";

export type ClaimMeta = {
  group: ClaimGroup;
  key: string;
  evidenceIds: string[];
  evidenceKeys: string[];
  reviews: Review[];
  verifiedVersion: number | null;
  raw: Record<string, unknown>;
};

export type CaseRunSource = {
  runId: string;
  dossierId: string;
  question: string;
  state: SwarmRunState;
  mode: Research.Mode | null;
  contract: SwarmContract | null;
  driverVersion: number;
  planVersion: number;
  round: number;
  limits: { rounds: number; minutes: number };
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string | null;
  live: boolean;
  published: boolean;
  fusable: boolean;
  legacy: boolean;
  deliveryVersion: number;
  contentHash: string;
  report: SwarmReport | null;
  contractResult: ContractResult | null;
  narrative: string | null;
  frozen: Record<string, unknown> | null;
  claims: Claim[];
  claimMeta: Record<string, ClaimMeta>;
  evidence: Evidence[];
  reviews: Review[];
  packItems: EvidencePackItem[];
  source: Research.Source;
};

export type LabIterationRecord = {
  iteration: number;
  parentIteration: number | null;
  hypothesis: string;
  codeDiff: string;
  stdout: string;
  stderr: string;
  metric: number | null;
  decision: "baseline" | "kept" | "reverted" | "error";
  snapshotHash: string | null;
  durationMs: number;
  errorCode: string | null;
  createdAt: string;
};

export type CaseLabSource = {
  labRunId: string;
  dossierId: string;
  goal: string;
  metricName: string;
  direction: "max" | "min";
  evalCommand: string[];
  budgetCny: number;
  maxIterations: number;
  maxSeconds: number;
  timeoutSeconds: number;
  seedRefs: unknown[];
  seedHash: string | null;
  autoFuseMaster: boolean;
  fuseRequested: boolean;
  state: "queued" | "running" | "cancelling" | "completed" | "cancelled" | "failed";
  bestIteration: number | null;
  bestMetric: number | null;
  conclusion: string | null;
  errorCode: string | null;
  generation: string;
  createdAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  iterations: LabIterationRecord[];
  baseline: LabIterationRecord | null;
  best: LabIterationRecord | null;
  authorized: boolean;
  key: string;
  source: Research.Source;
};

export type CaseSources = {
  account: string;
  rootDossierId: string;
  memberDossierIds: string[];
  runs: CaseRunSource[];
  labs: CaseLabSource[];
  composite: {
    rootDossierId: string;
    memberDossierIds: string[];
    runs: CaseRunSource[];
    labs: CaseLabSource[];
  };
  swarm: CaseRunSource[];
  sources: Research.Source[];
  fusableRuns: CaseRunSource[];
  fusableLabs: CaseLabSource[];
  claims: Claim[];
  evidence: Evidence[];
  reviews: Review[];
  packItems: EvidencePackItem[];
};

function parseMaybeObject(value: unknown): Record<string, unknown> | null {
  return parseJsonObject(value);
}

function parseReport(value: unknown): SwarmReport | null {
  return parseJsonObject(value) as unknown as SwarmReport | null;
}

function parseContract(value: unknown): SwarmContract | null {
  const object = parseJsonObject(value);
  return object && object.version === 2 ? (object as unknown as SwarmContract) : null;
}

function parseContractResult(value: unknown): ContractResult | null {
  const object = parseJsonObject(value);
  return object && typeof object === "object" ? (object as unknown as ContractResult) : null;
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

function bindingsOf(contractResult: ContractResult | null): ContractResult["bindings"] {
  return Array.isArray(contractResult?.bindings) ? contractResult!.bindings : [];
}

/** 分类结论：冲突或无有效 verify 的只进争议区，不当作已核实事实。 */
export function classifyCaseClaim(
  claim: Claim,
  raw: Record<string, unknown> | null,
  report: SwarmReport | null,
  reviews: Review[],
  contractResult: ContractResult | null,
): ClaimGroup {
  const reportVerified = new Set(stringsOf(report?.verified));
  const reportDisputed = new Set(stringsOf(report?.disputed));
  const bindings = bindingsOf(contractResult);
  const ownReviews = reviews.filter(
    (review) => review.claimId === claim.id && review.claimVersion === claim.version,
  );
  const verifiedVersion = raw?.verified_version;
  const verifiedVersionMatches =
    verifiedVersion !== null &&
    verifiedVersion !== undefined &&
    Number(verifiedVersion) === claim.version;
  const hasVerifyReview = ownReviews.some(
    (review) => review.kind === "verify" && review.verdict === "verified",
  );
  const hasUpheldRefute = ownReviews.some(
    (review) => review.kind === "refute" && review.verdict === "upheld",
  );
  const hasConflictOutcome = ownReviews.some(
    (review) =>
      review.outcome === "conflicting" ||
      review.outcome === "open" ||
      review.outcome === "challenged",
  );
  const mentionsConflict = reviews.some(
    (review) =>
      Array.isArray(review.conflictRefs) &&
      review.conflictRefs.some((ref) => String(ref) === claim.id),
  );
  const bindingConflict = bindings.some(
    (binding) =>
      String(binding.claimId ?? "") === claim.id &&
      (binding.claimVersion === undefined ||
        binding.claimVersion === null ||
        Number(binding.claimVersion) === claim.version) &&
      binding.status === "conflicting",
  );
  const conflict =
    claim.status === "disputed" ||
    claim.status === "falsified" ||
    reportDisputed.has(claim.id) ||
    bindingConflict ||
    hasUpheldRefute ||
    hasConflictOutcome ||
    mentionsConflict ||
    ownReviews.some(
      (review) =>
        Array.isArray(review.conflictRefs) && review.conflictRefs.length > 0,
    );
  if (conflict) return "disputed";
  const validVerify =
    reportVerified.has(claim.id) ||
    verifiedVersionMatches ||
    hasVerifyReview;
  if (claim.status === "verified" && validVerify) return "verified";
  return "other";
}

function normalizeSwarmState(value: unknown): SwarmRunState {
  return String(value ?? "clarifying") as SwarmRunState;
}

function isV2Run(driverVersion: unknown, contract: SwarmContract | null): boolean {
  return Number(driverVersion ?? 0) >= 2 && Number(contract?.version) === 2;
}

function parseLabIteration(row: Record<string, unknown>): LabIterationRecord {
  return {
    iteration: Number(row.iteration ?? 0),
    parentIteration:
      row.parent_iteration === null || row.parent_iteration === undefined
        ? null
        : Number(row.parent_iteration),
    hypothesis: String(row.hypothesis ?? ""),
    codeDiff: String(row.code_diff ?? ""),
    stdout: String(row.stdout ?? ""),
    stderr: String(row.stderr ?? ""),
    metric:
      row.metric === null || row.metric === undefined ? null : Number(row.metric),
    decision: String(row.decision ?? "error") as LabIterationRecord["decision"],
    snapshotHash:
      row.snapshot_hash === null || row.snapshot_hash === undefined
        ? null
        : String(row.snapshot_hash),
    durationMs: Number(row.duration_ms ?? 0),
    errorCode:
      row.error_code === null || row.error_code === undefined
        ? null
        : String(row.error_code),
    createdAt: isoOf(row.created_at) ?? new Date(0).toISOString(),
  };
}

export function labIterationKey(labRunId: string, iteration: number): string {
  return sourceKeyOf(labRunId, 0, "lab", labRunId, Number(iteration) || 0);
}

export function claimKeyOf(runId: string, deliveryVersion: number, claim: Claim): string {
  return sourceKeyOf(runId, deliveryVersion, "claim", claim.id, claim.version);
}

export function evidenceKeyOf(
  runId: string,
  deliveryVersion: number,
  evidenceId: string,
): string {
  return sourceKeyOf(runId, deliveryVersion, "evidence", evidenceId, 0);
}

export function packKeyOfSource(
  runId: string,
  deliveryVersion: number,
  itemId: string,
): string {
  return sourceKeyOf(runId, deliveryVersion, "pack", itemId, 0);
}

function normalizePackItems(rawFrozen: Record<string, unknown> | null): EvidencePackItem[] {
  const manifest = parseJsonObject(rawFrozen?.manifest);
  const items = Array.isArray(manifest?.items) ? manifest!.items : [];
  const out: EvidencePackItem[] = [];
  for (const raw of items) {
    const item = parseJsonObject(raw);
    if (!item || typeof item.itemId !== "string" || !item.itemId) continue;
    out.push(item as unknown as EvidencePackItem);
  }
  return out;
}

export type LoadCaseSourcesOptions = {
  includeAllRuns?: boolean;
  runId?: string;
  deliveryVersion?: number;
  includeAllLabs?: boolean;
  /** 兼容别名。 */
  allRuns?: boolean;
};

/**
 * 统一读取器：根 + 未删别名下所有已完成发布 Swarm runs 的
 * narrative / contract_result / claims / evidence / reviews / packItems，
 * 以及已授权融合的 completed Lab runs。
 *
 * 默认只含可融来源（published v2 / 旧 v0 终态 / 已授权 completed Lab）；
 * 资料库传 includeAllRuns=true 时列出全部 run（未冻结标 live）。
 */
export async function loadCaseSources(
  dbOrClient: DbOrClient,
  account: string,
  rootDossierId: string,
  options: LoadCaseSourcesOptions = {},
): Promise<CaseSources> {
  const includeAllRuns = Boolean(options.includeAllRuns ?? options.allRuns);
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, rootDossierId);
      const memberDossierIds = resolved.memberDossierIds;
      const params: unknown[] = [account, memberDossierIds];
      let runFilter = "";
      if (options.runId) {
        params.push(options.runId);
        runFilter = ` and sr.run_id=$${params.length}::uuid`;
      }
      const runRows = (
        await client.query(
          `select sr.run_id, sr.dossier_id, sr.question, sr.state, sr.narrative,
                  sr.contract, sr.driver_version, sr.plan_version, sr.round,
                  sr.limit_rounds, sr.limit_minutes, sr.state_reason, sr.end_reason,
                  sr.started_at, sr.ended_at, sr.created_at, sr.delegation,
                  sr.contract_revision, sr.barrier_crossed_at, sr.finish_reason,
                  sr.finish_deadline
             from swarm_run sr
            where sr.account_id=$1 and sr.dossier_id = any($2::uuid[])${runFilter}
            order by coalesce(sr.ended_at, sr.created_at) asc, sr.run_id asc`,
          params,
        )
      ).rows as Array<Record<string, any>>;

      const runIds = runRows.map((row) => String(row.run_id));
      const deliveryRows = runIds.length
        ? (
            await client.query(
              `select version, freeze_seq, report, contract_result, content_hash, frozen,
                      pack_key, junk_key, archive_state, published_at, created_at, master_notified
                 from swarm_delivery
                where account_id=$1 and run_id = any($2::uuid[])
                order by run_id asc, version desc`,
              [account, runIds],
            )
          ).rows as Array<Record<string, any>>
        : [];
      const deliveriesByRun = new Map<string, Array<Record<string, any>>>();
      for (const row of deliveryRows) {
        const key = String(row.run_id ?? "");
        // swarm_delivery 的查询已按 run_id 分组，但防止额外列缺失时也不丢行。
        if (!key) continue;
      }
      // 上面的 select 没有显式带 run_id；重新按行补充（真实表有 run_id，但因为
      // select 列表未写，pg 不会返回该列）。改由第二次查询按 run_id 精确装载。
      void deliveriesByRun;
      const deliveryList: Array<Record<string, any>> = [];
      if (runIds.length) {
        const rows = (
          await client.query(
            `select run_id, version, freeze_seq, report, contract_result, content_hash, frozen,
                    pack_key, junk_key, archive_state, published_at, created_at, master_notified
               from swarm_delivery
              where account_id=$1 and run_id = any($2::uuid[])
              order by run_id asc, version desc`,
            [account, runIds],
          )
        ).rows as Array<Record<string, any>>;
        deliveryList.push(...rows);
        for (const row of rows) {
          const key = String(row.run_id);
          const list = deliveriesByRun.get(key) ?? [];
          list.push(row);
          deliveriesByRun.set(key, list);
        }
      }
      void deliveryRows;

      const includeAllLab =
        includeAllRuns || Boolean(options.includeAllLabs);
      const labRows = (
        await client.query(
          includeAllLab
            ? `select * from research_auto_lab_run
                where account_id=$1 and dossier_id = any($2::uuid[])
                order by created_at asc, lab_run_id asc`
            : `select * from research_auto_lab_run
                where account_id=$1 and dossier_id = any($2::uuid[])
                  and state='completed' and (auto_fuse_master or fuse_requested)
                order by created_at asc, lab_run_id asc`,
          [account, memberDossierIds],
        )
      ).rows as Array<Record<string, any>>;

      const labs: CaseLabSource[] = [];
      for (const row of labRows) {
        const labRunId = String(row.lab_run_id);
        const iterationRows = (
          await client.query(
            `select * from research_auto_lab_iteration
              where account_id=$1 and lab_run_id=$2
              order by iteration asc`,
            [account, labRunId],
          )
        ).rows as Array<Record<string, any>>;
        const iterations = iterationRows.map(parseLabIteration);
        const bestIteration =
          row.best_iteration === null || row.best_iteration === undefined
            ? null
            : Number(row.best_iteration);
        const best =
          bestIteration === null
            ? null
            : iterations.find((entry) => entry.iteration === bestIteration) ?? null;
        const baseline = iterations.find((entry) => entry.iteration === 0) ?? null;
        const hash =
          best?.snapshotHash ??
          sha256Hex(
            canonicalJson({
              goal: String(row.goal ?? ""),
              metricName: String(row.metric_name ?? ""),
              direction: String(row.direction ?? "max"),
              seedHash: row.seed_hash ?? null,
              conclusion: row.conclusion ?? null,
              bestIteration,
              bestMetric: row.best_metric ?? null,
            }),
          );
        const authorized =
          String(row.state) === "completed" &&
          (row.auto_fuse_master === true || row.fuse_requested === true);
        labs.push({
          labRunId,
          dossierId: String(row.dossier_id),
          goal: String(row.goal ?? ""),
          metricName: String(row.metric_name ?? ""),
          direction: row.direction === "min" ? "min" : "max",
          evalCommand: Array.isArray(row.eval_command)
            ? row.eval_command.map(String)
            : parseJsonArray(row.eval_command).map(String),
          budgetCny: Number(row.budget_cny ?? 0),
          maxIterations: Number(row.max_iterations ?? 1),
          maxSeconds: Number(row.max_seconds ?? 10),
          timeoutSeconds: Number(row.timeout_seconds ?? 1),
          seedRefs: Array.isArray(row.seed_refs)
            ? row.seed_refs
            : parseJsonArray(row.seed_refs),
          seedHash: row.seed_hash === null || row.seed_hash === undefined ? null : String(row.seed_hash),
          autoFuseMaster: Boolean(row.auto_fuse_master),
          fuseRequested: Boolean(row.fuse_requested),
          state: String(row.state) as CaseLabSource["state"],
          bestIteration,
          bestMetric:
            row.best_metric === null || row.best_metric === undefined
              ? null
              : Number(row.best_metric),
          conclusion:
            row.conclusion === null || row.conclusion === undefined
              ? null
              : String(row.conclusion),
          errorCode:
            row.error_code === null || row.error_code === undefined
              ? null
              : String(row.error_code),
          generation: String(row.generation ?? "0"),
          createdAt: isoOf(row.created_at),
          startedAt: isoOf(row.started_at),
          endedAt: isoOf(row.ended_at),
          iterations,
          baseline,
          best,
          authorized,
          key: labIterationKey(labRunId, bestIteration ?? 0),
          source: {
            kind: "lab",
            runId: labRunId,
            version: bestIteration ?? 0,
            hash,
          },
        });
      }

      const runs: CaseRunSource[] = [];
      for (const row of runRows) {
        const runId = String(row.run_id);
        const dossierId = String(row.dossier_id);
        const state = normalizeSwarmState(row.state);
        const contract = parseContract(row.contract);
        const driverVersion = Number(row.driver_version ?? 0);
        const v2 = isV2Run(driverVersion, contract);
        const legacy = !v2;
        const deliveries = deliveriesByRun.get(runId) ?? [];
        let chosen: Record<string, any> | null = null;
        if (options.deliveryVersion !== undefined && options.runId === runId) {
          chosen =
            deliveries.find(
              (delivery) => Number(delivery.version) === Number(options.deliveryVersion),
            ) ?? null;
          if (!chosen) continue;
        } else {
          chosen =
            deliveries
              .filter((delivery) => String(delivery.archive_state) === "published")
              .sort((a, b) => Number(b.version) - Number(a.version))[0] ?? null;
        }
        const published = chosen
          ? String(chosen.archive_state) === "published"
          : false;
        const terminal = ["done", "partial", "unresolved"].includes(state);
        if (options.deliveryVersion !== undefined && options.runId === runId) {
          // 精确历史版本（资料库精确 key）：保持选中版本，不因不是最高版被筛掉。
        } else if (options.includeAllRuns || includeAllRuns) {
          // 全部 run 都列出。
        } else {
          if (!terminal) continue;
          if (!published && v2) continue;
          if (!published && !legacy) continue;
        }
        const deliveryVersion = published && chosen ? Number(chosen.version) : 0;
        const frozen = published && chosen ? parseMaybeObject(chosen.frozen) : null;
        const reportFromDelivery =
          published && chosen ? parseReport(chosen.report) : null;
        const contractResultFromDelivery =
          published && chosen ? parseContractResult(chosen.contract_result) : null;
        let contentHash =
          published && chosen
            ? String(chosen.content_hash || "")
            : "";
        if (!contentHash)
          contentHash = sha256Hex(
            canonicalJson({
              question: String(row.question ?? ""),
              state,
              narrative: row.narrative ?? null,
            }),
          );

        // 证据 / 结论 / 审查：发布版按 frozen.claims + reviewIds 精确联结；
        // 未冻结（live / 旧 v0）用当前黑板最新版本。
        const allEvidence = await loadEvidence(client, account, runId);
        const evidenceById = new Map(allEvidence.map((entry) => [entry.id, entry]));
        const rawClaimRows = (
          await client.query(
            `select * from swarm_claim
              where account_id=$1 and run_id=$2
              order by id asc, version asc`,
            [account, runId],
          )
        ).rows as Array<Record<string, any>>;
        const linkRows = (
          await client.query(
            `select claim_id, claim_version, evidence_id
               from swarm_claim_evidence
              where account_id=$1 and run_id=$2
              order by claim_id asc, claim_version asc, evidence_id asc`,
            [account, runId],
          )
        ).rows as Array<{ claim_id: string; claim_version: number; evidence_id: string }>;
        const linkMap = new Map<string, string[]>();
        for (const link of linkRows) {
          const key = `${String(link.claim_id)}:${Number(link.claim_version)}`;
          const list = linkMap.get(key) ?? [];
          list.push(String(link.evidence_id));
          linkMap.set(key, list);
        }
        const frozenClaimsArray =
          frozen && Array.isArray(frozen.claims) ? (frozen.claims as unknown[]) : null;
        let selectedClaimRows: Array<Record<string, any>> = [];
        if (frozenClaimsArray) {
          const pairs = new Set(
            frozenClaimsArray
              .map(parseJsonObject)
              .filter((entry): entry is Record<string, unknown> => Boolean(entry))
              .map((entry) => `${String(entry.id)}:${Number(entry.version)}`),
          );
          selectedClaimRows = rawClaimRows.filter((claim) =>
            pairs.has(`${String(claim.id)}:${Number(claim.version)}`),
          );
        } else {
          const latest = new Map<string, Record<string, any>>();
          for (const claim of rawClaimRows) latest.set(String(claim.id), claim);
          selectedClaimRows = [...latest.values()];
        }

        const allReviewRows = (
          await client.query(
            `select * from swarm_review
              where account_id=$1 and run_id=$2
              order by created_at asc, id asc`,
            [account, runId],
          )
        ).rows as Array<Record<string, any>>;
        let selectedReviewRows = allReviewRows;
        if (frozen && Array.isArray(frozen.reviewIds)) {
          const ids = new Set((frozen.reviewIds as unknown[]).map(String));
          selectedReviewRows = allReviewRows.filter((review) => ids.has(String(review.id)));
        }
        const reviews = selectedReviewRows.map((review) =>
          reviewRow(review as Record<string, unknown>),
        );
        const packItems = normalizePackItems(frozen);
        const claimRowsForRecords = selectedClaimRows;
        const claimMeta: Record<string, ClaimMeta> = {};
        const claims: Claim[] = [];
        for (const raw of claimRowsForRecords) {
          const claim = claimRow(raw as Record<string, unknown>);
          const pairKey = `${claim.id}:${claim.version}`;
          const evidenceIds = linkMap.get(pairKey) ?? [];
          claim.evidenceIds = [...evidenceIds];
          const ownReviews = reviews.filter(
            (review) =>
              review.claimId === claim.id && review.claimVersion === claim.version,
          );
          claim.reviews = ownReviews.map((review) => review.id);
          const group = classifyCaseClaim(
            claim,
            raw as Record<string, unknown>,
            reportFromDelivery,
            reviews,
            contractResultFromDelivery,
          );
          const meta: ClaimMeta = {
            group,
            key: claimKeyOf(runId, deliveryVersion, claim),
            evidenceIds: [...evidenceIds],
            evidenceKeys: evidenceIds.map((id) => evidenceKeyOf(runId, deliveryVersion, id)),
            reviews: ownReviews,
            verifiedVersion:
              raw.verified_version === null || raw.verified_version === undefined
                ? null
                : Number(raw.verified_version),
            raw: raw as Record<string, unknown>,
          };
          claimMeta[claim.id] = meta;
          claims.push(claim);
        }

        let report = reportFromDelivery;
        let narrative = report?.narrative ?? null;
        if (!published) {
          narrative = row.narrative ?? null;
          try {
            report = await buildReport(client, {
              account,
              runId,
              version: Number(row.plan_version ?? 1) || 1,
              stateReason: row.state_reason ?? null,
              runState: state,
              limits: { rounds: Number(row.limit_rounds ?? 4), minutes: Number(row.limit_minutes ?? 30) },
              used: { rounds: Number(row.round ?? 0), activeMs: 0 },
              narrative,
            });
          } catch {
            const eventRow = (
              await client.query(
                `select data from swarm_event
                  where account_id=$1 and run_id=$2 and type='report'
                  order by seq desc limit 1`,
                [account, runId],
              )
            ).rows[0] as { data?: unknown } | undefined;
            report = parseReport(eventRow?.data);
          }
          narrative = report?.narrative ?? narrative;
        }
        if (!published) {
          // 旧 v0 / live 源的内容摘要标识；不含上一层内容摘要。
          contentHash = sha256Hex(
            canonicalJson({
              question: String(row.question ?? ""),
              state,
              claims: claims.map((claim) => ({
                id: claim.id,
                version: claim.version,
                text: claim.text,
                status: claim.status,
                conditions: claim.conditions,
              })),
              evidence: allEvidence.map((entry) => ({
                id: entry.id,
                source: entry.source,
                locator: entry.locator,
              })),
              reviews: reviews.map((review) => ({
                id: review.id,
                claimId: review.claimId,
                claimVersion: review.claimVersion,
                verdict: review.verdict,
              })),
              report,
            }),
          );
        }
        const fusable = terminal && (published || legacy);
        const modeRaw = contract?.mode;
        const mode =
          modeRaw === "discovery" || modeRaw === "audit" || modeRaw === "supplement"
            ? (modeRaw as Research.Mode)
            : null;
        const source: Research.Source = {
          kind: "swarm",
          runId,
          version: deliveryVersion,
          hash: contentHash,
        };
        runs.push({
          runId,
          dossierId,
          question: String(row.question ?? ""),
          state,
          mode,
          contract,
          driverVersion,
          planVersion: Number(row.plan_version ?? 0),
          round: Number(row.round ?? 0),
          limits: {
            rounds: Number(row.limit_rounds ?? 4),
            minutes: Number(row.limit_minutes ?? 30),
          },
          startedAt: isoOf(row.started_at),
          endedAt: isoOf(row.ended_at),
          createdAt: isoOf(row.created_at),
          live: !published,
          published,
          fusable,
          legacy,
          deliveryVersion,
          contentHash,
          report,
          contractResult: contractResultFromDelivery,
          narrative,
          frozen,
          claims,
          claimMeta,
          evidence: allEvidence,
          reviews,
          packItems,
          source,
        });
      }

      const fusableRuns = runs.filter((run) => run.fusable);
      const fusableLabs = labs.filter(
        (lab) => lab.state === "completed" && lab.authorized,
      );
      const sourceList: Research.Source[] = [
        ...fusableRuns.map((run) => run.source),
        ...fusableLabs.map((lab) => lab.source),
      ];
      const result: CaseSources = {
        account,
        rootDossierId: resolved.rootDossierId,
        memberDossierIds,
        runs,
        labs,
        composite: {
          rootDossierId: resolved.rootDossierId,
          memberDossierIds,
          runs,
          labs,
        },
        swarm: runs,
        sources: sourceList,
        fusableRuns,
        fusableLabs,
        claims: runs.flatMap((run) => run.claims),
        evidence: runs.flatMap((run) => run.evidence),
        reviews: runs.flatMap((run) => run.reviews),
        packItems: runs.flatMap((run) => run.packItems),
      };
      return result;
    },
    { snapshot: true },
  );
}

function plainText(value: unknown): string {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\[\^[A-Za-z0-9_-]+\]/g, "")
    .trim();
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function bigramScore(heading: string, text: string): number {
  const h = heading.replace(/\s+/g, "");
  const t = text.replace(/\s+/g, "");
  if (!h || !t) return 0;
  let score = 0;
  if (h.length >= 2) {
    for (let index = 0; index <= h.length - 2; index += 1) {
      const gram = h.slice(index, index + 2);
      if (t.includes(gram)) score += 2;
    }
  }
  for (const ch of new Set(h)) {
    if (/[\u4e00-\u9fff]/.test(ch) && t.includes(ch)) score += 1;
  }
  return score;
}

// ── 来源登记表：引用键、正文可引用状态、标签与可追溯文本 ──────────────

export type RegistryEntry = {
  key: string;
  kind: "claim" | "evidence" | "pack" | "lab";
  group?: ClaimGroup;
  bodyAllowed: boolean;
  label: string;
  text: string;
};

export type SourceRegistry = {
  entries: Map<string, RegistryEntry>;
  keys: string[];
  labels: Record<string, string>;
};

function jsonBrief(value: unknown, limit: number): string {
  try {
    return JSON.stringify(value ?? null).slice(0, limit);
  } catch {
    return "";
  }
}

export function buildSourceRegistry(sources: CaseSources): SourceRegistry {
  const entries = new Map<string, RegistryEntry>();
  const add = (entry: RegistryEntry) => {
    if (!entry.key || entries.has(entry.key)) return;
    entries.set(entry.key, entry);
  };
  for (const run of sources.fusableRuns) {
    const evidenceById = new Map(run.evidence.map((entry) => [entry.id, entry]));
    const linking = new Map<string, Claim[]>();
    for (const claim of run.claims) {
      const meta = run.claimMeta[claim.id];
      if (!meta) continue;
      for (const evId of meta.evidenceIds) {
        const list = linking.get(evId) ?? [];
        list.push(claim);
        linking.set(evId, list);
      }
    }
    for (const claim of run.claims) {
      const meta = run.claimMeta[claim.id];
      if (!meta) continue;
      const linkedEvidenceText = meta.evidenceIds
        .map((id) => evidenceById.get(id))
        .filter((entry): entry is Evidence => Boolean(entry))
        .map((entry) => {
          const loc = entry.locator ?? null;
          return [
            entry.source?.title,
            entry.source?.ref,
            loc?.section,
            loc?.lines,
            loc?.quote,
          ]
            .filter(Boolean)
            .join(" ");
        })
        .join("\n");
      const claimBody = [
        claim.text,
        claim.conditions.length ? `适用条件：${claim.conditions.join("；")}` : "",
        claim.scope ? `范围：${claim.scope}` : "",
        claim.statusReason ? `说明：${claim.statusReason}` : "",
        linkedEvidenceText,
      ]
        .filter(Boolean)
        .join("\n");
      add({
        key: meta.key,
        kind: "claim",
        group: meta.group,
        bodyAllowed: meta.group === "verified",
        label: `结论：${plainText(claim.text).slice(0, 120)}`,
        text: claimBody,
      });
    }
    for (const evidence of run.evidence) {
      const key = evidenceKeyOf(run.runId, run.deliveryVersion, evidence.id);
      const linkedClaims = linking.get(evidence.id) ?? [];
      const onlyDisputed =
        linkedClaims.length > 0 &&
        linkedClaims.every(
          (claim) => run.claimMeta[claim.id]?.group !== "verified",
        );
      const loc = evidence.locator ?? null;
      add({
        key,
        kind: "evidence",
        bodyAllowed: !onlyDisputed,
        label: `证据：${plainText(evidence.source?.title ?? evidence.source?.ref ?? "来源")}${
          loc?.section ? `（${plainText(loc.section).slice(0, 60)}）` : ""
        }`.slice(0, 160),
        text: [
          evidence.source?.title,
          evidence.source?.ref,
          evidence.source?.version,
          loc?.page !== undefined ? String(loc.page) : "",
          loc?.section,
          loc?.lines,
          loc?.quote,
          evidence.how,
          evidence.sourceCriterion,
        ]
          .filter(Boolean)
          .join("\n"),
      });
    }
    for (const item of run.packItems) {
      const key = packKeyOfSource(run.runId, run.deliveryVersion, item.itemId);
      add({
        key,
        kind: "pack",
        bodyAllowed: true,
        label: `原件：${plainText(
          (item as unknown as Record<string, unknown>).title ??
            item.sourceUrl ??
            item.finalUrl ??
            item.kind,
        ).slice(0, 120)}`.slice(0, 160),
        text: [
          String(item.kind ?? ""),
          String(item.tag ?? ""),
          String(item.sourceUrl ?? ""),
          String(item.finalUrl ?? ""),
          String(item.landingUrl ?? ""),
          String(item.sha256 ?? ""),
          jsonBrief(item.measurements, 1200),
        ]
          .filter(Boolean)
          .join("\n"),
      });
    }
  }
  for (const lab of sources.fusableLabs) {
    if (lab.state !== "completed" || !lab.authorized) continue;
    const key = lab.key;
    const seedText =
      lab.seedHash ??
      (lab.seedRefs.length ? jsonBrief(lab.seedRefs, 200) : "未记录");
    add({
      key,
      kind: "lab",
      bodyAllowed: true,
      label: `实验：${plainText(lab.goal).slice(0, 80)}（${plainText(lab.metricName)} 第${
        lab.bestIteration ?? 0
      }轮）`.slice(0, 160),
      text: [
        lab.goal,
        `指标 ${lab.metricName}（${lab.direction}）`,
        `基线 ${lab.baseline?.metric ?? "无"} → 最佳 ${lab.bestMetric ?? "无"}（第 ${
          lab.bestIteration ?? 0
        } 轮）`,
        `种子 ${seedText}`,
        lab.best?.hypothesis,
        lab.conclusion,
        lab.best?.codeDiff?.slice(0, 800),
        lab.best?.stdout?.slice(0, 400),
        lab.best?.stderr?.slice(0, 400),
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }
  const keys = [...entries.keys()];
  const labels: Record<string, string> = {};
  for (const [key, entry] of entries) labels[key] = entry.label;
  return { entries, keys, labels };
}

function normalizeGapText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

type RawGap = {
  id?: string;
  kind: "dispute" | "unknown";
  text: string;
  sourceKeys: string[];
};

type ResolvedSupplementTarget = {
  runId: string;
  targetId: string;
  label: string;
  gapText: string;
  sourceKeys: string[];
};

function supplementResolvedTargets(runs: CaseRunSource[]): {
  targets: ResolvedSupplementTarget[];
} {
  const targets: ResolvedSupplementTarget[] = [];
  for (const run of runs) {
    if (!run.fusable || run.contract?.mode !== "supplement") continue;
    const result = run.contractResult;
    if (!result) continue;
    const bindings = bindingsOf(result);
    const ctx = parseJsonObject(run.contract.context);
    const ctxGap = parseJsonObject(ctx?.gap);
    const ctxGapId = typeof ctxGap?.id === "string" ? ctxGap.id : "";
    const ctxGapText = typeof ctxGap?.text === "string" ? normalizeGapText(ctxGap.text) : "";
    const ctxSourceKeys = stringsOf(ctxGap?.sourceKeys ?? ctx?.sourceKeys);
    for (const target of run.contract.targets ?? []) {
      const relevant = bindings.filter(
        (binding) => String(binding.targetId ?? "") === target.targetId,
      );
      if (!relevant.length) continue;
      const hasConflict = relevant.some((binding) => binding.status === "conflicting");
      const hasVerified = relevant.some((binding) => binding.status === "verified");
      if (hasVerified && !hasConflict) {
        const targetCtx = parseJsonObject(target.context);
        const matchesCtxGap = !ctxGapId || ctxGapId === target.targetId;
        const gapText =
          typeof targetCtx?.text === "string"
            ? normalizeGapText(targetCtx.text)
            : matchesCtxGap
              ? ctxGapText
              : "";
        const sourceKeys = uniqueStrings([
          ...stringsOf(targetCtx?.sourceKeys),
          ...(matchesCtxGap ? ctxSourceKeys : []),
        ]);
        targets.push({
          runId: run.runId,
          targetId: target.targetId,
          label: target.label,
          gapText,
          sourceKeys,
        });
      }
    }
  }
  return { targets };
}

function isResolvedBySupplement(
  gap: { id?: string; text: string; sourceKeys: string[] },
  resolved: ResolvedSupplementTarget[],
): boolean {
  const text = normalizeGapText(gap.text);
  if (!text) return false;
  return resolved.some((target) => {
    if (target.targetId && (gap.id === target.targetId || text.includes(target.targetId)))
      return true;
    if (target.gapText && (text === target.gapText || text.includes(target.gapText) || target.gapText.includes(text)))
      return true;
    if (target.label && text.includes(normalizeGapText(target.label)))
      return true;
    if (
      target.sourceKeys.length > 0 &&
      gap.sourceKeys.some((key) => target.sourceKeys.includes(key))
    )
      return true;
    return false;
  });
}

function previousGapsOf(previousMaster: Research.Master | null): RawGap[] {
  if (!previousMaster) return [];
  const gaps = Array.isArray(previousMaster.disputesAndUnknowns)
    ? previousMaster.disputesAndUnknowns
    : [];
  return gaps.map((gap) => ({
    kind: gap.kind === "dispute" ? "dispute" : "unknown",
    text: String(gap.text ?? ""),
    sourceKeys: Array.isArray(gap.sourceKeys) ? gap.sourceKeys.map(String) : [],
  }));
}

/**
 * 强制并入的争议与未知边界：未解决 gaps、schemaErrors、disputed、unverified、
 * limits、审查冲突、Lab 局限，以及上一版未被「补洞明确绑定」解决的缺口。
 */
export function collectForcedGaps(
  sources: CaseSources,
  previousMaster: Research.Master | null = null,
): RawGap[] {
  const out = new Map<string, RawGap>();
  const add = (kind: "dispute" | "unknown", text: string, sourceKeys: string[] = []) => {
    const cleaned = normalizeGapText(text);
    if (!cleaned) return;
    const dedupeKey = `${kind}:${cleaned}`;
    const existing = out.get(dedupeKey);
    if (existing) {
      existing.sourceKeys = uniqueStrings([...existing.sourceKeys, ...sourceKeys]);
      return;
    }
    out.set(dedupeKey, {
      kind,
      text: cleaned.slice(0, 800),
      sourceKeys: uniqueStrings(sourceKeys),
    });
  };
  for (const run of sources.fusableRuns) {
    const report = run.report;
    const result = run.contractResult;
    const reportDisputed = new Set(stringsOf(report?.disputed));
    const reportUnverified = new Set(stringsOf(report?.unverified));
    for (const limit of stringsOf(report?.limits)) add("unknown", `局限：${limit}`);
    for (const claim of run.claims) {
      const meta = run.claimMeta[claim.id];
      const keys = meta ? [meta.key, ...meta.evidenceKeys] : [];
      if (meta?.group === "disputed" || reportDisputed.has(claim.id)) {
        const conflictClaims: Claim[] = [];
        for (const review of meta?.reviews ?? []) {
          for (const ref of review.conflictRefs ?? []) {
            const other = run.claims.find((candidate) => candidate.id === String(ref));
            if (other && !conflictClaims.some((entry) => entry.id === other.id))
              conflictClaims.push(other);
          }
        }
        const sides = [claim, ...conflictClaims].map((side) => {
          const parts = [plainText(side.text)];
          if (side.conditions?.length)
            parts.push(`适用条件：${side.conditions.join("；")}`);
          if (side.scope) parts.push(`范围：${side.scope}`);
          return parts.join("｜");
        });
        add(
          "dispute",
          `争议：${uniqueStrings(sides).join(" / ")}`,
          [
            ...keys,
            ...conflictClaims.flatMap((side) => {
              const otherMeta = run.claimMeta[side.id];
              return otherMeta ? [otherMeta.key] : [];
            }),
          ],
        );
      } else if (meta?.group === "other") {
        if (claim.negative) {
          const negative = claim.negative;
          add(
            "unknown",
            `负结果（未核实）：${plainText(claim.text)}｜找过：${plainText(
              negative.searched ?? "",
            )}｜范围：${plainText(negative.scope ?? "")}｜没找到：${plainText(
              negative.notFound ?? "",
            )}`,
            keys,
          );
        } else if (reportUnverified.has(claim.id) || claim.status !== "verified") {
          add("unknown", `未核实：${plainText(claim.text)}`, keys);
        }
      }
      for (const review of meta?.reviews ?? []) {
        const conflictReview =
          (review.kind === "refute" && review.verdict === "upheld") ||
          review.outcome === "conflicting" ||
          review.outcome === "open" ||
          review.outcome === "challenged" ||
          (Array.isArray(review.conflictRefs) && review.conflictRefs.length > 0);
        if (conflictReview)
          add(
            "dispute",
            `审查分歧：${plainText(review.reason)}（${review.kind}/${review.verdict}）`,
            meta ? [meta.key] : [],
          );
      }
    }
    for (const schemaError of stringsOf(result?.schemaErrors))
      add("unknown", `交付校验错误：${schemaError}`);
    for (const cell of Array.isArray(result?.gaps) ? result!.gaps : []) {
      const stateValue = String((cell as { state?: unknown }).state ?? "");
      if (stateValue === "met") continue;
      const targetId = (cell as { targetId?: unknown }).targetId;
      const dimensionId = String((cell as { dimensionId?: unknown }).dimensionId ?? "");
      const reasons = stringsOf((cell as { reasons?: unknown }).reasons);
      add(
        stateValue === "conflicting" ? "dispute" : "unknown",
        `未解决缺口：${targetId ? String(targetId) : "全局"} / ${dimensionId}${
          reasons.length ? `（${reasons.join("；")}）` : ""
        }`,
      );
    }
    for (const binding of bindingsOf(result)) {
      if (binding.status === "conflicting") {
        const claim = run.claims.find(
          (candidate) => candidate.id === String(binding.claimId ?? ""),
        );
        if (!claim)
          add(
            "dispute",
            `绑定冲突：${String(binding.pointer ?? "")}（目标 ${
              binding.targetId ? String(binding.targetId) : "全局"
            }）`,
          );
      }
    }
    if (
      run.legacy &&
      run.claims.length === 0 &&
      run.evidence.length === 0 &&
      run.packItems.length === 0
    ) {
      add(
        "unknown",
        `${plainText(run.question).slice(0, 80)}：该旧精读材料作为核查材料，不提供已核实外部事实。`,
      );
    }
  }
  for (const lab of sources.fusableLabs) {
    if (lab.state !== "completed" || !lab.authorized) continue;
    add(
      "unknown",
      `实验仅适用于目标「${plainText(lab.goal).slice(0, 60)}」与指标 ${plainText(
        lab.metricName,
      )} 的基准，不宣称泛化（第 ${lab.bestIteration ?? 0} 轮，${lab.direction}）。`,
      [lab.key],
    );
  }
  const resolved = supplementResolvedTargets(sources.fusableRuns).targets;
  for (const gap of previousGapsOf(previousMaster)) {
    const text = normalizeGapText(gap.text);
    if (!text) continue;
    if (isResolvedBySupplement(gap, resolved)) continue;
    add(gap.kind, text, gap.sourceKeys);
  }
  return [...out.values()].filter((gap) => !isResolvedBySupplement(gap, resolved));
}

// ── 确定性兜底模板 ─────────────────────────────────────────────

export type RawParagraph = { text: string; sourceKeys: string[] };
export type RawSection = { heading: string; paragraphs: RawParagraph[] };

function templateSectionHeadings(blueprint: Research.Blueprint | null): string[] {
  const fromBlueprint = Array.isArray(blueprint?.sections)
    ? blueprint!.sections.map((heading) => plainText(heading)).filter(Boolean)
    : [];
  if (fromBlueprint.length) return fromBlueprint;
  return [...DEFAULT_MASTER_SECTIONS];
}

function labComparisonText(lab: CaseLabSource): string {
  const baseline =
    lab.baseline?.metric === null || lab.baseline?.metric === undefined
      ? "无"
      : String(lab.baseline.metric);
  const best = lab.bestMetric === null ? "无" : String(lab.bestMetric);
  const seed =
    lab.seedHash ??
    (lab.seedRefs.length ? jsonBrief(lab.seedRefs, 120) : "未记录");
  const directionText = lab.direction === "max" ? "越大越好" : "越小越好";
  const conclusion = plainText(lab.conclusion ?? "未给出结论");
  return `实验对照：目标「${plainText(lab.goal)}」，指标 ${plainText(
    lab.metricName,
  )}（${directionText}）；基线 ${baseline} → 最佳 ${best}（第 ${
    lab.bestIteration ?? 0
  } 轮）；种子 ${seed}；结论：${conclusion}。`;
}

/** 确定性兜底正文：按蓝图章节匹配维度，未归类放首节；缺材料写「暂无可核实依据」。 */
export function buildDeterministicSections(
  sources: CaseSources,
  blueprint: Research.Blueprint | null,
  registry: SourceRegistry,
): RawSection[] {
  const headings = templateSectionHeadings(blueprint);
  const buckets = headings.map((heading) => ({
    heading,
    paragraphs: [] as RawParagraph[],
  }));
  const assignBucket = (text: string): number => {
    let bestIndex = 0;
    let bestScore = -1;
    for (let index = 0; index < buckets.length; index += 1) {
      const score = bigramScore(buckets[index]!.heading, text);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    return bestIndex;
  };
  for (const run of sources.fusableRuns) {
    for (const claim of run.claims) {
      const meta = run.claimMeta[claim.id];
      if (!meta || meta.group !== "verified") continue;
      const parts = [plainText(claim.text)];
      if (claim.conditions?.length)
        parts.push(`适用条件：${claim.conditions.join("；")}`);
      if (claim.scope) parts.push(`范围：${claim.scope}`);
      const text = parts.filter(Boolean).join(" ");
      if (!text) continue;
      const keys = uniqueStrings(
        [meta.key, ...meta.evidenceKeys].filter((key) => registry.entries.has(key)),
      );
      buckets[assignBucket(text)]!.paragraphs.push({ text, sourceKeys: keys });
    }
  }
  for (const lab of sources.fusableLabs) {
    if (lab.state !== "completed" || !lab.authorized) continue;
    const keys = uniqueStrings(
      [lab.key].filter((key) => registry.entries.has(key)),
    );
    const text = labComparisonText(lab);
    let targetIndex = buckets.findIndex((bucket) => /实验|验证|评估|方法|结论/.test(bucket.heading));
    if (targetIndex < 0) targetIndex = assignBucket(text);
    buckets[targetIndex]!.paragraphs.push({ text, sourceKeys: keys });
  }
  for (const bucket of buckets) {
    if (!bucket.paragraphs.length)
      bucket.paragraphs.push({ text: "暂无可核实依据", sourceKeys: [] });
  }
  return buckets;
}

// ── 序列化：citation 编号、Master structuredData 与 markdown ──────────

export type SerializedMasterContent = {
  title: string;
  formatLabel: string;
  markdown: string;
  structuredData: Research.Master["structuredData"];
  citations: Research.Citation[];
  disputesAndUnknowns: Research.Gap[];
};

/** 将原始任务提示词压缩为报刊/研报风格的精炼标题（10–30 字，剥离「委托：」、英文契约后缀与长指令）。 */
export function sanitizeEditorialTitle(raw: unknown): string {
  let s = plainText(raw);
  if (!s) return "";
  s = s.replace(/^(?:委托|补查缺口|课程群研|研究课题)[：:\s]+/, "").trim();
  s = s.replace(/[（(][a-z][a-z0-9_]*\.[a-z0-9_.-]+[）)]/gi, "").trim();
  const cut = s.search(/(?:[。；;]\s*(?:需覆盖|请覆盖|要求|请重点|并输出|1[)）\.、])|[：:]\s*1[)）\.、]|需覆盖[：:]|请覆盖[：:]|[，,]\s*(?:重点从|重点核|重点查|聚焦于?|优先从?|结合|主要从|并重点|并输出|要求))/);
  if (cut >= 6) s = s.slice(0, cut).trim();
  s = s.replace(/[。；;：:，,\s]+$/, "").trim();
  if (s.length > 36) {
    const clause = s.slice(0, 36).search(/[。；;——]/);
    if (clause >= 10) s = s.slice(0, clause).trim();
    else s = s.slice(0, 34).replace(/[，,、\s]+$/, "").trim() + "…";
  }
  return s;
}

export function serializeMasterContent(input: {
  title: string;
  formatLabel: string;
  rawSections: RawSection[];
  rawGaps: RawGap[];
  registry: SourceRegistry;
  blueprint: Research.Blueprint | null;
  engine: "magpie" | "template";
  restoredFrom?: number;
}): SerializedMasterContent {
  const titles = sanitizeEditorialTitle(input.title) || plainText(input.title).slice(0, 80) || "研究定稿";
  const formatLabel = plainText(input.formatLabel).slice(0, 80) || "调研报告";
  const citations: Research.Citation[] = [];
  const groupToId = new Map<string, string>();
  const citationFor = (keys: string[]): string | null => {
    const ordered = uniqueStrings(
      keys.filter((key) => input.registry.entries.has(key)),
    );
    if (!ordered.length) return null;
    const groupKey = ordered.join("\u0001");
    const existing = groupToId.get(groupKey);
    if (existing) return existing;
    const id = `c${citations.length + 1}`;
    const label = `来源：${ordered
      .map((key) => input.registry.entries.get(key)!.label)
      .join("；")}`.slice(0, 1000);
    citations.push({ id, sourceKeys: ordered, label });
    groupToId.set(groupKey, id);
    return id;
  };

  const sections: Research.Section[] = [];
  input.rawSections.forEach((rawSection, sectionIndex) => {
    const heading = plainText(rawSection.heading) || `第 ${sectionIndex + 1} 节`;
    const sectionId = `s${sectionIndex + 1}`;
    const paragraphs: Research.Section["paragraphs"] = [];
    const rawParagraphs = rawSection.paragraphs.length
      ? rawSection.paragraphs
      : [{ text: "暂无可核实依据", sourceKeys: [] }];
    rawParagraphs.forEach((rawParagraph) => {
      const text = plainText(rawParagraph.text);
      if (!text) return;
      const cid = citationFor(rawParagraph.sourceKeys ?? []);
      paragraphs.push({
        id: `${sectionId}-p${paragraphs.length + 1}`,
        text,
        citationIds: cid ? [cid] : [],
      });
    });
    if (!paragraphs.length) {
      paragraphs.push({
        id: `${sectionId}-p1`,
        text: "暂无可核实依据",
        citationIds: [],
      });
    }
    sections.push({ id: sectionId, heading, paragraphs });
  });

  const seenGapTexts = new Set<string>();
  const gaps: Research.Gap[] = [];
  for (const rawGap of input.rawGaps) {
    const text = plainText(rawGap.text);
    if (!text) continue;
    const normalized = text.replace(/\s+/g, " ");
    if (seenGapTexts.has(normalized)) continue;
    seenGapTexts.add(normalized);
    gaps.push({
      id: `g${gaps.length + 1}`,
      kind: rawGap.kind === "dispute" ? "dispute" : "unknown",
      text: text.slice(0, 800),
      sourceKeys: uniqueStrings(
        (rawGap.sourceKeys ?? []).filter((key) => input.registry.entries.has(key)),
      ),
    });
  }

  const disputesSectionId = `s${sections.length + 1}`;
  const disputeParagraphs: Research.Section["paragraphs"] = [];
  if (gaps.length) {
    for (const gap of gaps) {
      const cid = citationFor(gap.sourceKeys);
      disputeParagraphs.push({
        id: `${disputesSectionId}-p${disputeParagraphs.length + 1}`,
        text: gap.text,
        citationIds: cid ? [cid] : [],
      });
    }
  } else {
    disputeParagraphs.push({
      id: `${disputesSectionId}-p1`,
      text: "暂未发现尚存争议或未知边界的事项。",
      citationIds: [],
    });
  }
  sections.push({
    id: disputesSectionId,
    heading: DISPUTES_HEADING,
    paragraphs: disputeParagraphs,
  });

  const markdownLines: string[] = [`# ${titles}`];
  for (const section of sections) {
    markdownLines.push("", `## ${section.heading}`);
    for (const paragraph of section.paragraphs) {
      const markers = paragraph.citationIds
        .map((citationId) => `[^${citationId}]`)
        .join("");
      markdownLines.push("", `${paragraph.text}${markers}`);
    }
  }
  if (citations.length) {
    markdownLines.push("");
    for (const citation of citations)
      markdownLines.push(`[^${citation.id}]: ${citation.label}`);
  }
  const markdown = markdownLines.join("\n").trimEnd() + "\n";
  const structuredData: Research.Master["structuredData"] = {
    sections,
    ...(input.restoredFrom !== undefined ? { restoredFrom: input.restoredFrom } : {}),
    engine: input.engine,
    blueprint: input.blueprint,
  };
  return {
    title: titles,
    formatLabel,
    markdown,
    structuredData,
    citations,
    disputesAndUnknowns: gaps,
  };
}

// ── 校验模型输出 ────────────────────────────────────────────────

type ParsedModelOutput = {
  title: string;
  sections: RawSection[];
  changeSummary: string[];
  rawGaps: RawGap[];
  disputesProvided: boolean;
};

function extractNumericTokens(text: string): string[] {
  const matches: string[] = [];
  const regex = /(?<![A-Za-z0-9_.])-?\d+(?:[.,]\d+)*(?:e[+-]?\d+)?%?(?![A-Za-z0-9_.])/gi;
  for (const match of text.matchAll(regex)) {
    const raw = match[0]!.replace(/,/g, "");
    if (!raw) continue;
    const start = match.index ?? 0;
    const prev = text[start - 1] ?? "";
    const after = text.slice(start + match[0]!.length, start + match[0]!.length + 2);
    // 结构序号（第 1 条 / 第 2 节）不算需要外部来源核对的数字。
    if ((prev === "第" && /^[0-9]{1,2}\d?%?$/.test(raw)) || /^[0-9]{1,2}%?$/.test(raw) && /^[条节章项款轮次]/.test(after))
      continue;
    matches.push(raw.endsWith("%") ? raw : raw.replace(/%$/, ""));
  }
  return matches;
}

function numberValuesOf(text: string): { strings: Set<string>; values: Set<number> } {
  const strings = new Set<string>();
  const values = new Set<number>();
  for (const token of extractNumericTokens(text)) {
    const clean = token.replace(/%$/, "");
    strings.add(token);
    strings.add(clean);
    const numeric = Number(clean);
    if (Number.isFinite(numeric)) values.add(numeric);
  }
  return { strings, values };
}

function validateModelOutput(
  raw: unknown,
  context: {
    blueprint: Research.Blueprint | null;
    registry: SourceRegistry;
  },
): ParsedModelOutput {
  const fail = (message: string): never => {
    throw new Error(`MODEL_OUTPUT_INVALID:${message}`);
  };
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      fail("not_json");
    }
  }
  const object = parseJsonObject(value);
  if (!object) fail("not_object");
  const titleRaw = object!.title;
  if (typeof titleRaw !== "string" || !plainText(titleRaw))
    fail("title_missing");
  const title = plainText(titleRaw).slice(0, 200);

  const sectionsRaw = object!.sections;
  if (!Array.isArray(sectionsRaw) || !sectionsRaw.length) fail("sections_missing");
  const sections: RawSection[] = [];
  const headingsSeen = new Set<string>();
  for (const rawSection of sectionsRaw as unknown[]) {
    const section = parseJsonObject(rawSection);
    if (!section) fail("section_invalid");
    const heading = plainText(section!.heading);
    if (!heading) fail("heading_empty");
    if (headingsSeen.has(heading)) fail("heading_duplicate");
    if (heading === DISPUTES_HEADING) fail("disputes_heading_reserved");
    headingsSeen.add(heading);
    const paragraphsRaw = section!.paragraphs;
    if (!Array.isArray(paragraphsRaw) || !paragraphsRaw.length)
      fail("paragraphs_missing");
    const paragraphs: RawParagraph[] = [];
    for (const rawParagraph of paragraphsRaw as unknown[]) {
      const paragraph = parseJsonObject(rawParagraph);
      if (!paragraph) fail("paragraph_invalid");
      const rawText = paragraph!.text;
      if (typeof rawText !== "string" || !plainText(rawText))
        fail("paragraph_text_empty");
      const text = plainText(rawText);
      const sourceKeysRaw = paragraph!.sourceKeys;
      if (sourceKeysRaw !== undefined && !Array.isArray(sourceKeysRaw))
        fail("source_keys_invalid");
      const sourceKeys: string[] = [];
      for (const key of Array.isArray(sourceKeysRaw) ? sourceKeysRaw : []) {
        if (typeof key !== "string" || !key) fail("source_key_invalid");
        const entry = context.registry.entries.get(key);
        if (!entry) fail("source_key_unknown");
        if (!entry!.bodyAllowed) fail("source_not_verified");
        sourceKeys.push(key);
      }
      const orderedKeys = uniqueStrings(sourceKeys);
      // 数字可追溯：段落里的数字必须出现在所引来源的可追溯文本里。
      const numbers = extractNumericTokens(text);
      if (numbers.length) {
        if (!orderedKeys.length) fail("number_without_source");
        const citedText = orderedKeys
          .map((key) => context.registry.entries.get(key)?.text ?? "")
          .join("\n");
        const sourceNumbers = numberValuesOf(citedText);
        for (const token of numbers) {
          const clean = token.replace(/%$/, "");
          const numeric = Number(clean);
          if (!sourceNumbers.strings.has(token) && !sourceNumbers.strings.has(clean)) {
            if (!(Number.isFinite(numeric) && sourceNumbers.values.has(numeric)))
              fail("number_untraceable");
          }
        }
      }
      paragraphs.push({ text, sourceKeys: orderedKeys });
    }
    sections.push({ heading, paragraphs });
  }
  const blueprintHeadings = templateSectionHeadings(context.blueprint);
  if (
    context.blueprint?.sections?.length &&
    blueprintHeadings.length &&
    (sections.length !== blueprintHeadings.length ||
      sections.some(
        (section, index) => section.heading !== plainText(blueprintHeadings[index]),
      ))
  ) {
    fail("section_order_mismatch");
  }

  let changeSummary: string[] = [];
  if (object!.changeSummary !== undefined) {
    if (!Array.isArray(object!.changeSummary)) fail("change_summary_invalid");
    changeSummary = (object!.changeSummary as unknown[]).map((entry) => {
      if (typeof entry !== "string") fail("change_summary_item_invalid");
      return plainText(entry).slice(0, 500);
    });
    changeSummary = changeSummary
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, 8);
  }

  let disputesProvided = false;
  const rawGaps: RawGap[] = [];
  if (object!.disputesAndUnknowns !== undefined) {
    disputesProvided = true;
    if (!Array.isArray(object!.disputesAndUnknowns))
      fail("disputes_invalid");
    for (const entryRaw of object!.disputesAndUnknowns as unknown[]) {
      if (typeof entryRaw === "string") {
        const text = plainText(entryRaw);
        if (text) rawGaps.push({ kind: "unknown", text, sourceKeys: [] });
        continue;
      }
      const entry = parseJsonObject(entryRaw);
      if (!entry) fail("dispute_entry_invalid");
      const text = plainText(entry!.text);
      if (!text) fail("dispute_text_empty");
      const kind = entry!.kind === "dispute" ? "dispute" : "unknown";
      const keysRaw = entry!.sourceKeys;
      if (keysRaw !== undefined && !Array.isArray(keysRaw))
        fail("dispute_source_keys_invalid");
      const keys: string[] = [];
      for (const key of Array.isArray(keysRaw) ? keysRaw : []) {
        if (typeof key !== "string" || !context.registry.entries.has(key))
          fail("dispute_source_key_unknown");
        keys.push(key);
      }
      rawGaps.push({ kind, text, sourceKeys: uniqueStrings(keys) });
    }
  }
  return { title, sections, changeSummary, rawGaps, disputesProvided };
}

// ── 高层编译入口：标脏、通知、编译、版本链、Worker ───────────────────

const TRIGGER_KINDS: readonly Research.Trigger[] = [
  "swarm",
  "lab",
  "manual",
  "lazy",
  "restore",
];

function normalizeTrigger(raw: unknown, fallback: Research.Trigger = "manual"): Research.Trigger {
  return TRIGGER_KINDS.includes(raw as Research.Trigger)
    ? (raw as Research.Trigger)
    : fallback;
}

function asBigInt(value: unknown): bigint {
  try {
    return BigInt(String(value ?? 0));
  } catch {
    return 0n;
  }
}

function asBigIntString(value: unknown): string {
  return asBigInt(value).toString();
}

function parseMaybeArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseMasterRow(row: Record<string, unknown>): Research.Master {
  const structuredRaw = parseJsonObject(row.structured_data) ?? {};
  const sectionsRaw = Array.isArray(structuredRaw.sections) ? structuredRaw.sections : [];
  const sections: Research.Section[] = sectionsRaw
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((section, sectionIndex) => {
      const id =
        typeof section.id === "string" && section.id ? section.id : `s${sectionIndex + 1}`;
      return {
        id,
        heading: String(section.heading ?? ""),
        paragraphs: (Array.isArray(section.paragraphs) ? section.paragraphs : [])
          .map(parseJsonObject)
          .filter((entry): entry is Record<string, unknown> => Boolean(entry))
          .map((paragraph, paragraphIndex) => ({
            id:
              typeof paragraph.id === "string" && paragraph.id
                ? paragraph.id
                : `${id}-p${paragraphIndex + 1}`,
            text: String(paragraph.text ?? ""),
            citationIds: (Array.isArray(paragraph.citationIds)
              ? paragraph.citationIds
              : []
            ).map(String),
          })),
      };
    });
  const blueprintRaw = parseJsonObject(structuredRaw.blueprint);
  const structuredData: Research.Master["structuredData"] = {
    sections,
    ...(typeof structuredRaw.restoredFrom === "number"
      ? { restoredFrom: structuredRaw.restoredFrom }
      : {}),
    engine: structuredRaw.engine === "magpie" ? "magpie" : "template",
    blueprint: blueprintRaw ? (blueprintRaw as unknown as Research.Blueprint) : null,
  };
  const citations: Research.Citation[] = parseMaybeArray(row.citations)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .filter((entry) => typeof entry.id === "string")
    .map((entry) => ({
      id: String(entry.id),
      sourceKeys: (Array.isArray(entry.sourceKeys) ? entry.sourceKeys : []).map(String),
      label: String(entry.label ?? ""),
    }));
  const gaps: Research.Gap[] = parseMaybeArray(row.disputes_and_unknowns)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((entry, index) => ({
      id: typeof entry.id === "string" && entry.id ? entry.id : `g${index + 1}`,
      kind: entry.kind === "dispute" ? "dispute" : "unknown",
      text: String(entry.text ?? ""),
      sourceKeys: (Array.isArray(entry.sourceKeys) ? entry.sourceKeys : []).map(String),
    }));
  const sourceRunIds: Research.Source[] = parseMaybeArray(row.source_run_ids)
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .map((entry) => ({
      kind: entry.kind === "lab" ? "lab" : "swarm",
      runId: String(entry.runId ?? ""),
      version: Number(entry.version ?? 0),
      hash: String(entry.hash ?? ""),
    }));
  const triggerRaw = String(row.trigger_kind ?? "manual");
  return {
    version: Number(row.version),
    fromVersion:
      row.from_version === null || row.from_version === undefined
        ? null
        : Number(row.from_version),
    title: String(row.title ?? ""),
    formatLabel: String(row.format_label ?? ""),
    createdAt: isoOf(row.created_at) ?? new Date(0).toISOString(),
    triggerKind: normalizeTrigger(triggerRaw),
    changeSummary: parseMaybeArray(row.change_summary).map(String),
    markdown: String(row.markdown ?? ""),
    structuredData,
    citations,
    disputesAndUnknowns: gaps,
    sourceRunIds,
  };
}

const MASTER_ROW_COLUMNS = `version, from_version, title, format_label, markdown, structured_data,
  citations, disputes_and_unknowns, change_summary, source_run_ids, trigger_kind,
  input_hash, created_at`;

async function loadMasterRowByVersion(
  client: pg.PoolClient,
  account: string,
  rootDossierId: string,
  version: number,
): Promise<Record<string, unknown> | undefined> {
  const rows = (
    await client.query(
      `select ${MASTER_ROW_COLUMNS}
         from research_master_deliverable
        where account_id=$1 and dossier_id=$2 and version=$3`,
      [account, rootDossierId, version],
    )
  ).rows;
  return rows[0] as Record<string, unknown> | undefined;
}

function readingFromRows(
  masterRow: Record<string, unknown>,
  previousRow: Record<string, unknown> | undefined,
): Research.Reading {
  const master = parseMasterRow(masterRow);
  const previousMaster = previousRow ? parseMasterRow(previousRow) : null;
  return {
    master,
    previousMarkdown: previousMaster ? previousMaster.markdown : null,
    previousCitations: previousMaster ? previousMaster.citations : [],
  };
}

/**
 * 原子标脏：compile_seq+1、pending_trigger、next_at=now()。
 * 可在调用方事务内（传入 PoolClient）或独立事务（传入 Database）执行。
 */
export async function markCaseDirty(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
  trigger: Research.Trigger = "manual",
): Promise<{ rootDossierId: string; compileSeq: string; appliedSeq: string }> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const kind = normalizeTrigger(trigger);
  return withResearchClient(dbOrClient, account, async (client) => {
    const resolved = await resolveCanonicalCase(client, account, dossierId);
    const updated = (
      await client.query(
        `update research_case
            set compile_seq=compile_seq+1, pending_trigger=$3, next_at=now()
          where account_id=$1 and dossier_id=$2
          returning compile_seq, applied_seq`,
        [account, resolved.rootDossierId, kind],
      )
    ).rows[0] as { compile_seq?: unknown; applied_seq?: unknown } | undefined;
    if (!updated)
      throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
    return {
      rootDossierId: resolved.rootDossierId,
      compileSeq: asBigIntString(updated.compile_seq),
      appliedSeq: asBigIntString(updated.applied_seq),
    };
  });
}

type SourceNotifyResult = {
  consumed: boolean;
  marked: boolean;
  rootDossierId?: string;
  compileSeq?: string;
};

async function caseRootRowForPhysicalDossier(
  client: pg.PoolClient,
  account: string,
  physicalDossierId: string,
): Promise<{ rootId: string; compileSeq?: string } | null> {
  const own = (
    await client.query(
      `select dossier_id, canonical_id
         from research_case
        where account_id=$1 and dossier_id=$2`,
      [account, physicalDossierId],
    )
  ).rows[0] as { dossier_id?: string; canonical_id?: string | null } | undefined;
  if (!own?.dossier_id) return null;
  const rootId = String(own.canonical_id ?? own.dossier_id);
  return { rootId };
}

/**
 * 持久通知：先锁根，再条件更新来源 master_notified false→true；
 * 命中且来源有效且案卷未删才在同一事务内 markDirty。
 * 已取消、失败、非终态或已删来源只消费信号，不标脏。
 */
export async function notifySourcePublished(
  dbOrClient: DbOrClient,
  account: string,
  kind: "swarm" | "lab",
  id: string,
): Promise<SourceNotifyResult> {
  if (!isUuid(id)) return { consumed: false, marked: false };
  return withResearchClient(dbOrClient, account, async (client) => {
    if (kind === "swarm") {
      const run = (
        await client.query(
          `select dossier_id, state from swarm_run
            where account_id=$1 and run_id=$2`,
          [account, id],
        )
      ).rows[0] as { dossier_id?: string; state?: string } | undefined;
      if (!run?.dossier_id) return { consumed: false, marked: false };
      const located = await caseRootRowForPhysicalDossier(client, account, String(run.dossier_id));
      let rootRow: { dossier_id?: string; deletion?: string } | undefined;
      if (located) {
        rootRow = (
          await client.query(
            `select c.dossier_id, d.deletion
               from research_case c
               join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
              where c.account_id=$1 and c.dossier_id=$2
              for update of c`,
            [account, located.rootId],
          )
        ).rows[0] as { dossier_id?: string; deletion?: string } | undefined;
      }
      const updated = await client.query(
        `update swarm_delivery
            set master_notified=true
          where account_id=$1 and run_id=$2
            and archive_state='published' and not master_notified`,
        [account, id],
      );
      if (!updated.rowCount) return { consumed: false, marked: false };
      const usable =
        ["done", "partial", "unresolved"].includes(String(run.state ?? "")) &&
        Boolean(rootRow?.dossier_id) &&
        String(rootRow?.deletion ?? "none") === "none";
      if (!usable) return { consumed: true, marked: false };
      const dirty = (
        await client.query(
          `update research_case
              set compile_seq=compile_seq+1, pending_trigger='swarm', next_at=now()
            where account_id=$1 and dossier_id=$2
            returning compile_seq`,
          [account, located!.rootId],
        )
      ).rows[0] as { compile_seq?: unknown } | undefined;
      return {
        consumed: true,
        marked: Boolean(dirty),
        rootDossierId: located!.rootId,
        ...(dirty ? { compileSeq: asBigIntString(dirty.compile_seq) } : {}),
      };
    }
    if (kind === "lab") {
      const lab = (
        await client.query(
          `select lab_run_id, dossier_id, state, auto_fuse_master, fuse_requested
             from research_auto_lab_run
            where account_id=$1 and lab_run_id=$2`,
          [account, id],
        )
      ).rows[0] as
        | {
            lab_run_id?: string;
            dossier_id?: string;
            state?: string;
            auto_fuse_master?: boolean;
            fuse_requested?: boolean;
          }
        | undefined;
      if (!lab?.dossier_id) return { consumed: false, marked: false };
      const located = await caseRootRowForPhysicalDossier(client, account, String(lab.dossier_id));
      let rootRow: { dossier_id?: string; deletion?: string } | undefined;
      if (located) {
        rootRow = (
          await client.query(
            `select c.dossier_id, d.deletion
               from research_case c
               join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
              where c.account_id=$1 and c.dossier_id=$2
              for update of c`,
            [account, located.rootId],
          )
        ).rows[0] as { dossier_id?: string; deletion?: string } | undefined;
      }
      const updated = await client.query(
        `update research_auto_lab_run
            set master_notified=true
          where account_id=$1 and lab_run_id=$2 and not master_notified`,
        [account, id],
      );
      if (!updated.rowCount) return { consumed: false, marked: false };
      const authorized = Boolean(lab.auto_fuse_master) || Boolean(lab.fuse_requested);
      const usable =
        String(lab.state ?? "") === "completed" &&
        authorized &&
        Boolean(rootRow?.dossier_id) &&
        String(rootRow?.deletion ?? "none") === "none";
      if (!usable) return { consumed: true, marked: false };
      const dirty = (
        await client.query(
          `update research_case
              set compile_seq=compile_seq+1, pending_trigger='lab', next_at=now()
            where account_id=$1 and dossier_id=$2
            returning compile_seq`,
          [account, located!.rootId],
        )
      ).rows[0] as { compile_seq?: unknown } | undefined;
      return {
        consumed: true,
        marked: Boolean(dirty),
        rootDossierId: located!.rootId,
        ...(dirty ? { compileSeq: asBigIntString(dirty.compile_seq) } : {}),
      };
    }
    throw new ApiFailure("INVALID_INPUT", 400, "来源类型无效。");
  });
}

function deterministicChangeSummary(
  previous: Research.Master,
  current: SerializedMasterContent,
  trigger: Research.Trigger,
): string[] {
  const items: string[] = [];
  const prevSources = new Map(
    (previous.sourceRunIds ?? []).map((entry) => [`${entry.kind}:${entry.runId}`, entry]),
  );
  const curSources = current.structuredData.blueprint?.sampleId
    ? new Map<string, Research.Source>()
    : new Map<string, Research.Source>();
  void curSources;
  const previousKeys = new Set(prevSources.keys());
  const currentSourceKeys = new Set<string>();
  // 源键比较由调用方通过 sourceRunIds 传入；此处只看正文与标题差异，避免误报。
  void previousKeys;
  if (previous.title !== current.title)
    items.unshift(`标题改为《${plainText(current.title).slice(0, 40)}》`);
  const newSections = current.structuredData.sections;
  const oldSections = previous.structuredData?.sections ?? [];
  const oldByHeading = new Map(oldSections.map((section) => [section.heading, section]));
  let addedSections = 0;
  let removedSections = 0;
  for (const section of newSections) {
    const old = oldByHeading.get(section.heading);
    if (!old) {
      addedSections += 1;
      continue;
    }
    const max = Math.max(old.paragraphs.length, section.paragraphs.length);
    let changed = 0;
    for (let index = 0; index < max; index += 1) {
      const left = old.paragraphs[index] ?? null;
      const right = section.paragraphs[index] ?? null;
      if (JSON.stringify(left) !== JSON.stringify(right)) changed += 1;
    }
    if (changed)
      items.push(`《${plainText(section.heading).slice(0, 40)}》更新 ${changed} 段`);
  }
  for (const old of oldSections)
    if (!newSections.some((section) => section.heading === old.heading)) removedSections += 1;
  if (addedSections) items.unshift(`新增章节 ${addedSections} 个`);
  if (removedSections) items.push(`移除章节 ${removedSections} 个`);
  if (!items.length)
    items.push(trigger === "manual" ? "按最新材料重新校订" : "正文按最新来源重整");
  return items.slice(0, 5);
}

function deterministicChangeSummaryWithSources(
  previous: Research.Master,
  current: SerializedMasterContent,
  currentSources: Research.Source[],
  trigger: Research.Trigger,
): string[] {
  const base = deterministicChangeSummary(previous, current, trigger);
  const prevByKey = new Map(
    (previous.sourceRunIds ?? []).map((entry) => [`${entry.kind}:${entry.runId}`, entry]),
  );
  const curByKey = new Map(
    currentSources.map((entry) => [`${entry.kind}:${entry.runId}`, entry]),
  );
  let added = 0;
  let updated = 0;
  let removed = 0;
  for (const [key, entry] of curByKey) {
    const old = prevByKey.get(key);
    if (!old) added += 1;
    else if (old.version !== entry.version || old.hash !== entry.hash) updated += 1;
  }
  for (const key of prevByKey.keys()) if (!curByKey.has(key)) removed += 1;
  const sourceNotes: string[] = [];
  if (added) sourceNotes.push(`新增来源 ${added} 项`);
  if (updated) sourceNotes.push(`更新来源 ${updated} 项`);
  if (removed) sourceNotes.push(`移除来源 ${removed} 项`);
  return [...sourceNotes, ...base].slice(0, 5);
}

function contentEquivalent(
  previous: Research.Master,
  current: SerializedMasterContent,
): boolean {
  return (
    canonicalJson({
      title: previous.title,
      formatLabel: previous.formatLabel,
      markdown: previous.markdown,
      structuredData: previous.structuredData,
      citations: previous.citations,
      disputesAndUnknowns: previous.disputesAndUnknowns,
    }) ===
    canonicalJson({
      title: current.title,
      formatLabel: current.formatLabel,
      markdown: current.markdown,
      structuredData: current.structuredData,
      citations: current.citations,
      disputesAndUnknowns: current.disputesAndUnknowns,
    })
  );
}

function modelInputFor(sources: CaseSources, registry: SourceRegistry, blueprint: Research.Blueprint | null, previous: Research.Master | null) {
  const allEntries = [...registry.entries.values()].slice(0, 160).map((entry) => ({
    key: entry.key,
    kind: entry.kind,
    group: entry.group ?? null,
    bodyAllowed: entry.bodyAllowed,
    label: entry.label.slice(0, 160),
    text: entry.text.slice(0, 700),
  }));
  const entries = allEntries.filter((entry) => entry.bodyAllowed);
  const disputedOrUnverifiedSources = allEntries.filter((entry) => !entry.bodyAllowed);
  return {
    blueprint: blueprint
      ? {
          title: blueprint.title,
          formatLabel: blueprint.formatLabel,
          sections: blueprint.sections,
          style: blueprint.style,
          sampleMarkdown: blueprint.sampleMarkdown.slice(0, 2000),
        }
      : null,
    previous: previous
      ? {
          version: previous.version,
          title: previous.title,
          disputesAndUnknowns: previous.disputesAndUnknowns.slice(0, 20),
        }
      : null,
    disputedOrUnverifiedSources,
    labs: sources.fusableLabs.map((lab) => ({
      key: lab.key,
      goal: lab.goal,
      metricName: lab.metricName,
      direction: lab.direction,
      baselineMetric: lab.baseline?.metric ?? null,
      bestMetric: lab.bestMetric,
      bestIteration: lab.bestIteration,
      seedHash: lab.seedHash,
      conclusion: lab.conclusion,
    })),
    sources: entries,
  };
}

export type CompiledMasterContent = SerializedMasterContent & {
  changeSummary: string[];
  inputHash: string;
  engine: "magpie" | "template";
  sourceRunIds: Research.Source[];
};

function masterInputHash(
  blueprint: Research.Blueprint | null,
  sources: CaseSources,
): string {
  return sha256Hex(
    canonicalJson({
      blueprint: blueprint ?? null,
      sources: sources.sources.map((source) => ({
        kind: source.kind,
        runId: source.runId,
        version: source.version,
        hash: source.hash,
      })),
      compilerRevision: COMPILER_REVISION,
    }),
  );
}

/**
 * 编译一轮定稿正文：Magpie 成功且通过校验用 magpie，否则确定性模板兜底。
 * 纯生成（不写库），由 worker / 同步编译入口调用。
 */
export async function compileMasterContent(input: {
  sources: CaseSources;
  blueprint: Research.Blueprint | null;
  previousMaster: Research.Master | null;
  trigger: Research.Trigger;
  chatJson?: typeof magpieChatJson;
  magpieChatJson?: typeof magpieChatJson;
}): Promise<CompiledMasterContent> {
  const { sources, blueprint, previousMaster } = input;
  const trigger = normalizeTrigger(input.trigger);
  const registry = buildSourceRegistry(sources);
  const forcedGaps = collectForcedGaps(sources, previousMaster);
  const titleFallback =
    sanitizeEditorialTitle(blueprint?.title) ||
    sanitizeEditorialTitle(previousMaster?.title) ||
    sanitizeEditorialTitle(sources.fusableRuns[0]?.question) ||
    "研究定稿";
  const formatLabel =
    plainText(blueprint?.formatLabel) ||
    plainText(previousMaster?.formatLabel) ||
    "调研报告";
  const fn = input.magpieChatJson ?? input.chatJson ?? magpieChatJson;
  let engine: "magpie" | "template" = "template";
  let serialized: SerializedMasterContent | null = null;
  if (registry.entries.size > 0) {
    try {
      const payload = modelInputFor(sources, registry, blueprint, previousMaster);
      const response = await fn({
        system:
          "你是研究案卷定稿编译器。只根据给定的来源键与来源材料写作，禁止编造来源、数字、URL 或外部事实；材料里没有的内容不要写。输出严格 JSON 对象：{\"title\":string,\"sections\":[{\"heading\":string,\"paragraphs\":[{\"text\":string,\"sourceKeys\":string[]}]}],\"changeSummary\":string[],\"disputesAndUnknowns\":[{\"kind\":\"dispute\"|\"unknown\",\"text\":string,\"sourceKeys\":string[]}]}。title 必须是 10–26 字的精炼新闻/研报标题（WSJ/财新体例，绝不照抄任务指令或括号内英文契约名）；章节顺序必须与蓝图章节一致；每个段落只能引用提供过的来源键，数字必须能在所引来源文本中逐字找到；未核实/争议材料只能写进 disputesAndUnknowns，绝不能当已核实事实。",
        user: JSON.stringify(payload).slice(0, 120_000),
        maxTokens: 8192,
      });
      let json: unknown =
        response && typeof response === "object" && "json" in response
          ? (response as { json?: unknown }).json
          : response;
      if (typeof json === "string") json = parseMagpieJsonContent(json);
      const parsed = validateModelOutput(json, { blueprint, registry });
      const rawGaps = [...forcedGaps, ...parsed.rawGaps];
      serialized = serializeMasterContent({
        title: parsed.title || titleFallback,
        formatLabel,
        rawSections: parsed.sections,
        rawGaps,
        registry,
        blueprint,
        engine: "magpie",
      });
      engine = "magpie";
    } catch {
      serialized = null;
      engine = "template";
    }
  }
  if (!serialized) {
    const rawSections = buildDeterministicSections(sources, blueprint, registry);
    serialized = serializeMasterContent({
      title: titleFallback,
      formatLabel,
      rawSections,
      rawGaps: forcedGaps,
      registry,
      blueprint,
      engine: "template",
    });
    engine = "template";
  }
  const changeSummary = previousMaster
    ? deterministicChangeSummaryWithSources(
        previousMaster,
        serialized,
        sources.sources,
        trigger,
      )
    : ["初稿"];
  return {
    ...serialized,
    changeSummary,
    inputHash: masterInputHash(blueprint, sources),
    engine,
    sourceRunIds: sources.sources.map((source) => ({ ...source })),
  };
}

type ClaimedCase = {
  rootDossierId: string;
  compileSeq: string;
  appliedSeq: string;
  activeVersion: number | null;
  deliverableBlueprint: unknown;
  pendingTrigger: string | null;
  trigger: Research.Trigger;
};

async function claimNextDueCase(
  db: Database,
  account: string,
): Promise<ClaimedCase | null> {
  return db.withAccount(account, async (client) => {
    const row = (
      await client.query(
        `select c.dossier_id, c.compile_seq, c.applied_seq, c.active_master_version,
                c.deliverable_blueprint, c.pending_trigger
           from research_case c
          where c.account_id=$1 and c.canonical_id is null
            and c.compile_seq > c.applied_seq and c.next_at <= now()
          order by c.next_at asc, c.dossier_id asc
          limit 1
          for update of c skip locked`,
        [account],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    // 先推迟 120s 重试窗口，长模型调用期间不会被重复领取；写回/失败再调整。
    await client.query(
      `update research_case
          set next_at = now() + interval '120 seconds'
        where account_id=$1 and dossier_id=$2`,
      [account, String(row.dossier_id)],
    );
    return {
      rootDossierId: String(row.dossier_id),
      compileSeq: asBigIntString(row.compile_seq),
      appliedSeq: asBigIntString(row.applied_seq),
      activeVersion:
        row.active_master_version === null || row.active_master_version === undefined
          ? null
          : Number(row.active_master_version),
      deliverableBlueprint: row.deliverable_blueprint,
      pendingTrigger:
        row.pending_trigger === null || row.pending_trigger === undefined
          ? null
          : String(row.pending_trigger),
      trigger: normalizeTrigger(row.pending_trigger),
    };
  });
}

async function advanceAppliedOnly(
  client: pg.PoolClient,
  account: string,
  rootDossierId: string,
  capturedSeq: string,
): Promise<void> {
  await client.query(
    `update research_case
        set applied_seq = greatest(applied_seq, $3::bigint),
            pending_trigger = case when compile_seq > $3::bigint then pending_trigger else null end,
            next_at = case when compile_seq > $3::bigint then now() else next_at end
      where account_id=$1 and dossier_id=$2`,
    [account, rootDossierId, capturedSeq],
  );
}

async function writeCompiledMaster(
  db: Database,
  account: string,
  claim: ClaimedCase,
  compiled: CompiledMasterContent,
): Promise<{ status: string; version?: number; reason?: string }> {
  return db.withAccount(account, async (client) => {
    const row = (
      await client.query(
        `select c.dossier_id, c.compile_seq, c.applied_seq, c.active_master_version,
                c.pending_trigger, d.deletion
           from research_case c
           join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
          where c.account_id=$1 and c.dossier_id=$2 and c.canonical_id is null
          for update of c`,
        [account, claim.rootDossierId],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!row) return { status: "missing" };
    const currentSeq = asBigInt(row.compile_seq);
    const capturedSeq = asBigInt(claim.compileSeq);
    const appliedSeq = asBigInt(row.applied_seq);
    const currentActive =
      row.active_master_version === null || row.active_master_version === undefined
        ? null
        : Number(row.active_master_version);
    if (appliedSeq >= capturedSeq) {
      if (currentSeq > appliedSeq)
        await client.query(
          `update research_case set next_at=now()
            where account_id=$1 and dossier_id=$2 and compile_seq>applied_seq`,
          [account, claim.rootDossierId],
        );
      return { status: "skipped", reason: "already_applied" };
    }
    if (currentSeq !== capturedSeq || currentActive !== claim.activeVersion) {
      // 过期输出直接丢弃，尚有新触发则立刻重排。
      await client.query(
        `update research_case set next_at=now()
          where account_id=$1 and dossier_id=$2 and compile_seq>applied_seq`,
        [account, claim.rootDossierId],
      );
      return { status: "discarded", reason: "stale_input" };
    }
    if (String(row.deletion ?? "none") !== "none") {
      await advanceAppliedOnly(client, account, claim.rootDossierId, claim.compileSeq);
      return { status: "skipped", reason: "case_deleted" };
    }
    const prevRow =
      currentActive !== null
        ? await loadMasterRowByVersion(client, account, claim.rootDossierId, currentActive)
        : undefined;
    const prevMaster = prevRow ? parseMasterRow(prevRow) : null;
    const automatic = claim.trigger !== "manual";
    if (prevMaster && prevRow && automatic && String(prevRow.input_hash ?? "") === compiled.inputHash) {
      await advanceAppliedOnly(client, account, claim.rootDossierId, claim.compileSeq);
      return { status: "skipped", reason: "same_hash" };
    }
    if (prevMaster && contentEquivalent(prevMaster, compiled)) {
      await advanceAppliedOnly(client, account, claim.rootDossierId, claim.compileSeq);
      return { status: "skipped", reason: "same_content" };
    }
    const newVersion = (currentActive ?? 0) + 1;
    const fromVersion = currentActive;
    const inserted = (
      await client.query(
        `insert into research_master_deliverable(
           account_id, dossier_id, version, title, format_label, markdown,
           structured_data, citations, disputes_and_unknowns, change_summary,
           from_version, source_run_ids, trigger_kind, input_hash
         ) values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12::jsonb,$13,$14)
         returning created_at`,
        [
          account,
          claim.rootDossierId,
          newVersion,
          compiled.title,
          compiled.formatLabel,
          compiled.markdown,
          JSON.stringify(compiled.structuredData),
          JSON.stringify(compiled.citations),
          JSON.stringify(compiled.disputesAndUnknowns),
          JSON.stringify(compiled.changeSummary),
          fromVersion,
          JSON.stringify(compiled.sourceRunIds),
          claim.trigger,
          compiled.inputHash,
        ],
      )
    ).rows[0] as { created_at?: unknown } | undefined;
    void inserted;
    await client.query(
      `update research_case
          set active_master_version=$3,
              applied_seq=greatest(applied_seq,$4::bigint),
              pending_trigger=case when compile_seq>$4::bigint then pending_trigger else null end,
              next_at=case when compile_seq>$4::bigint then now() else next_at end,
              updated_at=now()
        where account_id=$1 and dossier_id=$2`,
      [account, claim.rootDossierId, newVersion, claim.compileSeq],
    );
    return { status: "written", version: newVersion };
  });
}

async function advanceAppliedWhenNoSources(
  db: Database,
  account: string,
  claim: ClaimedCase,
): Promise<void> {
  await db.withAccount(account, async (client) => {
    const row = (
      await client.query(
        `select compile_seq, applied_seq from research_case
          where account_id=$1 and dossier_id=$2 and canonical_id is null
          for update`,
        [account, claim.rootDossierId],
      )
    ).rows[0] as { compile_seq?: unknown; applied_seq?: unknown } | undefined;
    if (!row) return;
    if (asBigInt(row.applied_seq) >= asBigInt(claim.compileSeq)) return;
    await advanceAppliedOnly(client, account, claim.rootDossierId, claim.compileSeq);
  });
}

async function processClaimedCase(
  db: Database,
  account: string,
  claim: ClaimedCase,
  chatJson: typeof magpieChatJson,
): Promise<void> {
  const sources = await loadCaseSources(db, account, claim.rootDossierId, {});
  if (sources.fusableRuns.length === 0 && sources.fusableLabs.length === 0) {
    await advanceAppliedWhenNoSources(db, account, claim);
    return;
  }
  let previousMaster: Research.Master | null = null;
  if (claim.activeVersion !== null) {
    previousMaster = await db.withAccountSnapshot(account, async (client) => {
      const row = await loadMasterRowByVersion(
        client,
        account,
        claim.rootDossierId,
        claim.activeVersion!,
      );
      return row ? parseMasterRow(row) : null;
    });
  }
  const boundChatJson: typeof magpieChatJson = (input, context) =>
    chatJson(input, {
      account,
      dossier: claim.rootDossierId,
      bench: "research",
      role: "assist",
      purpose: "research_json",
      ...(context ?? {}),
    });
  const compiled = await compileMasterContent({
    sources,
    blueprint: blueprintOf(claim.deliverableBlueprint),
    previousMaster,
    trigger: claim.trigger,
    chatJson: boundChatJson,
  });
  await writeCompiledMaster(db, account, claim, compiled);
}

/**
 * 立即编译一个案卷（同步等待一次编译；不影响 worker 调度）。
 * 主要用于测试/受控触发；写回仍走同一个 CAS 写回事务。
 */
export async function compileCaseMasterNow(
  db: Database,
  account: string,
  dossierId: string,
  options: { chatJson?: typeof magpieChatJson; trigger?: Research.Trigger } = {},
): Promise<{ status: string; version?: number; reason?: string }> {
  const resolved = await resolveCanonicalCase(db, account, dossierId);
  if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
    throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
  const claim = await db.withAccount(account, async (client) => {
    const row = (
      await client.query(
        `select c.dossier_id, c.compile_seq, c.applied_seq, c.active_master_version,
                c.deliverable_blueprint, c.pending_trigger
           from research_case c
          where c.account_id=$1 and c.dossier_id=$2 and c.canonical_id is null
          for update of c`,
        [account, resolved.rootDossierId],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    await client.query(
      `update research_case set next_at=now() + interval '120 seconds'
        where account_id=$1 and dossier_id=$2`,
      [account, resolved.rootDossierId],
    );
    return {
      rootDossierId: String(row.dossier_id),
      compileSeq: asBigIntString(row.compile_seq),
      appliedSeq: asBigIntString(row.applied_seq),
      activeVersion:
        row.active_master_version === null || row.active_master_version === undefined
          ? null
          : Number(row.active_master_version),
      deliverableBlueprint: row.deliverable_blueprint,
      pendingTrigger:
        row.pending_trigger === null || row.pending_trigger === undefined
          ? null
          : String(row.pending_trigger),
      trigger: options.trigger ?? normalizeTrigger(row.pending_trigger),
    } satisfies ClaimedCase;
  });
  if (!claim) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  if (asBigInt(claim.appliedSeq) >= asBigInt(claim.compileSeq))
    return { status: "skipped", reason: "not_dirty" };
  await processClaimedCase(
    db,
    account,
    claim,
    options.chatJson ?? magpieChatJson,
  );
  return { status: "processed" };
}

/** 版本列表：按 version 倒序分页。 */
export async function listMasterVersions(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
  query: { cursor?: string; limit?: number | string } = {},
): Promise<Research.Page<Research.Head>> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const limit = pageLimit(query.limit, 30, 100);
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      let cursorVersion: number | null = null;
      if (query.cursor) {
        const parsed = parseCursor(query.cursor);
        if (Array.isArray(parsed) && parsed.length >= 1) {
          const candidate = Number(parsed[parsed.length - 1]);
          if (Number.isSafeInteger(candidate) && candidate > 0) cursorVersion = candidate;
        }
        if (cursorVersion === null)
          throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
      }
      const params: unknown[] = [account, resolved.rootDossierId];
      let where = `account_id=$1 and dossier_id=$2`;
      if (cursorVersion !== null) {
        params.push(cursorVersion);
        where += ` and version < $${params.length}`;
      }
      params.push(limit + 1);
      const rows = (
        await client.query(
          `select version, from_version, title, format_label, created_at, trigger_kind,
                  change_summary
             from research_master_deliverable
            where ${where}
            order by version desc
            limit $${params.length}`,
          params,
        )
      ).rows as Array<Record<string, unknown>>;
      const pageRows = rows.slice(0, limit);
      const items: Research.Head[] = pageRows.map((row) => ({
        version: Number(row.version),
        fromVersion:
          row.from_version === null || row.from_version === undefined
            ? null
            : Number(row.from_version),
        title: String(row.title ?? ""),
        formatLabel: String(row.format_label ?? ""),
        createdAt: isoOf(row.created_at) ?? new Date(0).toISOString(),
        triggerKind: normalizeTrigger(row.trigger_kind),
        changeSummary: parseMaybeArray(row.change_summary).map(String),
      }));
      const next =
        rows.length > limit && items.length
          ? base64UrlCursor([items[items.length - 1]!.version])
          : null;
      return { items, next };
    },
    { snapshot: true },
  );
}

/** 读取定稿版本（active 或正整数）；active 无版本返回空 Reading。 */
export async function getMasterReading(
  dbOrClient: DbOrClient,
  account: string,
  dossierId: string,
  versionRaw?: number | string | null,
): Promise<Research.Reading> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  let requested: number | "active" = "active";
  if (versionRaw !== undefined && versionRaw !== null && versionRaw !== "") {
    if (versionRaw === "active") requested = "active";
    else {
      const numeric = Number(versionRaw);
      if (!Number.isSafeInteger(numeric) || numeric < 1)
        throw new ApiFailure("INVALID_INPUT", 400, "版本号必须是正整数或 active。");
      requested = numeric;
    }
  }
  return withResearchClient(
    dbOrClient,
    account,
    async (client) => {
      const resolved = await resolveCanonicalCase(client, account, dossierId);
      if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
        throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
      const version =
        requested === "active" ? resolved.activeMasterVersion : requested;
      if (version === null)
        return { master: null, previousMarkdown: null, previousCitations: [] } as unknown as Research.Reading;
      const row = await loadMasterRowByVersion(
        client,
        account,
        resolved.rootDossierId,
        version,
      );
      if (!row) {
        if (requested === "active")
          return { master: null, previousMarkdown: null, previousCitations: [] } as unknown as Research.Reading;
        throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "定稿版本不存在。");
      }
      const previousRow =
        version > 1
          ? await loadMasterRowByVersion(
              client,
              account,
              resolved.rootDossierId,
              version - 1,
            )
          : undefined;
      return readingFromRows(row, previousRow);
    },
    { snapshot: true },
  );
}

/**
 * 回退/恢复：复制目标版本快照为 vN+1，取消旧在途编译（applied_seq 追平 compile_seq），
 * 旧版只追加不 UPDATE/DELETE。返回新版本 Reading。
 */
export async function restoreMasterVersion(
  db: Database,
  account: string,
  dossierId: string,
  versionRaw: number | string,
  input: { expectedActive: number | string },
): Promise<Research.Reading> {
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const targetVersion = Number(versionRaw);
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "版本号必须是正整数。");
  const expectedActive = Number(input?.expectedActive);
  if (!Number.isSafeInteger(expectedActive) || expectedActive < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "expectedActive 必须是正整数。");
  return db.withAccount(account, async (client) => {
    const resolved = await resolveCanonicalCase(client, account, dossierId);
    if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
      throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
    const root = (
      await client.query(
        `select c.dossier_id, c.active_master_version, c.compile_seq, d.deletion
           from research_case c
           join dossier d on d.account_id=c.account_id and d.id=c.dossier_id
          where c.account_id=$1 and c.dossier_id=$2 and c.canonical_id is null
          for update of c`,
        [account, resolved.rootDossierId],
      )
    ).rows[0] as
      | {
          dossier_id?: string;
          active_master_version?: number | null;
          compile_seq?: unknown;
          deletion?: string;
        }
      | undefined;
    if (!root) throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
    if (String(root.deletion ?? "none") !== "none")
      throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
    const active = Number(root.active_master_version ?? 0) || null;
    if (active !== expectedActive)
      throw new ApiFailure("STALE_REVISION", 409, "定稿版本已更新，请刷新后重试。", {
        latest: active,
      });
    const targetRow = await loadMasterRowByVersion(
      client,
      account,
      resolved.rootDossierId,
      targetVersion,
    );
    if (!targetRow)
      throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "目标定稿版本不存在。");
    const previousRow = await loadMasterRowByVersion(
      client,
      account,
      resolved.rootDossierId,
      active,
    );
    const targetMaster = parseMasterRow(targetRow);
    const structuredData: Research.Master["structuredData"] = {
      ...targetMaster.structuredData,
      restoredFrom: targetVersion,
    };
    const newVersion = active + 1;
    const inputHash = sha256Hex(
      canonicalJson({
        restoreFrom: targetVersion,
        previousActive: active,
        targetInputHash: String(targetRow.input_hash ?? ""),
      }),
    );
    const changeSummary = [`从 v${targetVersion} 恢复`];
    const inserted = (
      await client.query(
        `insert into research_master_deliverable(
           account_id, dossier_id, version, title, format_label, markdown,
           structured_data, citations, disputes_and_unknowns, change_summary,
           from_version, source_run_ids, trigger_kind, input_hash
         ) values($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12::jsonb,'restore',$13)
         returning ${MASTER_ROW_COLUMNS}`,
        [
          account,
          resolved.rootDossierId,
          newVersion,
          targetMaster.title,
          targetMaster.formatLabel,
          targetMaster.markdown,
          JSON.stringify(structuredData),
          JSON.stringify(targetMaster.citations),
          JSON.stringify(targetMaster.disputesAndUnknowns),
          JSON.stringify(changeSummary),
          active,
          JSON.stringify(targetMaster.sourceRunIds),
          inputHash,
        ],
      )
    ).rows[0] as Record<string, unknown>;
    await client.query(
      `update research_case
          set active_master_version=$3,
              applied_seq=compile_seq,
              pending_trigger=null,
              next_at=now(),
              updated_at=now()
        where account_id=$1 and dossier_id=$2`,
      [account, resolved.rootDossierId, newVersion],
    );
    return readingFromRows(inserted, previousRow);
  });
}

export type MasterCompileWorkerOptions = {
  db: Database;
  kernelHome?: string;
  chatJson?: typeof magpieChatJson;
  magpieChatJson?: typeof magpieChatJson;
  pollMs?: number;
  logger?: (entry: Record<string, unknown>) => void;
};

export type MasterCompileWorker = {
  start(): Promise<void>;
  stop(): void;
  tick(): Promise<void>;
  runOnce(): Promise<void>;
};

/**
 * 定稿编译 worker（55a §2）：每 5s 扫描 reinlab_research_due_accounts()，
 * 先消费未通知来源信号（Swarm / Lab），再 FOR UPDATE SKIP LOCKED 领到期案卷编译。
 */
export function createMasterCompileWorker(
  options: MasterCompileWorkerOptions,
): MasterCompileWorker {
  const { db } = options;
  const chatJson = options.magpieChatJson ?? options.chatJson ?? magpieChatJson;
  const pollMs = options.pollMs ?? 5_000;
  const log =
    options.logger ??
    ((entry: Record<string, unknown>) =>
      console.error(JSON.stringify(entry)));
  let timer: ReturnType<typeof setInterval> | null = null;
  let active = true;
  let running = false;

  const consumeNotices = async (account: string): Promise<void> => {
    const deliveries = await db.withAccountSnapshot(account, async (client) =>
      (
        await client.query(
          `select run_id from swarm_delivery
            where account_id=$1 and archive_state='published' and not master_notified
            order by published_at nulls last, run_id
            limit 50`,
          [account],
        )
      ).rows.map((row) => String(row.run_id)),
    );
    for (const runId of deliveries) {
      try {
        await notifySourcePublished(db, account, "swarm", runId);
      } catch (error) {
        log({
          code: "MASTER_NOTIFY_SOURCE_FAILED",
          account,
          kind: "swarm",
          id: runId,
          message: String((error as Error)?.message ?? error).slice(0, 200),
        });
      }
    }
    const labs = await db.withAccountSnapshot(account, async (client) =>
      (
        await client.query(
          `select lab_run_id from research_auto_lab_run
            where account_id=$1 and state='completed'
              and (auto_fuse_master or fuse_requested) and not master_notified
            order by created_at asc, lab_run_id asc
            limit 50`,
          [account],
        )
      ).rows.map((row) => String(row.lab_run_id)),
    );
    for (const labRunId of labs) {
      try {
        await notifySourcePublished(db, account, "lab", labRunId);
      } catch (error) {
        log({
          code: "MASTER_NOTIFY_SOURCE_FAILED",
          account,
          kind: "lab",
          id: labRunId,
          message: String((error as Error)?.message ?? error).slice(0, 200),
        });
      }
    }
  };

  const scan = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const accounts = (
        await db.withSystem(async (client) =>
          (
            await client.query(
              "select account_id from reinlab_research_due_accounts()",
            )
          ).rows.map((row) => String(row.account_id)),
        )
      ).filter((account) => Boolean(account));
      for (const account of accounts) {
        if (!active) break;
        await consumeNotices(account);
        for (let step = 0; step < 4; step += 1) {
          if (!active) break;
          const claim = await claimNextDueCase(db, account);
          if (!claim) break;
          try {
            await processClaimedCase(db, account, claim, chatJson);
          } catch (error) {
            log({
              code: "MASTER_COMPILE_FAILED",
              account,
              dossierId: claim.rootDossierId,
              message: String((error as Error)?.message ?? error).slice(0, 200),
            });
          }
        }
      }
    } catch (error) {
      log({
        code: "MASTER_COMPILE_TICK_FAILED",
        message: String((error as Error)?.message ?? error).slice(0, 200),
      });
    } finally {
      running = false;
    }
  };

  return {
    async start() {
      if (timer) return;
      active = true;
      await scan();
      if (!active || timer) return;
      timer = setInterval(() => {
        if (!active) return;
        void scan();
      }, pollMs);
      timer.unref?.();
    },
    stop() {
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    tick: scan,
    runOnce: scan,
  };
}

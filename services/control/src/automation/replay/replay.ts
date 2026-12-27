import type pg from "pg";
import { Automation } from "@reinlab/contracts";
import type { Database } from "../../db/database";
import { ApiFailure } from "../../api/errors";
import {
  ENGINE_DIGEST,
  canonicalJson,
  hashCanonical,
  messageOf,
} from "../common";
import { CasStore, type CasPutResult } from "../trace/cas";
import {
  executeFlow,
  type DatasetRecord,
  type EngineOutcome,
  type EngineResult,
  type EngineNotification,
} from "../engine/engine";
import type { AlertStateSnapshot } from "../alerts/fsm";
import type { PythonSandboxRuntime } from "../engine/python";

export type FrozenManifest = {
  v: 1;
  asOf: string;
  runSeed: string;
  engineDigest: string;
  irHash: string;
  sources: {
    sourceId: string;
    queryHash: string;
    observedAt: string;
    watermark: string | null;
    schemaHash: string;
    rawRefs: string[];
    normalizedRefs: string[];
    status: string;
  }[];
  publicSources?: Array<Record<string, unknown>>;
  baselines: { dataset: string; asOf: string | null; maxAgeSec: number }[];
  windowStateRef: string;
  fsmBeforeRef: string;
  programs: string[];
  imageDigest: string;
  clock: string;
  timezone: "UTC";
  frozenInputs: {
    datasets: Record<string, DatasetRecord[]>;
    newObservationIds: string[] | null;
    fsmBefore: Record<string, AlertStateSnapshot>;
    programs: Record<string, string>;
  };
};

export type ArchivedResult = {
  v: 1;
  runId: string;
  summaryHash: string;
  outcomes: EngineOutcome[];
  notifications?: EngineNotification[];
  nodeTraceCas?: Record<string, string>;
};

export type EffectiveLabel = {
  runId: string;
  ruleId: string;
  entityKey: string;
  label: "golden_tp" | "fp" | "positive" | "negative";
  revision: number;
  evidenceRef: string;
};

export type CohortRun = {
  runId: string;
  runSeq: number;
  mode: string;
  version: number | null;
  rev: number;
  irHash: string;
  manifestCas: string | null;
  resultCas: string | null;
  ir: Automation.FlowIR;
};

export type CohortSnapshot = {
  labels: EffectiveLabel[];
  runs: CohortRun[];
  labelEpoch: number;
  historySeq: number;
  activeVersion: number | null;
  headRev: number;
};

export type ReplayTransitionRow = {
  runId: string;
  ruleId: string;
  entityKey: string;
  before: Automation.Verdict;
  after: Automation.Verdict;
  oldScore: number | null;
  newScore: number | null;
  why: string;
  traceRefs: string[];
};

export type ReplayExecutionResult = {
  summary: Automation.ReplayDiff;
  gate: Automation.ReleaseGate;
  matrix: Automation.ReplayDiff["matrix"];
  transitions: ReplayTransitionRow[];
  cohort: {
    runIds: string[];
    target: { runId: string; ruleId: string; entityKey: string } | null;
    candidateHash: string;
    manifests: {
      runId: string;
      manifestCas: string | null;
      resultCas: string | null;
      rev: number;
      irHash: string;
    }[];
  };
  cohortCas?: CasPutResult;
};

export async function loadEffectiveLabels(
  client: pg.PoolClient,
  account: string,
  dossierId: string,
): Promise<EffectiveLabel[]> {
  const rows = (
    await client.query(
      `select distinct on (run_id,rule_id,entity_key)
              run_id "runId", rule_id "ruleId", entity_key "entityKey",
              label, revision, evidence_ref "evidenceRef"
         from auto_label
        where account_id=$1 and dossier_id=$2
        order by run_id,rule_id,entity_key,revision desc`,
      [account, dossierId],
    )
  ).rows as EffectiveLabel[];
  return rows
    .map((r) => ({
      runId: String(r.runId),
      ruleId: String(r.ruleId),
      entityKey: String(r.entityKey),
      label: r.label,
      revision: Number(r.revision),
      evidenceRef: String(r.evidenceRef),
    }))
    .sort((a, b) =>
      a.runId !== b.runId
        ? a.runId.localeCompare(b.runId)
        : a.ruleId !== b.ruleId
          ? a.ruleId.localeCompare(b.ruleId)
          : a.entityKey.localeCompare(b.entityKey),
    );
}

export async function loadCohortSnapshotOn(
  client: pg.PoolClient,
  account: string,
  dossierId: string,
  target?: { runId: string; ruleId: string; entityKey: string } | null,
): Promise<CohortSnapshot> {
  const flowRow = (
    await client.query(
      `select label_epoch,history_seq,active_version,head_rev
         from auto_flow where account_id=$1 and dossier_id=$2`,
      [account, dossierId],
    )
  ).rows[0];
  if (!flowRow) throw new ApiFailure("FLOW_NOT_FOUND", 404, "自动化流程不存在。");
  const labels = await loadEffectiveLabels(client, account, dossierId);
  const runIds = new Set<string>();
  for (const label of labels) runIds.add(label.runId);
  if (target?.runId) runIds.add(target.runId);
  const recent = (
    await client.query(
      `select r.run_id
         from auto_run r
        where r.account_id=$1 and r.dossier_id=$2 and r.state='succeeded'
          and r.mode in ('bootstrap','live')
          and not exists(
            select 1 from auto_outcome o
             where o.account_id=r.account_id and o.run_id=r.run_id and o.hit
          )
        order by r.run_seq desc limit 20`,
      [account, dossierId],
    )
  ).rows as { run_id: string }[];
  for (const row of recent) runIds.add(String(row.run_id));
  const ids = [...runIds];
  let runs: CohortRun[] = [];
  if (ids.length) {
    const rows = (
      await client.query(
        `select r.run_id "runId", r.run_seq "runSeq", r.mode, r.version, r.rev,
                r.ir_hash "irHash", r.input_manifest_cas "manifestCas",
                r.result_cas "resultCas", rev.ir
           from auto_run r
           join auto_revision rev
             on rev.account_id=r.account_id and rev.dossier_id=r.dossier_id and rev.rev=r.rev
          where r.account_id=$1 and r.dossier_id=$2 and r.run_id = any($3::uuid[])
            and r.state='succeeded'
          order by r.run_seq asc, r.run_id asc`,
        [account, dossierId, ids],
      )
    ).rows;
    runs = rows.map((row) => ({
      runId: String(row.runId),
      runSeq: Number(row.runSeq),
      mode: String(row.mode),
      version: row.version === null ? null : Number(row.version),
      rev: Number(row.rev),
      irHash: String(row.irHash),
      manifestCas: row.manifestCas ? String(row.manifestCas) : null,
      resultCas: row.resultCas ? String(row.resultCas) : null,
      ir: row.ir as Automation.FlowIR,
    }));
  }
  return {
    labels,
    runs,
    labelEpoch: Number(flowRow.label_epoch ?? 0),
    historySeq: Number(flowRow.history_seq ?? 0),
    activeVersion: flowRow.active_version === null ? null : Number(flowRow.active_version),
    headRev: Number(flowRow.head_rev ?? 0),
  };
}

export async function loadCohortSnapshot(
  db: Database,
  account: string,
  dossierId: string,
  target?: { runId: string; ruleId: string; entityKey: string } | null,
): Promise<CohortSnapshot> {
  return db.withAccountSnapshot(account, (client) =>
    loadCohortSnapshotOn(client, account, dossierId, target),
  );
}

export function basisHashOf(
  snapshot: CohortSnapshot,
  input: {
    draftHash: string;
    baseVersion: number | null;
    rev: number;
  },
): string {
  return hashCanonical({
    engineDigest: ENGINE_DIGEST,
    draftHash: input.draftHash,
    baseVersion: input.baseVersion,
    rev: input.rev,
    labelEpoch: snapshot.labelEpoch,
    historySeq: snapshot.historySeq,
    labels: snapshot.labels.map((l) => ({
      runId: l.runId,
      ruleId: l.ruleId,
      entityKey: l.entityKey,
      label: l.label,
      revision: l.revision,
      evidenceRef: l.evidenceRef,
    })),
    cohort: snapshot.runs.map((r) => ({
      runId: r.runId,
      runSeq: r.runSeq,
      rev: r.rev,
      irHash: r.irHash,
      manifestCas: r.manifestCas,
      resultCas: r.resultCas,
    })),
  });
}

export async function computeCurrentBasisOn(
  client: pg.PoolClient,
  account: string,
  dossierId: string,
  input: {
    draftHash: string;
    baseVersion: number | null;
    rev: number;
    target?: { runId: string; ruleId: string; entityKey: string } | null;
  },
): Promise<{ basisHash: string; snapshot: CohortSnapshot }> {
  const snapshot = await loadCohortSnapshotOn(client, account, dossierId, input.target ?? null);
  return {
    snapshot,
    basisHash: basisHashOf(snapshot, {
      draftHash: input.draftHash,
      baseVersion: input.baseVersion,
      rev: input.rev,
    }),
  };
}

export async function computeCurrentBasis(
  db: Database,
  account: string,
  dossierId: string,
  input: {
    draftHash: string;
    baseVersion: number | null;
    rev: number;
    target?: { runId: string; ruleId: string; entityKey: string } | null;
  },
): Promise<{ basisHash: string; snapshot: CohortSnapshot }> {
  return db.withAccountSnapshot(account, (client) =>
    computeCurrentBasisOn(client, account, dossierId, input),
  );
}

function ruleConfigOf(ir: Automation.FlowIR, ruleId: string): Automation.RuleEvalConfig | null {
  const node = ir.nodes.find((n) => n.kind === "rule_eval" && n.config.ruleId === ruleId);
  return node && node.kind === "rule_eval" ? node.config : null;
}

function outcomeKey(ruleId: string, entityKey: string): string {
  return `${ruleId}\u0000${entityKey}`;
}

function verdictOf(
  label: EffectiveLabel | undefined,
  originalHit: boolean,
  candidateHit: boolean,
  unknownOriginal: boolean,
  unknownCandidate: boolean,
): { before: Automation.Verdict; after: Automation.Verdict } {
  if (unknownOriginal && unknownCandidate)
    return { before: "UNKNOWN", after: "UNKNOWN" };
  const beforeKind = label?.label;
  const before = unknownOriginal
    ? "UNKNOWN"
    : beforeKind === "golden_tp" || beforeKind === "positive"
      ? originalHit
        ? "TP"
        : "FN"
      : beforeKind === "fp" || beforeKind === "negative"
        ? originalHit
          ? "FP"
          : "TN"
        : originalHit
          ? "U+"
          : "U-";
  const after = unknownCandidate
    ? "UNKNOWN"
    : beforeKind === "golden_tp" || beforeKind === "positive"
      ? candidateHit
        ? "TP"
        : "FN"
      : beforeKind === "fp" || beforeKind === "negative"
        ? candidateHit
          ? "FP"
          : "TN"
        : candidateHit
          ? "U+"
          : "U-";
  return { before, after };
}

function improved(before: Automation.Verdict, after: Automation.Verdict): boolean {
  if (before === after) return false;
  if (before === "FP" && after === "TN") return true;
  if (before === "FN" && after === "TP") return true;
  if (before === "UNKNOWN" && after !== "UNKNOWN") return true;
  if ((before === "U+" || before === "FP" || before === "TP") && after === "U-") return true;
  return false;
}

export type ExecuteReplayInput = {
  db: Database;
  cas: CasStore;
  account: string;
  dossierId: string;
  candidateIr: Automation.FlowIR;
  candidateHash: string;
  baseVersion: number | null;
  rev: number;
  target?: { runId: string; ruleId: string; entityKey: string } | null;
  python?: PythonSandboxRuntime;
  programs?: Record<string, string>;
  writeCohortCas?: boolean;
};

function publicSummaries(
  manifest: FrozenManifest,
): Record<string, Record<string, unknown>> | null {
  if (!Array.isArray(manifest.publicSources) || !manifest.publicSources.length) return null;
  const out: Record<string, Record<string, unknown>> = {};
  for (const raw of manifest.publicSources) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const key =
      typeof entry.datasetKey === "string"
        ? entry.datasetKey
        : typeof entry.connector === "string"
          ? `public:${entry.connector}`
          : null;
    if (!key) continue;
    const { requests, rawBody, ...summary } = entry;
    void rawBody;
    out[key] = {
      ...summary,
      requestCount: Array.isArray(requests) ? requests.length : 0,
    };
  }
  return Object.keys(out).length ? out : null;
}

export async function executeReplay(input: ExecuteReplayInput): Promise<ReplayExecutionResult> {
  const snapshot = await loadCohortSnapshot(input.db, input.account, input.dossierId, input.target ?? null);
  const labelMap = new Map<string, EffectiveLabel>();
  for (const label of snapshot.labels)
    labelMap.set(`${label.runId}\u0000${label.ruleId}\u0000${label.entityKey}`, label);
  const transitions: ReplayTransitionRow[] = [];
  const matrix = new Map<string, number>();
  const missing: string[] = [];
  const pythonRuntime: PythonSandboxRuntime = {
    ...(input.python ?? {}),
    replay: true,
  };

  for (const run of snapshot.runs) {
    const runLabels = snapshot.labels.filter((l) => l.runId === run.runId);
    let manifest: FrozenManifest | null = null;
    let archived: ArchivedResult | null = null;
    if (!run.manifestCas || !run.resultCas) {
      missing.push(`MISSING_FROZEN_INPUT:${run.runId}`);
    } else {
      try {
        manifest = await input.cas.getJson<FrozenManifest>(run.manifestCas);
        archived = await input.cas.getJson<ArchivedResult>(run.resultCas);
      } catch (error) {
        missing.push(`CAS_READ_FAILED:${run.runId}:${messageOf(error).slice(0, 80)}`);
      }
    }
    if (!manifest || !archived) {
      for (const label of runLabels) {
        transitions.push({
          runId: run.runId,
          ruleId: label.ruleId,
          entityKey: label.entityKey,
          before: "UNKNOWN",
          after: "UNKNOWN",
          oldScore: null,
          newScore: null,
          why: "冻结输入或归档结果缺失，无法重放该运行。",
          traceRefs: [],
        });
        const mkey = "UNKNOWN->UNKNOWN";
        matrix.set(mkey, (matrix.get(mkey) ?? 0) + 1);
      }
      continue;
    }
    const frozen = manifest.frozenInputs;
    const programs = { ...(manifest.frozenInputs.programs ?? {}), ...(input.programs ?? {}) };
    let original: EngineResult | null = null;
    let candidate: EngineResult | null = null;
    let originalError: string | null = null;
    let candidateError: string | null = null;
    try {
      original = await executeFlow({
        ir: run.ir,
        runId: run.runId,
        runSeed: manifest.runSeed,
        asOf: manifest.asOf,
        namespace: `replay:original:${run.runId}`,
        datasets: frozen.datasets,
        newObservationIds: frozen.newObservationIds,
        fsmBefore: frozen.fsmBefore,
        effectiveSuppressions: run.ir.suppressedSentinels,
        deliverNotification: () => false,
        programs,
        python: pythonRuntime,
        ...(publicSummaries(manifest)
          ? { publicSources: publicSummaries(manifest) }
          : {}),
      });
      if (original.summaryHash !== archived.summaryHash)
        missing.push(`SUMMARY_MISMATCH:${run.runId}`);
    } catch (error) {
      originalError = messageOf(error);
      missing.push(`ORIGINAL_REPLAY_FAILED:${run.runId}:${originalError.slice(0, 100)}`);
    }
    try {
      candidate = await executeFlow({
        ir: input.candidateIr,
        runId: run.runId,
        runSeed: manifest.runSeed,
        asOf: manifest.asOf,
        namespace: `replay:candidate:${run.runId}`,
        datasets: frozen.datasets,
        newObservationIds: frozen.newObservationIds,
        fsmBefore: frozen.fsmBefore,
        effectiveSuppressions: input.candidateIr.suppressedSentinels,
        deliverNotification: () => false,
        programs,
        python: pythonRuntime,
        ...(publicSummaries(manifest)
          ? { publicSources: publicSummaries(manifest) }
          : {}),
      });
    } catch (error) {
      candidateError = messageOf(error);
      missing.push(`CANDIDATE_REPLAY_FAILED:${run.runId}:${candidateError.slice(0, 100)}`);
    }
    const originalMap = new Map<string, EngineOutcome>();
    if (original) for (const o of original.outcomes) originalMap.set(outcomeKey(o.ruleId, o.entityKey), o);
    const candidateMap = new Map<string, EngineOutcome>();
    if (candidate) for (const o of candidate.outcomes) candidateMap.set(outcomeKey(o.ruleId, o.entityKey), o);
    const keys = new Set<string>();
    for (const key of originalMap.keys()) keys.add(key);
    for (const key of candidateMap.keys()) keys.add(key);
    for (const label of runLabels) keys.add(outcomeKey(label.ruleId, label.entityKey));
    for (const key of [...keys].sort()) {
      const [ruleId = "", entityKey = ""] = key.split("\u0000");
      const origOutcome = originalMap.get(key) ?? null;
      const candOutcome = candidateMap.get(key) ?? null;
      const label = labelMap.get(`${run.runId}\u0000${ruleId}\u0000${entityKey}`);
      const unknownOriginal = !original;
      const unknownCandidate = !candidate;
      const { before, after } = verdictOf(
        label,
        origOutcome?.hit === true,
        candOutcome?.hit === true,
        unknownOriginal,
        unknownCandidate,
      );
      const oldRule = ruleConfigOf(run.ir, ruleId);
      const candRule = ruleConfigOf(input.candidateIr, ruleId);
      const whyParts: string[] = [];
      if (label) whyParts.push(`标签 ${label.label}（rev ${label.revision}）`);
      else whyParts.push("未标注实体");
      if (oldRule && candRule && oldRule.threshold !== candRule.threshold)
        whyParts.push(`阈值 ${oldRule.threshold}→${candRule.threshold}`);
      if (oldRule && !candRule) whyParts.push(`候选已删除规则 ${ruleId}`);
      if (origOutcome && !candOutcome && candidate)
        whyParts.push("候选未命中（过滤或规则未产出该实体）");
      if (origOutcome?.hit !== undefined && candOutcome?.hit !== undefined)
        whyParts.push(
          `原命中=${String(origOutcome.hit)} 候选命中=${String(candOutcome.hit)}`,
        );
      if (originalError) whyParts.push("原版本重放失败");
      if (candidateError) whyParts.push("候选重放失败");
      const traceRefs: string[] = [];
      if (run.manifestCas) traceRefs.push(run.manifestCas);
      if (run.resultCas) traceRefs.push(run.resultCas);
      let why = whyParts.join("；").slice(0, 1000);
      if (input.target && input.target.runId === run.runId && input.target.ruleId === ruleId && input.target.entityKey === entityKey) {
        if (!improved(before, after)) why = `目标未改善：${before}→${after}；${why}`;
      }
      transitions.push({
        runId: run.runId,
        ruleId,
        entityKey,
        before,
        after,
        oldScore: origOutcome?.score ?? null,
        newScore: candOutcome?.score ?? null,
        why,
        traceRefs,
      });
      const mkey = `${before}->${after}`;
      matrix.set(mkey, (matrix.get(mkey) ?? 0) + 1);
    }
  }

  // 标签全集并入：若某标签所在运行未出现在 cohort，仍单列 UNKNOWN。
  for (const label of snapshot.labels) {
    const exists = transitions.some(
      (t) =>
        t.runId === label.runId &&
        t.ruleId === label.ruleId &&
        t.entityKey === label.entityKey,
    );
    if (!exists) {
      transitions.push({
        runId: label.runId,
        ruleId: label.ruleId,
        entityKey: label.entityKey,
        before: "UNKNOWN",
        after: "UNKNOWN",
        oldScore: null,
        newScore: null,
        why: "标签对应运行不在可重放历史集合内。",
        traceRefs: [],
      });
      matrix.set("UNKNOWN->UNKNOWN", (matrix.get("UNKNOWN->UNKNOWN") ?? 0) + 1);
      missing.push(`LABEL_RUN_MISSING:${label.runId}:${label.ruleId}:${label.entityKey}`);
    }
  }
  transitions.sort((a, b) =>
    a.runId !== b.runId
      ? a.runId.localeCompare(b.runId)
      : a.ruleId !== b.ruleId
        ? a.ruleId.localeCompare(b.ruleId)
        : a.entityKey.localeCompare(b.entityKey),
  );
  const goldenLabels = snapshot.labels.filter((l) => l.label === "golden_tp");
  let goldenTpMissed = 0;
  for (const label of goldenLabels) {
    const t = transitions.find(
      (x) =>
        x.runId === label.runId &&
        x.ruleId === label.ruleId &&
        x.entityKey === label.entityKey,
    );
    if (!t) {
      missing.push(`GOLDEN_TP_MISSING_TRANSITION:${label.runId}:${label.ruleId}:${label.entityKey}`);
      continue;
    }
    if (t.after !== "TP") {
      if (t.after === "UNKNOWN")
        missing.push(`GOLDEN_TP_UNKNOWN:${label.runId}:${label.ruleId}:${label.entityKey}`);
      else goldenTpMissed += 1;
    }
  }
  const dedupMissing = [...new Set(missing)].sort();
  const status: Automation.ReleaseGate["status"] =
    goldenTpMissed > 0
      ? "BLOCKED_TP_REGRESSION"
      : dedupMissing.length > 0
        ? "BLOCKED_INCOMPLETE"
        : "PASS";
  const basisHash = basisHashOf(snapshot, {
    draftHash: input.candidateHash,
    baseVersion: input.baseVersion,
    rev: input.rev,
  });
  const gate: Automation.ReleaseGate = {
    status,
    goldenTpTotal: goldenLabels.length,
    goldenTpMissed,
    missing: dedupMissing,
    basisHash,
  };
  const matrixOut = [...matrix.entries()]
    .map(([key, count]) => {
      const [before, after] = key.split("->") as [Automation.Verdict, Automation.Verdict];
      return { before, after, count };
    })
    .sort((a, b) =>
      a.before !== b.before
        ? a.before.localeCompare(b.before)
        : a.after.localeCompare(b.after),
    );
  let targetTransition: Automation.Transition | null = null;
  if (input.target) {
    const found = transitions.find(
      (t) =>
        t.runId === input.target!.runId &&
        t.ruleId === input.target!.ruleId &&
        t.entityKey === input.target!.entityKey,
    );
    if (found) {
      targetTransition = {
        runId: found.runId,
        ruleId: found.ruleId,
        entityKey: found.entityKey,
        before: found.before,
        after: found.after,
        oldScore: found.oldScore,
        newScore: found.newScore,
        why: found.why,
        traceRefs: found.traceRefs,
      };
    }
  }
  const cohort = {
    runIds: snapshot.runs.map((r) => r.runId),
    target: input.target ?? null,
    candidateHash: input.candidateHash,
    manifests: snapshot.runs.map((r) => ({
      runId: r.runId,
      manifestCas: r.manifestCas,
      resultCas: r.resultCas,
      rev: r.rev,
      irHash: r.irHash,
    })),
  };
  let cohortCas: CasPutResult | undefined;
  if (input.writeCohortCas !== false) {
    cohortCas = await input.cas.putJson({ v: 1, ...cohort, basisHash });
  }
  const summary: Automation.ReplayDiff = {
    diffId: "",
    baseVersion: input.baseVersion,
    draftHash: input.candidateHash,
    runCount: snapshot.runs.length,
    matrix: matrixOut,
    target: targetTransition,
    releaseGate: gate,
  };
  return { summary, gate, matrix: matrixOut, transitions, cohort, ...(cohortCas ? { cohortCas } : {}) };
}

export function assertFlowPublishableState(input: {
  revisionHash: string;
  draftHash: string;
  baseVersion: number | null;
  activeVersion: number | null;
  headRev: number;
  rev: number;
  storedGate: Automation.ReleaseGate;
  recomputedBasisHash: string;
  replayDraftHash: string;
  replayRev: number;
  replayBaseVersion: number | null;
}): void {
  if (
    input.draftHash !== input.revisionHash ||
    input.baseVersion !== input.activeVersion ||
    input.headRev !== input.rev ||
    input.replayDraftHash !== input.draftHash ||
    input.replayRev !== input.rev ||
    input.replayBaseVersion !== input.baseVersion ||
    input.storedGate.basisHash !== input.recomputedBasisHash
  ) {
    throw new ApiFailure("STALE", 409, "发布依据已过期：草稿、标签、纳入历史或运行时发生变化，请重新回放。", {
      gate: { ...input.storedGate, status: "STALE" },
    });
  }
  if (input.storedGate.status !== "PASS") {
    const code =
      input.storedGate.status === "BLOCKED_TP_REGRESSION"
        ? "BLOCKED_TP_REGRESSION"
        : "BLOCKED_INCOMPLETE";
    throw new ApiFailure(code, 409, "回放门禁未通过，禁止发布。", {
      gate: input.storedGate,
      firstFailureKey: input.storedGate.missing[0] ?? null,
    });
  }
}

export function canonicalOutcomeSummaryHash(outcomes: EngineOutcome[]): string {
  return hashCanonical({
    outcomes: [...outcomes]
      .sort((a, b) =>
        a.ruleId !== b.ruleId
          ? a.ruleId.localeCompare(b.ruleId)
          : a.entityKey.localeCompare(b.entityKey),
      )
      .map((o) => ({
        ruleId: o.ruleId,
        entityKey: o.entityKey,
        hit: o.hit,
        wouldNotify: o.wouldNotify,
        score: o.score,
        decisionAt: o.decisionAt,
      })),
  });
}

export function replayTerminalVerdicts(transitions: ReplayTransitionRow[]): Array<{
  before: Automation.Verdict;
  after: Automation.Verdict;
  count: number;
}> {
  const map = new Map<string, number>();
  for (const t of transitions) {
    const key = `${t.before}->${t.after}`;
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return [...map.entries()].map(([key, count]) => {
    const [before, after] = key.split("->") as [Automation.Verdict, Automation.Verdict];
    return { before, after, count };
  });
}

export function stableJson(v: unknown): string {
  return canonicalJson(v);
}

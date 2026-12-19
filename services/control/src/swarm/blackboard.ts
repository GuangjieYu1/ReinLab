import { createHash, randomUUID } from "node:crypto";
import { buildCoverage, coverageGaps } from "./coverage";
import type pg from "pg";
import type {
  Claim,
  ClaimStatus,
  Evidence,
  Review,
  SourceTier,
  SwarmReport,
  SwarmRoute,
  ValidWindow,
} from "@reinlab/contracts";

/** 结论依据（契约里是 Claim["basis"]）。 */
type Basis = Claim["basis"];
/** 路线就是契约里的 SwarmRoute（插件登记的那份）。 */
type SwarmApproach = SwarmRoute;
import { ApiFailure } from "../api/errors";

/**
 * 群研黑板（design/prd/12-swarm.md §4、§5；14-swarm-mvp2-brief.md）。
 *
 * 这里只做研究语义：结论、证据、引用关系、路线登记、提交幂等、阶段可见范围。
 * 执行任务的身份与状态仍然只由 DSH 任务板持有（提交落库之后，插件再去完成任务）。
 */

export const BASIS = ["checked_fact", "source_claim", "inference", "observation"] as const;
const MAX_EVIDENCE_PER_SUBMISSION = 40;
const MAX_TEXT = 8000;

const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export type EvidenceInput = {
  source: Evidence["source"];
  locator: Evidence["locator"];
  access: Evidence["access"];
  how: string;
  /** 来路；不填就按控制面见过的网址自动判（search / citation / known-url）。 */
  discovery?: Evidence["discovery"] | null;
  /** v2 凭证与来源判据（旧调用不传）。 */
  docId?: string | null;
  probeId?: string | null;
  sourceLevel?: string | null;
  sourceCriterion?: string | null;
  sourceTier?: SourceTier | null;
  observedAt?: string | null;
};

/**
 * 证据去重键：来源（种类 + 标识 + 版本）+ 定位（章节 / 表号 / 图号 + 摘句）。
 * 页码不进键——用户定的是「章节 + 摘句」即可，缺页码不能降级，也不能为凑页码编造。
 */
export function evidenceKey(input: EvidenceInput): string {
  const source = obj(input.source);
  const locator = obj(input.locator);
  // v2：补 docId、probeId 与页定位，避免同 URL 跨目标/跨页丢掉凭证。
  const raw = [
    String(source.kind ?? ""),
    String(source.ref ?? ""),
    String(source.version ?? ""),
    String(locator.section ?? ""),
    String(locator.lines ?? ""),
    String(locator.quote ?? ""),
    String(locator.page ?? ""),
    String(input.docId ?? ""),
    String(input.probeId ?? ""),
  ].join("\u0001");
  return createHash("sha256").update(raw).digest("hex").slice(0, 40);
}

/** 把工具参数整理成一条证据；缺来源或摘句就拒，不记半条。 */
export function readEvidence(value: unknown): EvidenceInput {
  const input = obj(value);
  const source = obj(input.source);
  const kind = str(source.kind) ?? "other";
  if (!["paper", "web", "code", "data", "proof", "other", "geo_point"].includes(kind))
    throw new ApiFailure("EVIDENCE_INVALID", 400, "证据来源类型不对。");
  const ref = str(source.ref);
  const title = str(source.title);
  if (!ref || !title)
    throw new ApiFailure("EVIDENCE_INVALID", 400, "证据要有来源标识（arXiv 号 / DOI / URL / 资产 id）和标题。");
  const locatorRaw = input.locator === null || input.locator === undefined ? null : obj(input.locator);
  const locator = locatorRaw
    ? {
        ...(Number.isSafeInteger(Number(locatorRaw.page)) && Number(locatorRaw.page) > 0
          ? { page: Number(locatorRaw.page) }
          : {}),
        ...(str(locatorRaw.section) ? { section: str(locatorRaw.section)! } : {}),
        ...(str(locatorRaw.lines) ? { lines: str(locatorRaw.lines)! } : {}),
        ...(str(locatorRaw.quote) ? { quote: str(locatorRaw.quote)!.slice(0, 1200) } : {}),
      }
    : null;
  const access = str(input.access) ?? "full_text";
  if (!["full_text", "abstract_only", "unavailable"].includes(access))
    throw new ApiFailure("EVIDENCE_INVALID", 400, "证据可得性只能是 full_text / abstract_only / unavailable。");
  const how = str(input.how);
  if (!how) throw new ApiFailure("EVIDENCE_INVALID", 400, "证据要写清怎么拿到的（检索 / 下载 / 实测）。");
  const docId = str(input.docId ?? input.doc_id);
  const probeId = str(input.probeId ?? input.probe_id);
  const sourceLevel = str(input.sourceLevel ?? input.source_level ?? source.level);
  const sourceCriterion = str(input.sourceCriterion ?? input.source_criterion ?? source.criterion);
  const sourceTierRaw = str(input.sourceTier ?? input.source_tier ?? source.tier);
  const sourceTier: SourceTier | null =
    sourceTierRaw && ["official", "ota_platform", "user_experience", "academic", "unknown"].includes(sourceTierRaw)
      ? (sourceTierRaw as SourceTier)
      : null;
  const observedRaw = str(input.observedAt ?? input.observed_at);
  const observedAt =
    observedRaw && Number.isFinite(Date.parse(observedRaw)) ? new Date(observedRaw).toISOString() : null;
  const discoveryRaw = str(input.discovery);
  const discovery =
    discoveryRaw && ["search", "known-url", "citation"].includes(discoveryRaw)
      ? (discoveryRaw as Evidence["discovery"])
      : null;
  return {
    source: {
      kind: kind as Evidence["source"]["kind"],
      title: title.slice(0, 300),
      ref: ref.slice(0, 300),
      ...(str(source.assetId) ? { assetId: str(source.assetId)! } : {}),
      ...(str(source.version) ? { version: str(source.version)! } : {}),
    },
    locator,
    access: access as Evidence["access"],
    how: how.slice(0, 300),
    ...(discovery ? { discovery } : {}),
    ...(docId ? { docId: docId.slice(0, 200) } : {}),
    ...(probeId ? { probeId: probeId.slice(0, 200) } : {}),
    ...(sourceLevel ? { sourceLevel: sourceLevel.slice(0, 120) } : {}),
    ...(sourceCriterion ? { sourceCriterion: sourceCriterion.slice(0, 300) } : {}),
    ...(sourceTier ? { sourceTier } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

/**
 * 结论的可见范围：discovery 前 2 轮独立探索只对负责人和审查者开放；
 * 跨过独立/交叉屏障后、或 audit/supplement 模式下对全队开放。
 * 旧单参调用保持原语义（前 2 轮 lead_reviewers，之后 all）。
 */
export function visibilityFor(
  round: number,
  barrierCrossedAt?: string | Date | null,
  contractMode?: "discovery" | "audit" | "supplement" | string | null,
): Claim["visibility"] {
  if (contractMode === "audit" || contractMode === "supplement") return "all";
  if (barrierCrossedAt) return "all";
  if (contractMode === "discovery") return "lead_reviewers";
  return round <= 2 ? "lead_reviewers" : "all";
}

type Client = pg.PoolClient;

export type SubmissionResult = {
  submissionId: string;
  claimIds: string[];
  evidenceIds: string[];
  postIds: string[];
  /** 审查类提交回带这条 review。 */
  reviewId?: string;
  repeated?: boolean;
  warnings?: string[];
  acceptedEvidenceCount?: number;
  rejectedEvidenceCount?: number;
};

/** 按 submission_id 幂等：命中就原样返回上一次的结果。 */
export async function findSubmission(
  client: Client,
  account: string,
  runId: string,
  submissionId: string,
): Promise<SubmissionResult | null> {
  const row = (
    await client.query(
      "select result from swarm_submission where account_id=$1 and run_id=$2 and submission_id=$3",
      [account, runId, submissionId],
    )
  ).rows[0];
  return row ? ({ ...(row.result as SubmissionResult), repeated: true } as SubmissionResult) : null;
}

export async function recordSubmission(
  client: Client,
  input: {
    account: string;
    runId: string;
    submissionId: string;
    member: string;
    kind: string;
    result: SubmissionResult;
  },
): Promise<void> {
  await client.query(
    `insert into swarm_submission(account_id,run_id,submission_id,member,kind,result)
     values($1,$2,$3,$4,$5,$6)`,
    [input.account, input.runId, input.submissionId, input.member, input.kind, JSON.stringify(input.result)],
  );
}

/** 网址规范化（只做无损项：协议/主机小写、去默认端口）。保留路径/查询，不按站点宽放。 */
function normalizeDiscoveryUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === "https:" && url.port === "443") url.port = "";
    if (url.protocol === "http:" && url.port === "80") url.port = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

/** 仅保留 GitHub 仓库页与 raw.githubusercontent.com 同 owner/repo 的窄兼容（不做同域宽放）。 */
function githubAssetPair(a: string, b: string): boolean {
  const parse = (value: string): URL | null => {
    try {
      return new URL(value.trim());
    } catch {
      return null;
    }
  };
  const ua = parse(a);
  const ub = parse(b);
  if (!ua || !ub) return false;
  const repoOf = (url: URL): { repo: string; host: string } | null => {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const segments = url.pathname.split("/").filter(Boolean);
    if ((host === "github.com" || host === "raw.githubusercontent.com") && segments.length >= 2)
      return { repo: `${segments[0]}/${segments[1]}`.toLowerCase(), host };
    return null;
  };
  const ra = repoOf(ua);
  const rb = repoOf(ub);
  if (!ra || !rb || ra.repo !== rb.repo) return false;
  return (
    (ra.host === "github.com" && rb.host === "raw.githubusercontent.com") ||
    (ra.host === "raw.githubusercontent.com" && rb.host === "github.com")
  );
}

/**
 * 判这条证据的来路（18 广度返工 + 第二批收紧）：
 * - 网址在「搜索结果」里出现过 → search；
 * - 网址在「已抓页面里的外链 / 引用」里出现过 → citation；
 * - 都没有 → known-url（早就知道、直接抓的）。
 * 只做无损 URL 规范化后精确匹配；不能因为同域名、不同路径就判成 search/citation。
 */
export async function inferDiscovery(
  client: Client,
  account: string,
  runId: string,
  source: Evidence["source"],
): Promise<Evidence["discovery"]> {
  const refs = [source.ref, source.assetId]
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter(Boolean);
  if (!refs.length) return "known-url";
  const normalizedRefs = refs
    .map(normalizeDiscoveryUrl)
    .filter((entry): entry is string => Boolean(entry));
  const hits = (
    await client.query(
      "select url, kind from swarm_source_hit where account_id=$1 and run_id=$2",
      [account, runId],
    )
  ).rows as Array<{ url: string; kind: string }>;
  const matches = (kind: string) =>
    hits.some((hit) => {
      if (String(hit.kind) !== kind) return false;
      const raw = typeof hit.url === "string" ? hit.url : "";
      const hitNorm = normalizeDiscoveryUrl(raw);
      if (hitNorm && normalizedRefs.includes(hitNorm)) return true;
      if (refs.includes(raw.trim())) return true;
      return refs.some((ref) => githubAssetPair(raw, ref));
    });
  if (matches("search")) return "search";
  if (matches("citation")) return "citation";
  return "known-url";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 记一条证据；同来源 + 同版本 + 同定位已经有就复用那一条（引用关系另外记）。
 * 返回证据 id 和它是不是新记的。
 */
export async function putEvidence(
  client: Client,
  input: { account: string; runId: string; submissionId: string; evidence: EvidenceInput },
): Promise<{ id: string; created: boolean; evidence: Evidence }> {
  const key = evidenceKey(input.evidence);
  const existing = (
    await client.query(
      "select * from swarm_evidence where account_id=$1 and run_id=$2 and dedupe_key=$3",
      [input.account, input.runId, key],
    )
  ).rows[0];
  if (existing) {
    return {
      id: String(existing.id),
      created: false,
      evidence: evidenceRow(existing as Record<string, unknown>),
    };
  }
  const id = randomUUID();
  const discovery =
    input.evidence.discovery ?? (await inferDiscovery(client, input.account, input.runId, input.evidence.source));
  const probeId = input.evidence.probeId ?? null;
  if (probeId && !UUID_RE.test(probeId))
    throw new ApiFailure("EVIDENCE_INVALID", 400, "证据的 probeId 不是合法 UUID。");
  const observedAt =
    input.evidence.observedAt && Number.isFinite(Date.parse(input.evidence.observedAt))
      ? new Date(input.evidence.observedAt).toISOString()
      : null;
  await client.query(
    `insert into swarm_evidence(
       id,account_id,run_id,submission_id,source,locator,access,how,dedupe_key,discovery,
       doc_id,probe_id,source_level,source_criterion,observed_at
     ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::uuid,$13,$14,$15::timestamptz)`,
    [
      id,
      input.account,
      input.runId,
      input.submissionId,
      JSON.stringify(input.evidence.source),
      input.evidence.locator ? JSON.stringify(input.evidence.locator) : null,
      input.evidence.access,
      input.evidence.how,
      key,
      discovery ?? null,
      input.evidence.docId ?? null,
      probeId,
      input.evidence.sourceLevel ?? null,
      input.evidence.sourceCriterion ?? null,
      observedAt,
    ],
  );
  if (input.evidence.sourceTier) {
    await client.query(
      `insert into swarm_meta(account_id,run_id,kind,ref_id,data)
       values($1,$2,'evidence',$3,$4::jsonb)
       on conflict (account_id,run_id,kind,ref_id) do update
         set data = swarm_meta.data || excluded.data`,
      [input.account, input.runId, id, JSON.stringify({ sourceTier: input.evidence.sourceTier })],
    );
  }
  const { discovery: ignoredExplicit, ...evidenceRest } = input.evidence;
  void ignoredExplicit;
  return {
    id,
    created: true,
    evidence: { id, ...evidenceRest, ...(discovery ? { discovery } : {}) } as Evidence,
  };
}

export type ClaimInput = {
  text: string;
  conditions: string[];
  basis: Basis;
  claimId?: string | null;
  negative?: Claim["negative"];
  targetId?: string | null;
  dimensionIds?: string[];
  scope?: string | null;
  validWindow?: ValidWindow | null;
};

export type ClaimMeta = {
  targetId?: string | null;
  dimensionIds?: string[];
  scope?: string | null;
  validWindow?: ValidWindow | null;
};

const readStringList = (value: unknown, limit = 64): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const item = str(entry);
    if (item && !out.includes(item)) out.push(item);
    if (out.length >= limit) break;
  }
  return out;
};

const readValidWindow = (value: unknown): ValidWindow | null => {
  if (value === null || value === undefined) return null;
  const raw = obj(value);
  const window: ValidWindow = {};
  for (const key of ["from", "to", "asOf", "reason"] as const) {
    const text = str(raw[key]);
    if (text) window[key] = text.slice(0, 300);
  }
  if (typeof raw.open === "boolean") window.open = raw.open;
  return Object.keys(window).length ? window : null;
};

const metaFromClaimInput = (claim: ClaimInput): ClaimMeta => {
  const meta: ClaimMeta = {};
  if (claim.targetId !== undefined) meta.targetId = claim.targetId;
  if (claim.dimensionIds !== undefined) meta.dimensionIds = claim.dimensionIds;
  if (claim.scope !== undefined) meta.scope = claim.scope;
  if (claim.validWindow !== undefined) meta.validWindow = claim.validWindow;
  return meta;
};

const mergeClaimMeta = (claim: Claim, meta: ClaimMeta | undefined): Claim => {
  if (!meta) return claim;
  // 新列优先；只有旧行缺列/null 时才用 swarm_meta(kind='claim') 的旧副本补齐。
  const merged: Claim = { ...claim };
  if (
    (merged.targetId === undefined || merged.targetId === null) &&
    meta.targetId !== undefined &&
    meta.targetId !== null
  )
    merged.targetId = meta.targetId;
  if (merged.dimensionIds === undefined && meta.dimensionIds !== undefined)
    merged.dimensionIds = meta.dimensionIds;
  if (
    (merged.scope === undefined || merged.scope === null) &&
    meta.scope !== undefined &&
    meta.scope !== null
  )
    merged.scope = meta.scope;
  if (
    (merged.validWindow === undefined || merged.validWindow === null) &&
    meta.validWindow !== undefined &&
    meta.validWindow !== null
  )
    merged.validWindow = meta.validWindow;
  return merged;
};

const loadClaimMeta = async (
  client: Client,
  account: string,
  runId: string,
  claimIds?: string[],
): Promise<Map<string, ClaimMeta>> => {
  if (claimIds !== undefined && claimIds.length === 0) return new Map();
  const rows = (
    await client.query(
      `select ref_id, data from swarm_meta
        where account_id=$1 and run_id=$2 and kind='claim'
          and ($3::text[] is null or ref_id = any($3::text[]))`,
      [account, runId, claimIds ?? null],
    )
  ).rows;
  const out = new Map<string, ClaimMeta>();
  for (const row of rows) {
    const data = obj(row.data);
    const meta: ClaimMeta = {};
    if ("targetId" in data) meta.targetId = str(data.targetId);
    if (Array.isArray(data.dimensionIds)) meta.dimensionIds = readStringList(data.dimensionIds);
    if ("scope" in data) meta.scope = str(data.scope);
    if ("validWindow" in data) meta.validWindow = readValidWindow(data.validWindow);
    out.set(String(row.ref_id), meta);
  }
  return out;
};

export function readClaim(value: unknown): ClaimInput {
  const input = obj(value);
  const text = str(input.text);
  if (!text || text.length < 8)
    throw new ApiFailure("CLAIM_INVALID", 400, "结论要写清楚具体主张（一句话也行，但不能空）。");
  const basis = str(input.basis) ?? "inference";
  if (!(BASIS as readonly string[]).includes(basis))
    throw new ApiFailure("CLAIM_INVALID", 400, "依据只能是 checked_fact / source_claim / inference / observation。");
  const negativeRaw = input.negative === undefined || input.negative === null ? null : obj(input.negative);
  const negative = negativeRaw
    ? {
        searched: str(negativeRaw.searched) ?? "",
        scope: str(negativeRaw.scope) ?? "",
        notFound: str(negativeRaw.notFound) ?? "",
      }
    : null;
  if (negative && (!negative.searched || !negative.notFound))
    throw new ApiFailure("CLAIM_INVALID", 400, "负结果要写清找过什么、没找到什么。");
  return {
    text: text.slice(0, MAX_TEXT),
    conditions: list(input.conditions).map((entry) => String(entry).slice(0, 300)).slice(0, 12),
    basis: basis as Basis,
    claimId: str(input.claimId),
    negative,
    ...(input.targetId !== undefined ? { targetId: str(input.targetId) } : {}),
    ...(input.dimensionIds !== undefined
      ? { dimensionIds: readStringList(input.dimensionIds) }
      : {}),
    ...(input.scope !== undefined ? { scope: str(input.scope) } : {}),
    ...(input.validWindow !== undefined ? { validWindow: readValidWindow(input.validWindow) } : {}),
  };
}

/** 写一条结论（新版本或首版），并把引用的证据挂上。 */
export async function putClaim(
  client: Client,
  input: {
    account: string;
    runId: string;
    submissionId: string;
    member: string;
    taskId: string | null;
    routeId: string | null;
    round: number;
    claim: ClaimInput;
    evidenceIds: string[];
    /** v2：跨屏障后/非 discovery 结论对全队可见。旧调用不传保持原语义。 */
    barrierCrossedAt?: string | Date | null;
    contractMode?: "discovery" | "audit" | "supplement" | string | null;
    /** v2：允许无可用证据时先存为 insufficient 候选主张，不再强迫写负结果或抛错丢弃。 */
    allowCandidateWithoutEvidence?: boolean;
  },
): Promise<{ claim: Claim; created: boolean }> {
  // 结论要么引用至少一条证据，要么明确是负结果；v2 允许候选降级为 insufficient。
  const degradedInsufficient = !input.evidenceIds.length && !input.claim.negative;
  if (degradedInsufficient && !input.allowCandidateWithoutEvidence)
    throw new ApiFailure(
      "CLAIM_NEEDS_EVIDENCE",
      400,
      "结论要引用至少一条证据（把 evidence 一起交上来），或者写成负结果（找过什么、没找到什么）。",
    );
  const initialStatus: ClaimStatus = degradedInsufficient ? "insufficient" : "candidate";
  const initialReason: string | null = degradedInsufficient
    ? "证据暂不可用，保留为待补充候选主张"
    : null;
  const visibility = visibilityFor(
    input.round,
    input.barrierCrossedAt ?? null,
    input.contractMode ?? null,
  );
  let id = input.claim.claimId ?? randomUUID();
  let version = 1;
  if (input.claim.claimId) {
    const prior = (
      await client.query(
        "select max(version) v from swarm_claim where account_id=$1 and run_id=$2 and id=$3",
        [input.account, input.runId, input.claim.claimId],
      )
    ).rows[0]?.v;
    if (prior === null || prior === undefined)
      throw new ApiFailure("CLAIM_NOT_FOUND", 404, "要改的结论不存在。");
    version = Number(prior) + 1;
  }
  // 改版就是新主张：旧的核实不再作数（status 回到候选，门禁看 verified_version 是否等于当前版本）。
  const meta = metaFromClaimInput(input.claim);
  await client.query(
    `insert into swarm_claim(
       account_id,run_id,id,submission_id,version,text,conditions,basis,status,status_reason,author,task_id,route_id,round,visibility,negative,
       target_id,dimension_ids,scope,valid_window
     ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20::jsonb)`,
    [
      input.account,
      input.runId,
      id,
      input.submissionId,
      version,
      input.claim.text,
      JSON.stringify(input.claim.conditions),
      input.claim.basis,
      initialStatus,
      initialReason,
      input.member,
      input.taskId,
      input.routeId,
      input.round,
      visibility,
      input.claim.negative ? JSON.stringify(input.claim.negative) : null,
      meta.targetId ?? null,
      meta.dimensionIds !== undefined ? JSON.stringify(meta.dimensionIds) : null,
      meta.scope ?? null,
      meta.validWindow !== undefined && meta.validWindow !== null
        ? JSON.stringify(meta.validWindow)
        : null,
    ],
  );
  for (const evidenceId of input.evidenceIds)
    await client.query(
      `insert into swarm_claim_evidence(account_id,run_id,claim_id,claim_version,evidence_id)
       values($1,$2,$3,$4,$5)`,
      [input.account, input.runId, id, version, evidenceId],
    );
  return {
    created: true,
    claim: mergeClaimMeta(
      {
        id,
        version,
        text: input.claim.text,
        conditions: input.claim.conditions,
        basis: input.claim.basis,
        status: initialStatus,
        ...(initialReason ? { statusReason: initialReason } : {}),
        evidenceIds: input.evidenceIds,
        author: input.member,
        taskId: input.taskId ?? "",
        routeId: input.routeId,
        submissionId: input.submissionId,
        round: input.round,
        reviews: [],
        refuteRounds: 0,
        visibility,
        negative: input.claim.negative ?? null,
      },
      meta,
    ),
  };
}

const UUID_PREFIX_RE = /^[0-9a-f]{6,31}$/i;

async function resolveUuidId(
  client: Client,
  table: "swarm_claim" | "swarm_evidence",
  account: string,
  runId: string,
  rawId: string,
  notFoundCode: string,
  notFoundMsg: string,
): Promise<string> {
  const id = rawId.trim();
  if (UUID_RE.test(id)) return id;
  if (!UUID_PREFIX_RE.test(id))
    throw new ApiFailure("INVALID_INPUT", 400, "编号格式不对，请传完整 UUID 或至少 6 位十六进制前缀。");
  const rows = (
    await client.query(
      `select distinct id from ${table}
        where account_id=$1 and run_id=$2 and id::text ilike $3 || '%'
        limit 2`,
      [account, runId, id],
    )
  ).rows;
  if (rows.length === 0) throw new ApiFailure(notFoundCode, 404, notFoundMsg);
  if (rows.length > 1)
    throw new ApiFailure("INVALID_INPUT", 400, `编号前缀「${id}」匹配到多条记录，请传完整 UUID。`);
  return String(rows[0].id);
}

/** 读一条结论的指定版本（默认最新版），兼容 6–31 位十六进制短前缀。 */
export async function loadClaim(
  client: Client,
  account: string,
  runId: string,
  claimId: string,
  version?: number,
): Promise<Claim> {
  const resolvedId = await resolveUuidId(
    client,
    "swarm_claim",
    account,
    runId,
    claimId,
    "CLAIM_NOT_FOUND",
    "这条结论不存在。",
  );
  const row = (
    await client.query(
      `select * from swarm_claim
        where account_id=$1 and run_id=$2 and id=$3
          and ($4::int is null or version=$4)
        order by version desc limit 1`,
      [account, runId, resolvedId, version ?? null],
    )
  ).rows[0];
  if (!row) throw new ApiFailure("CLAIM_NOT_FOUND", 404, "这条结论不存在。");
  const meta = await loadClaimMeta(client, account, runId, [resolvedId]);
  return mergeClaimMeta(claimRow(row), meta.get(resolvedId));
}

/** 一条结论当前的核实绑定（门禁只认版本相等的）。 */
export function verifiedVersionOf(row: Record<string, unknown>): number | null {
  const value = row.verified_version;
  return value === null || value === undefined ? null : Number(value);
}

const readJsonValue = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

export function claimRow(row: Record<string, unknown>): Claim {
  const hasValidWindow = Object.prototype.hasOwnProperty.call(row, "valid_window");
  const windowRaw = readJsonValue(row.valid_window);
  const dimensionRaw = readJsonValue(row.dimension_ids);
  const window = !hasValidWindow
    ? undefined
    : windowRaw === null || windowRaw === undefined
      ? null
      : readValidWindow(windowRaw);
  const dimensions =
    dimensionRaw === null || dimensionRaw === undefined
      ? undefined
      : Array.isArray(dimensionRaw)
        ? readStringList(dimensionRaw)
        : undefined;
  return {
    id: String(row.id),
    version: Number(row.version),
    text: String(row.text),
    conditions: Array.isArray(row.conditions) ? (row.conditions as string[]) : [],
    basis: row.basis as Claim["basis"],
    status: row.status as ClaimStatus,
    ...(row.status_reason ? { statusReason: String(row.status_reason) } : {}),
    evidenceIds: [],
    author: String(row.author),
    taskId: row.task_id ? String(row.task_id) : "",
    routeId: row.route_id ? String(row.route_id) : null,
    submissionId: String(row.submission_id),
    round: Number(row.round),
    reviews: [],
    refuteRounds: Number(row.refute_rounds ?? 0),
    visibility: row.visibility as Claim["visibility"],
    negative: (row.negative as Claim["negative"]) ?? null,
    ...(Object.prototype.hasOwnProperty.call(row, "target_id")
      ? { targetId: row.target_id === null || row.target_id === undefined ? null : String(row.target_id) }
      : {}),
    ...(dimensions !== undefined ? { dimensionIds: dimensions } : {}),
    ...(Object.prototype.hasOwnProperty.call(row, "scope")
      ? { scope: row.scope === null || row.scope === undefined ? null : String(row.scope) }
      : {}),
    ...(window !== undefined ? { validWindow: window } : {}),
  };
}

export function evidenceRow(row: Record<string, unknown>): Evidence {
  const observedAt =
    row.observed_at === null || row.observed_at === undefined
      ? null
      : new Date(row.observed_at as string | Date).toISOString();
  return {
    id: String(row.id),
    source: row.source as Evidence["source"],
    locator: (row.locator as Evidence["locator"]) ?? null,
    access: row.access as Evidence["access"],
    how: String(row.how),
    ...(row.discovery ? { discovery: String(row.discovery) as Evidence["discovery"] } : {}),
    ...(row.doc_id !== undefined && row.doc_id !== null ? { docId: String(row.doc_id) } : {}),
    ...(row.probe_id !== undefined && row.probe_id !== null
      ? { probeId: String(row.probe_id) }
      : {}),
    ...(row.source_level !== undefined && row.source_level !== null
      ? { sourceLevel: String(row.source_level) }
      : {}),
    ...(row.source_criterion !== undefined && row.source_criterion !== null
      ? { sourceCriterion: String(row.source_criterion) }
      : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

/** 结论引用了哪些证据（按版本）。 */
export async function claimEvidenceIds(
  client: Client,
  account: string,
  runId: string,
  claimId: string,
  version: number,
): Promise<string[]> {
  const rows = (
    await client.query(
      `select evidence_id from swarm_claim_evidence
        where account_id=$1 and run_id=$2 and claim_id=$3 and claim_version=$4`,
      [account, runId, claimId, version],
    )
  ).rows;
  return rows.map((row) => String(row.evidence_id));
}

/** 每条结论最新版本 + 引用关系，一次读出来（快照 / 查询都用它）。 */
export async function latestClaims(
  client: Client,
  account: string,
  runId: string,
  filter: {
    routeId?: string | null;
    taskId?: string | null;
    /** 独立阶段裁剪：只给这些路线的结论（null = 不裁）。 */
    routes?: string[] | null;
    sinceVersion?: number;
    /** 只看这个时间点之后创建的结论（增量读黑板的游标）。 */
    sinceAt?: Date | null;
    limit?: number;
  } = {},
): Promise<Claim[]> {
  const rows = (
    await client.query(
      `select distinct on (c.id) c.* from swarm_claim c
        where c.account_id=$1 and c.run_id=$2
          and ($3::text is null or c.route_id=$3)
          and ($4::text is null or c.task_id=$4)
          and ($5::text[] is null or c.route_id = any($5::text[]) or c.route_id is null)
          and ($6::timestamptz is null or c.created_at > $6::timestamptz)
        order by c.id, c.version desc`,
      [
        account,
        runId,
        filter.routeId ?? null,
        filter.taskId ?? null,
        filter.routes ?? null,
        filter.sinceAt ?? null,
      ],
    )
  ).rows.map(claimRow);
  const links = (
    await client.query(
      `select claim_id, claim_version, evidence_id from swarm_claim_evidence
        where account_id=$1 and run_id=$2`,
      [account, runId],
    )
  ).rows;
  const byKey = new Map<string, string[]>();
  for (const link of links) {
    const key = `${link.claim_id}:${link.claim_version}`;
    byKey.set(key, [...(byKey.get(key) ?? []), String(link.evidence_id)]);
  }
  // 审查 id 也一并带上（跨版本）：页面不打开详情也能看「这条有几条审查」。
  const reviews = (
    await client.query(
      `select claim_id, id from swarm_review
        where account_id=$1 and run_id=$2 order by created_at`,
      [account, runId],
    )
  ).rows;
  const reviewsByClaim = new Map<string, string[]>();
  for (const review of reviews) {
    const key = String(review.claim_id);
    reviewsByClaim.set(key, [...(reviewsByClaim.get(key) ?? []), String(review.id)]);
  }
  const claimMeta = await loadClaimMeta(
    client,
    account,
    runId,
    rows.map((row) => String(row.id)),
  );
  const claims = rows.map((claim) => ({
    ...mergeClaimMeta(claim, claimMeta.get(claim.id)),
    evidenceIds: byKey.get(`${claim.id}:${claim.version}`) ?? [],
    reviews: reviewsByClaim.get(claim.id) ?? [],
  }));
  const filtered =
    filter.sinceVersion === undefined || filter.sinceVersion === null
      ? claims
      : claims.filter((claim) => claim.version > filter.sinceVersion!);
  return filtered
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .slice(0, Math.min(Math.max(filter.limit ?? 50, 1), 200));
}

/**
 * 证据（按 run）。给了 id 列表就严格按它取：空数组就是「没有证据」，
 * 不能退化成「把整块黑板的证据都带回来」（负结果结论踩过）。
 */
export async function loadEvidence(
  client: Client,
  account: string,
  runId: string,
  ids?: string[],
): Promise<Evidence[]> {
  if (ids !== undefined && ids.length === 0) return [];
  let resolvedIds: string[] | null = null;
  if (ids !== undefined) {
    resolvedIds = [];
    for (const raw of ids) {
      const id = raw.trim();
      if (UUID_RE.test(id)) {
        resolvedIds.push(id);
      } else if (UUID_PREFIX_RE.test(id)) {
        const matches = (
          await client.query(
            `select id from swarm_evidence
              where account_id=$1 and run_id=$2 and id::text ilike $3 || '%'
              limit 2`,
            [account, runId, id],
          )
        ).rows;
        if (matches.length === 1) resolvedIds.push(String(matches[0].id));
        else if (matches.length > 1)
          throw new ApiFailure("INVALID_INPUT", 400, `证据编号前缀「${id}」匹配到多条记录，请传完整 UUID。`);
      } else {
        throw new ApiFailure("INVALID_INPUT", 400, "证据编号格式不对，请传完整 UUID 或至少 6 位十六进制前缀。");
      }
    }
    if (resolvedIds.length === 0) return [];
  }
  const rows = (
    await client.query(
      `select * from swarm_evidence
        where account_id=$1 and run_id=$2 and ($3::uuid[] is null or id = any($3::uuid[]))
        order by created_at`,
      [account, runId, resolvedIds],
    )
  ).rows;
  const evidence = rows.map(evidenceRow);
  if (!evidence.length) return evidence;
  const metaRows = (
    await client.query(
      `select ref_id, data from swarm_meta
        where account_id=$1 and run_id=$2 and kind='evidence'
          and ref_id = any($3::text[])`,
      [account, runId, evidence.map((entry) => entry.id)],
    )
  ).rows;
  const tiers = new Map<string, SourceTier>();
  for (const row of metaRows) {
    const tier = obj(row.data).sourceTier;
    if (
      tier === "official" ||
      tier === "ota_platform" ||
      tier === "user_experience" ||
      tier === "academic" ||
      tier === "unknown"
    )
      tiers.set(String(row.ref_id), tier);
  }
  return evidence.map((entry) =>
    tiers.has(entry.id) ? { ...entry, sourceTier: tiers.get(entry.id) } : entry,
  );
}

/**
 * 汇总 / 正式报告（PRD §5 末的门禁）。
 *
 * 正文只放「绑定了当前版本独立核实」的结论；其余分别进局限、争议、未核实、缺口。
 * 运行还在跑 → stage；结束但有分歧 → awaiting_review；有已核实 → final（无遗留问题）
 * 或 partial（还有候选/缺口）；一条核实都没有 → unresolved。
 */
export async function buildReport(
  client: Client,
  input: {
    account: string;
    runId: string;
    version: number;
    stateReason?: string | null;
    /** 运行状态：决定 stage / awaiting_review / final 等。 */
    runState?: string | null;
    /** 成稿（负责人写的那份贯穿全局的报告）；没有就是 null。 */
    narrative?: string | null;
    limits?: { rounds: number; minutes: number } | null;
    used?: { rounds: number; activeMs: number } | null;
  },
): Promise<SwarmReport> {
  const claims = await latestClaims(client, input.account, input.runId, { limit: 200 });
  const runMeta = (
    await client.query(
      "select driver_version, contract from swarm_run where account_id=$1 and run_id=$2",
      [input.account, input.runId],
    )
  ).rows[0] as { driver_version?: unknown; contract?: unknown } | undefined;
  const v2Strict =
    Number(runMeta?.driver_version ?? 0) >= 2 &&
    Number((typeof runMeta?.contract === "string" ? JSON.parse(runMeta.contract) : runMeta?.contract)?.version) === 2;
  const evidence = await loadEvidence(client, input.account, input.runId);
  const usedEvidence = new Set(claims.flatMap((claim) => claim.evidenceIds));
  let verifiedRows = (
    await client.query(
      `select id, version, text, verified_version, evidence_count from (
         select c.id, c.version, c.text, c.verified_version, c.author,
                (select count(*) from swarm_claim_evidence l
                  where l.account_id=c.account_id and l.run_id=c.run_id
                    and l.claim_id=c.id and l.claim_version=c.version) evidence_count
           from swarm_claim c
          where c.account_id=$1 and c.run_id=$2
            and c.verified_version = c.version
            and c.status = 'verified'
            -- 只看每条结论的最新版本：改版之后旧版本的核实不算数。
            and c.version = (select max(c2.version) from swarm_claim c2
                              where c2.account_id=c.account_id and c2.run_id=c.run_id and c2.id=c.id)
       ) v
       -- 正文优先「针对研究问题本身的主张」：汇总 / 进度类（核实员的独立核实汇总、
       -- 负责人的阶段性小结）排在后面，只有没有具体发现时才用它。
       order by
         case when v.author in ('lead', 'verifier') then 1 else 0 end,
         case when v.text ~ '^(独立核实汇总|核实汇总|本批|阶段小结|进度|本轮汇总)' then 1 else 0 end,
         evidence_count desc, version desc`,
      [input.account, input.runId],
    )
  ).rows;
  if (v2Strict) {
    const claimById = new Map(claims.map((claim) => [claim.id, claim]));
    const kept: typeof verifiedRows = [];
    for (const row of verifiedRows) {
      let claim = claimById.get(String(row.id)) ?? null;
      if (!claim) {
        claim = await loadClaim(client, input.account, input.runId, String(row.id));
        claim.evidenceIds = await claimEvidenceIds(
          client,
          input.account,
          input.runId,
          claim.id,
          claim.version,
        );
      }
      const gate = await evaluateClaimGate(client, {
        account: input.account,
        runId: input.runId,
        claim,
        strict: true,
      });
      if (gate.passed) kept.push(row);
    }
    verifiedRows = kept;
  }
  const verifiedIds = new Set(verifiedRows.map((row) => String(row.id)));
  const disputed = claims.filter(
    (claim) => (claim.status === "disputed" || claim.status === "falsified") && !verifiedIds.has(claim.id),
  );
  const insufficient = claims.filter((claim) => claim.status === "insufficient");
  const unverified = claims.filter(
    (claim) =>
      !verifiedIds.has(claim.id) &&
      claim.status !== "disputed" &&
      claim.status !== "falsified" &&
      claim.status !== "insufficient" &&
      !claim.negative,
  );
  const negative = claims.filter((claim) => claim.negative);
  const routes = (
    await client.query(
      "select route_id,title,state,gap,blocked_reason from swarm_approach where account_id=$1 and run_id=$2",
      [input.account, input.runId],
    )
  ).rows;
  const gaps = [
    ...routes
      // 合并掉的路线不是缺口；「与 r3 同一条路线，重复登记」这类说明也不是。
      .filter((route) => route.state !== "merged")
      .filter((route) => route.gap || route.blocked_reason)
      .map((route) => `${String(route.title)}：${String(route.gap ?? route.blocked_reason)}`)
      .filter((line) => !/(重复登记|已并入|同一条路线)/.test(line)),
    ...insufficient.map((claim) => `证据不足：${claim.text.slice(0, 80)}（${claim.statusReason ?? "未说明"}）`),
    // 覆盖缺口（18 广度返工）：结论里提到、但没有任何证据指向的名字。
    ...coverageGaps(
      buildCoverage({
        routes: routes.map((route) => ({
          id: String(route.route_id ?? route.id ?? ""),
          title: String(route.title ?? ""),
        })),
        claims: claims.map((claim) => ({
          id: claim.id,
          text: claim.text,
          routeId: claim.routeId,
          evidenceIds: claim.evidenceIds,
        })),
        evidence: [...evidence.values()].map((entry) => ({
          id: entry.id,
          claimIds: [],
          source: { title: entry.source.title, ref: entry.source.ref },
          locator: entry.locator,
        })),
      }),
    ),
    ...(input.stateReason ? [input.stateReason] : []),
  ];
  const limits = [
    ...disputed.map((claim) => `有争议/已证伪：${claim.text.slice(0, 80)}`),
    ...insufficient.map((claim) => `待补证据：${claim.text.slice(0, 60)}`),
    ...claims
      .flatMap((claim) => claim.conditions ?? [])
      .slice(0, 8)
      .map((condition) => `适用条件：${condition}`),
  ];
  const running = input.runState === "running" || input.runState === "near_limit" || input.runState === "finishing";
  const state: SwarmReport["state"] = running
    ? "stage"
    : input.runState === "awaiting_review"
      ? "awaiting_review"
      : verifiedRows.length === 0
        ? "unresolved"
        : gaps.length || unverified.length || negative.length || limits.length
          ? "partial"
          : "final";
  // 到限时的追加建议：说清新发现、剩余缺口、建议追加多少（PRD §3）。
  const nearLimit =
    !!input.limits &&
    !!input.used &&
    ((input.used.activeMs ?? 0) >= input.limits.minutes * 60_000 * 0.8 ||
      (input.used.rounds ?? 0) >= input.limits.rounds);
  // 到限停下来的运行也要留着追加建议：用户正是看着它决定要不要追加
  // （PRD §3「到限时给出追加建议」；追加卡在第二批）。只有已经收尾成正式报告的
  // final 才不再建议追加。
  const nextSuggestion =
    nearLimit && state !== "final"
      ? {
          rounds: 2,
          minutes: Math.max(15, Math.round(input.limits!.minutes / 2)),
          why: [
            `已经有 ${verifiedIds.size} 条结论通过独立核实，还有 ${unverified.length} 条候选没核`,
            gaps.length
              ? `剩余缺口：${gaps
                  .slice(0, 2)
                  .map((gap) => gap.slice(0, 60))
                  .join("；")}`
              : "剩余缺口：暂时没有新的",
          ].join("；"),
        }
      : null;
  return {
    version: input.version,
    state,
    answer: verifiedRows[0] ? String(verifiedRows[0].text).slice(0, 2000) : null,
    verified: verifiedRows.map((row) => String(row.id)),
    limits: [...new Set(limits)].slice(0, 12),
    disputed: disputed.map((claim) => claim.id),
    unverified: unverified.map((claim) => claim.id),
    negative: negative.map((claim) => claim.id),
    gaps: [...new Set(gaps)].slice(0, 20),
    sources: [...usedEvidence].filter((id) => evidence.some((entry) => entry.id === id)),
    // 覆盖情况（D2）：报告里也带一份。
    coverage: buildCoverage({
      routes: routes.map((route) => ({
        id: String(route.route_id ?? route.id ?? ""),
        title: String(route.title ?? ""),
      })),
      claims: claims.map((claim) => ({
        id: claim.id,
        text: claim.text,
        routeId: claim.routeId,
        evidenceIds: claim.evidenceIds,
      })),
      evidence: [...evidence.values()].map((entry) => ({
        id: entry.id,
        // 这条证据被哪些结论引用：覆盖视图靠它把名字归到对应路线上。
        claimIds: claims
          .filter((claim) => claim.evidenceIds.includes(entry.id))
          .map((claim) => claim.id),
        source: { title: entry.source.title, ref: entry.source.ref },
        locator: entry.locator,
      })),
    }),
    // 按来路统计（18 广度返工）：页面显示「发现类 search / 共 M」。
    discoveryCounts: (() => {
      const counts = { search: 0, knownUrl: 0, citation: 0, unknown: 0 };
      for (const entry of evidence) {
        if (entry.discovery === "search") counts.search += 1;
        else if (entry.discovery === "known-url") counts.knownUrl += 1;
        else if (entry.discovery === "citation") counts.citation += 1;
        else counts.unknown += 1;
      }
      return counts;
    })(),
    nextSuggestion,
    narrative: input.narrative ?? null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 第 3 轮起的精简 Context Packet（PRD §4）：只转已核实和明确标明的成果，
 * 一条一句：结论、适用条件、来源定位。不转整段会话，也不转别人的工作目录。
 */
export async function contextPacket(
  client: Client,
  input: { account: string; runId: string },
): Promise<string> {
  const runMeta = (
    await client.query(
      "select contract, barrier_crossed_at, phase from swarm_run where account_id=$1 and run_id=$2",
      [input.account, input.runId],
    )
  ).rows[0] as { contract?: unknown; barrier_crossed_at?: unknown; phase?: unknown } | undefined;
  const contractRaw =
    typeof runMeta?.contract === "string"
      ? (() => {
          try {
            return JSON.parse(runMeta.contract!);
          } catch {
            return null;
          }
        })()
      : runMeta?.contract;
  const contractVersion = Number((contractRaw as { version?: unknown } | null)?.version ?? 0);
  const contractMode = String((contractRaw as { mode?: unknown } | null)?.mode ?? "");
  if (
    contractVersion === 2 &&
    contractMode === "discovery" &&
    !runMeta?.barrier_crossed_at &&
    runMeta?.phase !== "cross"
  )
    return "";
  const verified = (
    await client.query(
      `select c.id, c.text, c.route_id, c.conditions from swarm_claim c
        where c.account_id=$1 and c.run_id=$2 and c.verified_version = c.version and c.status='verified'
        order by c.created_at limit 8`,
      [input.account, input.runId],
    )
  ).rows;
  const negative = (
    await client.query(
      `select distinct on (c.id) c.id, c.text, c.negative from swarm_claim c
        where c.account_id=$1 and c.run_id=$2 and c.negative is not null
        order by c.id, c.version desc limit 5`,
      [input.account, input.runId],
    )
  ).rows;
  const links = (
    await client.query(
      `select l.claim_id, l.claim_version, e.source from swarm_claim_evidence l
         join swarm_evidence e
           on e.account_id=l.account_id and e.run_id=l.run_id and e.id=l.evidence_id
        where l.account_id=$1 and l.run_id=$2`,
      [input.account, input.runId],
    )
  ).rows;
  const sourceOf = (claimId: string, claimVersion: number | null) => {
    const link = links.find(
      (row) => String(row.claim_id) === claimId && (!claimVersion || Number(row.claim_version) === claimVersion),
    );
    if (!link) return "";
    const source = link.source as { ref?: string; title?: string };
    return `（来源 ${source?.ref ?? "未注明"}${source?.title ? " " + String(source.title).slice(0, 40) : ""}）`;
  };
  if (!verified.length && !negative.length) return "";
  const lines = [
    "跨屏障后可以互相借鉴了。下面是已经过独立核实的结论和明确标明的负结果，只能引用这些版本，不要转述别人的原话：",
    ...verified.map(
      (row, index) =>
        `${index + 1}. [已核实] ${String(row.text).slice(0, 200)}` +
        `${Array.isArray(row.conditions) && row.conditions.length ? `｜条件：${(row.conditions as string[]).slice(0, 3).join("、")}` : ""}` +
        `｜路线 ${String(row.route_id ?? "未标")}${sourceOf(String(row.id), null)}`,
    ),
    ...negative.map(
      (row, index) =>
        `${verified.length + index + 1}. [负结果] ${String(row.text).slice(0, 160)}${
          row.negative
            ? `｜找过：${String((row.negative as { searched?: string }).searched ?? "").slice(0, 60)}；没找到：${String((row.negative as { notFound?: string }).notFound ?? "").slice(0, 60)}`
            : ""
        }`,
    ),
    "未核实的候选不要当成结论引用；要引用别人的东西，先自己在黑板上查它当前版本。",
  ];
  return lines.join("\n");
}

// ── 审查（反驳 / 补证据 / 核实 / 降级）───────────────

export const REVIEW_KINDS = ["refute", "need_evidence", "verify", "downgrade"] as const;
export const REVIEW_VERDICTS = ["upheld", "rejected", "verified", "not_verifiable", "pending"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** 每条结论最多两轮反驳：改版本不重置计数（PRD §5）。 */
export const MAX_REFUTE_ROUNDS = 2;

export type ReviewInput = {
  claimId: string;
  claimVersion?: number | null;
  kind: ReviewKind;
  verdict: ReviewVerdict;
  reason: string;
  evidenceIds: string[];
  taskId: string | null;
  /** 核实者读原文的完整性（否定式结论的门禁用它）。 */
  readCompleteness?: "full" | "partial" | null;
  /** v2：本人读取回执、结果与冲突双方引用。 */
  readReceipt?: string | null;
  receiptIds?: string[];
  outcome?: string | null;
  conflictRefs?: string[];
};

export function readReview(value: unknown): ReviewInput {
  const input = obj(value);
  const claimId = str(input.claimId);
  if (!claimId) throw new ApiFailure("CLAIM_NOT_FOUND", 404, "要审的是哪条结论？");
  const kind = str(input.kind) ?? "verify";
  if (!(REVIEW_KINDS as readonly string[]).includes(kind))
    throw new ApiFailure("REVIEW_INVALID", 400, "审查类型只能是 refute / need_evidence / verify / downgrade。");
  const verdict = str(input.verdict) ?? (kind === "verify" ? "verified" : "upheld");
  if (!(REVIEW_VERDICTS as readonly string[]).includes(verdict))
    throw new ApiFailure("REVIEW_INVALID", 400, "判定只能是 upheld / rejected / verified / not_verifiable / pending。");
  const reason = str(input.reason);
  if (!reason || reason.length < 4)
    throw new ApiFailure("REVIEW_REASON_REQUIRED", 400, "审查要写清理由：看到了什么、为什么这样判。");
  const completeness = str(input.readCompleteness);
  if (completeness && completeness !== "full" && completeness !== "partial")
    throw new ApiFailure("REVIEW_INVALID", 400, "read_completeness 只能是 full 或 partial。");
  const version = Number(input.claimVersion);
  const readReceipt = str(input.readReceipt ?? input.read_receipt);
  const receiptIds = [
    ...new Set([
      ...list(input.receiptIds ?? input.receipt_ids)
        .map((entry) => str(entry))
        .filter((entry): entry is string => Boolean(entry)),
      ...(readReceipt ? [readReceipt] : []),
    ]),
  ];
  const conflictRefs = [
    ...new Set(
      list(input.conflictRefs ?? input.conflict_refs)
        .map((entry) => str(entry))
        .filter((entry): entry is string => Boolean(entry)),
    ),
  ];
  return {
    claimId,
    claimVersion: Number.isSafeInteger(version) && version > 0 ? version : null,
    kind: kind as ReviewKind,
    verdict: verdict as ReviewVerdict,
    reason: reason.slice(0, 4000),
    evidenceIds: list(input.evidenceIds).map(String).slice(0, 20),
    taskId: str(input.taskId),
    readCompleteness: (completeness as "full" | "partial" | undefined) ?? null,
    ...(readReceipt ? { readReceipt } : {}),
    ...(receiptIds.length ? { receiptIds } : {}),
    ...(str(input.outcome) ? { outcome: str(input.outcome)! } : {}),
    ...(conflictRefs.length ? { conflictRefs } : {}),
  };
}

export function reviewRow(row: Record<string, unknown>): Review {
  const receiptRaw = readJsonValue(row.receipt_ids);
  const receiptIds = Array.isArray(receiptRaw)
    ? receiptRaw.map(String).filter(Boolean)
    : [];
  const conflictRaw = readJsonValue(row.conflict_refs);
  const conflictRefs = Array.isArray(conflictRaw)
    ? conflictRaw.map(String).filter(Boolean)
    : [];
  return {
    id: String(row.id),
    claimId: String(row.claim_id),
    claimVersion: Number(row.claim_version),
    kind: row.kind as Review["kind"],
    by: String(row.by_member),
    reason: String(row.reason),
    evidenceIds: (row.evidence_ids as string[]) ?? [],
    verdict: row.verdict as Review["verdict"],
    round: Number(row.round ?? 0),
    taskId: row.task_id ? String(row.task_id) : "",
    ...(row.read_completeness ? { readCompleteness: String(row.read_completeness) } : {}),
    ...(row.receipt_ids !== null && row.receipt_ids !== undefined && receiptIds.length
      ? { readReceipt: receiptIds[0] }
      : {}),
    ...(row.outcome !== null && row.outcome !== undefined ? { outcome: String(row.outcome) } : {}),
    ...(row.conflict_refs !== null && row.conflict_refs !== undefined
      ? { conflictRefs }
      : {}),
  } as Review;
}

/** 某一版结论上的审查记录（按时间）。 */
export async function loadReviews(
  client: Client,
  account: string,
  runId: string,
  filter: { claimId?: string | null; claimVersion?: number | null } = {},
): Promise<Review[]> {
  const rows = (
    await client.query(
      `select * from swarm_review
        where account_id=$1 and run_id=$2
          and ($3::uuid is null or claim_id=$3)
          and ($4::int is null or claim_version=$4)
        order by created_at limit 200`,
      [account, runId, filter.claimId ?? null, filter.claimVersion ?? null],
    )
  ).rows;
  return rows.map(reviewRow);
}

/** 每条结论的反驳轮次（跨版本累计）。 */
async function refuteRounds(client: Client, account: string, runId: string, claimId: string) {
  const row = (
    await client.query(
      `select count(*)::int n from swarm_review
        where account_id=$1 and run_id=$2 and claim_id=$3 and kind='refute'
          and verdict='upheld'`,
      [account, runId, claimId],
    )
  ).rows[0];
  return Number(row?.n ?? 0);
}

const CLEARED_OUTCOMES = new Set([
  "cleared",
  "passed",
  "approved",
  "reviewed",
  "no_issue",
  "ok",
]);
const OPEN_OUTCOMES = new Set(["conflicting", "open", "challenged"]);
const normalizeGateText = (value: unknown) =>
  String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
const normalizeGateUrl = (raw: unknown): string => {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text)) return "";
  try {
    const url = new URL(text);
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if (url.protocol === "https:" && url.port === "443") url.port = "";
    if (url.protocol === "http:" && url.port === "80") url.port = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
};

async function loadMemberRoles(
  client: Client,
  account: string,
  runId: string,
  names: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(names.filter(Boolean))];
  const roles = new Map<string, string>();
  if (!unique.length) return roles;
  const rows = (
    await client.query(
      `select ref_id, data from swarm_meta
        where account_id=$1 and run_id=$2 and kind='member' and ref_id = any($3::text[])`,
      [account, runId, unique],
    )
  ).rows;
  for (const row of rows) {
    const role = obj(row.data).role;
    if (typeof role === "string" && role.trim()) roles.set(String(row.ref_id), role.trim());
  }
  return roles;
}

/**
 * 自动匹配核实者在本 run 的真实读取回执（宿主自动关联，不强迫模型手抄 UUID）：
 * - 必须是 verifier 本人在本 run 的成功原件/一手 provider 读取（搜索与 probe 无效）；
 * - 忽略混入的无效/他人回执并记录 warning，不因单条坏回执整次报错。
 */
export async function matchVerifierReceipts(
  client: Client,
  input: {
    account: string;
    runId: string;
    claim: Claim;
    verifier: string;
    receiptIds?: string[];
    extraEvidenceIds?: string[];
    verifySession?: string | null;
  },
): Promise<{
  matched: boolean;
  matchedEvidenceIds: string[];
  receiptIds: string[];
  warnings: string[];
  foreignOnly: boolean;
}> {
  const { account, runId, claim, verifier } = input;
  const warnings: string[] = [];
  const providedIds = [...new Set((input.receiptIds ?? []).filter(Boolean))];
  const claimEvidence = (
    await client.query(
      `select e.* from swarm_claim_evidence l
         join swarm_evidence e
           on e.account_id=l.account_id and e.run_id=l.run_id and e.id=l.evidence_id
        where l.account_id=$1 and l.run_id=$2 and l.claim_id=$3 and l.claim_version=$4`,
      [account, runId, claim.id, claim.version],
    )
  ).rows;
  const evidenceMap = new Map<string, Evidence>();
  for (const row of claimEvidence) {
    const parsed = evidenceRow(row as Record<string, unknown>);
    evidenceMap.set(parsed.id, parsed);
  }
  // 核实独立性底线：仅匹配当前主张自身绑定的证据，不把核实者提交的任意额外证据并入匹配池。
  const evidence = [...evidenceMap.values()];
  const docIds = [...new Set(evidence.map((entry) => entry.docId).filter(Boolean))] as string[];
  const docUrls = new Map<string, string[]>();
  if (docIds.length) {
    const docs = (
      await client.query(
        `select doc_id, url_key, final_url from swarm_document
          where account_id=$1 and run_id=$2 and doc_id = any($3::text[])`,
        [account, runId, docIds],
      )
    ).rows;
    for (const doc of docs) {
      docUrls.set(
        String(doc.doc_id),
        [normalizeGateUrl(doc.url_key), normalizeGateUrl(doc.final_url)].filter(Boolean),
      );
    }
  }
  // 同时加载 verifier 显式提供的回执 + verifier 本人在本 run 的全部最近读取回执。
  const candidateRowsMap = new Map<string, Record<string, any>>();
  let foreignProvidedCount = 0;
  let validProvidedCount = 0;
  if (providedIds.length) {
    const explicitRows = (
      await client.query(
        `select id, member, session_id, op, doc_id, details from swarm_receipt
          where account_id=$1 and run_id=$2 and id = any($3::text[])`,
        [account, runId, providedIds],
      )
    ).rows as Record<string, any>[];
    const byId = new Map(explicitRows.map((row) => [String(row.id), row]));
    for (const rid of providedIds) {
      const row = byId.get(rid);
      if (!row) {
        warnings.push(`receipt_not_in_run:${rid}`);
        continue;
      }
      if (String(row.member ?? "") !== verifier) {
        foreignProvidedCount += 1;
        warnings.push(`receipt_foreign:${rid}`);
        continue;
      }
      validProvidedCount += 1;
      candidateRowsMap.set(String(row.id), row);
    }
  }
  const ownRows = (
    await client.query(
      `select id, member, session_id, op, doc_id, details from swarm_receipt
        where account_id=$1 and run_id=$2 and member=$3
        order by observed_at desc
        limit 200`,
      [account, runId, verifier],
    )
  ).rows as Record<string, any>[];
  for (const row of ownRows) {
    if (!candidateRowsMap.has(String(row.id))) candidateRowsMap.set(String(row.id), row);
  }
  // 额外补查回执指向的 swarm_document URL，确保按 docId 读过同 URL 也能匹配。
  const receiptDocIds = [
    ...new Set(
      [...candidateRowsMap.values()]
        .map((row) => (row.doc_id ? String(row.doc_id) : ""))
        .filter((id) => id && !docUrls.has(id)),
    ),
  ];
  if (receiptDocIds.length) {
    const extraDocs = (
      await client.query(
        `select doc_id, url_key, final_url from swarm_document
          where account_id=$1 and run_id=$2 and doc_id = any($3::text[])`,
        [account, runId, receiptDocIds],
      )
    ).rows;
    for (const doc of extraDocs) {
      docUrls.set(
        String(doc.doc_id),
        [normalizeGateUrl(doc.url_key), normalizeGateUrl(doc.final_url)].filter(Boolean),
      );
    }
  }

  const matchedEvidence = new Set<string>();
  const matchedReceiptIds: string[] = [];
  for (const row of candidateRowsMap.values()) {
    if (String(row.member ?? "") !== verifier) continue;
    const op = String(row.op ?? "");
    if (/search|probe/i.test(op)) continue;
    const details = obj(readJsonValue(row.details));
    if (details.ok === false || details.status === "failed" || (details.error && details.ok !== true))
      continue;
    if (
      input.verifySession &&
      row.session_id &&
      String(row.session_id) !== input.verifySession
    )
      continue;
    const receiptDocId =
      row.doc_id && String(row.doc_id)
        ? String(row.doc_id)
        : typeof details.docId === "string"
          ? details.docId
          : typeof details.doc_id === "string"
            ? details.doc_id
            : null;
    const receiptProbeId =
      typeof details.probeId === "string"
        ? details.probeId
        : typeof details.probe_id === "string"
          ? details.probe_id
          : null;
    const receiptUrls = [
      normalizeGateUrl(details.url),
      normalizeGateUrl(details.finalUrl),
      normalizeGateUrl(details.pageUrl),
      ...(receiptDocId ? docUrls.get(receiptDocId) ?? [] : []),
    ].filter(Boolean);
    const isProviderOp = /geo|weather|route|places/i.test(op);
    const receiptHasIdentity = Boolean(receiptDocId || receiptProbeId || receiptUrls.length || isProviderOp);
    let validRead = false;
    for (const entry of evidence) {
      let identityMatch = false;
      if (receiptProbeId && entry.probeId === receiptProbeId) identityMatch = true;
      if (!identityMatch && receiptDocId) {
        if (entry.docId && entry.docId === receiptDocId) identityMatch = true;
        if (!identityMatch) {
          const evidenceUrls = [
            normalizeGateUrl(entry.source?.ref),
            normalizeGateUrl(entry.source?.assetId),
            ...(entry.docId ? docUrls.get(entry.docId) ?? [] : []),
          ].filter(Boolean);
          if (evidenceUrls.includes(receiptDocId)) identityMatch = true;
          const docRefUrls = (docUrls.get(receiptDocId) ?? []).filter(Boolean);
          if (!identityMatch && evidenceUrls.some((url) => docRefUrls.includes(url)))
            identityMatch = true;
        }
      }
      if (!identityMatch && receiptUrls.length) {
        const evidenceUrls = [
          normalizeGateUrl(entry.source?.ref),
          normalizeGateUrl(entry.source?.assetId),
          ...(entry.docId ? docUrls.get(entry.docId) ?? [] : []),
        ].filter(Boolean);
        if (evidenceUrls.some((url) => receiptUrls.includes(url))) identityMatch = true;
      }
      if (!identityMatch && isProviderOp) {
        const sourceKind = String(entry.source?.kind ?? "");
        if (sourceKind === "geo_point" || /geo|poi|provider/i.test(String(entry.sourceCriterion ?? ""))) {
          const poiId =
            typeof details.poiId === "string"
              ? details.poiId
              : typeof details.poi_id === "string"
                ? details.poi_id
                : null;
          if (!poiId || String(entry.source?.ref ?? "").includes(poiId)) identityMatch = true;
        }
      }
      if (!identityMatch && !receiptHasIdentity) {
        const sourceRef = String(entry.source?.ref ?? "");
        if (!entry.docId && !entry.probeId && !/^https?:\/\//i.test(sourceRef)) identityMatch = true;
      }
      if (!identityMatch) continue;
      // 仅在显式 PDF 页码冲突时过滤，不对网页章节名/摘句做脆弱字符串拦截。
      const locator = entry.locator ?? null;
      const receiptLocator = obj(details.locator);
      const receiptPage =
        typeof details.page === "number"
          ? details.page
          : typeof receiptLocator.page === "number"
            ? (receiptLocator.page as number)
            : null;
      if (receiptPage !== null && locator?.page !== undefined && Number(locator.page) !== receiptPage)
        continue;
      validRead = true;
      matchedEvidence.add(entry.id);
    }
    if (validRead) matchedReceiptIds.push(String(row.id));
  }
  const foreignOnly =
    providedIds.length > 0 &&
    foreignProvidedCount > 0 &&
    validProvidedCount === 0 &&
    matchedReceiptIds.length === 0;
  return {
    matched: matchedReceiptIds.length > 0 && matchedEvidence.size > 0,
    matchedEvidenceIds: [...matchedEvidence],
    receiptIds: matchedReceiptIds,
    warnings,
    foreignOnly,
  };
}

/**
 * 核实者读取回执校验（兼容直接调用）：委托给自动匹配器，找不到本人有效读页回执时抛出 409。
 */
export async function validateVerifierReceipts(
  client: Client,
  input: {
    account: string;
    runId: string;
    claim: Claim;
    verifier: string;
    receiptIds: string[];
    verifySession?: string | null;
  },
): Promise<{ matchedEvidenceIds: string[]; receiptIds: string[] }> {
  const matched = await matchVerifierReceipts(client, input);
  if (matched.foreignOnly)
    throw new ApiFailure(
      "VERIFY_RECEIPT_FOREIGN",
      409,
      `核实回执不属于核实者 ${input.verifier} 本人的读取回执。`,
      { receiptIds: input.receiptIds },
    );
  if (!matched.matched)
    throw new ApiFailure(
      "VERIFY_RECEIPT_REQUIRED",
      409,
      "机械探针通过不能替代核实：需要 Verifier 本人实际打开原件、与主张引用文档或一手 provider 一致的读取回执（搜索或 probe 本身无效）。",
      { receiptIds: input.receiptIds },
    );
  return { matchedEvidenceIds: matched.matchedEvidenceIds, receiptIds: matched.receiptIds };
}

export type ClaimGateResult = {
  passed: boolean;
  reason: string | null;
  verifier: string | null;
  critic: string | null;
  evidenceIds: string[];
  conflictRefs: string[];
};

/** 矩阵 / 报告 / 交付 / 审阅共用的唯一当前版双路径核实门禁。 */
export async function evaluateClaimGate(
  client: Client,
  input: { account: string; runId: string; claim: Claim; strict?: boolean; ignoreStatus?: boolean },
): Promise<ClaimGateResult> {
  const { account, runId, claim } = input;
  const fail = (
    reason: string,
    extra: Partial<Pick<ClaimGateResult, "verifier" | "critic" | "conflictRefs">> = {},
  ): ClaimGateResult => ({
    passed: false,
    reason,
    verifier: extra.verifier ?? null,
    critic: extra.critic ?? null,
    evidenceIds: claim.evidenceIds ?? [],
    conflictRefs: extra.conflictRefs ?? [],
  });
  if (input.strict === false)
    return {
      passed: input.ignoreStatus ? true : claim.status === "verified",
      reason: input.ignoreStatus || claim.status === "verified" ? null : "not_verified",
      verifier: null,
      critic: null,
      evidenceIds: claim.evidenceIds ?? [],
      conflictRefs: [],
    };
  if (!input.ignoreStatus && claim.status !== "verified") return fail("claim_status_not_verified");
  const versionReviews = (
    await client.query(
      `select * from swarm_review
        where account_id=$1 and run_id=$2 and claim_id=$3 and claim_version=$4
        order by created_at asc, id asc`,
      [account, runId, claim.id, claim.version],
    )
  ).rows.map((row) => reviewRow(row as Record<string, unknown>));
  const verifierRow = (
    await client.query(
      `select verified_version, verified_by, verified_at from swarm_claim
        where account_id=$1 and run_id=$2 and id=$3 and version=$4`,
      [account, runId, claim.id, claim.version],
    )
  ).rows[0] as
    | { verified_version?: unknown; verified_by?: unknown; verified_at?: unknown }
    | undefined;
  if (!input.ignoreStatus && (!verifierRow || Number(verifierRow.verified_version) !== claim.version))
    return fail("verified_version_mismatch");
  const roles = await loadMemberRoles(
    client,
    account,
    runId,
    [...versionReviews.map((review) => review.by), claim.author],
  );
  const author = claim.author;
  // 按 SQL created_at asc, id asc 顺序取最新 Critic 审阅（禁止按随机 UUID 重排）。
  const criticReviews = versionReviews.filter((review) => {
    if (review.by === author) return false;
    if (roles.get(review.by) !== "critic") return false;
    const kind = review.kind;
    const outcome = String(review.outcome ?? "");
    return (
      kind === "refute" ||
      CLEARED_OUTCOMES.has(outcome) ||
      OPEN_OUTCOMES.has(outcome) ||
      (kind === "downgrade" && review.verdict === "upheld")
    );
  });
  const latestCritic = criticReviews.at(-1) ?? null;
  const verifierReviews = versionReviews.filter((review) => {
    if (review.kind !== "verify") return false;
    if (review.by === author || (latestCritic && review.by === latestCritic.by)) return false;
    if (roles.get(review.by) !== "verifier") return false;
    return true;
  });
  const latestVerifierAny = verifierReviews.at(-1) ?? null;
  const latestVerifier =
    latestVerifierAny &&
    latestVerifierAny.verdict === "verified" &&
    (!latestVerifierAny.outcome || latestVerifierAny.outcome === "verified")
      ? latestVerifierAny
      : null;

  if (latestCritic) {
    const latestCriticOutcome = String(latestCritic.outcome ?? "");
    if (latestCritic.kind === "downgrade" && latestCritic.verdict === "upheld")
      return fail("critic_falsified", { critic: latestCritic.by, verifier: latestVerifier?.by ?? null });
    if (latestCritic.verdict === "upheld" || OPEN_OUTCOMES.has(latestCriticOutcome))
      return fail("critic_open_challenge", {
        critic: latestCritic.by,
        verifier: latestVerifier?.by ?? null,
        conflictRefs: latestCritic.conflictRefs ?? latestCritic.evidenceIds ?? [],
      });
  }
  if (!latestVerifier) {
    if (latestVerifierAny && latestVerifierAny.verdict === "not_verifiable")
      return fail("verifier_not_verifiable", { critic: latestCritic?.by ?? null, verifier: latestVerifierAny.by });
    return fail("missing_verifier_review", { critic: latestCritic?.by ?? null });
  }
  if (!input.ignoreStatus && verifierRow?.verified_by && String(verifierRow.verified_by) !== latestVerifier.by)
    return fail("verified_by_mismatch");
  if (claim.negative && latestVerifier.readCompleteness !== "full")
    return fail("negative_requires_full_read", { critic: latestCritic?.by ?? null, verifier: latestVerifier.by });

  // 核当前版绑定的证据与门禁。
  const evidenceIds = await claimEvidenceIds(client, account, runId, claim.id, claim.version);
  const evidence = await loadEvidence(client, account, runId, evidenceIds);
  if (claim.basis === "checked_fact") {
    const primary = evidence.some((entry) => {
      if (entry.access !== "full_text") return false;
      const level = String(entry.sourceLevel ?? "").trim().toLowerCase();
      if (level && ["secondary", "tertiary", "aggregate", "unknown", "二手", "转述"].includes(level))
        return false;
      return true;
    });
    if (!primary)
      return fail("checked_fact_requires_primary_evidence", {
        critic: latestCritic?.by ?? null,
        verifier: latestVerifier.by,
      });
  }
  if (claim.basis === "inference" && claim.conditions.filter((item) => item.trim()).length === 0)
    return fail("inference_requires_premises", { critic: latestCritic?.by ?? null, verifier: latestVerifier.by });
  const window = claim.validWindow ?? null;
  const verifierReviewRow = (
    await client.query(
      "select created_at, receipt_ids from swarm_review where account_id=$1 and run_id=$2 and id=$3",
      [account, runId, latestVerifier.id],
    )
  ).rows[0] as { created_at?: unknown; receipt_ids?: unknown } | undefined;
  const verifierReceiptIdsRaw = readJsonValue(verifierReviewRow?.receipt_ids);
  const verifierReceiptIds = Array.isArray(verifierReceiptIdsRaw)
    ? verifierReceiptIdsRaw.map(String).filter(Boolean)
    : [];
  if (window) {
    const checkedAt = verifierReviewRow?.created_at
      ? new Date(String(verifierReviewRow.created_at)).getTime()
      : Date.now();
    const fromMs = window.from ? Date.parse(window.from) : NaN;
    const toMs = window.to ? Date.parse(window.to) : NaN;
    if (Number.isFinite(fromMs) && checkedAt < fromMs)
      return fail("valid_window_not_yet", { critic: latestCritic?.by ?? null, verifier: latestVerifier.by });
    if (Number.isFinite(toMs) && checkedAt > toMs)
      return fail("valid_window_expired", { critic: latestCritic?.by ?? null, verifier: latestVerifier.by });
  }
  const receiptIds = [
    ...new Set([
      ...verifierReceiptIds,
      ...(latestVerifier.readReceipt ? [latestVerifier.readReceipt] : []),
    ]),
  ];
  const memberMeta = (
    await client.query(
      `select data from swarm_meta
        where account_id=$1 and run_id=$2 and kind='member' and ref_id=$3 limit 1`,
      [account, runId, latestVerifier.by],
    )
  ).rows[0]?.data as Record<string, unknown> | undefined;
  const matched = await matchVerifierReceipts(client, {
    account,
    runId,
    claim,
    verifier: latestVerifier.by,
    receiptIds,
    extraEvidenceIds: latestVerifier.evidenceIds,
    verifySession: typeof memberMeta?.sessionId === "string" ? memberMeta.sessionId : null,
  });
  if (!matched.matched)
    return fail(matched.foreignOnly ? "VERIFY_RECEIPT_FOREIGN" : "missing_matching_read_receipt", {
      critic: latestCritic?.by ?? null,
      verifier: latestVerifier.by,
    });

  if (!latestCritic)
    return fail("missing_critic_review", { verifier: latestVerifier.by });
  const latestCriticOutcome = String(latestCritic.outcome ?? "");
  const criticCleared =
    (latestCritic.kind === "refute" && latestCritic.verdict === "rejected") ||
    CLEARED_OUTCOMES.has(latestCriticOutcome);
  if (!criticCleared)
    return fail("critic_not_cleared", { critic: latestCritic.by, verifier: latestVerifier.by });

  return {
    passed: true,
    reason: null,
    verifier: latestVerifier.by,
    critic: latestCritic.by,
    evidenceIds,
    conflictRefs: [],
  };
}

/**
 * 落一条审查并更新结论状态（PRD §5）。
 *
 * 规则：
 * - 反驳和核实都不能由结论作者本人做；核实的人也不能就是那条结论的反驳者。
 * - 核实必须带自己的证据（回原始出处核，不是复述反驳意见）。
 * - 每条结论最多两轮反驳，改版本不重置；两轮之后还有争议就标「有争议」。
 * - 核实绑定版本：改主张或证据后，旧核实不再作数（门禁看 verified_version）。
 */
export async function reviewClaim(
  client: Client,
  input: {
    account: string;
    runId: string;
    member: string;
    round: number;
    submissionId: string;
    review: ReviewInput;
    /** v2 契约运行：开启 Critic + Verifier 双路径门禁。 */
    strictDualReview?: boolean;
    /** 传入 driverVersion 时 >=2 也自动开启 strictDualReview。 */
    driverVersion?: number;
    /** 开启后强校验 readReceipt / receiptIds 指向本 run 本人 swarm_receipt。 */
    verifyReceipts?: boolean;
  },
): Promise<{ claim: Claim; review: Review; statusBefore: ClaimStatus }> {
  const { account, runId, member, review } = input;
  const strictDualReview =
    input.strictDualReview === true || Number(input.driverVersion ?? 0) >= 2;
  const verifyReceipts = input.verifyReceipts === true;
  const claim = await loadClaim(client, account, runId, review.claimId, review.claimVersion ?? undefined);
  if (claim.author === member)
    throw new ApiFailure(
      "REVIEW_SELF_FORBIDDEN",
      400,
      "不能审自己交的结论：反驳和核实都要由别人做。",
    );
  const rounds = await refuteRounds(client, account, runId, claim.id);
  // 撤回/更正自己那条反驳不算新的一轮：两轮用完也要能收回（D5）。
  const isCorrection = review.kind === "refute" && review.verdict !== "upheld";
  if (review.kind === "refute" && !isCorrection && rounds >= MAX_REFUTE_ROUNDS)
    throw new ApiFailure(
      "REFUTE_ROUNDS_EXHAUSTED",
      400,
      `这条结论已经反驳过 ${rounds} 轮（上限 ${MAX_REFUTE_ROUNDS}），改版本也不重置；还有分歧就按「有争议」呈现，不能写成已证实。`,
    );
  if (review.kind === "verify") {
    const priorRefuter = (
      await client.query(
        `select 1 from swarm_review
          where account_id=$1 and run_id=$2 and claim_id=$3 and kind='refute' and by_member=$4 limit 1`,
        [account, runId, claim.id, member],
      )
    ).rowCount;
    if (priorRefuter)
      throw new ApiFailure(
        "VERIFY_REFUTER_CONFLICT",
        400,
        "反驳和核实要分开人做：你反驳过这条结论，就不能再给它签核实。",
      );
    // v1 保留原有检查；v2 始终先保存审阅意见，再由统一门禁 evaluateClaimGate 计算最终状态（不按顺序拒收）。
    if (!strictDualReview) {
      const openRefute = (
        await client.query(
          `select by_member, reason, verdict from swarm_review
            where account_id=$1 and run_id=$2 and claim_id=$3 and claim_version=$4
              and kind='refute'
            order by created_at desc
            limit 1`,
          [account, runId, claim.id, claim.version],
        )
      ).rows.find((row) => String(row.verdict) === "upheld");
      if (openRefute)
        throw new ApiFailure(
          "VERIFY_OPEN_REFUTE",
          409,
          `这一版还有没解决的反驳（${String(openRefute.by_member)}：${String(openRefute.reason).slice(0, 80)}）。先改主张或补证据出新版本，或者让反驳者撤回，再核实。`,
        );
      const incompleteReading =
        /截断|读不全|没法穷举|未能穷举|无法穷举|只读了摘要|打不开|乱码|核不了|没核到|无法确认全文/.test(
          review.reason,
        );
      if (review.verdict === "verified") {
        if (review.readCompleteness === "partial")
          throw new ApiFailure(
            "VERIFY_NEEDS_FULL_TEXT",
            409,
            "核实自己标了 read_completeness=partial（读不全）：这种情况不能判已核实，请改判 not_verifiable，让结论进「证据不足」。",
          );
        if (incompleteReading)
          throw new ApiFailure(
            "VERIFY_NEEDS_FULL_TEXT",
            409,
            "你写的理由里提到读不全 / 核不了 / 打不开：这种情况不能判已核实，请改判 not_verifiable（证据不足）。",
          );
      }
      const negativeClaim = !!claim.negative;
      if (negativeClaim && review.verdict === "verified" && review.readCompleteness !== "full")
        throw new ApiFailure(
          "VERIFY_NEEDS_FULL_TEXT",
          409,
          "这是否定式结论（某处没有某样东西）：核实要确认自己读全了原文才能判已核实（read_completeness: \"full\"）；读不全就判 not_verifiable，让它进「证据不足」。",
        );
      if (review.verdict === "verified" && review.evidenceIds.length === 0)
        throw new ApiFailure(
          "VERIFY_EVIDENCE_REQUIRED",
          400,
          "核实要自己回原始出处核：把核到的那条证据（来源 + 章节/表号 + 摘句）一起交上来。",
        );
    }
  }
  const outcomeDefault = (() => {
    if (review.kind === "verify")
      return review.verdict === "verified" ? "verified" : "insufficient_evidence";
    if (review.kind === "refute")
      return review.verdict === "upheld" ? "conflicting" : "cleared";
    if (review.kind === "need_evidence") return "insufficient_evidence";
    if (review.kind === "downgrade") return "falsified";
    return null;
  })();
  const outcome = review.outcome ?? outcomeDefault;
  const providedReceiptIds = [
    ...new Set(
      [
        ...(review.receiptIds ?? []),
        ...(review.readReceipt ? [review.readReceipt] : []),
      ].filter(Boolean),
    ),
  ];
  let resolvedEvidenceIds = [...review.evidenceIds];
  let receiptIds = [...providedReceiptIds];
  if (strictDualReview && review.kind === "verify") {
    const memberMetaRow = (
      await client.query(
        `select data from swarm_meta
          where account_id=$1 and run_id=$2 and kind='member' and ref_id=$3 limit 1`,
        [account, runId, member],
      )
    ).rows[0]?.data as Record<string, unknown> | undefined;
    const matched = await matchVerifierReceipts(client, {
      account,
      runId,
      claim,
      verifier: member,
      receiptIds: providedReceiptIds,
      extraEvidenceIds: resolvedEvidenceIds,
      verifySession:
        typeof memberMetaRow?.sessionId === "string" ? memberMetaRow.sessionId : null,
    });
    if (matched.receiptIds.length) {
      receiptIds = [...new Set([...matched.receiptIds, ...providedReceiptIds])];
    }
    if (!resolvedEvidenceIds.length && matched.matchedEvidenceIds.length) {
      resolvedEvidenceIds = matched.matchedEvidenceIds;
    }
  }
  const conflictRefs = [
    ...new Set([
      ...(review.conflictRefs ?? []),
      ...(outcome === "conflicting" && !(review.conflictRefs?.length)
        ? resolvedEvidenceIds
        : []),
    ]),
  ];
  const id = randomUUID();
  await client.query(
    `insert into swarm_review(
       account_id,run_id,id,claim_id,claim_version,kind,by_member,reason,evidence_ids,verdict,round,task_id,submission_id,read_completeness,
       outcome,receipt_ids,conflict_refs
     ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb)`,
    [
      account,
      runId,
      id,
      claim.id,
      claim.version,
      review.kind,
      member,
      review.reason,
      JSON.stringify(resolvedEvidenceIds),
      review.verdict,
      input.round,
      review.taskId,
      input.submissionId,
      review.readCompleteness ?? null,
      outcome,
      receiptIds.length ? JSON.stringify(receiptIds) : null,
      conflictRefs.length ? JSON.stringify(conflictRefs) : null,
    ],
  );
  const statusBefore = claim.status;
  let status: ClaimStatus = claim.status;
  let statusReason: string | null = claim.statusReason ?? null;
  let verifiedVersion: number | null = null;
  let verifiedBy: string | null = null;
  if (strictDualReview) {
    // v2 统一由唯一门禁函数重算状态：Critic 与 Verifier 可任意顺序到达，后到者自动触发升级。
    const gate = await evaluateClaimGate(client, {
      account,
      runId,
      claim,
      strict: true,
      ignoreStatus: true,
    });
    if (gate.passed && gate.verifier) {
      status = "verified";
      statusReason = null;
      verifiedVersion = claim.version;
      verifiedBy = gate.verifier;
    } else if (gate.reason === "critic_falsified") {
      status = "falsified";
      statusReason = `已降级/证伪：${review.reason.slice(0, 200)}`;
    } else if (gate.reason === "critic_open_challenge") {
      status = "disputed";
      statusReason = review.kind === "refute" ? review.reason.slice(0, 400) : statusReason ?? "存在未决争议";
    } else if (gate.reason === "missing_critic_review" && gate.verifier) {
      status = "awaiting_refute";
      statusReason = "独立核实已通过，等待反驳者审阅";
    } else if (gate.reason === "missing_verifier_review" && gate.critic) {
      status = "awaiting_verify";
      statusReason = "反驳审阅已通过，等待独立核实";
    } else if (
      gate.reason === "verifier_not_verifiable" ||
      review.kind === "need_evidence" ||
      (review.kind === "verify" && review.verdict === "not_verifiable")
    ) {
      status = "insufficient";
      statusReason = `证据不足：${review.reason.slice(0, 200)}`;
    } else if (
      gate.reason === "missing_matching_read_receipt" ||
      gate.reason === "VERIFY_RECEIPT_FOREIGN" ||
      gate.reason === "negative_requires_full_read" ||
      gate.reason === "checked_fact_requires_primary_evidence" ||
      gate.reason === "inference_requires_premises" ||
      gate.reason === "valid_window_not_yet" ||
      gate.reason === "valid_window_expired"
    ) {
      status = "insufficient";
      statusReason = `审阅意见已保存，但暂未满足升级条件（${gate.reason}）`;
    } else if (review.kind === "refute" && review.verdict === "upheld") {
      status = "disputed";
      statusReason = review.reason.slice(0, 400);
    } else if (review.kind === "refute" && review.verdict === "rejected") {
      status = "awaiting_verify";
      statusReason = "反驳没有成立，等独立核实";
    } else if (review.kind === "downgrade" && review.verdict === "upheld") {
      status = "falsified";
      statusReason = `已降级/证伪：${review.reason.slice(0, 200)}`;
    }
  } else {
    if (review.kind === "verify") {
      if (review.verdict === "verified") {
        status = "verified";
        statusReason = null;
        verifiedVersion = claim.version;
        verifiedBy = member;
      } else if (review.verdict === "not_verifiable") {
        status = "insufficient";
        statusReason = `核实未能成立：${review.reason.slice(0, 200)}`;
      }
    } else if (review.kind === "refute" && review.verdict === "upheld") {
      status = "disputed";
      statusReason = review.reason.slice(0, 400);
    } else if (review.kind === "refute" && review.verdict === "rejected") {
      status = "awaiting_verify";
      statusReason = "反驳没有成立，等独立核实";
    } else if (review.kind === "need_evidence") {
      status = "insufficient";
      statusReason = `需要补证据：${review.reason.slice(0, 200)}`;
    } else if (review.kind === "downgrade" && review.verdict === "upheld") {
      status = "falsified";
      statusReason = `已降级/证伪：${review.reason.slice(0, 200)}`;
    }
  }
  // 只有「成立的反驳」才加一轮；更正/撤回不加（也才不会撞上限）。
  const refuteRound = review.kind === "refute" && review.verdict === "upheld" ? rounds + 1 : rounds;
  await client.query(
    `update swarm_claim
        set status=$4,
            status_reason=$5,
            refute_rounds=$6,
            verified_version=case when $4='verified' then coalesce($7, verified_version) else null end,
            verified_by=case when $4='verified' then coalesce($8, verified_by) else null end,
            verified_at=case when $4='verified' then coalesce(verified_at, now()) else null end
      where account_id=$1 and run_id=$2 and id=$3 and version=$9`,
    [
      account,
      runId,
      claim.id,
      status,
      statusReason,
      refuteRound,
      verifiedVersion,
      verifiedBy,
      claim.version,
    ],
  );
  // 这条结论上的全部审查 id（跨版本）：详情和页面按它列审查记录。
  const reviewIds = (
    await client.query(
      `select id from swarm_review
        where account_id=$1 and run_id=$2 and claim_id=$3 order by created_at asc, id asc`,
      [account, runId, claim.id],
    )
  ).rows.map((row) => String(row.id));
  const updated: Claim = {
    ...claim,
    status,
    ...(statusReason ? { statusReason } : {}),
    refuteRounds: refuteRound,
    reviews: reviewIds,
  };
  return {
    claim: updated,
    statusBefore,
    review: {
      id,
      claimId: claim.id,
      claimVersion: claim.version,
      kind: review.kind,
      by: member,
      reason: review.reason,
      evidenceIds: resolvedEvidenceIds,
      verdict: review.verdict,
      round: input.round,
      taskId: review.taskId ?? "",
      ...(receiptIds.length ? { readReceipt: receiptIds[0] } : {}),
      ...(outcome ? { outcome } : {}),
      ...(conflictRefs.length ? { conflictRefs } : {}),
    },
  };
}

// ── 路线登记 ───────────────────────────────────────
const normalize = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。、；：,.;:!?！？（）()《》“”"'’「」【】…·—\-]/g, "");

/** 中文没有空格，按字二元组算 Jaccard：够粗糙，但用来判「是不是同一件事」够用。 */
function similarity(a: string, b: string): number {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const grams = (value: string) => {
    const set = new Set<string>();
    for (let i = 0; i < value.length - 1; i += 1) set.add(value.slice(i, i + 2));
    if (!set.size) set.add(value);
    return set;
  };
  const ga = grams(na);
  const gb = grams(nb);
  let shared = 0;
  for (const gram of ga) if (gb.has(gram)) shared += 1;
  return shared / (ga.size + gb.size - shared);
}

/**
 * 是不是同一条路线（PRD §4：同义改写不能登记成新路线）。
 * 依次看：标题一模一样、标题互相包含、标题高度相似、方法族相同且做法相近、做法高度相似。
 */
export function sameRoute(
  a: { title: string; idea?: string; approachFamily?: string },
  b: { title: string; idea?: string; approachFamily?: string },
): boolean {
  const ta = normalize(a.title);
  const tb = normalize(b.title);
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  // 一条是另一条的前缀/子串：负责人常把计划里的短标题展开成长标题。
  if (ta.length >= 6 && tb.length >= 6 && (ta.includes(tb) || tb.includes(ta))) return true;
  if (similarity(ta, tb) >= 0.55) return true;
  const fa = normalize(a.approachFamily ?? "");
  const fb = normalize(b.approachFamily ?? "");
  if (fa && fb && fa === fb && similarity(a.idea ?? "", b.idea ?? "") >= 0.35) return true;
  return similarity(a.idea ?? "", b.idea ?? "") >= 0.6;
}

export type ApproachInput = {
  routeId?: string | null;
  title: string;
  idea: string;
  approachFamily: string;
  tags: string[];
  state?: SwarmApproach["state"];
  gap?: string | null;
  blockedReason?: string | null;
  reopenReason?: string | null;
  mergedInto?: string | null;
};

export function readApproach(value: unknown): ApproachInput {
  const input = obj(value);
  const title = str(input.title);
  if (!title) throw new ApiFailure("APPROACH_INVALID", 400, "路线要有名字。");
  const state = str(input.state) ?? undefined;
  if (state && !["active", "blocked", "stopped", "reopened", "merged"].includes(state))
    throw new ApiFailure("APPROACH_INVALID", 400, "路线状态不对。");
  return {
    routeId: str(input.routeId),
    title: title.slice(0, 200),
    idea: (str(input.idea) ?? "").slice(0, 1000),
    approachFamily: (str(input.approachFamily) ?? title).slice(0, 120),
    tags: list(input.tags).map((tag) => String(tag).slice(0, 60)).slice(0, 8),
    ...(state ? { state: state as SwarmApproach["state"] } : {}),
    gap: str(input.gap),
    blockedReason: str(input.blockedReason),
    reopenReason: str(input.reopenReason),
    mergedInto: str(input.mergedInto),
  };
}

/**
 * 登记路线：认识同一条（方法族 + 标题归一化后相同）就不再新开一条；
 * 要重开一条阻塞的路线，必须写明新机制（PRD §4：只有登记具体新机制才可重新投入）。
 */
export async function putApproach(
  client: Client,
  input: { account: string; runId: string; approach: ApproachInput },
): Promise<{ route: SwarmApproach; created: boolean }> {
  const { account, runId, approach } = input;
  const existing = (
    await client.query(
      "select * from swarm_approach where account_id=$1 and run_id=$2",
      [account, runId],
    )
  ).rows.map((row) => ({
    routeId: String(row.route_id),
    title: String(row.title),
    idea: String(row.idea),
    approachFamily: String(row.approach_family),
    tags: (row.tags as string[]) ?? [],
    state: row.state as SwarmApproach["state"],
    gap: row.gap ? String(row.gap) : undefined,
    blockedReason: row.blocked_reason ? String(row.blocked_reason) : undefined,
    reopenReason: row.reopen_reason ? String(row.reopen_reason) : undefined,
  }));
  // 先按 route_id 精确找；找不到（负责人自造了 r-4 这种）再按「是不是同一件事」找。
  const wanted =
    (approach.routeId ? existing.find((route) => route.routeId === approach.routeId) : undefined) ??
    existing.find((route) => sameRoute(route, approach));
  const routeId = wanted?.routeId ?? approach.routeId ?? `r-${existing.length + 1}`;
  const reopening = wanted?.state === "blocked" || wanted?.state === "stopped";
  if (reopening && !approach.reopenReason)
    throw new ApiFailure(
      "APPROACH_REOPEN_REASON_REQUIRED",
      400,
      "这条路线是阻塞/停止的；要重开必须写明新机制（reopen_reason），空泛的进度不算。",
    );
  if (approach.state === "blocked" && !approach.blockedReason && !approach.gap)
    throw new ApiFailure("APPROACH_BLOCKED_REASON_REQUIRED", 400, "标阻塞要写清卡在哪（blocked_reason 或 gap）。");
  const state = approach.state ?? (reopening ? "reopened" : "active");
  const next: SwarmApproach = {
    id: routeId,
    title: approach.title,
    idea: approach.idea,
    approachFamily: approach.approachFamily,
    tags: approach.tags,
    state,
    ...(approach.gap ? { gap: approach.gap } : {}),
    ...(approach.blockedReason ? { blockedReason: approach.blockedReason } : {}),
    ...(approach.reopenReason ? { reopenReason: approach.reopenReason } : {}),
    taskIds: [],
    memberIds: [],
  };
  const version = wanted
    ? Number(
        (
          await client.query(
            "select version from swarm_approach where account_id=$1 and run_id=$2 and route_id=$3",
            [account, runId, routeId],
          )
        ).rows[0]?.version ?? 1,
      ) + 1
    : 1;
  await client.query(
    `insert into swarm_approach(
       account_id,run_id,route_id,title,idea,approach_family,tags,state,gap,blocked_reason,reopen_reason,merged_into,version
     ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     on conflict (account_id,run_id,route_id) do update set
       title=excluded.title, idea=excluded.idea, approach_family=excluded.approach_family,
       tags=excluded.tags, state=excluded.state,
       -- 没给的缺口 / 阻塞原因要保留：重开一条路线不该把记下来的缺口冲掉。
       gap=coalesce(excluded.gap, swarm_approach.gap),
       blocked_reason=coalesce(excluded.blocked_reason, swarm_approach.blocked_reason),
       reopen_reason=coalesce(excluded.reopen_reason, swarm_approach.reopen_reason),
       merged_into=coalesce(excluded.merged_into, swarm_approach.merged_into),
       version=excluded.version, updated_at=now()`,
    [
      account,
      runId,
      routeId,
      next.title,
      next.idea,
      next.approachFamily,
      JSON.stringify(next.tags),
      next.state,
      approach.gap ?? null,
      approach.blockedReason ?? null,
      approach.reopenReason ?? null,
      approach.mergedInto ?? null,
      version,
    ],
  );
  return { route: next, created: !wanted };
}

/** 读全部登记的路线（快照合并用）。 */
export async function loadApproaches(
  client: Client,
  account: string,
  runId: string,
): Promise<SwarmApproach[]> {
  const rows = (
    await client.query(
      "select * from swarm_approach where account_id=$1 and run_id=$2 order by created_at",
      [account, runId],
    )
  ).rows;
  return rows.map((row) => ({
    id: String(row.route_id),
    title: String(row.title),
    idea: String(row.idea),
    approachFamily: String(row.approach_family),
    tags: (row.tags as string[]) ?? [],
    state: row.state as SwarmApproach["state"],
    ...(row.gap ? { gap: String(row.gap) } : {}),
    ...(row.blocked_reason ? { blockedReason: String(row.blocked_reason) } : {}),
    ...(row.reopen_reason ? { reopenReason: String(row.reopen_reason) } : {}),
    taskIds: [],
    memberIds: [],
  }));
}

export { MAX_EVIDENCE_PER_SUBMISSION };

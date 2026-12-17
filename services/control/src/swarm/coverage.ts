// 覆盖视图（18 广度返工 B4②）：按计划里的几条路线（问题被拆成的几个轴），
// 列出「已经查证过的名字」和「被提到但还没查的名字」。只给数据，不替负责人决定查不查。
//
// 名字怎么抽：不调模型，靠三组保守规则——
//   1) 拉丁名：2–4 个首字母大写的词（World Anvil / Aeon Timeline），或单个驼峰/全大写专名（Wikidata、OSRM）；
//   2) 中文名：书名号 / 引号里的（《…》「…」“…”），以及「数字+字」这种产品名（51码字）；
//   3) 明确的域名/仓库名（github.com/xxx、xxx.io）。
// 归到哪个轴：用这条名字证据是从哪条路线的结论引来的；没有证据的名，按它出现在哪条路线的结论里归轴。
// 「查证过」= 这条名字自己有一条证据（source.title/ref/quote 里出现），否则算「被提到但没查」。

export type CoverageAxis = {
  routeId: string;
  title: string;
  /** 已经有证据的名字（去重后）。 */
  checked: string[];
  /** 结论里提到、但没有任何一条证据指向的名字。 */
  mentioned: string[];
};

export type Coverage = {
  axes: CoverageAxis[];
  checkedTotal: number;
  mentionedTotal: number;
  /** 抽查用的样例，交付单里直接贴。 */
  note: string;
};

const STOPWORDS = new Set([
  "The",
  "This",
  "That",
  "There",
  "These",
  "Those",
  "However",
  "Because",
  "Figure",
  "Table",
  "Section",
  "Abstract",
  "Introduction",
  "Appendix",
  "Chapter",
  "Part",
  "Page",
  "Using",
  "Based",
  "Adding",
  "Additional",
  "Creating",
  "Overview",
  "Examples",
  "Example",
  "Article",
  "Articles",
  "Actors",
  "Actor",
  "Agents",
  "Agent",
  "Players",
  "Player",
  "Users",
  "User",
  "Changelog",
  "Features",
  "Getting",
  "Started",
  "Guide",
  "Docs",
  "Documentation",
  "Plugin",
  "Plugins",
  "Update",
  "Updates",
  "Notes",
  "Release",
  "Releases",
  "API",
  "URL",
  "DOI",
  "PDF",
  "LLM",
  "LLMs",
  "OK",
  "Yes",
  "No",
  // 标题里常见、但显然不是名字的缩写/虚词
  "AI",
  "BY",
  "AND",
  "OR",
  "NO",
  "OF",
  "IN",
  "ON",
  "AT",
  "TO",
  "CC",
  "ARXIV",
  "FIG",
  "EQ",
  "ET",
  "AL",
  "VS",
  "ID",
  "URL",
  "API",
]);

/** 一个「专名」长什么样：多词大驼峰、驼峰连写、全大写缩写、带数字、或域名/仓库 token。 */
function looksProperLatin(raw: string): boolean {
  const name = raw.trim();
  if (!name || STOPWORDS.has(name)) return false;
  if (/\d/.test(name)) return true; // 51码字 / GPT-4 / Seedance 2.5
  const words = name.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return words.every((word) => /^[A-Z]/.test(word));
  const single = words[0] ?? "";
  if (/^[A-Z][a-z]+(?:[A-Z][A-Za-z]+)+$/.test(single)) return true; // OpenStreetMap
  if (/^[A-Z]{2,6}$/.test(single)) return true; // OSRM / MIT / OGC
  // 单个首字母大写的词：只有来自域名/仓库名时才算（Wikidata、WorldAnvil），
  // 标题里的普通首字母大写词（Actors / Adding / Article）不算。
  return false;
}

/** 从 URL 里取出站点名与「owner/repo」。 */
export function siteNamesOf(url: string): string[] {
  const raw = String(url ?? "").trim();
  if (!raw) return [];
  let host = "";
  let path = "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
    host = parsed.hostname.replace(/^www\./, "");
    path = parsed.pathname;
  } catch {
    const [maybeHost, ...rest] = raw.split("/");
    host = maybeHost ?? "";
    path = rest.join("/");
  }
  const names = new Set<string>();
  // 不少证据的 ref 其实是一整句引用（不是网址）：只有长得像域名的才解析。
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+$/i.test(host)) return [];
  if (host.length > 60) return [];
  const parts = host.split(".").filter(Boolean);
  const brand = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
  if (brand && brand.length >= 3 && brand.length <= 24 && /^[a-z0-9-]+$/i.test(brand) && brand !== "github" && brand !== "raw")
    names.add(brand.charAt(0).toUpperCase() + brand.slice(1));
  if (/github\.com$|githubusercontent\.com$/.test(host)) {
    const segments = path.split("/").filter(Boolean);
    const owner = segments[0];
    if (owner && !["main", "raw", "blob", "tree"].includes(owner)) names.add(owner);
  }
  return [...names];
}

/** 从一段文字里抽候选名字（保守：宁可漏，也不要短语）。 */
export function extractNames(text: string, options: { allowSingleWord?: boolean } = {}): string[] {
  const found = new Set<string>();
  const push = (value: string) => {
    const name = value.trim().replace(/^[「《“"]|[」》”"]$/g, "").trim();
    if (name.length < 2 || name.length > 40) return;
    // 名字里不该有标点、URL、引文残片（复测里「… — Wikipedia https:」就是这么进来的）。
    if (/[—–:;()\[\]{},.§\n\r"'|]/.test(name)) return;
    if (/https?:/i.test(name)) return;
    if (name.split(/\s+/).filter(Boolean).length > 4) return;
    if (!looksProperLatin(name)) return;
    found.add(name);
  };
  // 1) 书名号 / 引号里的中文名字：短、不带句读
  for (const match of text.matchAll(/[「《“"]([^「」《》“”"]{2,40})[」》”"]/g)) {
    const inner = match[1].trim();
    if (!/[\u4e00-\u9fa5]/.test(inner)) continue;
    if (inner.length > 12) continue;
    if (/[。，、；：！？,;+→/]/.test(inner)) continue;
    if (/(的|是|与|和|或|能否|是否|有没有|怎么|如何|哪些)/.test(inner)) continue;
    found.add(inner);
  }
  // 2) 拉丁专名：2–4 个首字母大写的词
  for (const match of text.matchAll(/\b([A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+){1,3})\b/g)) push(match[1]);
  // 3) 驼峰 / 全大写缩写
  for (const match of text.matchAll(/\b([A-Z][a-z]+(?:[A-Z][A-Za-z]+)+|[A-Z]{2,6})\b/g)) push(match[1]);
  // 4) 数字 + 中文字的产品名（51码字）
  for (const match of text.matchAll(/\b(\d{1,3}[\u4e00-\u9fa5]{2,6})\b/g))
    if (!/(的|是|与|和|或)/.test(match[1])) found.add(match[1]);
  // 5) 域名 / 仓库名（只在要求时开）
  if (options.allowSingleWord) for (const name of siteNamesOf(text)) found.add(name);
  return [...found];
}

const normalize = (name: string) =>
  name
    .toLowerCase()
    .replace(/[\s\-_:：·、,，.。()（）/]/g, "");

export type CoverageInput = {
  routes: Array<{ id: string; title: string }>;
  claims: Array<{ id: string; text: string; routeId: string | null; evidenceIds: string[] }>;
  evidence: Array<{
    id: string;
    claimIds: string[];
    source: { title?: string; ref?: string };
    locator: { quote?: string; section?: string } | null;
  }>;
};

/** 算出覆盖视图：每个轴的已查证 / 提到但没查。 */
export function buildCoverage(input: CoverageInput): Coverage {
  // 每条证据的「可匹配文本」：标题 + 来源 + 定位 + 摘句，归一化后用来判断「这个名字查过没有」。
  const evidenceTexts = input.evidence.map((entry) => ({
    id: entry.id,
    axis:
      entry.claimIds
        .map((id) => input.claims.find((claim) => claim.id === id)?.routeId)
        .find((routeId) => routeId) ?? "",
    text: normalize(
      [
        entry.source?.title ?? "",
        entry.source?.ref ?? "",
        entry.locator?.quote ?? "",
        entry.locator?.section ?? "",
      ].join(" "),
    ),
    raw: [
      entry.source?.title ?? "",
      entry.source?.ref ?? "",
      entry.locator?.quote ?? "",
      entry.locator?.section ?? "",
    ].join(" \n "),
  }));

  // 已查证：证据文本里抽出来的名字，加上「结论提到、同时证据文本里也出现过」的名字。
  const checked = new Map<string, { name: string; axis: string }>();
  const markChecked = (name: string, axis: string) => {
    const key = normalize(name);
    if (!checked.has(key)) checked.set(key, { name, axis });
  };
  for (const entry of evidenceTexts) {
    for (const name of extractNames(entry.raw)) markChecked(name, entry.axis);
    // 站点名（worldanvil.com → Worldanvil）与 GitHub 仓库（OnlyWorlds）算查证过的名字。
    for (const name of siteNamesOf(String(entry.raw ?? ""))) markChecked(name, entry.axis);
  }

  const mentioned = new Map<string, { name: string; axis: string }>();
  for (const claim of input.claims) {
    const axisId = claim.routeId ?? "";
    for (const name of extractNames(claim.text)) {
      const key = normalize(name);
      if (checked.has(key)) continue;
      // 名字在证据里出现过（比如 World Anvil 对上 worldanvil.com）：算查证过。
      if (evidenceTexts.some((entry) => entry.text.includes(key))) {
        markChecked(name, axisId || evidenceTexts.find((entry) => entry.text.includes(key))?.axis || "");
        continue;
      }
      if (!mentioned.has(key)) mentioned.set(key, { name, axis: axisId });
    }
  }

  const routes = input.routes.map((route) => ({ id: String(route.id ?? ""), title: route.title }));
  const axes = routes.map((route) => ({
    routeId: route.id,
    title: route.title,
    checked: [...checked.values()]
      .filter((entry) => entry.axis === route.id)
      .map((entry) => entry.name)
      .sort()
      .slice(0, 30),
    mentioned: [...mentioned.values()]
      .filter((entry) => entry.axis === route.id)
      .map((entry) => entry.name)
      .sort()
      .slice(0, 30),
  }));
  // 没归到任何路线的：单列一个轴，别丢。
  const isKnownRoute = (axis: string) => routes.some((route) => route.id === axis);
  const orphanChecked = [...checked.values()].filter((entry) => !isKnownRoute(entry.axis));
  const orphanMentioned = [...mentioned.values()].filter((entry) => !isKnownRoute(entry.axis));
  if (orphanChecked.length || orphanMentioned.length)
    axes.push({
      routeId: "",
      title: "未归到路线",
      checked: orphanChecked.map((entry) => entry.name).sort().slice(0, 30),
      mentioned: orphanMentioned.map((entry) => entry.name).sort().slice(0, 30),
    });

  // 空轴不显示（路线改名后会留下没有名字的旧轴，E2）。
  const visibleAxes = axes.filter((axis) => axis.checked.length + axis.mentioned.length > 0);
  const checkedTotal = checked.size;
  const mentionedTotal = mentioned.size;
  return {
    axes: visibleAxes,
    checkedTotal,
    mentionedTotal,
    note:
      mentionedTotal > 0
        ? `有 ${mentionedTotal} 个名字在结论里被提到、但没有任何证据指向它们。`
        : "结论里提到的名字都至少有一条证据。",
  };
}

/** 进缺口的那几行（每条轴一行，避免把缺口列表冲爆）。 */
export function coverageGaps(coverage: Coverage): string[] {
  return coverage.axes
    .filter((axis) => axis.mentioned.length > 0)
    .slice(0, 6)
    .map(
      (axis) =>
        `覆盖（${axis.title || axis.routeId}）：提到但没查证的名字 —— ${axis.mentioned
          .slice(0, 8)
          .join("、")}`,
    );
}

// ── Swarm v2 契约矩阵 / 完整轮 / lanes / progress（54b §4）─────────────
import type pg from "pg";
import { createHash } from "node:crypto";
import type {
  Cell,
  Claim,
  Evidence,
  GapMatrix,
  Lane,
  Review,
  SourceTier,
  SwarmContract,
  SwarmPhase,
  SwarmPlan,
  SwarmTask,
} from "@reinlab/contracts";
import {
  claimEvidenceIds,
  claimRow,
  evaluateClaimGate,
  evidenceRow,
  loadEvidence,
  reviewRow,
  type ClaimGateResult,
} from "./blackboard";
import { loadFold, type FoldContext, type FoldState } from "./project";
import { PREFLIGHT_RULE_VERSION } from "../sensing/preflight";

export type RunKey = { account: string; runId: string };
export type Cut = RunKey & { planVersion: number; round: number; seq: number };

export type RoundCellStats = {
  targetId: string | null;
  dimensionId: string;
  complete: boolean;
  firstSeen: string[];
  zeroGainRounds: number;
  receiptIds: string[];
};
export type RoundStats = {
  turnId: string;
  firstSeen: string[];
  cells: RoundCellStats[];
};
export type Projection = { gapMatrix: GapMatrix; lanes: Lane[] };

type Client = pg.PoolClient;

const covSha = (value: unknown) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");

function covStable(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(covStable).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${covStable(obj[key])}`)
    .join(",")}}`;
}

function parseJsonLoose(value: unknown): any {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseJsonObj(value: unknown): Record<string, any> {
  const parsed = parseJsonLoose(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, any>)
    : {};
}

const normalizeLocatorText = (value: unknown) =>
  String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

function normalizeEvidenceSourceRef(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return "";
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      url.protocol = url.protocol.toLowerCase();
      url.hostname = url.hostname.toLowerCase();
      if (url.protocol === "https:" && url.port === "443") url.port = "";
      if (url.protocol === "http:" && url.port === "80") url.port = "";
      url.hash = "";
      return url.href;
    } catch {
      return text;
    }
  }
  return text;
}

function evidenceLocatorFingerprint(locator: Evidence["locator"]): string {
  if (!locator) return "";
  return covStable({
    page: locator.page ?? null,
    section: normalizeLocatorText(locator.section),
    lines: normalizeLocatorText(locator.lines),
    quote: normalizeLocatorText(locator.quote),
  });
}

type ProbeRecord = {
  id: string;
  receiptId: string;
  targetKey: string;
  requirementId: string;
  ruleVersion: string;
  passed: boolean;
  reason: string | null;
  measurements: Record<string, any>;
  observedAt: string;
};

function readProbeRecord(row: Record<string, any>): ProbeRecord {
  return {
    id: String(row.id),
    receiptId: String(row.receipt_id),
    targetKey: String(row.target_key ?? "__global__"),
    requirementId: String(row.requirement_id ?? "global"),
    ruleVersion: String(row.rule_version ?? ""),
    passed: row.passed === true,
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    measurements: parseJsonObj(row.measurements),
    observedAt: new Date(row.observed_at ?? Date.now()).toISOString(),
  };
}

function probeAssetIdentity(probe: ProbeRecord): string | null {
  const m = probe.measurements ?? {};
  const files = parseJsonObj(m.files);
  const primary = parseJsonObj(files.primary);
  const primaryHash =
    (typeof primary.hash === "string" && primary.hash) ||
    (typeof m.sha256 === "string" && m.sha256) ||
    (typeof m.rawSha256 === "string" && m.rawSha256) ||
    null;
  const kind = String(m.kind ?? "");
  switch (kind) {
    case "direct_pdf":
      return primaryHash ? `pdf:${primaryHash}` : null;
    case "high_res_image":
      return primaryHash ? `image:${primaryHash}` : null;
    case "readable_webpage":
      return primaryHash ? `webpage:${primaryHash}` : null;
    case "git_repo": {
      const repo = typeof m.canonicalRepo === "string" ? m.canonicalRepo : "";
      const commit = typeof m.commitSha === "string" ? m.commitSha : "";
      return repo && commit ? `repo:${repo.toLowerCase()}@${commit}` : null;
    }
    case "captioned_video": {
      const platform = String(m.platform ?? "");
      const videoId = String(m.videoId ?? "");
      if (!platform || !videoId) return null;
      if (m.requireCaptions === false || m.timecodeChecked === false)
        return `video:${platform}:${videoId}:meta:${primaryHash ?? ""}`;
      return `video:${platform}:${videoId}:${String(m.track ?? "")}:${String(m.language ?? "")}`;
    }
    case "geo_point": {
      const provider = String(m.provider ?? "");
      const poiId = String(m.poiId ?? "");
      return provider && poiId ? `geo:${provider}:${poiId}` : null;
    }
    default:
      return primaryHash ? `${kind || "probe"}:${primaryHash}` : null;
  }
}

function probeFilesComplete(probe: ProbeRecord): boolean {
  const measurements = probe.measurements ?? {};
  const files = parseJsonObj(measurements.files);
  const primary = parseJsonObj(files.primary);
  if (!primary || typeof primary.storageKey !== "string" || !primary.storageKey) return false;
  if (typeof primary.hash !== "string" || !/^[0-9a-f]{64}$/i.test(primary.hash)) return false;
  if (typeof primary.bytes !== "number" || !Number.isFinite(primary.bytes) || primary.bytes < 0) return false;
  const sidecars = parseJsonObj(files.sidecars);
  const hasSidecar = (name: string) => {
    const entry = parseJsonObj(sidecars[name]);
    return Boolean(
      entry &&
        typeof entry.storageKey === "string" &&
        entry.storageKey &&
        typeof entry.hash === "string" &&
        entry.hash &&
        typeof entry.bytes === "number" &&
        Number.isFinite(entry.bytes) &&
        entry.bytes >= 0,
    );
  };
  const kind = String(measurements.kind ?? "");
  if (kind === "direct_pdf") return hasSidecar("toc") && hasSidecar("pages.jsonl");
  if (kind === "readable_webpage") return hasSidecar("content.md") && hasSidecar("headings");
  if (kind === "git_repo") return hasSidecar("meta") && hasSidecar("tree") && hasSidecar("snippets");
  if (kind === "captioned_video") {
    if (measurements.requireCaptions === false || measurements.timecodeChecked === false)
      return hasSidecar("meta");
    return hasSidecar("meta") && hasSidecar("transcript");
  }
  return true;
}

function evidenceFingerprint(
  evidence: Evidence,
  probes: Map<string, ProbeRecord>,
  docHashes: Map<string, string>,
): string {
  const probe = evidence.probeId ? probes.get(evidence.probeId) : undefined;
  const assetKey = probe && probe.passed && probeFilesComplete(probe) ? probeAssetIdentity(probe) : null;
  if (assetKey) return covSha(`asset:${assetKey}`);
  let bodyKey = "";
  if (evidence.docId && docHashes.get(evidence.docId)) bodyKey = `doc:${docHashes.get(evidence.docId)}`;
  else if (evidence.probeId && probe) {
    const primaryHash =
      parseJsonObj(parseJsonObj(probe.measurements?.files).primary).hash ??
      probe.measurements?.sha256 ??
      null;
    bodyKey = primaryHash ? `probe:${primaryHash}` : `probe:${probe.id}`;
  } else {
    const ref = normalizeEvidenceSourceRef(evidence.source?.ref);
    bodyKey = `src:${ref}#${String(evidence.source?.version ?? "")}`;
  }
  return covSha(
    covStable({
      body: bodyKey,
      locator: evidenceLocatorFingerprint(evidence.locator),
    }),
  );
}

function sourceOriginalKey(
  evidence: Evidence,
  probes: Map<string, ProbeRecord>,
  docHashes: Map<string, string>,
): string {
  const probe = evidence.probeId ? probes.get(evidence.probeId) : undefined;
  if (probe && probe.passed && probeFilesComplete(probe)) {
    const asset = probeAssetIdentity(probe);
    if (asset) return `asset:${asset}`;
  }
  if (evidence.docId && docHashes.get(evidence.docId)) return `doc:${docHashes.get(evidence.docId)}`;
  const ref = normalizeEvidenceSourceRef(evidence.source?.ref);
  return `src:${ref}#${String(evidence.source?.version ?? "")}`;
}

function classifySourceRelation(evidence: Evidence): {
  classified: boolean;
  primary: boolean;
  tier: SourceTier | null;
} {
  const criterion = String(evidence.sourceCriterion ?? "").trim();
  const level = String(evidence.sourceLevel ?? "").trim();
  const text = `${criterion} ${level}`.trim();
  const classified = text.length > 0 && criterion.length + level.length > 0;
  if (!classified) return { classified: false, primary: false, tier: evidence.sourceTier ?? null };
  const primary =
    /\bprimary\b|\bofficial\b|\boriginal\b|\bfirst[- ]?hand\b|\bdirect\b|\brepository\b|一手|直接测量|实测|官方|原仓|原文|原始/i.test(
      text,
    );
  const lower = text.toLowerCase();
  const secondary =
    /secondary|tertiary|aggregate|unknown|二手|转述/.test(lower);
  return { classified: true, primary: primary && !secondary, tier: evidence.sourceTier ?? null };
}

type CellSpec = {
  targetId: string | null;
  dimensionId: string;
  required: number;
  requirements: SwarmContract["assetRequirements"];
};

type ProjectionDeps = {
  runRow: Record<string, any>;
  contract: SwarmContract;
  plan: SwarmPlan | null;
  fold: FoldState;
  allClaimRows: Record<string, any>[];
  claims: Claim[];
  claimDims: Map<string, string[]>;
  claimTargets: Map<string, string | null>;
  claimEvidenceIds: Map<string, string[]>;
  evidenceById: Map<string, Evidence>;
  probes: Map<string, ProbeRecord>;
  probeRows: ProbeRecord[];
  docHashes: Map<string, string>;
  reviewsByClaim: Map<string, Review[]>;
  gateByClaim: Map<string, ClaimGateResult>;
  conflictByClaim: Map<string, string[]>;
  receipts: Array<{ row: Record<string, any>; details: Record<string, any> }>;
  submissions: Array<{ member: string; kind: string; result: Record<string, any>; createdAt: string }>;
  routeTargets: Map<string, string | null>;
  memberRoutes: Map<string, string | null>;
  routeTasks: Map<string, SwarmTask>;
};

async function loadProjectionDeps(
  client: Client,
  cut: Cut,
): Promise<ProjectionDeps | null> {
  const runRow = (
    await client.query(
      `select run_id, dossier_id, question, state, phase, round, plan_version,
              limit_rounds, limit_minutes, active_ms, active_since, contract,
              driver_version, barrier_crossed_at, delivery_draft, progress_seq,
              narrative, finish_reason, finish_deadline, started_at, ended_at
         from swarm_run where account_id=$1 and run_id=$2`,
      [cut.account, cut.runId],
    )
  ).rows[0] as Record<string, any> | undefined;
  if (!runRow) return null;
  const contract = parseJsonObj(runRow.contract) as SwarmContract;
  if (!contract || contract.version !== 2) return null;
  const planRow = (
    await client.query(
      `select document from swarm_plan where account_id=$1 and run_id=$2
        order by version desc limit 1`,
      [cut.account, cut.runId],
    )
  ).rows[0] as { document?: unknown } | undefined;
  const plan = (parseJsonLoose(planRow?.document) ?? null) as SwarmPlan | null;
  const fold = await loadFold(client, cut.account, cut.runId);
  const routeTargets = new Map<string, string | null>();
  for (const route of plan?.routes ?? []) routeTargets.set(route.id, route.targetId ?? null);
  const memberRoutes = new Map<string, string | null>();
  for (const [name, meta] of fold.memberMeta) memberRoutes.set(name, meta.routeId ?? null);
  const routeTasks = new Map<string, SwarmTask>();
  for (const task of fold.tasks.values()) routeTasks.set(task.id, task);

  const allClaimRows = (
    await client.query(
      `select * from swarm_claim where account_id=$1 and run_id=$2
        order by id, version asc`,
      [cut.account, cut.runId],
    )
  ).rows as Record<string, any>[];
  const latestRows = new Map<string, Record<string, any>>();
  for (const row of allClaimRows) latestRows.set(String(row.id), row);
  const links = (
    await client.query(
      `select claim_id, claim_version, evidence_id from swarm_claim_evidence
        where account_id=$1 and run_id=$2`,
      [cut.account, cut.runId],
    )
  ).rows as Array<{ claim_id: string; claim_version: number; evidence_id: string }>;
  const linksByKey = new Map<string, string[]>();
  for (const link of links) {
    const key = `${link.claim_id}:${link.claim_version}`;
    linksByKey.set(key, [...(linksByKey.get(key) ?? []), String(link.evidence_id)]);
  }
  const claims: Claim[] = [];
  const claimEvidenceIds = new Map<string, string[]>();
  for (const row of latestRows.values()) {
    const claim = claimRow(row);
    const ids = linksByKey.get(`${claim.id}:${claim.version}`) ?? [];
    claim.evidenceIds = ids;
    claims.push(claim);
    claimEvidenceIds.set(claim.id, ids);
  }
  const allEvidenceRows = (
    await client.query(
      `select * from swarm_evidence where account_id=$1 and run_id=$2`,
      [cut.account, cut.runId],
    )
  ).rows as Record<string, any>[];
  const evidenceById = new Map<string, Evidence>();
  for (const row of allEvidenceRows) {
    const evidence = evidenceRow(row);
    evidenceById.set(evidence.id, evidence);
  }
  // 证据 sourceTier 存 swarm_meta(kind=evidence)，合并回来。
  const evMeta = (
    await client.query(
      `select ref_id, data from swarm_meta
        where account_id=$1 and run_id=$2 and kind='evidence'`,
      [cut.account, cut.runId],
    )
  ).rows as Array<{ ref_id: string; data: unknown }>;
  for (const row of evMeta) {
    const tier = parseJsonObj(row.data).sourceTier;
    const entry = evidenceById.get(String(row.ref_id));
    if (
      entry &&
      (tier === "official" ||
        tier === "ota_platform" ||
        tier === "user_experience" ||
        tier === "academic" ||
        tier === "unknown")
    )
      entry.sourceTier = tier as SourceTier;
  }
  const probeRows = (
    await client.query(
      `select * from swarm_probe where account_id=$1 and run_id=$2
        order by observed_at asc, id asc`,
      [cut.account, cut.runId],
    )
  ).rows.map((row) => readProbeRecord(row as Record<string, any>));
  const probes = new Map(probeRows.map((probe) => [probe.id, probe]));
  const docIds = [
    ...new Set(
      [...evidenceById.values()].map((entry) => entry.docId).filter(Boolean) as string[],
    ),
  ];
  const docHashes = new Map<string, string>();
  if (docIds.length) {
    const docs = (
      await client.query(
        `select doc_id, body_hash from swarm_document
          where account_id=$1 and run_id=$2 and doc_id = any($3::text[])`,
        [cut.account, cut.runId, docIds],
      )
    ).rows;
    for (const doc of docs)
      if (doc.body_hash) docHashes.set(String(doc.doc_id), String(doc.body_hash));
  }
  const reviewsByClaim = new Map<string, Review[]>();
  const reviewRows = (
    await client.query(
      `select * from swarm_review where account_id=$1 and run_id=$2
        order by created_at asc, id asc`,
      [cut.account, cut.runId],
    )
  ).rows as Record<string, any>[];
  for (const row of reviewRows) {
    const review = reviewRow(row);
    if (review.claimVersion !== claims.find((c) => c.id === review.claimId)?.version) continue;
    reviewsByClaim.set(review.claimId, [...(reviewsByClaim.get(review.claimId) ?? []), review]);
  }
  // 计算 claim-cell 绑定（target/dimension 缺值从唯一任务继承）。
  const claimDims = new Map<string, string[]>();
  const claimTargets = new Map<string, string | null>();
  for (const claim of claims) {
    const task = claim.taskId ? fold.tasks.get(claim.taskId) : undefined;
    const meta = claim.taskId ? fold.taskMeta.get(claim.taskId) : undefined;
    const targetRaw =
      claim.targetId !== undefined && claim.targetId !== null
        ? claim.targetId
        : meta?.targetId !== undefined && meta.targetId !== null
          ? meta.targetId
          : task?.targetId ?? null;
    const target =
      contract.mode === "discovery"
        ? null
        : targetRaw && targetRaw !== "__global__"
          ? String(targetRaw)
          : null;
    claimTargets.set(claim.id, target);
    const dimsRaw =
      Array.isArray(claim.dimensionIds) && claim.dimensionIds.length
        ? claim.dimensionIds
        : Array.isArray(meta?.dimensionIds) && meta!.dimensionIds!.length
          ? meta!.dimensionIds!
          : Array.isArray(task?.dimensionIds) && task!.dimensionIds!.length
            ? task!.dimensionIds!
            : contract.coverageDimensions.map((dim) => dim.id);
    claimDims.set(claim.id, dimsRaw.map(String));
  }
  // 重算最新版结论的评审记录（只保留当前版本）已按 version 匹配。
  // 抽取冲突双方引用。
  const conflictByClaim = new Map<string, string[]>();
  for (const claim of claims) {
    const reviews = reviewsByClaim.get(claim.id) ?? [];
    const latestRefute = [...reviews]
      .filter((review) => review.kind === "refute")
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .at(-1);
    if (!latestRefute || latestRefute.verdict !== "upheld") continue;
    const refs = [
      ...new Set([
        ...(latestRefute.conflictRefs ?? []),
        ...latestRefute.evidenceIds,
        ...claim.evidenceIds,
      ]),
    ];
    const hasBothSides =
      (latestRefute.conflictRefs?.length ?? 0) >= 2 ||
      (claim.evidenceIds.length > 0 &&
        latestRefute.evidenceIds.some((id) => !claim.evidenceIds.includes(id)));
    if (hasBothSides || claim.status === "disputed") {
      conflictByClaim.set(
        claim.id,
        refs.length ? refs : [...(claim.evidenceIds ?? []), ...latestRefute.evidenceIds],
      );
    }
  }
  const gateByClaim = new Map<string, ClaimGateResult>();
  for (const claim of claims) {
    if (claim.status !== "verified") {
      gateByClaim.set(claim.id, {
        passed: false,
        reason: "claim_status_not_verified",
        verifier: null,
        critic: null,
        evidenceIds: claim.evidenceIds,
        conflictRefs: [],
      });
      continue;
    }
    const gate = await evaluateClaimGate(client, {
      account: cut.account,
      runId: cut.runId,
      claim,
      strict: true,
    });
    gateByClaim.set(claim.id, gate);
  }
  const receipts = (
    await client.query(
      `select id, member, session_id, task_id, route_id, parent_id, op, normalized_key,
              doc_id, observed_at, details
         from swarm_receipt where account_id=$1 and run_id=$2
        order by observed_at asc, id asc`,
      [cut.account, cut.runId],
    )
  ).rows.map((row) => ({
    row: row as Record<string, any>,
    details: parseJsonObj(row.details),
  }));
  const submissions = (
    await client.query(
      `select member, kind, result, created_at from swarm_submission
        where account_id=$1 and run_id=$2 order by created_at asc`,
      [cut.account, cut.runId],
    )
  ).rows.map((row: any) => ({
    member: String(row.member ?? ""),
    kind: String(row.kind ?? ""),
    result: parseJsonObj(row.result),
    createdAt: new Date(row.created_at ?? Date.now()).toISOString(),
  }));
  return {
    runRow,
    contract,
    plan,
    fold,
    allClaimRows,
    claims,
    claimDims,
    claimTargets,
    claimEvidenceIds,
    evidenceById,
    probes,
    probeRows,
    docHashes,
    reviewsByClaim,
    gateByClaim,
    conflictByClaim,
    receipts,
    submissions,
    routeTargets,
    memberRoutes,
    routeTasks,
  };
}

function buildCellSpecs(contract: SwarmContract): CellSpec[] {
  const dims = contract.coverageDimensions;
  const reqs = contract.assetRequirements ?? [];
  const specs: CellSpec[] = [];
  if (contract.mode === "discovery") {
    for (const dim of dims) {
      specs.push({
        targetId: null,
        dimensionId: dim.id,
        required: dim.minVerified,
        requirements: reqs.filter((req) => req.dimensionId === dim.id),
      });
    }
    return specs;
  }
  for (const target of contract.targets ?? []) {
    const wantedDims = target.requiredDimensions?.length
      ? new Set(target.requiredDimensions)
      : new Set(dims.map((dim) => dim.id));
    for (const dim of dims) {
      if (!wantedDims.has(dim.id)) continue;
      specs.push({
        targetId: target.targetId,
        dimensionId: dim.id,
        required: dim.minVerified,
        requirements: reqs.filter((req) => req.dimensionId === dim.id),
      });
    }
  }
  return specs;
}

export type ClaimProjection = {
  gapMatrix: GapMatrix;
  lanes: Lane[];
  stats: RoundStats | null;
  canAnswer: boolean;
};

function exhaustedDeclarations(runRow: Record<string, any>): Array<{
  targetId: string | null;
  dimensionId: string;
  scope: string;
  from: string;
  to: string;
}> {
  const draft = parseJsonObj(runRow.delivery_draft);
  const list = Array.isArray(draft.exhausted) ? draft.exhausted : [];
  return list
    .map((entry: any) => ({
      targetId:
        entry?.targetId === null || entry?.targetId === undefined
          ? null
          : String(entry.targetId),
      dimensionId: String(entry?.dimensionId ?? ""),
      scope: String(entry?.scope ?? ""),
      from: String(entry?.from ?? ""),
      to: String(entry?.to ?? ""),
    }))
    .filter((entry) => entry.dimensionId);
}

function receiptSearchOp(op: string): boolean {
  return (
    op === "web_search" ||
    op === "sense_social_search" ||
    op === "sense_paper_search" ||
    op === "sense_geo_places" ||
    op === "geo_places" ||
    (op.includes("search") && !op.includes("doc_grep"))
  );
}

function receiptRoundMatches(
  details: Record<string, any>,
  cut: Cut,
  observedAt: string,
): boolean {
  const planVersion =
    details.planVersion ?? details.plan_version ?? null;
  if (planVersion !== null && planVersion !== undefined && Number(planVersion) !== cut.planVersion)
    return false;
  const round = details.round ?? null;
  if (round !== null && round !== undefined && Number(round) !== cut.round) return false;
  if (planVersion === null && round === null) return true;
  return true;
}

function resolveReceiptAssociation(
  receipt: { row: Record<string, any>; details: Record<string, any> },
  deps: ProjectionDeps,
  spec: CellSpec,
  scopeRouteId: string | null,
): { associated: boolean; dimensionKnown: boolean; routeId: string | null; targetId: string | null } {
  const row = receipt.row;
  const details = receipt.details;
  const receiptRoute = row.route_id ? String(row.route_id) : null;
  const receiptTaskId = row.task_id ? String(row.task_id) : details.taskId ? String(details.taskId) : null;
  const task = receiptTaskId ? deps.fold.tasks.get(receiptTaskId) : undefined;
  const taskMeta = receiptTaskId ? deps.fold.taskMeta.get(receiptTaskId) : undefined;
  const taskRoute = task?.routeId ?? taskMeta?.routeId ?? null;
  const taskTarget =
    task?.targetId ??
    taskMeta?.targetId ??
    (taskRoute ? deps.routeTargets.get(taskRoute) ?? null : null) ??
    null;
  const taskDims = Array.isArray(taskMeta?.dimensionIds)
    ? taskMeta!.dimensionIds!.map(String)
    : Array.isArray(task?.dimensionIds)
      ? task!.dimensionIds!.map(String)
      : [];
  const route = receiptRoute ?? taskRoute ?? (row.member ? deps.memberRoutes.get(String(row.member)) ?? null : null);
  if (scopeRouteId && route !== scopeRouteId) {
    return { associated: false, dimensionKnown: true, routeId: route, targetId: taskTarget };
  }
  const explicitTarget =
    typeof details.targetKey === "string" && details.targetKey
      ? details.targetKey
      : typeof details.targetId === "string" && details.targetId
        ? details.targetId
        : null;
  let targetId: string | null = null;
  if (deps.contract.mode === "discovery") {
    targetId = null;
  } else {
    if (taskTarget && taskTarget !== "__global__") targetId = taskTarget;
    else if (explicitTarget && explicitTarget !== "__global__") targetId = explicitTarget;
    else if (route && deps.routeTargets.get(route)) targetId = deps.routeTargets.get(route) ?? null;
    else if (!receiptTaskId && !receiptRoute && !explicitTarget) targetId = spec.targetId;
    if (targetId && spec.targetId && targetId !== spec.targetId)
      return { associated: false, dimensionKnown: true, routeId: route, targetId };
  }
  if (taskDims.length > 0 && !taskDims.includes(spec.dimensionId))
    return { associated: false, dimensionKnown: true, routeId: route, targetId };
  return {
    associated: true,
    dimensionKnown: taskDims.length > 0 || deps.contract.mode === "discovery",
    routeId: route,
    targetId,
  };
}

function recoverableFailure(details: Record<string, any>): boolean {
  const code = String(
    details.error?.code ??
      details.reasonCode ??
      details.code ??
      details.reason ??
      details.message ??
      "",
  );
  if (
    details.providerUnavailable === true ||
    details.providerError === true ||
    details.status === "failed" ||
    details.status === "interrupted"
  )
    return true;
  return /429|rate.?limit|timeout|timed.?out|ETIMEDOUT|QUOTA|BUDGET|DOMAIN_READ_LIMIT|SOFT_WATERMARK|provider|unavailable|中断|interrupted/i.test(
    code,
  );
}

function buildCellMetrics(
  deps: ProjectionDeps,
  specs: CellSpec[],
  cut: Cut,
  scopeRouteId: string | null,
  seenUnion: Set<string>,
  previousZeroGain: Map<string, number>,
  closing: boolean,
): {
  cells: Cell[];
  statsCells: RoundCellStats[];
  globalFirstSeen: Set<string>;
  cellFingerprints: Map<string, Set<string>>;
  canAnswerGate: boolean;
} {
  const cellKey = (spec: CellSpec) => `${spec.targetId ?? "__global__"}:${spec.dimensionId}`;
  const claimRoute = (claim: Claim) => {
    const task = claim.taskId ? deps.fold.tasks.get(claim.taskId) : undefined;
    return claim.routeId ?? task?.routeId ?? null;
  };
  const scopeClaims = deps.claims.filter((claim) => {
    if (!scopeRouteId) return true;
    return claimRoute(claim) === scopeRouteId;
  });
  const cellFingerprints = new Map<string, Set<string>>();
  const statsCells: RoundCellStats[] = [];
  const globalFirstSeen = new Set<string>();
  const cells: Cell[] = [];
  let canAnswerGate = true;

  // 全局已见指纹不区分格；各格差集分别保存。
  for (const spec of specs) {
    const key = cellKey(spec);
    const targetKey = spec.targetId ?? "__global__";
    const relevantClaims = scopeClaims.filter((claim) => {
      if (deps.contract.mode !== "discovery") {
        if ((deps.claimTargets.get(claim.id) ?? null) !== spec.targetId) return false;
      }
      const dims = deps.claimDims.get(claim.id) ?? [];
      return dims.includes(spec.dimensionId);
    });
    const verifiedClaims = relevantClaims.filter((claim) => deps.gateByClaim.get(claim.id)?.passed === true);
    const verified = new Set(verifiedClaims.map((claim) => claim.id)).size;
    if (verifiedClaims.length !== verifiedClaims.filter((c) => deps.gateByClaim.get(c.id)?.passed).length)
      canAnswerGate = false;
    const conflictRefs = [
      ...new Set(
        relevantClaims.flatMap((claim) => {
          const refs = deps.conflictByClaim.get(claim.id) ?? [];
          return refs;
        }),
      ),
    ].sort();
    const failedReasons = new Set<string>();
    const assetResults: Cell["assets"] = [];
    for (const requirement of spec.requirements) {
      const candidates: Array<{
        probe: ProbeRecord;
        identity: string;
        verified: boolean;
      }> = [];
      for (const claim of relevantClaims) {
        if (claim.status === "falsified") continue;
        const linked = deps.claimEvidenceIds.get(claim.id) ?? [];
        for (const evidenceId of linked) {
          const evidence = deps.evidenceById.get(evidenceId);
          if (!evidence) continue;
          const matchesReq = (probe: ProbeRecord) =>
            probe.passed &&
            probe.ruleVersion === PREFLIGHT_RULE_VERSION &&
            probe.targetKey === targetKey &&
            probe.requirementId === requirement.id &&
            String(probe.measurements.kind ?? "") === requirement.kind &&
            probeFilesComplete(probe);
          const normUrl = (raw: string) => {
            try {
              const u = new URL(raw.trim());
              u.hash = "";
              return u.toString().replace(/\/+$/, "").toLowerCase();
            } catch {
              return raw.trim().replace(/\/+$/, "").toLowerCase();
            }
          };
          let probe = evidence.probeId ? deps.probes.get(evidence.probeId) : undefined;
          if (!probe || !matchesReq(probe)) {
            const evDocId = evidence.docId ? String(evidence.docId) : null;
            const evUrl =
              typeof evidence.source?.ref === "string" && /^https?:\/\//i.test(evidence.source.ref)
                ? normUrl(evidence.source.ref)
                : null;
            probe = deps.probeRows.find((candidate) => {
              if (!matchesReq(candidate)) return false;
              const m = candidate.measurements ?? {};
              if (evDocId && typeof m.docId === "string" && m.docId === evDocId) return true;
              if (evUrl) {
                for (const raw of [m.finalUrl, m.sourceUrl, m.url, m.landingUrl]) {
                  if (typeof raw === "string" && normUrl(raw) === evUrl) return true;
                }
              }
              return false;
            });
          }
          if (!probe || !matchesReq(probe)) continue;
          const identity = probeAssetIdentity(probe);
          if (!identity) continue;
          candidates.push({
            probe,
            identity,
            verified: deps.gateByClaim.get(claim.id)?.passed === true,
          });
        }
      }
      // 同一标识去重，优先已核实、再按 observed_at/ID 稳定排序。
      const sorted = candidates.sort((a, b) => {
        if (a.verified !== b.verified) return a.verified ? -1 : 1;
        const at = Date.parse(a.probe.observedAt);
        const bt = Date.parse(b.probe.observedAt);
        if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
        return a.probe.id.localeCompare(b.probe.id);
      });
      const byIdentity = new Map<string, (typeof candidates)[number]>();
      for (const entry of sorted) if (!byIdentity.has(entry.identity)) byIdentity.set(entry.identity, entry);
      const unique = [...byIdentity.values()];
      const maxCount =
        typeof requirement.maxCount === "number" && requirement.maxCount > 0
          ? requirement.maxCount
          : null;
      const selected = maxCount !== null ? unique.slice(0, maxCount) : unique;
      assetResults.push({
        requirementId: requirement.id,
        passed: selected.length,
        required: requirement.minCount,
      });
    }
    // 该格失败探针（按 target/requirement/rule 匹配）。
    for (const probe of deps.probeRows) {
      if (probe.passed || !probe.reason) continue;
      if (probe.targetKey !== targetKey) continue;
      if (probe.ruleVersion !== PREFLIGHT_RULE_VERSION) continue;
      const req = spec.requirements.find((entry) => entry.id === probe.requirementId);
      if (!req && probe.requirementId !== "global") continue;
      failedReasons.add(probe.reason);
    }
    // 当前证据指纹（本格）。
    const fingerprints = new Set<string>();
    for (const claim of relevantClaims) {
      for (const evidenceId of deps.claimEvidenceIds.get(claim.id) ?? []) {
        const evidence = deps.evidenceById.get(evidenceId);
        if (!evidence) continue;
        fingerprints.add(evidenceFingerprint(evidence, deps.probes, deps.docHashes));
      }
    }
    cellFingerprints.set(key, fingerprints);
    const cellNew = new Set<string>();
    for (const fingerprint of fingerprints) {
      if (seenUnion.has(fingerprint)) continue;
      cellNew.add(fingerprint);
      globalFirstSeen.add(fingerprint);
    }
    // 检索完整性与连续零增益。
    const roundsRows = deps.receipts.filter((entry) => {
      const op = String(entry.row.op ?? "");
      if (op === "domain_read") return false;
      if (!receiptRoundMatches(entry.details, cut, entry.row.observed_at)) return false;
      return resolveReceiptAssociation(entry, deps, spec, scopeRouteId).associated;
    });
    const searchReceipts = roundsRows.filter((entry) => {
      const op = String(entry.row.op ?? "");
      if (!receiptSearchOp(op)) return false;
      const details = entry.details;
      if (details.ok !== true || details.duplicate === true || details.cached === true) return false;
      if (details.status === "running" || details.status === "failed") return false;
      return true;
    });
    const hasSearch = searchReceipts.length > 0;
    // 关联任务必须交付并提交结果/负结果。
    const relatedTasks = [...deps.fold.tasks.values()].filter((task) => {
      if (task.planVersion && cut.planVersion && task.planVersion !== cut.planVersion) return false;
      if (scopeRouteId && task.routeId !== scopeRouteId) return false;
      const target =
        task.targetId ??
        (task.routeId ? deps.routeTargets.get(task.routeId) ?? null : null) ??
        null;
      if (deps.contract.mode !== "discovery") {
        if ((target ?? null) !== spec.targetId) return false;
      }
      const dims = Array.isArray(task.dimensionIds) ? task.dimensionIds.map(String) : [];
      if (dims.length && !dims.includes(spec.dimensionId)) return false;
      if (deps.contract.mode === "discovery" && spec.requirements.length === 0 && !task.routeId)
        return false;
      // 只把检索/研究类任务算进检索完整性；根/汇总/审阅任务不算。
      return ["research", "route"].includes(task.kind);
    });
    const submittedTaskIds = new Set<string>();
    for (const claim of deps.claims) {
      if (claim.taskId) submittedTaskIds.add(claim.taskId);
    }
    for (const submission of deps.submissions) {
      const claimIds = Array.isArray(submission.result.claimIds)
        ? submission.result.claimIds.map(String)
        : [];
      for (const claimId of claimIds) {
        const claim = deps.claims.find((entry) => entry.id === claimId);
        if (claim?.taskId) submittedTaskIds.add(claim.taskId);
      }
    }
    let tasksSatisfied = true;
    for (const task of relatedTasks) {
      const delivered = task.state === "delivered" || task.board === "completed";
      const submitted = submittedTaskIds.has(task.id);
      if (!delivered || !submitted) {
        tasksSatisfied = false;
        break;
      }
    }
    // 未恢复的 429 / 超时 / 额度 / provider 错误 / 中断。
    const successByKey = new Map<string, number>();
    for (const entry of roundsRows) {
      if (entry.details.ok !== true) continue;
      const keyStr = `${String(entry.row.op ?? "")}|${String(entry.row.normalized_key ?? "")}`;
      const at = Date.parse(String(entry.row.observed_at ?? ""));
      if (Number.isFinite(at)) successByKey.set(keyStr, Math.max(successByKey.get(keyStr) ?? 0, at));
    }
    let hasUnrecoveredError = false;
    for (const entry of roundsRows) {
      if (entry.details.ok !== false) continue;
      if (!recoverableFailure(entry.details)) continue;
      const failedAt = Date.parse(String(entry.row.observed_at ?? ""));
      const keyStr = `${String(entry.row.op ?? "")}|${String(entry.row.normalized_key ?? "")}`;
      const recoveredAt = successByKey.get(keyStr) ?? 0;
      if (!(Number.isFinite(failedAt) && recoveredAt > failedAt)) {
        hasUnrecoveredError = true;
        break;
      }
    }
    const complete = hasSearch && tasksSatisfied && !hasUnrecoveredError;
    const prevZero = previousZeroGain.get(key) ?? 0;
    const zeroGainRounds = closing
      ? complete && cellNew.size === 0
        ? prevZero + 1
        : 0
      : cellNew.size > 0
        ? 0
        : prevZero;
    const searchIds = roundsRows
      .map((entry) => String(entry.row.id))
      .sort();
    const exhausted = exhaustedDeclarations(deps.runRow).find(
      (entry) =>
        (entry.targetId ?? null) === spec.targetId &&
        entry.dimensionId === spec.dimensionId &&
        entry.scope.trim() &&
        entry.from &&
        entry.to,
    );
    const assetsMet = assetResults.every((entry) => entry.passed >= entry.required);
    const met = verified >= spec.required && assetsMet;
    const state: Cell["state"] =
      conflictRefs.length > 0
        ? "conflicting"
        : met
          ? "met"
          : exhausted && zeroGainRounds >= 2
            ? "exhausted_not_found"
            : "open";
    const reasons: string[] = [];
    const pushReason = (reason: string) => {
      if (reason && !reasons.includes(reason)) reasons.push(reason);
    };
    pushReason(`verified:${verified}/${spec.required}`);
    for (const asset of assetResults)
      pushReason(`asset:${asset.requirementId}:${asset.passed}/${asset.required}`);
    for (const reason of [...failedReasons].sort()) pushReason(reason);
    for (const ref of conflictRefs) pushReason(ref);
    cells.push({
      targetId: spec.targetId,
      dimensionId: spec.dimensionId,
      required: spec.required,
      verified,
      assets: assetResults,
      state,
      reasons,
      zeroGainRounds,
      ...(state === "exhausted_not_found" && exhausted
        ? { searched: { scope: exhausted.scope, from: exhausted.from, to: exhausted.to } }
        : {}),
    });
    statsCells.push({
      targetId: spec.targetId,
      dimensionId: spec.dimensionId,
      complete,
      firstSeen: [...cellNew].sort(),
      zeroGainRounds,
      receiptIds: searchIds,
    });
  }
  return { cells, statsCells, globalFirstSeen, cellFingerprints, canAnswerGate };
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function projectLanes(
  fold: FoldState,
  plan: SwarmPlan | null,
  matrix: GapMatrix,
  phase: SwarmPhase,
  byRoute: ReadonlyMap<string, GapMatrix>,
): Lane[] {
  const tasks = [...fold.tasks.values()];
  const routes = plan?.routes ?? [];
  const targetIds = uniqueSorted(
    matrix.cells
      .map((cell) => cell.targetId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const isTargetMode = targetIds.length > 0 || routes.some((route) => route.targetId);
  const laneFor = (
    id: string,
    targetId: string | null,
    routeIds: string[],
    taskIds: string[],
    laneMatrix: GapMatrix,
  ): Lane => {
    const cells = laneMatrix.cells;
    const met = cells.filter((cell) => cell.state === "met").length;
    const total = cells.length;
    const laneTasks = taskIds.map((taskId) => fold.tasks.get(taskId)).filter(Boolean) as SwarmTask[];
    const active = (task: SwarmTask) =>
      task.state === "doing" ||
      task.state === "open" ||
      task.state === "sync_pending" ||
      task.board === "in_progress" ||
      task.board === "pending";
    const activeTasks = laneTasks.filter(active);
    const checking = activeTasks.some((task) => task.kind === "review" || task.kind === "verify");
    const inProgress = activeTasks.length > 0;
    const failedTasks =
      laneTasks.length > 0 &&
      laneTasks.every((task) =>
        ["failed", "blocked", "stopped", "superseded"].includes(task.state),
      );
    const deliveredAny = laneTasks.some(
      (task) => task.state === "delivered" || task.board === "completed",
    );
    let state: Lane["state"];
    if (total > 0 && met === total) state = "met";
    else if (
      cells.length > 0 &&
      cells.some((cell) => cell.state === "exhausted_not_found") &&
      cells.every(
        (cell) => cell.state === "met" || cell.state === "exhausted_not_found",
      )
    )
      state = "exhausted";
    else if (checking) state = "checking";
    else if (inProgress) state = "working";
    else if (deliveredAny) state = "checking";
    else if (failedTasks) state = "blocked";
    else state = "queued";
    let latestReason: string | undefined;
    const failedMembers = [...fold.members.values()].filter(
      (member) =>
        member.state === "failed" &&
        member.failReason &&
        (routeIds.length === 0 || member.tags.some((tag) => routeIds.includes(tag))),
    );
    if (failedMembers.length) latestReason = failedMembers.at(-1)?.failReason ?? undefined;
    if (!latestReason) {
      const blockedTask = [...laneTasks]
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .find((task) => task.blockedBy?.reason);
      if (blockedTask?.blockedBy?.reason) latestReason = blockedTask.blockedBy.reason;
    }
    if (!latestReason && total > 0) {
      const openCell = cells.find((cell) => cell.state !== "met");
      if (openCell?.reasons.length) latestReason = openCell.reasons[0];
    }
    return {
      id,
      targetId,
      routeIds: uniqueSorted(routeIds),
      taskIds: uniqueSorted(taskIds),
      round: matrix.round,
      state,
      met,
      total,
      ...(latestReason ? { latestReason } : {}),
    };
  };
  const lanes: Lane[] = [];
  if (isTargetMode) {
    const orderedTargets = [
      ...new Set([
        ...(plan?.routes ?? [])
          .map((route) => route.targetId)
          .filter((id): id is string => Boolean(id)),
        ...targetIds,
      ]),
    ];
    for (const targetId of orderedTargets) {
      const routeIds = routes.filter((route) => route.targetId === targetId).map((route) => route.id);
      const taskIds = tasks
        .filter((task) => {
          if (task.targetId === targetId) return true;
          return Boolean(task.routeId && routeIds.includes(task.routeId));
        })
        .map((task) => task.id);
      const laneMatrix: GapMatrix =
        byRoute.get(targetId) ?? {
          ...matrix,
          cells: matrix.cells.filter((cell) => cell.targetId === targetId),
        };
      lanes.push(laneFor(`target:${targetId}`, targetId, routeIds, taskIds, laneMatrix));
    }
    return lanes;
  }
  for (const route of routes) {
    const laneMatrix = byRoute.get(route.id) ?? matrix;
    const taskIds = tasks.filter((task) => task.routeId === route.id).map((task) => task.id);
    lanes.push(laneFor(`route:${route.id}`, null, [route.id], taskIds, laneMatrix));
  }
  if (!lanes.length && matrix.cells.length) {
    lanes.push(laneFor("target:__global__", null, [], [], matrix));
  }
  return lanes;
}

export async function computeProjection(
  client: Client,
  cut: Cut,
  closingTurnId?: string,
): Promise<Projection & { stats: RoundStats | null; canAnswer: boolean }> {
  const deps = await loadProjectionDeps(client, cut);
  if (!deps) {
    return {
      gapMatrix: {
        round: cut.round,
        seq: cut.seq,
        cells: [],
        targetsExamined: 0,
        targetsMet: 0,
        targetsTotal: 0,
        primarySources: 0,
        classifiedSources: 0,
        unknownSources: 0,
        newEvidence: 0,
        failedProbes: {},
      },
      lanes: [],
      stats: null,
      canAnswer: false,
    };
  }
  const closedRows = (
    await client.query(
      `select plan_version, round, matrix, lanes, stats from swarm_round_gap
        where account_id=$1 and run_id=$2 order by plan_version asc, round asc`,
      [cut.account, cut.runId],
    )
  ).rows.map((row: any) => ({
    planVersion: Number(row.plan_version),
    round: Number(row.round),
    matrix: parseJsonObj(row.matrix) as GapMatrix,
    lanes: Array.isArray(parseJsonLoose(row.lanes)) ? (parseJsonLoose(row.lanes) as Lane[]) : [],
    stats: parseJsonObj(row.stats) as RoundStats,
  }));
  const seenUnion = new Set<string>();
  for (const row of closedRows) {
    for (const fingerprint of row.stats?.firstSeen ?? []) seenUnion.add(String(fingerprint));
    for (const cell of row.stats?.cells ?? [])
      for (const fingerprint of cell.firstSeen ?? []) seenUnion.add(String(fingerprint));
  }
  const previousRow =
    [...closedRows]
      .filter((row) => row.planVersion === cut.planVersion && row.round < cut.round)
      .sort((a, b) => b.round - a.round)[0] ?? null;
  const currentClosed =
    [...closedRows]
      .filter((row) => row.planVersion === cut.planVersion && row.round === cut.round)
      .sort((a, b) => b.round - a.round)[0] ?? null;
  const closing = closingTurnId !== undefined;
  const previousZeroGain = new Map<string, number>();
  const zeroSource = closing ? previousRow : currentClosed ?? previousRow;
  if (zeroSource) {
    for (const cell of zeroSource.stats?.cells ?? [])
      previousZeroGain.set(
        `${cell.targetId ?? "__global__"}:${cell.dimensionId}`,
        Number(cell.zeroGainRounds ?? 0),
      );
    for (const cell of zeroSource.matrix.cells ?? [])
      previousZeroGain.set(
        `${cell.targetId ?? "__global__"}:${cell.dimensionId}`,
        Number(cell.zeroGainRounds ?? previousZeroGain.get(`${cell.targetId ?? "__global__"}:${cell.dimensionId}`) ?? 0),
      );
  }
  const specs = buildCellSpecs(deps.contract);
  const seenForMetrics = new Set(seenUnion);
  if (!closing && currentClosed) {
    // 刚关闭过的轮次：实时投影只预览距该次关闭的差额。
  }
  const globalRun = buildCellMetrics(
    deps,
    specs,
    cut,
    null,
    seenForMetrics,
    previousZeroGain,
    closing,
  );
  // 按目标/路线分别计算（discovery 的 route lane 用同一算法限该路线，不复制全局达标数）。
  const byRoute = new Map<string, GapMatrix>();
  if (deps.contract.mode === "discovery" && deps.plan?.routes?.length) {
    for (const route of deps.plan.routes) {
      const scoped = buildCellMetrics(
        deps,
        specs,
        cut,
        route.id,
        seenForMetrics,
        previousZeroGain,
        closing,
      );
      byRoute.set(route.id, {
        round: cut.round,
        seq: cut.seq,
        cells: scoped.cells,
        targetsExamined: scoped.cells.every((cell) => cell.state !== "open") ? 1 : 0,
        targetsMet: scoped.cells.length > 0 && scoped.cells.every((cell) => cell.state === "met") ? 1 : 0,
        targetsTotal: 1,
        primarySources: 0,
        classifiedSources: 0,
        unknownSources: 0,
        newEvidence: scoped.globalFirstSeen.size,
        failedProbes: {},
      });
    }
  }
  let cells = globalRun.cells;
  let stats: RoundStats | null = null;
  let newEvidence = globalRun.globalFirstSeen.size;
  if (closing) {
    stats = {
      turnId: String(closingTurnId),
      firstSeen: [...globalRun.globalFirstSeen].sort(),
      cells: globalRun.statsCells,
    };
  } else if (currentClosed) {
    // 若关闭后暂无新增证据，展示冻结那一轮的 newEvidence。
    if (newEvidence === 0)
      newEvidence = Number(currentClosed.matrix.newEvidence ?? 0);
  }
  // 目标计数：行 = discovery 一行，或每个 target。
  const targetRows: Array<string | null> =
    deps.contract.mode === "discovery"
      ? [null]
      : (deps.contract.targets ?? []).map((target) => target.targetId);
  const targetStats = targetRows.map((targetId) => {
    const rowCells = cells.filter((cell) => cell.targetId === targetId);
    return {
      examined: rowCells.length > 0 && rowCells.every((cell) => cell.state !== "open"),
      met: rowCells.length > 0 && rowCells.every((cell) => cell.state === "met"),
    };
  });
  const targetsTotal = targetRows.length;
  const targetsMet = targetStats.filter((row) => row.met).length;
  const targetsExamined = targetStats.filter((row) => row.examined).length;
  // 独立来源统计：按规范原件去重。
  const sourceMap = new Map<string, { classified: boolean; primary: boolean }>();
  for (const claim of deps.claims) {
    for (const evidenceId of deps.claimEvidenceIds.get(claim.id) ?? []) {
      const evidence = deps.evidenceById.get(evidenceId);
      if (!evidence) continue;
      const sourceKey = sourceOriginalKey(evidence, deps.probes, deps.docHashes);
      const relation = classifySourceRelation(evidence);
      const existing = sourceMap.get(sourceKey);
      if (!existing) sourceMap.set(sourceKey, { classified: relation.classified, primary: relation.primary });
      else sourceMap.set(sourceKey, {
        classified: existing.classified || relation.classified,
        primary: existing.primary || relation.primary,
      });
    }
  }
  const classifiedSources = [...sourceMap.values()].filter((entry) => entry.classified).length;
  const primarySources = [...sourceMap.values()].filter((entry) => entry.primary).length;
  const unknownSources = [...sourceMap.values()].filter((entry) => !entry.classified).length;
  const failedProbeCounts: Record<string, number> = {};
  const failedIdsByReason = new Map<string, Set<string>>();
  for (const probe of deps.probeRows) {
    if (probe.passed) continue;
    const reason = probe.reason || "unknown";
    const set = failedIdsByReason.get(reason) ?? new Set<string>();
    set.add(probe.id);
    failedIdsByReason.set(reason, set);
  }
  for (const reason of [...failedIdsByReason.keys()].sort())
    failedProbeCounts[reason] = failedIdsByReason.get(reason)!.size;
  const gapMatrix: GapMatrix = {
    round: cut.round,
    seq: cut.seq,
    cells,
    targetsExamined,
    targetsMet,
    targetsTotal,
    primarySources,
    classifiedSources,
    unknownSources,
    newEvidence,
    failedProbes: failedProbeCounts,
  };
  const lanes = projectLanes(
    deps.fold,
    deps.plan,
    gapMatrix,
    (deps.runRow.phase as SwarmPhase) ?? "independent",
    byRoute,
  );
  const canAnswer =
    cells.length > 0 &&
    cells.every((cell) => cell.state === "met") &&
    globalRun.canAnswerGate;
  return { gapMatrix, lanes, stats, canAnswer };
}

export async function closeRound(
  client: Client,
  cut: Cut,
  turnId: string,
): Promise<(Projection & { canAnswer: boolean }) | null> {
  const projection = await computeProjection(client, cut, turnId);
  const inserted = await client.query(
    `insert into swarm_round_gap(
       account_id, run_id, plan_version, round, seq, matrix, lanes, stats
     ) values($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)
     on conflict (account_id, run_id, plan_version, round) do nothing
     returning seq`,
    [
      cut.account,
      cut.runId,
      cut.planVersion,
      cut.round,
      cut.seq,
      JSON.stringify(projection.gapMatrix),
      JSON.stringify(projection.lanes),
      JSON.stringify(projection.stats ?? { turnId, firstSeen: [], cells: [] }),
    ],
  );
  if (!inserted.rows[0]) return null;
  return {
    gapMatrix: projection.gapMatrix,
    lanes: projection.lanes,
    canAnswer: projection.canAnswer,
  };
}

export async function emitProgress(
  client: Client,
  ctx: FoldContext,
  phase: SwarmPhase,
  view: Projection,
): Promise<number | null> {
  const dataFor = (cursor: number) => ({
    cursor,
    planVersion: ctx.planVersion,
    phase,
    gapMatrix: view.gapMatrix,
    lanes: view.lanes,
  });
  const signature = (data: Record<string, any>) =>
    covStable({
      planVersion: data.planVersion,
      phase: data.phase,
      gapMatrix: { ...(data.gapMatrix ?? {}), seq: 0 },
      lanes: data.lanes ?? [],
    });
  const previous = (
    await client.query(
      `select data from swarm_event
        where account_id=$1 and run_id=$2 and type='progress'
        order by seq desc limit 1`,
      [ctx.account, ctx.runId],
    )
  ).rows[0]?.data as Record<string, any> | undefined;
  const current = dataFor(0);
  if (previous && signature(previous) === signature(current)) return null;
  const inserted = await client.query(
    `insert into swarm_event(account_id, run_id, dossier_id, type, data, source)
     values($1,$2,$3,'progress',$4::jsonb,'control')
     returning seq`,
    [ctx.account, ctx.runId, ctx.dossierId, JSON.stringify(current)],
  );
  const seq = Number(inserted.rows[0]?.seq ?? 0);
  if (!seq) return null;
  await client.query(
    `update swarm_event set data = jsonb_set(data, '{cursor}', to_jsonb($4::bigint), true)
      where account_id=$1 and run_id=$2 and seq=$3`,
    [ctx.account, ctx.runId, seq, seq],
  );
  await client.query(
    "update swarm_run set progress_seq=$3, updated_at=now() where account_id=$1 and run_id=$2",
    [ctx.account, ctx.runId, seq],
  );
  return seq;
}

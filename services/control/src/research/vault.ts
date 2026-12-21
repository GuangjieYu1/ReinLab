/**
 * 研究案卷资料库 / 证据链读取（55a §4）。
 *
 * 跨根案卷与全部未删除别名聚合所有物理 run 的 claim / evidence / pack /
 * lab / junk；反向引用只根据定稿 structuredData 里的 citationIds → citations
 * → sourceKeys 精确计算，绝不按关键词扫描正文。claim 只扩展其实际采用且
 * 通过核验的 evidenceIds / 对应 pack item / binding.probeIds。
 */
import type pg from "pg";
import type { Research } from "@reinlab/contracts";
import { ApiFailure } from "../api/errors";
import type { Database } from "../db/database";
import { listJunk } from "../swarm/archive";
import {
  base64UrlCursor,
  decodeSourceKey,
  isUuid,
  pageLimit,
  parseCursor,
  parseJsonArray,
  parseJsonObject,
  sourceKeyOf,
  withResearchClient,
  type DbOrClient,
} from "./common";
import { resolveCanonicalCase } from "./cases";
import {
  claimKeyOf,
  evidenceKeyOf,
  loadCaseSources,
  packKeyOfSource,
  type CaseRunSource,
  type CaseSources,
} from "./master-compiler";

export type VaultDeps = { db: Database };

const ENTRY_KINDS = new Set<Research.Entry["kind"]>([
  "claim",
  "evidence",
  "pack",
  "lab",
  "junk",
]);

function clientOrDbOf(
  deps: VaultDeps | Database | import("pg").PoolClient,
): DbOrClient {
  if (isPoolClient(deps)) return deps;
  const record = deps as { db?: Database | import("pg").PoolClient } & Partial<Database>;
  if (record && typeof record.withAccount === "function") return record as Database;
  const inner = record?.db;
  if (inner && isPoolClient(inner)) return inner;
  if (inner && typeof (inner as Database).withAccount === "function")
    return inner as Database;
  throw new ApiFailure("INVALID_INPUT", 500, "资料库读取缺少数据库连接。");
}
function isPoolClient(value: unknown): value is import("pg").PoolClient {
  return Boolean(value) && typeof (value as { query?: unknown }).query === "function";
}

function parseVersion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new ApiFailure("INVALID_INPUT", 400, "版本号必须是正整数。");
  return value;
}

function parseVaultQuery(raw: Research.VaultQuery | null | undefined): {
  version?: number;
  kind?: Research.Entry["kind"];
  runId?: string;
  key?: string;
  cursor?: [string, string];
  limit: number;
} {
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw)))
    throw new ApiFailure("INVALID_INPUT", 400, "资料库查询参数无效。");
  const query = (raw ?? {}) as Record<string, unknown>;
  const version = parseVersion(query.version);
  let kind: Research.Entry["kind"] | undefined;
  if (query.kind !== undefined) {
    if (
      typeof query.kind !== "string" ||
      !ENTRY_KINDS.has(query.kind as Research.Entry["kind"])
    )
      throw new ApiFailure("INVALID_INPUT", 400, "kind 参数无效。");
    kind = query.kind as Research.Entry["kind"];
  }
  let runId: string | undefined;
  if (query.runId !== undefined) {
    if (!isUuid(query.runId))
      throw new ApiFailure("INVALID_INPUT", 400, "runId 必须是 UUID。");
    runId = String(query.runId).toLowerCase();
  }
  let key: string | undefined;
  if (query.key !== undefined && query.key !== null) {
    if (typeof query.key !== "string" || !query.key || query.key.length > 4096)
      throw new ApiFailure("INVALID_INPUT", 400, "来源键无效。");
    if (!decodeSourceKey(query.key))
      throw new ApiFailure("INVALID_INPUT", 400, "来源键无效。");
    key = query.key;
  }
  let cursor: [string, string] | undefined;
  if (query.cursor !== undefined && query.cursor !== null && query.cursor !== "") {
    const parsed = parseCursor(query.cursor);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string"
    )
      throw new ApiFailure("INVALID_INPUT", 400, "游标无效。");
    cursor = [parsed[0], parsed[1]];
  }
  const limit = pageLimit(query.limit, 30, 100);
  return { ...(version !== undefined ? { version } : {}), ...(kind ? { kind } : {}), ...(runId ? { runId } : {}), ...(key ? { key } : {}), ...(cursor ? { cursor } : {}), limit };
}

type MasterVersionData = {
  version: number;
  structuredData: Research.Master["structuredData"] | null;
  citations: Research.Citation[];
};

function parseMasterData(row: Record<string, unknown>): MasterVersionData {
  const structured = parseJsonObject(row.structured_data);
  const citationsRaw = parseJsonArray(row.citations);
  const citations: Research.Citation[] = citationsRaw
    .map(parseJsonObject)
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .filter((entry) => typeof entry.id === "string" && Array.isArray(entry.sourceKeys))
    .map((entry) => ({
      id: String(entry.id),
      sourceKeys: (entry.sourceKeys as unknown[]).map(String),
      label: typeof entry.label === "string" ? entry.label : "",
    }));
  let structuredData: Research.Master["structuredData"] | null = null;
  if (structured) {
    const sectionsRaw = Array.isArray(structured.sections) ? structured.sections : [];
    const sections: Research.Section[] = sectionsRaw
      .map(parseJsonObject)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .map((section) => ({
        id: String(section.id ?? ""),
        heading: String(section.heading ?? ""),
        paragraphs: (Array.isArray(section.paragraphs) ? section.paragraphs : [])
          .map(parseJsonObject)
          .filter((entry): entry is Record<string, unknown> => Boolean(entry))
          .map((paragraph) => ({
            id: String(paragraph.id ?? ""),
            text: String(paragraph.text ?? ""),
            citationIds: (Array.isArray(paragraph.citationIds)
              ? paragraph.citationIds
              : []
            ).map(String),
          })),
      }));
    structuredData = {
      sections,
      ...(typeof structured.restoredFrom === "number"
        ? { restoredFrom: structured.restoredFrom }
        : {}),
      engine: structured.engine === "magpie" ? "magpie" : "template",
      blueprint: parseJsonObject(structured.blueprint)
        ? (structured.blueprint as unknown as Research.Blueprint)
        : null,
    };
  }
  return { version: Number(row.version), structuredData, citations };
}

async function loadMasterVersion(
  db: DbOrClient,
  account: string,
  rootDossierId: string,
  requestedVersion?: number,
): Promise<MasterVersionData | null> {
  return withResearchClient(
    db,
    account,
    async (client) => {
      if (requestedVersion !== undefined) {
        const row = (
          await client.query(
            `select version, structured_data, citations
               from research_master_deliverable
              where account_id=$1 and dossier_id=$2 and version=$3`,
            [account, rootDossierId, requestedVersion],
          )
        ).rows[0] as Record<string, unknown> | undefined;
        if (!row)
          throw new ApiFailure("RESOURCE_NOT_FOUND", 404, "定稿版本不存在。");
        return parseMasterData(row);
      }
      const active = (
        await client.query(
          `select m.version, m.structured_data, m.citations
             from research_case c
             join research_master_deliverable m
               on m.account_id=c.account_id and m.dossier_id=c.dossier_id
              and m.version=c.active_master_version
            where c.account_id=$1 and c.dossier_id=$2`,
          [account, rootDossierId],
        )
      ).rows[0] as Record<string, unknown> | undefined;
      return active ? parseMasterData(active) : null;
    },
    { snapshot: true },
  );
}

function runMatchesKey(
  run: CaseRunSource,
  parts: { runId: string; deliveryVersion: number },
): boolean {
  return (
    run.runId.toLowerCase() === parts.runId.toLowerCase() &&
    run.deliveryVersion === parts.deliveryVersion
  );
}

/**
 * 把一个 citation sourceKey 扩展为该来源实际被采用/通过核验的精确边。
 * 只按 id/version 精确匹配，不按 URL、hash、标题或整包扩展。
 */
function expandSourceKey(
  sourceKey: string,
  parts: NonNullable<ReturnType<typeof decodeSourceKey>>,
  sources: CaseSources,
): string[] {
  const out = new Set<string>([sourceKey]);
  const run = sources.runs.find((candidate) => runMatchesKey(candidate, parts));
  if (!run) return [...out];
  const dv = run.deliveryVersion;
  const addEvidence = (evidenceId: string) => {
    out.add(evidenceKeyOf(run.runId, dv, evidenceId));
  };
  const addPackForEvidence = (evidenceIds: Set<string>) => {
    if (!evidenceIds.size) return;
    for (const item of run.packItems) {
      if (item.evidenceId && evidenceIds.has(String(item.evidenceId)))
        out.add(packKeyOfSource(run.runId, dv, item.itemId));
    }
  };
  const addPackForProbes = (probeIds: Set<string>) => {
    if (!probeIds.size) return;
    for (const item of run.packItems) {
      if (item.probeId && probeIds.has(String(item.probeId)))
        out.add(packKeyOfSource(run.runId, dv, item.itemId));
    }
  };
  if (parts.kind === "claim") {
    const claim = run.claims.find(
      (candidate) =>
        String(candidate.id) === parts.id && Number(candidate.version) === parts.version,
    );
    if (!claim) return [...out];
    const meta = run.claimMeta[claim.id];
    if (!meta || meta.group !== "verified") return [...out];
    const evidenceIds = new Set(meta.evidenceIds.map(String));
    for (const evidenceId of evidenceIds) addEvidence(evidenceId);
    addPackForEvidence(evidenceIds);
    const bindings = Array.isArray(run.contractResult?.bindings)
      ? run.contractResult!.bindings
      : [];
    for (const binding of bindings) {
      if (String(binding.claimId ?? "") !== claim.id) continue;
      if (
        binding.claimVersion !== undefined &&
        binding.claimVersion !== null &&
        Number(binding.claimVersion) !== Number(claim.version)
      )
        continue;
      if (binding.status !== "verified") continue;
      const bindingEvidence = new Set<string>();
      for (const evidenceId of Array.isArray(binding.evidenceIds) ? binding.evidenceIds : []) {
        const id = String(evidenceId);
        bindingEvidence.add(id);
        addEvidence(id);
      }
      addPackForEvidence(bindingEvidence);
      const probeIds = new Set<string>();
      for (const probeId of Array.isArray(binding.probeIds) ? binding.probeIds : []) {
        if (probeId) probeIds.add(String(probeId));
      }
      addPackForProbes(probeIds);
    }
    return [...out];
  }
  if (parts.kind === "evidence") {
    for (const item of run.packItems) {
      if (item.evidenceId && String(item.evidenceId) === parts.id)
        out.add(packKeyOfSource(run.runId, dv, item.itemId));
    }
    return [...out];
  }
  if (parts.kind === "pack") {
    const item = run.packItems.find((candidate) => String(candidate.itemId) === parts.id);
    if (item?.evidenceId) addEvidence(String(item.evidenceId));
    return [...out];
  }
  return [...out];
}

function reverseCitationMap(
  master: MasterVersionData | null,
  sources: CaseSources,
  entryKeys: Set<string>,
): Map<string, Research.Hit[]> {
  const result = new Map<string, Research.Hit[]>();
  if (!master?.structuredData) return result;
  const citationsById = new Map(master.citations.map((citation) => [citation.id, citation]));
  for (const section of master.structuredData.sections) {
    const sectionId = section.id;
    const heading = section.heading;
    for (const paragraph of section.paragraphs) {
      let occurrence = 0;
      for (const citationId of paragraph.citationIds) {
        occurrence += 1;
        const citation = citationsById.get(citationId);
        if (!citation) continue;
        const paraKey = paragraph.id.startsWith(`${sectionId}-`)
          ? paragraph.id
          : `${sectionId}-${paragraph.id}`;
        const domId = `v${master.version}-${paraKey}-${citationId}-${occurrence}`;
        for (const sourceKey of citation.sourceKeys) {
          const parts = decodeSourceKey(sourceKey);
          if (!parts) continue;
          const expanded = expandSourceKey(sourceKey, parts, sources);
          for (const key of expanded) {
            if (!entryKeys.has(key)) continue;
            const hit: Research.Hit = {
              version: master.version,
              sectionId,
              heading,
              paragraphId: paragraph.id,
              anchor: sourceKey,
              domId,
            };
            const list = result.get(key) ?? [];
            const dedupe = new Set(list.map((item) => `${item.version}\u0000${item.domId}`));
            const tuple = `${hit.version}\u0000${hit.domId}`;
            if (dedupe.has(tuple)) continue;
            list.push(hit);
            result.set(key, list);
          }
        }
      }
    }
  }
  return result;
}

type BuiltEntry = { entry: Research.Entry; physicalDossierId: string };

async function buildEntries(
  account: string,
  sources: CaseSources,
  exactKey?: string,
): Promise<BuiltEntry[]> {
  const entries: BuiltEntry[] = [];
  const push = (entry: Research.Entry, physicalDossierId: string) => {
    entries.push({ entry, physicalDossierId });
  };
  for (const run of sources.runs) {
    const base = {
      runId: run.runId,
      deliveryVersion: run.deliveryVersion,
      live: run.live,
      reverseCitations: [] as Research.Hit[],
    };
    for (const claim of run.claims) {
      const meta = run.claimMeta[claim.id];
      const group =
        meta?.group ??
        (claim.status === "verified"
          ? "verified"
          : claim.status === "disputed" || claim.status === "falsified"
            ? "disputed"
            : "other");
      const key = meta?.key ?? claimKeyOf(run.runId, run.deliveryVersion, claim);
      push(
        {
          ...base,
          key,
          kind: "claim",
          claim,
          group,
          reviews: meta?.reviews ?? [],
          evidenceKeys:
            meta?.evidenceKeys ??
            (claim.evidenceIds ?? []).map((id) =>
              evidenceKeyOf(run.runId, run.deliveryVersion, id),
            ),
        },
        run.dossierId,
      );
    }
    for (const evidence of run.evidence) {
      const key = evidenceKeyOf(run.runId, run.deliveryVersion, evidence.id);
      const packKeys = run.packItems
        .filter((item) => item.evidenceId && String(item.evidenceId) === evidence.id)
        .map((item) => packKeyOfSource(run.runId, run.deliveryVersion, item.itemId));
      push(
        { ...base, key, kind: "evidence", evidence, packKeys },
        run.dossierId,
      );
    }
    for (const item of run.packItems) {
      const key = packKeyOfSource(run.runId, run.deliveryVersion, item.itemId);
      push({ ...base, key, kind: "pack", item }, run.dossierId);
    }
    if (run.published && run.deliveryVersion > 0) {
      try {
        const junkItems = await listJunk(
          account,
          run.dossierId,
          run.runId,
          run.deliveryVersion,
        );
        for (const junk of junkItems) {
          push(
            {
              ...base,
              key: sourceKeyOf(run.runId, run.deliveryVersion, "junk", junk.junkId, 0),
              kind: "junk",
              junkId: junk.junkId,
              name: junk.name,
              reason: junk.reason,
              sha256: junk.sha256,
              bytes: junk.bytes,
              downloadable: junk.downloadable,
            },
            run.dossierId,
          );
        }
      } catch (error) {
        if (
          !(error instanceof ApiFailure) ||
          ![
            "ARCHIVE_CONFIG_INVALID",
            "PACK_NOT_FOUND",
            "ARCHIVE_PATH_FORBIDDEN",
          ].includes(error.code)
        )
          throw error;
      }
    }
  }
  for (const lab of sources.labs) {
    if (lab.bestMetric === null || lab.bestMetric === undefined) continue;
    if (lab.conclusion === null || lab.conclusion === undefined) continue;
    push(
      {
        key: lab.key,
        runId: lab.labRunId,
        deliveryVersion: 0,
        live: lab.state !== "completed",
        reverseCitations: [],
        kind: "lab",
        iteration: lab.bestIteration ?? 0,
        metric: Number(lab.bestMetric),
        conclusion: String(lab.conclusion),
      },
      lab.dossierId,
    );
  }
  if (exactKey) return entries.filter((item) => item.entry.key === exactKey);
  return entries;
}

/**
 * 查询研究案卷资料库：默认当前定稿版本计算 reverseCitations；key 精确查
 * 某条来源（含历史交付版本），未出稿时 reverseCitations 为空数组。
 */
export async function queryCaseVault(
  deps: VaultDeps | Database | import("pg").PoolClient,
  account: string,
  dossierId: string,
  rawQuery: Research.VaultQuery = {},
): Promise<Research.Page<Research.Entry>> {
  const db = clientOrDbOf(deps);
  if (!isUuid(dossierId))
    throw new ApiFailure("DOSSIER_NOT_FOUND", 404, "找不到这份案卷。");
  const resolved = await resolveCanonicalCase(db, account, dossierId);
  if (resolved.deletion === "deleted" || resolved.deletion === "stopping")
    throw new ApiFailure("CASE_DELETED", 410, "案卷已删除。");
  const query = parseVaultQuery(rawQuery);
  const decodedKey = query.key ? decodeSourceKey(query.key) : null;

  let sources: CaseSources;
  if (decodedKey) {
    const runId = decodedKey.runId.toLowerCase();
    sources = await loadCaseSources(db, account, resolved.rootDossierId, {
      includeAllRuns: true,
      ...(decodedKey.deliveryVersion > 0
        ? { runId, deliveryVersion: decodedKey.deliveryVersion }
        : { runId }),
    });
  } else {
    sources = await loadCaseSources(db, account, resolved.rootDossierId, {
      includeAllRuns: true,
    });
  }

  const master =
    query.version !== undefined
      ? await loadMasterVersion(db, account, resolved.rootDossierId, query.version)
      : resolved.activeMasterVersion !== null
        ? await loadMasterVersion(db, account, resolved.rootDossierId)
        : null;

  const allEntries = await buildEntries(account, sources, query.key);
  const entryKeys = new Set(allEntries.map((item) => item.entry.key));
  const reverse = reverseCitationMap(master, sources, entryKeys);
  for (const built of allEntries) {
    built.entry.reverseCitations = reverse.get(built.entry.key) ?? [];
  }

  let filtered = allEntries.map((item) => item.entry);
  if (query.kind) filtered = filtered.filter((entry) => entry.kind === query.kind);
  if (query.runId)
    filtered = filtered.filter(
      (entry) => entry.runId.toLowerCase() === query.runId!.toLowerCase(),
    );
  filtered.sort((a, b) => {
    if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return 0;
  });
  if (query.cursor) {
    const [cursorRun, cursorKey] = query.cursor;
    filtered = filtered.filter((entry) => {
      if (entry.runId !== cursorRun) return entry.runId > cursorRun;
      return entry.key > cursorKey;
    });
  }
  const pageRows = filtered.slice(0, query.limit);
  const hasMore = filtered.length > query.limit;
  const next =
    hasMore && pageRows.length
      ? base64UrlCursor([
          pageRows[pageRows.length - 1]!.runId,
          pageRows[pageRows.length - 1]!.key,
        ])
      : null;
  return { items: pageRows, next };
}

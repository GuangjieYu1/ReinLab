// 跨台委托（design/prd/13-swarm-contract.md §6 + 54a Swarm v2 声明式契约）：
// 探索台指定 exploreMode（discovery / audit / supplement）时，后端直接组装 SwarmContract v2 并单事务自主直跑，
// 无需再调 /confirm；运行态直接消费 v2 lanes / progress，采纳时零二次抓网直接读取本机 Evidence Pack。
import { request } from './research-live';

export type ExploreSwarmMode = 'discovery' | 'audit' | 'supplement';
export type ExploreSupplementDimension =
  | 'real_spot_photos'
  | 'spot_geo_coords'
  | 'light_and_facing'
  | 'bad_weather_fallback'
  | 'rules_and_access';

export type DelegationStart = {
  delegationId: string;
  researchDossierId: string;
  runId: string;
  driverVersion?: number;
};

export type DelegationLane = {
  id: string;
  targetId: string | null;
  routeIds: string[];
  taskIds: string[];
  round: number;
  state: 'queued' | 'working' | 'checking' | 'met' | 'blocked' | 'exhausted';
  met: number;
  total: number;
  latestReason?: string;
};

export type DelegationSwarmStats = {
  state: string;
  phase?: string;
  round: number;
  membersCount: number;
  claimsCount: number;
  evidenceCount: number;
  reportState?: string;
};

export type BriefPhotoCandidate = {
  url: string;
  title?: string;
  platform?: string;
};

export type BriefSpot = {
  name: string;
  area?: string;
  searchQuery?: string;
  coordinates: [number, number] | null;
  window: { startHHMM: string; endHHMM: string } | null;
  facing: number | null;
  focal: number[];
  settings: {
    focalMm: number | null;
    aperture: number | null;
    shutterS: number | null;
    iso: number | null;
  } | null;
  reason: string;
  composition?: string;
  guidance: string[];
  outfitNotes?: string;
  rules: { text: string; sourceName?: string; sourceUrl?: string }[];
  fallback?: string;
  photoUrls: BriefPhotoCandidate[];
};

export type BriefTargetResult = {
  targetId: string;
  stopName?: string;
  verdict: 'ok' | 'adjust' | 'replace' | 'risk';
  findings: string[];
  patchFields: string[];
  photoCount: number;
  replacementName?: string;
};

export type ExploreSwarmBrief = {
  generatedAt: string;
  runId: string;
  contractVersion?: 2;
  mode?: ExploreSwarmMode;
  packVersion?: number;
  bindingsCount?: number;
  gapCount?: number;
  claimsTotal: number;
  evidenceTotal: number;
  takeaways: string[];
  weatherAndRoute: string;
  shootingTips: string[];
  spots: BriefSpot[];
  unknowns: string[];
  targetResults?: BriefTargetResult[];
};

export type ApplyDelegationResult = {
  brief: ExploreSwarmBrief;
  addedSpots: number;
  updatedSpots?: number;
  photosSaved: number;
  sourceOnlyRefs: number;
  revision: number;
};

export type DelegationItem = {
  id: string;
  state: 'awaiting_confirm' | 'running' | 'done';
  swarmState?: string | null;
  swarm?: DelegationSwarmStats | null;
  driverVersion?: number;
  contractMode?: ExploreSwarmMode | null;
  hasContractResult?: boolean;
  archiveState?: 'pending' | 'published' | 'failed';
  lanes?: DelegationLane[];
  targetsExamined?: number;
  targetsMet?: number;
  targetsTotal?: number;
  researchDossierId: string | null;
  runId: string | null;
  resultVersion: number;
  adopted: boolean;
  request: { question?: string; background?: string | null; expected?: string | null; constraints?: string | null };
  claims?: { id: string; text: string; status: string }[];
  evidence?: { id: string; title: string; locator: string }[];
  brief?: ExploreSwarmBrief | null;
  hasTranscript?: boolean;
  createdAt: string;
};

export async function delegateToSwarm(input: {
  fromBench: string;
  fromDossierId: string;
  question?: string;
  background?: string;
  expected?: string;
  constraints?: string;
  exploreMode?: ExploreSwarmMode;
  stopIds?: string[];
  missingDimensions?: ExploreSupplementDimension[];
  weatherFallback?: boolean;
}): Promise<DelegationStart> {
  const made = await request('POST', '/v1/delegations', {
    fromBench: input.fromBench,
    fromDossierId: input.fromDossierId,
    ...(input.question ? { question: input.question } : {}),
    ...(input.background ? { background: input.background } : {}),
    ...(input.expected ? { expected: input.expected } : {}),
    ...(input.constraints ? { constraints: input.constraints } : {}),
    ...(input.exploreMode ? { exploreMode: input.exploreMode } : {}),
    ...(input.stopIds?.length ? { stopIds: input.stopIds } : {}),
    ...(input.missingDimensions?.length ? { missingDimensions: input.missingDimensions } : {}),
    ...(input.weatherFallback ? { weatherFallback: true } : {}),
  }) as { id: string; delegationId?: string; researchDossierId?: string | null; runId?: string | null; driverVersion?: number };
  // Swarm v2 autonomous 单事务直跑已直接返回 researchDossierId + runId，不再发第二次 /confirm。
  if (made.runId && made.researchDossierId) {
    return {
      delegationId: made.delegationId ?? made.id,
      researchDossierId: made.researchDossierId,
      runId: made.runId,
      driverVersion: made.driverVersion ?? 2,
    };
  }
  const started = await request('POST', `/v1/delegations/${made.id}/confirm`, {}) as { researchDossierId: string; runId: string };
  return { delegationId: made.id, ...started };
}

export async function listDelegations(fromDossierId: string): Promise<DelegationItem[]> {
  const data = await request('GET', `/v1/delegations?fromDossierId=${encodeURIComponent(fromDossierId)}`) as { items?: DelegationItem[] };
  return Array.isArray(data?.items) ? data.items : [];
}

export async function decideDelegation(id: string, decision: 'adopt' | 'dismiss', resultVersion?: number): Promise<{ state: string; adopted: boolean }> {
  return request('POST', `/v1/delegations/${encodeURIComponent(id)}/decide`, {
    decision,
    ...(resultVersion ? { resultVersion } : {}),
  }) as Promise<{ state: string; adopted: boolean }>;
}

export async function finishDelegation(id: string): Promise<{ ok: boolean }> {
  return request('POST', `/v1/delegations/${encodeURIComponent(id)}/finish`, {}) as Promise<{ ok: boolean }>;
}

export async function resumeDelegation(id: string): Promise<{ ok: boolean }> {
  return request('POST', `/v1/delegations/${encodeURIComponent(id)}/resume`, {}) as Promise<{ ok: boolean }>;
}

export async function generateDelegationBrief(id: string, force = false): Promise<{ brief: ExploreSwarmBrief }> {
  return request('POST', `/v1/delegations/${encodeURIComponent(id)}/brief`, force ? { force: true } : {}) as Promise<{ brief: ExploreSwarmBrief }>;
}

export async function applyDelegationToPlan(
  id: string,
  opts?: { replaceExisting?: boolean; forceBrief?: boolean },
): Promise<ApplyDelegationResult> {
  return request('POST', `/v1/delegations/${encodeURIComponent(id)}/apply-to-plan`, {
    ...(opts?.replaceExisting ? { replaceExisting: true } : {}),
    ...(opts?.forceBrief ? { forceBrief: true } : {}),
  }) as Promise<ApplyDelegationResult>;
}

export const researchHref = (dossierId: string) => `/?preview=workbench&studio=research&file=1&dossier=${encodeURIComponent(dossierId)}`;

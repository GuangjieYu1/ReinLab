// 跨台委托（design/prd/13-swarm-contract.md §6）：源台把问题交给群研。
// 弹窗里点「交给群研」就是用户的确认，所以发起和确认连着做；研究档案里先澄清、出计划，计划确认后才建队。
import { request } from './research-live';

export type DelegationStart = { delegationId: string; researchDossierId: string; runId: string };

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

export type ExploreSwarmBrief = {
  generatedAt: string;
  runId: string;
  claimsTotal: number;
  evidenceTotal: number;
  takeaways: string[];
  weatherAndRoute: string;
  shootingTips: string[];
  spots: BriefSpot[];
  unknowns: string[];
};

export type ApplyDelegationResult = {
  brief: ExploreSwarmBrief;
  addedSpots: number;
  photosSaved: number;
  sourceOnlyRefs: number;
  revision: number;
};

export type DelegationItem = {
  id: string;
  state: 'awaiting_confirm' | 'running' | 'done';
  swarmState?: string | null;
  swarm?: DelegationSwarmStats | null;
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
  question: string;
  background?: string;
  expected?: string;
  constraints?: string;
}): Promise<DelegationStart> {
  const made = await request('POST', '/v1/delegations', {
    fromBench: input.fromBench, fromDossierId: input.fromDossierId, question: input.question,
    ...(input.background ? { background: input.background } : {}),
    ...(input.expected ? { expected: input.expected } : {}),
    ...(input.constraints ? { constraints: input.constraints } : {}),
  }) as { id: string };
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

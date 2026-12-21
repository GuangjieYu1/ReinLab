/**
 * 创作台 Swarm v2 Phase B 接入桥（54a-swarm-v2-bench-contracts.md §4）。
 *
 * 边界：
 * - 不修改 services/control/src/swarm/ 底座代码；
 * - 构造声明式 SwarmContract（version: 2, fromBench: "creative"），支持两个高频场景：
 *   1) creative.place_scout（discovery / supplement）：多视角实景采景 + 建筑尺度/动线考据；
 *   2) creative.lore_research（discovery / audit）：时代/服化道参考与馆藏穿帮核验；
 * - 直接消费 ContractResult.data + Evidence Pack 本机图片流（经 archive.ts / /v1/swarm/runs/:id/evidence-packs/:version/items/:itemId），
 *   按 sha256 去重写入 creative_image_file，并回写 Entity.place.refs / room / geo，不二次走外网抓取防盗链图床；
 * - 视频（captioned_video, requireCaptions: false）由底座仅核验有效 URL + 元数据，下载与抽帧由创作台 download.ts / scout/media.ts 接力。
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  ContractResult,
  Entity,
  EvidencePackItem,
  EvidencePackManifest,
  JsonSchema,
  PlaceRefMedia,
  SwarmContract,
  SwarmJson,
  SwarmSnapshot,
} from '@reinlab/contracts';
import type { Database } from '../db/database';
import { ApiFailure } from '../api/errors';
import { createDossier, noteToDossier } from '../dossier/service';
import {
  getDeliveryArchiveState,
  openPackItem,
  readManifest,
  type PackKey,
} from '../swarm/archive';
import { validateSwarmContract } from '../swarm/contract';
import { draftSwarmContract } from '../swarm/contract-drafter';
import type { SwarmAssetKind } from '@reinlab/contracts';
import {
  decideDelegation,
  dispatchDelegation,
  getDelegation,
  listDelegations,
  type DelegationView,
} from '../swarm/delegation';
import type { SwarmDriver } from '../swarm/driver';
import type { SwarmService } from '../swarm/service';
import { downloadVideo, type DownloadDeps } from './download';
import { appendEvents } from './events';
import { saveImage } from './image/store';
import { extractVideoKeyframes, normalizePhotoToJpeg } from './scout/media';
import { loadWorld } from './service';

export type CreativeSwarmScenario = 'creative.place_scout' | 'creative.lore_research';
export type PlaceSpaceType = 'indoor' | 'outdoor' | 'mixed';

export type PlaceScoutDispatchInput = {
  account: string;
  dossier: string;
  mode?: 'discovery' | 'supplement';
  placeIds?: string[];
  query?: string;
  spaceType?: PlaceSpaceType;
  missingAngles?: string[];
  includeVideo?: boolean;
  maxImagesPerPlace?: number;
  maxCny?: number;
  rounds?: number;
  minutes?: number;
  idempotencyKey?: string;
};

export type LoreResearchTargetInput = {
  targetId: string;
  label: string;
  era?: string;
  region?: string;
  genre?: string;
  draftClaims?: string[];
  existingLook?: string;
  placeName?: string;
};

export type LoreResearchDispatchInput = {
  account: string;
  dossier: string;
  mode: 'discovery' | 'audit';
  question?: string;
  era?: string;
  region?: string;
  genre?: string;
  entityIds?: string[];
  targets?: LoreResearchTargetInput[];
  draftClaims?: string[];
  maxCny?: number;
  rounds?: number;
  minutes?: number;
  idempotencyKey?: string;
};

export type EvidencePackReader = {
  getArchiveState: (account: string, runId: string, version: number) => Promise<'pending' | 'published' | 'failed' | null>;
  readManifest: (key: PackKey) => Promise<EvidencePackManifest>;
  openPackItem: (
    key: PackKey,
    itemId: string,
  ) => Promise<{ body: ReadableStream<Uint8Array>; mime: string; bytes: number; sha256: string }>;
};

export type CreativeSwarmDeps = {
  db: Database;
  swarm: SwarmService;
  driver?: SwarmDriver;
  evidencePack?: EvidencePackReader;
  download?: DownloadDeps;
  downloadFn?: typeof downloadVideo;
  ffmpegPath?: string;
};

const DEFAULT_EVIDENCE_PACK_READER: EvidencePackReader = {
  getArchiveState: getDeliveryArchiveState,
  readManifest,
  openPackItem: (key, itemId) => openPackItem(key, itemId),
};

const INDOOR_HINT_RE =
  /展厅|大厅|馆内|室内|序厅|走廊|教室|书房|卧室|客厅|餐厅|咖啡|实验室|剧场|影厅|殿堂|龙的时代|远古海洋|今日海洋|发现之旅|海洋文明|天文/;
const OUTDOOR_HINT_RE = /室外|外观|广场|街道|码头|港湾|海边|公园|栈道|四翼|桥梁|山谷|海滩/;

export function inferPlaceSpaceType(place: Entity, override?: PlaceSpaceType): PlaceSpaceType {
  if (override) return override;
  const text = `${place.name ?? ''} ${place.summary ?? ''}`;
  const hasIndoor = INDOOR_HINT_RE.test(text);
  const hasOutdoor = OUTDOOR_HINT_RE.test(text);
  if (hasIndoor && hasOutdoor) return 'mixed';
  if (hasIndoor) return 'indoor';
  if (hasOutdoor) return 'outdoor';
  const b = place.place?.blenderScene?.bounds;
  if (b) {
    const span = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]);
    if (span > 0 && span <= 70) return 'indoor';
  }
  return 'indoor';
}

function summarizeExistingRoom(place: Entity): { spanM: number; depthM: number; heightM: number } | null {
  const room = place.place?.room;
  if (room?.outline?.length) {
    const xs = room.outline.map((p) => p[0]);
    const zs = room.outline.map((p) => p[1]);
    const spanM = Number((Math.max(...xs) - Math.min(...xs)).toFixed(2));
    const depthM = Number((Math.max(...zs) - Math.min(...zs)).toFixed(2));
    const heightM = Number(room.height.toFixed(2));
    if (spanM > 0 && depthM > 0 && heightM > 0) return { spanM, depthM, heightM };
  }
  const b = place.place?.blenderScene?.bounds;
  if (b) {
    const spanM = Number((b.max[0] - b.min[0]).toFixed(2));
    const depthM = Number((b.max[2] - b.min[2]).toFixed(2));
    const heightM = Number((b.max[1] - b.min[1]).toFixed(2));
    if (spanM > 0 && depthM > 0 && heightM > 0) return { spanM, depthM, heightM };
  }
  return null;
}

export const PLACE_SCOUT_DELIVERY_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['places'],
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    places: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['placeId', 'spaceType', 'scale', 'landmarks', 'lightingAndMaterials', 'media'],
        additionalProperties: false,
        properties: {
          placeId: { type: 'string', minLength: 1 },
          spaceType: { type: 'string', enum: ['indoor', 'outdoor', 'mixed'] },
          geo: {
            type: 'object',
            additionalProperties: false,
            properties: {
              lng: { type: 'number', minimum: -180, maximum: 180 },
              lat: { type: 'number', minimum: -90, maximum: 90 },
              headingDeg: { type: 'number' },
              poiName: { type: 'string' },
              precision: { type: 'string', enum: ['spot', 'poi', 'area'] },
            },
          },
          scale: {
            type: 'object',
            required: ['confidence'],
            additionalProperties: false,
            properties: {
              spanXM: { type: 'number', minimum: 0.5, maximum: 5000 },
              spanZM: { type: 'number', minimum: 0.5, maximum: 5000 },
              ceilingHM: { type: 'number', minimum: 1.5, maximum: 300 },
              hasMezzanine: { type: 'boolean' },
              asymmetryNotes: { type: 'string' },
              confidence: { type: 'string', enum: ['measured', 'estimated', 'unknown'] },
            },
          },
          landmarks: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name'],
              additionalProperties: false,
              properties: {
                name: { type: 'string', minLength: 1 },
                positionHint: { type: 'string' },
                approxSizeM: { type: 'string' },
              },
            },
          },
          excludedLookalikes: {
            type: 'array',
            items: { type: 'string' },
          },
          lightingAndMaterials: {
            type: 'object',
            additionalProperties: false,
            properties: {
              lighting: { type: 'string' },
              palette: { type: 'array', items: { type: 'string' } },
              surfaceNotes: { type: 'string' },
            },
          },
          media: {
            type: 'array',
            items: {
              type: 'object',
              required: ['evidenceId', 'role', 'caption', 'belongsConfidence'],
              additionalProperties: false,
              properties: {
                evidenceId: { type: 'string', minLength: 1 },
                itemId: { type: 'string' },
                role: {
                  type: 'string',
                  enum: ['panorama', 'eye_level', 'mezzanine', 'detail', 'floorplan', 'walkthrough_video'],
                },
                angle: { type: 'string' },
                lighting: { type: 'string' },
                caption: { type: 'string' },
                architectureNotes: { type: 'string' },
                belongsConfidence: { type: 'number', minimum: 0, maximum: 1 },
              },
            },
          },
        },
      },
    },
  },
};

export const LORE_RESEARCH_DELIVERY_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['targetId'],
        additionalProperties: false,
        properties: {
          targetId: { type: 'string', minLength: 1 },
          visualSpec: {
            type: 'object',
            required: ['summary', 'costumeOrPropDetails', 'forbiddenAnachronisms', 'refEvidenceIds'],
            additionalProperties: false,
            properties: {
              summary: { type: 'string' },
              costumeOrPropDetails: { type: 'array', items: { type: 'string' } },
              forbiddenAnachronisms: { type: 'array', items: { type: 'string' } },
              refEvidenceIds: { type: 'array', items: { type: 'string' } },
            },
          },
          auditFindings: {
            type: 'array',
            items: {
              type: 'object',
              required: ['claim', 'verdict', 'reason'],
              additionalProperties: false,
              properties: {
                claim: { type: 'string' },
                verdict: { type: 'string', enum: ['verified', 'inaccurate', 'unverifiable'] },
                correction: { type: 'string' },
                reason: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
};

/**
 * 构造创作台 P0 场景 `creative.place_scout` 的 Swarm v2 契约（并过底座 validateSwarmContract 强校验）。
 */
export function buildPlaceScoutContract(input: {
  worldTitle: string;
  allPlaces: Entity[];
  selectedPlaces: Entity[];
  mode: 'discovery' | 'supplement';
  query?: string;
  spaceType?: PlaceSpaceType;
  missingAngles?: string[];
  includeVideo?: boolean;
  maxImagesPerPlace?: number;
  maxCny?: number;
  rounds?: number;
  minutes?: number;
}): SwarmContract {
  if (!input.selectedPlaces.length) {
    throw new ApiFailure('PLACE_REQUIRED', 400, '至少需要选择一个地点实体才能发起实景采景群研。');
  }
  const byId = new Map(input.allPlaces.map((p) => [p.id, p]));
  const maxImages = Math.max(4, Math.min(16, Math.round(input.maxImagesPerPlace ?? 16)));
  const minImages = input.mode === 'supplement' ? Math.min(2, maxImages) : Math.min(4, maxImages);
  const missingAngles = (input.missingAngles ?? []).map((x) => x.trim()).filter(Boolean);

  const targets = input.selectedPlaces.map((place) => {
    const parent = place.place?.parentId ? byId.get(place.place.parentId) : null;
    const parentPlaceName = parent?.name?.trim() || input.query?.trim() || input.worldTitle.trim() || place.name;
    const siblingPlaceNames = input.allPlaces
      .filter((other) => other.id !== place.id)
      .map((other) => other.name)
      .filter(Boolean)
      .slice(0, 20);
    const spaceType = inferPlaceSpaceType(place, input.spaceType);
    const existingRoom = summarizeExistingRoom(place);
    const label =
      parentPlaceName && !place.name.includes(parentPlaceName)
        ? `${parentPlaceName} · ${place.name}`
        : place.name;
    const targetContext: Record<string, SwarmJson> = {
      scenario: 'creative.place_scout',
      parentPlaceName,
      placeName: place.name,
      spaceType,
      existingRoom: existingRoom
        ? { spanM: existingRoom.spanM, depthM: existingRoom.depthM, heightM: existingRoom.heightM }
        : null,
      siblingPlaceNames,
      missingAngles,
    };
    return {
      targetId: place.id,
      label,
      context: targetContext,
      requiredDimensions:
        input.mode === 'supplement' && missingAngles.length > 0
          ? ['multi_angle_visuals', 'architectural_scale']
          : ['location_geo', 'architectural_scale', 'spatial_layout', 'multi_angle_visuals', 'lighting_materials'],
    };
  });

  const assetRequirements: SwarmContract['assetRequirements'] = [
    {
      id: 'clean_photos',
      kind: 'high_res_image',
      dimensionId: 'multi_angle_visuals',
      minCount: minImages,
      maxCount: maxImages,
      minWidth: 1080,
      maxAspectRatio: 2.4,
      tag: 'clean_photo',
    },
    ...(input.includeVideo !== false
      ? [
          {
            id: 'walkthrough_video',
            kind: 'captioned_video' as const,
            dimensionId: 'multi_angle_visuals',
            minCount: 1,
            maxCount: 3,
            requireCaptions: false,
          },
        ]
      : []),
    {
      id: 'venue_geo',
      kind: 'geo_point',
      dimensionId: 'location_geo',
      minCount: 1,
      maxCount: 2,
    },
  ];

  const placeNames = targets.map((t) => t.label).join('、');
  const question =
    input.mode === 'supplement'
      ? `补采「${placeNames}」缺失视角实景图、平面/比例尺图纸（若有公开 PDF/导览图请一并抓原件）与建筑尺度锚点${missingAngles.length ? `（缺口视角：${missingAngles.join('、')}）` : ''}，严防混入相邻展厅素材。`
      : `为创作台 1:1 3D 建景与实景出片深度采集「${placeNames}」的建模参考资料：1) 若公网有展厅平面图、摆放比例尺、建筑层高/跨度 PDF 或导览图优先连同原件抓回（direct_pdf/high_res_image）；2) 若无图纸则尽可能多地采集多视角高清实拍图（全景/人视/细节陈列/二层挑空）与连续漫游视频链接；3) 核验高德经纬度定位、真实长宽高/非对称结构、地标展陈位置与光影材质，并严格剔除相邻展厅串厅素材。`;

  const raw: SwarmContract = {
    version: 2,
    question,
    context: {
      scenario: 'creative.place_scout',
      bench: 'creative',
      worldTitle: input.worldTitle,
      query: input.query?.trim() || null,
      mode: input.mode,
      missingAngles,
    },
    mode: input.mode,
    interactionPolicy: 'autonomous',
    targets,
    coverageDimensions: [
      { id: 'location_geo', label: '地理定位与场馆朝向', minVerified: 1 },
      { id: 'architectural_scale', label: '建筑跨度、层高、比例尺图纸（若有）与非对称结构', minVerified: 1 },
      { id: 'spatial_layout', label: '平面布局、核心展陈位置、动线顺序与防串厅边界', minVerified: 1 },
      { id: 'multi_angle_visuals', label: '多视角高清实拍图（广角/人视/细节/挑空）与有效漫游视频', minVerified: 1 },
      { id: 'lighting_materials', label: '光影特征与建筑表面材质', minVerified: 1 },
    ],
    assetRequirements,
    budget: {
      rounds: Math.max(2, Math.min(8, Math.round(input.rounds ?? (input.mode === 'supplement' ? 3 : 5)))),
      minutes: Math.max(5, Math.min(60, Math.round(input.minutes ?? (input.mode === 'supplement' ? 18 : 40)))),
      maxConcurrent: input.mode === 'discovery' ? 4 : 2,
      maxCny: Math.max(0.5, Math.min(50, Number(input.maxCny ?? 12))),
    },
    deliverySchema: PLACE_SCOUT_DELIVERY_SCHEMA,
  };
  return validateSwarmContract(raw);
}

/**
 * 构造创作台 P1 场景 `creative.lore_research` 的 Swarm v2 契约（并过底座 validateSwarmContract 强校验）。
 */
export function buildLoreResearchContract(input: {
  worldTitle: string;
  mode: 'discovery' | 'audit';
  question?: string;
  era?: string;
  region?: string;
  genre?: string;
  targets: LoreResearchTargetInput[];
  maxCny?: number;
  rounds?: number;
  minutes?: number;
}): SwarmContract {
  if (!input.targets.length) {
    throw new ApiFailure('LORE_TARGET_REQUIRED', 400, '至少需要提供一个考据目标（人物、地点或待核验设定）。');
  }
  const targets = input.targets.map((t) => ({
    targetId: t.targetId,
    label: t.label,
    context: {
      scenario: 'creative.lore_research',
      era: t.era ?? input.era ?? null,
      region: t.region ?? input.region ?? null,
      genre: t.genre ?? input.genre ?? null,
      draftClaims: t.draftClaims ?? [],
      existingLook: t.existingLook ?? null,
      placeName: t.placeName ?? null,
    } as Record<string, SwarmJson>,
  }));

  const isAudit = input.mode === 'audit';
  const coverageDimensions: SwarmContract['coverageDimensions'] = isAudit
    ? [
        { id: 'factual_verification', label: '馆藏归属与时代事实逐条核验', minVerified: 1 },
        { id: 'correction_suggestions', label: '穿帮纠偏与权威替代方案', minVerified: 1 },
      ]
    : [
        { id: 'costume_silhouette', label: '时代服饰形制与穿搭层次', minVerified: 1 },
        { id: 'material_palette', label: '面料器物材质与色彩体系', minVerified: 1 },
        { id: 'era_props', label: '典型器物与建筑构件细节', minVerified: 1 },
        { id: 'visual_refs', label: '高清博物馆实物与历史视觉参考', minVerified: 1 },
      ];

  const assetRequirements: SwarmContract['assetRequirements'] = isAudit
    ? [
        {
          id: 'audit_sources',
          kind: 'readable_webpage',
          dimensionId: 'factual_verification',
          minCount: 1,
          maxCount: 6,
          minChars: 400,
        },
        {
          id: 'audit_visuals',
          kind: 'high_res_image',
          dimensionId: 'factual_verification',
          minCount: 1,
          maxCount: 6,
          minWidth: 800,
          maxAspectRatio: 2.4,
        },
      ]
    : [
        {
          id: 'lore_visuals',
          kind: 'high_res_image',
          dimensionId: 'visual_refs',
          minCount: 3,
          maxCount: 8,
          minWidth: 800,
          maxAspectRatio: 2.4,
        },
      ];

  const labels = targets.map((t) => t.label).join('、');
  const question =
    input.question?.trim() ||
    (isAudit
      ? `核验创作台设定「${labels}」的真实馆藏归属、时代器物与史实细节，逐条给出 verified/inaccurate/unverifiable 结论与纠偏依据。`
      : `为创作台「${labels}」考据${[input.era, input.region, input.genre].filter(Boolean).join(' / ') || '对应时代与地域'}的服饰形制、器物材质、视觉禁区与高清参考图。`);

  const raw: SwarmContract = {
    version: 2,
    question,
    context: {
      scenario: 'creative.lore_research',
      bench: 'creative',
      worldTitle: input.worldTitle,
      mode: input.mode,
      era: input.era ?? null,
      region: input.region ?? null,
      genre: input.genre ?? null,
    },
    mode: input.mode,
    interactionPolicy: 'autonomous',
    targets,
    coverageDimensions,
    assetRequirements,
    budget: {
      rounds: Math.max(2, Math.min(6, Math.round(input.rounds ?? 3))),
      minutes: Math.max(5, Math.min(30, Math.round(input.minutes ?? 12))),
      maxConcurrent: isAudit ? 2 : 2,
      maxCny: Math.max(0.5, Math.min(30, Number(input.maxCny ?? 2.5))),
    },
    deliverySchema: LORE_RESEARCH_DELIVERY_SCHEMA,
  };
  return validateSwarmContract(raw);
}

/** 发起创作台 P0 实景采景 Swarm v2 委托（fromBench: "creative"）。 */
export async function startCreativePlaceScoutSwarm(
  deps: CreativeSwarmDeps,
  input: PlaceScoutDispatchInput,
): Promise<{
  delegationId: string;
  researchDossierId: string;
  runId: string;
  state: string;
  scenario: 'creative.place_scout';
  mode: 'discovery' | 'supplement';
  contract: SwarmContract;
}> {
  const mode = input.mode ?? (input.missingAngles?.length ? 'supplement' : 'discovery');
  const { worldTitle, allPlaces, selectedPlaces } = await deps.db.withAccountSnapshot(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const places = state.document.entities.filter((e) => e.kind === 'place');
    const selected = input.placeIds?.length
      ? places.filter((p) => input.placeIds!.includes(p.id))
      : places;
    return {
      worldTitle: state.document.title || '未命名世界',
      allPlaces: places,
      selectedPlaces: selected,
    };
  });
  if (!selectedPlaces.length) {
    throw new ApiFailure('PLACE_NOT_FOUND', 404, '档案里没有匹配的地点实体，无法发起实景采景群研。');
  }
  const contract = buildPlaceScoutContract({
    worldTitle,
    allPlaces,
    selectedPlaces,
    mode,
    ...(input.query !== undefined ? { query: input.query } : {}),
    ...(input.spaceType !== undefined ? { spaceType: input.spaceType } : {}),
    ...(input.missingAngles !== undefined ? { missingAngles: input.missingAngles } : {}),
    ...(input.includeVideo !== undefined ? { includeVideo: input.includeVideo } : {}),
    ...(input.maxImagesPerPlace !== undefined ? { maxImagesPerPlace: input.maxImagesPerPlace } : {}),
    ...(input.maxCny !== undefined ? { maxCny: input.maxCny } : {}),
    ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
    ...(input.minutes !== undefined ? { minutes: input.minutes } : {}),
  });

  const dispatched = await dispatchDelegation(
    deps.db,
    input.account,
    {
      fromBench: 'creative',
      fromDossierId: input.dossier,
      question: contract.question,
      background: `创作台世界观《${worldTitle}》 · 场景 creative.place_scout（${mode}）`,
      materials: [],
      contract,
      idempotencyKey: input.idempotencyKey || `creative-place-scout:${input.dossier}:${Date.now()}`,
    },
    {
      createDossier: async (client, acct, dossierInput) => {
        const created = await createDossier(client, acct, dossierInput, 'page');
        return { id: String(created.id) };
      },
      createRun: async (client, acct, runInput) => {
        const created = await deps.swarm.createRun(client, acct, runInput.dossierId, runInput.question, {
          contract: runInput.contract ?? contract,
          autoPlan: true,
          enqueueStart: false,
          requireFresh: runInput.requireFresh,
          blueprintRoutes: runInput.blueprintRoutes,
        });
        return { runId: created.runId };
      },
    },
  );
  await deps.driver?.tick?.().catch(() => undefined);
  const view = await getDelegation(deps.db, input.account, dispatched.delegationId);
  return {
    delegationId: dispatched.delegationId,
    researchDossierId: dispatched.researchDossierId,
    runId: dispatched.runId,
    state: view.state,
    scenario: 'creative.place_scout',
    mode,
    contract,
  };
}

/** 发起创作台 P1 时代/服化道/馆藏考据 Swarm v2 委托（fromBench: "creative"）。 */
export async function startCreativeLoreResearchSwarm(
  deps: CreativeSwarmDeps,
  input: LoreResearchDispatchInput,
): Promise<{
  delegationId: string;
  researchDossierId: string;
  runId: string;
  state: string;
  scenario: 'creative.lore_research';
  mode: 'discovery' | 'audit';
  contract: SwarmContract;
}> {
  const { worldTitle, resolvedTargets } = await deps.db.withAccountSnapshot(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier);
    const list: LoreResearchTargetInput[] = [...(input.targets ?? [])];
    if (input.entityIds?.length) {
      for (const id of input.entityIds) {
        if (list.some((item) => item.targetId === id)) continue;
        const entity = state.document.entities.find((e) => e.id === id);
        if (!entity) continue;
        list.push({
          targetId: entity.id,
          label: entity.name,
          ...(input.era ? { era: input.era } : {}),
          ...(input.region ? { region: input.region } : {}),
          ...(input.genre ? { genre: input.genre } : {}),
          ...(input.draftClaims?.length ? { draftClaims: input.draftClaims } : {}),
          ...(entity.person?.look ? { existingLook: entity.person.look } : {}),
          ...(entity.kind === 'place' ? { placeName: entity.name } : {}),
        });
      }
    }
    if (!list.length && input.draftClaims?.length) {
      list.push({
        targetId: input.dossier,
        label: state.document.title || '世界观设定核验',
        ...(input.era ? { era: input.era } : {}),
        ...(input.region ? { region: input.region } : {}),
        ...(input.genre ? { genre: input.genre } : {}),
        draftClaims: input.draftClaims,
      });
    }
    return { worldTitle: state.document.title || '未命名世界', resolvedTargets: list };
  });

  const contract = buildLoreResearchContract({
    worldTitle,
    mode: input.mode,
    ...(input.question !== undefined ? { question: input.question } : {}),
    ...(input.era !== undefined ? { era: input.era } : {}),
    ...(input.region !== undefined ? { region: input.region } : {}),
    ...(input.genre !== undefined ? { genre: input.genre } : {}),
    targets: resolvedTargets,
    ...(input.maxCny !== undefined ? { maxCny: input.maxCny } : {}),
    ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
    ...(input.minutes !== undefined ? { minutes: input.minutes } : {}),
  });

  const dispatched = await dispatchDelegation(
    deps.db,
    input.account,
    {
      fromBench: 'creative',
      fromDossierId: input.dossier,
      question: contract.question,
      background: `创作台世界观《${worldTitle}》 · 场景 creative.lore_research（${input.mode}）`,
      materials: [],
      contract,
      idempotencyKey: input.idempotencyKey || `creative-lore:${input.dossier}:${Date.now()}`,
    },
    {
      createDossier: async (client, acct, dossierInput) => {
        const created = await createDossier(client, acct, dossierInput, 'page');
        return { id: String(created.id) };
      },
      createRun: async (client, acct, runInput) => {
        const created = await deps.swarm.createRun(client, acct, runInput.dossierId, runInput.question, {
          contract: runInput.contract ?? contract,
          autoPlan: true,
          enqueueStart: false,
          requireFresh: runInput.requireFresh,
          blueprintRoutes: runInput.blueprintRoutes,
        });
        return { runId: created.runId };
      },
    },
  );
  await deps.driver?.tick?.().catch(() => undefined);
  const view = await getDelegation(deps.db, input.account, dispatched.delegationId);
  return {
    delegationId: dispatched.delegationId,
    researchDossierId: dispatched.researchDossierId,
    runId: dispatched.runId,
    state: view.state,
    scenario: 'creative.lore_research',
    mode: input.mode,
    contract,
  };
}

function inferScenarioOfDelegation(view: DelegationView, snapshot: SwarmSnapshot | null): CreativeSwarmScenario | null {
  const ctx = (snapshot?.contract?.context ?? (view.request as { contract?: { context?: unknown } } | null)?.contract?.context) as
    | { scenario?: unknown }
    | null
    | undefined;
  if (ctx?.scenario === 'creative.place_scout' || ctx?.scenario === 'creative.lore_research') {
    return ctx.scenario;
  }
  return null;
}

/** 查询当前创作档案名下所有 Swarm v2 委托（严格只读投影，不触发驱动）。 */
export async function listCreativeSwarmDelegations(
  deps: CreativeSwarmDeps,
  account: string,
  dossier: string,
): Promise<{
  items: Array<{
    delegationId: string;
    scenario: CreativeSwarmScenario | null;
    mode: string | null;
    state: string;
    runId: string | null;
    researchDossierId: string | null;
    runState: string | null;
    archiveState: 'pending' | 'published' | 'failed' | null;
    createdAt: string;
    question: string;
    gapMatrix: SwarmSnapshot['gapMatrix'] | null;
    lanes: SwarmSnapshot['lanes'] | null;
    contractResult: ContractResult | null;
  }>;
}> {
  const rows = await listDelegations(deps.db, account, dossier);
  const items = [];
  for (const row of rows) {
    if (row.fromBench !== 'creative') continue;
    const snap = row.runId
      ? await deps.swarm.snapshot(account, row.runId, { readOnly: true }).catch(() => null)
      : null;
    items.push({
      delegationId: row.id,
      scenario: inferScenarioOfDelegation(row, snap),
      mode: snap?.contract?.mode ?? null,
      state: row.state,
      runId: row.runId,
      researchDossierId: row.researchDossierId,
      runState: snap?.run.state ?? row.runState ?? null,
      archiveState: snap?.archiveState ?? null,
      createdAt: row.createdAt,
      question: String((row.request as { question?: unknown })?.question ?? snap?.contract?.question ?? ''),
      gapMatrix: snap?.gapMatrix ?? null,
      lanes: snap?.lanes ?? null,
      contractResult: snap?.contractResult ?? null,
    });
  }
  return { items };
}

async function readStreamToBuffer(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

type PlaceDeliveryItem = {
  placeId: string;
  spaceType?: PlaceSpaceType;
  geo?: {
    lng?: number;
    lat?: number;
    headingDeg?: number;
    poiName?: string;
    precision?: 'spot' | 'poi' | 'area';
  };
  scale?: {
    spanXM?: number;
    spanZM?: number;
    ceilingHM?: number;
    hasMezzanine?: boolean;
    asymmetryNotes?: string;
    confidence?: 'measured' | 'estimated' | 'unknown';
  };
  landmarks?: { name: string; positionHint?: string; approxSizeM?: string }[];
  excludedLookalikes?: string[];
  lightingAndMaterials?: { lighting?: string; palette?: string[]; surfaceNotes?: string };
  media?: {
    evidenceId: string;
    itemId?: string;
    role?: string;
    angle?: string;
    lighting?: string;
    caption?: string;
    architectureNotes?: string;
    belongsConfidence?: number;
  }[];
};

function extractPlaceDeliveries(data: SwarmJson | null): PlaceDeliveryItem[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const obj = data as Record<string, unknown>;
  if (Array.isArray(obj.places)) {
    return obj.places.filter(
      (entry): entry is PlaceDeliveryItem =>
        Boolean(entry) && typeof entry === 'object' && typeof (entry as { placeId?: unknown }).placeId === 'string',
    );
  }
  if (typeof obj.placeId === 'string') return [obj as unknown as PlaceDeliveryItem];
  return [];
}

function isFiniteCoord(lng: unknown, lat: unknown): lng is number {
  return (
    typeof lng === 'number' &&
    typeof lat === 'number' &&
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= -180 &&
    lng <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

function findPackItemForMedia(
  manifest: EvidencePackManifest,
  entry: { evidenceId?: string; itemId?: string },
): EvidencePackItem | null {
  if (entry.itemId) {
    const byItem = manifest.items.find((it) => it.itemId === entry.itemId);
    if (byItem) return byItem;
  }
  if (entry.evidenceId) {
    const byEv = manifest.items.find((it) => it.evidenceId === entry.evidenceId || it.itemId === entry.evidenceId);
    if (byEv) return byEv;
    const byProbe = manifest.items.find((it) => it.probeId === entry.evidenceId);
    if (byProbe) return byProbe;
  }
  return null;
}

function geoFromPackItem(item: EvidencePackItem): { lng: number; lat: number; precision: 'spot' | 'poi' | 'area' } | null {
  const wgs84 = item.measurements?.wgs84;
  if (Array.isArray(wgs84) && wgs84.length >= 2 && isFiniteCoord(wgs84[0], wgs84[1])) {
    const prec = item.measurements?.precision;
    const precision: 'spot' | 'poi' | 'area' =
      prec === 'spot' || prec === 'poi' || prec === 'area' ? prec : 'poi';
    return { lng: wgs84[0], lat: wgs84[1] as number, precision };
  }
  return null;
}

export type ApplyPlaceScoutResult = {
  delegationId: string;
  runId: string;
  version: number;
  scenario: 'creative.place_scout';
  revision: number;
  placesUpdated: string[];
  imagesImported: number;
  imagesDeduplicated: number;
  unmatchedImported: number;
  videosRelayed: number;
  videoUrlsPending: string[];
  roomsUpdated: string[];
  geosUpdated: string[];
  warnings: string[];
};

/**
 * 直接消费 Swarm v2 `ContractResult.data` + Evidence Pack 本机图片流：
 * - 零二次外网抓取图片，全部经 Evidence Pack 流式读入并按 sha256 去重落入 creative_image_file；
 * - 回写 Entity.place.refs / room / geo（不破坏已有 blenderScene）；
 * - 对 verified captioned_video（requireCaptions: false）按需经 download.ts + scout/media.ts 接力下载抽帧。
 */
export async function applyPlaceScoutDelegation(
  deps: CreativeSwarmDeps,
  input: {
    account: string;
    dossier: string;
    delegationId: string;
    overwriteRoom?: boolean;
    overwriteGeo?: boolean;
    relayVideos?: boolean;
    version?: number;
  },
): Promise<ApplyPlaceScoutResult> {
  const packReader = deps.evidencePack ?? DEFAULT_EVIDENCE_PACK_READER;
  const view = await getDelegation(deps.db, input.account, input.delegationId);
  if (view.fromBench !== 'creative' || view.fromDossierId !== input.dossier) {
    throw new ApiFailure('DELEGATION_MISMATCH', 404, '这条群研委托不属于当前创作档案。');
  }
  if (!view.runId) {
    throw new ApiFailure('DELEGATION_NOT_RUNNING', 409, '这条群研委托尚未启动。');
  }
  const snap = await deps.swarm.snapshot(input.account, view.runId, { readOnly: true });
  const contractResult = snap.contractResult ?? null;
  const version = input.version ?? contractResult?.version ?? 1;
  const archiveState = await packReader.getArchiveState(input.account, view.runId, version);
  if (archiveState !== 'published') {
    throw new ApiFailure('PACK_NOT_READY', 409, `群研证据包尚未发布（当前状态：${archiveState ?? '未生成'}）。`);
  }
  const manifest = await packReader.readManifest({ account: input.account, runId: view.runId, version });
  const contractTargets = snap.contract?.targets ?? [];
  const contractTargetIds = new Set(contractTargets.map((t) => t.targetId));
  const singleTargetPlaceId = contractTargets.length === 1 ? contractTargets[0]!.targetId : null;
  const resolveDeliveryPlaceId = (rawPlaceId: string): string => {
    const trimmed = rawPlaceId.trim();
    if (contractTargetIds.has(trimmed)) return trimmed;
    if (singleTargetPlaceId) return singleTargetPlaceId;
    const lower = trimmed.toLowerCase();
    const matched = contractTargets.find((t) => {
      const label = (t.label ?? '').toLowerCase();
      return label && (label.includes(lower) || lower.includes(label));
    });
    return matched ? matched.targetId : trimmed;
  };
  const deliveries = extractPlaceDeliveries(contractResult?.data ?? null).map((d) => ({
    ...d,
    placeId: resolveDeliveryPlaceId(d.placeId),
  }));
  const deliveryByPlace = new Map(deliveries.map((d) => [d.placeId, d]));

  // 按 targetId 补充未显式写进 delivery.media 的已通过 high_res_image / geo_point / captioned_video 证据包条目
  const targetPlaceIds = new Set<string>([
    ...deliveries.map((d) => d.placeId),
    ...contractTargets.map((t) => t.targetId),
    ...manifest.items.map((it) => it.targetId).filter((x): x is string => Boolean(x)),
  ]);

  // 1) 在事务外流式读取 Evidence Pack 本机图片并标准化 + 计算 sha256
  type StagedPhoto = {
    placeId: string | null;
    packItem: EvidencePackItem;
    sourceSha256: string;
    bytes: Uint8Array;
    mime: string;
    width: number | null;
    height: number | null;
    caption: string;
    angle?: string;
    lighting?: string;
    architectureNotes?: string;
    role?: string;
    belongsConfidence: number;
  };
  const stagedPhotos: StagedPhoto[] = [];
  const consumedItemIds = new Set<string>();
  const videoCandidates: { placeId: string; url: string; title?: string; evidenceId: string }[] = [];
  const warnings: string[] = [];

  const stageImageItem = async (
    packItem: EvidencePackItem,
    placeId: string | null,
    meta: {
      caption?: string;
      angle?: string;
      lighting?: string;
      architectureNotes?: string;
      role?: string;
      belongsConfidence?: number;
    },
  ) => {
    if (consumedItemIds.has(packItem.itemId)) return;
    if (packItem.kind !== 'high_res_image') return;
    consumedItemIds.add(packItem.itemId);
    try {
      const opened = await packReader.openPackItem(
        { account: input.account, runId: view.runId!, version },
        packItem.itemId,
      );
      const rawBuf = await readStreamToBuffer(opened.body);
      const rawSha = opened.sha256 || createHash('sha256').update(rawBuf).digest('hex');
      let bytes: Uint8Array = rawBuf;
      let mime = opened.mime || packItem.mime || 'image/jpeg';
      let width = typeof packItem.measurements?.width === 'number' ? packItem.measurements.width : null;
      let height = typeof packItem.measurements?.height === 'number' ? packItem.measurements.height : null;
      try {
        const norm = await normalizePhotoToJpeg(rawBuf);
        bytes = norm.jpeg;
        mime = 'image/jpeg';
        width = norm.width;
        height = norm.height;
      } catch {
        // 原始图像已是有效字节流（例如测试用极小图或保留原格式）时直接落盘
      }
      stagedPhotos.push({
        placeId,
        packItem,
        sourceSha256: rawSha,
        bytes,
        mime,
        width,
        height,
        caption: (meta.caption || packItem.tag || '群研实景参考图').trim(),
        ...(meta.angle ? { angle: meta.angle } : meta.role ? { angle: meta.role } : {}),
        ...(meta.lighting ? { lighting: meta.lighting } : {}),
        ...(meta.architectureNotes ? { architectureNotes: meta.architectureNotes } : {}),
        ...(meta.role ? { role: meta.role } : packItem.tag ? { role: packItem.tag } : {}),
        belongsConfidence: typeof meta.belongsConfidence === 'number' ? meta.belongsConfidence : 0.85,
      });
    } catch (error) {
      warnings.push(`证据包条目 ${packItem.itemId.slice(0, 12)} 读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const curatedImagePlaces = new Set<string>();
  for (const delivery of deliveries) {
    for (const m of delivery.media ?? []) {
      const packItem = findPackItemForMedia(manifest, m);
      if (!packItem) continue;
      if (packItem.kind === 'high_res_image') {
        const beforeCount = stagedPhotos.length;
        await stageImageItem(packItem, delivery.placeId, {
          ...(m.caption !== undefined ? { caption: m.caption } : {}),
          ...(m.angle !== undefined ? { angle: m.angle } : {}),
          ...(m.lighting !== undefined ? { lighting: m.lighting } : {}),
          ...(m.architectureNotes !== undefined ? { architectureNotes: m.architectureNotes } : {}),
          ...(m.role !== undefined ? { role: m.role } : {}),
          ...(m.belongsConfidence !== undefined ? { belongsConfidence: m.belongsConfidence } : {}),
        });
        if (stagedPhotos.length > beforeCount) curatedImagePlaces.add(delivery.placeId);
      } else if (packItem.kind === 'captioned_video') {
        const url = packItem.finalUrl ?? packItem.sourceUrl;
        if (url && !videoCandidates.some((v) => v.url === url)) {
          videoCandidates.push({
            placeId: delivery.placeId,
            url,
            ...(m.caption ? { title: m.caption } : {}),
            evidenceId: packItem.evidenceId ?? packItem.itemId,
          });
        }
      }
    }
  }

  // 兜底消费 Evidence Pack 中已过探针、但未在 delivery.media 显式列举的 high_res_image / captioned_video
  // 注意：若该地点已从 delivery.media 导入了经 Lead+Critic 精筛的媒体，不再把未入选的候选图盲目塞入该地点，避免串厅污染。
  for (const packItem of manifest.items) {
    const fallbackPlaceId = packItem.targetId ?? singleTargetPlaceId;
    if (
      packItem.kind === 'high_res_image' &&
      !consumedItemIds.has(packItem.itemId) &&
      (!fallbackPlaceId || !curatedImagePlaces.has(fallbackPlaceId))
    ) {
      await stageImageItem(packItem, fallbackPlaceId, {
        caption: packItem.tag === 'floorplan' ? '官方平面导览图' : '群研实景参考图',
        role: packItem.tag ?? 'clean_photo',
        belongsConfidence: fallbackPlaceId ? 0.8 : 0.4,
      });
    } else if (packItem.kind === 'captioned_video' && fallbackPlaceId) {
      const url = packItem.finalUrl ?? packItem.sourceUrl;
      if (url && !videoCandidates.some((v) => v.url === url)) {
        videoCandidates.push({
          placeId: fallbackPlaceId,
          url,
          evidenceId: packItem.evidenceId ?? packItem.itemId,
        });
      }
    }
  }

  // 2) 可选接力下载验证过的视频 URL 并抽帧（底座按 54a §5 不下原视频流，创作台用 download.ts / scout/media.ts 接力）
  type StagedVideoFrame = {
    placeId: string;
    sourceUrl: string;
    evidenceId: string;
    title: string;
    bytes: Uint8Array;
    width: number;
    height: number;
    sourceSha256: string;
    frameIndex: number;
  };
  const stagedVideoFrames: StagedVideoFrame[] = [];
  const videoUrlsPending: string[] = [];
  let videosRelayed = 0;

  for (const vc of videoCandidates) {
    if (!input.relayVideos || (!deps.download && !deps.downloadFn)) {
      videoUrlsPending.push(vc.url);
      continue;
    }
    try {
      const dl = deps.downloadFn ?? downloadVideo;
      const downloaded = await dl(deps.download ?? {}, vc.url);
      try {
        const frames = await extractVideoKeyframes(downloaded.path, {
          ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}),
          maxFrames: 8,
        });
        videosRelayed += 1;
        for (const frame of frames) {
          stagedVideoFrames.push({
            placeId: vc.placeId,
            sourceUrl: vc.url,
            evidenceId: vc.evidenceId,
            title: vc.title || downloaded.title || '群研实景视频抽帧',
            bytes: frame.jpeg,
            width: frame.width,
            height: frame.height,
            sourceSha256: createHash('sha256').update(frame.jpeg).digest('hex'),
            frameIndex: frame.index,
          });
        }
      } finally {
        await downloaded.cleanup().catch(() => undefined);
      }
    } catch (error) {
      videoUrlsPending.push(vc.url);
      warnings.push(`视频接力下载失败（${vc.url}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 3) 短事务按 sha256 去重写入 creative_image_file 并回写 Entity.place.refs / room / geo
  const writeResult = await deps.db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const nextDoc = structuredClone(state.document);
    const placeMap = new Map<string, Entity>();
    for (const entity of nextDoc.entities) {
      if (entity.kind === 'place') placeMap.set(entity.id, entity);
    }

    const existingFileIds = new Set<string>();
    const existingSha256 = new Set<string>();
    const recordExisting = (refs: PlaceRefMedia[] | undefined) => {
      for (const r of refs ?? []) {
        existingFileIds.add(r.fileId);
        if (r.sha256) existingSha256.add(r.sha256);
      }
    };
    for (const p of placeMap.values()) recordExisting(p.place?.refs);
    recordExisting(nextDoc.unmatchedPlaceRefs);

    let imagesImported = 0;
    let imagesDeduplicated = 0;
    let unmatchedImported = 0;
    const placesUpdated = new Set<string>();
    const roomsUpdated: string[] = [];
    const geosUpdated: string[] = [];

    for (const staged of stagedPhotos) {
      const normalizedFileId = createHash('sha256').update(staged.bytes).digest('hex').slice(0, 40);
      if (existingSha256.has(staged.sourceSha256) || existingFileIds.has(normalizedFileId)) {
        imagesDeduplicated += 1;
        continue;
      }
      const saved = await saveImage(client, {
        account: input.account,
        dossier: input.dossier,
        bytes: staged.bytes,
        mime: staged.mime,
        width: staged.width,
        height: staged.height,
      });
      existingFileIds.add(saved.fileId);
      existingSha256.add(staged.sourceSha256);

      const ref: PlaceRefMedia = {
        id: `ref_${randomUUID().slice(0, 12)}`,
        fileId: saved.fileId,
        url: saved.url,
        kind: 'photo',
        source: 'scout',
        ...(staged.packItem.finalUrl ?? staged.packItem.sourceUrl
          ? { sourceUrl: staged.packItem.finalUrl ?? staged.packItem.sourceUrl ?? undefined }
          : {}),
        caption: staged.caption,
        ...(staged.angle ? { angle: staged.angle } : {}),
        ...(staged.lighting ? { lighting: staged.lighting } : {}),
        ...(staged.architectureNotes ? { architectureNotes: staged.architectureNotes } : {}),
        ...(staged.width ? { width: staged.width } : {}),
        ...(staged.height ? { height: staged.height } : {}),
        sha256: staged.sourceSha256,
        evidenceId: staged.packItem.evidenceId ?? staged.packItem.itemId,
        ...(staged.role ? { role: staged.role } : {}),
        createdAt: new Date().toISOString(),
      };

      const targetPlace = staged.placeId && staged.belongsConfidence >= 0.55 ? placeMap.get(staged.placeId) : null;
      if (targetPlace?.place) {
        targetPlace.place.refs = [...(targetPlace.place.refs ?? []), ref];
        placesUpdated.add(targetPlace.id);
        imagesImported += 1;
      } else {
        nextDoc.unmatchedPlaceRefs = [...(nextDoc.unmatchedPlaceRefs ?? []), ref];
        unmatchedImported += 1;
      }
    }

    for (const vf of stagedVideoFrames) {
      const fid = createHash('sha256').update(vf.bytes).digest('hex').slice(0, 40);
      if (existingSha256.has(vf.sourceSha256) || existingFileIds.has(fid)) {
        imagesDeduplicated += 1;
        continue;
      }
      const saved = await saveImage(client, {
        account: input.account,
        dossier: input.dossier,
        bytes: vf.bytes,
        mime: 'image/jpeg',
        width: vf.width,
        height: vf.height,
      });
      existingFileIds.add(saved.fileId);
      existingSha256.add(vf.sourceSha256);

      const ref: PlaceRefMedia = {
        id: `ref_${randomUUID().slice(0, 12)}`,
        fileId: saved.fileId,
        url: saved.url,
        kind: 'video_frame',
        source: 'video_url',
        sourceUrl: vf.sourceUrl,
        title: vf.title,
        caption: `${vf.title} · 关键帧 #${vf.frameIndex + 1}`,
        role: 'walkthrough_video',
        width: vf.width,
        height: vf.height,
        sha256: vf.sourceSha256,
        evidenceId: vf.evidenceId,
        createdAt: new Date().toISOString(),
      };
      const targetPlace = placeMap.get(vf.placeId);
      if (targetPlace?.place) {
        targetPlace.place.refs = [...(targetPlace.place.refs ?? []), ref];
        placesUpdated.add(targetPlace.id);
        imagesImported += 1;
      } else {
        nextDoc.unmatchedPlaceRefs = [...(nextDoc.unmatchedPlaceRefs ?? []), ref];
        unmatchedImported += 1;
      }
    }

    // 回写每个目标地点的 geo 与 room（保留已有 blenderScene 不动）
    for (const pid of targetPlaceIds) {
      const entity = placeMap.get(pid);
      if (!entity?.place) continue;
      const delivery = deliveryByPlace.get(pid);

      // 1) geo：优先 delivery.geo，其次 Evidence Pack geo_point 探针测量值 wgs84
      let nextGeo: { lng: number; lat: number; precision: 'spot' | 'poi' | 'area'; headingDeg?: number } | null = null;
      if (delivery?.geo && isFiniteCoord(delivery.geo.lng, delivery.geo.lat)) {
        nextGeo = {
          lng: delivery.geo.lng,
          lat: delivery.geo.lat,
          precision: delivery.geo.precision ?? 'poi',
          ...(typeof delivery.geo.headingDeg === 'number' && Number.isFinite(delivery.geo.headingDeg)
            ? { headingDeg: delivery.geo.headingDeg }
            : {}),
        };
      } else {
        const geoPack = manifest.items.find(
          (it) => it.kind === 'geo_point' && (it.targetId === pid || targetPlaceIds.size === 1),
        );
        if (geoPack) {
          const parsed = geoFromPackItem(geoPack);
          if (parsed) nextGeo = parsed;
        }
      }
      if (nextGeo && (input.overwriteGeo || !entity.place.geo || entity.place.geoCertainty === 'unlocated')) {
        entity.place.geo = { type: 'Point', coordinates: [nextGeo.lng, nextGeo.lat] };
        entity.place.geoCertainty = nextGeo.precision === 'area' ? 'area' : 'exact';
        geosUpdated.push(entity.id);
        placesUpdated.add(entity.id);
      }

      // 2) room：从 delivery.scale 写入米制轮廓与层高（不覆盖已有手调房间，除非 overwriteRoom=true）
      const sc = delivery?.scale;
      if (
        sc &&
        sc.confidence !== 'unknown' &&
        typeof sc.spanXM === 'number' &&
        typeof sc.spanZM === 'number' &&
        typeof sc.ceilingHM === 'number' &&
        Number.isFinite(sc.spanXM) &&
        Number.isFinite(sc.spanZM) &&
        Number.isFinite(sc.ceilingHM) &&
        sc.spanXM >= 1 &&
        sc.spanZM >= 1 &&
        sc.ceilingHM >= 1.8 &&
        (input.overwriteRoom || !entity.place.room)
      ) {
        const hx = Number((sc.spanXM / 2).toFixed(2));
        const hz = Number((sc.spanZM / 2).toFixed(2));
        entity.place.room = {
          outline: [
            [-hx, -hz],
            [hx, -hz],
            [hx, hz],
            [-hx, hz],
          ],
          height: Number(sc.ceilingHM.toFixed(2)),
          origin: nextGeo ? [nextGeo.lng, nextGeo.lat] : entity.place.room?.origin ?? null,
          heading: nextGeo?.headingDeg ?? entity.place.room?.heading ?? 0,
        };
        roomsUpdated.push(entity.id);
        placesUpdated.add(entity.id);
      }
    }

    const nextRevision = state.revision + 1;
    await client.query(
      'update creative_world set document=$1, revision=$2, updated_at=now() where account_id=$3 and dossier_id=$4',
      [JSON.stringify(nextDoc), nextRevision, input.account, input.dossier],
    );
    await appendEvents(client, { account: input.account, dossier: input.dossier }, [
      { type: 'creative.world', data: { revision: nextRevision, kind: 'swarm_place_scout_apply', delegationId: input.delegationId } },
    ]);

    return {
      revision: nextRevision,
      placesUpdated: [...placesUpdated],
      imagesImported,
      imagesDeduplicated,
      unmatchedImported,
      roomsUpdated,
      geosUpdated,
    };
  });

  if (view.state === 'completed') {
    await decideDelegation(
      deps.db,
      input.account,
      input.delegationId,
      { decision: 'adopt' },
      async (client, acct, dossierId, text) => {
        await noteToDossier(client, acct, dossierId, text);
      },
    ).catch(() => undefined);
  }

  return {
    delegationId: input.delegationId,
    runId: view.runId,
    version,
    scenario: 'creative.place_scout',
    ...writeResult,
    videosRelayed,
    videoUrlsPending,
    warnings,
  };
}

type LoreDeliveryItem = {
  targetId: string;
  visualSpec?: {
    summary: string;
    costumeOrPropDetails: string[];
    forbiddenAnachronisms: string[];
    refEvidenceIds: string[];
  };
  auditFindings?: {
    claim: string;
    verdict: 'verified' | 'inaccurate' | 'unverifiable';
    correction?: string;
    reason: string;
  }[];
};

function extractLoreDeliveries(data: SwarmJson | null): LoreDeliveryItem[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const obj = data as Record<string, unknown>;
  if (Array.isArray(obj.items)) {
    return obj.items.filter(
      (entry): entry is LoreDeliveryItem =>
        Boolean(entry) && typeof entry === 'object' && typeof (entry as { targetId?: unknown }).targetId === 'string',
    );
  }
  if (typeof obj.targetId === 'string') return [obj as unknown as LoreDeliveryItem];
  return [];
}

export type ApplyLoreResearchResult = {
  delegationId: string;
  runId: string;
  version: number;
  scenario: 'creative.lore_research';
  revision: number;
  items: Array<
    LoreDeliveryItem & {
      importedImageUrls: string[];
      bindings: ContractResult['bindings'];
    }
  >;
  looksUpdated: string[];
  imagesImported: number;
  imagesDeduplicated: number;
};

/**
 * 消费 `creative.lore_research` 的 `ContractResult.data` + `bindings` + Evidence Pack 本机图片流：
 * - 将引用的高分辨率考据参考图按 sha256 去重写入 creative_image_file；
 * - 可选把 visualSpec.summary 补入人物空缺的 person.look（不覆盖作者已手写的外貌）；
 * - 完整返回 auditFindings 与 bindings 溯源供创作台展示/核验。
 */
export async function applyLoreResearchDelegation(
  deps: CreativeSwarmDeps,
  input: {
    account: string;
    dossier: string;
    delegationId: string;
    applyLook?: boolean;
    version?: number;
  },
): Promise<ApplyLoreResearchResult> {
  const packReader = deps.evidencePack ?? DEFAULT_EVIDENCE_PACK_READER;
  const view = await getDelegation(deps.db, input.account, input.delegationId);
  if (view.fromBench !== 'creative' || view.fromDossierId !== input.dossier) {
    throw new ApiFailure('DELEGATION_MISMATCH', 404, '这条群研委托不属于当前创作档案。');
  }
  if (!view.runId) {
    throw new ApiFailure('DELEGATION_NOT_RUNNING', 409, '这条群研委托尚未启动。');
  }
  const snap = await deps.swarm.snapshot(input.account, view.runId, { readOnly: true });
  const contractResult = snap.contractResult ?? null;
  const version = input.version ?? contractResult?.version ?? 1;
  const archiveState = await packReader.getArchiveState(input.account, view.runId, version);
  if (archiveState !== 'published') {
    throw new ApiFailure('PACK_NOT_READY', 409, `群研证据包尚未发布（当前状态：${archiveState ?? '未生成'}）。`);
  }
  const manifest = await packReader.readManifest({ account: input.account, runId: view.runId, version });
  const deliveries = extractLoreDeliveries(contractResult?.data ?? null);
  const allBindings = contractResult?.bindings ?? [];

  // 流式读取与目标关联的 Evidence Pack 图片
  const stagedByTarget = new Map<
    string,
    { sha256: string; bytes: Uint8Array; mime: string; width: number | null; height: number | null }[]
  >();
  const seenItemIds = new Set<string>();
  const loadPackImage = async (targetId: string, item: EvidencePackItem) => {
    if (item.kind !== 'high_res_image' || seenItemIds.has(item.itemId)) return;
    seenItemIds.add(item.itemId);
    const opened = await packReader.openPackItem({ account: input.account, runId: view.runId!, version }, item.itemId);
    const rawBuf = await readStreamToBuffer(opened.body);
    const rawSha = opened.sha256 || createHash('sha256').update(rawBuf).digest('hex');
    let bytes: Uint8Array = rawBuf;
    let mime = opened.mime || item.mime || 'image/jpeg';
    let width = typeof item.measurements?.width === 'number' ? item.measurements.width : null;
    let height = typeof item.measurements?.height === 'number' ? item.measurements.height : null;
    try {
      const norm = await normalizePhotoToJpeg(rawBuf);
      bytes = norm.jpeg;
      mime = 'image/jpeg';
      width = norm.width;
      height = norm.height;
    } catch {
      // 保留原始已校验字节
    }
    const bucket = stagedByTarget.get(targetId) ?? [];
    bucket.push({ sha256: rawSha, bytes, mime, width, height });
    stagedByTarget.set(targetId, bucket);
  };

  for (const item of deliveries) {
    for (const evId of item.visualSpec?.refEvidenceIds ?? []) {
      const found = findPackItemForMedia(manifest, { evidenceId: evId });
      if (found) await loadPackImage(item.targetId, found).catch(() => undefined);
    }
    for (const packItem of manifest.items) {
      if (packItem.targetId === item.targetId && packItem.kind === 'high_res_image') {
        await loadPackImage(item.targetId, packItem).catch(() => undefined);
      }
    }
  }

  const outcome = await deps.db.withAccount(input.account, async (client) => {
    const state = await loadWorld(client, input.account, input.dossier, { lock: true });
    const nextDoc = structuredClone(state.document);
    const seenSha = new Set<string>();
    const looksUpdated: string[] = [];
    let imagesImported = 0;
    let imagesDeduplicated = 0;

    const enrichedItems: ApplyLoreResearchResult['items'] = [];
    for (const item of deliveries) {
      const urls: string[] = [];
      for (const photo of stagedByTarget.get(item.targetId) ?? []) {
        if (seenSha.has(photo.sha256)) {
          imagesDeduplicated += 1;
          continue;
        }
        seenSha.add(photo.sha256);
        const saved = await saveImage(client, {
          account: input.account,
          dossier: input.dossier,
          bytes: photo.bytes,
          mime: photo.mime,
          width: photo.width,
          height: photo.height,
        });
        urls.push(saved.url);
        imagesImported += 1;
      }

      if (input.applyLook && item.visualSpec?.summary) {
        const person = nextDoc.entities.find((e) => e.id === item.targetId && e.kind === 'person');
        if (person) {
          person.person = person.person ?? {};
          if (!person.person.look?.trim()) {
            const details = item.visualSpec.costumeOrPropDetails?.length
              ? `；细节：${item.visualSpec.costumeOrPropDetails.join('、')}`
              : '';
            person.person.look = `${item.visualSpec.summary.trim()}${details}`;
            looksUpdated.push(person.id);
          }
        }
      }

      enrichedItems.push({
        ...item,
        importedImageUrls: urls,
        bindings: allBindings.filter((b) => b.targetId === item.targetId || b.targetId === null),
      });
    }

    let nextRevision = state.revision;
    if (looksUpdated.length > 0) {
      nextRevision = state.revision + 1;
      await client.query(
        'update creative_world set document=$1, revision=$2, updated_at=now() where account_id=$3 and dossier_id=$4',
        [JSON.stringify(nextDoc), nextRevision, input.account, input.dossier],
      );
      await appendEvents(client, { account: input.account, dossier: input.dossier }, [
        { type: 'creative.world', data: { revision: nextRevision, kind: 'swarm_lore_apply', delegationId: input.delegationId } },
      ]);
    }
    return { revision: nextRevision, items: enrichedItems, looksUpdated, imagesImported, imagesDeduplicated };
  });

  if (view.state === 'completed') {
    await decideDelegation(
      deps.db,
      input.account,
      input.delegationId,
      { decision: 'adopt' },
      async (client, acct, dossierId, text) => {
        await noteToDossier(client, acct, dossierId, text);
      },
    ).catch(() => undefined);
  }

  return {
    delegationId: input.delegationId,
    runId: view.runId,
    version,
    scenario: 'creative.lore_research',
    ...outcome,
  };
}

/**
 * 创作台通用定制契约群研（create_contract）：
 * 当诉求超出 place_scout / lore_research 预设模板时，按自然语言诉求现场立专属 SwarmContract v2 并直跑。
 */
export async function startCreativeCustomResearchSwarm(
  deps: CreativeSwarmDeps,
  input: {
    account: string;
    dossier: string;
    objective: string;
    mode?: 'discovery' | 'audit' | 'supplement';
    expectedOutput?: string;
    assetKinds?: SwarmAssetKind[];
    maxCny?: number;
    minutes?: number;
    rounds?: number;
    idempotencyKey?: string;
  },
): Promise<{
  delegationId: string;
  researchDossierId: string;
  runId: string;
  mode: 'discovery' | 'audit' | 'supplement';
  contractSource: 'magpie' | 'deterministic';
  contract: SwarmContract;
}> {
  const objective = input.objective.trim();
  if (!objective) {
    throw new ApiFailure('OBJECTIVE_REQUIRED', 400, '定制群研必须提供调研目标（objective）。');
  }
  const worldState = await deps.db.withAccountSnapshot(input.account, (client) =>
    loadWorld(client, input.account, input.dossier),
  );
  const worldTitle = worldState.document.title || '创作项目';
  const fullObjective = `[创作项目：${worldTitle}] ${objective}`;
  const mode = input.mode ?? 'discovery';
  const drafted = await draftSwarmContract({
    objective: fullObjective,
    mode,
    interactionPolicy: 'autonomous',
    ...(input.expectedOutput?.trim() ? { expectedOutput: input.expectedOutput.trim() } : {}),
    ...(input.assetKinds?.length ? { assetKinds: input.assetKinds } : {}),
    budget: {
      rounds: Math.max(1, Math.min(8, Math.round(input.rounds ?? (mode === 'discovery' ? 5 : 3)))),
      minutes: Math.max(5, Math.min(60, Math.round(input.minutes ?? (mode === 'discovery' ? 40 : 20)))),
      maxConcurrent: mode === 'discovery' ? 4 : 3,
      maxCny: Math.max(1, Math.min(50, Number(input.maxCny ?? 15))),
    },
  });
  const contract = drafted.contract;
  const rawKey = (
    input.idempotencyKey?.trim() ||
    `creative:custom:${input.dossier}:${Date.now()}`
  )
    .replace(/[^-A-Za-z0-9_.:]/g, '_')
    .slice(0, 180);

  const dispatched = await dispatchDelegation(
    deps.db,
    input.account,
    {
      fromBench: 'creative',
      fromDossierId: input.dossier,
      question: contract.question,
      background: `创作项目「${worldTitle}」定制群研契约（${drafted.source}）`,
      materials: [],
      contract,
      idempotencyKey: rawKey,
    },
    {
      createDossier: async (client, acct, dossierInput) => {
        const dossier = await createDossier(client, acct, dossierInput, 'agent');
        return { id: String(dossier.id) };
      },
      createRun: async (client, acct, runInput) => {
        const created = await deps.swarm.createRun(
          client,
          acct,
          runInput.dossierId,
          runInput.question,
          {
            contract: runInput.contract ?? contract,
            autoPlan: true,
            enqueueStart: false,
            requireFresh: runInput.requireFresh,
            blueprintRoutes: runInput.blueprintRoutes,
          },
        );
        return { runId: created.runId };
      },
    },
  );
  await deps.driver?.tick?.().catch(() => undefined);
  return {
    delegationId: dispatched.delegationId,
    researchDossierId: dispatched.researchDossierId,
    runId: dispatched.runId,
    mode,
    contractSource: drafted.source,
    contract,
  };
}

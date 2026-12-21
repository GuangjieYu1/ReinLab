/**
 * 48：解语花（role='companion'）的零费直存工具。
 *
 * 和 46 号 save_world 一样，一次调用一个事务、一批 creative_op、一个撤销回执；
 * 区别是这里直接写作品正文（save_novel）和白模/镜头（save_stage），不再交提议。
 * 前后像挂在 creative_op.detail.undo 上，统一 undo 按 opIds / turn token 逆序回滚。
 */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type {
  BoardRef,
  CreativeOp,
  Scene,
  Shot,
  StageMeta,
  V3,
  WaypointInput,
  Whitebox,
  WhiteboxPrim,
  WorldSaveReceipt,
} from '@reinlab/contracts';
import { planWalkablePath, sanitizeCastPath } from './stage-nav';
import { ApiFailure } from '../api/errors';
import { appendEvents } from './events';
import { buildLegs } from './routing';
import { runCheck } from './check';
import { loadWorld, saveCheck } from './service';
import { applyOps, currentWhitebox } from './world';
import { insideRoom } from './whitebox-layout';
import { emptyWork, wordsOf, type WorkDocument } from './work';
import type { NovelUndoSnapshot, StageUndoSnapshot } from './undo';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CompanionSaveContext = {
  workId?: string | null;
  sceneId?: string | null;
  placeId?: string | null;
  face?: string | null;
  shotId?: string | null;
  entityId?: string | null;
  assetId?: string | null;
  autonomyMode?: string | null;
};

export type CompanionSaveMeta = {
  runId: string;
  turn?: number;
  baseRevision?: number;
  context?: CompanionSaveContext;
  /** 同一轮所有落盘共用一个 turn token：前端只管点一次「撤销」。 */
  undoToken: string;
};

export type CompanionSaveResult = {
  receipt: WorldSaveReceipt;
  text: string;
  refs: BoardRef[];
  step: string;
};

/** 一轮一个撤销 token：多个工具各写各的记录，但共用它，撤销时一起倒。 */
export function companionTurnToken(runId: string, turn: number | undefined): string {
  return `turn:${runId}:${turn ?? 0}`;
}

/** 同一轮多次落盘：合并 opIds 与摘要，revision 取最新一条。 */
export function mergeWorldSave(
  previous: WorldSaveReceipt | undefined,
  next: WorldSaveReceipt | undefined,
): WorldSaveReceipt | undefined {
  if (!next) return previous;
  if (!previous) return next;
  const summaries = [...previous.summary.split('；'), ...next.summary.split('；')]
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item, index, list) => list.indexOf(item) === index);
  const summary = summaries.join('；');
  const opIds = [...new Set([...(previous.opIds ?? []), ...(next.opIds ?? [])])];
  return {
    summary: summary.length > 300 ? `${summary.slice(0, 298)}…` : summary,
    revision: next.revision,
    undoToken: next.undoToken ?? previous.undoToken,
    ...(opIds.length ? { opIds } : {}),
    ...(next.undone || previous.undone ? { undone: true } : {}),
  };
}

type WorkRow = { work_id: string; revision: number; document: WorkDocument };

async function latestWorldVersion(client: pg.PoolClient, account: string, dossier: string): Promise<number> {
  const row = (
    await client.query<{ n: string | null }>(
      'select max(n)::text n from creative_version where account_id=$1 and dossier_id=$2',
      [account, dossier],
    )
  ).rows[0];
  return Number(row?.n ?? 0);
}

async function readWorks(client: pg.PoolClient, account: string, dossier: string): Promise<WorkRow[]> {
  return (
    await client.query<WorkRow>(
      'select work_id, revision, document from creative_work where account_id=$1 and dossier_id=$2 order by created_at',
      [account, dossier],
    )
  ).rows;
}

async function readWork(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  workId: string,
  options: { lock?: boolean } = {},
): Promise<WorkRow | null> {
  if (!UUID.test(workId)) return null;
  return (
    await client.query<WorkRow>(
      `select work_id, revision, document from creative_work
        where account_id=$1 and dossier_id=$2 and work_id=$3${options.lock ? ' for update' : ''}`,
      [account, dossier, workId],
    )
  ).rows[0] ?? null;
}

async function createNovelWork(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  title: string,
): Promise<WorkRow> {
  const document = emptyWork({
    kind: 'novel',
    title: title || '未命名作品',
    baseVersion: await latestWorldVersion(client, account, dossier),
  });
  await client.query(
    `insert into creative_work(account_id,dossier_id,work_id,revision,document)
     values($1,$2,$3,1,$4::jsonb)`,
    [account, dossier, document.id, JSON.stringify(document)],
  );
  return { work_id: document.id, revision: 1, document };
}

/** 无作品 id 时：按标题找；找不到就新建（PRD 48 §3.3）。 */
async function resolveNovelWork(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  input: { workId?: string; workTitle?: string },
  context: CompanionSaveContext,
): Promise<{ row: WorkRow; created: boolean }> {
  // 显式给了 workTitle 且没给 workId 时按标题找/建，不被旧画布的 context.workId 劫持。
  const wanted = text(input.workId) || (!text(input.workTitle) ? text(context.workId) : '');
  if (wanted) {
    const row = await readWork(client, account, dossier, wanted, { lock: true });
    if (!row) throw new ApiFailure('WORK_NOT_FOUND', 404, '找不到这部作品。');
    return { row, created: false };
  }
  const works = await readWorks(client, account, dossier);
  const title = text(input.workTitle);
  if (title) {
    const matched = works.find((row) => row.document.title.trim().toLowerCase() === title.toLowerCase());
    if (matched) {
      const row = await readWork(client, account, dossier, matched.work_id, { lock: true });
      return { row: row ?? matched, created: false };
    }
    return { row: await createNovelWork(client, account, dossier, title), created: true };
  }
  if (works.length === 1) {
    const row = await readWork(client, account, dossier, works[0]!.work_id, { lock: true });
    return { row: row ?? works[0]!, created: false };
  }
  if (works.length > 1)
    throw new ApiFailure(
      'WORK_AMBIGUOUS',
      422,
      `这个档案里有 ${works.length} 部作品，请说清是哪一部（workId 或 workTitle）。`,
    );
  return { row: await createNovelWork(client, account, dossier, '未命名作品'), created: true };
}

type ChapterRow = WorkDocument['chapters'][number];

function findChapter(document: WorkDocument, id: string): ChapterRow | undefined {
  return document.chapters.find((chapter) => chapter.id === id);
}

function findScene(document: WorkDocument, sceneId: string): { chapter: ChapterRow; scene: Scene } | null {
  for (const chapter of document.chapters) {
    const scene = chapter.scenes.find((item) => item.id === sceneId);
    if (scene) return { chapter, scene };
  }
  return null;
}

const placeOf = <T extends { id: string; kind: string; name: string; aliases?: string[] }>(
  document: { entities: T[] },
  raw: string,
): T => {
  const matches = document.entities.filter(
    (entity) => entity.kind === 'place' && (entity.name === raw || (entity.aliases ?? []).includes(raw)),
  );
  if (!matches.length) throw new ApiFailure('PLACE_NOT_FOUND', 404, `找不到地点「${raw}」。`);
  if (matches.length > 1)
    throw new ApiFailure('PLACE_AMBIGUOUS', 422, `地点「${raw}」对上了 ${matches.length} 个，请用 placeId。`);
  return matches[0]!;
};

function textMode(input: { mode?: string; text?: unknown; find?: unknown; replace?: unknown }, before: string) {
  const mode = (['replace', 'append', 'patch'].includes(String(input.mode)) ? String(input.mode) : 'replace') as
    | 'replace'
    | 'append'
    | 'patch';
  if (mode === 'patch') {
    const find = typeof input.find === 'string' ? input.find : '';
    const replacement = typeof input.replace === 'string' ? input.replace : null;
    if (!find) throw new ApiFailure('SAVE_NOVEL_INVALID', 400, 'patch 模式要给 find（要改的原句）。');
    if (replacement === null) throw new ApiFailure('SAVE_NOVEL_INVALID', 400, 'patch 模式要给 replace（改后的文字）。');
    if (!before.includes(find))
      throw new ApiFailure('SAVE_NOVEL_STALE', 409, '正文里已经找不到这段原句了（可能刚被改过），这次没有写入。');
    return { mode, next: before.replace(find, replacement) };
  }
  if (typeof input.text !== 'string')
    throw new ApiFailure('SAVE_NOVEL_INVALID', 400, `${mode} 模式要给 text（正文）。`);
  if (mode === 'append') {
    const glue = before.trim() ? '\n\n' : '';
    return { mode, next: `${before}${glue}${input.text}` };
  }
  return { mode, next: input.text };
}

export type SaveNovelInput = {
  workId?: unknown;
  workTitle?: unknown;
  chapterId?: unknown;
  chapterTitle?: unknown;
  sceneId?: unknown;
  sceneTitle?: unknown;
  placeName?: unknown;
  mode?: unknown;
  text?: unknown;
  find?: unknown;
  replace?: unknown;
};

/** save_novel：自动建作品/章/场 → 写正文 → 记撤销快照 → 发 creative.op / creative.text。 */
export async function saveNovel(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  raw: SaveNovelInput,
  meta: CompanionSaveMeta,
): Promise<CompanionSaveResult> {
  const explicitScope = Boolean(text(raw.sceneTitle) || text(raw.chapterId) || text(raw.chapterTitle) || text(raw.workTitle));
  const input = {
    workId: text(raw.workId),
    workTitle: text(raw.workTitle),
    chapterId: text(raw.chapterId),
    chapterTitle: text(raw.chapterTitle),
    sceneId: text(raw.sceneId) || (!explicitScope ? text(meta.context?.sceneId) : ''),
    sceneTitle: text(raw.sceneTitle),
    placeName: text(raw.placeName),
    mode: text(raw.mode),
    text: raw.text,
    find: raw.find,
    replace: raw.replace,
  };
  const worldState = await loadWorld(client, account, dossier);
  const { row, created: workCreated } = await resolveNovelWork(
    client,
    account,
    dossier,
    input,
    meta.context ?? {},
  );
  const document = clone(row.document);

  // 先按 sceneId 定位已有章场，避免已选场次且未传 chapterId 时白建幽灵空章。
  let chapter: ChapterRow | undefined;
  let scene: Scene | undefined;
  if (input.sceneId) {
    const found = findScene(document, input.sceneId);
    if (!found) {
      if (text(raw.sceneId)) throw new ApiFailure('SCENE_NOT_FOUND', 404, '这一场已经不在了。');
    } else {
      chapter = found.chapter;
      scene = found.scene;
    }
  }
  if (!chapter) {
    if (input.chapterId) {
      chapter = findChapter(document, input.chapterId);
      if (!chapter) throw new ApiFailure('CHAPTER_NOT_FOUND', 404, '这一章已经不在了。');
    } else if (input.chapterTitle) {
      chapter = document.chapters.find((item) => item.title.trim() === input.chapterTitle);
    }
  }
  const chapterIndex = chapter ? document.chapters.indexOf(chapter) : document.chapters.length;
  if (!chapter) {
    const no = document.chapters.length + 1;
    chapter = {
      id: randomUUID(),
      no,
      title: input.chapterTitle || `第 ${no} 章`,
      scenes: [],
    };
    document.chapters.push(chapter);
  }
  if (!scene && input.sceneTitle) {
    scene = chapter.scenes.find((item) => item.title.trim() === input.sceneTitle);
  }
  const sceneIndex = scene ? chapter.scenes.indexOf(scene) : chapter.scenes.length;
  if (!scene) {
    scene = {
      id: randomUUID(),
      title: input.sceneTitle || '第一场',
      goal: '',
      eventIds: [],
      text: '',
      textVersion: 0,
      words: 0,
      targetWords: null,
      state: 'empty',
      marks: [],
    };
    chapter.scenes.push(scene);
  }

  const before: Scene = clone(scene);
  const sceneExisted = Boolean(
    row.document.chapters.some((item) =>
      item.scenes.some((candidate) => candidate.id === (before?.id ?? '')),
    ),
  );
  const chapterExisted = row.document.chapters.some((item) => item.id === chapter!.id);
  let placeId: string | null | undefined;
  if (input.placeName) placeId = placeOf(worldState.document, input.placeName).id;

  const { mode, next: nextText } = textMode(
    { mode: input.mode, text: input.text, find: input.find, replace: input.replace },
    before.text,
  );
  const wordsBefore = before.words;
  scene.text = nextText;
  scene.textVersion = before.textVersion + 1;
  scene.words = wordsOf(nextText);
  scene.state = nextText.trim() ? 'written' : 'empty';
  scene.marks = [];
  if (placeId !== undefined) scene.placeId = placeId;
  const wordsAfter = scene.words;
  const revision = row.revision + 1;
  const now = new Date().toISOString();
  const opId = randomUUID();
  const modeLabel = mode === 'append' ? '续写' : mode === 'patch' ? '局部改写' : '整场写入';
  const summary = `《${document.title}》「${chapter.title} · ${scene.title}」${modeLabel}（${wordsBefore} → ${wordsAfter} 字）`;

  const undo: NovelUndoSnapshot = {
    undoKind: 'novel',
    token: meta.undoToken,
    turnToken: meta.undoToken,
    revision: worldState.revision,
    workRevision: revision,
    summary,
    at: now,
    opIds: [opId],
    runId: meta.runId,
    turn: meta.turn ?? null,
    workId: row.work_id,
    workExisted: !workCreated,
    workTitle: document.title,
    chapterId: chapter.id,
    chapterExisted,
    chapterIndex,
    chapterTitle: chapter.title,
    sceneId: scene.id,
    sceneExisted,
    sceneIndex,
    before: sceneExisted || chapterExisted ? clone(before) : null,
    after: { text: nextText, textVersion: scene.textVersion, words: wordsAfter },
  };
  const receipt: WorldSaveReceipt = {
    summary,
    revision: worldState.revision,
    undoToken: meta.undoToken,
    opIds: [opId],
  };

  await client.query(
    `update creative_work set revision=$4, document=$5::jsonb, updated_at=now()
      where account_id=$1 and dossier_id=$2 and work_id=$3`,
    [account, dossier, row.work_id, revision, JSON.stringify(document)],
  );
  await client.query(
    `insert into creative_op(account_id,dossier_id,revision,actor,op,summary,detail)
     values($1,$2,$3,'agent','text.set',$4,$5::jsonb)`,
    [
      account,
      dossier,
      worldState.revision,
      summary,
      JSON.stringify({
        op: 'text.set',
        opId,
        actor: 'agent',
        summary,
        result: { workId: row.work_id, sceneId: scene.id, textVersion: scene.textVersion },
        workId: row.work_id,
        sceneId: scene.id,
        undoKind: 'novel',
        undo,
        receipt,
        runId: meta.runId,
        ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
      }),
    ],
  );
  await appendEvents(client, { account, dossier }, [
    { type: 'creative.work', data: { workId: row.work_id, revision } },
    {
      type: 'creative.text',
      data: { workId: row.work_id, sceneId: scene.id, state: scene.state, textVersion: scene.textVersion },
    },
    {
      type: 'creative.op',
      data: {
        revision: worldState.revision,
        applied: [
          {
            op: 'text.set',
            opId,
            actor: 'agent',
            summary,
            result: { workId: row.work_id, sceneId: scene.id, textVersion: scene.textVersion },
          },
        ],
      },
    },
  ]);

  return {
    receipt,
    text: `已直接写进《${document.title}》「${chapter.title} · ${scene.title}」（${wordsBefore} → ${wordsAfter} 字，${modeLabel}）。作者可在回复下点「撤销」整轮撤回。`,
    refs: [{ kind: 'scene', workId: row.work_id, sceneId: scene.id }],
    step: `写入：${scene.title}`,
  };
}

export type SaveStageInput = {
  placeId?: unknown;
  placeName?: unknown;
  whitebox?: {
    clear?: boolean;
    add?: {
      kind?: string;
      label?: string;
      c?: unknown;
      s?: unknown;
      rotY?: number;
      color?: string;
      vaultModelId?: string | null;
    }[];
    update?: {
      id?: string;
      label?: string;
      c?: unknown;
      s?: unknown;
      rotY?: number;
      vaultModelId?: string | null;
    }[];
    remove?: string[];
  };
  workId?: unknown;
  sceneId?: unknown;
  shots?: {
    id?: string;
    n?: number;
    durationSec?: number;
    action?: string;
    camera?: {
      eye?: unknown;
      target?: unknown;
      end?: { eye?: unknown; target?: unknown } | null;
      fov?: number;
      vaultCameraId?: string | null;
      followEntityId?: string | null;
      followName?: string | null;
      followMode?: 'track' | 'look' | 'chase' | 'lead' | null;
      framing?: 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right' | null;
      damping?: number | null;
      dof?: boolean | null;
      fstop?: number | null;
    };
    cast?: {
      entityId?: string;
      name?: string;
      at?: unknown;
      to?: unknown;
      waypoints?: unknown;
      autoAvoid?: boolean;
      facing?: number;
      pose?: string;
      motionVaultId?: string | null;
    }[];
  }[];
};

const point3 = (value: unknown, field: string): V3 => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'number' && Number.isFinite(item)))
    throw new ApiFailure('SAVE_STAGE_INVALID', 400, `${field} 要是三个有限数字 [x, y, z]。`);
  const list = value.map(Number);
  if (list.length === 2) return [list[0]!, 0, list[1]!];
  if (list.length !== 3) throw new ApiFailure('SAVE_STAGE_INVALID', 400, `${field} 要是 [x, y, z]。`);
  return [list[0]!, list[1]!, list[2]!];
};

const point2or3 = (value: unknown, field: string): [number, number, number] => {
  if (!Array.isArray(value)) throw new ApiFailure('SAVE_STAGE_INVALID', 400, `${field} 要是地面坐标 [x, z]。`);
  if (value.length === 2) return point3(value, field);
  if (value.length === 3) return point3(value, field);
  throw new ApiFailure('SAVE_STAGE_INVALID', 400, `${field} 要是 [x, z] 或 [x, y, z]。`);
};

const isShot = (value: unknown): value is Shot =>
  Boolean(value) && typeof value === 'object' && typeof (value as Shot).id === 'string' && typeof (value as Shot).workId === 'string';

function shotCoordinateIssues(
  room: { outline: [number, number][]; height: number } | null,
  place: { id: string; name: string },
  shots: { n?: number; camera?: { eye?: unknown; target?: unknown }; cast?: { at?: unknown }[] }[],
): string[] {
  if (!room) return [];
  const issues: string[] = [];
  const check = (label: string, value: unknown, index: number) => {
    if (!Array.isArray(value) || value.length !== 3) {
      issues.push(`第 ${index + 1} 镜 ${label} 不是 [x,y,z]；地点「${place.name}」层高 ${room.height}。`);
      return;
    }
    const [x, y, z] = value.map(Number);
    if (!insideRoom(room.outline, x, z))
      issues.push(`第 ${index + 1} 镜 ${label} 的地面位置 x=${x}、z=${z} 不在房间轮廓内；地点「${place.name}」。`);
    if (y < 0 || y > room.height)
      issues.push(`第 ${index + 1} 镜 ${label} 的高度 y=${y} 超出 [0, ${room.height}]；地点「${place.name}」。`);
  };
  for (const [index, shot] of shots.entries()) {
    check('camera.eye', shot.camera?.eye, index);
    check('camera.target', shot.camera?.target, index);
    for (const [memberIndex, member] of (shot.cast ?? []).entries())
      check(`cast[${memberIndex}].at`, member?.at, index);
  }
  return issues;
}

const parseWaypointInput = (value: unknown, field: string): WaypointInput => {
  if (Array.isArray(value)) return point2or3(value, field);
  if (value && typeof value === 'object' && 'at' in value) {
    const obj = value as { at?: unknown; lookAt?: unknown; pauseSec?: unknown };
    const at = point2or3(obj.at, `${field}.at`);
    const lookAt =
      obj.lookAt === undefined || obj.lookAt === null ? null : point2or3(obj.lookAt, `${field}.lookAt`);
    const pauseSec =
      obj.pauseSec === undefined || obj.pauseSec === null
        ? lookAt
          ? 1.0
          : null
        : Number.isFinite(Number(obj.pauseSec))
          ? Math.max(0, Math.min(4, Number(obj.pauseSec)))
          : null;
    return {
      at,
      ...(lookAt ? { lookAt } : {}),
      ...(pauseSec !== null ? { pauseSec } : {}),
    };
  }
  throw new ApiFailure('SAVE_STAGE_INVALID', 400, `${field} 要是坐标 [x,z]/[x,y,z] 或 { at, lookAt?, pauseSec? }。`);
};

const PLACEHOLDER_ACTION_RE = /^(update|edit|modify|patch|更新|修改|调整)$/i;

function resolveCast(
  document: { entities: { id: string; kind: string; name: string; aliases?: string[] }[] },
  raw: NonNullable<NonNullable<SaveStageInput['shots']>[number]['cast']> | undefined,
  existing: Shot | undefined,
  stageSpace?: { stageMeta?: StageMeta | null; bounds?: { min: V3; max: V3 } | null; kimodoIds?: Set<string> },
  notes?: string[],
): Shot['cast'] {
  return (raw ?? []).map((member, index) => {
    let entityId = text(member.entityId);
    if (!entityId) {
      const name = text(member.name);
      if (!name) throw new ApiFailure('SAVE_STAGE_INVALID', 400, `cast[${index}] 要给 entityId 或 name。`);
      const matches = document.entities.filter(
        (entity) => entity.kind === 'person' && (entity.name === name || (entity.aliases ?? []).includes(name)),
      );
      if (!matches.length) throw new ApiFailure('SAVE_STAGE_INVALID', 404, `找不到人物「${name}」。`);
      if (matches.length > 1)
        throw new ApiFailure('SAVE_STAGE_INVALID', 422, `人物「${name}」对上了 ${matches.length} 个，请用 entityId。`);
      entityId = matches[0]!.id;
    }
    const pose = (['stand', 'sit', 'walk'].includes(String(member.pose)) ? String(member.pose) : 'stand') as
      | 'stand'
      | 'sit'
      | 'walk';
    const kept = existing?.cast.find((item) => item.entityId === entityId);
    const at = point2or3(member.at ?? kept?.at ?? [0, 0, 0], `cast[${index}].at`);
    let to =
      member.to === undefined
        ? kept?.to ?? null
        : member.to === null || (Array.isArray(member.to) && member.to.length === 0)
          ? null
          : point2or3(member.to, `cast[${index}].to`);
    let waypoints: WaypointInput[] | null | undefined;
    if (member.waypoints === null) {
      waypoints = null;
    } else if (Array.isArray(member.waypoints)) {
      const parsed = member.waypoints.map((wp, wi) => parseWaypointInput(wp, `cast[${index}].waypoints[${wi}]`));
      waypoints = parsed.length ? parsed : null;
      // 更新 waypoints 时若调用方没同时传新的 to，绝不残留上一版的旧 to（否则末段会直线斜穿展厅回到旧终点）
      if (member.to === undefined) {
        const lastWp = parsed[parsed.length - 1];
        to = lastWp ? (Array.isArray(lastWp) ? lastWp : lastWp.at) : null;
      }
    } else if (member.to === null || (Array.isArray(member.to) && member.to.length === 0)) {
      waypoints = null;
    } else if (member.autoAvoid === true && to) {
      const planned = planWalkablePath(at, to, stageSpace?.stageMeta ?? null, stageSpace?.bounds ?? null);
      waypoints = planned.length > 2 ? planned.slice(1, -1) : null;
    } else if (kept?.waypoints !== undefined) {
      waypoints = kept.waypoints;
    }
    // 有 Blender 真实射线 navGrid 时，自动把贴墙/落展台的点吸附到可通行地面，并在穿墙段自动插无穿模绕行拐点
    let finalAt = at;
    let finalTo = to;
    let finalWaypoints = waypoints;
    if (stageSpace?.stageMeta?.navGrid) {
      const sanitized = sanitizeCastPath({
        at: finalAt,
        waypoints: finalWaypoints ?? null,
        to: finalTo,
        stageMeta: stageSpace.stageMeta,
        bounds: stageSpace.bounds ?? null,
      });
      finalAt = sanitized.at;
      finalTo = sanitized.to;
      finalWaypoints = sanitized.waypoints;
      if (sanitized.snappedCount > 0 || sanitized.detouredLegs > 0) {
        const personName = document.entities.find((e) => e.id === entityId)?.name ?? entityId;
        const parts: string[] = [];
        if (sanitized.snappedCount > 0) parts.push(`已将 ${sanitized.snappedCount} 个贴墙/展台内坐标自动挪到最近可通行地面`);
        if (sanitized.detouredLegs > 0) parts.push(`已自动为 ${sanitized.detouredLegs} 段穿障路段规划无穿模绕行拐点`);
        notes?.push(`「${personName}」走位防穿模校准：${parts.join('，')}`);
      }
    }
    const hasPathOverride =
      (Array.isArray(finalWaypoints) && finalWaypoints.length > 0) || Boolean(finalTo) || member.autoAvoid === true;
    const keptMotionId = kept?.motionVaultId ?? null;
    const rawMotion = member.motionVaultId;
    const clearMotionExplicit = rawMotion === null || rawMotion === '' || rawMotion === 'none';
    const keepKimodoInPlace =
      rawMotion === undefined &&
      hasPathOverride &&
      Boolean(keptMotionId) &&
      Boolean(stageSpace?.kimodoIds?.has(keptMotionId!));
    if (keepKimodoInPlace) {
      const personName = document.entities.find((e) => e.id === entityId)?.name ?? entityId;
      notes?.push(`保留「${personName}」的 Kimodo 动作并自动剥离水平根位移以沿本次多拐点路径行走`);
    }
    return {
      entityId,
      assetVersionId: kept?.assetVersionId ?? null,
      at: finalAt,
      facing: Number.isFinite(Number(member.facing)) ? Number(member.facing) : kept?.facing ?? 0,
      pose,
      to: finalTo,
      ...(finalWaypoints !== undefined ? { waypoints: finalWaypoints } : {}),
      ...(clearMotionExplicit
        ? { motionVaultId: null }
        : rawMotion === undefined
          ? kept?.motionVaultId !== undefined
            ? { motionVaultId: kept.motionVaultId }
            : {}
          : { motionVaultId: String(rawMotion) }),
    };
  });
}

/** save_stage：直改白模（clear/add/update/remove）与直建/直改镜头，走既有 applyOps 校验。 */
export async function saveStage(
  client: pg.PoolClient,
  account: string,
  dossier: string,
  raw: SaveStageInput,
  meta: CompanionSaveMeta,
): Promise<CompanionSaveResult> {
  const context = meta.context ?? {};
  const state = await loadWorld(client, account, dossier, { lock: true });
  const document = state.document;
  const explicitPlaceName = text(raw.placeName);
  const wantedPlace = text(raw.placeId) || (!explicitPlaceName ? text(context.placeId) : '');
  const place = wantedPlace
    ? document.entities.find((entity) => entity.kind === 'place' && entity.id === wantedPlace)
    : explicitPlaceName
      ? placeOf(document, explicitPlaceName)
      : undefined;
  if (!place || place.kind !== 'place')
    throw new ApiFailure('PLACE_NOT_FOUND', 404, '要做白模/镜头的地点不存在（给 placeId 或 placeName）。');

  const whiteboxInput = raw.whitebox ?? {};
  const whiteboxTouched =
    whiteboxInput.clear === true ||
    (Array.isArray(whiteboxInput.add) && whiteboxInput.add.length > 0) ||
    (Array.isArray(whiteboxInput.update) && whiteboxInput.update.length > 0) ||
    (Array.isArray(whiteboxInput.remove) && whiteboxInput.remove.length > 0);
  const shotInputs = Array.isArray(raw.shots) ? raw.shots : [];
  if (!whiteboxTouched && !shotInputs.length)
    throw new ApiFailure('SAVE_STAGE_INVALID', 400, '这一轮没有要给白模或镜头的改动（whitebox / shots 都是空的）。');

  const beforeWhitebox = clone(currentWhitebox(document, place.id) ?? null);
  const ops: CreativeOp[] = [];
  if (whiteboxTouched) {
    const current = currentWhitebox(document, place.id);
    if (whiteboxInput.clear === true)
      for (const prim of current?.prims ?? [])
        ops.push({ op: 'whitebox.prim.remove', placeId: place.id, id: (prim as WhiteboxPrim).id });
    for (const [index, item] of (Array.isArray(whiteboxInput.add) ? whiteboxInput.add : []).entries()) {
      const kind = (['box', 'cylinder', 'prism'].includes(String(item.kind)) ? item.kind : 'box') as WhiteboxPrim['kind'];
      const prim: Omit<WhiteboxPrim, 'id'> = {
        kind,
        label: text(item.label) || `部件 ${index + 1}`,
        c: point3(item.c, `whitebox.add[${index}].c`),
        s: point3(item.s, `whitebox.add[${index}].s`),
        ...(item.rotY !== undefined ? { rotY: Number(item.rotY) } : {}),
        ...(item.color ? { color: String(item.color) } : {}),
        ...(item.vaultModelId !== undefined ? { vaultModelId: item.vaultModelId } : {}),
        from: 'author' as const,
      };
      ops.push({ op: 'whitebox.prim.add', placeId: place.id, prim });
    }
    for (const [index, item] of (Array.isArray(whiteboxInput.update) ? whiteboxInput.update : []).entries()) {
      const id = text(item.id);
      if (!id) throw new ApiFailure('SAVE_STAGE_INVALID', 400, `whitebox.update[${index}] 要给 id。`);
      const patch: Partial<WhiteboxPrim> = {};
      if (item.label !== undefined) patch.label = text(item.label);
      if (item.c !== undefined) patch.c = point3(item.c, `whitebox.update[${index}].c`);
      if (item.s !== undefined) patch.s = point3(item.s, `whitebox.update[${index}].s`);
      if (item.rotY !== undefined) patch.rotY = Number(item.rotY);
      if (item.vaultModelId !== undefined) patch.vaultModelId = item.vaultModelId;
      ops.push({ op: 'whitebox.prim.update', placeId: place.id, id, patch });
    }
    for (const id of (Array.isArray(whiteboxInput.remove) ? whiteboxInput.remove : []).map(text).filter(Boolean))
      ops.push({ op: 'whitebox.prim.remove', placeId: place.id, id });
  }

  const workId = text(raw.workId) || text(context.workId);
  const sceneId = text(raw.sceneId) || text(context.sceneId);
  let workRow: WorkRow | null = null;
  if (shotInputs.length) {
    if (!workId || !sceneId)
      throw new ApiFailure('SAVE_STAGE_INVALID', 400, '排镜头要先说清是哪部作品、哪一场（workId + sceneId）。');
    workRow = await readWork(client, account, dossier, workId);
    if (!workRow) throw new ApiFailure('WORK_NOT_FOUND', 404, '找不到这部作品。');
    const found = findScene(workRow.document, sceneId);
    if (!found) throw new ApiFailure('SCENE_NOT_FOUND', 404, '这一场已经不在了。');
  }
  const existingShots = ((document.shots ?? []) as unknown[]).filter(isShot);
  const beforeShots: Shot[] = [];
  const touchedShotIds = new Set<string>();
  const validationShots: {
    n?: number;
    camera?: { eye?: unknown; target?: unknown };
    cast?: { at?: unknown }[];
  }[] = [];
  const whiteboxVersion = whiteboxTouched
    ? (((document.whiteboxes ?? []) as Whitebox[])
        .filter((box) => box.placeId === place.id)
        .reduce((latest, box) => Math.max(latest, box.version), 0) + 1)
    : (((document.whiteboxes ?? []) as Whitebox[])
        .filter((box) => box.placeId === place.id)
        .reduce((latest, box) => Math.max(latest, box.version), 0));
  const stageNotes: string[] = [];
  if (shotInputs.length) {
    const room = place.place?.room ?? null;
    const blenderScene = place.place?.blenderScene ?? null;
    if (!room && !blenderScene)
      throw new ApiFailure(
        'SAVE_STAGE_ROOM',
        409,
        `「${place.name}」还没有房间轮廓或 Blender 3D 场景，先给这间房定尺寸或建 3D 场景，再摆镜头。`,
      );
    const candidateMotionIds = new Set<string>();
    for (const s of existingShots) {
      for (const m of s.cast) if (m.motionVaultId) candidateMotionIds.add(m.motionVaultId);
    }
    const kimodoIds = new Set<string>();
    if (candidateMotionIds.size) {
      const rows = await client.query<{ id: string }>(
        `select id from vault_asset where account_id=$1 and id = any($2::uuid[]) and type='motion' and payload->'motion'->>'engine'='kimodo'`,
        [account, [...candidateMotionIds]],
      );
      for (const r of rows.rows) kimodoIds.add(r.id);
    }
    const stageSpace = {
      stageMeta: blenderScene?.stageMeta ?? null,
      bounds: blenderScene?.bounds ?? null,
      kimodoIds,
    };
    const resolveFollowEntityId = (cam: {
      followEntityId?: string | null;
      followName?: string | null;
    }): string | null | undefined => {
      if (cam.followEntityId !== undefined) return cam.followEntityId ? text(cam.followEntityId) : null;
      if (cam.followName !== undefined) {
        const name = text(cam.followName);
        if (!name) return null;
        const hit = document.entities.find((entity) => entity.kind === 'person' && entity.name === name);
        if (!hit) throw new ApiFailure('SAVE_STAGE_INVALID', 400, `找不到要跟随的人物「${name}」。`);
        return hit.id;
      }
      return undefined;
    };
    const resolveFollowMode = (cam: {
      followMode?: 'track' | 'look' | 'chase' | 'lead' | '' | null;
    }): 'track' | 'look' | 'chase' | 'lead' | null | undefined => {
      if (cam.followMode === undefined) return undefined;
      if (cam.followMode === null || cam.followMode === '') return null;
      if (cam.followMode === 'track' || cam.followMode === 'look' || cam.followMode === 'chase' || cam.followMode === 'lead')
        return cam.followMode;
      throw new ApiFailure('SAVE_STAGE_INVALID', 400, "camera.followMode 只能是 'track'、'look'、'chase'、'lead' 或 null。");
    };
    const resolveFraming = (cam: {
      framing?: 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right' | '' | null;
    }): 'center' | 'left_third' | 'right_third' | 'ots_left' | 'ots_right' | null | undefined => {
      if (cam.framing === undefined) return undefined;
      if (cam.framing === null || cam.framing === '') return null;
      if (['center', 'left_third', 'right_third', 'ots_left', 'ots_right'].includes(cam.framing)) return cam.framing;
      throw new ApiFailure('SAVE_STAGE_INVALID', 400, "camera.framing 只能是 'center'、'left_third'、'right_third'、'ots_left'、'ots_right' 或 null。");
    };
    const resolveCamEnd = (
      cam: { end?: { eye?: unknown; target?: unknown } | null },
      index: number,
    ): { eye: V3; target: V3 } | null | undefined => {
      if (cam.end === undefined) return undefined;
      if (cam.end === null || (typeof cam.end === 'object' && cam.end.eye === undefined && cam.end.target === undefined)) return null;
      return {
        eye: point3(cam.end.eye, `shots[${index}].camera.end.eye`),
        target: point3(cam.end.target, `shots[${index}].camera.end.target`),
      };
    };
    for (const [index, item] of shotInputs.entries()) {
      const id = text(item.id);
      if (id) {
        const existing = existingShots.find((shot) => shot.id === id);
        if (!existing) throw new ApiFailure('SHOT_NOT_FOUND', 404, `没有 id 为「${id}」的镜头。`);
        if (!beforeShots.some((shot) => shot.id === id)) beforeShots.push(clone(existing));
        const camera = item.camera;
        const patch: Partial<Shot> = {};
        if (item.n !== undefined) patch.n = Number(item.n);
        if (item.durationSec !== undefined)
          patch.durationSec = Math.min(10, Math.max(4, Number(item.durationSec) || 5));
        if (item.action !== undefined) {
          const nextAction = text(item.action);
          if (nextAction && (!existing.action || !PLACEHOLDER_ACTION_RE.test(nextAction))) {
            patch.action = nextAction;
          }
        }
        if (camera) {
          const followEntityId = resolveFollowEntityId(camera);
          const followMode = resolveFollowMode(camera);
          const framing = resolveFraming(camera);
          const end = resolveCamEnd(camera, index);
          const rawVaultCam = camera.vaultCameraId;
          const clearVaultCamExplicit = rawVaultCam === null || rawVaultCam === '' || rawVaultCam === 'none';
          const autoClearVaultCam =
            rawVaultCam === undefined &&
            Boolean(existing.camera.vaultCameraId) &&
            (followMode === 'chase' || followMode === 'lead' || Boolean(followEntityId) || Boolean(end));
          if (autoClearVaultCam) {
            stageNotes.push(`镜 ${existing.n} 已自动解绑旧公共库运镜，避免覆盖本次新机位/跟拍`);
          }
          patch.camera = {
            ...existing.camera,
            ...(camera.eye !== undefined ? { eye: point3(camera.eye, `shots[${index}].camera.eye`) } : {}),
            ...(camera.target !== undefined ? { target: point3(camera.target, `shots[${index}].camera.target`) } : {}),
            ...(end !== undefined ? { end } : {}),
            ...(camera.fov !== undefined ? { fov: Number(camera.fov) } : {}),
            ...(autoClearVaultCam || clearVaultCamExplicit
              ? { vaultCameraId: null }
              : rawVaultCam !== undefined
                ? { vaultCameraId: rawVaultCam }
                : {}),
            ...(followEntityId !== undefined ? { followEntityId } : {}),
            ...(followMode !== undefined ? { followMode } : {}),
            ...(framing !== undefined ? { framing } : {}),
            ...(camera.damping !== undefined ? { damping: camera.damping === null ? null : Math.max(0, Math.min(1, Number(camera.damping))) } : {}),
            ...(camera.dof !== undefined ? { dof: camera.dof } : {}),
            ...(camera.fstop !== undefined ? { fstop: camera.fstop === null ? null : Math.max(1.2, Math.min(22, Number(camera.fstop))) } : {}),
          };
        }
        if (item.cast !== undefined) patch.cast = resolveCast(document, item.cast, existing, stageSpace, stageNotes);
        ops.push({ op: 'shot.update', id, patch });
        touchedShotIds.add(id);
        validationShots.push({
          n: patch.n ?? existing.n,
          camera: patch.camera ?? existing.camera,
          cast: patch.cast ?? existing.cast,
        });
        continue;
      }
      if (!item.camera?.eye || !item.camera?.target)
        throw new ApiFailure('SAVE_STAGE_INVALID', 400, `shots[${index}] 新镜头要给 camera.eye 和 camera.target。`);
      const followEntityId = resolveFollowEntityId(item.camera);
      const followMode = resolveFollowMode(item.camera);
      const framing = resolveFraming(item.camera);
      const end = resolveCamEnd(item.camera, index);
      const shot: Omit<Shot, 'id' | 'stale' | 'preview'> = {
        n: Number(item.n ?? existingShots.filter((row) => row.sceneId === sceneId).length + index + 1),
        workId: workId!,
        sceneId: sceneId!,
        durationSec: Math.min(10, Math.max(4, Number(item.durationSec ?? 5) || 5)),
        placeId: place.id,
        whiteboxVersion,
        cast: resolveCast(document, item.cast ?? [], undefined, stageSpace),
        camera: {
          eye: point3(item.camera.eye, `shots[${index}].camera.eye`),
          target: point3(item.camera.target, `shots[${index}].camera.target`),
          ...(end !== undefined ? { end } : {}),
          fov: Number(item.camera.fov ?? 45),
          ...(item.camera.vaultCameraId !== undefined ? { vaultCameraId: item.camera.vaultCameraId } : {}),
          ...(followEntityId !== undefined ? { followEntityId } : {}),
          ...(followMode !== undefined ? { followMode } : {}),
          ...(framing !== undefined ? { framing } : {}),
          ...(item.camera.damping !== undefined ? { damping: item.camera.damping === null ? null : Math.max(0, Math.min(1, Number(item.camera.damping))) } : {}),
          ...(item.camera.dof !== undefined ? { dof: item.camera.dof } : {}),
          ...(item.camera.fstop !== undefined ? { fstop: item.camera.fstop === null ? null : Math.max(1.2, Math.min(22, Number(item.camera.fstop))) } : {}),
        },
        action: text(item.action) || '这一镜',
        dialogue: null,
        light: null,
        basisText: null,
        para: null,
      };
      ops.push({ op: 'shot.add', shot });
      validationShots.push({ n: shot.n, camera: shot.camera, cast: shot.cast });
    }
    const issues = !blenderScene ? shotCoordinateIssues(room, { id: place.id, name: place.name }, validationShots) : [];
    if (issues.length) throw new ApiFailure('SAVE_STAGE_OUT_OF_ROOM', 422, issues.join('\n'));
  }
  if (!ops.length)
    throw new ApiFailure('SAVE_STAGE_INVALID', 400, '这一轮没有实际改动（clear 时白模本来就是空的）。');

  const now = new Date().toISOString();
  const outcome = applyOps(document, ops, { actor: 'agent', at: now });
  const revision = state.revision + 1;
  const opIds = outcome.applied.map((item) => item.opId);
  const summary = [
    whiteboxTouched ? `白模：${place.name}（v${whiteboxVersion}）` : '',
    shotInputs.length ? `镜头：${shotInputs.length} 镜` : '',
  ]
    .filter(Boolean)
    .join('；');
  const receipt: WorldSaveReceipt = {
    summary,
    revision,
    undoToken: meta.undoToken,
    opIds,
  };

  for (const applied of outcome.applied) {
    const result = applied.result as { shot?: Shot } | undefined;
    if (applied.op === 'shot.add' && result?.shot?.id) touchedShotIds.add(result.shot.id);
  }
  const afterWhitebox = clone(currentWhitebox(outcome.next, place.id) ?? null);
  const afterShots = ((outcome.next.shots ?? []) as unknown[])
    .filter(isShot)
    .filter((shot) => touchedShotIds.has(shot.id))
    .map((shot) => clone(shot));
  const undo: StageUndoSnapshot = {
    undoKind: 'stage',
    token: meta.undoToken,
    turnToken: meta.undoToken,
    revision,
    summary,
    at: now,
    opIds,
    runId: meta.runId,
    turn: meta.turn ?? null,
    placeId: whiteboxTouched ? place.id : null,
    workId: workId || null,
    sceneId: sceneId || null,
    whiteboxTouched,
    beforeWhitebox: whiteboxTouched ? beforeWhitebox : null,
    afterWhitebox: whiteboxTouched ? afterWhitebox : null,
    beforeShots,
    afterShots,
  };

  await client.query(
    'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
    [account, dossier, revision, JSON.stringify(outcome.next)],
  );
  for (const [index, applied] of outcome.applied.entries())
    await client.query(
      `insert into creative_op(account_id,dossier_id,revision,actor,op,summary,detail)
       values($1,$2,$3,'agent',$4,$5,$6::jsonb)`,
      [
        account,
        dossier,
        revision,
        applied.op,
        applied.summary,
        JSON.stringify({
          ...applied,
          ...(index === 0 ? { undoKind: 'stage', undo, receipt } : {}),
          runId: meta.runId,
          ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
        }),
      ],
    );

  const legs = await buildLegs(client, { account, dossier, document: outcome.next });
  const check = runCheck({ document: outcome.next, legs, revision, now });
  await saveCheck(client, { account, dossier, revision }, check);
  const events: { type: string; data: unknown }[] = [
    { type: 'creative.op', data: { revision, applied: outcome.applied } },
  ];
  if (whiteboxTouched && afterWhitebox)
    events.push({ type: 'creative.whitebox', data: afterWhitebox });
  if (shotInputs.length) {
    const scenes = new Set(shotInputs.map(() => `${workId}|${sceneId}`));
    for (const key of scenes) {
      const [shotWorkId, shotSceneId] = key.split('|');
      const shots = ((outcome.next.shots ?? []) as unknown[])
        .filter(isShot)
        .filter((shot) => shot.sceneId === shotSceneId && shot.workId === shotWorkId);
      if (shots.length) events.push({ type: 'creative.shot', data: { workId: shotWorkId, sceneId: shotSceneId, shots } });
    }
  }
  events.push({ type: 'creative.check', data: check });
  await appendEvents(client, { account, dossier }, events);

  const refs: BoardRef[] = [];
  if (whiteboxTouched) refs.push({ kind: 'entity', id: place.id });
  if (workId && sceneId) refs.push({ kind: 'scene', workId, sceneId });
  const shotList = afterShots
    .slice()
    .sort((a, b) => a.n - b.n)
    .map((shot) => `镜 ${shot.n}（shotId=${shot.id}）`)
    .join('、');
  const noteLine = stageNotes.length ? `\n【自动防冲突处理】${stageNotes.join('；')}。` : '';
  return {
    receipt,
    text: [
      whiteboxTouched ? `白模已经摆进「${place.name}」（v${whiteboxVersion}）` : '',
      shotInputs.length ? `镜头已经写进这一场（${shotInputs.length} 镜${shotList ? `：${shotList}` : ''}）` : '',
    ]
      .filter(Boolean)
      .join('；')
      .concat(`。${noteLine}作者点「撤销」可整轮撤回。`),
    refs,
    step: `落盘：${summary}`,
  };
}

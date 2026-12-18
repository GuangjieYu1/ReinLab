/**
 * 设定顾问 / 写作助手的会话（1B 契约 §5.2「助手」）。
 *
 * 契约说它走 `POST /v1/kernel/runs { mode:'creative_advisor'|'creative_writer' }`。
 * 这一批不把它塞进内核容器（那要新 mode / role / 插件 / 重建账户镜像），而是在控制面里跑，
 * 但**沿用同一张 run 和事件流**：页面按 runId 订阅 `/v1/kernel/runs/:id/stream` 就能看到对话。
 * 助手只产出提议，不落笔。
 */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { CompanionAutonomyMode, CreativeFace, CreativeRole } from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import { appendEvent } from '../ledger';
import { advise, type AdvisorDeps } from './advisor';
import { loadWorld } from './service';
import { runGenerate, startGenerate, type WriterDeps } from './writer';
import { runTurn } from './assistant-session';

export type CreativeMode = 'creative_advisor' | 'creative_writer' | 'creative_director' | 'creative_companion';

const creativeModeOf = (role: CreativeRole): CreativeMode =>
  role === 'companion'
    ? 'creative_companion'
    : role === 'writer'
      ? 'creative_writer'
      : role === 'director'
        ? 'creative_director'
        : 'creative_advisor';

/** 48：左画布上下文，随每条消息一起进 run.input，工具默认对着它动手。 */
export type CanvasContextInput = {
  face?: CreativeFace;
  workId?: string | null;
  sceneId?: string | null;
  placeId?: string | null;
  shotId?: string | null;
  entityId?: string | null;
  assetId?: string | null;
  autonomyMode?: CompanionAutonomyMode;
};

/** 只收已知字段，null 表示「作者明确没选」，undefined 表示这次没带。 */
export function canvasPatchOf(canvas?: CanvasContextInput | null): Record<string, unknown> {
  if (!canvas) return {};
  const patch: Record<string, unknown> = {};
  if (canvas.face !== undefined) patch.face = canvas.face;
  for (const key of ['workId', 'sceneId', 'placeId', 'shotId', 'entityId', 'assetId'] as const) {
    const value = canvas[key];
    if (value !== undefined) patch[key] = value;
  }
  patch.autonomyMode = canvas.autonomyMode ?? 'ask';
  return patch;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 48/53：把统一外壳传来的左画布焦点（canvas）格式化为「作者正在看：…」系统上下文行，
 * 供 DSH 内核每轮精准识别「这里 / 这个场景 / 这里的实景参考」指向哪一个地点/镜头，
 * 避免复用会话时误沿用前几轮讨论过的其他地点。
 */
export async function formatCanvasContextLine(
  client: pg.PoolClient,
  account: string,
  dossierId: string,
  canvas?: CanvasContextInput | null,
): Promise<string> {
  if (!canvas) return '';
  const faceMap = { world: '01 世界', novel: '02 正文', video: '03 分镜', vault: '04 素材' } as const;
  const parts: string[] = [];
  if (canvas.face) parts.push(`页面 ${faceMap[canvas.face]}`);
  const needWorld = Boolean(canvas.placeId || canvas.entityId || canvas.shotId);
  let doc: import('./world').CreativeDocument | null = null;
  if (needWorld) {
    const row = (
      await client.query<{ document: import('./world').CreativeDocument }>(
        'select document from creative_world where account_id=$1 and dossier_id=$2',
        [account, dossierId],
      )
    ).rows[0];
    doc = row?.document ?? null;
  }
  const targetEntityId = canvas.placeId ?? canvas.entityId ?? null;
  let focusedTarget = false;
  if (targetEntityId && doc) {
    const ent = (doc.entities ?? []).find((e) => e.id === targetEntityId);
    if (ent && ent.kind === 'place') {
      focusedTarget = true;
      const refs = ent.place?.refs ?? [];
      const refSample = refs
        .slice(0, 2)
        .map((r) => (r.caption || r.title || '').trim())
        .filter(Boolean)
        .join('；');
      const refText = refs.length
        ? `实景参考 ${refs.length} 张${refSample ? `（${refSample.slice(0, 60)}）` : ''}，可调 inspect_place_refs 直接看图`
        : '实景参考 0 张';
      const bs = ent.place?.blenderScene;
      const blendText = bs ? `Blender v${bs.version}` : '暂无 Blender 3D 场景';
      parts.push(`当前选中地点「${ent.name}」（placeId=${ent.id}，${refText}，${blendText}）`);
    } else if (ent) {
      focusedTarget = true;
      parts.push(`当前选中${ent.kind === 'person' ? '人物' : '对象'}「${ent.name}」（entityId=${ent.id}）`);
    } else {
      const ev = (doc.events ?? []).find((e) => e.id === targetEntityId);
      if (ev) {
        focusedTarget = true;
        parts.push(`当前选中事件「${ev.title}」（eventId=${ev.id}）`);
      }
    }
  }
  if (canvas.workId && UUID_RE.test(canvas.workId)) {
    const workRow = (
      await client.query<{ document: { title?: string; chapters?: { scenes?: { id?: string; title?: string }[] }[] } }>(
        'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
        [account, dossierId, canvas.workId],
      )
    ).rows[0];
    if (workRow?.document) {
      if (workRow.document.title) parts.push(`作品《${workRow.document.title}》`);
      if (canvas.sceneId) {
        const scene = (workRow.document.chapters ?? [])
          .flatMap((ch) => ch.scenes ?? [])
          .find((sc) => sc.id === canvas.sceneId);
        if (scene?.title) parts.push(`场次「${scene.title}」`);
      }
    }
  }
  if (canvas.shotId && doc) {
    const shots = (doc.shots ?? []) as { id?: string; n?: number }[];
    const shot = shots.find((s) => s.id === canvas.shotId);
    if (shot?.id) {
      focusedTarget = true;
      parts.push(`当前选中镜头「镜 ${shot.n ?? '?'}」（shotId=${shot.id}）`);
    }
  }
  if (canvas.assetId) parts.push(`素材 ${canvas.assetId}`);
  if (!parts.length) return '';
  const anchor = focusedTarget
    ? '。作者说「这里 / 这个场景 / 这里的实景参考 / 当前这个」时，默认就是指上面当前选中的对象，不要沿用前几轮讨论过的其他地点。'
    : '。';
  return `作者正在看：${parts.join('｜')}${anchor}`;
}

export type CreativeRunDeps = {
  db: import('../db/database').Database;
  advisor?: AdvisorDeps;
  writer?: WriterDeps;
  chat?: import('./assistant-session').ChatDeps;
  /** download_video（契约 §14.7/14.8）。 */
  download?: import('./download').DownloadDeps;
  /** DeepSeek Search / Fetch（§15.4）。 */
  web?: { baseUrl: string; apiKey: string } | null;
  /** 能看图的模型（look）。 */
  vision?: { apiKey: string; model?: string } | null;
  /** 49：04 素材与出图/出片依赖（解语花全工具）。 */
  vault?: import('./companion-vault-tools').CompanionVaultDeps;
};

const ROLE = 'bench-assist';

/** 建一条运行；真正的回答在事务外跑（页面先拿到 runId，再去订阅事件）。 */
export async function createCreativeRun(
  client: pg.PoolClient,
  account: string,
  input: {
    dossierId: string;
    mode: CreativeMode;
    query: string;
    workId?: string;
    sceneId?: string;
    placeId?: string;
    role?: CreativeRole;
    canvas?: CanvasContextInput;
    autonomyMode?: CompanionAutonomyMode;
  },
): Promise<string> {
  const dossier = (
    await client.query('select bench from dossier where id=$1 and account_id=$2', [input.dossierId, account])
  ).rows[0];
  if (!dossier) throw new ApiFailure('DOSSIER_NOT_FOUND', 404, '档案不存在。');
  if (dossier.bench !== 'creative')
    throw new ApiFailure('BENCH_UNSUPPORTED', 400, '只有创作台档案能开设定顾问 / 写作助手。');
  const runId = randomUUID();
  await client.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
     values($1,$2,$3,$4,'creative',$5,'queued',1,$6)`,
    [
      runId,
      account,
      input.dossierId,
      ROLE,
      randomUUID(),
      JSON.stringify({
        query: input.query,
        creativeMode: input.mode,
        role:
          input.mode === 'creative_companion'
            ? 'companion'
            : input.mode === 'creative_writer'
              ? 'writer'
              : input.mode === 'creative_director'
                ? 'director'
                : 'advisor',
        ...(input.workId ? { workId: input.workId } : {}),
        ...(input.sceneId ? { sceneId: input.sceneId } : {}),
        ...(input.placeId ? { placeId: input.placeId } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...canvasPatchOf(input.canvas ? { ...input.canvas, ...(input.autonomyMode ? { autonomyMode: input.autonomyMode } : {}) } : null),
      }),
    ],
  );
  return runId;
}

/**
 * 48：解语花的常驻会话。一个档案按 `dossierId + role='companion'` 复用最近一条 run；
 * 每条消息把当前左画布写进 run.input（工具从那里读默认 workId/sceneId/placeId）。
 */
export async function ensureAssistantRun(
  client: pg.PoolClient,
  account: string,
  input: {
    dossierId: string;
    role: CreativeRole;
    query: string;
    canvas?: CanvasContextInput | null;
    workId?: string;
    sceneId?: string;
    placeId?: string;
    newSession?: boolean;
  },
): Promise<{ runId: string; reused: boolean }> {
  const dossier = (
    await client.query<{ bench: string }>('select bench from dossier where id=$1 and account_id=$2', [
      input.dossierId,
      account,
    ])
  ).rows[0];
  if (!dossier) throw new ApiFailure('DOSSIER_NOT_FOUND', 404, '档案不存在。');
  if (dossier.bench !== 'creative')
    throw new ApiFailure('BENCH_UNSUPPORTED', 400, '只有创作台档案能开创作助手。');
  const canvas = canvasPatchOf(input.canvas ?? null);
  const merged = {
    query: input.query,
    role: input.role,
    creativeMode: creativeModeOf(input.role),
    ...canvas,
    ...(input.workId ? { workId: input.workId } : {}),
    ...(input.sceneId ? { sceneId: input.sceneId } : {}),
    ...(input.placeId ? { placeId: input.placeId } : {}),
  };
  if (!input.newSession) {
    const existing = (
      await client.query<{ id: string }>(
        `select id from run
          where account_id=$1 and dossier_id=$2 and mode='creative'
            and input->>'role'=$3 and state <> 'cancelled'
          order by created_at desc limit 1`,
        [account, input.dossierId, input.role],
      )
    ).rows[0];
    if (existing) {
      await client.query(
        `update run
            set input = (input || $3::jsonb) || jsonb_build_object('turn', coalesce((input->>'turn')::int, 0) + 1),
                state='running',
                ended_at=null
          where account_id=$1 and id=$2`,
        [account, existing.id, JSON.stringify(merged)],
      );
      return { runId: existing.id, reused: true };
    }
  }
  const runId = randomUUID();
  await client.query(
    `insert into run(id,account_id,dossier_id,role_id,mode,request_id,state,budget_cny,input)
     values($1,$2,$3,$4,'creative',$5,'queued',1,$6)`,
    [runId, account, input.dossierId, input.role === 'companion' ? 'creative' : 'bench-assist', randomUUID(), JSON.stringify({ ...merged, turn: 1 })],
  );
  return { runId, reused: false };
}

const say = async (
  client: pg.PoolClient,
  account: string,
  input: { dossierId: string; runId: string; who: 'user' | 'assistant'; text: string; key: string },
): Promise<void> => {
  await appendEvent(client, account, {
    dossierId: input.dossierId,
    runId: input.runId,
    roleId: ROLE,
    kind: 'message',
    action: `${input.who}/message`,
    risk: 'read',
    payload: { message: { id: `${input.runId}:${input.key}`, role: input.who, content: [{ type: 'text', text: input.text }] } },
    dedupeKey: `creative-run:${input.runId}:${input.key}`,
  });
};

/** 跑一条创作台会话：先落用户那句话，再跑顾问/写作助手，最后落回复并收尾。 */
export async function runCreativeSession(
  deps: CreativeRunDeps,
  account: string,
  runId: string,
): Promise<void> {
  // 29 号之后走 assistant-session（多轮 + 工具 + Markdown）；老路径保留给「直接调 /advisor」的页面。
  const query = await deps.db.withAccount(account, async (client) => {
    const row = (
      await client.query<{ input: Record<string, string> }>(
        'select input from run where account_id=$1 and id=$2',
        [account, runId],
      )
    ).rows[0];
    return String(row?.input.query ?? '');
  });
  await runTurn({ db: deps.db, ...(deps.chat ? { chat: deps.chat } : {}), ...(deps.download ? { download: deps.download } : {}), ...(deps.web ? { web: deps.web } : {}), ...(deps.vision ? { vision: deps.vision } : {}), ...(deps.vault ? { vault: deps.vault } : {}) }, account, runId, query);
}

async function legacySession(
  deps: CreativeRunDeps,
  account: string,
  runId: string,
): Promise<void> {
  const run = await deps.db.withAccount(account, async (client) => {
    const row = (
      await client.query<{ dossier_id: string; input: Record<string, string> }>(
        'select dossier_id, input from run where account_id=$1 and id=$2',
        [account, runId],
      )
    ).rows[0];
    if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '运行不存在。');
    await client.query("update run set state='running' where account_id=$1 and id=$2", [account, runId]);
    return row;
  });
  const dossierId = run.dossier_id;
  const query = String(run.input.query ?? '');
  const mode = (run.input.creativeMode === 'creative_writer' ? 'creative_writer' : 'creative_advisor') as CreativeMode;
  await deps.db.withAccount(account, (client) =>
    say(client, account, { dossierId, runId, who: 'user', text: query, key: 'user' }),
  );

  try {
    if (mode === 'creative_advisor') {
      const result = await deps.db.withAccount(account, (client) =>
        advise(client, account, dossierId, deps.advisor ?? {}, query, run.input.workId ? { workId: run.input.workId } : {}),
      );
      if (!result.proposals.length) {
        // 模型按底线提不出设定：照实回答，不把这次会话记成失败。
        const declined = result.declined ?? '这一步没有能入账的设定。';
        await deps.db.withAccount(account, (client) =>
          say(client, account, {
            dossierId,
            runId,
            who: 'assistant',
            text: `${declined}\n\n这次没有生成提议。要入账的话，请先补上能站得住的原文明写或作者设定。`,
            key: 'reply',
          }),
        );
        await deps.db.withAccount(account, async (client) => {
          await client.query("update run set state='completed', ended_at=now() where account_id=$1 and id=$2", [account, runId]);
        });
        return;
      }
      const proposal = result.proposals[0];
      const lines = [
        proposal.summary || proposal.title,
        proposal.doubts.length ? `还不确定的：${proposal.doubts.join('；')}` : '',
        proposal.conflicts.length
          ? `先跑了一遍硬检查：${proposal.conflicts.map((item) => `${item.severity === 'hard' ? '红' : '黄'}·${item.why}`).join('；')}`
          : '硬检查没发现这一条本身带来的新冲突。',
        '这条还是提议，你在待确认里点接受才入账。',
      ].filter(Boolean);
      await deps.db.withAccount(account, (client) =>
        say(client, account, { dossierId, runId, who: 'assistant', text: lines.join('\n\n'), key: 'reply' }),
      );
    } else {
      const sceneId = String(run.input.sceneId ?? '');
      const workId = String(run.input.workId ?? '');
      if (!workId || !sceneId) throw new ApiFailure('INVALID_INPUT', 400, '写作助手要指定作品和场景。');
      // 复用「按场生成」那条路：建任务 → 跑完 → 这条提议在待确认里，作者接受才落笔。
      const job = await deps.db.withAccount(account, (client) =>
        startGenerate(client, account, dossierId, workId, { sceneIds: [sceneId], mode: 'draft', hint: query }),
      );
      await runGenerate(deps.db, deps.writer ?? {}, account, dossierId, job.id);
      const draft = await deps.db.withAccount(account, async (client) => {
        const world = await loadWorld(client, account, dossierId);
        const proposal = world.document.proposals.find(
          (item) => item.batchId === `generate_${job.id}` && item.kind === 'text_edit',
        ) as { title?: string; summary?: string; ops?: { after?: string }[] } | undefined;
        return {
          title: proposal?.title ?? '这一场',
          why: proposal?.summary ?? '',
          words: (proposal?.ops?.[0]?.after ?? '').replace(/\s+/g, '').length,
        };
      });
      const lines = [
        `「${draft.title}」写了一稿（${draft.words} 字），放在待确认里，接受才写进正文。`,
        draft.why ? `处理方式：${draft.why}` : '',
      ].filter(Boolean);
      await deps.db.withAccount(account, (client) =>
        say(client, account, { dossierId, runId, who: 'assistant', text: lines.join('\n\n'), key: 'reply' }),
      );
    }
    await deps.db.withAccount(account, async (client) => {
      await client.query("update run set state='completed', ended_at=now() where account_id=$1 and id=$2", [account, runId]);
    });
  } catch (error) {
    const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
    await deps.db
      .withAccount(account, async (client) => {
        await say(client, account, { dossierId, runId, who: 'assistant', text: `这一步没成：${message.slice(0, 300)}`, key: 'error' });
        await client.query("update run set state='failed', ended_at=now() where account_id=$1 and id=$2", [account, runId]);
      })
      .catch(() => undefined);
  }
}

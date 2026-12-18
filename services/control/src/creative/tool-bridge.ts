/** DSH 内核工具入口：creative.* 调用回到控制面的既有 runTool，不重写业务。 */
import type pg from 'pg';
import type { CreativeRole, NextStepAction, WorldSaveReceipt } from '@reinlab/contracts';
import type { Database } from '../db/database';
import { loadWorld } from './service';
import { runTool } from './assistant-session';
import type { ToolCall } from './assistant-session';
import { mergeWorldSave } from './save-companion';

export type CreativeTurnMeta = { worldSave?: WorldSaveReceipt; nextStep?: NextStepAction };
const pendingTurnMeta = new Map<string, CreativeTurnMeta>();

/** 46：DSH 内核一轮内记下的 worldSave / nextStep，挂到本轮 assistant/message 上后即清。 */
export function takeCreativeTurnMeta(runId: string): CreativeTurnMeta | null {
  const found = pendingTurnMeta.get(runId);
  if (!found) return null;
  pendingTurnMeta.delete(runId);
  return found;
}

export function clearCreativeTurnMeta(runId: string): void {
  pendingTurnMeta.delete(runId);
}

export type CreativeBridgeDeps = {
  db: Database;
  download?: import('./download').DownloadDeps;
  web?: { baseUrl: string; apiKey: string } | null;
  vision?: { apiKey: string; model?: string } | null;
  /** 49：04 素材与出图/出片依赖（解语花全工具）。 */
  vault?: import('./companion-vault-tools').CompanionVaultDeps;
};

const roleOf = (input: Record<string, unknown>): CreativeRole =>
  input.role === 'companion'
    ? 'companion'
    : input.role === 'writer'
      ? 'writer'
      : input.role === 'director'
        ? 'director'
        : 'advisor';

export async function runCreativeTool(
  deps: CreativeBridgeDeps,
  claims: { account: string; dossier: string; run: string },
  call: ToolCall,
): Promise<{ text: string; ok?: boolean; refs: unknown[]; image?: { mime: string; base64: string } }> {
  // 每次调用重读 run.input，续聊事务补齐的 placeId 当轮就能用。
  const meta = await deps.db.withAccount(claims.account, async (client) => {
    const row = (
      await client.query<{ mode: string; input: Record<string, unknown>; turns: string }>(
        `select r.mode, r.input,
                (select count(*) from dsh_turn t where t.run_id=r.id)::text as turns
           from run r where r.account_id=$1 and r.id=$2`,
        [claims.account, claims.run],
      )
    ).rows[0];
    const world = await loadWorld(client, claims.account, claims.dossier);
    return { row, baseRevision: world.revision };
  });
  const input = meta.row?.input ?? {};
  const role = roleOf(input);
  const turnNo = Number(meta.row?.turns ?? 0);
  return deps.db.withAccount(claims.account, async (client) => {
    const outcome = await runTool(
      {
        client: client as pg.PoolClient,
        account: claims.account,
        dossier: claims.dossier,
        context: {
          dossierId: claims.dossier,
          workId: typeof input.workId === 'string' ? input.workId : null,
          sceneId: typeof input.sceneId === 'string' ? input.sceneId : null,
          placeId: typeof input.placeId === 'string' ? input.placeId : null,
          ...(typeof input.face === 'string' ? { face: input.face as import('@reinlab/contracts').CreativeFace } : {}),
          ...(typeof input.shotId === 'string' ? { shotId: input.shotId } : {}),
          ...(typeof input.entityId === 'string' ? { entityId: input.entityId } : {}),
          ...(typeof input.assetId === 'string' ? { assetId: input.assetId } : {}),
          autonomyMode: input.autonomyMode === 'auto' ? 'auto' : 'ask',
        },
        role,
        runId: claims.run,
        turn: turnNo,
        baseRevision: meta.baseRevision,
        ...(typeof input.about === 'string' ? { about: input.about } : {}),
        ...(deps.download ? { download: deps.download } : {}),
        ...(deps.web ? { web: deps.web } : {}),
        ...(deps.vision ? { vision: deps.vision } : {}),
        ...(deps.vault ? { vault: deps.vault } : {}),
        db: deps.db,
        proposals: [],
      },
      call,
    );
    if (outcome.worldSave || outcome.nextStep) {
      const cur = pendingTurnMeta.get(claims.run) ?? {};
      if (outcome.worldSave) cur.worldSave = mergeWorldSave(cur.worldSave, outcome.worldSave);
      if (outcome.nextStep && !cur.nextStep) cur.nextStep = outcome.nextStep;
      pendingTurnMeta.set(claims.run, cur);
    }
    return {
      text: outcome.text,
      ...(outcome.ok !== undefined ? { ok: outcome.ok } : {}),
      refs: outcome.refs,
      ...(outcome.image ? { image: outcome.image } : {}),
    };
  });
}

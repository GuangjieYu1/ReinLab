/** DSH 内核工具入口：creative.* 调用回到控制面的既有 runTool，不重写业务。 */
import type pg from 'pg';
import type { Database } from '../db/database';
import { loadWorld } from './service';
import { runTool } from './assistant-session';
import type { ToolCall } from './assistant-session';

export type CreativeBridgeDeps = {
  db: Database;
  download?: import('./download').DownloadDeps;
  web?: { baseUrl: string; apiKey: string } | null;
  vision?: { apiKey: string; model?: string } | null;
};

const roleOf = (input: Record<string, unknown>): 'advisor' | 'writer' | 'director' =>
  input.role === 'writer' ? 'writer' : input.role === 'director' ? 'director' : 'advisor';

export async function runCreativeTool(
  deps: CreativeBridgeDeps,
  claims: { account: string; dossier: string; run: string },
  call: ToolCall,
): Promise<{ text: string; ok?: boolean; refs: unknown[]; image?: { mime: string; base64: string } }> {
  // 每次调用重读 run.input，续聊事务补齐的 placeId 当轮就能用。
  const meta = await deps.db.withAccount(claims.account, async (client) => {
    const row = (
      await client.query<{ mode: string; input: Record<string, unknown> }>(
        'select mode, input from run where account_id=$1 and id=$2',
        [claims.account, claims.run],
      )
    ).rows[0];
    await loadWorld(client, claims.account, claims.dossier);
    return row;
  });
  const input = meta?.input ?? {};
  const role = roleOf(input);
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
        },
        role,
        runId: claims.run,
        ...(typeof input.about === 'string' ? { about: input.about } : {}),
        ...(deps.download ? { download: deps.download } : {}),
        ...(deps.web ? { web: deps.web } : {}),
        ...(deps.vision ? { vision: deps.vision } : {}),
        db: deps.db,
        proposals: [],
      },
      call,
    );
    return {
      text: outcome.text,
      ...(outcome.ok !== undefined ? { ok: outcome.ok } : {}),
      refs: outcome.refs,
      ...(outcome.image ? { image: outcome.image } : {}),
    };
  });
}

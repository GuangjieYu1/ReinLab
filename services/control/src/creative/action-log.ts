/** 41：按钮流程只记一行结果（作者视角的「做了什么」），供会话投递。 */
import type pg from 'pg';
import type { Database } from '../db/database';

export async function recordCreativeAction(
  db: Database,
  account: string,
  dossier: string,
  note: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db.withAccount(account, async (client: pg.PoolClient) => {
    const revision = (
      await client.query<{ revision: number }>(
        'select revision from creative_world where account_id=$1 and dossier_id=$2',
        [account, dossier],
      )
    ).rows[0]?.revision;
    if (revision === undefined) return;
    await client.query(
      `insert into creative_op(account_id,dossier_id,revision,actor,op,summary,detail)
       values($1,$2,$3,'user','action',$4,$5::jsonb)`,
      [account, dossier, revision, note, JSON.stringify({ ...detail, note })],
    );
  });
}

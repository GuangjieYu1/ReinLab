/**
 * 41 第二批回填工具。2a 只演练：
 *   tsx services/control/scripts/asset-backfill.ts --dossier <id> --dry-run
 * 2b 之后去掉 --dry-run 才写库（目前尚未实现写库）。
 */
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { applyLegacyAssets, mirrorAssets, planLegacyAssets } from '../src/creative/asset-backfill';

const args = process.argv.slice(2);
const dossier = args[args.indexOf('--dossier') + 1];
const dryRun = args.includes('--dry-run');
if (!dossier) {
  console.error('用法：--dossier <id> --dry-run');
  process.exit(1);
}
const apply = args.includes('--apply');
if (!dryRun && !apply) {
  console.error('用法：--dossier <id> --dry-run 或 --apply');
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: process.env.ASSET_DB_URL ?? 'postgres://postgres:postgres@127.0.0.1:54322/postgres',
});
const client = await pool.connect();
const account = (await client.query("select account_id from creative_world where dossier_id=$1", [dossier])).rows[0]?.account_id;
if (!account) {
  console.error('找不到这个档案的世界观。');
  process.exit(1);
}
const result = await planLegacyAssets(client, { account, dossier });
if (apply) {
  const title = (await client.query<{ title: string }>("select document->>'title' title from creative_world where dossier_id=$1", [dossier])).rows[0]?.title ?? dossier;
  await client.query('begin');
  try {
    const applied = await applyLegacyAssets(client, { account, dossier, title }, result.planned);
    await client.query('commit');
    const mirrored = await mirrorAssets(client, { account, dossier, title }, result.planned);
    console.log('写库完成', JSON.stringify(applied));
    console.log('镜像', JSON.stringify(mirrored));
  } catch (error) {
    await client.query('rollback');
    console.error('回填失败：', (error as Error).message);
    process.exit(1);
  }
  const counts = await client.query(
    "select (select count(*) from asset where dossier_id=$1) assets, (select count(*) from asset_version v join asset a on a.id=v.asset_id where a.dossier_id=$1) versions, (select count(*) from asset_folder where dossier_id=$1) folders, (select count(*) from asset_ref r join asset a on a.id=r.asset_id where a.dossier_id=$1) refs",
    [dossier],
  );
  console.log('新表条数', JSON.stringify(counts.rows[0]));
}

const byKind: Record<string, number> = {};
for (const item of result.planned) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
console.log('档案', dossier, '｜账号', account);
console.log('旧数据条数', JSON.stringify(result.counts));
console.log('计划素材', result.planned.length, '｜按 kind', JSON.stringify(byKind), '｜引用', result.refs);

const sample = (folderPrefix: string, n = 5) => result.planned.filter((item) => item.folder.startsWith(folderPrefix)).slice(0, n);
const categories: [string, string][] = [
  ['图片/视频文件', ''],
  ['文本/GeoJSON', '文本/'],
  ['人物形象', '原画/人物'],
  ['下载素材', '视频/参考'],
];
const allSamples: { legacyRef: string; assetId: string; name: string; previewUrl: string | null }[] = [];
for (const [label, prefix] of categories) {
  const items = prefix === '' ? result.planned.filter((item) => item.legacyRef.startsWith('creative_image_file:')).slice(0, 5) : sample(prefix);
  console.log(`\n## ${label}（${items.length} 条样例）`);
  for (const item of items) {
    console.log(`${item.legacyRef}  →  ${item.assetId}  ｜${item.name} ｜${item.folder}`);
  }
  const linkSample = items.find((item) => item.previewUrl);
  if (linkSample) allSamples.push(linkSample);
}

// 旧预览链接实测（用 B 账号登录态）
const env: Record<string, string> = {};
try {
  for (const line of readFileSync(join(homedir(), '.local/state/reinlab/803a04fcd69a/verification-users.env'), 'utf8').split('\n')) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  if (env.B_EMAIL && env.B_PASSWORD) {
    const control = 'http://127.0.0.1:3001';
    const headers = (extra: Record<string, string> = {}) => ({ Origin: control, 'Content-Type': 'application/json', 'X-ReinLab-CSRF': '1', ...extra });
    const login = await fetch(`${control}/auth/login`, { method: 'POST', headers: headers(), body: JSON.stringify({ email: env.B_EMAIL, password: env.B_PASSWORD }) });
    const cookie = login.headers.getSetCookie().map((item) => item.split(';')[0]).find((item) => item.startsWith('rl_session='))!;
    console.log('\n## 旧预览链接');
    for (const item of allSamples.slice(0, 5)) {
      const response = await fetch(`${control}${item.previewUrl}`, { headers: headers({ Cookie: cookie }), redirect: 'follow' });
      console.log(`${item.previewUrl}  →  ${response.status} ${response.headers.get('content-type') ?? ''}`);
    }
  }
} catch {
  console.log('\n（没有登录态，跳过链接实测）');
}
await client.release();
await pool.end();

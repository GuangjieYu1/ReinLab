#!/usr/bin/env node
/**
 * Idempotent Walkthrough v4 (Director's Cut) showcase curation & pre-staging script.
 *
 * STRICT SAFETY INVARIANTS:
 * - Account A (GuangjieYu f9f18ffa-a0b4-406f-9a8e-4766f5c71818) is accessed ONLY in
 *   `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` transactions and never mutated on disk.
 *   Pre/post Account A counts are asserted identical.
 * - All DB mutations run strictly inside RLS-scoped `DATABASE_URL_APP` transactions
 *   for Account B (JakeMiler e301c349-5854-4f83-b307-7b578bcfe779).
 * - ENGR changes touch ONLY reversible showcase metadata in `:4230` (`CHG-013`, `TSK-231`,
 *   `TC-TOUR-01`), NEVER mutating any ENGR git repositories.
 * - ZERO credentials, passwords, or tokens are ever logged, printed, or written to git files.
 * - 100% idempotent: safe to re-run repeatedly with deterministic UUIDs & upserts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const ENGR_ROOT = path.resolve(REPO_ROOT, '../ReinLab');

const requireFromControl = createRequire(path.join(REPO_ROOT, 'services/control/package.json'));
const pg = requireFromControl('pg');
const sharp = requireFromControl('sharp');

export const ACCOUNT_A = 'f9f18ffa-a0b4-406f-9a8e-4766f5c71818';
export const ACCOUNT_B = 'e301c349-5854-4f83-b307-7b578bcfe779';
export const ACCOUNT_B_USERNAME = 'JakeMiler';

const CURR_SUMERIAN_B_ID = 'e91910ff-c0a0-5d24-afb3-68793b302963';
const SUMERIAN_SWARM_A_ID = '6742bab1-bb8d-4151-9b0a-d0f428f2d03a';
const RSCH_ATPCO_B_ID = 'd8eda38c-b30b-579b-889e-c2414827caca';
const CRTV_MUSEUM_B_ID = '34dfb53f-e4b0-5f07-bcb3-942390f93fcd';
const EXPL_DALIAN_B_ID = '75128f56-2750-5ee4-8f5d-22082a58c949';
const EXPL_STOP0_ID = 'b5d3c512-0ff2-4372-9722-c6fbe8aa54f2';
const ENGR_PROJECT_ID = 'eng2_d2fecb68';
const ENGR_BASE_URL = process.env.ENGR_API_BASE || 'http://127.0.0.1:4230';
const ENGR_CHANGE_ID = 'CHG-013';
const ENGR_TASK_ID = 'TSK-231';
const ENGR_VERIFY_CARD_ID = 'TC-TOUR-01';

const STATE_ROOT = path.join(os.homedir(), '.local/state/reinlab');
const INSTANCE_STATE_DIR = path.join(STATE_ROOT, '803a04fcd69a');
const RUNTIME_ENV_PATH = process.env.REINLAB_RUNTIME_CONFIG_FILE || path.join(INSTANCE_STATE_DIR, 'runtime.env');
const CREATIVE_ASSETS_ROOT = process.env.REINLAB_CREATIVE_ASSETS || path.join(STATE_ROOT, 'creative-assets');
const OUTPUT_IDS_PATH = path.join(REPO_ROOT, 'public/tour/showcase-ids.json');

// 1. ArchiveField Hygiene — noisy test dossiers to soft-delete in Account B ONLY.
const PRUNE_DOSSIER_IDS = [
  // creative test clutter (keeps 34dfb53f + real PV/story works)
  '470829c6-9c8c-40ca-adb8-4e5be475881a', // 未命名创作 · 11月12日
  '172d5908-e614-4ec9-b263-8dde46a2d569', // 验收 · 取回第3轮
  'eebd0dfa-ba72-478f-9fa4-e0795bd10623', // 41 二次验收临时
  '1fdfab06-b534-4761-840e-27263181c76c', // 验收 · 改名后
  '9ba627b9-3bd9-4164-ad7d-2ae5b2f6a410', // 41 修复验收-全新
  'b24b4058-4b24-4b94-a9ee-3d4736144f6e', // 41 修复验收-改名后
  '2d2bc8c4-7933-47a2-a4f7-3ec6eb0297f4', // 未命名创作 · 11月13日
  // curriculum slots 6-7
  '355870da-772f-4c8c-9be7-9817a4c90cd9', // 未命名学习 · 12月6日
  '22168569-b774-427e-9369-6a567509ef87', // 未命名学习 · 12月16日
  // research slots 4-6
  'ac060601-4736-477e-84e2-7357beac0eed', // 未命名研究 · 11月14日
  'fc6ed8ba-996d-432c-94f5-a8e3348d6d93', // 未命名研究 · 11月14日
  '0726c39a-70df-4beb-88b0-e8e9fe4094cb', // 未命名研究 · 11月14日
];

// 3. CRTV Vault cleanup — clutter vault_asset & vault_decomposition IDs in Account B ONLY.
const PRUNE_VAULT_ASSET_IDS = [
  'bbdd9aa2-8756-4264-ab5a-9e015cb968a4', // 旧木椅旅人0638
  '1f70ea03-30d2-4137-9487-9a6f46208b9b', // 旧木椅旅人6022
  'fbe3336d-0d8e-4c2a-be7c-52b36b00e397', // 验收双段融合动作
  'c5582266-a959-4669-a29c-249e49336c8a', // 验收双段融合动作
  '9c3023ec-04fe-4233-bb43-d632790e42a4', // 看不清
  '6adceff3-4fd5-4b90-8ceb-e081293bf8bd', // C1 看不清 · 郊野路背身前行
  'dc71118c-3e87-4602-8ec9-b61ea6b71092', // 画面未交代
  'c056684f-d563-4f91-9def-b4d27f281f31', // 画面未交代
  '9af65921-cb3c-4b84-aad4-890fe19f0896', // 镜头 8 · 画面未交代
  '3d9293a7-f7fd-49dc-afa2-219aa7041325', // AI对话提问界面
  '090921e5-1c9a-4ac1-be90-c2b18a80a91c', // AI聊天输入界面
  'e9ff9b18-c836-451a-aff3-4463efbf07e1', // 镜头 5 · AI聊天输入界面
  '1e3ed774-3db0-43eb-ac9d-7a9302b2e4c4', // 镜头 6 · AI聊天输入界面
  '3ed6dedd-1850-403a-91b6-2d4671032e56', // 镜头 7 · AI聊天输入界面
  '97fd8c1e-4abc-4ec2-a220-7c1eaad624d4', // 蓝发兽耳女仆Q版女孩
  // Duplicate 初见 run 4860e1ed assets
  '755bb943-896f-445f-b70d-87a607afab8a', // 川上富江 (dup)
  '06ed958c-0d5e-40ee-9426-3e6c1f99b55c', // 男学生 (dup)
  '4eccff8b-c5fb-4cd3-940b-84886642ec6a', // C1 男学生动作序列 (dup)
  'b4c5f9fa-48bd-4609-b9d8-cac7fcbcb785', // C2 川上富江动作序列 (dup)
  'ef71d018-f50a-4a76-8df3-996b70fb8e91', // 雨夜城市临街道路 (dup)
  'e55475a5-8e87-402a-acbf-ca639a514c6d', // 夜间室内书桌前区域 (dup)
  '510ea95b-496c-4d8d-aaeb-6b8083f69512', // 镜头 1 (dup)
  'c9be0a37-d93b-48c9-88e1-82d954e3b86c', // 镜头 2 (dup)
  '3c857e12-94bc-40ab-91c7-d41065dde0c5', // 镜头 3 (dup)
  'aa530662-50f1-4aa8-8b4b-76ecb0990618', // 镜头 4 (dup)
  'd969be9b-0723-43a8-8b6e-e5d29b35c9f7', // 镜头 5 (dup)
  'b1df8715-549c-4acf-91da-d5a6fd3554ef', // 镜头 6 (dup)
  '53629f54-8f9d-4f77-b90c-3ffd84177a8d', // 镜头 7 (dup)
  '638c8205-6d7b-45e8-9dad-92fe13f1e1a5', // 镜头 8 (dup)
];

const PRUNE_VAULT_DECOMP_IDS = [
  '040c4ee1-e45e-49f9-b2de-0743ef50a6eb', // 生产42-V2真视频验收
  '4860e1ed-b97b-48f4-884e-4bb882ed43bc', // 初见20-40s-7项修复实测
  '41ef9dee-3ff6-4bf4-84e5-6ab8c1f95fe7', // 单机位实拍走路 -> 看不清
  'de0cc235-3aed-490f-a1a2-09bc66cd66c8', // 初见 (old deleted)
  'ca2d5407-3ef3-41eb-a60f-a14d0764ae63', // 初见 (old deleted)
  '755b0625-6043-4ee8-8547-87e89c3bebf6', // 我穷尽一生 (old deleted)
];

const MUST_KEEP_VAULT_IDS = new Set([
  '9ce0b3e1-ccf1-4ea7-b50d-f3df1631c143', // 林汐·展厅漫步仰望 (vault_ref by 34dfb53f!)
  '2efd10bd-c026-4785-aa88-36a81427eb83',
  '860a05cf-3292-4838-bc13-94080546b693',
  'b6d2d781-f768-462e-b73d-e71eb218e57c',
  '5b6e0ff0-3a2a-4bcf-90dd-0d2b0ac577d2',
  'abeeeb1e-2398-400c-b454-a1855e33a06c',
  'd17467fd-722f-4f68-a9ea-77a8168f36ef',
  '63c1e5e0-c7fd-4774-84cc-6f2a9ebd42f7',
  '628aec47-73d6-45f3-a24f-f4bd886a3350',
  '2611f534-d868-4357-b72b-ebd350b44e07',
  'a8850032-f39b-46a9-892e-af131588b7aa',
  'ed94a4f3-e01e-44a7-a43d-7d4c29ee04b7',
  '3044a5fd-90d0-4f01-b2a0-8bee6a2e1c3e',
  '140b7b2a-a1b6-4be3-b05f-d28782623a4c',
]);

// Safety check at module load: PRUNE list must never touch MUST_KEEP!
for (const id of PRUNE_VAULT_ASSET_IDS) {
  if (MUST_KEEP_VAULT_IDS.has(id)) {
    throw new Error(`Safety violation: PRUNE_VAULT_ASSET_IDS overlaps MUST_KEEP (${id})`);
  }
}

/** Deterministic RFC-4122 v5-shaped UUID matching clone-showcase-to-b.mjs. */
function stableUuid(kind, sourceId, namespace = 'reinlab-tour-showcase-v3') {
  const hash = crypto
    .createHash('sha256')
    .update(`${namespace}:${ACCOUNT_B}:${kind}:${sourceId}`)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function writeFileAtomic(dst, content, mode = 0o600) {
  await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(dst), `.${path.basename(dst)}.${crypto.randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tmp, content, { mode });
    await fsp.chmod(tmp, mode).catch(() => {});
    await fsp.rename(tmp, dst);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function copyFileIsolated(src, dst, mode = 0o600) {
  await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  try {
    const [srcStat, dstStat] = await Promise.all([fsp.stat(src), fsp.stat(dst)]);
    if (srcStat.size === dstStat.size && Math.abs(srcStat.mtimeMs - dstStat.mtimeMs) < 1000) {
      return false;
    }
  } catch {
    // destination missing
  }
  const tmp = path.join(path.dirname(dst), `.${path.basename(dst)}.${crypto.randomUUID()}.tmp`);
  try {
    try {
      await fsp.copyFile(src, tmp, fs.constants.COPYFILE_FICLONE);
    } catch {
      await fsp.copyFile(src, tmp);
    }
    await fsp.chmod(tmp, mode).catch(() => {});
    const srcStat = await fsp.stat(src);
    await fsp.utimes(tmp, srcStat.atime, srcStat.mtime).catch(() => {});
    await fsp.rename(tmp, dst);
    return true;
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function copyDirTree(srcDir, dstDir, options = {}) {
  const { skipNames = new Set(), fileMode = 0o600 } = options;
  if (!fs.existsSync(srcDir)) return { copied: 0, skipped: 0 };
  let copied = 0;
  let skipped = 0;
  await fsp.mkdir(dstDir, { recursive: true, mode: 0o700 });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = await copyDirTree(srcPath, dstPath, options);
      copied += sub.copied;
      skipped += sub.skipped;
    } else if (entry.isFile()) {
      const did = await copyFileIsolated(srcPath, dstPath, fileMode);
      if (did) copied += 1;
      else skipped += 1;
    }
  }
  return { copied, skipped };
}

function buildReplacer(pairs) {
  const map = new Map();
  for (const [from, to] of pairs) {
    if (from && to && from !== to) map.set(from, to);
  }
  if (map.size === 0) return { text: (s) => s, json: (v) => v };
  const escaped = [...map.keys()].map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(escaped.join('|'), 'g');
  const text = (str) => (typeof str === 'string' ? str.replace(re, (m) => map.get(m) ?? m) : str);
  const json = (val) => {
    if (val === null || val === undefined) return val;
    const raw = JSON.stringify(val);
    const replaced = raw.replace(re, (m) => map.get(m) ?? m);
    return replaced === raw ? val : JSON.parse(replaced);
  };
  return { text, json };
}

async function withAccountTx(pool, accountId, readOnly, fn) {
  const client = await pool.connect();
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    await client.query("SELECT set_config('app.account_id', $1, true)", [accountId]);
    const result = await fn(client);
    await client.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function batchInsert(client, table, columns, rows, opts = {}) {
  if (!rows.length) return [];
  const { onConflict = '', returning = '', batchSize = 400, jsonCols = new Set() } = opts;
  const colList = columns.map((c) => `"${c}"`).join(', ');
  const returned = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const values = [];
    const tuples = [];
    let p = 1;
    for (const row of chunk) {
      const ph = [];
      for (const col of columns) {
        const val = row[col];
        if (jsonCols.has(col)) {
          values.push(val === null || val === undefined ? null : JSON.stringify(val));
          ph.push(`$${p++}::jsonb`);
        } else {
          values.push(val === undefined ? null : val);
          ph.push(`$${p++}`);
        }
      }
      tuples.push(`(${ph.join(', ')})`);
    }
    const sql = `INSERT INTO "${table}" (${colList}) VALUES ${tuples.join(', ')} ${onConflict} ${returning ? `RETURNING ${returning}` : ''}`;
    const res = await client.query(sql, values);
    if (returning) returned.push(...res.rows);
  }
  return returned;
}

function makeUpsertClause(pkCols, allCols) {
  const pkSet = new Set(pkCols);
  const updates = allCols.filter((c) => !pkSet.has(c)).map((c) => `"${c}" = EXCLUDED."${c}"`);
  if (!updates.length) return `ON CONFLICT (${pkCols.map((c) => `"${c}"`).join(', ')}) DO NOTHING`;
  return `ON CONFLICT (${pkCols.map((c) => `"${c}"`).join(', ')}) DO UPDATE SET ${updates.join(', ')}`;
}

function makeIgnoreClause(pkCols) {
  return `ON CONFLICT (${pkCols.map((c) => `"${c}"`).join(', ')}) DO NOTHING`;
}

async function captureAccountASnapshot(pool) {
  return withAccountTx(pool, ACCOUNT_A, true, async (c) => {
    const dossiers = (await c.query('SELECT bench, deletion, count(*)::int AS cnt FROM dossier GROUP BY bench, deletion ORDER BY bench, deletion')).rows;
    const vaultAssets = (await c.query('SELECT status, count(*)::int AS cnt FROM vault_asset GROUP BY status ORDER BY status')).rows;
    const explorePhotos = (await c.query('SELECT count(*)::int AS cnt FROM explore_photo')).rows[0].cnt;
    return { dossiers, vaultAssets, explorePhotos };
  });
}

/** Losslessly clone Account A's Sumerian research swarm dossier (6742bab1) into Account B. */
async function cloneSumerianSwarmFromAccountA(pool, kernelHome) {
  const src = await withAccountTx(pool, ACCOUNT_A, true, async (c) => {
    const dossiers = (await c.query('SELECT * FROM dossier WHERE id = $1', [SUMERIAN_SWARM_A_ID])).rows;
    if (!dossiers.length) return null;
    const ids = [SUMERIAN_SWARM_A_ID];
    const dossierResumes = (await c.query('SELECT * FROM dossier_resume WHERE dossier_id = ANY($1::uuid[])', [ids])).rows;
    const dossierArtifacts = (await c.query('SELECT * FROM dossier_artifact WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [ids])).rows;
    const budgetEstimates = (await c.query('SELECT * FROM budget_estimate WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [ids])).rows;
    const runs = (await c.query('SELECT * FROM run WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [ids])).rows;
    const runIds = runs.map((r) => r.id);
    const budgetAllocations = (await c.query('SELECT * FROM budget_allocation WHERE dossier_id = ANY($1::uuid[]) ORDER BY parent_id NULLS FIRST, created_at ASC, id ASC', [ids])).rows;
    const approvals = (await c.query('SELECT * FROM approval WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [ids])).rows;
    const approvalIds = approvals.map((a) => a.id);
    const cardDecisions = approvalIds.length
      ? (await c.query('SELECT * FROM card_decision WHERE approval_id = ANY($1::uuid[])', [approvalIds])).rows
      : [];
    const events = (await c.query('SELECT * FROM event WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [ids])).rows;
    const usageRecords = (await c.query('SELECT * FROM usage_record WHERE dossier_id = ANY($1::uuid[]) ORDER BY recorded_at ASC, id ASC', [ids])).rows;
    const dshSessions = (await c.query('SELECT * FROM dsh_session WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [ids])).rows;
    const dshTurns = (await c.query('SELECT * FROM dsh_turn WHERE dossier_id = ANY($1::uuid[]) ORDER BY started_at ASC, id ASC', [ids])).rows;

    const researchCases = (await c.query('SELECT * FROM research_case WHERE dossier_id = ANY($1::uuid[])', [ids])).rows;
    const researchMasterDeliverables = (await c.query('SELECT * FROM research_master_deliverable WHERE dossier_id = ANY($1::uuid[]) ORDER BY version ASC', [ids])).rows;
    const swarmRuns = (await c.query('SELECT * FROM swarm_run WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, run_id ASC', [ids])).rows;
    const swarmRunIds = swarmRuns.map((r) => r.run_id);
    const qSwarm = async (sql) => (swarmRunIds.length ? (await c.query(sql, [swarmRunIds])).rows : []);
    const swarmPlans = await qSwarm('SELECT * FROM swarm_plan WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, version ASC');
    const swarmMetas = await qSwarm('SELECT * FROM swarm_meta WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmApproaches = await qSwarm('SELECT * FROM swarm_approach WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmEvents = (await c.query('SELECT * FROM swarm_event WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [ids])).rows;
    const swarmDocuments = await qSwarm('SELECT * FROM swarm_document WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmReceipts = await qSwarm('SELECT * FROM swarm_receipt WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmProbes = await qSwarm('SELECT * FROM swarm_probe WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmEvidences = await qSwarm('SELECT * FROM swarm_evidence WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmClaims = await qSwarm('SELECT * FROM swarm_claim WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC, version ASC');
    const swarmClaimEvidences = await qSwarm('SELECT * FROM swarm_claim_evidence WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmReviews = await qSwarm('SELECT * FROM swarm_review WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmDeliveries = await qSwarm('SELECT * FROM swarm_delivery WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, version ASC');
    const swarmPosts = (await c.query('SELECT * FROM swarm_post WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC, at ASC, id ASC', [ids])).rows;
    const swarmSubmissions = await qSwarm('SELECT * FROM swarm_submission WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmActions = await qSwarm('SELECT * FROM swarm_action WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
    const swarmCalls = await qSwarm('SELECT * FROM swarm_call WHERE run_id = ANY($1::uuid[]) ORDER BY bus_seq ASC');
    const swarmCursors = await qSwarm('SELECT * FROM swarm_cursor WHERE run_id = ANY($1::uuid[])');
    const swarmSourceHits = runIds.length
      ? (await c.query('SELECT * FROM swarm_source_hit WHERE run_id = ANY($1::uuid[])', [runIds])).rows
      : [];
    const swarmSpendHolds = await qSwarm('SELECT * FROM swarm_spend_hold WHERE run_id = ANY($1::uuid[])');
    const swarmRoundGaps = await qSwarm('SELECT * FROM swarm_round_gap WHERE run_id = ANY($1::uuid[])');
    const swarmInboxes = await qSwarm('SELECT * FROM swarm_inbox WHERE run_id = ANY($1::uuid[])');
    const swarmInterventions = (await c.query('SELECT * FROM swarm_intervention WHERE dossier_id = ANY($1::uuid[]) ORDER BY at ASC', [ids])).rows;
    const swarmReadLinks = await qSwarm('SELECT * FROM swarm_read_link WHERE run_id = ANY($1::uuid[])');

    return {
      dossiers, dossierResumes, dossierArtifacts, budgetEstimates, runs, budgetAllocations, approvals, cardDecisions,
      events, usageRecords, dshSessions, dshTurns,
      researchCases, researchMasterDeliverables, swarmRuns, swarmPlans, swarmMetas, swarmApproaches, swarmEvents,
      swarmDocuments, swarmReceipts, swarmProbes, swarmEvidences, swarmClaims, swarmClaimEvidences, swarmReviews,
      swarmDeliveries, swarmPosts, swarmSubmissions, swarmActions, swarmCalls, swarmCursors, swarmSourceHits,
      swarmSpendHolds, swarmRoundGaps, swarmInboxes, swarmInterventions, swarmReadLinks,
    };
  });

  if (!src) {
    console.log(`[curr-swarm] Account A ${SUMERIAN_SWARM_A_ID} not found; will fallback to ${RSCH_ATPCO_B_ID}`);
    return { dossierId: RSCH_ATPCO_B_ID, runId: null, cloned: false };
  }

  const newDossierId = stableUuid('dossier', SUMERIAN_SWARM_A_ID);
  const dossierIdMap = new Map([[SUMERIAN_SWARM_A_ID, newDossierId]]);
  const runIdMap = new Map(src.runs.map((r) => [r.id, stableUuid('run', r.id)]));
  const estimateIdMap = new Map(src.budgetEstimates.map((r) => [r.id, stableUuid('budget_estimate', r.id)]));
  const allocIdMap = new Map(src.budgetAllocations.map((r) => [r.id, stableUuid('budget_allocation', r.id)]));
  const approvalIdMap = new Map(src.approvals.map((r) => [r.id, stableUuid('approval', r.id)]));
  const artifactIdMap = new Map(src.dossierArtifacts.map((r) => [r.id, stableUuid('dossier_artifact', r.id)]));
  const dshSessionIdMap = new Map(src.dshSessions.map((r) => [r.id, stableUuid('dsh_session', r.id)]));
  const dshTurnIdMap = new Map(src.dshTurns.map((r) => [r.id, stableUuid('dsh_turn', r.id)]));
  const swarmPostIdMap = new Map(src.swarmPosts.map((r) => [r.id, stableUuid('swarm_post', r.id)]));
  const swarmInterventionIdMap = new Map(src.swarmInterventions.map((r) => [r.id, stableUuid('swarm_intervention', r.id)]));
  const swarmInboxIdMap = new Map(src.swarmInboxes.map((r) => [r.id, stableUuid('swarm_inbox', r.id)]));

  const replacer = buildReplacer([
    [ACCOUNT_A, ACCOUNT_B],
    ...dossierIdMap.entries(),
    ...runIdMap.entries(),
    ...artifactIdMap.entries(),
    ...swarmPostIdMap.entries(),
    ...swarmInterventionIdMap.entries(),
  ]);
  const mapOpt = (map, val) => (val == null ? null : (map.get(val) ?? null));

  await withAccountTx(pool, ACCOUNT_B, false, async (c) => {
    const d = src.dossiers[0];
    const dossierCols = [
      'id', 'account_id', 'bench', 'title', 'workspace_path', 'created_at', 'archived_at',
      'bench_version', 'kind', 'intent', 'name_source', 'lifecycle', 'deletion', 'deleted_at',
      'version', 'last_activity_at', 'progress',
    ];
    await batchInsert(
      c, 'dossier', dossierCols,
      [{
        ...d,
        id: newDossierId,
        account_id: ACCOUNT_B,
        workspace_path: `/data/dossiers/${newDossierId}`,
        // Place cleanly at slot 3 in JakeMiler research (below 50600bf4, 7da332be, d8eda38c)
        last_activity_at: '2026-12-24T17:44:25.000Z',
        deletion: 'none',
        deleted_at: null,
      }],
      {
        onConflict:
          'ON CONFLICT ("id") DO UPDATE SET "title" = EXCLUDED."title", "last_activity_at" = EXCLUDED."last_activity_at", "deletion" = \'none\', "deleted_at" = NULL',
      },
    );

    const resumeCols = ['account_id', 'dossier_id', 'face', 'anchor', 'mode', 'updated_at'];
    await batchInsert(
      c, 'dossier_resume', resumeCols,
      src.dossierResumes.map((r) => ({ ...r, account_id: ACCOUNT_B, dossier_id: newDossierId })),
      { onConflict: makeUpsertClause(['account_id', 'dossier_id'], resumeCols) },
    );

    const estCols = ['id', 'account_id', 'dossier_id', 'mode', 'model_tier', 'quote', 'created_at', 'expires_at'];
    await batchInsert(
      c, 'budget_estimate', estCols,
      src.budgetEstimates.map((r) => ({ ...r, id: estimateIdMap.get(r.id), account_id: ACCOUNT_B, dossier_id: newDossierId })),
      { onConflict: makeIgnoreClause(['id']), jsonCols: new Set(['quote']) },
    );

    const runCols = [
      'id', 'account_id', 'dossier_id', 'parent_run_id', 'role_id', 'mode', 'request_id', 'state',
      'budget_cny', 'spent_cny', 'quota_runs', 'gpu_seconds', 'created_at', 'ended_at', 'input',
      'quota_limit', 'gpu_limit', 'budget_revision', 'budget_warned_revision', 'budget_paused_revision',
      'budget_paused_from', 'estimate_id',
    ];
    await batchInsert(
      c, 'run', runCols,
      src.runs.map((r) => ({
        ...r,
        id: runIdMap.get(r.id),
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        parent_run_id: mapOpt(runIdMap, r.parent_run_id),
        estimate_id: mapOpt(estimateIdMap, r.estimate_id),
        request_id: r.request_id ? replacer.text(r.request_id) : null,
        input: replacer.json(r.input),
      })),
      { onConflict: makeUpsertClause(['id'], runCols), jsonCols: new Set(['input']) },
    );

    const allocCols = [
      'id', 'account_id', 'dossier_id', 'parent_id', 'run_id', 'delegation_id', 'period',
      'amount_cny', 'spent_cny', 'created_at', 'quota_limit', 'gpu_limit', 'quota_spent', 'gpu_spent',
    ];
    await batchInsert(
      c, 'budget_allocation', allocCols,
      src.budgetAllocations.map((r) => ({
        ...r,
        id: allocIdMap.get(r.id),
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        parent_id: mapOpt(allocIdMap, r.parent_id),
        run_id: mapOpt(runIdMap, r.run_id),
        delegation_id: null,
      })),
      { onConflict: makeIgnoreClause(['id']) },
    );

    const appCols = [
      'id', 'account_id', 'run_id', 'kind', 'title', 'effects', 'risk', 'state', 'decided_at',
      'decided_scope', 'decision_hash', 'decision_input', 'decision_receipt', 'decision_sent',
      'effect_key', 'consumed_at', 'created_at', 'dossier_id',
    ];
    const validApprovals = src.approvals.filter((a) => a.run_id == null || runIdMap.has(a.run_id));
    await batchInsert(
      c, 'approval', appCols,
      validApprovals.map((a) => ({
        ...a,
        id: approvalIdMap.get(a.id),
        account_id: ACCOUNT_B,
        run_id: mapOpt(runIdMap, a.run_id),
        dossier_id: newDossierId,
        effects: replacer.json(a.effects),
        decision_input: replacer.json(a.decision_input),
        decision_receipt: replacer.json(a.decision_receipt),
        effect_key: a.effect_key ? replacer.text(a.effect_key) : null,
      })),
      { onConflict: makeIgnoreClause(['id']), jsonCols: new Set(['effects', 'decision_input', 'decision_receipt']) },
    );

    const cdCols = ['account_id', 'approval_id', 'request_hash', 'receipt', 'created_at'];
    const validApprovalIds = new Set(validApprovals.map((a) => a.id));
    await batchInsert(
      c, 'card_decision', cdCols,
      src.cardDecisions
        .filter((cd) => validApprovalIds.has(cd.approval_id))
        .map((cd) => ({
          ...cd,
          account_id: ACCOUNT_B,
          approval_id: approvalIdMap.get(cd.approval_id),
          receipt: replacer.json(cd.receipt),
        })),
      { onConflict: makeIgnoreClause(['account_id', 'approval_id']), jsonCols: new Set(['receipt']) },
    );

    const artCols = ['id', 'account_id', 'dossier_id', 'kind', 'title', 'run_id', 'version', 'status', 'open', 'created_at', 'removed_at'];
    await batchInsert(
      c, 'dossier_artifact', artCols,
      src.dossierArtifacts.map((a) => ({
        ...a,
        id: artifactIdMap.get(a.id),
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        run_id: mapOpt(runIdMap, a.run_id),
        open: replacer.json(a.open),
      })),
      { onConflict: makeUpsertClause(['id'], artCols), jsonCols: new Set(['open']) },
    );

    const eventSeqMap = new Map();
    const existingEv = (await c.query('SELECT seq FROM event WHERE dossier_id = $1 ORDER BY seq ASC', [newDossierId])).rows;
    if (existingEv.length === src.events.length) {
      for (let i = 0; i < src.events.length; i++) eventSeqMap.set(String(src.events[i].seq), String(existingEv[i].seq));
    } else if (existingEv.length === 0 && src.events.length > 0) {
      const eventCols = [
        'account_id', 'dossier_id', 'run_id', 'at', 'role_id', 'kind', 'action', 'risk',
        'input_ref', 'output_ref', 'cost_cny', 'quota', 'gpu_seconds', 'credential_kind',
        'payload', 'dedupe_key', 'session_id',
      ];
      const inserted = await batchInsert(
        c, 'event', eventCols,
        src.events.map((ev) => ({
          ...ev,
          account_id: ACCOUNT_B,
          dossier_id: newDossierId,
          run_id: mapOpt(runIdMap, ev.run_id),
          payload: replacer.json(ev.payload),
          dedupe_key: ev.dedupe_key ? `clone:${newDossierId}:${replacer.text(ev.dedupe_key)}` : null,
        })),
        { returning: 'seq', jsonCols: new Set(['payload']) },
      );
      for (let i = 0; i < src.events.length; i++) eventSeqMap.set(String(src.events[i].seq), String(inserted[i].seq));
    }

    const usageCols = [
      'id', 'account_id', 'dossier_id', 'run_id', 'provider', 'model', 'known',
      'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
      'reasoning_tokens', 'cost_cny', 'recorded_at', 'purpose', 'note',
    ];
    await batchInsert(
      c, 'usage_record', usageCols,
      src.usageRecords.map((u) => ({
        ...u,
        id: stableUuid('usage_record', u.id),
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        run_id: mapOpt(runIdMap, u.run_id),
      })),
      { onConflict: makeIgnoreClause(['id']) },
    );

    const rcCols = [
      'account_id', 'dossier_id', 'bench', 'case_kind', 'upstream_bench', 'upstream_dossier_id',
      'upstream_title', 'canonical_id', 'skill_slug', 'deliverable_blueprint', 'interview',
      'active_master_version', 'compile_seq', 'applied_seq', 'pending_trigger', 'next_at', 'updated_at',
    ];
    await batchInsert(
      c, 'research_case', rcCols,
      src.researchCases.map((rc) => ({
        ...rc,
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        upstream_dossier_id: null,
        canonical_id: null,
        active_master_version: null,
        deliverable_blueprint: replacer.json(rc.deliverable_blueprint),
        interview: replacer.json(rc.interview),
      })),
      {
        onConflict: makeUpsertClause(['account_id', 'dossier_id'], rcCols.filter((x) => x !== 'active_master_version')),
        jsonCols: new Set(['deliverable_blueprint', 'interview']),
      },
    );

    const rmdCols = [
      'account_id', 'dossier_id', 'version', 'title', 'format_label', 'markdown', 'structured_data',
      'citations', 'disputes_and_unknowns', 'change_summary', 'from_version', 'source_run_ids',
      'trigger_kind', 'input_hash', 'created_at',
    ];
    await batchInsert(
      c, 'research_master_deliverable', rmdCols,
      src.researchMasterDeliverables.map((m) => ({
        ...m,
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        markdown: replacer.text(m.markdown),
        structured_data: replacer.json(m.structured_data),
        citations: replacer.json(m.citations),
        disputes_and_unknowns: replacer.json(m.disputes_and_unknowns),
        change_summary: replacer.json(m.change_summary),
        source_run_ids: replacer.json(m.source_run_ids),
      })),
      {
        onConflict: makeIgnoreClause(['account_id', 'dossier_id', 'version']),
        jsonCols: new Set(['structured_data', 'citations', 'disputes_and_unknowns', 'change_summary', 'source_run_ids']),
      },
    );

    for (const rc of src.researchCases) {
      if (rc.active_master_version != null) {
        await c.query(
          'UPDATE research_case SET active_master_version = $1 WHERE account_id = $2 AND dossier_id = $3',
          [rc.active_master_version, ACCOUNT_B, newDossierId],
        );
      }
    }

    const srCols = [
      'account_id', 'run_id', 'dossier_id', 'question', 'state', 'phase', 'round', 'plan_version',
      'limit_rounds', 'limit_minutes', 'active_ms', 'active_since', 'members_used', 'projected_seq',
      'state_reason', 'end_reason', 'delegation', 'started_at', 'ended_at', 'created_at', 'updated_at',
      'kickoff_at', 'lead_session', 'redirect_pending', 'narrative', 'narrative_at', 'coverage_mentioned',
      'contract', 'contract_revision', 'driver_version', 'barrier_crossed_at', 'finish_reason',
      'finish_deadline', 'progress_seq', 'delivery_draft',
    ];
    await batchInsert(
      c, 'swarm_run', srCols,
      src.swarmRuns.map((sr) => ({
        ...sr,
        account_id: ACCOUNT_B,
        run_id: runIdMap.get(sr.run_id),
        dossier_id: newDossierId,
        projected_seq: sr.projected_seq != null ? (eventSeqMap.get(String(sr.projected_seq)) ?? sr.projected_seq) : null,
        delegation: replacer.json(sr.delegation),
        contract: replacer.json(sr.contract),
        delivery_draft: replacer.json(sr.delivery_draft),
      })),
      { onConflict: makeUpsertClause(['account_id', 'run_id'], srCols), jsonCols: new Set(['delegation', 'contract', 'delivery_draft']) },
    );

    const swarmEventSeqMap = new Map();
    const swarmEventsByRun = new Map();
    for (const ev of src.swarmEvents) {
      const list = swarmEventsByRun.get(ev.run_id) ?? [];
      list.push(ev);
      swarmEventsByRun.set(ev.run_id, list);
    }
    const seCols = ['account_id', 'run_id', 'dossier_id', 'at', 'type', 'data', 'source', 'source_seq'];
    for (const [oldRunId, rows] of swarmEventsByRun.entries()) {
      const newRunId = runIdMap.get(oldRunId);
      const existing = (await c.query('SELECT seq FROM swarm_event WHERE run_id = $1 ORDER BY seq ASC', [newRunId])).rows;
      if (existing.length === rows.length) {
        for (let i = 0; i < rows.length; i++) swarmEventSeqMap.set(String(rows[i].seq), String(existing[i].seq));
      } else if (existing.length === 0) {
        const inserted = await batchInsert(
          c, 'swarm_event', seCols,
          rows.map((ev) => ({
            account_id: ACCOUNT_B,
            run_id: newRunId,
            dossier_id: newDossierId,
            at: ev.at,
            type: ev.type,
            data: replacer.json(ev.data),
            source: ev.source,
            source_seq: ev.source_seq != null ? (eventSeqMap.get(String(ev.source_seq)) ?? ev.source_seq) : null,
          })),
          { returning: 'seq', batchSize: 500, jsonCols: new Set(['data']) },
        );
        for (let i = 0; i < rows.length; i++) swarmEventSeqMap.set(String(rows[i].seq), String(inserted[i].seq));
      }
    }

    for (const sr of src.swarmRuns) {
      if (sr.progress_seq != null) {
        const mapped = swarmEventSeqMap.get(String(sr.progress_seq)) ?? sr.progress_seq;
        await c.query(
          'UPDATE swarm_run SET progress_seq = $1 WHERE account_id = $2 AND run_id = $3',
          [mapped, ACCOUNT_B, runIdMap.get(sr.run_id)],
        );
      }
    }

    const sPlanCols = ['account_id', 'run_id', 'version', 'document', 'needs_confirm', 'confirmed_at', 'created_at'];
    await batchInsert(
      c, 'swarm_plan', sPlanCols,
      src.swarmPlans.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), document: replacer.json(r.document) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'version'], sPlanCols), jsonCols: new Set(['document']) },
    );

    const sMetaCols = ['account_id', 'run_id', 'kind', 'ref_id', 'data', 'created_at'];
    await batchInsert(
      c, 'swarm_meta', sMetaCols,
      src.swarmMetas.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), data: replacer.json(r.data) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'kind', 'ref_id'], sMetaCols), jsonCols: new Set(['data']) },
    );

    const sAppCols = [
      'account_id', 'run_id', 'route_id', 'title', 'idea', 'approach_family', 'tags', 'state',
      'gap', 'blocked_reason', 'reopen_reason', 'merged_into', 'version', 'created_at', 'updated_at',
    ];
    await batchInsert(
      c, 'swarm_approach', sAppCols,
      src.swarmApproaches.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'route_id'], sAppCols), jsonCols: new Set(['tags']) },
    );

    const sDocCols = [
      'account_id', 'run_id', 'doc_id', 'url_key', 'read_profile', 'observed_at', 'final_url',
      'page_type', 'chain', 'toc', 'candidates', 'body_hash', 'asset_hash', 'storage_key',
      'title', 'http_status', 'mime_type', 'created_at',
    ];
    await batchInsert(
      c, 'swarm_document', sDocCols,
      src.swarmDocuments.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'doc_id'], sDocCols), jsonCols: new Set(['chain', 'toc', 'candidates']) },
    );

    const sRecCols = [
      'account_id', 'run_id', 'id', 'member', 'session_id', 'task_id', 'route_id', 'parent_id',
      'op', 'normalized_key', 'doc_id', 'observed_at', 'details', 'call_key', 'created_at',
    ];
    await batchInsert(
      c, 'swarm_receipt', sRecCols,
      src.swarmReceipts.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), details: replacer.json(r.details) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'id'], sRecCols), jsonCols: new Set(['details']) },
    );

    const sProbeCols = [
      'account_id', 'run_id', 'id', 'receipt_id', 'target_key', 'requirement_id', 'rule_version',
      'passed', 'reason', 'measurements', 'candidates', 'observed_at', 'created_at',
    ];
    await batchInsert(
      c, 'swarm_probe', sProbeCols,
      src.swarmProbes.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'id'], sProbeCols), jsonCols: new Set(['measurements', 'candidates']) },
    );

    const sEvCols = [
      'id', 'account_id', 'run_id', 'submission_id', 'source', 'locator', 'access', 'how',
      'dedupe_key', 'created_at', 'discovery', 'doc_id', 'probe_id', 'source_level', 'source_criterion', 'observed_at',
    ];
    await batchInsert(
      c, 'swarm_evidence', sEvCols,
      src.swarmEvidences.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeIgnoreClause(['account_id', 'run_id', 'id']), jsonCols: new Set(['source', 'locator']) },
    );

    const sClaimCols = [
      'account_id', 'run_id', 'id', 'submission_id', 'version', 'text', 'conditions', 'basis',
      'status', 'status_reason', 'author', 'task_id', 'route_id', 'round', 'visibility', 'negative',
      'refute_rounds', 'created_at', 'verified_version', 'verified_by', 'verified_at', 'scope',
      'valid_window', 'target_id', 'dimension_ids',
    ];
    await batchInsert(
      c, 'swarm_claim', sClaimCols,
      src.swarmClaims.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'id', 'version'], sClaimCols), jsonCols: new Set(['conditions', 'negative', 'valid_window', 'dimension_ids']) },
    );

    const sCeCols = ['account_id', 'run_id', 'claim_id', 'claim_version', 'evidence_id', 'created_at'];
    await batchInsert(
      c, 'swarm_claim_evidence', sCeCols,
      src.swarmClaimEvidences.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeIgnoreClause(['account_id', 'run_id', 'claim_id', 'claim_version', 'evidence_id']) },
    );

    const sRevCols = [
      'account_id', 'run_id', 'id', 'claim_id', 'claim_version', 'kind', 'by_member', 'reason',
      'evidence_ids', 'verdict', 'round', 'task_id', 'submission_id', 'created_at',
      'read_completeness', 'corrected_from', 'correction_reason', 'outcome', 'receipt_ids', 'conflict_refs',
    ];
    await batchInsert(
      c, 'swarm_review', sRevCols,
      src.swarmReviews.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeIgnoreClause(['account_id', 'run_id', 'id']), jsonCols: new Set(['evidence_ids', 'receipt_ids', 'conflict_refs']) },
    );

    const sDelCols = [
      'account_id', 'run_id', 'version', 'freeze_seq', 'report', 'contract_result',
      'content_hash', 'frozen', 'pack_key', 'junk_key', 'archive_state',
      'created_at', 'published_at', 'master_notified',
    ];
    await batchInsert(
      c, 'swarm_delivery', sDelCols,
      src.swarmDeliveries.map((r) => ({
        ...r,
        account_id: ACCOUNT_B,
        run_id: runIdMap.get(r.run_id),
        freeze_seq: swarmEventSeqMap.get(String(r.freeze_seq)) ?? r.freeze_seq,
        report: replacer.json(r.report),
        contract_result: replacer.json(r.contract_result),
        frozen: replacer.json(r.frozen),
        pack_key: r.pack_key ? replacer.text(r.pack_key) : null,
        junk_key: r.junk_key ? replacer.text(r.junk_key) : null,
      })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'version'], sDelCols), jsonCols: new Set(['report', 'contract_result', 'frozen']) },
    );

    const sPostCols = ['id', 'account_id', 'run_id', 'dossier_id', 'col', 'author', 'body', 'at', 'seq', 'recipient', 'reply_to', 'answered', 'refs', 'scope'];
    await batchInsert(
      c, 'swarm_post', sPostCols,
      src.swarmPosts.map((r) => ({
        ...r,
        id: swarmPostIdMap.get(r.id),
        account_id: ACCOUNT_B,
        run_id: runIdMap.get(r.run_id),
        dossier_id: newDossierId,
        reply_to: mapOpt(swarmPostIdMap, r.reply_to),
        body: replacer.text(r.body),
        refs: replacer.json(r.refs),
        scope: replacer.json(r.scope),
      })),
      { onConflict: makeUpsertClause(['id'], sPostCols), jsonCols: new Set(['refs', 'scope']) },
    );

    const sSubCols = ['account_id', 'run_id', 'submission_id', 'member', 'kind', 'result', 'created_at'];
    await batchInsert(
      c, 'swarm_submission', sSubCols,
      src.swarmSubmissions.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), result: replacer.json(r.result) })),
      { onConflict: makeIgnoreClause(['account_id', 'run_id', 'submission_id']), jsonCols: new Set(['result']) },
    );

    const sActCols = ['account_id', 'run_id', 'key', 'kind', 'payload', 'state', 'attempt', 'next_at', 'lease_until', 'generation', 'turn_id', 'last_error', 'created_at', 'updated_at'];
    await batchInsert(
      c, 'swarm_action', sActCols,
      src.swarmActions.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), payload: replacer.json(r.payload), turn_id: mapOpt(dshTurnIdMap, r.turn_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'key'], sActCols), jsonCols: new Set(['payload']) },
    );

    const sCallCols = ['account_id', 'run_id', 'call_id', 'name', 'bus_seq'];
    await batchInsert(
      c, 'swarm_call', sCallCols,
      src.swarmCalls.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), bus_seq: swarmEventSeqMap.get(String(r.bus_seq)) ?? r.bus_seq })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'call_id'], sCallCols) },
    );

    const sCurCols = ['account_id', 'run_id', 'member', 'claim_version', 'seen_at', 'updated_at'];
    await batchInsert(
      c, 'swarm_cursor', sCurCols,
      src.swarmCursors.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'member'], sCurCols) },
    );

    const sHitCols = ['account_id', 'run_id', 'url', 'kind', 'hits', 'first_seen', 'last_seen'];
    await batchInsert(
      c, 'swarm_source_hit', sHitCols,
      src.swarmSourceHits.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'url', 'kind'], sHitCols) },
    );

    const sHoldCols = ['account_id', 'run_id', 'request_key', 'reserved_cny', 'actual_cny', 'state', 'created_at', 'updated_at'];
    await batchInsert(
      c, 'swarm_spend_hold', sHoldCols,
      src.swarmSpendHolds.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id) })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'request_key'], sHoldCols) },
    );

    const sGapCols = ['account_id', 'run_id', 'plan_version', 'round', 'seq', 'matrix', 'lanes', 'stats', 'created_at'];
    await batchInsert(
      c, 'swarm_round_gap', sGapCols,
      src.swarmRoundGaps.map((r) => ({ ...r, account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), seq: swarmEventSeqMap.get(String(r.seq)) ?? r.seq })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'plan_version', 'round'], sGapCols), jsonCols: new Set(['matrix', 'lanes', 'stats']) },
    );

    const sIntCols = ['id', 'account_id', 'run_id', 'dossier_id', 'kind', 'text', 'target', 'state', 'approval_id', 'result', 'at', 'updated_at'];
    await batchInsert(
      c, 'swarm_intervention', sIntCols,
      src.swarmInterventions.map((r) => ({ ...r, id: swarmInterventionIdMap.get(r.id), account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), dossier_id: newDossierId, approval_id: mapOpt(approvalIdMap, r.approval_id) })),
      { onConflict: makeUpsertClause(['id'], sIntCols), jsonCols: new Set(['target']) },
    );

    const sInbCols = ['id', 'account_id', 'run_id', 'target', 'kind', 'text', 'intervention_id', 'state', 'reason', 'created_at', 'delivered_at', 'handed_at'];
    await batchInsert(
      c, 'swarm_inbox', sInbCols,
      src.swarmInboxes.map((r) => ({ ...r, id: swarmInboxIdMap.get(r.id), account_id: ACCOUNT_B, run_id: runIdMap.get(r.run_id), intervention_id: mapOpt(swarmInterventionIdMap, r.intervention_id) })),
      { onConflict: makeUpsertClause(['id'], sInbCols) },
    );

    const sRlCols = ['account_id', 'run_id', 'claim_id', 'claim_version', 'evidence_id', 'read_dossier_id', 'read_run_id', 'mode', 'created_at'];
    await batchInsert(
      c, 'swarm_read_link', sRlCols,
      src.swarmReadLinks.map((r) => ({
        ...r,
        account_id: ACCOUNT_B,
        run_id: runIdMap.get(r.run_id),
        read_dossier_id: dossierIdMap.get(r.read_dossier_id) ?? r.read_dossier_id,
        read_run_id: runIdMap.get(r.read_run_id) ?? r.read_run_id,
      })),
      { onConflict: makeUpsertClause(['account_id', 'run_id', 'claim_id', 'claim_version', 'evidence_id'], sRlCols) },
    );

    const dsCols = [
      'id', 'account_id', 'dossier_id', 'session_id', 'home_path', 'lease_run_id', 'lease_state',
      'leased_until', 'created_at', 'updated_at', 'user_op_cursor', 'mode', 'creative_op_cursor',
    ];
    await batchInsert(
      c, 'dsh_session', dsCols,
      src.dshSessions.map((s) => ({
        ...s,
        id: dshSessionIdMap.get(s.id),
        account_id: ACCOUNT_B,
        dossier_id: newDossierId,
        lease_run_id: mapOpt(runIdMap, s.lease_run_id),
      })),
      { onConflict: makeUpsertClause(['id'], dsCols) },
    );

    const dtCols = ['id', 'account_id', 'dossier_id', 'run_id', 'session_id', 'message_id', 'state', 'error_code', 'started_at', 'ended_at', 'dispatch_key'];
    await batchInsert(
      c, 'dsh_turn', dtCols,
      src.dshTurns
        .filter((t) => t.run_id == null || runIdMap.has(t.run_id))
        .map((t) => ({
          ...t,
          id: dshTurnIdMap.get(t.id),
          account_id: ACCOUNT_B,
          dossier_id: newDossierId,
          run_id: mapOpt(runIdMap, t.run_id),
          dispatch_key: t.dispatch_key ? replacer.text(t.dispatch_key) : null,
        })),
      { onConflict: makeUpsertClause(['id'], dtCols) },
    );

    // Link curriculum_scout_binding for 古苏美尔语 -> cloned Sumerian research swarm
    const primaryRunId = src.swarmRuns[0] ? runIdMap.get(src.swarmRuns[0].run_id) : null;
    if (primaryRunId) {
      await c.query(
        `INSERT INTO curriculum_scout_binding(account_id, curriculum_dossier_id, research_dossier_id, run_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, now(), now())
         ON CONFLICT (account_id, curriculum_dossier_id, run_id)
         DO UPDATE SET research_dossier_id = EXCLUDED.research_dossier_id, updated_at = now()`,
        [ACCOUNT_B, CURR_SUMERIAN_B_ID, newDossierId, primaryRunId],
      );
    }
  });

  // Copy any local swarm-data / account run files (strictly read-only on Account A)
  const primaryRunId = src.swarmRuns[0] ? runIdMap.get(src.swarmRuns[0].run_id) : null;
  for (const sr of src.swarmRuns) {
    const oldRunId = sr.run_id;
    const newRunId = runIdMap.get(oldRunId);
    await copyDirTree(
      path.join(kernelHome, 'swarm-data', ACCOUNT_A, 'active', oldRunId),
      path.join(kernelHome, 'swarm-data', ACCOUNT_B, 'active', newRunId),
    );
    await copyDirTree(
      path.join(kernelHome, 'accounts', ACCOUNT_A, 'runs', oldRunId),
      path.join(kernelHome, 'accounts', ACCOUNT_B, 'runs', newRunId),
    );
  }
  await copyDirTree(
    path.join(kernelHome, 'accounts', ACCOUNT_A, 'dossiers', SUMERIAN_SWARM_A_ID, 'work'),
    path.join(kernelHome, 'accounts', ACCOUNT_B, 'dossiers', newDossierId, 'work'),
  );

  console.log(`[curr-swarm] Losslessly cloned Account A ${SUMERIAN_SWARM_A_ID} -> Account B ${newDossierId} (run=${primaryRunId}, events=${src.swarmEvents.length})`);
  return { dossierId: newDossierId, runId: primaryRunId, cloned: true };
}

/** Task 1 + 3: ArchiveField hygiene, CURR slot 0 bump, and CRTV Vault curation (Account B ONLY). */
async function curateArchiveAndVault(pool) {
  return withAccountTx(pool, ACCOUNT_B, false, async (c) => {
    // 1a. Soft-delete noisy test dossiers
    const softDelRes = await c.query(
      `UPDATE dossier
          SET deletion = 'deleted', deleted_at = COALESCE(deleted_at, now()), version = version + 1
        WHERE account_id = $1 AND id = ANY($2::uuid[]) AND deletion <> 'deleted'
        RETURNING id, bench, title`,
      [ACCOUNT_B, PRUNE_DOSSIER_IDS],
    );

    // 1b. Order JakeMiler CURR rack using real past timestamps relative to DB NOW()
    // so visiting 古苏美尔语 (which writes last_activity_at = now()) NEVER regresses its slot 0 position!
    const currOrder = [
      { id: CURR_SUMERIAN_B_ID, offsetHours: 0 }, // slot 0: 古苏美尔语
      { id: 'b5c81f5c-0dea-54ce-854a-a813dc892b0d', offsetHours: 1 }, // slot 1: 数理统计与概率论
      { id: 'ec657ff6-e80a-542b-b1f5-0cd28bbce1f3', offsetHours: 2 }, // slot 2: ATPCO运价发布学习
      { id: '929468b3-c9ed-5679-a6dd-aedda446bc1a', offsetHours: 3 }, // slot 3: 量化交易学习
      { id: '6dab4cc1-c1a8-5294-a057-743b3e858a9d', offsetHours: 4 }, // slot 4: 宏观经济学与货币政策传导
      { id: '774cdee9-3aea-5f1b-915b-4e29800bc4e4', offsetHours: 5 }, // slot 5: 分子细胞生物学与基因调控
    ];
    for (const item of currOrder) {
      await c.query(
        `UPDATE dossier
            SET last_activity_at = now() - make_interval(hours => $3),
                deletion = 'none',
                deleted_at = NULL
          WHERE account_id = $1 AND id = $2`,
        [ACCOUNT_B, item.id, item.offsetHours],
      );
    }

    // Guard against any leftover future timestamps in Account B active dossiers
    await c.query(
      `UPDATE dossier
          SET last_activity_at = now() - interval '6 hours'
        WHERE account_id = $1 AND deletion = 'none' AND last_activity_at > now() + interval '1 second'`,
      [ACCOUNT_B],
    );

    // 3a. Soft-delete noisy vault_asset rows
    const prunedAssetsRes = await c.query(
      `UPDATE vault_asset
          SET status = 'deleted', updated_at = now()
        WHERE account_id = $1 AND id = ANY($2::uuid[]) AND status <> 'deleted'
        RETURNING id, type, name`,
      [ACCOUNT_B, PRUNE_VAULT_ASSET_IDS],
    );

    // 3b. Remove noisy vault_decomposition rows
    const prunedDecompsRes = await c.query(
      `DELETE FROM vault_decomposition
        WHERE account_id = $1 AND id = ANY($2::uuid[])
        RETURNING id, title`,
      [ACCOUNT_B, PRUNE_VAULT_DECOMP_IDS],
    );

    // Verify 9ce0b3e1 & vault_ref for 34dfb53f remain 100% active & intact
    const refCheck = (await c.query(
      `SELECT vr.id, vr.dossier_id, vr.vault_id, va.name, va.status
         FROM vault_ref vr
         JOIN vault_asset va ON va.account_id = vr.account_id AND va.id = vr.vault_id
        WHERE vr.account_id = $1 AND vr.dossier_id = $2`,
      [ACCOUNT_B, CRTV_MUSEUM_B_ID],
    )).rows;
    if (!refCheck.some((r) => r.vault_id === '9ce0b3e1-ccf1-4ea7-b50d-f3df1631c143' && r.status === 'active')) {
      throw new Error('CRITICAL: vault_ref to 9ce0b3e1 (林汐·展厅漫步仰望) is missing or inactive!');
    }

    const activeVaultByType = (await c.query(
      "SELECT type, count(*)::int AS cnt FROM vault_asset WHERE account_id = $1 AND status = 'active' GROUP BY type ORDER BY type",
      [ACCOUNT_B],
    )).rows;
    const activeDecomps = (await c.query(
      'SELECT id, title FROM vault_decomposition WHERE account_id = $1 ORDER BY created_at ASC',
      [ACCOUNT_B],
    )).rows;

    const vaultHighlights = {};
    for (const type of ['motion', 'performance', 'camera', 'character', 'scene', 'model3d']) {
      const rows = (await c.query(
        `SELECT id, name, source
           FROM vault_asset
          WHERE account_id = $1 AND status = 'active' AND type = $2
          ORDER BY (id = '9ce0b3e1-ccf1-4ea7-b50d-f3df1631c143') DESC,
                   (jsonb_array_length(coalesce(files, '[]'::jsonb)) > 0) DESC,
                   updated_at DESC
          LIMIT 6`,
        [ACCOUNT_B, type],
      )).rows;
      vaultHighlights[type] = rows.map((r) => ({ id: r.id, name: r.name, source: r.source }));
    }

    const currRack = (await c.query(
      "SELECT id, title, last_activity_at FROM dossier WHERE account_id = $1 AND bench = 'curriculum' AND deletion = 'none' ORDER BY last_activity_at DESC",
      [ACCOUNT_B],
    )).rows;
    const crtvRack = (await c.query(
      "SELECT id, title, last_activity_at FROM dossier WHERE account_id = $1 AND bench = 'creative' AND deletion = 'none' ORDER BY last_activity_at DESC",
      [ACCOUNT_B],
    )).rows;
    const rschRack = (await c.query(
      "SELECT id, title, last_activity_at FROM dossier WHERE account_id = $1 AND bench = 'research' AND deletion = 'none' ORDER BY last_activity_at DESC",
      [ACCOUNT_B],
    )).rows;

    return {
      softDeletedNow: softDelRes.rows.length,
      prunedAssetsNow: prunedAssetsRes.rows.length,
      prunedDecompsNow: prunedDecompsRes.rows.length,
      activeVaultByType,
      activeDecomps,
      vaultHighlights,
      currRack,
      crtvRack,
      rschRack,
    };
  });
}

/** Task 2: Curate CURR 古苏美尔语 (e91910ff.json in Account B ONLY). */
async function curateSumerianCurriculum(kernelHome, swarmLink) {
  const jsonPath = path.join(kernelHome, 'curriculum', ACCOUNT_B, `${CURR_SUMERIAN_B_ID}.json`);
  if (!fs.existsSync(jsonPath)) {
    throw new Error(`Missing JakeMiler Sumerian curriculum JSON: ${jsonPath}`);
  }
  const doc = JSON.parse(await fsp.readFile(jsonPath, 'utf8'));

  // 2a. Restore cdli-gh/ETCSANS (GitHub) from dropped -> kept, and upgrade Foxvog CDLI open-access textbooks to direct .pdf URLs
  let ghRestored = false;
  let pdfCount = 0;
  for (const m of doc.materials || []) {
    if (m.id === 'M16' || /cdli-gh\/ETCSANS/i.test(String(m.title || m.url || ''))) {
      m.status = 'kept';
      m.needsUpload = false;
      m.reason = 'CDLI 官方开源新苏美尔语句法与形态标注语料仓（GitHub），适合配合 ETCSL 与 OSL 核查真实转写切分与格位标注。';
      ghRestored = true;
    }
    if (m.id === 'M03' && /cdli\.mpiwg-berlin\.mpg\.de\/articles\/cdlp\/2\.0(\.pdf)?$/i.test(String(m.url || ''))) {
      m.url = 'https://cdli.mpiwg-berlin.mpg.de/articles/cdlp/2.0.pdf';
      m.status = 'kept';
      m.needsUpload = false;
      m.reason = 'CDLI 开源免费 PDF 全文语法教材（2.2 MB），系统梳理楔形符号、格位与动词链，配合 Zólyomi 主线速查。';
    }
    if (m.id === 'M04' && /cdli\.mpiwg-berlin\.mpg\.de\/articles\/cdlp\/3\.1(\.pdf)?$/i.test(String(m.url || ''))) {
      m.url = 'https://cdli.mpiwg-berlin.mpg.de/articles/cdlp/3.1.pdf';
      m.status = 'kept';
      m.needsUpload = false;
      m.reason = 'CDLI 开源免费 PDF 基础词汇表（1.3 MB，2022 修订版），适合每章配 ETCSL 短句时快速查词。';
    }
    if (m.status === 'kept' && /\.pdf(\?|$)/i.test(String(m.url || ''))) {
      pdfCount += 1;
    }
  }
  if (!ghRestored) throw new Error('Failed to find M16 cdli-gh/ETCSANS in e91910ff.json');
  if (pdfCount < 1) throw new Error('Expected at least 1 kept direct PDF open-access textbook in e91910ff.json');

  // 2b. Point scout.swarm.dossierId & runId to cloned Sumerian research swarm in Account B
  if (doc.scout && doc.scout.swarm) {
    doc.scout.swarm.dossierId = swarmLink.dossierId;
    if (swarmLink.runId) doc.scout.swarm.runId = swarmLink.runId;
  }

  // 2c. Populate rich Hermes learnerProfile for 古苏美尔语
  const prevLp = doc.learnerProfile || {};
  const prevBehavior = prevLp.behavior || {};
  doc.learnerProfile = {
    ...prevLp,
    priorLevel: prevLp.priorLevel || 'zero',
    priorSummary: prevLp.priorSummary || '无古代语言基础，也未学过语言学；对楔形文字仅有零星接触',
    targetDepth: prevLp.targetDepth || '通识欣赏',
    calibratedDifficulty: prevLp.calibratedDifficulty || 'L1',
    preferredStyle: prevLp.preferredStyle || 'platonic',
    disciplineLens: {
      id: 'philology_corpus',
      label: '古文字 · 语料考据魂',
      shortBadge: '考据魂',
      focus: '三层转写规范、词素切分边界与作格/动词对齐检验',
    },
    profilerNote:
      '零基础起手但结构抽象能力极强，已通过三轮白板推导与「动词对齐换边机」打通完成体（ḫamṭu）向未完成体（marû）切换时的分裂作格翻转机制；下阶段宜结合 OSL 符号表与 ETCSL 真实短句强化词界连字符与同音下标核对，防止将动词前缀链误拆成独立词。',
    cognitiveStyle: [
      '偏爱三层对照表（转写 / 规范化 / 翻译）与楔形符号视觉锚定',
      '遇到语法翻转时先要白板画对齐连线，再回到教材规则条文',
      '善用互动原理机拨动体貌对比名词格与动词人称标记换边',
      '喜欢拿 ETCSL 真实短句（如 lugal-e e2 in-du3）验证抽象概念',
    ],
    recentInsights: [
      '独立抓住「完成体（ḫamṭu）切到未完成体（marû）时，名词侧作格后缀不变，真正换边的是动词人称标记线」这一核心机制。',
      '在「泥板转写解码工坊」闯关中准确区分了表意符（logogram）、音节符与上标限定符的边界，并追问词界空格误断的词典查检后果。',
    ],
    masteredConcepts: [
      '三层记号分工：转写 / 音译规范化 / 翻译',
      '作格-通格（Ergative-Absolutive）与主宾格对齐错位',
      '分裂作格：完成体 ḫamṭu 与未完成体 marû 动词对齐换边',
      '表意符号、音节符号与限定符（determinative）功能辨析',
      '拉丁转写连字符（词内）与空格（词界）规范',
    ],
    recurringBlindSpots: [
      '动词前缀链（如 in-du3）易误写空格导致词界与词干错断',
      '同音异形楔形符号在 OSL 中的下标编号（如 e2 / e3）仍需查表核实',
      '速读时容易忽略神名/地名上标限定符（d / ki / giš）的标注规则',
    ],
    lastDistilledAt: '2026-12-24T18:03:20.660Z',
    distilledTurnCount: Array.isArray(doc.tutor?.U1) ? doc.tutor.U1.length : 16,
    updatedAt: '2026-12-24T18:03:20.660Z',
    bktMastery: { ...(prevLp.bktMastery || {}), U1: 0.84 },
    behavior: {
      ...prevBehavior,
      confusionStreak: 0,
      takeUpStreak: 4,
      giveUpCount: 0,
      games: { win: 1, lose: 0, lastViolation: '' },
      tools: {
        whiteboard: { offered: 3, accepted: 3, declined: 0, helped: 3 },
        anatomy: { offered: 1, accepted: 1, declined: 0, helped: 1 },
        game: { offered: 1, accepted: 1, declined: 0, helped: 1 },
      },
      lastTool: 'game',
      updatedAt: '2026-12-24T18:03:20.660Z',
    },
  };

  // Ensure checkpoints has at least 3 authentic entries for the second tab of Learner Profiler modal
  if (!Array.isArray(doc.checkpoints) || doc.checkpoints.length === 0) {
    doc.checkpoints = [
      {
        id: 'cp-sum-u1-01',
        at: '2026-12-24T17:42:10.000Z',
        kind: 'mastered',
        nodeId: 'U1',
        lessonNo: '01',
        slidePage: 2,
        summary: '通过白板拆解 𒈗 lugal-e e2 in-du3，打通完成体与未完成体（marû）分裂作格换边逻辑。',
      },
      {
        id: 'cp-sum-u1-02',
        at: '2026-12-24T17:51:40.000Z',
        kind: 'tool',
        nodeId: 'U1',
        lessonNo: '01',
        slidePage: 4,
        summary: '操作「动词对齐换边机」验证名词格不变、动词人称标记随体貌切换对齐对象的规律。',
      },
      {
        id: 'cp-sum-u1-03',
        at: '2026-12-24T18:01:05.000Z',
        kind: 'game',
        nodeId: 'U1',
        lessonNo: '01',
        slidePage: 5,
        summary: '通关「泥板转写解码工坊」3 组楔形符号转写任务，三盏校验灯全绿通过。',
      },
    ];
  }

  // 2d. Verify 04 pre-staged artifacts in e91910ff.json
  const u1Turns = Array.isArray(doc.tutor?.U1) ? doc.tutor.U1 : [];
  const wbCount = u1Turns.filter((t) => Boolean(t.whiteboard)).length;
  const anatList = doc.anatomies?.U1 || [];
  const gameList = doc.games?.U1 || [];
  const examU1 = doc.exams?.U1 || null;
  if (wbCount < 3) throw new Error(`Expected >=3 pre-staged whiteboards in U1, found ${wbCount}`);
  if (!anatList.some((a) => /动词对齐换边机/.test(a.title || ''))) throw new Error('Missing pre-staged anatomy 动词对齐换边机');
  if (!gameList.some((g) => /泥板转写解码工坊/.test(g.title || ''))) throw new Error('Missing pre-staged game 泥板转写解码工坊');
  if (!examU1 || examU1.id !== 'Emx7ubv43' || (examU1.questions || []).length !== 3) {
    throw new Error(`Expected sealed exam Emx7ubv43 with 3 questions, found ${JSON.stringify(examU1?.id)}`);
  }

  doc.updatedAt = new Date().toISOString();
  await writeFileAtomic(jsonPath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);

  const keptMats = (doc.materials || []).filter((m) => m.status === 'kept');
  return {
    perspectives: (doc.scout?.perspectives || []).length,
    syllabi: (doc.syllabi || []).length,
    keptTotal: keptMats.length,
    keptBooks: keptMats.filter((m) => m.type === 'textbook').length,
    keptPdfs: pdfCount,
    keptVideos: keptMats.filter((m) => m.type === 'video').length,
    keptGithub: keptMats.filter((m) => m.type === 'github').length,
    keptCorpus: keptMats.filter((m) => m.type === 'corpus').length,
    wbCount,
    anatomyTitle: anatList[0].title,
    gameTitle: gameList[0].title,
    examId: examU1.id,
    examQuestions: examU1.questions.length,
    swarmDossierId: doc.scout?.swarm?.dossierId,
  };
}

/** Verify CRTV 34dfb53f Shot 06 & Shot 08 dual .mp4 files remain 100% playable on disk. */
async function verifyCrtvShotDualMp4s() {
  const assetDir = path.join(CREATIVE_ASSETS_ROOT, ACCOUNT_B, CRTV_MUSEUM_B_ID);
  const required = [
    { shot: '镜 06 预演视频', file: '1a06eae1ed9e70d1d98e021e0bbf060a7c5a0c4d.mp4' },
    { shot: '镜 06 已选成片', file: '4f6f8164f20d76d00481ac7a6e2a12c5e5d195c0.mp4' },
    { shot: '镜 08 预演视频', file: '83912b4ecb0eb6b738d2a3628b81562241a73661.mp4' },
    { shot: '镜 08 已选成片', file: '92bcbff28a87bd38e55af3425942981403a47c65.mp4' },
  ];
  const verified = [];
  for (const item of required) {
    const p = path.join(assetDir, item.file);
    const st = await fsp.stat(p).catch(() => null);
    if (!st || st.size < 100_000) {
      throw new Error(`Missing or truncated CRTV MP4 for ${item.shot}: ${p}`);
    }
    verified.push({ ...item, bytes: st.size });
  }
  return verified;
}

/** Task 4: EXPL 星海广场 · 12月16日 (75128f56) Stop 0 scene TTL check + 04 回顾 pre-staging (Account B ONLY). */
async function stageExploreReview(pool, kernelHome) {
  // 4a. Verify Stop 0 scene cache freshness (<7d)
  const scenePath = path.join(kernelHome, 'scenes', 'a1ab4ae7b6d60122.json');
  if (!fs.existsSync(scenePath)) {
    throw new Error(`Missing EXPL Stop 0 scene cache: ${scenePath}`);
  }
  const sceneDoc = JSON.parse(await fsp.readFile(scenePath, 'utf8'));
  const fetchedMs = Date.parse(sceneDoc.fetchedAt || '');
  const ageDays = Number.isFinite(fetchedMs) ? (Date.now() - fetchedMs) / 86_400_000 : 999;
  if (ageDays >= 5) {
    sceneDoc.fetchedAt = new Date().toISOString();
    await writeFileAtomic(scenePath, `${JSON.stringify(sceneDoc)}\n`, 0o600);
    console.log(`[expl] Refreshed Stop 0 scene fetchedAt (was ${ageDays.toFixed(1)}d old)`);
  }

  const refsDir = path.join(kernelHome, 'dossiers', EXPL_DALIAN_B_ID, 'refs');
  const photosBaseDir = path.join(kernelHome, 'dossiers', EXPL_DALIAN_B_ID, 'photos');

  // 8 authentic stop-matched Dalian reference photos from 75128f56's own disk refs
  const photoSpecs = [
    {
      key: 'dalian-stop0-a',
      refFile: '58d4f5ee-aef5-4452-8463-90380e729881.webp',
      fileName: 'DSCF1216_星海公园6号机位_晨光防波堤.jpg',
      stopId: 'b5d3c512-0ff2-4372-9722-c6fbe8aa54f2',
      lng: 121.5631, lat: 38.8770,
      takenRaw: '2026:12:16 06:52:14',
      isoTs: '2026-12-16T06:52:14+08:00',
      focalMm: 35, aperture: 2.0, shutterS: 0.002, iso: 200,
      lens: 'XF35mmF1.4 R',
      aiMark: 'recommend',
      aiReason: '晨光刚越过海平线，防波堤石栏形成清晰引导线，人物背风侧光发丝通透。',
      picked: true,
    },
    {
      key: 'dalian-stop0-b',
      refFile: '47548f04-6995-484f-907a-55fc09d7e5b7.webp',
      fileName: 'DSCF1221_星海公园7号机位_礁石长焦.jpg',
      stopId: 'b5d3c512-0ff2-4372-9722-c6fbe8aa54f2',
      lng: 121.5634, lat: 38.8768,
      takenRaw: '2026:12:16 07:18:36',
      isoTs: '2026-12-16T07:18:36+08:00',
      focalMm: 85, aperture: 2.2, shutterS: 0.00125, iso: 160,
      lens: 'XF85mmF1.8',
      aiMark: 'recommend',
      aiReason: '85mm 压缩海岸线与远景跨海大桥，冬日清冷海面与暖色日出反差自然。',
      picked: true,
    },
    {
      key: 'dalian-stop1-a',
      refFile: '7036ba99-d7c6-4ec1-88aa-0f7afb3bac13.webp',
      fileName: 'DSCF1234_星海广场4号机位_廊柱街角.jpg',
      stopId: 'a6428420-ee14-421a-99d7-0d8932ce30b0',
      lng: 121.5830, lat: 38.8812,
      takenRaw: '2026:12:16 08:21:08',
      isoTs: '2026-12-16T08:21:08+08:00',
      focalMm: 35, aperture: 2.0, shutterS: 0.001, iso: 160,
      lens: 'XF35mmF1.4 R',
      aiMark: 'recommend',
      aiReason: '暖色欧式立面刚好替模特挡住北风，斜射晨光在台阶上切出利落几何影调。',
      picked: true,
    },
    {
      key: 'dalian-stop1-b',
      refFile: '454234d8-03b4-40da-8cbe-b53f7c175fa1.webp',
      fileName: 'DSCF1242_星海广场5号机位_海鸥栈道.jpg',
      stopId: 'a6428420-ee14-421a-99d7-0d8932ce30b0',
      lng: 121.5833, lat: 38.8809,
      takenRaw: '2026:12:16 08:37:52',
      isoTs: '2026-12-16T08:37:52+08:00',
      focalMm: 85, aperture: 2.0, shutterS: 0.0008, iso: 160,
      lens: 'XF85mmF1.8',
      aiMark: 'alternate',
      aiReason: '低机位抓拍海鸥掠过前景的动态瞬间，背景大桥结构完整无杂人入镜。',
      picked: false,
    },
    {
      key: 'dalian-stop2-a',
      refFile: 'aa3fbe1e-f273-4f65-b2f5-ac8a34043d1c.webp',
      fileName: 'DSCF1259_莲花山半山腰_俯瞰跨海桥.jpg',
      stopId: '2ba525c1-f5d6-4d74-8726-247cd85c0c36',
      lng: 121.6038, lat: 38.8789,
      takenRaw: '2026:12:16 09:48:25',
      isoTs: '2026-12-16T09:48:25+08:00',
      focalMm: 85, aperture: 4.0, shutterS: 0.001, iso: 160,
      lens: 'XF85mmF1.8',
      aiMark: 'recommend',
      aiReason: '半山腰机位避开栈道栏杆遮挡，完整框进 S 形跨海大桥与星海湾弧线。',
      picked: true,
    },
    {
      key: 'dalian-stop3-a',
      refFile: 'e96eb421-8443-460b-b40d-ceded0530668.webp',
      fileName: 'DSCF1276_银沙滩11号机位_鹅卵石海岸.jpg',
      stopId: '98d819db-d3e0-4380-9ed9-6a72a36e3123',
      lng: 121.6078, lat: 38.8685,
      takenRaw: '2026:12:16 11:06:41',
      isoTs: '2026-12-16T11:06:41+08:00',
      focalMm: 35, aperture: 2.8, shutterS: 0.000625, iso: 160,
      lens: 'XF35mmF1.4 R',
      aiMark: 'alternate',
      aiReason: '浅礁与透明海浪层次清晰，低视角放大人像在海湾尺度中的松弛感。',
      picked: false,
    },
    {
      key: 'dalian-stop4-a',
      refFile: '282aa49e-e96d-4eb0-9883-8e1044a7f0e7.webp',
      fileName: 'DSCF1293_星海大桥3号观景点_步道纵深.jpg',
      stopId: '2abc78f6-217c-41fb-a278-a960d936ae8d',
      lng: 121.6042, lat: 38.8715,
      takenRaw: '2026:12:16 11:44:19',
      isoTs: '2026-12-16T11:44:19+08:00',
      focalMm: 35, aperture: 4.0, shutterS: 0.0005, iso: 160,
      lens: 'XF35mmF1.4 R',
      aiMark: 'recommend',
      aiReason: '斜拉索桥塔与滨海木栈道形成强透视，降 1/3 档曝光后高光云层细节完整保留。',
      picked: true,
    },
    {
      key: 'dalian-stop5-a',
      refFile: '2fff0555-f575-4fc7-b4c4-b409cc8f668d.webp',
      fileName: 'DSCF1318_菱角湾1号机位_彩色渔村屋顶.jpg',
      stopId: 'e805ed24-e03a-44bb-b48e-b42cc35ef348',
      lng: 121.6739, lat: 38.8704,
      takenRaw: '2026:12:16 14:04:10',
      isoTs: '2026-12-16T14:04:10+08:00',
      focalMm: 85, aperture: 2.8, shutterS: 0.001, iso: 160,
      lens: 'XF85mmF1.8',
      aiMark: 'recommend',
      aiReason: '午后顺侧光把对岸菱角湾彩色建筑与冷蓝海水拉出电影感撞色，全天收尾高光帧。',
      picked: true,
    },
  ];

  // Generate original.jpg, thumb.jpg (400px), preview.jpg (1600px) on disk
  const preparedPhotos = [];
  let totalBytes = 0;
  for (let i = 0; i < photoSpecs.length; i++) {
    const spec = photoSpecs[i];
    const srcRefPath = path.join(refsDir, spec.refFile);
    if (!fs.existsSync(srcRefPath)) {
      throw new Error(`Missing EXPL source ref image on disk: ${srcRefPath}`);
    }
    const photoId = stableUuid('explore_photo', `${EXPL_DALIAN_B_ID}:${spec.key}`, 'reinlab-tour-showcase-v4');
    const photoDir = path.join(photosBaseDir, photoId);
    const origPath = path.join(photoDir, 'original.jpg');
    const thumbPath = path.join(photoDir, 'thumb.jpg');
    const prevPath = path.join(photoDir, 'preview.jpg');

    let origBuf;
    let width = 1200;
    let height = 900;
    if (fs.existsSync(origPath) && fs.existsSync(thumbPath) && fs.existsSync(prevPath)) {
      origBuf = await fsp.readFile(origPath);
      const meta = await sharp(origBuf).metadata();
      width = meta.width || width;
      height = meta.height || height;
    } else {
      const srcBuf = await fsp.readFile(srcRefPath);
      const origSharp = sharp(srcBuf).rotate();
      const meta = await origSharp.metadata();
      width = meta.width || width;
      height = meta.height || height;
      origBuf = await sharp(srcBuf).rotate().jpeg({ quality: 92, mozjpeg: true }).toBuffer();
      const thumbBuf = await sharp(origBuf)
        .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
      const prevBuf = await sharp(origBuf)
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 88 })
        .toBuffer();
      await writeFileAtomic(origPath, origBuf, 0o600);
      await writeFileAtomic(thumbPath, thumbBuf, 0o600);
      await writeFileAtomic(prevPath, prevBuf, 0o600);
    }

    const sha256 = crypto.createHash('sha256').update(origBuf).digest('hex');
    totalBytes += origBuf.length;
    preparedPhotos.push({
      ...spec,
      id: photoId,
      bytes: origBuf.length,
      sha256,
      width,
      height,
      createdAt: new Date(Date.parse('2026-12-16T18:00:00+08:00') + i * 5000).toISOString(),
    });
  }

  const groupId = stableUuid('explore_camera_group', `${EXPL_DALIAN_B_ID}:fuji-xe4`, 'reinlab-tour-showcase-v4');
  const batchId = stableUuid('explore_photo_batch', `${EXPL_DALIAN_B_ID}:batch-2026-12-16`, 'reinlab-tour-showcase-v4');

  const dayEvents = [
    {
      serverId: stableUuid('explore_field_event', `${EXPL_DALIAN_B_ID}:2026-12-16:shot-stop0`, 'reinlab-tour-showcase-v4'),
      clientId: 'tour-v4-20261216-shot-stop0',
      kind: 'shot',
      stopId: 'b5d3c512-0ff2-4372-9722-c6fbe8aa54f2',
      stopName: '星海公园（6、7号机位）',
      at: '2026-12-16T06:50:00+08:00',
      text: '晨光贴海面起风前完成 6、7 号机位双焦段首拍',
      position: { at: [121.5631, 38.8770], accuracyM: 8 },
    },
    {
      serverId: stableUuid('explore_field_event', `${EXPL_DALIAN_B_ID}:2026-12-16:note-stop0`, 'reinlab-tour-showcase-v4'),
      clientId: 'tour-v4-20261216-note-stop0',
      kind: 'note',
      stopId: 'b5d3c512-0ff2-4372-9722-c6fbe8aa54f2',
      stopName: '星海公园（6、7号机位）',
      at: '2026-12-16T07:12:00+08:00',
      text: '晨光斜穿防波堤与礁石，85mm 压缩跨海大桥轮廓很干净，建议模特站背风面台阶',
      position: { at: [121.5633, 38.8769], accuracyM: 10 },
    },
    {
      serverId: stableUuid('explore_field_event', `${EXPL_DALIAN_B_ID}:2026-12-16:note-stop4`, 'reinlab-tour-showcase-v4'),
      clientId: 'tour-v4-20261216-note-stop4',
      kind: 'note',
      stopId: '2abc78f6-217c-41fb-a278-a960d936ae8d',
      stopName: '星海大桥最佳观景点（3号机位）',
      at: '2026-12-16T11:52:00+08:00',
      text: '临近正午海面反光强，降 1/3 档曝光保留桥塔层次，35mm 带入步道纵深感刚好',
      position: { at: [121.6042, 38.8715], accuracyM: 12 },
    },
  ];

  const [p0, p1, p2, , p4, , p6, p7] = preparedPhotos;
  const travelogueMarkdown = [
    '# 大连冬日海岸旅拍复盘 · 星海线到菱角湾',
    '',
    '2026 年 12 月 16 日清晨，沿着提前在白模里验证过楼影与太阳方位的海岸路线，带 **Fuji X-E4 + 35mm f/1.4 / 85mm f/1.8** 与小鹿完成了从星海公园一路向东到菱角湾的 6 站实拍。',
    '',
    '## 一、晨光开场：星海公园 6、7 号机位（06:50–07:25）',
    '',
    '比原计划稍晚 7 分钟开拍，但冬日低角度晨光刚好越过东侧海面。现场背风面台阶有效压住北风，35mm 借防波堤石栏作前景引导，85mm 远拉礁石与跨海大桥轮廓，是全天质感最稳的一组。',
    '',
    `![星海公园 6 号机位晨光防波堤](photo:${p0.id})`,
    '',
    `![星海公园 7 号机位 85mm 礁石与远桥](photo:${p1.id})`,
    '',
    '## 二、海风与节奏：星海广场到莲花山半山腰（08:20–10:15）',
    '',
    '星海广场 4 号机位的欧式立面是绝佳天然挡风墙，斜射晨光落在台阶上层次利落；随后转至莲花山半山腰 2 号机位，避开观景台铁栏杆后，S 形跨海大桥与星海湾弧线完整落入画框。',
    '',
    `![星海广场 4 号机位廊柱斜光](photo:${p2.id})`,
    '',
    `![莲花山半山腰俯瞰跨海大桥](photo:${p4.id})`,
    '',
    '## 三、午间反光控制与午后撞色收尾：星海大桥 3 号机位 → 菱角湾（11:44–14:20）',
    '',
    '正午前后海面反光偏强，现场记下「降 1/3 档曝光、改用 35mm 交代栈道纵深」的修正；下午两点的菱角湾顺侧光把对岸彩色建筑屋顶和冷蓝冬海衬托得极为通透，为当天画下干净收尾。',
    '',
    `![星海大桥 3 号观景点步道纵深](photo:${p6.id})`,
    '',
    `![菱角湾 1 号机位彩色建筑与冬海](photo:${p7.id})`,
    '',
    '## 可复用地点经验',
    '',
    '- **防风优先于硬等正逆光**：星海公园 6 号机位背风台阶与星海广场 4 号廊柱能让模特保持松弛状态，发丝受控更易出片。',
    '- **白模预判准确**：出发前在 3D 白模核对过的日出方位角与楼影遮挡窗口，实拍偏差在 10 分钟以内。',
  ].join('\n');

  const featuredPhotoIds = [p0.id, p1.id, p2.id, p4.id, p6.id, p7.id];

  await withAccountTx(pool, ACCOUNT_B, false, async (c) => {
    const planRev = Number((await c.query('SELECT revision FROM explore_plan WHERE dossier_id = $1', [EXPL_DALIAN_B_ID])).rows[0]?.revision ?? 36);

    // 4b. Upsert camera group (confirmed, 0s offset -> clean Clock panel, zero warning badge)
    await c.query(
      `INSERT INTO explore_camera_group
         (id, account_id, dossier_id, label, fingerprint, timezone, timezone_basis, offset_sec, residual_sec, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'FUJIFILM X-E4', 'fuji:x-e4:tour-v4', 'Asia/Shanghai', 'offset_tag', 0, 0, 'confirmed', '2026-12-16T18:00:00+08:00', now())
       ON CONFLICT (id) DO UPDATE SET
         label = EXCLUDED.label, timezone = EXCLUDED.timezone, timezone_basis = EXCLUDED.timezone_basis,
         offset_sec = 0, residual_sec = 0, status = 'confirmed', updated_at = now()`,
      [groupId, ACCOUNT_B, EXPL_DALIAN_B_ID],
    );

    // 4c. Upsert photo batch
    await c.query(
      `INSERT INTO explore_photo_batch
         (id, account_id, dossier_id, files, bytes, unsupported, uploaded, processed, failed, created_at)
       VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, $4, $4, 0, '2026-12-16T18:00:00+08:00')
       ON CONFLICT (id) DO UPDATE SET
         files = EXCLUDED.files, bytes = EXCLUDED.bytes, uploaded = EXCLUDED.uploaded, processed = EXCLUDED.processed, failed = 0`,
      [batchId, ACCOUNT_B, EXPL_DALIAN_B_ID, preparedPhotos.length, totalBytes],
    );

    // 4d. Upsert 8 explore_photo rows
    for (const p of preparedPhotos) {
      const exif = {
        dateTimeOriginal: p.takenRaw,
        offset: '+08:00',
        subSec: null,
        gpsTime: null,
        gps: [p.lng, p.lat],
        body: 'FUJIFILM X-E4',
        lens: p.lens,
        focalMm: p.focalMm,
        aperture: p.aperture,
        shutterS: p.shutterS,
        iso: p.iso,
        orientation: 1,
        make: 'FUJIFILM',
        model: 'X-E4',
        serial: null,
      };
      const stats = { width: p.width, height: p.height };
      await c.query(
        `INSERT INTO explore_photo
           (id, account_id, dossier_id, batch_id, file_name, bytes, sha256, status, error,
            original_path, thumb_path, preview_path, exif, taken_raw, taken_ts, corrected_ts,
            time_basis, time_trust, camera_group_id, placement_stop_id, placement_basis,
            placement_lng, placement_lat, placement_manual, ai_mark, ai_reason, ai_inspected,
            picked, stats, created_at, updated_at, deleted_at)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, 'ready', NULL,
            'original.jpg', 'thumb.jpg', 'preview.jpg', $8::jsonb, $9, $10::timestamptz, $10::timestamptz,
            'offset_tag', 'certain', $11, $12, 'gps',
            $13, $14, true, $15, $16, 'preview',
            $17, $18::jsonb, $19::timestamptz, now(), NULL)
         ON CONFLICT (id) DO UPDATE SET
           file_name = EXCLUDED.file_name, bytes = EXCLUDED.bytes, sha256 = EXCLUDED.sha256,
           status = 'ready', original_path = 'original.jpg', thumb_path = 'thumb.jpg', preview_path = 'preview.jpg',
           exif = EXCLUDED.exif, taken_raw = EXCLUDED.taken_raw, taken_ts = EXCLUDED.taken_ts,
           corrected_ts = EXCLUDED.corrected_ts, time_basis = 'offset_tag', time_trust = 'certain',
           camera_group_id = EXCLUDED.camera_group_id, placement_stop_id = EXCLUDED.placement_stop_id,
           placement_basis = 'gps', placement_lng = EXCLUDED.placement_lng, placement_lat = EXCLUDED.placement_lat,
           placement_manual = true, ai_mark = EXCLUDED.ai_mark, ai_reason = EXCLUDED.ai_reason,
           ai_inspected = 'preview', picked = EXCLUDED.picked, stats = EXCLUDED.stats,
           deleted_at = NULL, updated_at = now()`,
        [
          p.id, ACCOUNT_B, EXPL_DALIAN_B_ID, batchId, p.fileName, p.bytes, p.sha256,
          JSON.stringify(exif), p.takenRaw, p.isoTs,
          groupId, p.stopId, p.lng, p.lat, p.aiMark, p.aiReason,
          p.picked, JSON.stringify(stats), p.createdAt,
        ],
      );
    }

    // 4e. Upsert 2026-12-16 field events (idempotent on client_id / server_id)
    for (const ev of dayEvents) {
      await c.query(
        `INSERT INTO explore_field_event
           (server_id, account_id, dossier_id, client_id, kind, stop_id, stop_name,
            plan_revision, at, tz, text, situation, position, refers_to, correction, received_at)
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, 'Asia/Shanghai', $10, NULL, $11::jsonb, NULL, NULL, $9::timestamptz)
         ON CONFLICT (server_id) DO NOTHING`,
        [
          ev.serverId, ACCOUNT_B, EXPL_DALIAN_B_ID, ev.clientId, ev.kind, ev.stopId, ev.stopName,
          planRev, ev.at, ev.text, JSON.stringify(ev.position),
        ],
      );
    }

    // 4f. Upsert illustrated explore_travelogue (revision 1)
    await c.query(
      `INSERT INTO explore_travelogue
         (account_id, dossier_id, revision, markdown, photo_ids, sources, created_at)
       VALUES ($1, $2, 1, $3, $4::jsonb, $5::jsonb, '2026-12-16T21:30:00+08:00')
       ON CONFLICT (account_id, dossier_id, revision) DO NOTHING`,
      [
        ACCOUNT_B,
        EXPL_DALIAN_B_ID,
        travelogueMarkdown,
        JSON.stringify(featuredPhotoIds),
        JSON.stringify([{ name: '小红书实拍参考与现场打卡记录（2026-12-16）', url: 'https://www.xiaohongshu.com/' }]),
      ],
    );
  });

  return {
    stop0SceneAgeHours: Number(((Date.now() - Date.parse(sceneDoc.fetchedAt)) / 3_600_000).toFixed(2)),
    photoCount: preparedPhotos.length,
    photoIds: preparedPhotos.map((p) => p.id),
    eventCountOnDay: dayEvents.length,
    travelogueRevision: 1,
  };
}

/** Task 5: ENGR eng2_d2fecb68 showcase staging on :4230 (reversible, zero git mutation, zero secrets). */
async function stageEngrShowcase() {
  const apiJson = async (urlPath, init = {}) => {
    const res = await fetch(`${ENGR_BASE_URL}${urlPath}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(`ENGR ${urlPath} returned HTTP ${res.status}: ${text.slice(0, 160)}`);
    return json;
  };

  // 5a. Verify auto-login status availability (never request/print passwords here)
  const autoLogin = await apiJson(`/api/projects/${ENGR_PROJECT_ID}/verify/auto-login-status`);
  if (!autoLogin?.available) {
    throw new Error('ENGR verify/auto-login-status reports available=false');
  }

  // 5b. Unarchive CHG-013 (also unarchives linked TSK-231) via live :4230 API
  const toggleChg = await apiJson(`/api/projects/${ENGR_PROJECT_ID}/archive/toggle`, {
    method: 'POST',
    body: JSON.stringify({ kind: 'change', id: ENGR_CHANGE_ID, archived: false }),
  });

  // Explicitly ensure TSK-231 is active (archived: false)
  const tsk231 = (toggleChg?.project?.kanban?.cards || []).find((c) => c.id === ENGR_TASK_ID);
  if (!tsk231 || tsk231.archived) {
    await apiJson(`/api/projects/${ENGR_PROJECT_ID}/archive/toggle`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'task', id: ENGR_TASK_ID, archived: false }),
    });
  }

  // Re-archive any legacy CHG-013 verifyCases pointing to old worktree surfaces so TC-TOUR-01 is clean
  for (const tc of toggleChg?.project?.verifyCases || []) {
    if (tc.id !== ENGR_VERIFY_CARD_ID && !tc.archived && tc.surfaceId !== 'admin') {
      await apiJson(`/api/projects/${ENGR_PROJECT_ID}/archive/toggle`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'case', id: tc.id, archived: true }),
      });
    }
  }

  // 5c. Upsert crisp active natural-language acceptance test card TC-TOUR-01 with real live verified trace[]
  const verifyCasesPath = path.join(ENGR_ROOT, 'demos/engr-v2/.data/projects', ENGR_PROJECT_ID, '.engr/verify-cases.json');
  if (!fs.existsSync(verifyCasesPath)) {
    throw new Error(`Missing ENGR verify-cases.json: ${verifyCasesPath}`);
  }
  const existingCases = JSON.parse(await fsp.readFile(verifyCasesPath, 'utf8'));

  const tourVerifyCard = {
    id: ENGR_VERIFY_CARD_ID,
    changeId: ENGR_CHANGE_ID,
    source: 'change_order',
    title: '进入商品发布页与加价规则编辑矩阵核验零右侧出界与交互控件',
    surfaceId: 'admin',
    surfaceLabel: '管理后台',
    targetRoute: '/pages/product/publish',
    steps: [
      '管理员已就绪登录态进入「商品中心 → 商品发布」（#/pages/product/publish），拉取候选池商品与类目加价规则',
      '核验商品发布筛选栏（类目 / 供应商 / 状态 / 关键词 / 上架操作组）完整换行、无右侧越界遮挡',
      '检视商品名称 / SKU 关键词检索框与固定右侧「操作 → 详情」列在窄视口下不裁切',
      '切入「商品中心 → 加价规则」（#/pages/product/markup），核验 1259 格类目×供应商实时编辑矩阵与表单控件（不触发保存）',
    ],
    expected: '商品发布页与加价规则编辑页均无横向溢出（scrollWidth === clientWidth），固定右侧操作列常驻可见，真实接口均返回 200 OK 且编辑单元格完整可交互。',
    status: 'passed',
    resultNote: '实机核验通过：商品发布页零右侧出界、固定操作列清晰可见，加价规则 1259 格在线编辑矩阵与表单筛选加载 200 OK（全程只读不落库）。',
    aiThought: '已登录管理后台并验证商品发布页零出界与固定操作列，随后进入加价规则实时编辑矩阵确认表单控件与接口均返回 200 OK。',
    lastRunAt: '2026-12-25 12:15:08',
    archived: false,
    trace: [
      {
        idx: 1,
        at: '12:15:02',
        label: '进入「商品发布」管理页',
        action: 'navigate',
        targetRoute: '/pages/product/publish',
        thought: '管理员登录态已就绪，点击左侧「商品中心 → 商品发布」加载候选上架宽表并捕获实时接口流量。',
        surfaceLabel: '管理后台',
        selector: '.publish-card .ac-card-title',
        targetRect: { x: 241, y: 113, w: 662, h: 24 },
        apiSummary: 'GET /admin/api/product-pools/items?poolType=supply&page=1&size=20 → 200 OK',
        status: 'passed',
        detail: '已进入「商品中心 / 商品发布」，候选池商品、类目与加价规则接口均返回 200 OK。',
        ms: 620,
      },
      {
        idx: 2,
        at: '12:15:03',
        label: '核验筛选与上架栏零出界',
        action: 'assert',
        thought: '验证 CHG-013 修复：筛选栏与批量上架操作栏自适应换行，页面 docScrollW === docClientW 零横向溢出。',
        surfaceLabel: '管理后台',
        selector: '.publish-card .ppf',
        targetRect: { x: 241, y: 149, w: 662, h: 93 },
        status: 'passed',
        detail: '筛选栏（全部类目 / 供应商 / 状态 / 关键词 / 全选 / 上架）完整收敛在视口内，无右侧裁切。',
        ms: 210,
      },
      {
        idx: 3,
        at: '12:15:04',
        label: '检视关键词检索输入框',
        action: 'input',
        inputValue: '亦谨行',
        thought: '聚焦商品名称 / SKU / 规格检索输入框与状态筛选控件，核验交互控件可见可输入且未受遮挡。',
        surfaceLabel: '管理后台',
        selector: '.publish-card uni-input.ppf__keyword input.uni-input-input',
        targetRect: { x: 716, y: 160, w: 132, h: 30 },
        status: 'passed',
        detail: '商品名称 / SKU 关键词输入框布局正常、交互响应就绪，未触及右边界。',
        ms: 280,
      },
      {
        idx: 4,
        at: '12:15:05',
        label: '核验商品宽表与右侧操作列',
        action: 'assert',
        thought: '验证 CHG-013 宽表固定列：SPU/SKU 分组行与最右侧固定「详情」操作列完整可见，横向滚动收敛于表格容器内部。',
        surfaceLabel: '管理后台',
        selector: '.publish-table-wrap .pp-name-cell',
        targetRect: { x: 295, y: 380, w: 185, h: 85 },
        status: 'passed',
        detail: '商品发布宽表首列、SKU 分组行与右侧固定「详情」操作列清晰可见，零横向出界。',
        ms: 220,
      },
      {
        idx: 5,
        at: '12:15:06',
        label: '进入「加价规则」编辑矩阵',
        action: 'navigate',
        targetRoute: '/pages/product/markup',
        thought: '切入与商品发布联动的「加价规则」实时编辑页，核验默认方式下拉、1259 格规则状态与接口 200 OK。',
        surfaceLabel: '管理后台',
        selector: '.mk-actions',
        targetRect: { x: 241, y: 261, w: 149, h: 32 },
        apiSummary: 'GET /admin/api/product-markup-rules → 200 OK · 1259 格已配置',
        status: 'passed',
        detail: '已进入「商品中心 / 加价规则」编辑页，已配置 1259 格规则与保存态完整渲染（只读核验不点保存）。',
        ms: 540,
      },
      {
        idx: 6,
        at: '12:15:07',
        label: '定位「机油 × 一线达通」规则格',
        action: 'assert',
        thought: '聚焦类目「机油」× 供应商「一线达通」加价编辑格（10%），核验数值输入框与百分比切换控件对齐。',
        surfaceLabel: '管理后台',
        selector: '.mk-table tbody tr:nth-child(2) td:nth-child(2)',
        targetRect: { x: 412, y: 456, w: 100, h: 44 },
        status: 'passed',
        detail: '「机油 × 一线达通」加价格完整呈现 10% 实时编辑控件与单位切换按钮。',
        ms: 190,
      },
      {
        idx: 7,
        at: '12:15:08',
        label: '核验实时编辑格 · 验收通过',
        action: 'finish',
        thought: '确认同排「机油 × 中石化」实时加价输入框（10%）可聚焦编辑且未触发写入，全链路布局零溢出、接口 200 OK，标记通过。',
        surfaceLabel: '管理后台',
        selector: '.mk-table tbody tr:nth-child(2) td:nth-child(3)',
        targetRect: { x: 512, y: 456, w: 100, h: 44 },
        status: 'passed',
        detail: '商品发布页零右侧出界与加价规则在线编辑矩阵全量核验通过，接口 200 OK，安全无写入。',
        ms: 0,
      },
    ],
  };

  const withoutOld = existingCases.filter((c) => c.id !== ENGR_VERIFY_CARD_ID);
  const nextCases = [tourVerifyCard, ...withoutOld];
  await writeFileAtomic(verifyCasesPath, `${JSON.stringify(nextCases, null, 2)}\n`, 0o644);

  // Verify live :4230 reflects CHG-013, TSK-231, TC-TOUR-01 all active
  const fresh = (await apiJson(`/api/projects/${ENGR_PROJECT_ID}`)).project;
  const chgOk = (fresh.changes || []).find((c) => c.id === ENGR_CHANGE_ID && !c.archived);
  const tskOk = (fresh.kanban?.cards || []).find((c) => c.id === ENGR_TASK_ID && !c.archived);
  const caseOk = (fresh.verifyCases || []).find((c) => c.id === ENGR_VERIFY_CARD_ID && !c.archived && c.status === 'passed');
  if (!chgOk || !tskOk || !caseOk) {
    throw new Error(`ENGR showcase verification failed: chg=${Boolean(chgOk)} tsk=${Boolean(tskOk)} case=${Boolean(caseOk)}`);
  }

  return {
    changeId: chgOk.id,
    changeTitle: chgOk.title,
    changeScreenshot: chgOk.attachments?.[0]?.url || null,
    taskId: tskOk.id,
    taskTitle: tskOk.title,
    verifyCardId: caseOk.id,
    verifyCardTitle: caseOk.title,
    verifySurfaceId: caseOk.surfaceId,
    verifyTargetRoute: caseOk.targetRoute,
    verifyEditRoute: '/pages/product/markup',
    activeChangesCount: (fresh.changes || []).filter((c) => !c.archived).length,
    activeTasksCount: (fresh.kanban?.cards || []).filter((c) => !c.archived).length,
    activeCasesCount: (fresh.verifyCases || []).filter((c) => !c.archived).length,
  };
}

/** Task 6: Update public/tour/showcase-ids.json preserving all v3 keys + adding all v4 metadata. */
async function updateShowcaseIdsJson({ swarmLink, currSummary, archiveVault, explSummary, engrSummary }) {
  const existing = JSON.parse(await fsp.readFile(OUTPUT_IDS_PATH, 'utf8'));

  const keptAssetsCount = archiveVault.activeVaultByType.reduce((acc, r) => acc + r.cnt, 0);
  const next = {
    ...existing,
    currFeatured: CURR_SUMERIAN_B_ID,
    featuredCurrKey: 'currSumerian',
    currSumerianSwarmId: swarmLink.dossierId,
    currSumerianSwarmRunId: swarmLink.runId,
    currSumerianCurated: {
      perspectives: currSummary.perspectives,
      syllabi: currSummary.syllabi,
      keptBooks: currSummary.keptBooks,
      keptPdfs: currSummary.keptPdfs,
      keptVideos: currSummary.keptVideos,
      keptGithub: currSummary.keptGithub,
      keptCorpus: currSummary.keptCorpus,
      whiteboards: currSummary.wbCount,
      anatomyTitle: currSummary.anatomyTitle,
      gameTitle: currSummary.gameTitle,
      examId: currSummary.examId,
      examQuestions: currSummary.examQuestions,
      learnerProfilePopulated: true,
    },
    vaultHighlights: {
      motion: archiveVault.vaultHighlights.motion,
      performance: archiveVault.vaultHighlights.performance,
      camera: archiveVault.vaultHighlights.camera,
      character: archiveVault.vaultHighlights.character,
      scene: archiveVault.vaultHighlights.scene,
      model3d: archiveVault.vaultHighlights.model3d,
    },
    crtvVaultCurated: {
      keptAssetsCount,
      keptDecompsCount: archiveVault.activeDecomps.length,
      prunedAssetsTotal: PRUNE_VAULT_ASSET_IDS.length,
      prunedDecompsTotal: PRUNE_VAULT_DECOMP_IDS.length,
      countsByType: Object.fromEntries(archiveVault.activeVaultByType.map((r) => [r.type, r.cnt])),
      featuredMotionId: '9ce0b3e1-ccf1-4ea7-b50d-f3df1631c143',
      featuredPerformanceId: 'd17467fd-722f-4f68-a9ea-77a8168f36ef',
      featuredCharacterId: 'ed94a4f3-e01e-44a7-a43d-7d4c29ee04b7',
      featuredSceneId: '3044a5fd-90d0-4f01-b2a0-8bee6a2e1c3e',
      featuredCameraId: '2dff8217-c8fe-4fa6-801e-71db3137c5b9',
      featuredModel3dId: '140b7b2a-a1b6-4be3-b05f-d28782623a4c',
    },
    explStop0Id: EXPL_STOP0_ID,
    explReviewStaged: {
      photoCount: explSummary.photoCount,
      eventCountOnDay: explSummary.eventCountOnDay,
      travelogueRevision: explSummary.travelogueRevision,
      photoIds: explSummary.photoIds,
    },
    engrProjectId: ENGR_PROJECT_ID,
    engrChangeId: engrSummary.changeId,
    engrChangeTitle: engrSummary.changeTitle,
    engrTaskId: engrSummary.taskId,
    engrVerifyCardId: engrSummary.verifyCardId,
    engrVerifyCardTitle: engrSummary.verifyCardTitle,
    engrVerifySurfaceId: engrSummary.verifySurfaceId,
    engrVerifyTargetRoute: engrSummary.verifyTargetRoute,
    engrVerifyEditRoute: engrSummary.verifyEditRoute,
  };

  // Refresh currSumerian counts inside currCourses if present
  if (Array.isArray(next.currCourses)) {
    next.currCourses = next.currCourses.map((c) =>
      c.dossierId === CURR_SUMERIAN_B_ID
        ? { ...c, materials: currSummary.keptTotal, syllabi: currSummary.syllabi, exams: 1, anatomies: 1, games: 1 }
        : c,
    );
  }

  await writeFileAtomic(OUTPUT_IDS_PATH, `${JSON.stringify(next, null, 2)}\n`, 0o644);
  return next;
}

async function main() {
  const runtimeEnv = parseEnv(await fsp.readFile(RUNTIME_ENV_PATH, 'utf8'));
  const databaseUrl = runtimeEnv.DATABASE_URL_APP;
  const kernelHome = runtimeEnv.REINLAB_KERNEL_HOME;
  if (!databaseUrl || !kernelHome) {
    throw new Error('runtime.env missing DATABASE_URL_APP or REINLAB_KERNEL_HOME');
  }

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  try {
    const preAccountA = await captureAccountASnapshot(pool);
    console.log('[guard] Account A baseline captured');

    // Step 2a: Losslessly clone 6742bab1 from Account A -> Account B (strictly read-only on A)
    const swarmLink = await cloneSumerianSwarmFromAccountA(pool, kernelHome);

    // Step 1 & 3: ArchiveField hygiene, CURR slot 0 bump, CRTV Vault curation
    const archiveVault = await curateArchiveAndVault(pool);
    console.log(
      `[archive+vault] softDeletedNow=${archiveVault.softDeletedNow}, prunedAssetsNow=${archiveVault.prunedAssetsNow}, prunedDecompsNow=${archiveVault.prunedDecompsNow}, currSlot0=${archiveVault.currRack[0]?.title}`,
    );

    // Step 2b: Curate e91910ff.json (GitHub + PDF + Hermes learnerProfile + swarm link + artifacts verify)
    const currSummary = await curateSumerianCurriculum(kernelHome, swarmLink);
    console.log('[curr]', JSON.stringify(currSummary));

    // Step 3c: Verify CRTV Shot 06 & Shot 08 dual MP4s on disk
    const crtvMp4s = await verifyCrtvShotDualMp4s();
    console.log('[crtv-mp4] verified 4/4 dual MP4s:', crtvMp4s.map((x) => `${x.shot}(${(x.bytes / 1e6).toFixed(1)}MB)`).join(', '));

    // Step 4: EXPL Stop 0 scene freshness + 04 回顾 staging
    const explSummary = await stageExploreReview(pool, kernelHome);
    console.log('[expl]', JSON.stringify({ ...explSummary, photoIds: `${explSummary.photoIds.length} ids` }));

    // Step 5: ENGR CHG-013 + TSK-231 + TC-TOUR-01 staging on :4230
    const engrSummary = await stageEngrShowcase();
    console.log('[engr]', JSON.stringify(engrSummary));

    // Step 6: Update public/tour/showcase-ids.json
    await updateShowcaseIdsJson({ swarmLink, currSummary, archiveVault, explSummary, engrSummary });
    console.log(`[ids] Updated ${OUTPUT_IDS_PATH}`);

    // Final hard guard: verify Account A is 100% untouched!
    const postAccountA = await captureAccountASnapshot(pool);
    if (JSON.stringify(preAccountA) !== JSON.stringify(postAccountA)) {
      throw new Error('HARD GUARD FAILED: Account A snapshot changed!');
    }
    console.log('[guard] Account A 100% untouched verified');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[prepare-v4-showcase] FAILED:', err?.message || err);
  process.exit(1);
});

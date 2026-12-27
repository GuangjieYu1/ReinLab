#!/usr/bin/env node
/**
 * Idempotent, lossless showcase cloner from Account A (GuangjieYu) -> Account B (JakeMiler).
 *
 * Guarantees:
 * - Account A is accessed STRICTLY in `BEGIN READ ONLY` transactions and never mutated on disk
 *   (disk files use APFS COPYFILE_FICLONE with copyFile fallback — never symlinks or shared-inode writes).
 * - Account B writes run inside RLS-scoped `DATABASE_URL_APP` transactions (`app.account_id = ACCOUNT_B`).
 * - All cloned IDs are deterministic RFC-4122 v5 UUIDs, so re-running is 100% idempotent with zero duplicates.
 * - Writes `public/tour/showcase-ids.json` and `~/.local/state/reinlab/tour-showcase.env` (0600, no secrets logged).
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

const requireFromControl = createRequire(path.join(REPO_ROOT, 'services/control/package.json'));
const pg = requireFromControl('pg');

export const ACCOUNT_A = 'f9f18ffa-a0b4-406f-9a8e-4766f5c71818';
export const ACCOUNT_B = 'e301c349-5854-4f83-b307-7b578bcfe779';
export const ACCOUNT_B_USERNAME = 'JakeMiler';

const RSCH_PROPOSAL_B_ID = '50600bf4-328f-435f-ac89-598baecf8e08';
const ENGR_PROJECT_ID = 'eng2_d2fecb68';

const SOURCE_TARGETS = [
  { key: 'rschAtpco', bench: 'research', sourceId: '9d5f670b-8ba7-4114-a6aa-13dcd5eff414', activityIso: '2026-12-24T23:59:00.000Z' },
  { key: 'currSumerian', bench: 'curriculum', sourceId: '7f929c0b-b302-4884-9c72-a9d60d6699b9', activityIso: '2026-12-24T23:58:00.000Z' },
  { key: 'currMathStat', bench: 'curriculum', sourceId: '295024af-a2ae-4676-bc05-96711cacc4f2', activityIso: '2026-12-24T23:57:00.000Z' },
  { key: 'currAtpco', bench: 'curriculum', sourceId: 'a5cbfb8c-6781-460b-9e19-51f8914525a7', activityIso: '2026-12-24T23:56:00.000Z' },
  { key: 'currQuant', bench: 'curriculum', sourceId: 'c89c12b8-d879-4b87-a4fe-cdf1ba6ea74b', activityIso: '2026-12-24T23:55:00.000Z' },
  { key: 'currMacro', bench: 'curriculum', sourceId: 'e8a2e89f-3755-4cbd-af46-57968ecfcad2', activityIso: '2026-12-24T23:54:00.000Z' },
  { key: 'currBio', bench: 'curriculum', sourceId: '86c06349-9c3c-4a9d-89f9-a59ff6efa666', activityIso: '2026-12-24T23:53:00.000Z' },
  { key: 'crtvMuseum', bench: 'creative', sourceId: '3e9ee287-0d39-4d36-a18c-e62d70e4804e', activityIso: '2026-12-24T23:59:00.000Z' },
  { key: 'explDalian', bench: 'exploration', sourceId: 'e1de0151-5fc4-451c-8fc9-e8591ffb5458', activityIso: '2026-12-24T23:59:00.000Z' },
  { key: 'engrTourism', bench: 'engineering', sourceId: '271727ba-9b11-4120-b1d9-9a56cd43e3e4', activityIso: '2026-12-24T23:59:00.000Z' },
];

const FEATURED_CURR_KEY = 'currSumerian';

const STATE_ROOT = path.join(os.homedir(), '.local/state/reinlab');
const INSTANCE_STATE_DIR = path.join(STATE_ROOT, '803a04fcd69a');
const RUNTIME_ENV_PATH = process.env.REINLAB_RUNTIME_CONFIG_FILE || path.join(INSTANCE_STATE_DIR, 'runtime.env');
const VERIFICATION_USERS_PATH = path.join(INSTANCE_STATE_DIR, 'verification-users.env');
const TOUR_SHOWCASE_ENV_PATH = path.join(STATE_ROOT, 'tour-showcase.env');
const CREATIVE_ASSETS_ROOT = process.env.REINLAB_CREATIVE_ASSETS || path.join(STATE_ROOT, 'creative-assets');
const CREATIVE_VAULT_ROOT = process.env.REINLAB_CREATIVE_VAULT || path.join(STATE_ROOT, 'creative-vault');
const OUTPUT_IDS_PATH = path.join(REPO_ROOT, 'public/tour/showcase-ids.json');

/** Deterministic RFC-4122 v5-shaped UUID scoped to Account B + kind + sourceId. */
function stableUuid(kind, sourceId) {
  const hash = crypto
    .createHash('sha256')
    .update(`reinlab-tour-showcase-v3:${ACCOUNT_B}:${kind}:${sourceId}`)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Matches services/control/src/swarm/archive.ts evidenceItemId + itemDownloadUrl. */
function rewriteEvidencePackManifest(rawManifest, { newDossierId, newRunId, version, newFreezeSeq }) {
  if (!rawManifest || typeof rawManifest !== 'object') return rawManifest;
  const manifest = structuredClone(rawManifest);
  manifest.dossierId = newDossierId;
  manifest.runId = newRunId;
  manifest.version = Number(version ?? manifest.version ?? 1);
  manifest.freezeSeq = Number(newFreezeSeq);
  manifest.reportRef = `/v1/swarm/runs/${newRunId}/report?version=${manifest.version}`;
  if (Array.isArray(manifest.items)) {
    const itemUrl = (itemId, sidecar) => {
      const base = `/v1/swarm/runs/${newRunId}/evidence-packs/${manifest.version}/items/${itemId}`;
      return sidecar ? `${base}?sidecar=${encodeURIComponent(sidecar)}` : base;
    };
    manifest.items = manifest.items
      .map((item) => {
        const next = { ...item };
        const newItemId = crypto
          .createHash('sha256')
          .update(
            JSON.stringify([
              newRunId,
              next.targetId === null ? null : String(next.targetId),
              next.requirementId === null ? null : String(next.requirementId),
              next.evidenceId === null ? null : String(next.evidenceId),
              next.docId === null ? null : String(next.docId),
              next.probeId === null ? null : String(next.probeId),
              String(next.kind),
              String(next.sha256),
            ]),
          )
          .digest('hex');
        next.itemId = newItemId;
        next.downloadUrl = itemUrl(newItemId);
        if (Array.isArray(next.sidecars)) {
          next.sidecars = next.sidecars.map((sc) => ({
            ...sc,
            downloadUrl: itemUrl(newItemId, String(sc.name)),
          }));
        }
        return next;
      })
      .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  }
  return manifest;
}

async function copyFileIsolated(src, dst, mode = 0o600) {
  await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  try {
    const [srcStat, dstStat] = await Promise.all([fsp.stat(src), fsp.stat(dst)]);
    if (srcStat.size === dstStat.size && Math.abs(srcStat.mtimeMs - dstStat.mtimeMs) < 1000) {
      return false;
    }
  } catch {
    // Destination missing or stat mismatch -> copy.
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
      const didCopy = await copyFileIsolated(srcPath, dstPath, fileMode);
      if (didCopy) copied += 1;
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

async function writeTourShowcaseEnv() {
  if (!fs.existsSync(VERIFICATION_USERS_PATH)) {
    throw new Error(`Missing verification-users.env at ${VERIFICATION_USERS_PATH}`);
  }
  const parsed = parseEnv(await fsp.readFile(VERIFICATION_USERS_PATH, 'utf8'));
  const email = parsed.B_EMAIL?.trim();
  const password = parsed.B_PASSWORD;
  if (!email || !password) {
    throw new Error('verification-users.env missing B_EMAIL or B_PASSWORD');
  }
  const body = `TOUR_EMAIL=${email}\nTOUR_PASSWORD=${password}\nTOUR_ACCOUNT_ID=${ACCOUNT_B}\n`;
  await writeFileAtomic(TOUR_SHOWCASE_ENV_PATH, body, 0o600);
}

async function main() {
  const runtimeEnv = parseEnv(await fsp.readFile(RUNTIME_ENV_PATH, 'utf8'));
  const databaseUrl = runtimeEnv.DATABASE_URL_APP;
  const kernelHome = runtimeEnv.REINLAB_KERNEL_HOME;
  if (!databaseUrl || !kernelHome) {
    throw new Error('runtime.env missing DATABASE_URL_APP or REINLAB_KERNEL_HOME');
  }

  // Ensure local dev showcase credentials file exists (0600, outside repo).
  await writeTourShowcaseEnv();

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });

  try {
    const sourceTargetIds = SOURCE_TARGETS.map((t) => t.sourceId);
    const targetBySourceId = new Map(SOURCE_TARGETS.map((t) => [t.sourceId, t]));
    const dossierIdMap = new Map(SOURCE_TARGETS.map((t) => [t.sourceId, stableUuid('dossier', t.sourceId)]));

    // 1. Verify existing Account B rschProposal (never overwrite!) and capture pre-clone Account A counts.
    const proposalCheck = await withAccountTx(pool, ACCOUNT_B, true, async (c) => {
      const d = (await c.query('SELECT id, bench, title FROM dossier WHERE id = $1', [RSCH_PROPOSAL_B_ID])).rows[0];
      const rc = (await c.query('SELECT active_master_version FROM research_case WHERE dossier_id = $1', [RSCH_PROPOSAL_B_ID])).rows[0];
      const md = (await c.query('SELECT count(*)::int AS cnt FROM research_master_deliverable WHERE dossier_id = $1', [RSCH_PROPOSAL_B_ID])).rows[0];
      const se = (await c.query('SELECT count(*)::int AS cnt FROM swarm_event WHERE dossier_id = $1', [RSCH_PROPOSAL_B_ID])).rows[0];
      return { d, rc, md: md.cnt, se: se.cnt };
    });
    if (!proposalCheck.d || !proposalCheck.md) {
      throw new Error(`Account B rschProposal (${RSCH_PROPOSAL_B_ID}) missing or incomplete!`);
    }
    console.log(`[check] Account B rschProposal verified: ${proposalCheck.d.title} (master=${proposalCheck.md}, events=${proposalCheck.se})`);

    // 2. Read ALL source data from Account A in a single READ ONLY repeatable-read transaction.
    const src = await withAccountTx(pool, ACCOUNT_A, true, async (c) => {
      const countByBench = (await c.query('SELECT bench, count(*)::int AS cnt FROM dossier GROUP BY bench ORDER BY bench')).rows;

      const dossiers = (await c.query('SELECT * FROM dossier WHERE id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      if (dossiers.length !== SOURCE_TARGETS.length) {
        const found = new Set(dossiers.map((d) => d.id));
        const missing = sourceTargetIds.filter((id) => !found.has(id));
        throw new Error(`Missing Account A target dossiers: ${missing.join(', ')}`);
      }

      const dossierResumes = (await c.query('SELECT * FROM dossier_resume WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const dossierArtifacts = (await c.query('SELECT * FROM dossier_artifact WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const budgetEstimates = (await c.query('SELECT * FROM budget_estimate WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const runs = (await c.query('SELECT * FROM run WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const runIds = runs.map((r) => r.id);
      const budgetAllocations = (await c.query('SELECT * FROM budget_allocation WHERE dossier_id = ANY($1::uuid[]) ORDER BY parent_id NULLS FIRST, created_at ASC, id ASC', [sourceTargetIds])).rows;
      const approvals = (await c.query('SELECT * FROM approval WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const approvalIds = approvals.map((a) => a.id);
      const cardDecisions = approvalIds.length
        ? (await c.query('SELECT * FROM card_decision WHERE approval_id = ANY($1::uuid[])', [approvalIds])).rows
        : [];
      const events = (await c.query('SELECT * FROM event WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [sourceTargetIds])).rows;
      const usageRecords = (await c.query('SELECT * FROM usage_record WHERE dossier_id = ANY($1::uuid[]) ORDER BY recorded_at ASC, id ASC', [sourceTargetIds])).rows;
      const dshSessions = (await c.query('SELECT * FROM dsh_session WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const dshTurns = (await c.query('SELECT * FROM dsh_turn WHERE dossier_id = ANY($1::uuid[]) ORDER BY started_at ASC, id ASC', [sourceTargetIds])).rows;
      const delegations = (await c.query(
        'SELECT * FROM delegation WHERE from_dossier = ANY($1::uuid[]) AND to_dossier = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC',
        [sourceTargetIds],
      )).rows;

      // RSCH tables
      const researchCases = (await c.query('SELECT * FROM research_case WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const researchMasterDeliverables = (await c.query(
        'SELECT * FROM research_master_deliverable WHERE dossier_id = ANY($1::uuid[]) ORDER BY dossier_id, version ASC',
        [sourceTargetIds],
      )).rows;
      const swarmRuns = (await c.query('SELECT * FROM swarm_run WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, run_id ASC', [sourceTargetIds])).rows;
      const swarmRunIds = swarmRuns.map((r) => r.run_id);
      const qSwarm = async (sql) => (swarmRunIds.length ? (await c.query(sql, [swarmRunIds])).rows : []);
      const swarmPlans = await qSwarm('SELECT * FROM swarm_plan WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, version ASC');
      const swarmMetas = await qSwarm('SELECT * FROM swarm_meta WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmApproaches = await qSwarm('SELECT * FROM swarm_approach WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmEvents = (await c.query('SELECT * FROM swarm_event WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [sourceTargetIds])).rows;
      const swarmDocuments = await qSwarm('SELECT * FROM swarm_document WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmReceipts = await qSwarm('SELECT * FROM swarm_receipt WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmProbes = await qSwarm('SELECT * FROM swarm_probe WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmEvidences = await qSwarm('SELECT * FROM swarm_evidence WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmClaims = await qSwarm('SELECT * FROM swarm_claim WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC, version ASC');
      const swarmClaimEvidences = await qSwarm('SELECT * FROM swarm_claim_evidence WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmReviews = await qSwarm('SELECT * FROM swarm_review WHERE run_id = ANY($1::uuid[]) ORDER BY created_at ASC');
      const swarmDeliveries = await qSwarm('SELECT * FROM swarm_delivery WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, version ASC');
      const swarmPosts = (await c.query('SELECT * FROM swarm_post WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC, at ASC, id ASC', [sourceTargetIds])).rows;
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
      const swarmInterventions = (await c.query('SELECT * FROM swarm_intervention WHERE dossier_id = ANY($1::uuid[]) ORDER BY at ASC', [sourceTargetIds])).rows;
      const swarmReadLinks = await qSwarm('SELECT * FROM swarm_read_link WHERE run_id = ANY($1::uuid[])');

      // CURR tables
      const currImportBindings = (await c.query('SELECT * FROM curriculum_import_binding WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const currScoutBindings = (await c.query(
        'SELECT * FROM curriculum_scout_binding WHERE curriculum_dossier_id = ANY($1::uuid[]) AND research_dossier_id = ANY($1::uuid[])',
        [sourceTargetIds],
      )).rows;

      // VAULT tables (all active vault_asset + all succeeded vault_decomposition)
      const vaultAssets = (await c.query("SELECT * FROM vault_asset WHERE status = 'active' ORDER BY created_at ASC, id ASC")).rows;
      const vaultDecompositions = (await c.query("SELECT * FROM vault_decomposition WHERE status = 'succeeded' ORDER BY created_at ASC, id ASC")).rows;

      // CRTV tables
      const creativeWorlds = (await c.query('SELECT * FROM creative_world WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeWorks = (await c.query('SELECT * FROM creative_work WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeImageFiles = (await c.query('SELECT * FROM creative_image_file WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativePersonAssets = (await c.query('SELECT * FROM creative_person_asset WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeChecks = (await c.query('SELECT * FROM creative_check WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeVersions = (await c.query('SELECT * FROM creative_version WHERE dossier_id = ANY($1::uuid[]) ORDER BY n ASC', [sourceTargetIds])).rows;
      const creativeImpactScans = (await c.query('SELECT * FROM creative_impact_scan WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeJobs = (await c.query('SELECT * FROM creative_job WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeAssets = (await c.query('SELECT * FROM creative_asset WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeAssetLogs = (await c.query('SELECT * FROM creative_asset_log WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const creativeOps = (await c.query('SELECT * FROM creative_op WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [sourceTargetIds])).rows;
      const creativeEvents = (await c.query('SELECT * FROM creative_event WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [sourceTargetIds])).rows;
      const assetFolders = (await c.query('SELECT * FROM asset_folder WHERE dossier_id = ANY($1::uuid[]) ORDER BY depth ASC, path ASC', [sourceTargetIds])).rows;
      const assets = (await c.query('SELECT * FROM asset WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const assetVersions = (await c.query(
        'SELECT v.* FROM asset_version v JOIN asset a ON a.id = v.asset_id WHERE a.dossier_id = ANY($1::uuid[]) ORDER BY v.asset_id, v.n ASC',
        [sourceTargetIds],
      )).rows;
      const assetRefs = (await c.query(
        'SELECT r.* FROM asset_ref r JOIN asset a ON a.id = r.asset_id WHERE a.dossier_id = ANY($1::uuid[]) ORDER BY r.created_at ASC, r.id ASC',
        [sourceTargetIds],
      )).rows;
      const vaultRefs = (await c.query('SELECT * FROM vault_ref WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;

      // EXPL tables
      const explorePlans = (await c.query('SELECT * FROM explore_plan WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const explorePlanRevisions = (await c.query('SELECT * FROM explore_plan_revision WHERE dossier_id = ANY($1::uuid[]) ORDER BY revision ASC', [sourceTargetIds])).rows;
      const exploreRefs = (await c.query('SELECT * FROM explore_ref WHERE dossier_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC', [sourceTargetIds])).rows;
      const exploreSnapshots = (await c.query('SELECT * FROM explore_snapshot WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const exploreWeathers = (await c.query('SELECT * FROM explore_weather WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const exploreWeatherChecks = (await c.query('SELECT * FROM explore_weather_check WHERE dossier_id = ANY($1::uuid[]) ORDER BY checked_at ASC', [sourceTargetIds])).rows;
      const exploreAuthorizations = (await c.query('SELECT * FROM explore_authorization WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const exploreFieldEvents = (await c.query('SELECT * FROM explore_field_event WHERE dossier_id = ANY($1::uuid[]) ORDER BY at ASC', [sourceTargetIds])).rows;
      const exploreOps = (await c.query('SELECT * FROM explore_op WHERE dossier_id = ANY($1::uuid[]) ORDER BY seq ASC', [sourceTargetIds])).rows;
      const exploreCameraGroups = (await c.query('SELECT * FROM explore_camera_group WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const explorePhotoBatches = (await c.query('SELECT * FROM explore_photo_batch WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const explorePhotos = (await c.query('SELECT * FROM explore_photo WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;
      const exploreTravelogues = (await c.query('SELECT * FROM explore_travelogue WHERE dossier_id = ANY($1::uuid[])', [sourceTargetIds])).rows;

      return {
        countByBench,
        dossiers, dossierResumes, dossierArtifacts, budgetEstimates, runs, budgetAllocations, approvals, cardDecisions,
        events, usageRecords, dshSessions, dshTurns, delegations,
        researchCases, researchMasterDeliverables, swarmRuns, swarmPlans, swarmMetas, swarmApproaches, swarmEvents,
        swarmDocuments, swarmReceipts, swarmProbes, swarmEvidences, swarmClaims, swarmClaimEvidences, swarmReviews,
        swarmDeliveries, swarmPosts, swarmSubmissions, swarmActions, swarmCalls, swarmCursors, swarmSourceHits,
        swarmSpendHolds, swarmRoundGaps, swarmInboxes, swarmInterventions, swarmReadLinks,
        currImportBindings, currScoutBindings,
        vaultAssets, vaultDecompositions,
        creativeWorlds, creativeWorks, creativeImageFiles, creativePersonAssets, creativeChecks, creativeVersions,
        creativeImpactScans, creativeJobs, creativeAssets, creativeAssetLogs, creativeOps, creativeEvents,
        assetFolders, assets, assetVersions, assetRefs, vaultRefs,
        explorePlans, explorePlanRevisions, exploreRefs, exploreSnapshots, exploreWeathers, exploreWeatherChecks,
        exploreAuthorizations, exploreFieldEvents, exploreOps, exploreCameraGroups, explorePhotoBatches,
        explorePhotos, exploreTravelogues,
      };
    });

    console.log(`[read] Account A loaded: ${src.dossiers.length} dossiers, ${src.runs.length} runs, ${src.swarmEvents.length} swarm_events, ${src.creativeImageFiles.length} creative_image_files, ${src.vaultAssets.length} vault_assets, ${src.exploreRefs.length} explore_refs`);

    // 3. Build deterministic ID maps.
    const runIdMap = new Map(src.runs.map((r) => [r.id, stableUuid('run', r.id)]));
    const estimateIdMap = new Map(src.budgetEstimates.map((r) => [r.id, stableUuid('budget_estimate', r.id)]));
    const allocIdMap = new Map(src.budgetAllocations.map((r) => [r.id, stableUuid('budget_allocation', r.id)]));
    const approvalIdMap = new Map(src.approvals.map((r) => [r.id, stableUuid('approval', r.id)]));
    const artifactIdMap = new Map(src.dossierArtifacts.map((r) => [r.id, stableUuid('dossier_artifact', r.id)]));
    const delegationIdMap = new Map(src.delegations.map((r) => [r.id, stableUuid('delegation', r.id)]));
    const dshSessionIdMap = new Map(src.dshSessions.map((r) => [r.id, stableUuid('dsh_session', r.id)]));
    const dshTurnIdMap = new Map(src.dshTurns.map((r) => [r.id, stableUuid('dsh_turn', r.id)]));
    const swarmPostIdMap = new Map(src.swarmPosts.map((r) => [r.id, stableUuid('swarm_post', r.id)]));
    const swarmInterventionIdMap = new Map(src.swarmInterventions.map((r) => [r.id, stableUuid('swarm_intervention', r.id)]));
    const swarmInboxIdMap = new Map(src.swarmInboxes.map((r) => [r.id, stableUuid('swarm_inbox', r.id)]));
    const folderIdMap = new Map(src.assetFolders.map((r) => [r.id, stableUuid('asset_folder', r.id)]));
    const assetIdMap = new Map(src.assets.map((r) => [r.id, stableUuid('asset', r.id)]));
    const assetVersionIdMap = new Map(src.assetVersions.map((r) => [r.id, stableUuid('asset_version', r.id)]));
    const assetRefIdMap = new Map(src.assetRefs.map((r) => [r.id, stableUuid('asset_ref', r.id)]));
    const vaultRefIdMap = new Map(src.vaultRefs.map((r) => [r.id, stableUuid('vault_ref', r.id)]));
    const exploreRefIdMap = new Map(src.exploreRefs.map((r) => [r.id, stableUuid('explore_ref', r.id)]));
    const exploreCamGroupIdMap = new Map(src.exploreCameraGroups.map((r) => [r.id, stableUuid('explore_camera_group', r.id)]));
    const exploreBatchIdMap = new Map(src.explorePhotoBatches.map((r) => [r.id, stableUuid('explore_photo_batch', r.id)]));
    const explorePhotoIdMap = new Map(src.explorePhotos.map((r) => [r.id, stableUuid('explore_photo', r.id)]));

    const replacer = buildReplacer([
      [ACCOUNT_A, ACCOUNT_B],
      ...dossierIdMap.entries(),
      ...runIdMap.entries(),
      ...delegationIdMap.entries(),
      ...artifactIdMap.entries(),
      ...swarmPostIdMap.entries(),
      ...swarmInterventionIdMap.entries(),
    ]);

    const mapOpt = (map, val) => (val == null ? null : (map.get(val) ?? null));

    // 4. Write ALL rows into Account B inside a single RLS-scoped transaction.
    const seqMaps = await withAccountTx(pool, ACCOUNT_B, false, async (c) => {
      // 4a. dossiers
      const dossierCols = [
        'id', 'account_id', 'bench', 'title', 'workspace_path', 'created_at', 'archived_at',
        'bench_version', 'kind', 'intent', 'name_source', 'lifecycle', 'deletion', 'deleted_at',
        'version', 'last_activity_at', 'progress',
      ];
      await batchInsert(
        c,
        'dossier',
        dossierCols,
        src.dossiers.map((d) => {
          const newId = dossierIdMap.get(d.id);
          const meta = targetBySourceId.get(d.id);
          return {
            ...d,
            id: newId,
            account_id: ACCOUNT_B,
            workspace_path: `/data/dossiers/${newId}`,
            last_activity_at: meta?.activityIso ?? d.last_activity_at,
          };
        }),
        {
          onConflict:
            'ON CONFLICT ("id") DO UPDATE SET "title" = EXCLUDED."title", "last_activity_at" = EXCLUDED."last_activity_at", "progress" = EXCLUDED."progress", "lifecycle" = EXCLUDED."lifecycle", "deletion" = EXCLUDED."deletion", "intent" = EXCLUDED."intent"',
        },
      );

      // 4b. dossier_resume
      const resumeCols = ['account_id', 'dossier_id', 'face', 'anchor', 'mode', 'updated_at'];
      await batchInsert(
        c,
        'dossier_resume',
        resumeCols,
        src.dossierResumes.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id'], resumeCols) },
      );

      // 4c. budget_estimate -> run -> budget_allocation -> approval -> card_decision
      const estCols = ['id', 'account_id', 'dossier_id', 'mode', 'model_tier', 'quote', 'created_at', 'expires_at'];
      await batchInsert(
        c,
        'budget_estimate',
        estCols,
        src.budgetEstimates.map((r) => ({
          ...r,
          id: estimateIdMap.get(r.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeIgnoreClause(['id']), jsonCols: new Set(['quote']) },
      );

      const runCols = [
        'id', 'account_id', 'dossier_id', 'parent_run_id', 'role_id', 'mode', 'request_id', 'state',
        'budget_cny', 'spent_cny', 'quota_runs', 'gpu_seconds', 'created_at', 'ended_at', 'input',
        'quota_limit', 'gpu_limit', 'budget_revision', 'budget_warned_revision', 'budget_paused_revision',
        'budget_paused_from', 'estimate_id',
      ];
      await batchInsert(
        c,
        'run',
        runCols,
        src.runs.map((r) => ({
          ...r,
          id: runIdMap.get(r.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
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
        c,
        'budget_allocation',
        allocCols,
        src.budgetAllocations.map((r) => ({
          ...r,
          id: allocIdMap.get(r.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          parent_id: mapOpt(allocIdMap, r.parent_id),
          run_id: mapOpt(runIdMap, r.run_id),
          delegation_id: mapOpt(delegationIdMap, r.delegation_id),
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
        c,
        'approval',
        appCols,
        validApprovals.map((a) => ({
          ...a,
          id: approvalIdMap.get(a.id),
          account_id: ACCOUNT_B,
          run_id: mapOpt(runIdMap, a.run_id),
          dossier_id: dossierIdMap.get(a.dossier_id),
          effects: replacer.json(a.effects),
          decision_input: replacer.json(a.decision_input),
          decision_receipt: replacer.json(a.decision_receipt),
          effect_key: a.effect_key ? replacer.text(a.effect_key) : null,
        })),
        {
          onConflict: makeIgnoreClause(['id']),
          jsonCols: new Set(['effects', 'decision_input', 'decision_receipt']),
        },
      );

      const cdCols = ['account_id', 'approval_id', 'request_hash', 'receipt', 'created_at'];
      const validApprovalIds = new Set(validApprovals.map((a) => a.id));
      await batchInsert(
        c,
        'card_decision',
        cdCols,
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

      // 4d. dossier_artifact
      const artCols = ['id', 'account_id', 'dossier_id', 'kind', 'title', 'run_id', 'version', 'status', 'open', 'created_at', 'removed_at'];
      await batchInsert(
        c,
        'dossier_artifact',
        artCols,
        src.dossierArtifacts.map((a) => ({
          ...a,
          id: artifactIdMap.get(a.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(a.dossier_id),
          run_id: mapOpt(runIdMap, a.run_id),
          open: replacer.json(a.open),
        })),
        { onConflict: makeUpsertClause(['id'], artCols), jsonCols: new Set(['open']) },
      );

      // 4e. event (idempotent per cloned dossier_id by exact row count; builds oldSeq -> newSeq map)
      const eventSeqMap = new Map();
      const eventsByDossier = new Map();
      for (const ev of src.events) {
        const list = eventsByDossier.get(ev.dossier_id) ?? [];
        list.push(ev);
        eventsByDossier.set(ev.dossier_id, list);
      }
      const eventCols = [
        'account_id', 'dossier_id', 'run_id', 'at', 'role_id', 'kind', 'action', 'risk',
        'input_ref', 'output_ref', 'cost_cny', 'quota', 'gpu_seconds', 'credential_kind',
        'payload', 'dedupe_key', 'session_id',
      ];
      for (const [oldDossierId, rows] of eventsByDossier.entries()) {
        const newDossierId = dossierIdMap.get(oldDossierId);
        const existing = (await c.query('SELECT seq FROM event WHERE dossier_id = $1 ORDER BY seq ASC', [newDossierId])).rows;
        if (existing.length === rows.length) {
          for (let i = 0; i < rows.length; i++) eventSeqMap.set(String(rows[i].seq), String(existing[i].seq));
        } else if (existing.length === 0) {
          const inserted = await batchInsert(
            c,
            'event',
            eventCols,
            rows.map((ev) => ({
              ...ev,
              account_id: ACCOUNT_B,
              dossier_id: newDossierId,
              run_id: mapOpt(runIdMap, ev.run_id),
              payload: replacer.json(ev.payload),
              dedupe_key: ev.dedupe_key ? `clone:${newDossierId}:${replacer.text(ev.dedupe_key)}` : null,
            })),
            { returning: 'seq', jsonCols: new Set(['payload']) },
          );
          for (let i = 0; i < rows.length; i++) eventSeqMap.set(String(rows[i].seq), String(inserted[i].seq));
        } else {
          for (let i = 0; i < Math.min(rows.length, existing.length); i++) {
            eventSeqMap.set(String(rows[i].seq), String(existing[i].seq));
          }
        }
      }

      // 4f. usage_record
      const usageCols = [
        'id', 'account_id', 'dossier_id', 'run_id', 'provider', 'model', 'known',
        'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
        'reasoning_tokens', 'cost_cny', 'recorded_at', 'purpose', 'note',
      ];
      await batchInsert(
        c,
        'usage_record',
        usageCols,
        src.usageRecords.map((u) => ({
          ...u,
          id: stableUuid('usage_record', u.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(u.dossier_id),
          run_id: mapOpt(runIdMap, u.run_id),
        })),
        { onConflict: makeIgnoreClause(['id']) },
      );

      // 4g. delegation (currAtpco -> rschAtpco)
      const delCols = [
        'id', 'account_id', 'from_dossier', 'from_run', 'to_bench', 'to_dossier', 'to_run',
        'request', 'budget_cny', 'state', 'result_ref', 'result_version', 'adopted',
        'decided_at', 'created_at', 'from_bench', 'request_key', 'request_hash',
      ];
      await batchInsert(
        c,
        'delegation',
        delCols,
        src.delegations.map((d) => ({
          ...d,
          id: delegationIdMap.get(d.id),
          account_id: ACCOUNT_B,
          from_dossier: dossierIdMap.get(d.from_dossier),
          from_run: mapOpt(runIdMap, d.from_run),
          to_dossier: dossierIdMap.get(d.to_dossier),
          to_run: mapOpt(runIdMap, d.to_run),
          request: replacer.json(d.request),
          result_ref: d.result_ref ? replacer.text(d.result_ref) : null,
          request_key: d.request_key ? replacer.text(d.request_key) : null,
        })),
        { onConflict: makeUpsertClause(['id'], delCols), jsonCols: new Set(['request']) },
      );

      // 4h. RSCH: research_case (active_master_version=NULL first due to circular FK) -> research_master_deliverable -> update active_master_version
      const rcCols = [
        'account_id', 'dossier_id', 'bench', 'case_kind', 'upstream_bench', 'upstream_dossier_id',
        'upstream_title', 'canonical_id', 'skill_slug', 'deliverable_blueprint', 'interview',
        'active_master_version', 'compile_seq', 'applied_seq', 'pending_trigger', 'next_at', 'updated_at',
      ];
      await batchInsert(
        c,
        'research_case',
        rcCols,
        src.researchCases.map((rc) => ({
          ...rc,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(rc.dossier_id),
          upstream_dossier_id: mapOpt(dossierIdMap, rc.upstream_dossier_id),
          canonical_id: mapOpt(dossierIdMap, rc.canonical_id),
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
        c,
        'research_master_deliverable',
        rmdCols,
        src.researchMasterDeliverables.map((m) => ({
          ...m,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(m.dossier_id),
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
            [rc.active_master_version, ACCOUNT_B, dossierIdMap.get(rc.dossier_id)],
          );
        }
      }

      // 4i. SWARM: swarm_run -> swarm_event (build swarmEventSeqMap) -> update swarm_run seqs -> children
      const srCols = [
        'account_id', 'run_id', 'dossier_id', 'question', 'state', 'phase', 'round', 'plan_version',
        'limit_rounds', 'limit_minutes', 'active_ms', 'active_since', 'members_used', 'projected_seq',
        'state_reason', 'end_reason', 'delegation', 'started_at', 'ended_at', 'created_at', 'updated_at',
        'kickoff_at', 'lead_session', 'redirect_pending', 'narrative', 'narrative_at', 'coverage_mentioned',
        'contract', 'contract_revision', 'driver_version', 'barrier_crossed_at', 'finish_reason',
        'finish_deadline', 'progress_seq', 'delivery_draft',
      ];
      await batchInsert(
        c,
        'swarm_run',
        srCols,
        src.swarmRuns.map((sr) => ({
          ...sr,
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(sr.run_id),
          dossier_id: dossierIdMap.get(sr.dossier_id),
          projected_seq: sr.projected_seq != null ? (eventSeqMap.get(String(sr.projected_seq)) ?? sr.projected_seq) : null,
          delegation: replacer.json(sr.delegation),
          contract: replacer.json(sr.contract),
          delivery_draft: replacer.json(sr.delivery_draft),
        })),
        {
          onConflict: makeUpsertClause(['account_id', 'run_id'], srCols),
          jsonCols: new Set(['delegation', 'contract', 'delivery_draft']),
        },
      );

      // swarm_event (27,382 rows) — idempotent per cloned run_id, builds oldSeq -> newSeq map!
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
            c,
            'swarm_event',
            seCols,
            rows.map((ev) => ({
              account_id: ACCOUNT_B,
              run_id: newRunId,
              dossier_id: dossierIdMap.get(ev.dossier_id),
              at: ev.at,
              type: ev.type,
              data: replacer.json(ev.data),
              source: ev.source,
              source_seq: ev.source_seq != null ? (eventSeqMap.get(String(ev.source_seq)) ?? ev.source_seq) : null,
            })),
            { returning: 'seq', batchSize: 500, jsonCols: new Set(['data']) },
          );
          for (let i = 0; i < rows.length; i++) swarmEventSeqMap.set(String(rows[i].seq), String(inserted[i].seq));
        } else {
          for (let i = 0; i < Math.min(rows.length, existing.length); i++) {
            swarmEventSeqMap.set(String(rows[i].seq), String(existing[i].seq));
          }
        }
      }

      // Update swarm_run.progress_seq using mapped swarmEventSeqMap
      for (const sr of src.swarmRuns) {
        if (sr.progress_seq != null) {
          const mapped = swarmEventSeqMap.get(String(sr.progress_seq)) ?? sr.progress_seq;
          await c.query(
            'UPDATE swarm_run SET progress_seq = $1 WHERE account_id = $2 AND run_id = $3',
            [mapped, ACCOUNT_B, runIdMap.get(sr.run_id)],
          );
        }
      }

      // Remaining swarm_* tables in FK dependency order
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
        {
          onConflict: makeUpsertClause(['account_id', 'run_id', 'id', 'version'], sClaimCols),
          jsonCols: new Set(['conditions', 'negative', 'valid_window', 'dimension_ids']),
        },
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
        {
          onConflict: makeIgnoreClause(['account_id', 'run_id', 'id']),
          jsonCols: new Set(['evidence_ids', 'receipt_ids', 'conflict_refs']),
        },
      );

      const sDelCols = [
        'account_id', 'run_id', 'version', 'freeze_seq', 'report', 'contract_result',
        'content_hash', 'frozen', 'pack_key', 'junk_key', 'archive_state',
        'created_at', 'published_at', 'master_notified',
      ];
      const rewrittenPackManifests = new Map();
      await batchInsert(
        c, 'swarm_delivery', sDelCols,
        src.swarmDeliveries.map((r) => {
          const newRunId = runIdMap.get(r.run_id);
          const sRun = src.swarmRuns.find((sr) => sr.run_id === r.run_id);
          const newDossierId = dossierIdMap.get(sRun?.dossier_id);
          const mappedFreezeSeq = swarmEventSeqMap.get(String(r.freeze_seq)) ?? r.freeze_seq;
          const frozenJson = replacer.json(r.frozen);
          if (frozenJson && typeof frozenJson === 'object') {
            if (frozenJson.manifest && typeof frozenJson.manifest === 'object') {
              frozenJson.manifest = rewriteEvidencePackManifest(frozenJson.manifest, {
                newDossierId,
                newRunId,
                version: r.version,
                newFreezeSeq: mappedFreezeSeq,
              });
              rewrittenPackManifests.set(`${newRunId}:${r.version}`, frozenJson.manifest);
            }
            if ('freezeSeq' in frozenJson) {
              frozenJson.freezeSeq = Number(mappedFreezeSeq);
            }
          }
          return {
            ...r,
            account_id: ACCOUNT_B,
            run_id: newRunId,
            freeze_seq: mappedFreezeSeq,
            report: replacer.json(r.report),
            contract_result: replacer.json(r.contract_result),
            frozen: frozenJson,
            pack_key: r.pack_key ? replacer.text(r.pack_key) : null,
            junk_key: r.junk_key ? replacer.text(r.junk_key) : null,
          };
        }),
        {
          onConflict: makeUpsertClause(['account_id', 'run_id', 'version'], sDelCols),
          jsonCols: new Set(['report', 'contract_result', 'frozen']),
        },
      );

      const sPostCols = [
        'id', 'account_id', 'run_id', 'dossier_id', 'col', 'author', 'body', 'at', 'seq',
        'recipient', 'reply_to', 'answered', 'refs', 'scope',
      ];
      await batchInsert(
        c, 'swarm_post', sPostCols,
        src.swarmPosts.map((r) => ({
          ...r,
          id: swarmPostIdMap.get(r.id),
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(r.run_id),
          dossier_id: dossierIdMap.get(r.dossier_id),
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

      const sActCols = [
        'account_id', 'run_id', 'key', 'kind', 'payload', 'state', 'attempt', 'next_at',
        'lease_until', 'generation', 'turn_id', 'last_error', 'created_at', 'updated_at',
      ];
      await batchInsert(
        c, 'swarm_action', sActCols,
        src.swarmActions.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(r.run_id),
          payload: replacer.json(r.payload),
          turn_id: mapOpt(dshTurnIdMap, r.turn_id),
        })),
        { onConflict: makeUpsertClause(['account_id', 'run_id', 'key'], sActCols), jsonCols: new Set(['payload']) },
      );

      const sCallCols = ['account_id', 'run_id', 'call_id', 'name', 'bus_seq'];
      await batchInsert(
        c, 'swarm_call', sCallCols,
        src.swarmCalls.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(r.run_id),
          bus_seq: swarmEventSeqMap.get(String(r.bus_seq)) ?? r.bus_seq,
        })),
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
        src.swarmRoundGaps.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(r.run_id),
          seq: swarmEventSeqMap.get(String(r.seq)) ?? r.seq,
        })),
        { onConflict: makeUpsertClause(['account_id', 'run_id', 'plan_version', 'round'], sGapCols), jsonCols: new Set(['matrix', 'lanes', 'stats']) },
      );

      const sIntCols = ['id', 'account_id', 'run_id', 'dossier_id', 'kind', 'text', 'target', 'state', 'approval_id', 'result', 'at', 'updated_at'];
      await batchInsert(
        c, 'swarm_intervention', sIntCols,
        src.swarmInterventions.map((r) => ({
          ...r,
          id: swarmInterventionIdMap.get(r.id),
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(r.run_id),
          dossier_id: dossierIdMap.get(r.dossier_id),
          approval_id: mapOpt(approvalIdMap, r.approval_id),
        })),
        { onConflict: makeUpsertClause(['id'], sIntCols), jsonCols: new Set(['target']) },
      );

      const sInbCols = ['id', 'account_id', 'run_id', 'target', 'kind', 'text', 'intervention_id', 'state', 'reason', 'created_at', 'delivered_at', 'handed_at'];
      await batchInsert(
        c, 'swarm_inbox', sInbCols,
        src.swarmInboxes.map((r) => ({
          ...r,
          id: swarmInboxIdMap.get(r.id),
          account_id: ACCOUNT_B,
          run_id: runIdMap.get(r.run_id),
          intervention_id: mapOpt(swarmInterventionIdMap, r.intervention_id),
        })),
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

      // 4j. CURR bindings
      const cibCols = ['account_id', 'source_id', 'dossier_id', 'status', 'created_at', 'updated_at'];
      await batchInsert(
        c, 'curriculum_import_binding', cibCols,
        src.currImportBindings.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeUpsertClause(['account_id', 'source_id'], cibCols) },
      );

      const csbCols = ['account_id', 'curriculum_dossier_id', 'research_dossier_id', 'run_id', 'created_at', 'updated_at'];
      await batchInsert(
        c, 'curriculum_scout_binding', csbCols,
        src.currScoutBindings.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          curriculum_dossier_id: dossierIdMap.get(r.curriculum_dossier_id),
          research_dossier_id: dossierIdMap.get(r.research_dossier_id),
          run_id: runIdMap.get(r.run_id) ?? r.run_id,
        })),
        { onConflict: makeUpsertClause(['account_id', 'curriculum_dossier_id', 'run_id'], csbCols) },
      );

      // 4k. VAULT (preserve vault_asset.id & vault_decomposition.id under Account B PK so all creative_world / vault_ref / files URLs stay 100% intact!)
      const vaCols = [
        'account_id', 'id', 'type', 'name', 'tags', 'prompt', 'payload', 'source',
        'source_key', 'status', 'files', 'thumb_path', 'created_at', 'updated_at',
      ];
      await batchInsert(
        c, 'vault_asset', vaCols,
        src.vaultAssets.map((r) => ({ ...r, account_id: ACCOUNT_B })),
        { onConflict: makeUpsertClause(['account_id', 'id'], vaCols), jsonCols: new Set(['payload', 'files']) },
      );

      const vdCols = [
        'account_id', 'id', 'status', 'title', 'tracks', 'input', 'budget', 'reserved_cny',
        'cost_known', 'cost_cny', 'asset_ids', 'error', 'created_at', 'started_at',
        'finished_at', 'updated_at', 'assets',
      ];
      await batchInsert(
        c, 'vault_decomposition', vdCols,
        src.vaultDecompositions.map((r) => ({ ...r, account_id: ACCOUNT_B })),
        {
          onConflict: makeUpsertClause(['account_id', 'id'], vdCols),
          jsonCols: new Set(['input', 'budget', 'asset_ids', 'error', 'assets']),
        },
      );

      // 4l. CRTV (insert creative_world FIRST so RLS on asset_folder/asset/asset_version/asset_ref passes!)
      const cwCols = ['account_id', 'dossier_id', 'revision', 'document', 'updated_at'];
      await batchInsert(
        c, 'creative_world', cwCols,
        src.creativeWorlds.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          document: replacer.json(r.document),
        })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id'], cwCols), jsonCols: new Set(['document']) },
      );

      const cWorkCols = ['account_id', 'dossier_id', 'work_id', 'revision', 'document', 'created_at', 'updated_at'];
      await batchInsert(
        c, 'creative_work', cWorkCols,
        src.creativeWorks.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          document: replacer.json(r.document),
        })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id', 'work_id'], cWorkCols), jsonCols: new Set(['document']) },
      );

      const cifCols = ['account_id', 'dossier_id', 'file_id', 'mime', 'bytes', 'width', 'height', 'created_at'];
      await batchInsert(
        c, 'creative_image_file', cifCols,
        src.creativeImageFiles.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeUpsertClause(['account_id', 'file_id'], cifCols) },
      );

      const cpaCols = ['account_id', 'dossier_id', 'entity_id', 'asset_id', 'document', 'updated_at'];
      await batchInsert(
        c, 'creative_person_asset', cpaCols,
        src.creativePersonAssets.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          document: replacer.json(r.document),
        })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id', 'entity_id'], cpaCols), jsonCols: new Set(['document']) },
      );

      const cChkCols = ['account_id', 'dossier_id', 'revision', 'run', 'at'];
      await batchInsert(
        c, 'creative_check', cChkCols,
        src.creativeChecks.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id'], cChkCols), jsonCols: new Set(['run']) },
      );

      const cVerCols = ['account_id', 'dossier_id', 'n', 'summary', 'changes', 'revision', 'world', 'at'];
      await batchInsert(
        c, 'creative_version', cVerCols,
        src.creativeVersions.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          world: replacer.json(r.world),
        })),
        { onConflict: makeIgnoreClause(['account_id', 'dossier_id', 'n']), jsonCols: new Set(['world']) },
      );

      const cImpCols = ['account_id', 'dossier_id', 'from_version', 'to_version', 'state', 'document', 'updated_at'];
      await batchInsert(
        c, 'creative_impact_scan', cImpCols,
        src.creativeImpactScans.map((r) => ({ ...r, account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id', 'from_version', 'to_version'], cImpCols), jsonCols: new Set(['document']) },
      );

      const cJobCols = ['account_id', 'dossier_id', 'id', 'work_id', 'kind', 'state', 'document', 'created_at', 'updated_at'];
      await batchInsert(
        c, 'creative_job', cJobCols,
        src.creativeJobs.map((r) => ({ ...r, account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id', 'id'], cJobCols), jsonCols: new Set(['document']) },
      );

      const cAstCols = ['id', 'account_id', 'dossier_id', 'name', 'format', 'content', 'created_at'];
      await batchInsert(
        c, 'creative_asset', cAstCols,
        src.creativeAssets.map((r) => ({ ...r, id: stableUuid('creative_asset', r.id), account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['id'], cAstCols) },
      );

      const cLogCols = ['id', 'account_id', 'dossier_id', 'asset_kind', 'asset_id', 'action', 'actor', 'detail', 'at'];
      await batchInsert(
        c, 'creative_asset_log', cLogCols,
        src.creativeAssetLogs.map((r) => ({ ...r, id: stableUuid('creative_asset_log', r.id), account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['id'], cLogCols), jsonCols: new Set(['detail']) },
      );

      // creative_op (seq-keyed, idempotent by count per dossier)
      const creativeOpSeqMap = new Map();
      const cOpsByDossier = new Map();
      for (const op of src.creativeOps) {
        const list = cOpsByDossier.get(op.dossier_id) ?? [];
        list.push(op);
        cOpsByDossier.set(op.dossier_id, list);
      }
      const cOpCols = ['account_id', 'dossier_id', 'revision', 'actor', 'op', 'summary', 'detail', 'at'];
      for (const [oldDossierId, rows] of cOpsByDossier.entries()) {
        const newDossierId = dossierIdMap.get(oldDossierId);
        const existing = (await c.query('SELECT seq FROM creative_op WHERE dossier_id = $1 ORDER BY seq ASC', [newDossierId])).rows;
        if (existing.length === rows.length) {
          for (let i = 0; i < rows.length; i++) creativeOpSeqMap.set(String(rows[i].seq), String(existing[i].seq));
        } else if (existing.length === 0) {
          const inserted = await batchInsert(
            c, 'creative_op', cOpCols,
            rows.map((op) => ({ ...op, account_id: ACCOUNT_B, dossier_id: newDossierId, detail: replacer.json(op.detail) })),
            { returning: 'seq', jsonCols: new Set(['detail']) },
          );
          for (let i = 0; i < rows.length; i++) creativeOpSeqMap.set(String(rows[i].seq), String(inserted[i].seq));
        } else {
          for (let i = 0; i < Math.min(rows.length, existing.length); i++) {
            creativeOpSeqMap.set(String(rows[i].seq), String(existing[i].seq));
          }
        }
      }

      // creative_event (seq-keyed, idempotent by count per dossier)
      const cEvsByDossier = new Map();
      for (const ev of src.creativeEvents) {
        const list = cEvsByDossier.get(ev.dossier_id) ?? [];
        list.push(ev);
        cEvsByDossier.set(ev.dossier_id, list);
      }
      const cEvCols = ['account_id', 'dossier_id', 'type', 'data', 'at'];
      for (const [oldDossierId, rows] of cEvsByDossier.entries()) {
        const newDossierId = dossierIdMap.get(oldDossierId);
        const existing = (await c.query('SELECT count(*)::int AS cnt FROM creative_event WHERE dossier_id = $1', [newDossierId])).rows[0].cnt;
        if (existing === 0) {
          await batchInsert(
            c, 'creative_event', cEvCols,
            rows.map((ev) => ({ ...ev, account_id: ACCOUNT_B, dossier_id: newDossierId, data: replacer.json(ev.data) })),
            { jsonCols: new Set(['data']) },
          );
        }
      }

      // asset_folder -> asset -> asset_version -> asset_ref -> vault_ref
      const afCols = ['id', 'dossier_id', 'bench', 'path', 'label', 'depth', 'fixed', 'accepts', 'sort', 'created_at'];
      await batchInsert(
        c, 'asset_folder', afCols,
        src.assetFolders.map((f) => ({
          ...f,
          id: folderIdMap.get(f.id),
          dossier_id: dossierIdMap.get(f.dossier_id),
        })),
        { onConflict: makeUpsertClause(['id'], afCols) },
      );

      const aCols = [
        'id', 'dossier_id', 'folder_id', 'name', 'kind', 'source', 'current_version_id',
        'status', 'legacy_ref', 'created_by', 'created_at', 'updated_at',
      ];
      await batchInsert(
        c, 'asset', aCols,
        src.assets.map((a) => ({
          ...a,
          id: assetIdMap.get(a.id),
          dossier_id: dossierIdMap.get(a.dossier_id),
          folder_id: folderIdMap.get(a.folder_id),
          current_version_id: mapOpt(assetVersionIdMap, a.current_version_id),
        })),
        { onConflict: makeUpsertClause(['id'], aCols) },
      );

      const avCols = [
        'id', 'asset_id', 'n', 'parent_version_id', 'content_hash', 'storage', 'body', 'file_id',
        'view', 'mime', 'bytes', 'summary', 'summary_model', 'cost_cny', 'cost_known', 'actor',
        'op_seq', 'created_at', 'legacy_version_id',
      ];
      await batchInsert(
        c, 'asset_version', avCols,
        src.assetVersions.map((v) => ({
          ...v,
          id: assetVersionIdMap.get(v.id),
          asset_id: assetIdMap.get(v.asset_id),
          parent_version_id: mapOpt(assetVersionIdMap, v.parent_version_id),
          op_seq: v.op_seq != null ? (creativeOpSeqMap.get(String(v.op_seq)) ?? v.op_seq) : null,
        })),
        { onConflict: makeUpsertClause(['id'], avCols) },
      );

      const arCols = ['id', 'asset_id', 'version_id', 'user_type', 'user_id', 'role', 'label', 'created_at'];
      await batchInsert(
        c, 'asset_ref', arCols,
        src.assetRefs.map((r) => ({
          ...r,
          id: assetRefIdMap.get(r.id),
          asset_id: assetIdMap.get(r.asset_id),
          version_id: mapOpt(assetVersionIdMap, r.version_id),
        })),
        { onConflict: makeUpsertClause(['id'], arCols) },
      );

      const vrCols = ['account_id', 'id', 'dossier_id', 'vault_id', 'local_asset_id', 'local_version_id', 'created_at'];
      await batchInsert(
        c, 'vault_ref', vrCols,
        src.vaultRefs.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          id: vaultRefIdMap.get(r.id),
          dossier_id: dossierIdMap.get(r.dossier_id),
          local_asset_id: mapOpt(assetIdMap, r.local_asset_id),
          local_version_id: mapOpt(assetVersionIdMap, r.local_version_id),
        })),
        { onConflict: makeUpsertClause(['account_id', 'id'], vrCols) },
      );

      // 4m. EXPL tables
      const epCols = ['account_id', 'dossier_id', 'revision', 'state', 'document', 'created_at', 'updated_at', 'next_check_at'];
      await batchInsert(
        c, 'explore_plan', epCols,
        src.explorePlans.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          document: replacer.json(r.document),
        })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id'], epCols), jsonCols: new Set(['document']) },
      );

      const eprCols = ['account_id', 'dossier_id', 'revision', 'state', 'document', 'created_at'];
      await batchInsert(
        c, 'explore_plan_revision', eprCols,
        src.explorePlanRevisions.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          document: replacer.json(r.document),
        })),
        { onConflict: makeIgnoreClause(['account_id', 'dossier_id', 'revision']), jsonCols: new Set(['document']) },
      );

      const eRefCols = [
        'id', 'account_id', 'dossier_id', 'origin', 'kind', 'image_path', 'mime', 'width', 'height',
        'page_url', 'page_title', 'author', 'platform', 'taken_at', 'stop_id', 'removed_at', 'created_at',
      ];
      await batchInsert(
        c, 'explore_ref', eRefCols,
        src.exploreRefs.map((r) => ({
          ...r,
          id: exploreRefIdMap.get(r.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeUpsertClause(['id'], eRefCols) },
      );

      const eSnapCols = ['account_id', 'dossier_id', 'revision', 'key', 'path', 'mime', 'attribution', 'bytes', 'created_at'];
      await batchInsert(
        c, 'explore_snapshot', eSnapCols,
        src.exploreSnapshots.map((r) => ({ ...r, account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id', 'revision', 'key'], eSnapCols) },
      );

      const eWthCols = ['account_id', 'dossier_id', 'key', 'at', 'signature', 'state', 'hours', 'from_date', 'source', 'reason', 'fetched_at', 'updated_at'];
      await batchInsert(
        c, 'explore_weather', eWthCols,
        src.exploreWeathers.map((r) => ({ ...r, account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['account_id', 'dossier_id', 'key'], eWthCols), jsonCols: new Set(['at', 'hours', 'source']) },
      );

      const eWchkCols = [
        'id', 'account_id', 'dossier_id', 'checked_at', 'slot', 'reason', 'plan_revision',
        'state', 'summary', 'detail', 'suggestion_id', 'judge_model', 'judge_known',
      ];
      await batchInsert(
        c, 'explore_weather_check', eWchkCols,
        src.exploreWeatherChecks.map((r) => ({
          ...r,
          id: stableUuid('explore_weather_check', r.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeIgnoreClause(['id']), jsonCols: new Set(['detail']) },
      );

      const eAuthCols = ['account_id', 'dossier_id', 'message_id', 'approval_id', 'used_at'];
      await batchInsert(
        c, 'explore_authorization', eAuthCols,
        src.exploreAuthorizations.map((r) => ({
          ...r,
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          approval_id: mapOpt(approvalIdMap, r.approval_id),
        })),
        { onConflict: makeIgnoreClause(['account_id', 'dossier_id', 'message_id']) },
      );

      const eFeCols = [
        'server_id', 'account_id', 'dossier_id', 'client_id', 'kind', 'stop_id', 'stop_name',
        'plan_revision', 'at', 'tz', 'text', 'situation', 'position', 'refers_to', 'correction', 'received_at',
      ];
      await batchInsert(
        c, 'explore_field_event', eFeCols,
        src.exploreFieldEvents.map((r) => ({
          ...r,
          server_id: stableUuid('explore_field_event', r.server_id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
        })),
        { onConflict: makeIgnoreClause(['server_id']), jsonCols: new Set(['position', 'correction']) },
      );

      const eCgCols = ['id', 'account_id', 'dossier_id', 'label', 'fingerprint', 'timezone', 'timezone_basis', 'offset_sec', 'residual_sec', 'status', 'created_at', 'updated_at'];
      await batchInsert(
        c, 'explore_camera_group', eCgCols,
        src.exploreCameraGroups.map((r) => ({ ...r, id: exploreCamGroupIdMap.get(r.id), account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['id'], eCgCols) },
      );

      const ePbCols = ['id', 'account_id', 'dossier_id', 'files', 'bytes', 'unsupported', 'uploaded', 'processed', 'failed', 'created_at'];
      await batchInsert(
        c, 'explore_photo_batch', ePbCols,
        src.explorePhotoBatches.map((r) => ({ ...r, id: exploreBatchIdMap.get(r.id), account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeUpsertClause(['id'], ePbCols), jsonCols: new Set(['unsupported']) },
      );

      const ePhCols = [
        'id', 'account_id', 'dossier_id', 'batch_id', 'file_name', 'bytes', 'sha256', 'status', 'error',
        'original_path', 'thumb_path', 'preview_path', 'exif', 'taken_raw', 'taken_ts', 'corrected_ts',
        'time_basis', 'time_trust', 'camera_group_id', 'placement_stop_id', 'placement_basis',
        'placement_lng', 'placement_lat', 'placement_manual', 'ai_mark', 'ai_reason', 'ai_inspected',
        'picked', 'stats', 'created_at', 'updated_at', 'deleted_at',
      ];
      await batchInsert(
        c, 'explore_photo', ePhCols,
        src.explorePhotos.map((r) => ({
          ...r,
          id: explorePhotoIdMap.get(r.id),
          account_id: ACCOUNT_B,
          dossier_id: dossierIdMap.get(r.dossier_id),
          batch_id: mapOpt(exploreBatchIdMap, r.batch_id),
          camera_group_id: mapOpt(exploreCamGroupIdMap, r.camera_group_id),
        })),
        { onConflict: makeUpsertClause(['id'], ePhCols), jsonCols: new Set(['exif', 'stats']) },
      );

      const eTrCols = ['account_id', 'dossier_id', 'revision', 'markdown', 'photo_ids', 'sources', 'created_at'];
      await batchInsert(
        c, 'explore_travelogue', eTrCols,
        src.exploreTravelogues.map((r) => ({ ...r, account_id: ACCOUNT_B, dossier_id: dossierIdMap.get(r.dossier_id) })),
        { onConflict: makeIgnoreClause(['account_id', 'dossier_id', 'revision']), jsonCols: new Set(['photo_ids', 'sources']) },
      );

      // explore_op (seq-keyed, idempotent by count per dossier)
      const exploreOpSeqMap = new Map();
      const eOpsByDossier = new Map();
      for (const op of src.exploreOps) {
        const list = eOpsByDossier.get(op.dossier_id) ?? [];
        list.push(op);
        eOpsByDossier.set(op.dossier_id, list);
      }
      const eOpCols = ['account_id', 'dossier_id', 'revision', 'actor', 'op', 'summary', 'detail', 'inverse', 'undone_by', 'created_at'];
      for (const [oldDossierId, rows] of eOpsByDossier.entries()) {
        const newDossierId = dossierIdMap.get(oldDossierId);
        const existing = (await c.query('SELECT seq FROM explore_op WHERE dossier_id = $1 ORDER BY seq ASC', [newDossierId])).rows;
        if (existing.length === rows.length) {
          for (let i = 0; i < rows.length; i++) exploreOpSeqMap.set(String(rows[i].seq), String(existing[i].seq));
        } else if (existing.length === 0) {
          const inserted = await batchInsert(
            c, 'explore_op', eOpCols,
            rows.map((op) => ({
              ...op,
              account_id: ACCOUNT_B,
              dossier_id: newDossierId,
              detail: replacer.json(op.detail),
              inverse: replacer.json(op.inverse),
              undone_by: null,
            })),
            { returning: 'seq', jsonCols: new Set(['detail', 'inverse']) },
          );
          for (let i = 0; i < rows.length; i++) exploreOpSeqMap.set(String(rows[i].seq), String(inserted[i].seq));
          for (const op of rows) {
            if (op.undone_by != null) {
              const newSeq = exploreOpSeqMap.get(String(op.seq));
              const newUndone = exploreOpSeqMap.get(String(op.undone_by)) ?? op.undone_by;
              await c.query('UPDATE explore_op SET undone_by = $1 WHERE seq = $2', [newUndone, newSeq]);
            }
          }
        } else {
          for (let i = 0; i < Math.min(rows.length, existing.length); i++) {
            exploreOpSeqMap.set(String(rows[i].seq), String(existing[i].seq));
          }
        }
      }

      // 4n. dsh_session & dsh_turn (after op seq maps are ready)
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
          dossier_id: dossierIdMap.get(s.dossier_id),
          lease_run_id: mapOpt(runIdMap, s.lease_run_id),
          user_op_cursor: s.user_op_cursor != null ? (exploreOpSeqMap.get(String(s.user_op_cursor)) ?? s.user_op_cursor) : null,
          creative_op_cursor: s.creative_op_cursor != null ? (creativeOpSeqMap.get(String(s.creative_op_cursor)) ?? s.creative_op_cursor) : null,
        })),
        { onConflict: makeUpsertClause(['id'], dsCols) },
      );

      const dtCols = [
        'id', 'account_id', 'dossier_id', 'run_id', 'session_id', 'message_id',
        'state', 'error_code', 'started_at', 'ended_at', 'dispatch_key',
      ];
      await batchInsert(
        c, 'dsh_turn', dtCols,
        src.dshTurns
          .filter((t) => t.run_id == null || runIdMap.has(t.run_id))
          .map((t) => ({
            ...t,
            id: dshTurnIdMap.get(t.id),
            account_id: ACCOUNT_B,
            dossier_id: dossierIdMap.get(t.dossier_id),
            run_id: mapOpt(runIdMap, t.run_id),
            dispatch_key: t.dispatch_key ? replacer.text(t.dispatch_key) : null,
          })),
        { onConflict: makeUpsertClause(['id'], dtCols) },
      );

      return { eventSeqMap, swarmEventSeqMap, creativeOpSeqMap, exploreOpSeqMap, rewrittenPackManifests };
    });

    console.log(`[db] Account B transaction committed cleanly (mapped ${seqMaps.swarmEventSeqMap.size} swarm_events, ${seqMaps.eventSeqMap.size} events)`);

    // 5. Copy & rewrite local disk artifacts (strictly read-only on Account A, isolated APFS clones into Account B).
    const diskStats = { copied: 0, skipped: 0, rewritten: 0 };
    const addStat = (s) => { diskStats.copied += s.copied; diskStats.skipped += s.skipped; };

    // 5a. RSCH ATPCO swarm-data (active/, research/, junk/) + accounts/<B>/dossiers & runs
    const rschOldId = SOURCE_TARGETS.find((t) => t.key === 'rschAtpco').sourceId;
    const rschNewId = dossierIdMap.get(rschOldId);
    const rschRunPairs = src.swarmRuns
      .filter((r) => r.dossier_id === rschOldId)
      .map((r) => [r.run_id, runIdMap.get(r.run_id)]);

    const syncManifestFromSource = async (srcDirPath, dstDirPath, oldRunId, newRunId, versionNum = null) => {
      const srcManifestPath = path.join(srcDirPath, 'manifest.json');
      if (!fs.existsSync(srcManifestPath)) return;
      const dstManifestPath = path.join(dstDirPath, 'manifest.json');
      let parsed;
      if (versionNum != null && seqMaps.rewrittenPackManifests.has(`${newRunId}:${versionNum}`)) {
        parsed = seqMaps.rewrittenPackManifests.get(`${newRunId}:${versionNum}`);
      } else {
        const raw = await fsp.readFile(srcManifestPath, 'utf8');
        parsed = replacer.json(JSON.parse(raw));
        if (parsed.dossierId === rschOldId) parsed.dossierId = rschNewId;
        if (parsed.runId === oldRunId) parsed.runId = newRunId;
        if (parsed.freezeSeq != null && seqMaps.swarmEventSeqMap.has(String(parsed.freezeSeq))) {
          parsed.freezeSeq = Number(seqMaps.swarmEventSeqMap.get(String(parsed.freezeSeq)));
        }
      }
      const nextText = `${JSON.stringify(parsed, null, 2)}\n`;
      const prevText = fs.existsSync(dstManifestPath) ? await fsp.readFile(dstManifestPath, 'utf8') : null;
      if (prevText !== nextText) {
        await writeFileAtomic(dstManifestPath, nextText, 0o600);
        diskStats.rewritten += 1;
      }
    };

    const skipManifest = new Set(['manifest.json']);
    for (const [oldRunId, newRunId] of rschRunPairs) {
      addStat(await copyDirTree(
        path.join(kernelHome, 'swarm-data', ACCOUNT_A, 'active', oldRunId),
        path.join(kernelHome, 'swarm-data', ACCOUNT_B, 'active', newRunId),
      ));
      const srcResearchRun = path.join(kernelHome, 'swarm-data', ACCOUNT_A, 'research', `RSCH-${rschOldId}`, oldRunId);
      const dstResearchRun = path.join(kernelHome, 'swarm-data', ACCOUNT_B, 'research', `RSCH-${rschNewId}`, newRunId);
      addStat(await copyDirTree(srcResearchRun, dstResearchRun, { skipNames: skipManifest }));
      if (fs.existsSync(srcResearchRun)) {
        for (const ver of await fsp.readdir(srcResearchRun)) {
          const mVer = /^v(\d+)$/.exec(ver);
          await syncManifestFromSource(path.join(srcResearchRun, ver), path.join(dstResearchRun, ver), oldRunId, newRunId, mVer ? Number(mVer[1]) : null);
        }
      }
      const srcJunkRun = path.join(kernelHome, 'swarm-data', ACCOUNT_A, 'junk', `RSCH-${rschOldId}`, oldRunId);
      const dstJunkRun = path.join(kernelHome, 'swarm-data', ACCOUNT_B, 'junk', `RSCH-${rschNewId}`, newRunId);
      addStat(await copyDirTree(srcJunkRun, dstJunkRun, { skipNames: skipManifest }));
      await syncManifestFromSource(srcJunkRun, dstJunkRun, oldRunId, newRunId);

      addStat(await copyDirTree(
        path.join(kernelHome, 'accounts', ACCOUNT_A, 'runs', oldRunId),
        path.join(kernelHome, 'accounts', ACCOUNT_B, 'runs', newRunId),
      ));
    }
    // Account workspace files for rschAtpco (copy work/ + team/<oldRun> -> team/<newRun>)
    const srcRschAccDir = path.join(kernelHome, 'accounts', ACCOUNT_A, 'dossiers', rschOldId);
    const dstRschAccDir = path.join(kernelHome, 'accounts', ACCOUNT_B, 'dossiers', rschNewId);
    addStat(await copyDirTree(path.join(srcRschAccDir, 'work'), path.join(dstRschAccDir, 'work')));
    for (const [oldRunId, newRunId] of rschRunPairs) {
      addStat(await copyDirTree(path.join(srcRschAccDir, 'team', oldRunId), path.join(dstRschAccDir, 'team', newRunId)));
    }

    // 5b. CURR JSON files + companion transcripts (all 6 courses)
    const currCoursesSummary = [];
    for (const target of SOURCE_TARGETS.filter((t) => t.bench === 'curriculum')) {
      const oldId = target.sourceId;
      const newId = dossierIdMap.get(oldId);
      const srcJson = path.join(kernelHome, 'curriculum', ACCOUNT_A, `${oldId}.json`);
      const dstJson = path.join(kernelHome, 'curriculum', ACCOUNT_B, `${newId}.json`);
      if (!fs.existsSync(srcJson)) {
        throw new Error(`Missing Account A curriculum JSON: ${srcJson}`);
      }
      const rawDoc = JSON.parse(await fsp.readFile(srcJson, 'utf8'));
      const rewrittenDoc = replacer.json(rawDoc);
      rewrittenDoc.id = newId;
      await writeFileAtomic(dstJson, `${JSON.stringify(rewrittenDoc, null, 2)}\n`, 0o600);
      diskStats.rewritten += 1;

      const srcTranscript = path.join(kernelHome, 'transcripts', ACCOUNT_A, `${oldId}.jsonl`);
      const dstTranscript = path.join(kernelHome, 'transcripts', ACCOUNT_B, `${newId}.jsonl`);
      if (fs.existsSync(srcTranscript)) {
        const did = await copyFileIsolated(srcTranscript, dstTranscript, 0o600);
        if (did) diskStats.copied += 1; else diskStats.skipped += 1;
      }

      const dRow = src.dossiers.find((d) => d.id === oldId);
      currCoursesSummary.push({
        key: target.key,
        dossierId: newId,
        title: dRow.title,
        subject: rewrittenDoc.subject || dRow.title,
        materials: (rewrittenDoc.materials ?? []).length,
        syllabi: (rewrittenDoc.syllabi ?? []).length,
        nodes: (rewrittenDoc.nodes ?? []).length,
        exams: Object.keys(rewrittenDoc.exams ?? {}).length,
        anatomies: Object.keys(rewrittenDoc.anatomies ?? {}).length,
        games: Object.keys(rewrittenDoc.games ?? {}).length,
      });
    }

    // 5c. CRTV museum assets (~/.local/state/reinlab/creative-assets/<A>/<oldId> -> <B>/<newId>)
    const crtvOldId = SOURCE_TARGETS.find((t) => t.key === 'crtvMuseum').sourceId;
    const crtvNewId = dossierIdMap.get(crtvOldId);
    addStat(await copyDirTree(
      path.join(CREATIVE_ASSETS_ROOT, ACCOUNT_A, crtvOldId),
      path.join(CREATIVE_ASSETS_ROOT, ACCOUNT_B, crtvNewId),
      { fileMode: 0o644 },
    ));

    // 5d. CRTV Vault assets + succeeded decompositions (~/.local/state/reinlab/creative-vault/<A>/ -> <B>/)
    for (const va of src.vaultAssets) {
      addStat(await copyDirTree(
        path.join(CREATIVE_VAULT_ROOT, ACCOUNT_A, va.id),
        path.join(CREATIVE_VAULT_ROOT, ACCOUNT_B, va.id),
      ));
    }
    for (const vd of src.vaultDecompositions) {
      addStat(await copyDirTree(
        path.join(CREATIVE_VAULT_ROOT, ACCOUNT_A, '_decompositions', vd.id),
        path.join(CREATIVE_VAULT_ROOT, ACCOUNT_B, '_decompositions', vd.id),
      ));
    }

    // 5e. EXPL Dalian refs, snapshots, books (<KH>/dossiers/<oldId> -> <KH>/dossiers/<newId>)
    const explOldId = SOURCE_TARGETS.find((t) => t.key === 'explDalian').sourceId;
    const explNewId = dossierIdMap.get(explOldId);
    const srcExplDir = path.join(kernelHome, 'dossiers', explOldId);
    const dstExplDir = path.join(kernelHome, 'dossiers', explNewId);
    addStat(await copyDirTree(path.join(srcExplDir, 'refs'), path.join(dstExplDir, 'refs')));
    addStat(await copyDirTree(path.join(srcExplDir, 'snapshots'), path.join(dstExplDir, 'snapshots')));
    for (const art of src.dossierArtifacts.filter((a) => a.dossier_id === explOldId)) {
      const srcBook = path.join(srcExplDir, 'books', `${art.id}.pdf`);
      const dstBook = path.join(dstExplDir, 'books', `${artifactIdMap.get(art.id)}.pdf`);
      if (fs.existsSync(srcBook)) {
        const did = await copyFileIsolated(srcBook, dstBook, 0o600);
        if (did) diskStats.copied += 1; else diskStats.skipped += 1;
      }
    }

    console.log(`[disk] Files synced: copied=${diskStats.copied}, upToDate=${diskStats.skipped}, rewritten=${diskStats.rewritten}`);

    // 6. Verify Account A dossier counts are 100% unchanged!
    const postCountA = await withAccountTx(pool, ACCOUNT_A, true, async (c) =>
      (await c.query('SELECT bench, count(*)::int AS cnt FROM dossier GROUP BY bench ORDER BY bench')).rows,
    );
    if (JSON.stringify(postCountA) !== JSON.stringify(src.countByBench)) {
      throw new Error('ACCOUNT_A_COUNTS_CHANGED');
    }

    // 7. Extract exact CRTV Shot 6 & Shot 8 metadata and top Vault highlights for showcase-ids.json.
    const museumDoc = src.creativeWorlds.find((w) => w.dossier_id === crtvOldId)?.document ?? {};
    const entityById = new Map((museumDoc.entities ?? []).map((e) => [e.id, e]));
    const shotInfo = (n) => {
      const s = (museumDoc.shots ?? []).find((x) => x.n === n);
      if (!s) return null;
      const place = entityById.get(s.placeId);
      const actors = (s.cast ?? []).map((m) => ({
        entityId: m.entityId,
        name: entityById.get(m.entityId)?.name ?? m.entityId,
        pose: m.pose,
        facing: m.facing,
        at: m.at,
        to: m.to ?? null,
        waypointsCount: Array.isArray(m.waypoints) ? m.waypoints.length : 0,
      }));
      return {
        n: s.n,
        id: s.id,
        label: `镜 ${String(s.n).padStart(2, '0')}`,
        placeId: s.placeId,
        placeName: place?.name ?? null,
        durationSec: s.durationSec ?? null,
        actors,
        followMode: s.camera?.followMode ?? null,
      };
    };

    const vaultHighlights = await withAccountTx(pool, ACCOUNT_B, true, async (c) => {
      const out = {};
      for (const type of ['motion', 'performance', 'camera']) {
        const rows = (await c.query(
          "SELECT id, name, source, thumb_path FROM vault_asset WHERE status = 'active' AND type = $1 ORDER BY (jsonb_array_length(coalesce(files, '[]'::jsonb)) > 0) DESC, updated_at DESC LIMIT 6",
          [type],
        )).rows;
        out[type] = rows.map((r) => ({ id: r.id, name: r.name, source: r.source }));
      }
      return out;
    });

    const idByKey = Object.fromEntries(SOURCE_TARGETS.map((t) => [t.key, dossierIdMap.get(t.sourceId)]));
    const showcaseIds = {
      accountId: ACCOUNT_B,
      username: ACCOUNT_B_USERNAME,
      rschProposal: RSCH_PROPOSAL_B_ID,
      rschAtpco: idByKey.rschAtpco,
      currFeatured: idByKey[FEATURED_CURR_KEY],
      featuredCurrKey: FEATURED_CURR_KEY,
      currAtpco: idByKey.currAtpco,
      currMathStat: idByKey.currMathStat,
      currSumerian: idByKey.currSumerian,
      currQuant: idByKey.currQuant,
      currMacro: idByKey.currMacro,
      currBio: idByKey.currBio,
      crtvMuseum: idByKey.crtvMuseum,
      explDalian: idByKey.explDalian,
      engrTourism: idByKey.engrTourism,
      engrProjectId: ENGR_PROJECT_ID,
      currCourses: currCoursesSummary,
      crtvShots: {
        shot6: shotInfo(6),
        shot8: shotInfo(8),
      },
      vaultHighlights,
    };

    await writeFileAtomic(OUTPUT_IDS_PATH, `${JSON.stringify(showcaseIds, null, 2)}\n`, 0o644);
    console.log(`[done] Wrote ${OUTPUT_IDS_PATH} and ${TOUR_SHOWCASE_ENV_PATH} (Account A untouched: ${JSON.stringify(postCountA)})`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[clone-showcase-to-b] FAILED:', err);
  process.exit(1);
});

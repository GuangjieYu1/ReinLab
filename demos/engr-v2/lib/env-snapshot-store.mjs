// Local Remote-Environment Snapshot & One-Click Restore Store (backed by PGlite PostgreSQL).
// Captures real GET data from remote/live environment into immutable PGlite baseline tables,
// activates zero-flake local replay on :4230, records mutations in a delta table, and restores
// byte-identical baseline in <50ms for repeatable tests & derived tests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const GATEWAY_BASE = process.env.ENGR_GATEWAY_URL || 'http://127.0.0.1:4230';
let sharedPgPromise = null;

export function getSnapshotPg(dataDir) {
  if (!sharedPgPromise) {
    sharedPgPromise = (async () => {
      try {
        const dir = path.join(dataDir, 'env-snapshots-pglite');
        fs.mkdirSync(dir, { recursive: true });
        const db = new PGlite(dir);
        await db.waitReady;
        return db;
      } catch {
        return null;
      }
    })();
  }
  return sharedPgPromise;
}

// Fallback in-memory store if PGlite is unavailable on a host
const memSnapshots = new Map(); // id -> snapshot meta
const memEntries = new Map(); // id -> entries[]
const memMutations = new Map(); // id -> mutations[]

let tablesReady = false;

export async function ensureSnapshotTables(pg) {
  if (!pg || tablesReady) return;
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS env_snapshots (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      base_host TEXT NOT NULL,
      created_at TEXT NOT NULL,
      entry_count INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS env_snapshot_entries (
      id SERIAL PRIMARY KEY,
      snapshot_id TEXT NOT NULL,
      method TEXT NOT NULL,
      path_norm TEXT NOT NULL,
      query_norm TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'application/json; charset=utf-8',
      body_text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_env_snap_entries_sid ON env_snapshot_entries(snapshot_id);
    CREATE TABLE IF NOT EXISTS env_snapshot_mutations (
      id SERIAL PRIMARY KEY,
      snapshot_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      method TEXT NOT NULL,
      path_norm TEXT NOT NULL,
      req_body TEXT NOT NULL DEFAULT '',
      resp_status INTEGER NOT NULL DEFAULT 200,
      resp_body TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_env_snap_mut_sid ON env_snapshot_mutations(snapshot_id);
  `);
  tablesReady = true;
}

function normalizeUrlParts(rawUrl) {
  try {
    const u = new URL(rawUrl, 'http://localhost');
    const params = [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const queryNorm = params.map(([k, v]) => `${k}=${v}`).join('&');
    return { pathNorm: u.pathname, queryNorm };
  } catch {
    const [p, q = ''] = String(rawUrl || '/').split('?');
    return { pathNorm: p || '/', queryNorm: q };
  }
}

export async function listSnapshots({ pg, pid }) {
  let activeGateway = { active: false, id: '', projectId: pid, name: '', entryCount: 0, mutationCount: 0, createdAt: '' };
  try {
    const r = await fetch(`${GATEWAY_BASE}/api/internal/snapshot/status?projectId=${encodeURIComponent(pid)}`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) activeGateway = await r.json();
  } catch {}

  if (pg) {
    await ensureSnapshotTables(pg);
    const res = await pg.query(
      `SELECT s.id, s.project_id, s.name, s.base_host, s.created_at, s.entry_count, s.summary_json,
              (SELECT COUNT(*) FROM env_snapshot_mutations m WHERE m.snapshot_id = s.id) AS mutation_count
       FROM env_snapshots s
       WHERE s.project_id = $1
       ORDER BY s.created_at DESC
       LIMIT 20`,
      [pid],
    );
    const items = (res.rows || []).map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      baseHost: row.base_host,
      createdAt: row.created_at,
      entryCount: Number(row.entry_count || 0),
      mutationCount: Number(row.mutation_count || 0),
      active: Boolean(activeGateway.active && activeGateway.id === row.id),
      summary: (() => { try { return JSON.parse(row.summary_json || '{}'); } catch { return {}; } })(),
    }));
    return { ok: true, engine: 'pglite', active: activeGateway, items };
  }

  const items = [...memSnapshots.values()]
    .filter((s) => s.projectId === pid)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((s) => ({
      ...s,
      mutationCount: (memMutations.get(s.id) || []).length,
      active: Boolean(activeGateway.active && activeGateway.id === s.id),
    }));
  return { ok: true, engine: 'memory', active: activeGateway, items };
}

function defaultSeedPathsForProject(bundle, pid = '') {
  const paths = new Set();
  for (const sf of (bundle?.verifySurfaces || [])) {
    if (sf?.sourceMode === 'sandbox' && sf?.sandboxSurfaceId) {
      const hp = sf.healthPath && sf.healthPath !== '/' ? sf.healthPath : '';
      if (hp) paths.add(`/s/${pid || bundle?.id}/${sf.sandboxSurfaceId}${hp.startsWith('/') ? hp : `/${hp}`}`);
      else if (sf.url) paths.add(sf.url);
    }
  }
  for (const r of (bundle?.repos || [])) {
    const p = r?.runtimeProfile;
    if (p?.authProbe?.path) paths.add(p.authProbe.path);
    const prefix = p?.proxy?.prefix || '';
    if (prefix === '/admin' || prefix === '/admin/api') {
      paths.add('/admin/api/auth/me');
      paths.add('/admin/api/categories');
      paths.add('/admin/api/suppliers?page=1&pageSize=50');
      paths.add('/admin/api/stores?page=1&pageSize=50');
      paths.add('/admin/api/product-pools/items?page=1&pageSize=20');
      paths.add('/admin/api/products?page=1&pageSize=20');
      paths.add('/admin/api/accounts?page=1&pageSize=20');
    } else if (prefix === '/store' || prefix === '/store/api') {
      paths.add('/store/api/auth/me');
    } else if (prefix === '/supplier' || prefix === '/supplier/api') {
      paths.add('/supplier/api/auth/me');
    }
  }
  return [...paths];
}

export async function captureRemoteSnapshot({ pg, pid, bundle, name = '', authHeader = '', extraPaths = [] }) {
  // 1. Collect candidate GET paths: recent live traffic on :4230 + project seed paths + explicit extraPaths
  const candidateUrls = new Set();
  for (const p of defaultSeedPathsForProject(bundle, pid)) candidateUrls.add(p);
  for (const p of (extraPaths || [])) if (p) candidateUrls.add(String(p));

  const isSandboxProject = (bundle?.verifySurfaces || []).some((s) => s?.sourceMode === 'sandbox');
  let baseHost = isSandboxProject ? 'docker-sandbox' : (process.env.ENGR_REAL_HOST || 'test.boriq.cn');
  try {
    const tr = await fetch(`${GATEWAY_BASE}/api/live-traffic?projectId=${encodeURIComponent(pid)}`, { signal: AbortSignal.timeout(3000) });
    if (tr.ok) {
      const data = await tr.json();
      if (!isSandboxProject && data?.upstream) baseHost = data.upstream;
      for (const item of (data?.items || [])) {
        if (String(item.method || '').toUpperCase() === 'GET' && item.path && Number(item.status) === 200) {
          candidateUrls.add(String(item.path));
        }
      }
      for (const sf of (data?.sandboxSurfaces || [])) {
        if (sf?.mountUrl && sf?.healthPath && sf.healthPath !== '/') {
          candidateUrls.add(`${String(sf.mountUrl).replace(/\/+$/, '')}${sf.healthPath.startsWith('/') ? sf.healthPath : `/${sf.healthPath}`}`);
        } else if (sf?.mountUrl) {
          candidateUrls.add(String(sf.mountUrl));
        }
      }
    }
  } catch {}

  // Temporarily bypass snapshot replay if already active so we capture fresh remote/live truth
  const headers = { Accept: 'application/json', 'X-ENGR-Snapshot-Bypass': '1' };
  if (authHeader) headers.Authorization = authHeader;

  const capturedEntries = [];
  const seenKeys = new Set();
  const failedPaths = [];

  await Promise.all([...candidateUrls].slice(0, 32).map(async (rawUrl) => {
    const { pathNorm, queryNorm } = normalizeUrlParts(rawUrl);
    const key = `GET ${pathNorm}?${queryNorm}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    try {
      const target = rawUrl.startsWith('http') ? rawUrl : `${GATEWAY_BASE}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
      const r = await fetch(target, { method: 'GET', headers, signal: AbortSignal.timeout(10000) });
      const text = await r.text();
      const ct = r.headers.get('content-type') || 'application/json; charset=utf-8';
      const isHtml = /\btext\/html\b/i.test(ct);
      if (r.status === 200 && !isHtml && text.length > 0 && text.length <= 512 * 1024) {
        capturedEntries.push({
          method: 'GET',
          pathNorm,
          queryNorm,
          status: r.status,
          contentType: ct,
          bodyText: text,
        });
      } else if (!isHtml) {
        failedPaths.push({ path: rawUrl, status: r.status });
      }
    } catch (e) {
      failedPaths.push({ path: rawUrl, error: String(e?.message || e).slice(0, 80) });
    }
  }));

  if (capturedEntries.length === 0) {
    return {
      ok: false,
      error: '未能抓取到任何有效 200 接口数据（请先确认左侧管理端已登录，再拍快照）',
      failedPaths,
    };
  }

  const now = new Date().toISOString();
  const id = `SNAP-${Date.now().toString(36).toUpperCase().slice(-5)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const snapName = String(name || '').trim() || `远端快照 ${now.slice(11, 19)}`;
  const summary = {
    paths: capturedEntries.map((e) => e.pathNorm),
    failedCount: failedPaths.length,
  };

  if (pg) {
    await ensureSnapshotTables(pg);
    await pg.query(
      `INSERT INTO env_snapshots (id, project_id, name, base_host, created_at, entry_count, summary_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, pid, snapName, baseHost, now, capturedEntries.length, JSON.stringify(summary)],
    );
    for (const e of capturedEntries) {
      await pg.query(
        `INSERT INTO env_snapshot_entries (snapshot_id, method, path_norm, query_norm, status, content_type, body_text)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, e.method, e.pathNorm, e.queryNorm, e.status, e.contentType, e.bodyText],
      );
    }
  } else {
    memSnapshots.set(id, { id, projectId: pid, name: snapName, baseHost, createdAt: now, entryCount: capturedEntries.length, summary });
    memEntries.set(id, capturedEntries);
    memMutations.set(id, []);
  }

  const activated = await activateSnapshot({ pg, pid, snapshotId: id });
  return {
    ok: true,
    snapshot: { id, projectId: pid, name: snapName, baseHost, createdAt: now, entryCount: capturedEntries.length, mutationCount: 0, active: activated.ok, summary },
    failedPaths,
    activated,
  };
}

export async function loadSnapshotEntries({ pg, snapshotId }) {
  if (pg) {
    await ensureSnapshotTables(pg);
    const meta = await pg.query(`SELECT * FROM env_snapshots WHERE id = $1`, [snapshotId]);
    if (!meta.rows?.length) return null;
    const rows = await pg.query(
      `SELECT method, path_norm, query_norm, status, content_type, body_text
       FROM env_snapshot_entries WHERE snapshot_id = $1 ORDER BY id ASC`,
      [snapshotId],
    );
    return {
      meta: meta.rows[0],
      entries: (rows.rows || []).map((r) => ({
        method: r.method,
        pathNorm: r.path_norm,
        queryNorm: r.query_norm || '',
        status: Number(r.status || 200),
        contentType: r.content_type || 'application/json; charset=utf-8',
        bodyText: r.body_text,
      })),
    };
  }
  const meta = memSnapshots.get(snapshotId);
  if (!meta) return null;
  return { meta: { id: meta.id, project_id: meta.projectId, name: meta.name, created_at: meta.createdAt }, entries: memEntries.get(snapshotId) || [] };
}

export async function activateSnapshot({ pg, pid, snapshotId }) {
  const loaded = await loadSnapshotEntries({ pg, snapshotId });
  if (!loaded) return { ok: false, error: `快照 ${snapshotId} 不存在` };
  const r = await fetch(`${GATEWAY_BASE}/api/internal/snapshot/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: snapshotId,
      projectId: pid,
      name: loaded.meta.name,
      createdAt: loaded.meta.created_at,
      entries: loaded.entries,
    }),
    signal: AbortSignal.timeout(5000),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok && Boolean(data.ok), ...data };
}

export async function restoreSnapshot({ pg, pid, snapshotId }) {
  if (pg) {
    await ensureSnapshotTables(pg);
    await pg.query(`DELETE FROM env_snapshot_mutations WHERE snapshot_id = $1`, [snapshotId]);
  } else {
    memMutations.set(snapshotId, []);
  }
  const res = await activateSnapshot({ pg, pid, snapshotId });
  return { ok: res.ok, snapshotId, restoredAt: new Date().toISOString(), ...res };
}

export async function deactivateSnapshot(pid = '') {
  const r = await fetch(`${GATEWAY_BASE}/api/internal/snapshot/deactivate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: pid }),
    signal: AbortSignal.timeout(3000),
  });
  return r.json().catch(() => ({ ok: false }));
}

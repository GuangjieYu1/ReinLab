// ENGR · Opus — static server + transparent proxy to engr-v2 (127.0.0.1:4220)
// + real Frontend/Backend preview proxy (/admin -> local TSK-203 worktree H5, /admin/api & /mall & /store & /supplier -> test.boriq.cn)
// + live HTTP API traffic capture at GET /api/live-traffic for 04 验收 real-time inspection.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVerifyPolicyProxy, isBlockedProdHost } from './verify-policy-proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const STUDIO_DIST = process.env.ENGR_STUDIO_DIST || path.join(ROOT, 'engr-studio', 'dist');
const PORT = Number(process.env.ENGR_GATEWAY_PORT || process.env.PORT || 4230);
const UP_HOST = '127.0.0.1';
const UP_PORT = Number(process.env.UPSTREAM_PORT || process.env.ENGR_V2_PORT || 4220);
const UP = `${UP_HOST}:${UP_PORT}`;
const REAL_ENV_HOST = process.env.ENGR_REAL_HOST || 'test.boriq.cn';

// Dynamically resolve local H5 bundle per frontend surface (Priority 1: active Worktree, Priority 2: local-h5 built from local repo)
const WORKTREES_ROOT = path.join(ROOT, 'engr-v2/.data/worktrees');
const LOCAL_H5_ROOT = path.join(ROOT, 'engr-v2/.data/local-h5');
const SURFACE_PATTERNS = {
  admin: /admin[-_]conso/i,
  mall: /mall/i,
  store: /store/i,
  supplier: /suppl/i,
};

const pinnedWorktrees = {
  admin: '',
  mall: '',
  store: '',
  supplier: '',
};

// Local backend services (legacy compatibility + unverified manual overrides).
// Verified ticket-aligned backends & frontends are managed dynamically via /api/internal/runtime/*.
const localBackends = {
  admin: {
    url: process.env.ENGR_LOCAL_ADMIN_BFF || 'http://127.0.0.1:8089',
    stripPrefix: '/admin',
    healthPath: '/api/health',
    repo: 'boruiake-mock-bff-admin',
    branch: '',
    verified: false,
    live: false,
    healthStatus: null,
    checkedAt: 0,
  },
  mall: { url: process.env.ENGR_LOCAL_MALL_BFF || '', stripPrefix: '/mall', healthPath: '/api/health', repo: 'boruiake-mock-bff-member', branch: '', verified: false, live: false, healthStatus: null, checkedAt: 0 },
  store: { url: process.env.ENGR_LOCAL_STORE_BFF || '', stripPrefix: '/store', healthPath: '/api/health', repo: 'boruiake-mock-bff-store', branch: '', verified: false, live: false, healthStatus: null, checkedAt: 0 },
  supplier: { url: process.env.ENGR_LOCAL_SUPPLIER_BFF || '', stripPrefix: '/supplier', healthPath: '/api/health', repo: 'boruiake-mock-bff-supplier', branch: '', verified: false, live: false, healthStatus: null, checkedAt: 0 },
};

// Dynamic verified runtime registry (populated by engr-v2 runtime-engine.mjs)
const runtimeRegistry = new Map(); // instanceId -> RuntimeRegistration + runtime health fields
const activeFrontendBySurface = new Map(); // surfaceKey -> instanceId
const activeBackendByPrefix = new Map(); // prefix (e.g. '/admin/api') -> instanceId
let routeRevision = 1;

// Local Remote-Environment Snapshot Isolation (per-project PGlite baseline -> zero cross-project bleed!)
const activeSnapshotByProject = new Map(); // pid -> { id, projectId, name, createdAt, byKey: Map, byPath: Map, mutations: [] }
const writeIsolationByProject = new Map(); // pid -> boolean (L1 remote write-isolation guard)
const overlayMutationsByProject = new Map(); // pid -> Array<{ id, at, method, path, entity, op, pk, payload, blockedRemote }>
const LEGACY_BORIQ_PID = 'eng2_d2fecb68';
const getActiveSnapshot = (pid = LEGACY_BORIQ_PID) => activeSnapshotByProject.get(String(pid || LEGACY_BORIQ_PID)) || null;
const isWriteIsolationEnabled = (pid = LEGACY_BORIQ_PID) => {
  const key = String(pid || LEGACY_BORIQ_PID);
  if (writeIsolationByProject.has(key)) return writeIsolationByProject.get(key) === true;
  return Boolean(activeSnapshotByProject.get(key));
};
function recordOverlayMutation(pid, entry) {
  const key = String(pid || LEGACY_BORIQ_PID);
  const list = overlayMutationsByProject.get(key) || [];
  list.push({
    id: `ov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    at: new Date().toISOString(),
    ...entry,
  });
  if (list.length > 120) list.splice(0, list.length - 120);
  overlayMutationsByProject.set(key, list);
}
function inferEntityFromPath(rawPath) {
  const segs = String(rawPath || '/').split('?')[0].split('/').filter(Boolean);
  const clean = segs.filter((s) => !['s', 'api', 'v1', 'v2', 'admin', 'store', 'supplier', 'mall', 'main'].includes(s.toLowerCase()) && !/^eng2_/i.test(s));
  return clean[0] || segs[segs.length - 1] || 'resource';
}
function opFromMethod(m) {
  const u = String(m || '').toUpperCase();
  if (u === 'POST') return 'INSERT';
  if (u === 'PUT' || u === 'PATCH') return 'UPDATE';
  if (u === 'DELETE') return 'DELETE';
  return u;
}
const lastGoodAuthMeByPath = new Map(); // pathNorm -> { status, contentType, bodyText }

// Universal per-project Sandbox Reverse Proxy registry: Map<projectId, Map<surfaceId, Target>>
const sandboxRegistry = new Map();

function normalizeSnapshotUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, 'http://localhost');
    const params = [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    return { pathNorm: u.pathname, queryNorm: params.map(([k, v]) => `${k}=${v}`).join('&') };
  } catch {
    const [p, q = ''] = String(rawUrl || '/').split('?');
    return { pathNorm: p || '/', queryNorm: q };
  }
}

function lookupSnapshotEntry(method, rawUrl, pid = LEGACY_BORIQ_PID) {
  const snap = getActiveSnapshot(pid);
  if (!snap) return null;
  const m = String(method || 'GET').toUpperCase();
  const { pathNorm, queryNorm } = normalizeSnapshotUrl(rawUrl);
  const exact = snap.byKey.get(`${m} ${pathNorm}?${queryNorm}`);
  if (exact) return exact;
  // Never return a different query variant's cached body (e.g., ?range=14d must not answer ?range=30d)
  if (queryNorm) return null;
  return snap.byPath.get(`${m} ${pathNorm}`) || null;
}

function probeHttpHealthStrict(url, healthPath = '/api/health', timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!url) return resolve({ live: false, status: null });
    try {
      const u = new URL(healthPath || '/api/health', url);
      const client = u.protocol === 'https:' ? https : http;
      const r = client.request({
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        timeout: timeoutMs,
      }, (resp) => {
        resp.resume();
        const code = resp.statusCode || 0;
        resolve({ live: code === 200, status: code });
      });
      r.on('timeout', () => { r.destroy(); resolve({ live: false, status: null }); });
      r.on('error', () => resolve({ live: false, status: null }));
      r.end();
    } catch {
      resolve({ live: false, status: null });
    }
  });
}

function isLoopbackReq(req) {
  const addr = String(req.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function findMatchingRegisteredBackend(pathname) {
  let best = null;
  for (const [prefix, instId] of activeBackendByPrefix.entries()) {
    if (!prefix) continue;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`) || pathname.startsWith(`${prefix}?`)) {
      if (!best || prefix.length > best.prefix.length) {
        const reg = runtimeRegistry.get(instId);
        if (reg) best = { prefix, reg };
      }
    }
  }
  return best ? best.reg : null;
}

function findMatchingRegisteredFrontend(pathname) {
  let best = null;
  for (const [surfKey, instId] of activeFrontendBySurface.entries()) {
    const reg = runtimeRegistry.get(instId);
    if (!reg || !reg.prefix) continue;
    if (pathname === reg.prefix || pathname.startsWith(`${reg.prefix}/`)) {
      if (!best || reg.prefix.length > best.prefix.length) {
        best = { surfaceKey: surfKey, prefix: reg.prefix, reg };
      }
    }
  }
  return best;
}

async function probeLocalBackend(key) {
  const cfg = localBackends[key];
  if (!cfg || !cfg.url) {
    if (cfg) { cfg.live = false; cfg.healthStatus = null; cfg.failCount = 0; cfg.checkedAt = Date.now(); }
    return false;
  }
  const res = await probeHttpHealthStrict(cfg.url, cfg.healthPath || '/api/health', 4000);
  if (res.live) {
    cfg.failCount = 0;
    cfg.live = true;
  } else {
    cfg.failCount = (cfg.failCount || 0) + 1;
    // Require 2 consecutive failures before marking an already-live backend down (prevents busy JVM 503 flicker)
    if (!cfg.live || cfg.failCount >= 2) cfg.live = false;
  }
  cfg.healthStatus = res.status;
  cfg.checkedAt = Date.now();
  return cfg.live;
}

async function refreshRegisteredRuntimes(force = false) {
  const now = Date.now();
  await Promise.all([...runtimeRegistry.values()].map(async (reg) => {
    if (reg.kind === 'frontend_spa') {
      const idxPath = path.join(reg.artifactPath || '', 'index.html');
      reg.live = Boolean(reg.artifactPath && fs.existsSync(idxPath));
      reg.healthStatus = reg.live ? 200 : 404;
      reg.checkedAt = now;
      return;
    }
    if (!force && now - (reg.checkedAt || 0) < 5000) return;
    const url = reg.port ? `http://127.0.0.1:${reg.port}` : '';
    const res = await probeHttpHealthStrict(url, reg.healthPath || '/api/health', 4000);
    if (res.live) {
      reg.failCount = 0;
      reg.live = true;
    } else {
      reg.failCount = (reg.failCount || 0) + 1;
      if (force || !reg.live || reg.failCount >= 2) reg.live = false;
    }
    reg.healthStatus = res.status;
    reg.checkedAt = now;
  }));
}

async function refreshLocalBackends(force = false) {
  const now = Date.now();
  await Promise.all([
    ...Object.keys(localBackends).map((k) => {
      if (!force && now - (localBackends[k].checkedAt || 0) < 5000) return Promise.resolve(localBackends[k].live);
      return probeLocalBackend(k);
    }),
    refreshRegisteredRuntimes(force),
  ]);
  const out = {};
  for (const [k, v] of Object.entries(localBackends)) {
    const activeRegId = activeBackendByPrefix.get(`/${k}/api`);
    const reg = activeRegId ? runtimeRegistry.get(activeRegId) : null;
    if (reg) {
      out[k] = {
        url: `http://127.0.0.1:${reg.port}`,
        repo: reg.repoName || v.repo,
        branch: reg.branch,
        sha: reg.sha,
        verified: true,
        live: Boolean(reg.live),
      };
    } else {
      out[k] = { url: v.url, repo: v.repo, branch: v.branch, sha: '', verified: false, live: Boolean(v.live && v.url) };
    }
  }
  return out;
}
refreshLocalBackends(true).catch(() => {});
setInterval(() => { refreshLocalBackends(true).catch(() => {}); }, 8000).unref();

function listWorktreeH5Options(surfaceKey) {
  const pat = SURFACE_PATTERNS[surfaceKey];
  if (!pat) return [];
  const list = [];
  try {
    for (const pid of fs.readdirSync(WORKTREES_ROOT)) {
      const pDir = path.join(WORKTREES_ROOT, pid);
      if (!fs.statSync(pDir).isDirectory()) continue;
      for (const wt of fs.readdirSync(pDir)) {
        if (!pat.test(wt)) continue;
        const h5 = path.join(pDir, wt, 'dist/build/h5');
        const dist = path.join(pDir, wt, 'dist');
        const dir = fs.existsSync(path.join(h5, 'index.html'))
          ? h5
          : (fs.existsSync(path.join(dist, 'index.html')) ? dist : '');
        if (!dir) continue;
        const st = fs.statSync(path.join(dir, 'index.html'));
        const isIntegration = /^int-tsk-/i.test(wt) || /^int[-_]/.test(wt);
        list.push({
          dir,
          mode: isIntegration ? 'integration' : 'worktree',
          wtName: wt,
          projectId: pid,
          mtimeMs: st.mtimeMs,
          builtAt: new Date(st.mtimeMs).toISOString().slice(0, 19).replace('T', ' '),
        });
      }
    }
  } catch {}
  // 原始票集成分支产物最先，其次单卡 tsk-*，最后其他 worktree；同档按最新构建时间倒序
  const rank = (o) => (o.mode === 'integration' ? 0 : /^tsk-/i.test(o.wtName) ? 1 : 2);
  list.sort((a, b) => rank(a) - rank(b) || b.mtimeMs - a.mtimeMs);

  // Priority 2: Local repo H5 build cached in demos/engr-v2/.data/local-h5/<surfaceKey>
  const localDir = path.join(LOCAL_H5_ROOT, surfaceKey);
  if (fs.existsSync(path.join(localDir, 'index.html'))) {
    const st = fs.statSync(path.join(localDir, 'index.html'));
    list.push({ dir: localDir, mode: 'local_repo', wtName: `local-${surfaceKey}`, projectId: '', mtimeMs: st.mtimeMs, builtAt: new Date(st.mtimeMs).toISOString().slice(0, 19).replace('T', ' ') });
  }
  return list;
}

function findActiveWorktreeH5(surfaceKey) {
  const options = listWorktreeH5Options(surfaceKey);
  if (!options.length) return null;
  const pinned = pinnedWorktrees[surfaceKey];
  if (pinned) {
    const hit = options.find((o) => o.wtName === pinned);
    if (hit) return hit;
  }
  return options[0];
}

function worktreesStatusMap() {
  const out = {};
  for (const k of Object.keys(SURFACE_PATTERNS)) {
    const options = listWorktreeH5Options(k);
    const hit = findActiveWorktreeH5(k);
    out[k] = hit
      ? {
        live: true,
        mode: hit.mode,
        wtName: hit.wtName,
        builtAt: hit.builtAt,
        pinned: pinnedWorktrees[k] || '',
        options: options.map(({ wtName, mode, builtAt }) => ({ wtName, mode, builtAt })),
      }
      : { live: false, pinned: '', options: [] };
  }
  return out;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const liveTraffic = [];
const liveTrafficByProject = new Map(); // pid -> entry[]
let trafficSeq = 0;

function recordTraffic(entry) {
  trafficSeq += 1;
  const pid = String(entry.projectId || LEGACY_BORIQ_PID);
  const item = { id: `TRF-${trafficSeq}`, at: new Date().toISOString(), ...entry, projectId: pid };
  if (pid === LEGACY_BORIQ_PID) {
    liveTraffic.unshift(item);
    if (liveTraffic.length > 60) liveTraffic.length = 60;
  }
  const list = liveTrafficByProject.get(pid) || [];
  list.unshift(item);
  if (list.length > 60) list.length = 60;
  liveTrafficByProject.set(pid, list);
}

/* ── Live API body observation (data-aware testing truth source) ────────────
   Keep request/response previews lightweight and always redact credentials so
   the verify Agent can read total/records/orderNo/stock/code/message without
   ever leaking password/token/secret/authorization values. */
const SENSITIVE_KEY_RE = /(?:password|passwd|pwd|token|secret|authorization|jwt|session|cookie|credential|api[_-]?key)/i;
const SENSITIVE_TEXT_RE = /("?(?:password|passwd|pwd|token|secret|authorization|jwt|session|cookie|credential|api[_-]?key)"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|[^&,\s}]+)/gi;

function isSensitiveKey(key) {
  return SENSITIVE_KEY_RE.test(String(key || '')) || /^(?:auth|sign|signature)$/i.test(String(key || ''));
}

function redactJsonValue(value, depth = 0) {
  if (depth > 10) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactJsonValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = isSensitiveKey(k) ? '***' : redactJsonValue(v, depth + 1);
    return out;
  }
  return value;
}

function previewBody(raw, limit) {
  let text = String(raw || '').trim();
  if (!text) return '';
  try {
    text = JSON.stringify(redactJsonValue(JSON.parse(text)));
  } catch {
    text = text.replace(SENSITIVE_TEXT_RE, (m, key) => `${key}"***"`);
    text = text.replace(/((?:password|passwd|pwd|token|secret|authorization|jwt|session|cookie|credential|api[_-]?key)=)[^&\s]+/gi, '$1***');
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, limit);
}

function headerText(headers, name) {
  const v = headers?.[name];
  return Array.isArray(v) ? v.join(',') : String(v || '');
}

function proxyLocalBackend(req, res) {
  const headers = { ...req.headers, host: UP, origin: `http://${UP}` };
  delete headers.referer;
  const up = http.request({ host: UP_HOST, port: UP_PORT, method: req.method, path: req.url, headers }, (ur) => {
    const h = { ...ur.headers, 'cache-control': 'no-store' };
    res.writeHead(ur.statusCode || 502, h);
    ur.pipe(res);
  });
  up.on('error', (err) => {
    if (res.headersSent) return res.end();
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ code: 'UPSTREAM_DOWN', message: `engr-v2 后端 ${UP} 不可达：${err.message}` }));
  });
  req.pipe(up);
}

function proxyRealEnv(req, res, surface, capture = false, registeredBackend = null) {
  const t0 = Date.now();
  const bypassSnap = String(req.headers['x-engr-snapshot-bypass'] || '') === '1';

  // Local Snapshot Isolation Mode (boriq legacy path scoped to LEGACY_BORIQ_PID)
  const boriqSnap = getActiveSnapshot(LEGACY_BORIQ_PID);
  if (capture && verifyMode === 'local' && boriqSnap && !bypassSnap) {
    const methodUpper = String(req.method || 'GET').toUpperCase();
    const rawPath = String(req.url || '/');
    if (methodUpper === 'GET') {
      const hit = lookupSnapshotEntry('GET', rawPath, LEGACY_BORIQ_PID);
      if (hit) {
        recordTraffic({
          projectId: LEGACY_BORIQ_PID,
          surface,
          upstream: `snapshot:${boriqSnap.id}`,
          method: 'GET',
          path: rawPath,
          status: hit.status,
          ms: Date.now() - t0,
          preview: String(hit.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 260),
          reqBodyPreview: '',
          respBodyPreview: previewBody(hit.bodyText, 800),
        });
        res.writeHead(hit.status, {
          'Content-Type': hit.contentType || 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-ENGR-Snapshot': boriqSnap.id,
        });
        return res.end(hit.bodyText);
      }
      // Snapshot session resilience: serve cached 200 */auth/me only when caller presents a real Bearer token
      const pathOnly = rawPath.split('?')[0];
      if (/\/auth\/me$/i.test(pathOnly)) {
        const cachedMe = lastGoodAuthMeByPath.get(pathOnly);
        const hasAuth = /^Bearer\s+\S+/i.test(String(req.headers.authorization || ''));
        if (cachedMe && hasAuth) {
          const meBody = cachedMe.bodyText;
          const meType = cachedMe.contentType || 'application/json; charset=utf-8';
          recordTraffic({
            projectId: LEGACY_BORIQ_PID,
            surface,
            upstream: `snapshot:${boriqSnap.id}`,
            method: 'GET',
            path: rawPath,
            status: 200,
            ms: Date.now() - t0,
            preview: meBody.slice(0, 200),
            reqBodyPreview: '',
            respBodyPreview: previewBody(meBody, 800),
          });
          res.writeHead(200, { 'Content-Type': meType, 'Cache-Control': 'no-store', 'X-ENGR-Snapshot': boriqSnap.id });
          return res.end(meBody);
        }
      }
    } else if (!/\/auth\/(?:refresh|login|logout)$/i.test(rawPath.split('?')[0]) && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(methodUpper)) {
      // Never forge fake tokens on /auth/refresh (let real auth-center issue valid JWTs for un-snapshotted endpoints!)
      boriqSnap.mutations.push({ at: new Date().toISOString(), method: methodUpper, path: rawPath });
    }
  }

  // L1 Pure-Frontend Remote Write-Isolation Guard (intercept non-GET remote writes so remote staging DB is NEVER polluted!)
  const reqMethodUpper = String(req.method || 'GET').toUpperCase();
  const reqRawPath = String(req.url || '/');
  const isoPathOnly = reqRawPath.split('?')[0];
  const hasLocalBackend = capture && verifyMode === 'local' && Boolean(registeredBackend || findMatchingRegisteredBackend(reqRawPath));
  if (
    capture
    && verifyMode === 'local'
    && !hasLocalBackend
    && !bypassSnap
    && isWriteIsolationEnabled(LEGACY_BORIQ_PID)
    && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(reqMethodUpper)
    && !/\/auth\/(?:refresh|login|logout)$/i.test(isoPathOnly)
  ) {
    let rawBody = '';
    req.on('data', (c) => { if (rawBody.length < 32768) rawBody += String(c); });
    req.on('end', () => {
      let parsed = null;
      try { parsed = rawBody ? JSON.parse(rawBody) : null; } catch {}
      recordOverlayMutation(LEGACY_BORIQ_PID, {
        method: reqMethodUpper,
        op: opFromMethod(reqMethodUpper),
        path: isoPathOnly,
        entity: inferEntityFromPath(isoPathOnly),
        pk: String(parsed?.id || parsed?.code || parsed?.sku || isoPathOnly.split('/').pop() || '-').slice(0, 48),
        payload: parsed || (rawBody ? { raw: rawBody.slice(0, 300) } : {}),
        blockedRemote: true,
      });
      const errObj = {
        ok: false,
        code: 'BLOCKED_BY_WRITE_ISOLATION',
        blocked: true,
        isolated: true,
        method: reqMethodUpper,
        path: isoPathOnly,
        message: `[ENGR 写隔离拦截] 已阻止未授权写请求 ${reqMethodUpper} ${isoPathOnly}（禁止回源与假成功）`,
      };
      const respStr = JSON.stringify(errObj);
      recordTraffic({
        projectId: LEGACY_BORIQ_PID,
        surface,
        upstream: 'write-isolation-blocked',
        method: reqMethodUpper,
        path: reqRawPath,
        status: 403,
        ms: Date.now() - t0,
        preview: errObj.message,
        reqBodyPreview: previewBody(rawBody, 400),
        respBodyPreview: previewBody(respStr, 600),
      });
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-ENGR-Write-Isolated': '1',
        'X-ENGR-Blocked-Reason': 'BLOCKED_BY_WRITE_ISOLATION',
      });
      res.end(respStr);
    });
    return;
  }

  // Pure remote test-environment proxy: NEVER route to local BFF / local worktree backends
  const targetUrl = null;
  const headers = { ...req.headers, host: REAL_ENV_HOST, origin: `https://${REAL_ENV_HOST}` };
  delete headers.referer;
  delete headers['accept-encoding']; // keep plain text for clean lightweight traffic preview when capturing

  const reqChunks = [];
  let reqBytes = 0;
  const reqCtype = headerText(req.headers, 'content-type').toLowerCase();
  const reqObservable = capture
    && reqCtype
    && (reqCtype.includes('json') || reqCtype.includes('x-www-form-urlencoded') || reqCtype.startsWith('text/'));

  const client = targetUrl && targetUrl.protocol === 'http:' ? http : https;
  const reqPathOnly = String(req.url || '').split('?')[0];
  const isRetryableAuth = capture && /\/auth\/(?:refresh|me)$/i.test(reqPathOnly);

  // Auth resilience: retry /auth/refresh & /auth/me up to 2x on transient upstream 502/503/504 so brief remote auth-center blips never kick the user to login!
  if (isRetryableAuth) {
    const bodyBufs = [];
    req.on('data', (c) => { if (bodyBufs.length < 32) bodyBufs.push(c); });
    req.on('end', () => {
      const bodyBuf = Buffer.concat(bodyBufs);
      const attemptReq = (attempt) => {
        const retryHeaders = { ...headers };
        if (bodyBuf.length > 0) retryHeaders['content-length'] = String(bodyBuf.length);
        const upTry = client.request(targetUrl ? {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          method: req.method,
          path: targetUrl.path,
          headers: retryHeaders,
          timeout: 8000,
        } : {
          hostname: REAL_ENV_HOST,
          port: 443,
          method: req.method,
          path: req.url,
          headers: retryHeaders,
          rejectUnauthorized: false,
          timeout: 8000,
        }, (ur) => {
          const rChunks = [];
          ur.on('data', (d) => rChunks.push(d));
          ur.on('end', () => {
            const code = ur.statusCode || 502;
            if ((code === 502 || code === 503 || code === 504) && attempt < 2) {
              return setTimeout(() => attemptReq(attempt + 1), 400 * (attempt + 1));
            }
            const rawBuf = Buffer.concat(rChunks);
            const rawAll = rawBuf.toString('utf8');
            if (String(req.method || '').toUpperCase() === 'GET' && code === 200 && /\/auth\/me$/i.test(reqPathOnly) && rawAll.length > 0 && rawAll.length < 65536) {
              lastGoodAuthMeByPath.set(reqPathOnly, {
                status: 200,
                contentType: headerText(ur.headers, 'content-type') || 'application/json; charset=utf-8',
                bodyText: rawAll,
              });
            }
            recordTraffic({
              surface,
              upstream: targetUrl ? targetUrl.label : REAL_ENV_HOST,
              method: req.method,
              path: req.url,
              status: code,
              ms: Date.now() - t0,
              preview: rawAll.replace(/\s+/g, ' ').trim().slice(0, 260),
              reqBodyPreview: reqObservable ? previewBody(bodyBuf.toString('utf8'), 300) : '',
              respBodyPreview: previewBody(rawAll, 800),
            });
            const h = { ...ur.headers };
            delete h['x-frame-options'];
            delete h['content-security-policy'];
            delete h['content-security-policy-report-only'];
            if (!res.headersSent) {
              res.writeHead(code, h);
              res.end(rawBuf);
            }
          });
        });
        upTry.on('timeout', () => upTry.destroy(new Error('auth upstream timeout')));
        upTry.on('error', (err) => {
          if (attempt < 2) return setTimeout(() => attemptReq(attempt + 1), 400 * (attempt + 1));
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 'AUTH_PROXY_ERROR', message: String(err?.message || err) }));
          }
        });
        if (bodyBuf.length > 0) upTry.write(bodyBuf);
        upTry.end();
      };
      attemptReq(0);
    });
    return;
  }

  const up = client.request(targetUrl ? {
    hostname: targetUrl.hostname,
    port: targetUrl.port,
    method: req.method,
    path: targetUrl.path,
    headers,
  } : {
    hostname: REAL_ENV_HOST,
    port: 443,
    method: req.method,
    path: req.url,
    headers,
    rejectUnauthorized: false,
  }, (ur) => {
    const h = { ...ur.headers };
    delete h['x-frame-options'];
    delete h['content-security-policy'];
    delete h['content-security-policy-report-only'];
    if (capture) {
      const respChunks = [];
      let respBytes = 0;
      let respEnded = false;
      let reqEnded = false;
      let recorded = false;
      const reqPreview = () => (reqObservable ? previewBody(Buffer.concat(reqChunks).toString('utf8'), 300) : '');
      const finalize = () => {
        if (recorded || !respEnded) return;
        recorded = true;
        const rawAll = Buffer.concat(respChunks).toString('utf8');
        const ctype = headerText(ur.headers, 'content-type').toLowerCase();
        const contentLength = Number(headerText(ur.headers, 'content-length') || NaN);
        const isJson = ctype.includes('json');
        const isText = ctype.startsWith('text/') || ctype.includes('xml') || ctype.includes('javascript');
        const sizeOk = Number.isFinite(contentLength) ? contentLength < 65536 : respBytes < 65536;
        const respBodyPreview = (isJson || (isText && sizeOk)) ? previewBody(rawAll, 800) : '';
        if (String(req.method || '').toUpperCase() === 'GET' && Number(ur.statusCode) === 200 && /\/auth\/me$/i.test(String(req.url || '').split('?')[0]) && rawAll.length > 0 && rawAll.length < 65536) {
          lastGoodAuthMeByPath.set(String(req.url || '').split('?')[0], {
            status: 200,
            contentType: headerText(ur.headers, 'content-type') || 'application/json; charset=utf-8',
            bodyText: rawAll,
          });
        }
        recordTraffic({
          surface,
          upstream: targetUrl ? targetUrl.label : REAL_ENV_HOST,
          method: req.method,
          path: req.url,
          status: ur.statusCode || 0,
          ms: Date.now() - t0,
          preview: rawAll.replace(/\s+/g, ' ').trim().slice(0, 260),
          reqBodyPreview: reqPreview(),
          respBodyPreview,
        });
      };
      ur.on('data', (chunk) => {
        if (respBytes < 65536) {
          respChunks.push(chunk);
          respBytes += chunk.length;
        }
      });
      ur.on('end', () => {
        respEnded = true;
        if (reqEnded) finalize();
        else setTimeout(finalize, 120);
      });
      req.on('end', () => {
        reqEnded = true;
        if (respEnded) finalize();
      });
    }
    res.writeHead(ur.statusCode || 502, h);
    ur.pipe(res);
  });
  up.on('error', (err) => {
    if (capture) {
      recordTraffic({
        surface,
        method: req.method,
        path: req.url,
        status: 502,
        ms: Date.now() - t0,
        preview: err.message,
        reqBodyPreview: reqObservable ? previewBody(Buffer.concat(reqChunks).toString('utf8'), 300) : '',
        respBodyPreview: '',
      });
    }
    if (res.headersSent) return res.end();
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ code: 'REAL_ENV_ERROR', message: `真实环境 ${REAL_ENV_HOST} 代理失败：${err.message}` }));
  });
  req.pipe(up);
  // Attach AFTER pipe so the upstream still receives the full body; this adds
  // a second consumer purely for the redacted preview.
  if (reqObservable) {
    req.on('data', (chunk) => {
      if (reqBytes < 65536) {
        reqChunks.push(chunk);
        reqBytes += chunk.length;
      }
    });
  }
}

function serveFromDir(req, res, baseDir, subPath, spaFallback = false) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Cache-Control': 'no-store' });
    return res.end('Method Not Allowed');
  }
  let rel;
  try { rel = decodeURIComponent(subPath); } catch { rel = subPath; }
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.resolve(baseDir, `.${rel}`);
  if (abs !== baseDir && !abs.startsWith(baseDir + path.sep)) {
    res.writeHead(403, { 'Cache-Control': 'no-store' });
    return res.end('Forbidden');
  }
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) {
      if (spaFallback) {
        const idx = path.join(baseDir, 'index.html');
        return fs.stat(idx, (e2, st2) => {
          if (e2 || !st2.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Not Found');
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': st2.size });
          if (req.method === 'HEAD') return res.end();
          fs.createReadStream(idx).pipe(res);
        });
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('Not Found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': st.size,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(abs).pipe(res);
  });
}

// Remote Test-Environment Same-Origin Transparent Proxy Registry (/t/<pid>/<surfaceId>/*)
// Pure remote test environment — ZERO local build, ZERO local worktree, ZERO Docker!
const testEnvSurfaces = new Map(); // `${pid}:${surfaceId}` -> { projectId, surfaceId, label, remoteUrl, origin, basePath, registeredAt }

function rewriteHtmlForTestEnv(html, basePrefix, remoteBasePath = '') {
  const baseNoSlash = basePrefix.replace(/\/+$/, '');
  const cleanRemote = String(remoteBasePath || '').replace(/\/+$/, '');
  let out = String(html || '');
  // First rewrite /store/assets/... -> /t/<pid>/store/assets/... (avoid double /store/store/!)
  if (cleanRemote && cleanRemote !== '/') {
    const esc = cleanRemote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b(src|href|action)=(["'])${esc}/`, 'gi'), `$1=$2${baseNoSlash}/`);
  }
  out = out.replace(
    /\b(src|href|action)=(["'])\/(?!\/|t\/)/gi,
    `$1=$2${baseNoSlash}/`,
  );
  const adapterScript = `<script data-engr-testenv-adapter="1">(function(){var B=${JSON.stringify(baseNoSlash)};function rw(u){if(typeof u==='string'&&u.startsWith('/')&&!u.startsWith('//')&&!u.startsWith(B+'/')&&u!==B){return B+u;}return u;}var of=window.fetch;if(of){window.fetch=function(i,n){if(typeof i==='string')return of.call(this,rw(i),n);if(i&&typeof i==='object'&&typeof i.url==='string'){try{var pu=new URL(i.url,location.href);if(pu.origin===location.origin&&pu.pathname.startsWith('/')&&!pu.pathname.startsWith(B+'/')&&pu.pathname!==B){return of.call(this,new Request(B+pu.pathname+pu.search,i),n);}}catch(e){}}return of.call(this,i,n);};}var ox=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=Array.prototype.slice.call(arguments);a[1]=rw(u);return ox.apply(this,a);};})();</script>`;
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1>${adapterScript}`);
  } else {
    out = adapterScript + out;
  }
  return out;
}

function rewriteAssetForTestEnv(text, basePrefix, remoteBasePath = '', isCss = false) {
  const baseNoSlash = basePrefix.replace(/\/+$/, '');
  const cleanRemote = String(remoteBasePath || '').replace(/\/+$/, '');
  if (isCss) {
    let out = String(text || '');
    if (cleanRemote && cleanRemote !== '/') {
      const esc = cleanRemote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`url\\(\\s*(["']?)${esc}/`, 'gi'), `url($1${baseNoSlash}/`);
    }
    return out.replace(/url\(\s*(["']?)\/(?!\/|t\/)/gi, `url($1${baseNoSlash}/`);
  }
  if (!cleanRemote || cleanRemote === '/') return text;
  const esc = cleanRemote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text || '')
    .replace(new RegExp(`(["'\`(])${esc}/assets/`, 'g'), `$1${baseNoSlash}/assets/`)
    .replace(new RegExp(`(["'\`(])${esc}/static/`, 'g'), `$1${baseNoSlash}/static/`)
    .replace(new RegExp(`(["'\`])${esc}/(["'\`])`, 'g'), `$1${baseNoSlash}/$2`)
    .replace(new RegExp(`base:"${esc}/"`, 'g'), `base:"${baseNoSlash}/"`)
    .replace(new RegExp(`routerBase:"${esc}/"`, 'g'), `routerBase:"${baseNoSlash}/"`);
}

async function hydrateTestEnvSurfacesFromBackend(pid) {
  try {
    const resp = await fetch(`http://${UP_HOST}:${UP_PORT}/api/projects/${encodeURIComponent(pid)}/test-env/state`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return false;
    const data = await resp.json();
    const list = Array.isArray(data?.state?.surfaces) ? data.state.surfaces : [];
    for (const s of list) {
      if (!s || !s.id || !s.remoteUrl) continue;
      try {
        const u = new URL(s.remoteUrl);
        testEnvSurfaces.set(`${pid}:${s.id}`, {
          pid,
          id: s.id,
          label: s.label || s.id,
          remoteUrl: s.remoteUrl,
          origin: u.origin,
          basePath: u.pathname.replace(/\/+$/, '') || '/',
        });
      } catch { /* ignore invalid url */ }
    }
    return list.length > 0;
  } catch {
    return false;
  }
}

async function proxyTestEnv(req, res, pid, surfaceId, restPath) {
  const t0 = Date.now();
  const basePrefix = `/t/${pid}/${surfaceId}`;
  const rawUrl = new URL(req.url || '/', 'http://localhost');
  if (rawUrl.pathname === basePrefix) {
    res.writeHead(308, { Location: `${basePrefix}/${rawUrl.search || ''}`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  let entry = testEnvSurfaces.get(`${pid}:${surfaceId}`);
  if (!entry || !entry.origin) {
    await hydrateTestEnvSurfacesFromBackend(pid);
    entry = testEnvSurfaces.get(`${pid}:${surfaceId}`);
  }
  if (!entry || !entry.origin) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, code: 'TEST_ENV_SURFACE_NOT_REGISTERED', message: `测试环境端 ${surfaceId} 尚未注册，请在 04 页面确认测试环境配置` }));
  }

  let parsedOrigin;
  try { parsedOrigin = new URL(entry.origin); } catch {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, code: 'INVALID_REMOTE_ORIGIN', message: `无效测试环境地址: ${entry.origin}` }));
  }
  const cleanBase = String(entry.basePath || '').replace(/\/+$/, '');
  const cleanRest = restPath.startsWith('/') ? restPath : `/${restPath}`;
  // Avoid double-prefixing when SPA already sends /admin/api/... or /admin/assets/...
  let upstreamPath = cleanRest;
  if (cleanBase && cleanBase !== '/') {
    if (cleanRest === '/' || cleanRest === '') {
      upstreamPath = `${cleanBase}/`;
    } else if (
      cleanRest !== cleanBase
      && !cleanRest.startsWith(`${cleanBase}/`)
      && !/^\/(?:api|svc|admin|mall|store|supplier|assets|static)\b/i.test(cleanRest)
    ) {
      upstreamPath = `${cleanBase}${cleanRest}`;
    } else if (
      (cleanRest.startsWith('/assets/') || cleanRest.startsWith('/static/'))
      && !cleanRest.startsWith(`${cleanBase}/`)
    ) {
      upstreamPath = `${cleanBase}${cleanRest}`;
    }
  }
  const fullTargetPath = `${upstreamPath}${rawUrl.search || ''}`;
  const isHttps = parsedOrigin.protocol === 'https:';
  const client = isHttps ? https : http;

  const headers = { ...req.headers, host: parsedOrigin.host };
  delete headers['accept-encoding'];
  delete headers.origin;
  delete headers.referer;

  const reqChunks = [];
  let reqBytes = 0;
  const isApiLike = /\/api\b|\/svc\b|application\/json/i.test(`${upstreamPath} ${headerText(req.headers, 'accept')} ${headerText(req.headers, 'content-type')}`);

  const up = client.request({
    hostname: parsedOrigin.hostname,
    port: Number(parsedOrigin.port || (isHttps ? 443 : 80)),
    method: req.method,
    path: fullTargetPath,
    headers,
    timeout: 30000,
    ...(isHttps ? { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } : {}),
  }, (ur) => {
    const h = { ...ur.headers };
    delete h['x-frame-options'];
    delete h['content-security-policy'];
    delete h['content-security-policy-report-only'];
    if (typeof h.location === 'string') {
      if (h.location.startsWith('/') && !h.location.startsWith('//') && !h.location.startsWith(`${basePrefix}/`)) {
        h.location = `${basePrefix}${h.location}`;
      } else if (h.location.startsWith(parsedOrigin.origin)) {
        const relLoc = h.location.slice(parsedOrigin.origin.length) || '/';
        h.location = `${basePrefix}${relLoc}`;
      }
    }
    if (Array.isArray(h['set-cookie'])) {
      h['set-cookie'] = h['set-cookie'].map((c) => c
        .replace(/;\s*Domain=[^;]*/gi, '')
        .replace(/;\s*Secure/gi, '')
        .replace(/;\s*Path=[^;]*/gi, '') + `; Path=${basePrefix}/`);
    }

    const ctype = headerText(ur.headers, 'content-type').toLowerCase();
    const isHtml = ctype.includes('text/html');
    const isCss = ctype.includes('text/css');
    const isJs = ctype.includes('javascript') || /\.(?:m?js)(?:\?|$)/i.test(upstreamPath);
    const isJson = ctype.includes('json');

    if (isHtml || isCss || isJs) {
      const chunks = [];
      ur.on('data', (c) => chunks.push(c));
      ur.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const rewritten = isHtml
          ? rewriteHtmlForTestEnv(rawText, basePrefix, cleanBase)
          : rewriteAssetForTestEnv(rawText, basePrefix, cleanBase, isCss);
        const outBuf = Buffer.from(rewritten, 'utf8');
        delete h['content-encoding'];
        delete h['transfer-encoding'];
        delete h.etag;
        h['content-length'] = String(outBuf.length);
        h['cache-control'] = 'no-store';
        res.writeHead(ur.statusCode || 200, h);
        res.end(outBuf);
      });
      return;
    }

    if (isJson || isApiLike) {
      const respChunks = [];
      let respBytes = 0;
      ur.on('data', (c) => {
        if (respBytes < 65536) { respChunks.push(c); respBytes += c.length; }
      });
      ur.on('end', () => {
        const rawAll = Buffer.concat(respChunks).toString('utf8');
        recordTraffic({
          projectId: pid,
          surface: surfaceId,
          upstream: `test-env:${parsedOrigin.host}`,
          method: req.method,
          path: fullTargetPath,
          status: ur.statusCode || 200,
          ms: Date.now() - t0,
          preview: rawAll.replace(/\s+/g, ' ').trim().slice(0, 260),
          reqBodyPreview: reqBytes > 0 ? previewBody(Buffer.concat(reqChunks).toString('utf8'), 300) : '',
          respBodyPreview: isJson ? previewBody(rawAll, 800) : '',
        });
      });
    }
    res.writeHead(ur.statusCode || 200, h);
    ur.pipe(res);
  });

  up.on('timeout', () => up.destroy(new Error('test-env upstream timeout')));
  up.on('error', (err) => {
    if (res.headersSent) return res.end();
    recordTraffic({
      projectId: pid,
      surface: surfaceId,
      upstream: `test-env:${parsedOrigin.host} (ERR)`,
      method: req.method,
      path: fullTargetPath,
      status: 502,
      ms: Date.now() - t0,
      preview: `测试环境连接异常: ${err.message}`,
      reqBodyPreview: '',
      respBodyPreview: '',
    });
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, code: 'TEST_ENV_UPSTREAM_ERROR', message: `无法连接测试环境 ${entry.remoteUrl}：${err.message}` }));
  });
  req.on('data', (c) => { if (reqBytes < 32768) { reqChunks.push(c); reqBytes += c.length; } });
  req.pipe(up);
}

// Universal Same-Origin Reverse Proxy for Docker/Host Sandbox surfaces: /s/<pid>/<surfaceId>/*
function rewriteHtmlForSandboxPrefix(html, basePrefix) {
  const baseNoSlash = basePrefix.replace(/\/+$/, '');
  // Rewrite root-relative src/href/action="/..." (avoid double-prefixing /s/... or protocol-relative //...)
  let out = html.replace(
    /\b(src|href|action)=(["'])\/(?!\/|s\/)/gi,
    `$1=$2${baseNoSlash}/`,
  );
  // Inject a tiny iframe-scoped fetch/XHR adapter so SPA calls like fetch('/api/...') stay inside /s/<pid>/<surfaceId>/
  const adapterScript = `<script data-engr-sandbox-adapter="1">(function(){var B=${JSON.stringify(baseNoSlash)};function rw(u){if(typeof u==='string'&&u.startsWith('/')&&!u.startsWith('//')&&!u.startsWith(B+'/')&&u!==B){return B+u;}return u;}var of=window.fetch;if(of){window.fetch=function(i,n){if(typeof i==='string')return of.call(this,rw(i),n);if(i&&typeof i==='object'&&typeof i.url==='string'){try{var pu=new URL(i.url,location.href);if(pu.origin===location.origin&&pu.pathname.startsWith('/')&&!pu.pathname.startsWith(B+'/')&&pu.pathname!==B){return of.call(this,new Request(B+pu.pathname+pu.search,i),n);}}catch(e){}}return of.call(this,i,n);};}var ox=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=Array.prototype.slice.call(arguments);a[1]=rw(u);return ox.apply(this,a);};})();</script>`;
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1>${adapterScript}`);
  } else {
    out = adapterScript + out;
  }
  return out;
}

function rewriteCssForSandboxPrefix(css, basePrefix) {
  const baseNoSlash = basePrefix.replace(/\/+$/, '');
  return css.replace(/url\(\s*(["']?)\/(?!\/|s\/)/gi, `url($1${baseNoSlash}/`);
}

function proxySandbox(req, res, pid, surfaceId, restPath) {
  const t0 = Date.now();
  const basePrefix = `/s/${pid}/${surfaceId}`;
  const rawUrl = new URL(req.url || '/', 'http://localhost');
  if (rawUrl.pathname === basePrefix) {
    res.writeHead(308, { Location: `${basePrefix}/${rawUrl.search || ''}`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  const projMap = sandboxRegistry.get(pid);
  const entry = projMap ? projMap.get(surfaceId) : null;
  if (!entry || !entry.upstreamUrl) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ code: 'SANDBOX_NOT_MOUNTED', message: `项目 ${pid} 端面 ${surfaceId} 尚未启动或挂载到网关` }));
  }

  const forwardPath = `${restPath || '/'}${rawUrl.search || ''}`;
  const methodUpper = String(req.method || 'GET').toUpperCase();
  const bypassSnap = String(req.headers['x-engr-snapshot-bypass'] || '') === '1';
  const projSnap = getActiveSnapshot(pid);

  // Project-scoped Snapshot replay for sandbox API calls
  if (projSnap && !bypassSnap) {
    const snapKeyUrl = `${basePrefix}${forwardPath}`;
    if (methodUpper === 'GET') {
      const hit = lookupSnapshotEntry('GET', snapKeyUrl, pid) || lookupSnapshotEntry('GET', forwardPath, pid);
      if (hit) {
        recordTraffic({
          projectId: pid,
          surface: surfaceId,
          upstream: `snapshot:${projSnap.id}`,
          method: 'GET',
          path: snapKeyUrl,
          status: hit.status,
          ms: Date.now() - t0,
          preview: String(hit.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 260),
          reqBodyPreview: '',
          respBodyPreview: previewBody(hit.bodyText, 800),
        });
        res.writeHead(hit.status, {
          'Content-Type': hit.contentType || 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-ENGR-Snapshot': projSnap.id,
        });
        return res.end(hit.bodyText);
      }
    } else if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(methodUpper)) {
      projSnap.mutations.push({ at: new Date().toISOString(), method: methodUpper, path: snapKeyUrl });
    }
  }

  const shouldRecordSandboxWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(methodUpper)
    && !/\/auth\/(?:refresh|login|logout)$/i.test(restPath);

  // Enforce write isolation in sandbox proxy BEFORE piping to Docker container / remote upstream!
  if (shouldRecordSandboxWrite && isWriteIsolationEnabled(pid)) {
    let rawBody = '';
    req.on('data', (c) => { if (rawBody.length < 32768) rawBody += String(c); });
    req.on('end', () => {
      let parsed = null;
      try { parsed = rawBody ? JSON.parse(rawBody) : null; } catch {}
      recordOverlayMutation(pid, {
        method: methodUpper,
        op: opFromMethod(methodUpper),
        path: `${basePrefix}${forwardPath}`,
        entity: inferEntityFromPath(restPath),
        pk: String(parsed?.id || parsed?.code || parsed?.sku || restPath.split('/').pop() || '-').slice(0, 48),
        payload: parsed || (rawBody ? { raw: rawBody.slice(0, 300) } : {}),
        blockedRemote: true,
      });
      const errObj = {
        ok: false,
        code: 'BLOCKED_BY_WRITE_ISOLATION',
        blocked: true,
        method: methodUpper,
        path: `${basePrefix}${forwardPath}`,
        message: `[ENGR 沙箱写隔离] 已阻止未授权写操作 ${methodUpper} ${restPath}（未写入远端或容器）`,
      };
      const respStr = JSON.stringify(errObj);
      recordTraffic({
        projectId: pid,
        surface: surfaceId,
        upstream: 'sandbox-write-blocked',
        method: methodUpper,
        path: `${basePrefix}${forwardPath}`,
        status: 403,
        ms: Date.now() - t0,
        preview: errObj.message,
        reqBodyPreview: previewBody(rawBody, 300),
        respBodyPreview: respStr,
      });
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-ENGR-Write-Isolated': '1',
        'X-ENGR-Blocked-Reason': 'BLOCKED_BY_WRITE_ISOLATION',
      });
      res.end(respStr);
    });
    return;
  }

  // Match sub-routes (e.g. /api -> backend container port) by longest prefix
  let chosenUpstream = entry.upstreamUrl;
  let targetPath = forwardPath;
  const routes = Array.isArray(entry.routes) ? [...entry.routes].sort((a, b) => String(b.prefix || '').length - String(a.prefix || '').length) : [];
  for (const rt of routes) {
    const pfx = String(rt.prefix || '');
    if (pfx && (restPath === pfx || restPath.startsWith(`${pfx}/`))) {
      chosenUpstream = rt.upstreamUrl;
      if (rt.stripPrefix) {
        targetPath = `${restPath.slice(pfx.length) || '/'}${rawUrl.search || ''}`;
      }
      break;
    }
  }

  let parsedTarget;
  try { parsedTarget = new URL(chosenUpstream); } catch {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ code: 'INVALID_UPSTREAM', message: `无效沙箱上游地址: ${chosenUpstream}` }));
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsedTarget.hostname)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ code: 'FORBIDDEN_UPSTREAM', message: '沙箱反代仅允许连接本机 loopback 端口' }));
  }

  const headers = { ...req.headers, host: `${parsedTarget.hostname}:${parsedTarget.port || 80}` };
  delete headers['accept-encoding'];
  delete headers.referer;

  const reqChunks = [];
  let reqBytes = 0;
  const isApiLike = /\/api\b|application\/json/i.test(`${restPath} ${headerText(req.headers, 'accept')} ${headerText(req.headers, 'content-type')}`);

  const up = http.request({
    hostname: parsedTarget.hostname,
    port: Number(parsedTarget.port || 80),
    method: req.method,
    path: targetPath,
    headers,
    timeout: 30000,
  }, (ur) => {
    const h = { ...ur.headers };
    delete h['x-frame-options'];
    delete h['content-security-policy'];
    delete h['content-security-policy-report-only'];
    if (typeof h.location === 'string') {
      if (/^https?:\/\//i.test(h.location)) {
        try {
          const locHost = new URL(h.location).hostname;
          if (!['127.0.0.1', 'localhost', '::1'].includes(locHost) && (isBlockedProdHost(locHost) || isWriteIsolationEnabled(pid))) {
            ur.resume();
            res.writeHead(403, {
              'Content-Type': 'application/json; charset=utf-8',
              'X-ENGR-Blocked-Reason': 'BLOCKED_REDIRECT',
            });
            return res.end(JSON.stringify({ ok: false, code: 'BLOCKED_REDIRECT', target: h.location, message: `已拦截向外部地址的重定向 (${locHost})` }));
          }
        } catch {}
      } else if (h.location.startsWith('/') && !h.location.startsWith('//') && !h.location.startsWith(`${basePrefix}/`)) {
        h.location = `${basePrefix}${h.location}`;
      }
    }
    if (Array.isArray(h['set-cookie'])) {
      h['set-cookie'] = h['set-cookie'].map((c) => c.replace(/;\s*Path=[^;]*/i, '') + `; Path=${basePrefix}/`);
    }

    const ctype = headerText(ur.headers, 'content-type').toLowerCase();
    const isHtml = ctype.includes('text/html');
    const isCss = ctype.includes('text/css');
    const isJson = ctype.includes('json');

    if (isHtml || isCss) {
      const chunks = [];
      ur.on('data', (c) => chunks.push(c));
      ur.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const rewritten = isHtml
          ? rewriteHtmlForSandboxPrefix(rawText, basePrefix)
          : rewriteCssForSandboxPrefix(rawText, basePrefix);
        const outBuf = Buffer.from(rewritten, 'utf8');
        delete h['content-encoding'];
        delete h['transfer-encoding'];
        delete h.etag;
        h['content-length'] = String(outBuf.length);
        h['cache-control'] = 'no-store';
        if (isHtml) {
          recordTraffic({
            projectId: pid,
            surface: surfaceId,
            upstream: `sandbox:${parsedTarget.port}`,
            method: req.method,
            path: `${basePrefix}${forwardPath}`,
            status: ur.statusCode || 200,
            ms: Date.now() - t0,
            preview: `[HTML ${outBuf.length}B]`,
            reqBodyPreview: '',
            respBodyPreview: '',
          });
        }
        res.writeHead(ur.statusCode || 200, h);
        res.end(outBuf);
      });
      return;
    }

    if (isJson || isApiLike) {
      const respChunks = [];
      let respBytes = 0;
      ur.on('data', (c) => {
        if (respBytes < 65536) { respChunks.push(c); respBytes += c.length; }
      });
      ur.on('end', () => {
        const rawAll = Buffer.concat(respChunks).toString('utf8');
        recordTraffic({
          projectId: pid,
          surface: surfaceId,
          upstream: `sandbox:${parsedTarget.port}`,
          method: req.method,
          path: `${basePrefix}${forwardPath}`,
          status: ur.statusCode || 200,
          ms: Date.now() - t0,
          preview: rawAll.replace(/\s+/g, ' ').trim().slice(0, 260),
          reqBodyPreview: reqBytes > 0 ? previewBody(Buffer.concat(reqChunks).toString('utf8'), 300) : '',
          respBodyPreview: isJson ? previewBody(rawAll, 800) : '',
        });
      });
    }
    res.writeHead(ur.statusCode || 200, h);
    ur.pipe(res);
  });

  up.on('timeout', () => up.destroy(new Error('sandbox upstream timeout')));
  up.on('error', (err) => {
    if (res.headersSent) return res.end();
    recordTraffic({
      projectId: pid,
      surface: surfaceId,
      upstream: `sandbox:${parsedTarget.port} (DOWN)`,
      method: req.method,
      path: `${basePrefix}${forwardPath}`,
      status: 503,
      ms: Date.now() - t0,
      preview: `沙箱容器不可达: ${err.message}`,
      reqBodyPreview: '',
      respBodyPreview: '',
    });
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ code: 'SANDBOX_UNREACHABLE', message: `沙箱服务 ${chosenUpstream} 不可达：${err.message}` }));
  });
  req.on('data', (c) => { if (reqBytes < 32768) { reqChunks.push(c); reqBytes += c.length; } });
  req.on('end', () => {
    if (shouldRecordSandboxWrite) {
      const rawTxt = Buffer.concat(reqChunks).toString('utf8');
      let parsed = null;
      try { parsed = rawTxt ? JSON.parse(rawTxt) : null; } catch {}
      recordOverlayMutation(pid, {
        method: methodUpper,
        op: opFromMethod(methodUpper),
        path: `${basePrefix}${forwardPath}`,
        entity: inferEntityFromPath(restPath),
        pk: String(parsed?.id || parsed?.name || parsed?.table_name || restPath.split('/').pop() || '-').slice(0, 48),
        payload: parsed || (rawTxt ? { raw: rawTxt.slice(0, 300) } : {}),
        blockedRemote: false,
      });
    }
  });
  req.pipe(up);
}

let verifyMode = 'local'; // 'local' (Test. Variable 实验组) | 'remote_control' (Test. Control 远端对照组)
const VERIFY_V2_UI_ENABLED = process.env.ENGR_VERIFY_V2_UI !== '0';
const verifyPolicyProxy = createVerifyPolicyProxy({
  recordTraffic,
  getRouteRevision: () => routeRevision,
});

const server = http.createServer(async (req, res) => {
  const parsedReqUrl = new URL(req.url || '/', 'http://localhost');
  const { pathname } = parsedReqUrl;

  // Feature flag discovery (safety blocks remain active even when ENGR_VERIFY_V2_UI=0!)
  if (pathname === '/api/verify-ui-config' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: true,
      verifyV2UiEnabled: VERIFY_V2_UI_ENABLED,
      securityGuardsAlwaysOn: true,
      routeRevision,
      activeRuns: verifyPolicyProxy.listActiveBindings(),
    }));
  }

  // Priority -2: Pure Remote Test-Environment Same-Origin Proxy (/t/<pid>/<surfaceId>/*)
  const testEnvMatch = pathname.match(/^\/t\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (testEnvMatch) {
    return proxyTestEnv(req, res, testEnvMatch[1], testEnvMatch[2], testEnvMatch[3] || '/');
  }

  if (pathname === '/api/internal/test-env/register' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const pid = String(body.projectId || '').trim();
        const surfaces = Array.isArray(body.surfaces) ? body.surfaces : [];
        if (!pid) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: '缺少 projectId' }));
        }
        // Clear old test-env surfaces for this project first
        for (const k of [...testEnvSurfaces.keys()]) {
          if (k.startsWith(`${pid}:`)) testEnvSurfaces.delete(k);
        }
        const registered = [];
        for (const s of surfaces) {
          const sid = String(s.id || '').trim().replace(/[^A-Za-z0-9_-]/g, '_');
          const rUrl = String(s.remoteUrl || s.url || '').trim();
          if (!sid || !/^https?:\/\//i.test(rUrl)) continue;
          const u = new URL(rUrl);
          const basePath = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
          const hashPart = u.hash || '';
          const entry = {
            projectId: pid,
            surfaceId: sid,
            label: String(s.label || sid),
            remoteUrl: rUrl,
            origin: u.origin,
            basePath,
            proxyUrl: `/t/${pid}/${sid}/${hashPart}`,
            registeredAt: new Date().toISOString(),
          };
          testEnvSurfaces.set(`${pid}:${sid}`, entry);
          registered.push(entry);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, projectId: pid, registered }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // Priority -1: Internal Verify-Run Control API (loopback-only) & Per-Run Isolated Proxy (/run/<runId>/*)
  if (pathname.startsWith('/api/internal/verify-run/')) {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    const handled = await verifyPolicyProxy.handleControlRequest(req, res, parsedReqUrl);
    if (handled) return;
  }
  if (pathname.startsWith('/run/')) {
    const handled = await verifyPolicyProxy.handleRunRequest(req, res, parsedReqUrl);
    if (handled) return;
  }

  // Priority 0: Universal project-scoped same-origin Sandbox Proxy (/s/<pid>/<surfaceId>/*)
  const sandboxMatch = pathname.match(/^\/s\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (sandboxMatch) {
    return proxySandbox(req, res, sandboxMatch[1], sandboxMatch[2], sandboxMatch[3] || '/');
  }

  // Internal Sandbox Registry endpoints (localhost-only, used by engr-v2 sandbox-engine.mjs)
  if (pathname === '/api/internal/sandbox/status' && req.method === 'GET') {
    const qPid = String(parsedReqUrl.searchParams.get('projectId') || '').trim();
    const list = [];
    if (qPid) {
      const m = sandboxRegistry.get(qPid);
      if (m) for (const v of m.values()) list.push(v);
    } else {
      for (const m of sandboxRegistry.values()) for (const v of m.values()) list.push(v);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, projectId: qPid, surfaces: list, routeRevision }));
  }

  if (pathname === '/api/internal/sandbox/register' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const pid = String(body.projectId || '').trim();
        const sid = String(body.surfaceId || '').trim();
        const upstreamUrl = String(body.upstreamUrl || '').trim();
        if (!pid || !sid || !upstreamUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: '缺少 projectId/surfaceId/upstreamUrl' }));
        }
        const m = sandboxRegistry.get(pid) || new Map();
        const rec = {
          projectId: pid,
          surfaceId: sid,
          label: String(body.label || sid),
          kind: String(body.kind || 'web'),
          upstreamUrl,
          mountUrl: `/s/${pid}/${sid}/`,
          entry: String(body.entry || '/'),
          healthPath: String(body.healthPath || '/'),
          routes: Array.isArray(body.routes) ? body.routes : [],
          sha: String(body.sha || ''),
          branch: String(body.branch || ''),
          instanceId: String(body.instanceId || ''),
          registeredAt: new Date().toISOString(),
        };
        m.set(sid, rec);
        sandboxRegistry.set(pid, m);
        routeRevision += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, surface: rec, routeRevision }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  if (pathname === '/api/internal/sandbox/unregister' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const pid = String(body.projectId || '').trim();
        const sid = String(body.surfaceId || '').trim();
        if (pid) {
          if (sid) sandboxRegistry.get(pid)?.delete(sid);
          else sandboxRegistry.delete(pid);
        }
        routeRevision += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, routeRevision }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // Live API traffic inspector endpoint for 04 验收 (project-bucketed!)
  if (pathname === '/api/live-traffic') {
    const qPid = String(parsedReqUrl.searchParams.get('projectId') || '').trim();
    const qRunId = String(parsedReqUrl.searchParams.get('runId') || '').trim();
    const qStepId = String(parsedReqUrl.searchParams.get('stepId') || '').trim();
    const qSince = Number(parsedReqUrl.searchParams.get('sinceMs') || 0);
    const filterItems = (arr = []) => arr.filter((t) => {
      if (!t) return false;
      if (qRunId && t.runId && t.runId !== qRunId) return false;
      if (qStepId && t.stepId && t.stepId !== qStepId) return false;
      if (qSince > 0 && t.at) {
        const ts = Date.parse(String(t.at));
        if (Number.isFinite(ts) && ts < qSince) return false;
      }
      return true;
    });
    if (req.method === 'DELETE') {
      if (qPid) {
        liveTrafficByProject.set(qPid, []);
        if (qPid === LEGACY_BORIQ_PID) liveTraffic.length = 0;
      } else {
        liveTraffic.length = 0;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, items: [] }));
    }
    if (qPid && qPid !== LEGACY_BORIQ_PID) {
      const items = filterItems(liveTrafficByProject.get(qPid) || []);
      const sbSurfaces = sandboxRegistry.get(qPid) ? [...sandboxRegistry.get(qPid).values()] : [];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, projectId: qPid, upstream: 'docker-sandbox', verifyMode: 'local', sandboxSurfaces: sbSurfaces, worktrees: {}, localBackends: {}, items }));
    }
    const wtMap = worktreesStatusMap();
    refreshLocalBackends(false).then((backends) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, upstream: REAL_ENV_HOST, verifyMode, worktreeAdminLive: Boolean(wtMap.admin?.live), worktrees: wtMap, localBackends: backends, items: filterItems(liveTraffic) }));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, upstream: REAL_ENV_HOST, verifyMode, worktreeAdminLive: Boolean(wtMap.admin?.live), worktrees: wtMap, localBackends: {}, items: filterItems(liveTraffic) }));
    });
    return;
  }

  // Internal Snapshot Replay endpoints (project-scoped, localhost-only, backed by engr-v2 PGlite snapshot store)
  if (pathname === '/api/internal/snapshot/status' && req.method === 'GET') {
    const qPid = String(parsedReqUrl.searchParams.get('projectId') || LEGACY_BORIQ_PID).trim();
    const snap = getActiveSnapshot(qPid);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(snap ? {
      ok: true,
      active: true,
      id: snap.id,
      projectId: snap.projectId,
      name: snap.name,
      createdAt: snap.createdAt,
      entryCount: snap.byKey.size,
      mutationCount: snap.mutations.length,
    } : { ok: true, active: false, id: '', projectId: qPid, name: '', createdAt: '', entryCount: 0, mutationCount: 0 }));
  }

  if (pathname === '/api/internal/snapshot/activate' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const pid = String(body.projectId || LEGACY_BORIQ_PID).trim();
        const entries = Array.isArray(body.entries) ? body.entries : [];
        const byKey = new Map();
        const byPath = new Map();
        for (const e of entries) {
          const m = String(e.method || 'GET').toUpperCase();
          const pn = String(e.pathNorm || '/');
          const qn = String(e.queryNorm || '');
          const item = { status: Number(e.status || 200), contentType: e.contentType || 'application/json; charset=utf-8', bodyText: String(e.bodyText || '') };
          byKey.set(`${m} ${pn}?${qn}`, item);
          if (!byPath.has(`${m} ${pn}`)) byPath.set(`${m} ${pn}`, item);
        }
        const snap = {
          id: String(body.id || 'SNAP'),
          projectId: pid,
          name: String(body.name || '本地快照'),
          createdAt: String(body.createdAt || new Date().toISOString()),
          byKey,
          byPath,
          mutations: [],
        };
        activeSnapshotByProject.set(pid, snap);
        routeRevision += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, active: true, id: snap.id, projectId: pid, entryCount: byKey.size, mutationCount: 0, routeRevision }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  if (pathname === '/api/internal/write-isolation' && req.method === 'GET') {
    const qPid = String(parsedReqUrl.searchParams.get('projectId') || LEGACY_BORIQ_PID).trim();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: true,
      projectId: qPid,
      enabled: isWriteIsolationEnabled(qPid),
      mutations: overlayMutationsByProject.get(qPid) || [],
    }));
  }

  if (pathname === '/api/internal/write-isolation' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const qPid = String(body.projectId || LEGACY_BORIQ_PID).trim();
        if (typeof body.enabled === 'boolean') {
          writeIsolationByProject.set(qPid, body.enabled);
        }
        if (body.clear === true) {
          overlayMutationsByProject.set(qPid, []);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({
          ok: true,
          projectId: qPid,
          enabled: isWriteIsolationEnabled(qPid),
          mutationCount: (overlayMutationsByProject.get(qPid) || []).length,
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  if (pathname === '/api/internal/snapshot/deactivate' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      let pid = LEGACY_BORIQ_PID;
      try { const b = raw ? JSON.parse(raw) : {}; if (b.projectId) pid = String(b.projectId).trim(); } catch {}
      activeSnapshotByProject.delete(pid);
      routeRevision += 1;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, active: false, projectId: pid, routeRevision }));
    });
    return;
  }

  // Internal Runtime Registry endpoints (localhost-only, used by engr-v2 runtime-engine.mjs)
  if (pathname === '/api/internal/runtime/register' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const instanceId = String(body.instanceId || '').trim();
        const kind = body.kind === 'local_backend' ? 'local_backend' : (body.kind === 'frontend_spa' ? 'frontend_spa' : '');
        if (!instanceId || !kind || !body.repoId || !body.sha) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: '缺少必填字段 (instanceId/kind/repoId/sha)' }));
        }
        const registeredAt = new Date().toISOString();
        const reg = {
          projectId: String(body.projectId || ''),
          changeId: String(body.changeId || ''),
          ticketId: String(body.ticketId || ''),
          repoId: String(body.repoId || ''),
          repoName: String(body.repoName || body.repoId || ''),
          surfaceKey: String(body.surfaceKey || ''),
          kind,
          branch: String(body.branch || ''),
          sha: String(body.sha || ''),
          worktreePath: String(body.worktreePath || ''),
          artifactPath: String(body.artifactPath || ''),
          artifactHash: String(body.artifactHash || ''),
          builtAt: String(body.builtAt || registeredAt),
          instanceId,
          port: kind === 'local_backend' ? Number(body.port || 0) : null,
          processId: kind === 'local_backend' ? (body.processId ?? null) : null,
          processStartedAt: kind === 'local_backend' ? (body.processStartedAt ?? null) : null,
          healthPath: kind === 'local_backend' ? String(body.healthPath || '/api/health') : null,
          prefix: String(body.prefix || ''),
          stripPrefix: String(body.stripPrefix || ''),
          verified: true,
          live: false,
          healthStatus: null,
          checkedAt: 0,
          registeredAt,
        };
        if (kind === 'frontend_spa') {
          reg.live = Boolean(reg.artifactPath && fs.existsSync(path.join(reg.artifactPath, 'index.html')));
          reg.healthStatus = reg.live ? 200 : 404;
          if (reg.surfaceKey) {
            activeFrontendBySurface.set(reg.surfaceKey, instanceId);
            // Clear manual pin on this surface so newly aligned ticket artifact takes effect
            if (Object.prototype.hasOwnProperty.call(pinnedWorktrees, reg.surfaceKey)) {
              pinnedWorktrees[reg.surfaceKey] = '';
            }
          }
        } else {
          const probe = await probeHttpHealthStrict(`http://127.0.0.1:${reg.port}`, reg.healthPath || '/api/health', 1500);
          reg.live = probe.live;
          reg.healthStatus = probe.status;
          reg.checkedAt = Date.now();
          if (reg.prefix) activeBackendByPrefix.set(reg.prefix, instanceId);
          if (reg.surfaceKey && localBackends[reg.surfaceKey]) {
            localBackends[reg.surfaceKey].url = `http://127.0.0.1:${reg.port}`;
            localBackends[reg.surfaceKey].repo = reg.repoName;
            localBackends[reg.surfaceKey].branch = reg.branch;
            localBackends[reg.surfaceKey].verified = true;
            localBackends[reg.surfaceKey].live = reg.live;
            localBackends[reg.surfaceKey].healthStatus = reg.healthStatus;
            localBackends[reg.surfaceKey].checkedAt = reg.checkedAt;
          }
        }
        runtimeRegistry.set(instanceId, reg);
        routeRevision += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, instanceId, registeredAt, routeRevision }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  if (pathname === '/api/internal/runtime/unregister' && req.method === 'POST') {
    if (!isLoopbackReq(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'FORBIDDEN_NON_LOCAL' }));
    }
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const instanceId = String(body.instanceId || '').trim();
        const removed = runtimeRegistry.delete(instanceId);
        for (const [k, v] of activeFrontendBySurface.entries()) {
          if (v === instanceId) activeFrontendBySurface.delete(k);
        }
        for (const [k, v] of activeBackendByPrefix.entries()) {
          if (v === instanceId) activeBackendByPrefix.delete(k);
        }
        if (removed) routeRevision += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, removed, routeRevision }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  if (pathname === '/api/internal/runtime/status' && req.method === 'GET') {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const filterPid = parsed.searchParams.get('projectId') || '';
    const fresh = parsed.searchParams.get('fresh') === '1';
    refreshLocalBackends(fresh).then(() => {
      const items = [];
      for (const reg of runtimeRegistry.values()) {
        if (filterPid && reg.projectId && reg.projectId !== filterPid) continue;
        let active = false;
        let actualSource = 'unavailable';
        if (verifyMode === 'remote_control') {
          active = false;
          actualSource = 'remote';
        } else if (reg.kind === 'frontend_spa') {
          const pinned = pinnedWorktrees[reg.surfaceKey] || '';
          const isPrimary = activeFrontendBySurface.get(reg.surfaceKey) === reg.instanceId;
          active = isPrimary && !pinned;
          actualSource = active && reg.live ? 'local' : (pinned ? 'local' : 'unavailable');
        } else {
          active = activeBackendByPrefix.get(reg.prefix) === reg.instanceId;
          actualSource = active && reg.live ? 'local' : 'unavailable';
        }
        items.push({ ...reg, active, actualSource });
      }
      // Include unverified live legacy backends (e.g. an external jar still running on :8089 before registration)
      for (const [surfKey, cfg] of Object.entries(localBackends)) {
        const prefix = `/${surfKey}/api`;
        if (activeBackendByPrefix.has(prefix)) continue;
        if (!cfg.url || !cfg.live) continue;
        let portNum = null;
        try { portNum = Number(new URL(cfg.url).port || 80); } catch {}
        items.push({
          projectId: '',
          changeId: '',
          ticketId: '',
          repoId: '',
          repoName: cfg.repo || surfKey,
          surfaceKey: surfKey,
          kind: 'local_backend',
          branch: cfg.branch || 'unverified-external',
          sha: '',
          worktreePath: '',
          artifactPath: '',
          artifactHash: '',
          builtAt: '',
          instanceId: `legacy-${surfKey}`,
          port: portNum,
          processId: null,
          processStartedAt: null,
          healthPath: cfg.healthPath || '/api/health',
          prefix,
          stripPrefix: cfg.stripPrefix || `/${surfKey}`,
          verified: false,
          active: verifyMode === 'local',
          live: Boolean(cfg.live),
          healthStatus: cfg.healthStatus ?? null,
          actualSource: verifyMode === 'remote_control' ? 'remote' : 'local',
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        verifyMode,
        routeRevision,
        checkedAt: new Date().toISOString(),
        items,
      }));
    }).catch((e) => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
    });
    return;
  }

  // Register or update a local backend service (manual override: marks verified=false so it never fakes aligned SHA)
  if (pathname === '/api/local-backend' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const key = String(body.surfaceKey || 'admin').trim();
        if (!localBackends[key]) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: `未知服务端：${key}` }));
        }
        if (typeof body.url === 'string') localBackends[key].url = body.url.trim();
        if (typeof body.repo === 'string') localBackends[key].repo = body.repo.trim();
        if (typeof body.branch === 'string') localBackends[key].branch = body.branch.trim();
        localBackends[key].verified = false;
        // Manual override supersedes registered instance on that prefix
        activeBackendByPrefix.delete(`/${key}/api`);
        routeRevision += 1;
        const backends = await refreshLocalBackends(true);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, surfaceKey: key, localBackends: backends, routeRevision }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // Toggle Test. Variable (local integration/worktree) vs Test. Control (remote baseline)
  if (pathname === '/api/verify-mode' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const next = body.mode === 'remote_control' ? 'remote_control' : 'local';
        if (next !== verifyMode) routeRevision += 1;
        verifyMode = next;
        const wtMap = worktreesStatusMap();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, verifyMode, routeRevision, worktrees: wtMap }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // Pin / unpin which built Worktree H5 bundle serves /admin, /mall, /store, /supplier in 04 验收
  if (pathname === '/api/worktree-pin' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += String(c); });
    req.on('end', () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const key = String(body.surfaceKey || '').trim();
        const wtName = String(body.wtName || '').trim();
        if (!Object.prototype.hasOwnProperty.call(pinnedWorktrees, key)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: `未知测试端：${key}` }));
        }
        pinnedWorktrees[key] = wtName;
        routeRevision += 1;
        const wtMap = worktreesStatusMap();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, surfaceKey: key, pinned: wtName, routeRevision, worktrees: wtMap }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
      }
    });
    return;
  }

  // Pure remote test-environment proxy for standard surfaces (NO local Worktree H5, NO local builds, NO local BFF)
  for (const [key, prefix] of [['admin', '/admin'], ['mall', '/mall'], ['store', '/store'], ['supplier', '/supplier']]) {
    if (pathname.startsWith(`${prefix}/api`)) return proxyRealEnv(req, res, key, true);
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return proxyRealEnv(req, res, key, false);
    }
  }

  // ENGR backend API & sandbox
  if (pathname.startsWith('/api/') || pathname.startsWith('/sandbox-app/')) return proxyLocalBackend(req, res);
  const uiRoot = fs.existsSync(path.join(STUDIO_DIST, 'index.html')) ? STUDIO_DIST : HERE;
  return serveFromDir(req, res, uiRoot, pathname, true);
});
server.on('upgrade', (req, socket) => {
  // Reject unauthorized WebSocket upgrades on verify run / sandbox routes to prevent uncontrolled egress
  const u = String(req.url || '');
  if (u.startsWith('/run/') || u.startsWith('/s/') || u.startsWith('/admin/') || u.startsWith('/mall/') || u.startsWith('/store/') || u.startsWith('/supplier/')) {
    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nENGR_WEBSOCKET_BLOCKED\n');
    socket.destroy();
    return;
  }
  socket.destroy();
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 65000;

server.listen(PORT, '127.0.0.1', () => {
  console.log(`ENGR · Opus  →  http://127.0.0.1:${PORT}   (api→${UP}, admin→worktree-H5, mall/store/supplier→${REAL_ENV_HOST})`);
});

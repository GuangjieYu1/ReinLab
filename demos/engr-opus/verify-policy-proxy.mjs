// Unified Verification Policy Proxy & Per-Run Isolated Router for ENGR :4230 Gateway.
// Enforces:
//  1. Explicit per-runId binding (/run/<runId>/*) — zero global auto-latest override!
//  2. Strict browser escape defense: CSP connect-src 'self', form-action 'self', frame-src 'self',
//     window.open external interception, sendBeacon/WebSocket/EventSource containment.
//  3. Redirect host validation (3xx Location blocked if leaving allowedHosts / local_mock).
//  4. Three write policies:
//     - read_only: allowlist by method + path pattern (+ optional param check), NOT HTTP method alone.
//     - mock_write: local registered mock handlers ONLY; unmatched returns 501 UNMATCHED_MOCK (zero upstream, zero fake 200!).
//     - real_write: blocked by default in v1 unless explicitly authorized on binding.
//  5. Production & unapproved host hard block (0 outbound requests).
// NOTE: Security blocks remain active even if ENGR_VERIFY_V2_UI=0!

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { createChg011InitialState, handleChg011MockRequest } from './mock-scenarios/chg-011-combo-publish.mjs';

const PROD_HOST_RE = [
  /(^|\.)prod(\.|-|$)/i,
  /(^|\.)production(\.|-|$)/i,
  /(^|\.)www\./i,
  /(^|\.)api\.(?!test\.|staging\.|dev\.|local\.)/i,
  /(^|\.)app\.(?!test\.|staging\.|dev\.|local\.)/i,
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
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

export function isBlockedProdHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h || h === '127.0.0.1' || h === 'localhost' || h === '::1') return false;
  if (/(^|\.)(test|staging|stage|uat|dev|qa|sandbox|pre)\./i.test(h)) return false;
  return PROD_HOST_RE.some((re) => re.test(h));
}

function wildcardToRegex(pattern) {
  const escaped = String(pattern || '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchesReadOnlyRule(rules, method, reqPath, queryObj) {
  const m = String(method || 'GET').toUpperCase();
  const cleanPath = String(reqPath || '/').split('?')[0];
  for (const rule of (rules || [])) {
    const rm = String(rule.method || 'GET').toUpperCase();
    if (rm !== '*' && rm !== m) continue;
    const re = wildcardToRegex(rule.pathPattern || '/');
    if (!re.test(cleanPath)) continue;
    // Check forbidden query params (prevents side-effect GETs like ?action=delete)
    if (Array.isArray(rule.forbiddenParams) && queryObj) {
      let forbidden = false;
      for (const fp of rule.forbiddenParams) {
        if (queryObj.has(fp)) { forbidden = true; break; }
      }
      if (forbidden) continue;
    }
    return true;
  }
  return false;
}

export function isHostApproved(hostname, allowedHosts = [], blockedHosts = []) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return false;
  if (isBlockedProdHost(h)) return false;
  if ((blockedHosts || []).some((b) => String(b).toLowerCase() === h)) return false;
  return (allowedHosts || []).some((a) => String(a).toLowerCase() === h);
}

/**
 * Inject strict CSP-compatible containment shim into HTML served under /run/<runId>/*.
 * Rewrites same-origin /admin/api, /api, /mall/api etc. under /run/<runId> and
 * intercepts window.open / external fetch / sendBeacon / WebSocket / EventSource!
 */
export function rewriteHtmlForVerifyRun(html, runId, surfacePrefix = '/admin', targetMode = 'local_mock') {
  const runPrefix = `/run/${encodeURIComponent(runId)}`;
  const safePrefix = String(surfacePrefix || '/admin').replace(/\/+$/, '');

  // Rewrite root-relative asset src/href/action under runPrefix
  let out = String(html || '').replace(
    /(\b(?:src|href|action)=["'])\/(?!\/|run\/)/gi,
    `$1${runPrefix}/`,
  );

  // Also rewrite /admin/assets -> /run/<runId>/assets when assets are in static root
  if (safePrefix && safePrefix !== '/') {
    const esc = safePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(["'])${esc}/`, 'g'), `$1${runPrefix}/`);
  }

  const shim = `<script>(function(){
    var RUN_ID = ${JSON.stringify(runId)};
    var RUN_PREFIX = ${JSON.stringify(runPrefix)};
    var TARGET_MODE = ${JSON.stringify(targetMode)};
    function reportBlock(kind, target, reason){
      try {
        var x = new XMLHttpRequest();
        x.open('POST', '/api/internal/verify-run/client-block', true);
        x.setRequestHeader('Content-Type', 'application/json');
        x.send(JSON.stringify({ runId: RUN_ID, kind: kind, target: String(target||''), reason: reason }));
      } catch(e){}
    }
    function isExternalUrl(u){
      try {
        var parsed = new URL(String(u||''), window.location.origin);
        return parsed.origin !== window.location.origin;
      } catch(e){ return false; }
    }
    function rewriteUrl(u){
      if (typeof u !== 'string') return u;
      if (/^(?:data:|blob:|javascript:|mailto:|tel:|#)/i.test(u)) return u;
      if (/^https?:\\/\\//i.test(u) || /^\\/\\//.test(u)) {
        if (isExternalUrl(u)) return null; // blocked external
        try {
          var p = new URL(u, window.location.origin);
          if (p.pathname.indexOf(RUN_PREFIX + '/') === 0 || p.pathname === RUN_PREFIX) return u;
          return p.origin + RUN_PREFIX + p.pathname + p.search + p.hash;
        } catch(e){ return u; }
      }
      if (u.charAt(0) === '/') {
        if (u.indexOf(RUN_PREFIX + '/') === 0 || u === RUN_PREFIX) return u;
        if (u.indexOf('/api/internal/verify-run/') === 0) return u;
        return RUN_PREFIX + u;
      }
      return u;
    }
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function(input, init){
        var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        var rw = rewriteUrl(url);
        if (rw === null) {
          reportBlock('fetch', url, '策略拦截：禁止向未授权外部源发起 fetch');
          return Promise.reject(new TypeError('ENGR_BLOCKED_EXTERNAL_FETCH: ' + url));
        }
        if (typeof input === 'string') return origFetch.call(this, rw, init);
        try { return origFetch.call(this, new Request(rw, input), init); } catch(e){ return origFetch.call(this, input, init); }
      };
    }
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url){
      var rw = rewriteUrl(url);
      if (rw === null) {
        reportBlock('xhr', url, '策略拦截：禁止向未授权外部源发起 XHR');
        throw new Error('ENGR_BLOCKED_EXTERNAL_XHR: ' + url);
      }
      var args = Array.prototype.slice.call(arguments);
      args[1] = rw;
      return origOpen.apply(this, args);
    };
    if (navigator && navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function(url, data){
        var rw = rewriteUrl(url);
        if (rw === null) {
          reportBlock('sendBeacon', url, '策略拦截：禁止外发 sendBeacon');
          return false;
        }
        return origBeacon(rw, data);
      };
    }
    var origWinOpen = window.open;
    window.open = function(url, target, features){
      if (url && isExternalUrl(url)) {
        reportBlock('window.open', url, '策略拦截：禁止另开窗口访问未授权外部目标');
        return null;
      }
      if (TARGET_MODE === 'local_mock' && url) {
        reportBlock('window.open', url, '模拟模式禁止另开非受控窗口');
        return null;
      }
      return origWinOpen ? origWinOpen.apply(this, arguments) : null;
    };
    if (window.WebSocket) {
      var OrigWS = window.WebSocket;
      window.WebSocket = function(url, protocols){
        if (isExternalUrl(String(url||'').replace(/^ws/i, 'http'))) {
          reportBlock('websocket', url, '策略拦截：禁止建立外部 WebSocket 连接');
          throw new Error('ENGR_BLOCKED_EXTERNAL_WS: ' + url);
        }
        return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      };
    }
    if (window.EventSource) {
      var OrigES = window.EventSource;
      window.EventSource = function(url, cfg){
        if (isExternalUrl(url)) {
          reportBlock('eventsource', url, '策略拦截：禁止建立外部 EventSource 连接');
          throw new Error('ENGR_BLOCKED_EXTERNAL_SSE: ' + url);
        }
        return new OrigES(url, cfg);
      };
    }
    window.__ENGR_VERIFY_RUN__ = { runId: RUN_ID, targetMode: TARGET_MODE, runPrefix: RUN_PREFIX };
    if (TARGET_MODE === 'local_mock') {
      try {
        var mockSess = JSON.stringify({
          accessToken: 'mock-local-session-token',
          refreshToken: 'mock-local-refresh-token',
          tokenType: 'Bearer',
          expiresIn: 3600,
          user: {
            subjectId: 'mock-admin-01',
            name: '离线模拟验收员',
            scope: 'ADMIN',
            roleName: '平台管理员（本地模拟）',
            orgName: '本地离线模拟租户',
            status: 'ACTIVE',
            permissionSnapshotAvailable: true,
            permissionPointCodes: ['*'],
            funcPerms: ['*']
          }
        });
        window.localStorage.setItem('admin_console_session', JSON.stringify({ type: 'string', data: mockSess }));
      } catch(e){}
    }
  })();</script>`;

  if (/<head[^>]*>/i.test(out)) {
    return out.replace(/<head[^>]*>/i, (m) => `${m}\n${shim}`);
  }
  return `${shim}\n${out}`;
}

export function createVerifyPolicyProxy({ recordTraffic, getRouteRevision }) {
  const runBindings = new Map(); // runId -> binding object

  function buildCspHeader() {
    return "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self'; form-action 'self'; frame-src 'self'; object-src 'none';";
  }

  function logBlocked(binding, entry) {
    if (!binding) return;
    binding.blockedRequests.push({
      id: `blk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      at: new Date().toISOString(),
      ...entry,
    });
    if (binding.blockedRequests.length > 200) {
      binding.blockedRequests.splice(0, binding.blockedRequests.length - 200);
    }
  }

  function readRequestBody(req, maxBytes = 128 * 1024) {
    return new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => {
        if (raw.length < maxBytes) raw += String(chunk);
      });
      req.on('end', () => resolve(raw));
      req.on('error', () => resolve(raw));
    });
  }

  function sendJson(res, status, obj, extraHeaders = {}) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(JSON.stringify(obj));
  }

  function initScenarioState(scenarioId) {
    if (scenarioId === 'chg-011-combo-publish') {
      return createChg011InitialState();
    }
    return {
      scenarioId: scenarioId || 'generic-empty-mock',
      sampleVersion: 'generic-v1',
      resetCount: 0,
      capturedRequests: [],
    };
  }

  function bindRun(body) {
    const runId = String(body?.runId || '').trim();
    if (!runId) throw new Error('缺少 runId');

    const targetMode = ['local_mock', 'verified_deploy', 'offline'].includes(body.targetMode)
      ? body.targetMode
      : 'local_mock';
    const writePolicy = ['read_only', 'mock_write', 'real_write'].includes(body.writePolicy)
      ? body.writePolicy
      : (targetMode === 'local_mock' ? 'mock_write' : 'read_only');

    // v1 hard rule: real_write disabled unless explicitly authorized with verified confirmation
    if (writePolicy === 'real_write' || (targetMode === 'verified_deploy' && writePolicy !== 'read_only')) {
      throw new Error('REAL_WRITE_DISABLED_IN_V1: 首版默认禁止真实写入');
    }

    // Validate upstream origin if verified_deploy
    let upstreamUrlObj = null;
    if (targetMode === 'verified_deploy' && body.upstreamOrigin) {
      upstreamUrlObj = new URL(String(body.upstreamOrigin));
      const allowedHosts = Array.isArray(body.allowedHosts) ? body.allowedHosts : ['127.0.0.1', 'localhost'];
      const blockedHosts = Array.isArray(body.blockedHosts) ? body.blockedHosts : [];
      if (!isHostApproved(upstreamUrlObj.hostname, allowedHosts, blockedHosts)) {
        throw new Error(`UNAPPROVED_OR_PROD_HOST: 拒绝绑定未授权或生产主机 ${upstreamUrlObj.hostname}`);
      }
    }

    const scenarioId = String(body.mockScenarioId || 'generic-empty-mock');
    const binding = {
      runId,
      projectId: String(body.projectId || ''),
      changeId: String(body.changeId || ''),
      surfaceKey: String(body.surfaceKey || 'admin'),
      surfacePrefix: String(body.surfacePrefix || `/${body.surfaceKey || 'admin'}`),
      targetMode,
      writePolicy,
      staticRoot: String(body.staticRoot || ''),
      upstreamOrigin: upstreamUrlObj ? upstreamUrlObj.origin : '',
      allowedHosts: Array.isArray(body.allowedHosts) ? body.allowedHosts : ['127.0.0.1', 'localhost'],
      blockedHosts: Array.isArray(body.blockedHosts) ? body.blockedHosts : [],
      readOnlyRules: Array.isArray(body.readOnlyRules) ? body.readOnlyRules : [],
      buildManifest: body.buildManifest || null,
      mockScenarioId: scenarioId,
      mockState: targetMode === 'local_mock' ? initScenarioState(scenarioId) : null,
      routeRevisionAtBind: Number(getRouteRevision ? getRouteRevision() : 1),
      inFlightCount: 0,
      blockedRequests: [],
      allowedRequestsCount: 0,
      boundAt: new Date().toISOString(),
    };
    runBindings.set(runId, binding);
    return binding;
  }

  function getBinding(runId) {
    return runBindings.get(String(runId || '')) || null;
  }

  function listActiveBindings() {
    return [...runBindings.values()].map((b) => ({
      runId: b.runId,
      projectId: b.projectId,
      changeId: b.changeId,
      surfaceKey: b.surfaceKey,
      targetMode: b.targetMode,
      writePolicy: b.writePolicy,
      boundAt: b.boundAt,
      inFlightCount: b.inFlightCount,
      blockedCount: b.blockedRequests.length,
    }));
  }

  /**
   * Handle internal control endpoints:
   *  - POST /api/internal/verify-run/bind
   *  - POST /api/internal/verify-run/unbind
   *  - POST /api/internal/verify-run/reset-mock
   *  - POST /api/internal/verify-run/mock-control
   *  - POST /api/internal/verify-run/client-block
   *  - GET  /api/internal/verify-run/status?runId=...
   */
  async function handleControlRequest(req, res, urlObj) {
    const pathname = urlObj.pathname;
    if (!pathname.startsWith('/api/internal/verify-run/')) return false;

    if (pathname === '/api/internal/verify-run/status' && req.method === 'GET') {
      const runId = urlObj.searchParams.get('runId') || '';
      if (!runId) {
        sendJson(res, 200, { ok: true, routeRevision: getRouteRevision(), bindings: listActiveBindings() });
        return true;
      }
      const b = getBinding(runId);
      if (!b) {
        sendJson(res, 404, { ok: false, error: 'RUN_NOT_BOUND', runId });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        runId: b.runId,
        changeId: b.changeId,
        surfaceKey: b.surfaceKey,
        targetMode: b.targetMode,
        writePolicy: b.writePolicy,
        buildManifest: b.buildManifest,
        routeRevisionAtBind: b.routeRevisionAtBind,
        routeRevisionCurrent: getRouteRevision(),
        inFlightCount: b.inFlightCount,
        allowedRequestsCount: b.allowedRequestsCount,
        blockedRequests: b.blockedRequests,
        mockStateSummary: b.mockState ? {
          scenarioId: b.mockState.scenarioId,
          sampleVersion: b.mockState.sampleVersion,
          resetCount: b.mockState.resetCount,
          publishBehavior: b.mockState.publishBehavior,
          publishAttemptCount: b.mockState.publishAttemptCount || 0,
          concurrentPublishPeak: b.mockState.concurrentPublishPeak || 0,
          capturedRequests: b.mockState.capturedRequests || [],
          items: b.mockState.items || [],
        } : null,
      });
      return true;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      return true;
    }

    const raw = await readRequestBody(req);
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}

    if (pathname === '/api/internal/verify-run/bind') {
      try {
        const b = bindRun(body);
        sendJson(res, 200, {
          ok: true,
          runId: b.runId,
          runEntryUrl: `/run/${encodeURIComponent(b.runId)}/`,
          routeRevision: b.routeRevisionAtBind,
          targetMode: b.targetMode,
          writePolicy: b.writePolicy,
        });
      } catch (e) {
        sendJson(res, 403, { ok: false, error: String(e?.message || e) });
      }
      return true;
    }

    if (pathname === '/api/internal/verify-run/unbind') {
      const runId = String(body.runId || '');
      runBindings.delete(runId);
      sendJson(res, 200, { ok: true, unbound: runId });
      return true;
    }

    if (pathname === '/api/internal/verify-run/reset-mock') {
      const b = getBinding(body.runId);
      if (!b || !b.mockState) {
        sendJson(res, 404, { ok: false, error: 'MOCK_RUN_NOT_FOUND' });
        return true;
      }
      const nextReset = Number(b.mockState.resetCount || 0) + 1;
      b.mockState = initScenarioState(b.mockScenarioId);
      b.mockState.resetCount = nextReset;
      b.blockedRequests = [];
      sendJson(res, 200, {
        ok: true,
        runId: b.runId,
        resetScope: 'mock_session_only',
        note: '仅清除本次模拟会话临时数据，非真实数据库回滚',
        sampleVersion: b.mockState.sampleVersion,
        resetCount: nextReset,
      });
      return true;
    }

    if (pathname === '/api/internal/verify-run/mock-control') {
      const b = getBinding(body.runId);
      if (!b || !b.mockState) {
        sendJson(res, 404, { ok: false, error: 'MOCK_RUN_NOT_FOUND' });
        return true;
      }
      if (['normal', 'delay_success', 'explicit_error'].includes(body.publishBehavior)) {
        b.mockState.publishBehavior = body.publishBehavior;
      }
      if (body.delayMs != null) b.mockState.delayMs = Number(body.delayMs);
      if (body.errorMessage) b.mockState.errorMessage = String(body.errorMessage);
      sendJson(res, 200, {
        ok: true,
        runId: b.runId,
        publishBehavior: b.mockState.publishBehavior,
        delayMs: b.mockState.delayMs,
      });
      return true;
    }

    if (pathname === '/api/internal/verify-run/client-block') {
      const b = getBinding(body.runId);
      if (b) {
        logBlocked(b, {
          kind: String(body.kind || 'client_escape'),
          method: 'CLIENT',
          path: String(body.target || ''),
          reason: String(body.reason || '客户端出站已被策略拦截'),
        });
      }
      sendJson(res, 200, { ok: true, recorded: Boolean(b) });
      return true;
    }

    return false;
  }

  /**
   * Serve /run/<runId>/* — strictly isolated static bundle + policy-controlled API proxy or zero-egress mock!
   */
  async function handleRunRequest(req, res, urlObj) {
    const m = urlObj.pathname.match(/^\/run\/([^/]+)(\/.*)?$/);
    if (!m) return false;

    const runId = decodeURIComponent(m[1]);
    const subPath = m[2] || '/';
    const b = getBinding(runId);

    if (!b) {
      sendJson(res, 404, {
        ok: false,
        code: 'RUN_NOT_BOUND',
        message: `验收运行 ${runId} 未绑定或已过期，请从 04 验收页面重新启动`,
      });
      return true;
    }

    // 1. Read-only version manifest endpoint inside run scope
    if (subPath === '/__verify_manifest.json' && req.method === 'GET') {
      if (b.buildManifest) {
        sendJson(res, 200, b.buildManifest);
        return true;
      }
      if (b.staticRoot) {
        const mfPath = path.join(b.staticRoot, '__verify_manifest.json');
        if (fs.existsSync(mfPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
            sendJson(res, 200, parsed);
            return true;
          } catch {}
        }
      }
      sendJson(res, 404, { ok: false, code: 'MANIFEST_NOT_FOUND' });
      return true;
    }

    // 2. Determine if request is an API call vs static asset
    const isApiCall = /^\/(?:admin\/api|mall\/api|store\/api|supplier\/api|api|svc)\b/i.test(subPath)
      || req.method !== 'GET';

    // 3. LOCAL_MOCK MODE — ZERO remote upstream forwarding!
    if (b.targetMode === 'local_mock') {
      if (isApiCall) {
        const t0 = Date.now();
        b.inFlightCount += 1;
        try {
          const rawBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readRequestBody(req) : '';
          let bodyObj = null;
          try { bodyObj = rawBody ? JSON.parse(rawBody) : null; } catch {}

          let mockRes = { matched: false };
          if (b.mockScenarioId === 'chg-011-combo-publish') {
            mockRes = await handleChg011MockRequest({
              method: req.method,
              rawPath: subPath,
              query: urlObj.searchParams,
              headers: req.headers,
              bodyObj,
              state: b.mockState,
            });
          }

          if (!mockRes.matched) {
            logBlocked(b, {
              kind: 'unmatched_mock',
              method: req.method,
              path: subPath,
              reason: `未登记的模拟接口 ${req.method} ${subPath}：明确返回 501 UNMATCHED_MOCK（禁止回源或假成功）`,
            });
            const errObj = {
              ok: false,
              code: 'UNMATCHED_MOCK',
              blocked: true,
              method: req.method,
              path: subPath,
              message: `模拟处理器未匹配请求 ${req.method} ${subPath}（禁止回源与假成功）`,
            };
            recordTraffic?.({
              projectId: b.projectId,
              surface: b.surfaceKey,
              upstream: `run-mock:${b.runId} (UNMATCHED)`,
              method: req.method,
              path: subPath + urlObj.search,
              status: 501,
              ms: Date.now() - t0,
              preview: errObj.message,
              reqBodyPreview: rawBody.slice(0, 400),
              respBodyPreview: JSON.stringify(errObj).slice(0, 500),
            });
            sendJson(res, 501, errObj, { 'X-ENGR-Blocked-Reason': 'UNMATCHED_MOCK' });
            return true;
          }

          b.allowedRequestsCount += 1;
          const respStr = JSON.stringify(mockRes.body);
          recordTraffic?.({
            projectId: b.projectId,
            surface: b.surfaceKey,
            upstream: `run-mock:${b.mockScenarioId}`,
            method: req.method,
            path: subPath + urlObj.search,
            status: mockRes.status,
            ms: Date.now() - t0,
            preview: respStr.slice(0, 260),
            reqBodyPreview: rawBody.slice(0, 400),
            respBodyPreview: respStr.slice(0, 600),
          });
          sendJson(res, mockRes.status, mockRes.body, {
            'X-ENGR-Run-Id': b.runId,
            'X-ENGR-Target-Mode': 'local_mock',
          });
          return true;
        } finally {
          b.inFlightCount = Math.max(0, b.inFlightCount - 1);
        }
      }

      // Static asset from bound local build root ONLY!
      if (!b.staticRoot || !fs.existsSync(path.join(b.staticRoot, 'index.html'))) {
        sendJson(res, 503, {
          ok: false,
          code: 'LOCAL_STATIC_MISSING',
          message: `已绑定本地模拟产物不存在：${b.staticRoot || '(未配置)'}`,
        });
        return true;
      }
      return serveBoundStatic(req, res, b, subPath);
    }

    // 4. OFFLINE MODE — zero network access!
    if (b.targetMode === 'offline') {
      logBlocked(b, {
        kind: 'offline_mode',
        method: req.method,
        path: subPath,
        reason: '当前运行处于离线模式，禁止页面/网络自动访问',
      });
      sendJson(res, 403, {
        ok: false,
        code: 'OFFLINE_MODE_ONLY',
        blocked: true,
        message: '当前目标处于离线检查模式（生产或未授权目标），禁止访问网络',
      });
      return true;
    }

    // 5. VERIFIED_DEPLOY MODE — strict host allowlist + policy rule check + redirect validation!
    if (isApiCall) {
      // Check read_only rule allowlist (NOT just HTTP method!)
      if (b.writePolicy === 'read_only') {
        const okRule = matchesReadOnlyRule(b.readOnlyRules, req.method, subPath, urlObj.searchParams);
        if (!okRule) {
          logBlocked(b, {
            kind: 'read_only_policy',
            method: req.method,
            path: subPath + urlObj.search,
            reason: `只读策略拦截未授权操作 ${req.method} ${subPath}`,
          });
          sendJson(res, 403, {
            ok: false,
            code: 'BLOCKED_BY_READ_ONLY_POLICY',
            blocked: true,
            method: req.method,
            path: subPath,
            message: `只读权限拦截未确认操作：${req.method} ${subPath}`,
          }, { 'X-ENGR-Blocked-Reason': 'BLOCKED_BY_READ_ONLY_POLICY' });
          return true;
        }
      }

      if (!b.upstreamOrigin) {
        sendJson(res, 502, { ok: false, code: 'UPSTREAM_NOT_CONFIGURED' });
        return true;
      }

      const upUrl = new URL(subPath + urlObj.search, b.upstreamOrigin);
      if (upUrl.origin!==b.upstreamOrigin || !isHostApproved(upUrl.hostname, b.allowedHosts, b.blockedHosts)) {
        logBlocked(b, {
          kind: 'unapproved_host',
          method: req.method,
          path: upUrl.toString(),
          reason: `拒绝出站到未授权或生产主机：${upUrl.hostname}`,
        });
        sendJson(res, 403, {
          ok: false,
          code: 'BLOCKED_UNAPPROVED_HOST',
          blocked: true,
          host: upUrl.hostname,
        }, { 'X-ENGR-Blocked-Reason': 'BLOCKED_UNAPPROVED_HOST' });
        return true;
      }

      return proxyVerifiedUpstream(req, res, b, upUrl, true);
    }

    if (!isApiCall && !(subPath==='/' || subPath===b.surfacePrefix+'/' || /\.(?:html|css|m?js|svg|ico|png|jpe?g|woff2?|ttf|webp)$/i.test(subPath))) {
      sendJson(res,403,{blocked:true,code:'UNAPPROVED_RESOURCE'}); return true;
    }
    // Static assets in verified_deploy: prefer bound local staticRoot if provided, else proxy upstream static
    if (b.staticRoot && fs.existsSync(path.join(b.staticRoot, 'index.html'))) {
      return serveBoundStatic(req, res, b, subPath);
    }
    if (b.upstreamOrigin) {
      const upUrl = new URL(subPath + urlObj.search, b.upstreamOrigin);
      if(upUrl.origin!==b.upstreamOrigin){sendJson(res,403,{code:'UNAPPROVED_TARGET'});return true;}
      return proxyVerifiedUpstream(req, res, b, upUrl, false);
    }
    sendJson(res, 404, { ok: false, code: 'TARGET_UNAVAILABLE' });
    return true;
  }

  function serveBoundStatic(req, res, b, subPath) {
    const clean = String(subPath || '/').split('?')[0].replace(/^\/+/, '');
    let rel = clean;
    // Strip leading surface prefix if bundled assets reference /admin/assets/...
    const sKey = String(b.surfaceKey || '').replace(/^\/+|\/+$/g, '');
    if (sKey && rel.startsWith(`${sKey}/`)) {
      rel = rel.slice(sKey.length + 1);
    }
    let filePath = path.resolve(b.staticRoot, rel || 'index.html');
    if (!filePath.startsWith(path.resolve(b.staticRoot))) {
      sendJson(res, 403, { ok: false, code: 'PATH_TRAVERSAL_BLOCKED' });
      return true;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const ext = path.extname(filePath);
      if (ext && ext !== '.html') {
        res.writeHead(404);
        res.end('Not Found');
        return true;
      }
      filePath = path.join(b.staticRoot, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const ct = MIME[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': ct,
      'Cache-Control': 'no-store',
      'X-ENGR-Run-Id': b.runId,
      'X-ENGR-Target-Mode': b.targetMode,
      'X-ENGR-Write-Policy': b.writePolicy,
    };

    if (ext === '.html') {
      headers['Content-Security-Policy'] = buildCspHeader();
      const rawHtml = fs.readFileSync(filePath, 'utf8');
      const rewritten = rewriteHtmlForVerifyRun(rawHtml, b.runId, b.surfacePrefix, b.targetMode);
      res.writeHead(200, headers);
      res.end(rewritten);
      return true;
    }

    // Rewrite Vite base path (/admin/assets/...) inside bundled JS & CSS so dynamic ES module chunks load cleanly under /run/<runId>/!
    if (ext === '.js' || ext === '.mjs' || ext === '.css') {
      const runPrefix = `/run/${encodeURIComponent(b.runId)}`;
      const safePrefix = String(b.surfacePrefix || `/${b.surfaceKey || 'admin'}`).replace(/\/+$/, '');
      let txt = fs.readFileSync(filePath, 'utf8');
      if (safePrefix && safePrefix !== '/') {
        const esc = safePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        txt = txt
          .replace(new RegExp(`(["'\`(])${esc}/assets/`, 'g'), `$1${runPrefix}/assets/`)
          .replace(new RegExp(`(["'\`(])${esc}/static/`, 'g'), `$1${runPrefix}/static/`)
          .replace(new RegExp(`(["'\`])${esc}/(["'\`])`, 'g'), `$1${runPrefix}/$2`)
          .replace(new RegExp(`base:"${esc}/"`, 'g'), `base:"${runPrefix}/"`);
      }
      res.writeHead(200, headers);
      res.end(txt);
      return true;
    }

    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
    return true;
  }

  function proxyVerifiedUpstream(req, res, b, upUrl, isApi) {
    const t0 = Date.now();
    b.inFlightCount += 1;
    const isHttps = upUrl.protocol === 'https:';
    const client = isHttps ? https : http;
    const fwdHeaders = { ...req.headers, host: upUrl.host };
    delete fwdHeaders['accept-encoding'];
    delete fwdHeaders.origin;
    delete fwdHeaders.referer;

    let reqBody = '';
    if (isApi && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      req.on('data', (c) => { if (reqBody.length < 8192) reqBody += String(c); });
    }

    const up = client.request({
      hostname: upUrl.hostname,
      port: upUrl.port || (isHttps ? 443 : 80),
      path: upUrl.pathname + upUrl.search,
      method: req.method,
      headers: fwdHeaders,
      timeout: 20000,
    }, (upRes) => {
      // Redirect defense (R4): block any 3xx Location pointing outside allowedHosts!
      if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
        try {
          const locUrl = new URL(upRes.headers.location, upUrl.origin);
          if (locUrl.origin!==b.upstreamOrigin || !isHostApproved(locUrl.hostname, b.allowedHosts, b.blockedHosts)) {
            upRes.resume();
            b.inFlightCount = Math.max(0, b.inFlightCount - 1);
            logBlocked(b, {
              kind: 'redirect',
              method: req.method,
              path: upUrl.pathname,
              target: locUrl.toString(),
              reason: `策略拦截外部重定向：${locUrl.hostname} 不在允许列表`,
            });
            return sendJson(res, 403, {
              ok: false,
              code: 'BLOCKED_REDIRECT',
              blocked: true,
              target: locUrl.toString(),
              message: `拦截未授权重定向目标：${locUrl.hostname}`,
            }, { 'X-ENGR-Blocked-Reason': 'BLOCKED_REDIRECT' });
          }
        } catch {}
      }

      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        b.inFlightCount = Math.max(0, b.inFlightCount - 1);
        b.allowedRequestsCount += 1;
        const buf = Buffer.concat(chunks);
        const ct = String(upRes.headers['content-type'] || '');
        const outHeaders = { ...upRes.headers };
        delete outHeaders['content-length'];
        delete outHeaders['transfer-encoding'];
        delete outHeaders['x-frame-options'];
        outHeaders['X-ENGR-Run-Id'] = b.runId;
        outHeaders['X-ENGR-Target-Mode'] = b.targetMode;

        if (!isApi && /text\/html/i.test(ct)) {
          outHeaders['Content-Security-Policy'] = buildCspHeader();
          const rewritten = rewriteHtmlForVerifyRun(buf.toString('utf8'), b.runId, b.surfacePrefix, b.targetMode);
          res.writeHead(upRes.statusCode || 200, outHeaders);
          res.end(rewritten);
          return;
        }

        if (isApi) {
          const respText = buf.toString('utf8');
          recordTraffic?.({
            projectId: b.projectId,
            surface: b.surfaceKey,
            upstream: `verified-deploy:${upUrl.host}`,
            method: req.method,
            path: upUrl.pathname + upUrl.search,
            status: upRes.statusCode || 200,
            ms: Date.now() - t0,
            preview: respText.slice(0, 260),
            reqBodyPreview: reqBody.slice(0, 400),
            respBodyPreview: respText.slice(0, 600),
          });
        }
        res.writeHead(upRes.statusCode || 200, outHeaders);
        res.end(buf);
      });
    });

    up.on('error', (err) => {
      b.inFlightCount = Math.max(0, b.inFlightCount - 1);
      sendJson(res, 502, { ok: false, code: 'UPSTREAM_ERROR', message: String(err?.message || err) });
    });
    req.pipe(up);
    return true;
  }

  return {
    handleControlRequest,
    handleRunRequest,
    getBinding,
    listActiveBindings,
    isBlockedProdHost,
    isHostApproved,
    matchesReadOnlyRule,
  };
}

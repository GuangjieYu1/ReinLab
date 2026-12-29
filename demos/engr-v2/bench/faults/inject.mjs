// Real HTTP Fault-Injection Reverse Proxy sitting in front of real Gitea Docker.
// Every request hits real Gitea; active fault spec mutates only the exact targeted response/DOM/status
// and records `triggeredCount` so an independent Oracle can reject un-triggered faults as `invalid_sample`.
import http from 'node:http';
import zlib from 'node:zlib';

function decodeBody(buf, encoding = '') {
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch {}
  return buf;
}

/**
 * Create an isolated fault-injection HTTP proxy in front of `upstreamBaseUrl` (e.g. real Gitea on 127.0.0.1:13000).
 */
export async function startFaultInjectionProxy(upstreamBaseUrl) {
  const upstream = new URL(upstreamBaseUrl);
  let activeFault = null; // { id, kind, config }
  let triggeredCount = 0;
  let proxyOrigin = '';

  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    const rawUrl = req.url || '/';
    const fault = activeFault;

    // 1. Pre-upstream faults (auth expiry / env jitter / permission denial / write drop)
    if (fault) {
      if (fault.kind === 'http_401' && matchesPath(rawUrl, fault.pathMatch) && (!fault.method || fault.method === method)) {
        triggeredCount += 1;
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ message: 'Unauthorized: session expired' }));
      }
      if (fault.kind === 'redirect_login' && matchesPath(rawUrl, fault.pathMatch) && method === 'GET') {
        triggeredCount += 1;
        res.writeHead(302, { Location: '/user/login' });
        return res.end();
      }
      if (fault.kind === 'http_502' && matchesPath(rawUrl, fault.pathMatch)) {
        triggeredCount += 1;
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('502 Bad Gateway (injected upstream jitter)');
      }
      if (fault.kind === 'conn_reset' && matchesPath(rawUrl, fault.pathMatch)) {
        triggeredCount += 1;
        req.socket.destroy();
        return;
      }
      if (fault.kind === 'perm_403' && matchesPath(rawUrl, fault.pathMatch) && (!fault.method || fault.method === method)) {
        triggeredCount += 1;
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ message: 'Forbidden: repository collaborator denied' }));
      }
      if (fault.kind === 'drop_write_rollback' && method === 'POST' && matchesPath(rawUrl, fault.pathMatch)) {
        // Simulates a classic real-world persistence bug: server returns 303 redirect to issues list without persisting!
        triggeredCount += 1;
        req.resume();
        res.writeHead(303, { Location: fault.redirectTo || '/benchadmin/reinlab-forge/issues' });
        return res.end();
      }
      if (fault.kind === 'bypass_validation_500' && method === 'POST' && matchesPath(rawUrl, fault.pathMatch)) {
        triggeredCount += 1;
        req.resume();
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<html><head><title>500 Internal Server Error</title></head><body><h1>Internal Server Error</h1><p>Unhandled empty title validation crash</p></body></html>');
      }
    }

    // Forward transparently to real Gitea
    const reqChunks = [];
    req.on('data', (c) => reqChunks.push(c));
    req.on('end', () => {
      const reqBody = Buffer.concat(reqChunks);
      const outHeaders = { ...req.headers };
      outHeaders.host = upstream.host;
      // Avoid upstream compression when we might inspect/mutate HTML or JSON
      outHeaders['accept-encoding'] = 'identity';
      if (outHeaders.origin && proxyOrigin) {
        outHeaders.origin = outHeaders.origin.replace(proxyOrigin, upstream.origin);
      }
      if (outHeaders.referer && proxyOrigin) {
        outHeaders.referer = outHeaders.referer.replace(proxyOrigin, upstream.origin);
      }

      const upReq = http.request({
        hostname: upstream.hostname,
        port: upstream.port || 80,
        path: rawUrl,
        method,
        headers: outHeaders,
      }, (upRes) => {
        const respChunks = [];
        upRes.on('data', (c) => respChunks.push(c));
        upRes.on('end', () => {
          let buf = decodeBody(Buffer.concat(respChunks), upRes.headers['content-encoding']);
          const headers = { ...upRes.headers };
          delete headers['content-encoding'];
          delete headers['content-length'];
          delete headers['transfer-encoding'];

          if (headers.location && proxyOrigin) {
            headers.location = String(headers.location).replace(upstream.origin, proxyOrigin);
          }

          const ct = String(headers['content-type'] || '');
          const isHtml = /text\/html/i.test(ct);
          const isJson = /application\/json/i.test(ct);

          if (isHtml && proxyOrigin) {
            let html = buf.toString('utf8').replaceAll(upstream.origin, proxyOrigin);
            if (fault && matchesPath(rawUrl, fault.pathMatch)) {
              const mutated = applyHtmlFault(html, fault);
              if (mutated.triggered) {
                triggeredCount += 1;
                html = mutated.html;
              }
            }
            buf = Buffer.from(html, 'utf8');
          } else if (isJson && fault && matchesPath(rawUrl, fault.pathMatch)) {
            const mutated = applyJsonFault(buf.toString('utf8'), fault);
            if (mutated.triggered) {
              triggeredCount += 1;
              buf = Buffer.from(mutated.text, 'utf8');
            }
          }

          headers['content-length'] = String(buf.length);
          res.writeHead(upRes.statusCode || 200, headers);
          res.end(buf);
        });
      });

      upReq.on('error', (err) => {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Proxy upstream error: ${err.message}`);
      });
      if (reqBody.length) upReq.write(reqBody);
      upReq.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  proxyOrigin = `http://127.0.0.1:${port}`;

  return {
    baseUrl: proxyOrigin,
    port,
    setFault(faultSpec) {
      activeFault = faultSpec || null;
      triggeredCount = 0;
    },
    clearFault() {
      activeFault = null;
      triggeredCount = 0;
    },
    getTriggeredCount: () => triggeredCount,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function matchesPath(rawUrl, pathMatch) {
  if (!pathMatch) return true;
  if (pathMatch instanceof RegExp) return pathMatch.test(rawUrl);
  return String(rawUrl).includes(String(pathMatch));
}

function applyHtmlFault(html, fault) {
  if (fault.kind === 'ui_corrupt_status_badge') {
    // Corrupt real Gitea issue "Open" state badge into "Closed" on an open issue
    if (/>Open</.test(html)) {
      return { triggered: true, html: html.replace(/>Open</g, '>Closed<') };
    }
    if (/ui green label/i.test(html)) {
      return { triggered: true, html: html.replace(/Open/g, 'Closed') };
    }
    return { triggered: false, html };
  }
  if (fault.kind === 'ui_break_submit_button') {
    // Inject a broken JS click handler preventing submit & throwing a console error
    const script = `<script>document.addEventListener('click',function(e){var b=e.target&&e.target.closest('button.primary.button,button[type="submit"]');if(b){e.preventDefault();e.stopImmediatePropagation();console.error('TypeError: Cannot submit form (injected UI defect)');}},true);</script>`;
    if (html.includes('</body>')) {
      return { triggered: true, html: html.replace('</body>', `${script}</body>`) };
    }
    return { triggered: false, html };
  }
  if (fault.kind === 'state_closed_still_open') {
    // After closing an issue, corrupt the real .issue-state-label badge back to Open
    if (/issue-state-label[\s\S]{0,240}Closed/i.test(html)) {
      return {
        triggered: true,
        html: html.replace(/(issue-state-label[\s\S]{0,240})Closed/i, '$1Open'),
      };
    }
    return { triggered: false, html };
  }
  if (fault.kind === 'selector_rename_non_biz') {
    // Non-business UI markup refactor: rename button class `new-label` -> `create-tag-btn` (page still healthy & working)
    if (html.includes('new-label')) {
      return { triggered: true, html: html.replaceAll('new-label', 'create-tag-btn') };
    }
    return { triggered: false, html };
  }
  return { triggered: false, html };
}

function applyJsonFault(text, fault) {
  let obj;
  try { obj = JSON.parse(text); } catch { return { triggered: false, text }; }
  if (fault.kind === 'api_tamper_list_count') {
    // Truncate real Gitea issues API list so count mismatches seeded records
    if (Array.isArray(obj) && obj.length > 0) {
      return { triggered: true, text: JSON.stringify([]) };
    }
    return { triggered: false, text };
  }
  if (fault.kind === 'api_corrupt_detail_field') {
    // Corrupt real Gitea issue detail JSON title/state
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.title) {
      return { triggered: true, text: JSON.stringify({ ...obj, title: 'CORRUPTED_TITLE_PAYLOAD', state: 'invalid_state' }) };
    }
    return { triggered: false, text };
  }
  return { triggered: false, text };
}

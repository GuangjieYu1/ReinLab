#!/usr/bin/env node
// Simulated Remote Test Server for ReinLab ENGR Benchmark (port 4399).
// Dynamically serves the auto-deployed `main` branches from BENCH_DEPLOY!
// - GET /admin/            -> bench-deployed/bench-admin-web/dist/index.html
// - GET /admin/api/activities?keyword=... -> live-imported bench-deployed/bench-bff-api/src/activities.js
// - GET /mall/             -> bench-deployed/bench-mall-h5/src/index.html

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEPLOY_DIR = path.resolve(HERE, '../.data/bench-deployed');
const PORT = Number(process.env.BENCH_TEST_SERVER_PORT || 4399);

async function loadActivitiesFn() {
  const f = path.join(DEPLOY_DIR, 'bench-bff-api', 'src', 'activities.js');
  const mtime = fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0;
  const mod = await import(`${pathToFileURL(f).href}?v=${mtime}`);
  return mod.listActivities;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const p = u.pathname;
  try {
    if (p === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, port: PORT }));
    }
    if (p === '/admin/api/activities' || p === '/api/activities') {
      const listActivities = await loadActivitiesFn();
      const query = Object.fromEntries(u.searchParams.entries());
      const data = listActivities(query);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(data));
    }
    if (p === '/admin' || p === '/admin/' || p.startsWith('/admin/')) {
      const distHtml = path.join(DEPLOY_DIR, 'bench-admin-web', 'dist', 'index.html');
      const html = fs.existsSync(distHtml)
        ? fs.readFileSync(distHtml, 'utf8')
        : '<h1>bench-admin-web not built</h1>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (p === '/mall' || p === '/mall/' || p.startsWith('/mall/')) {
      const mallHtml = path.join(DEPLOY_DIR, 'bench-mall-h5', 'src', 'index.html');
      const html = fs.existsSync(mallHtml) ? fs.readFileSync(mallHtml, 'utf8') : '<h1>bench-mall-h5</h1>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[BENCH TEST SERVER] ready at http://127.0.0.1:${PORT} (deployRoot=${DEPLOY_DIR})`);
});

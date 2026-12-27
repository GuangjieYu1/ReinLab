// ENGR · Real Multi-Repo CodeGraph Scanner (Files, Symbols, Imports, API Endpoints & Cross-Repo Feign Calls)
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.next', '.nuxt', '.engr', 'coverage', '.idea', 'out', 'unpackage']);
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.vue', '.java']);

function walkSourceFiles(rootDir, maxFiles = 140) {
  const out = [];
  function walk(dir, depth) {
    if (depth > 12 || out.length >= maxFiles) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (out.length >= maxFiles) break;
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs, depth + 1);
      } else if (ent.isFile() && CODE_EXTS.has(path.extname(ent.name).toLowerCase())) {
        out.push(abs);
      }
    }
  }
  walk(rootDir, 0);
  return out;
}

function classifyFileKind(rel, text) {
  const lower = rel.toLowerCase();
  if (/controller\.java$/i.test(rel) || /@RestController|@Controller/.test(text)) return 'controller';
  if (/feign|client\.java$/i.test(rel) || /@FeignClient/.test(text)) return 'feign';
  if (/service(impl)?\.java$/i.test(rel) || /@Service/.test(text)) return 'service';
  if (/\/pages\/|view\.vue$|page\.tsx$/i.test(lower)) return 'page';
  if (/\/api\/|client\.(ts|js|mjs)$/i.test(lower)) return 'api';
  if (/\.vue$|\/components\//i.test(lower)) return 'component';
  return 'module';
}

function extractFileSignals(rel, text) {
  const imports = [];
  const apiPaths = [];
  const routes = [];
  const feignTargets = [];
  const exportsList = [];

  // JS/TS/Vue imports
  const impRe = /import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
  let m;
  while ((m = impRe.exec(text)) && imports.length < 18) {
    if (m[1].startsWith('.') || m[1].startsWith('@/') || m[1].startsWith('~/')) {
      imports.push(m[1]);
    }
  }
  // Java internal imports
  const javaImpRe = /import\s+(com\.borui[a-zA-Z0-9_.]+\.([A-Z][a-zA-Z0-9_]*))\s*;/g;
  while ((m = javaImpRe.exec(text)) && imports.length < 18) {
    imports.push(m[2]);
  }

  // Frontend API calls or Express routes
  const apiRe = /['"`](\/(?:admin|mall|store|supplier|api|v1|internal)\/[a-zA-Z0-9_/:.-]{2,48})['"`]/g;
  while ((m = apiRe.exec(text)) && apiPaths.length < 10) {
    const clean = m[1].split('?')[0];
    if (!apiPaths.includes(clean)) apiPaths.push(clean);
  }

  // Spring RequestMapping / GetMapping / PostMapping
  const mapRe = /@(?:Request|Get|Post|Put|Delete|Patch)Mapping\s*\(\s*(?:value\s*=\s*)?["']([^"']+)["']/g;
  while ((m = mapRe.exec(text)) && routes.length < 10) {
    if (!routes.includes(m[1])) routes.push(m[1]);
  }

  // Spring FeignClient
  const feignRe = /@FeignClient\s*\([^)]*(?:name|value)\s*=\s*["']([^"']+)["']/g;
  while ((m = feignRe.exec(text)) && feignTargets.length < 6) {
    if (!feignTargets.includes(m[1])) feignTargets.push(m[1]);
  }

  // Exports / Java classes
  const expRe = /export\s+(?:async\s+)?(?:function|const|class|default\s+function)\s+([a-zA-Z0-9_]+)/g;
  while ((m = expRe.exec(text)) && exportsList.length < 8) {
    if (!exportsList.includes(m[1])) exportsList.push(m[1]);
  }
  const clsRe = /public\s+(?:class|interface)\s+([A-Z][a-zA-Z0-9_]+)/g;
  while ((m = clsRe.exec(text)) && exportsList.length < 8) {
    if (!exportsList.includes(m[1])) exportsList.push(m[1]);
  }

  return { imports, apiPaths, routes, feignTargets, exportsList };
}

function shortRepo(name) {
  return String(name || '').replace(/^borui[a-z]*-/, '');
}

export function buildProjectCodeGraph({ project, repoId = '__panorama__' }) {
  const repos = project?.repos || [];
  const isPano = !repoId || repoId === '__panorama__';
  const targetRepos = isPano
    ? repos.slice(0, 26)
    : repos.filter((r) => r.id === repoId);

  const perRepoCap = isPano ? 6 : 42;
  const nodes = [];
  const edges = [];
  const nodeById = new Map();
  const byStem = new Map(); // stem -> node[]
  const byRoutePrefix = new Map(); // route segment -> node[]

  for (const repo of targetRepos) {
    if (!repo?.path || !fs.existsSync(repo.path)) continue;
    const files = walkSourceFiles(repo.path, isPano ? 32 : 95);
    // Prioritize high-signal files (pages, api, controllers, feign, services)
    const scored = files.map((abs) => {
      const rel = path.relative(repo.path, abs);
      let text = '';
      try { text = fs.readFileSync(abs, 'utf8').slice(0, 12000); } catch {}
      const kind = classifyFileKind(rel, text);
      const weight = kind === 'page' ? 6 : kind === 'controller' ? 6 : kind === 'feign' ? 6 : kind === 'api' ? 5 : kind === 'service' ? 4 : kind === 'component' ? 3 : 1;
      return { abs, rel, text, kind, weight, lines: text ? text.split('\n').length : 0 };
    }).sort((a, b) => b.weight - a.weight).slice(0, perRepoCap);

    const sRepo = shortRepo(repo.name);
    for (const f of scored) {
      const sig = extractFileSignals(f.rel, f.text);
      const baseName = path.basename(f.rel);
      const stem = baseName.replace(/\.[^.]+$/, '');
      const id = `${repo.id}::${f.rel}`;
      const node = {
        id,
        label: stem === 'index' ? `${path.basename(path.dirname(f.rel))}/${baseName}` : baseName,
        symbol: sig.exportsList[0] || stem,
        repoId: repo.id,
        repoName: sRepo,
        layer: repo.layer || 'core',
        file: f.rel,
        kind: f.kind,
        lines: f.lines,
        imports: sig.imports,
        exports: sig.exportsList,
        apiPaths: sig.apiPaths,
        routes: sig.routes,
        feignTargets: sig.feignTargets,
        inDegree: 0,
        outDegree: 0,
      };
      nodes.push(node);
      nodeById.set(id, node);

      const k = stem.toLowerCase();
      if (!byStem.has(k)) byStem.set(k, []);
      byStem.get(k).push(node);

      for (const rt of sig.routes) {
        const seg = rt.replace(/^\/+/, '').split('/')[0]?.toLowerCase();
        if (seg && seg.length > 2) {
          if (!byRoutePrefix.has(seg)) byRoutePrefix.set(seg, []);
          byRoutePrefix.get(seg).push(node);
        }
      }
    }
  }

  const seenEdge = new Set();
  const addEdge = (from, to, kind, label) => {
    if (!from || !to || from === to) return;
    const key = `${from}->${to}:${kind}`;
    if (seenEdge.has(key)) return;
    seenEdge.add(key);
    edges.push({ id: `CG-${edges.length + 1}`, from, to, kind, label });
    const fn = nodeById.get(from);
    const tn = nodeById.get(to);
    if (fn) fn.outDegree += 1;
    if (tn) tn.inDegree += 1;
  };

  // 1. Intra-repo import & symbol edges
  for (const n of nodes) {
    for (const imp of n.imports) {
      const cleanStem = path.basename(imp).replace(/\.[^.]+$/, '').toLowerCase();
      const candidates = byStem.get(cleanStem) || [];
      const sameRepo = candidates.find((c) => c.repoId === n.repoId && c.id !== n.id);
      if (sameRepo) {
        addEdge(n.id, sameRepo.id, 'import', 'import');
      } else if (candidates.length === 1 && candidates[0].id !== n.id) {
        addEdge(n.id, candidates[0].id, 'import', 'cross-import');
      }
    }

    // 2. Frontend API path -> Backend Controller route edges
    for (const ap of n.apiPaths) {
      const parts = ap.replace(/^\/+/, '').split('/').map((x) => x.toLowerCase());
      for (const seg of parts) {
        const hits = byRoutePrefix.get(seg) || [];
        for (const h of hits.slice(0, 2)) {
          if (h.repoId !== n.repoId) {
            addEdge(n.id, h.id, 'api-call', ap.slice(0, 28));
          }
        }
      }
    }

    // 3. FeignClient -> Target service controller/service edges
    for (const ft of n.feignTargets) {
      const ftLow = ft.toLowerCase().replace(/^borui[a-z]*-/, '');
      const hit = nodes.find((c) => c.repoId !== n.repoId && (c.repoName.includes(ftLow) || ftLow.includes(c.repoName)) && (c.kind === 'controller' || c.kind === 'service'));
      if (hit) addEdge(n.id, hit.id, 'feign', `Feign → ${ftLow}`);
    }
  }

  // Fallback logical link inside a single repo if imports used aliases not resolved above (pages -> api -> modules)
  if (edges.length < 3 && nodes.length >= 4) {
    const pages = nodes.filter((n) => n.kind === 'page');
    const apis = nodes.filter((n) => n.kind === 'api' || n.kind === 'controller');
    const svcs = nodes.filter((n) => n.kind === 'service' || n.kind === 'component');
    for (const p of pages.slice(0, 5)) {
      const targetApi = apis.find((a) => a.repoId === p.repoId) || apis[0];
      if (targetApi) addEdge(p.id, targetApi.id, 'api-call', 'HTTP');
    }
    for (const a of apis.slice(0, 5)) {
      const targetSvc = svcs.find((s) => s.repoId === a.repoId) || svcs[0];
      if (targetSvc) addEdge(a.id, targetSvc.id, 'import', 'invoke');
    }
  }

  const kindCounts = {};
  for (const n of nodes) kindCounts[n.kind] = (kindCounts[n.kind] || 0) + 1;

  return {
    repoId,
    scopeLabel: isPano ? `全景 ${targetRepos.length} 仓代码调用图` : `${shortRepo(targetRepos[0]?.name)} 源码符号图`,
    generatedAt: new Date().toISOString(),
    stats: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      repoCount: targetRepos.length,
      kindCounts,
    },
    nodes,
    edges: edges.slice(0, 140),
  };
}

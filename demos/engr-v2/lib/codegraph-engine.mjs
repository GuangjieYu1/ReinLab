// ENGR · Real Multi-Repo CodeGraph Scanner (Files, Symbols, Imports, API Endpoints & Cross-Repo Feign Calls)
// Supports both `mode: 'interactive'` (UI panorama cap) and `mode: 'benchmark'` (full git ls-files Python/TS/Go/Java indexing + 1-2 hop dependency expansion).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.next', '.nuxt', '.engr', 'coverage', '.idea', 'out', 'unpackage', '__pycache__', '.venv', 'venv', 'vendor']);
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.vue', '.java', '.py', '.go']);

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

// ── Benchmark Mode: Full-Repo Multi-Language CodeGraph Indexer & 1-2 Hop Dependency Localizer ──
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|fixtures?|testdata|benchmarks?)(?:\/|$)|(?:_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?|test_[^/]+\.py|[^/]+_test\.py)$/i;
const DOC_DEMO_RE = /(?:^|\/)(?:docs?|examples?|demos?|website|storybook|scripts?|samples?)(?:\/|$)/i;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'should', 'would', 'could', 'have', 'been',
  'into', 'does', 'not', 'are', 'was', 'were', 'has', 'had', 'but', 'can', 'will', 'all', 'any', 'use', 'using',
  'error', 'issue', 'bug', 'fix', 'return', 'returns', 'value', 'type', 'file', 'line', 'code', 'function',
  'class', 'method', 'module', 'import', 'true', 'false', 'none', 'null', 'self', 'def', 'var', 'let', 'const',
]);

function listRepoSourceFiles(repoPath, maxFiles = 2500) {
  let rels = [];
  try {
    const out = execFileSync('git', ['ls-files'], { cwd: repoPath, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    rels = out.split(/\r?\n/).filter(Boolean);
  } catch {
    rels = walkSourceFiles(repoPath, maxFiles).map((abs) => path.relative(repoPath, abs));
  }
  return rels
    .filter((rel) => {
      const ext = path.extname(rel).toLowerCase();
      if (!CODE_EXTS.has(ext)) return false;
      const parts = rel.split('/');
      if (parts.some((p) => SKIP_DIRS.has(p))) return false;
      return true;
    })
    .slice(0, maxFiles);
}

function extractMultiLangDepsAndSymbols(rel, text) {
  const ext = path.extname(rel).toLowerCase();
  const imports = [];
  const symbols = [];
  let m;

  if (ext === '.py') {
    const pyFrom = /^\s*from\s+([.a-zA-Z0-9_]+)\s+import\s+([^\n#]+)/gm;
    while ((m = pyFrom.exec(text))) {
      imports.push(m[1]);
      for (const s of m[2].split(',')) {
        const tok = s.trim().split(/\s+as\s+/)[0].trim();
        if (tok && tok !== '*') imports.push(`${m[1]}.${tok}`);
      }
    }
    const pyImp = /^\s*import\s+([a-zA-Z0-9_.,\s]+)/gm;
    while ((m = pyImp.exec(text))) {
      for (const s of m[1].split(',')) {
        const tok = s.trim().split(/\s+as\s+/)[0].trim();
        if (tok) imports.push(tok);
      }
    }
    const pySym = /^\s*(?:async\s+)?(?:def|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)/gm;
    while ((m = pySym.exec(text)) && symbols.length < 40) symbols.push(m[1]);
  } else if (ext === '.go') {
    const goSingle = /^\s*import\s+(?:[a-zA-Z0-9_.]+\s+)?"([^"]+)"/gm;
    while ((m = goSingle.exec(text))) imports.push(m[1]);
    const goBlock = /import\s*\(([\s\S]*?)\)/gm;
    while ((m = goBlock.exec(text))) {
      const inner = /"([^"]+)"/g;
      let im;
      while ((im = inner.exec(m[1]))) imports.push(im[1]);
    }
    const goSym = /^\s*(?:func\s+(?:\([^)]+\)\s*)?|type\s+)([A-Za-z_][A-Za-z0-9_]*)/gm;
    while ((m = goSym.exec(text)) && symbols.length < 40) symbols.push(m[1]);
  } else if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs') {
    const tsImp = /(?:import|export)\s+(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = tsImp.exec(text))) imports.push(m[1] || m[2]);
    const tsSym = /(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    while ((m = tsSym.exec(text)) && symbols.length < 40) symbols.push(m[1]);
  } else if (ext === '.java') {
    const jImp = /^\s*import\s+([a-zA-Z0-9_.]+)\s*;/gm;
    while ((m = jImp.exec(text))) imports.push(m[1]);
    const jSym = /\b(?:class|interface|enum)\s+([A-Z][A-Za-z0-9_]*)/g;
    while ((m = jSym.exec(text)) && symbols.length < 40) symbols.push(m[1]);
  }

  return { imports: [...new Set(imports)], symbols: [...new Set(symbols)] };
}

function tokenizeIssue(issueText) {
  const raw = String(issueText || '');
  // Extract explicit file paths, backticked symbols, dotted identifiers, and normal words
  const pathHints = [];
  const pathRe = /\b([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.(?:py|go|ts|tsx|js|jsx|java))\b/g;
  let m;
  while ((m = pathRe.exec(raw))) pathHints.push(m[1].toLowerCase());

  const backticks = [];
  const btRe = /`([^`\n]{2,80})`/g;
  while ((m = btRe.exec(raw))) {
    for (const part of m[1].split(/[^a-zA-Z0-9_./-]+/)) {
      if (part.length >= 2) backticks.push(part.toLowerCase());
    }
  }

  const words = raw
    .replace(/[^a-zA-Z0-9_./-]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));

  // Split snake_case and camelCase identifiers as sub-tokens
  const expanded = new Map(); // token -> weight
  const bump = (tok, w) => {
    if (!tok || tok.length < 3 || STOP_WORDS.has(tok)) return;
    expanded.set(tok, Math.max(expanded.get(tok) || 0, w));
  };
  for (const p of pathHints) bump(p, 14);
  for (const b of backticks) {
    bump(b, 8);
    for (const sub of b.split(/[._/-]+/)) bump(sub, 4);
  }
  for (const w of words) {
    bump(w, 2.5);
    for (const sub of w.split(/[._/-]+/)) bump(sub, 1.5);
  }
  return { pathHints, tokens: expanded };
}

export function indexRepoForBenchmark(repoPath, { maxFiles = 2500 } = {}) {
  const rels = listRepoSourceFiles(repoPath, maxFiles);
  const files = new Map(); // rel -> { rel, isTest, stem, dir, symbols, imports, textSample }
  const byStem = new Map();
  const byDir = new Map();
  const byPyMod = new Map();

  for (const rel of rels) {
    const abs = path.join(repoPath, rel);
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8').slice(0, 32000); } catch { continue; }
    const { imports, symbols } = extractMultiLangDepsAndSymbols(rel, text);
    const stem = path.basename(rel).replace(/\.[^.]+$/, '').toLowerCase();
    const dir = path.dirname(rel);
    const isTest = TEST_FILE_RE.test(rel);
    const rec = { rel, isTest, stem, dir, symbols, imports, textLower: text.toLowerCase() };
    files.set(rel, rec);

    if (!byStem.has(stem)) byStem.set(stem, []);
    byStem.get(stem).push(rel);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(rel);
    if (rel.endsWith('.py')) {
      const mod = rel.replace(/\.py$/, '').replace(/\/__init__$/, '').replace(/\//g, '.').toLowerCase();
      byPyMod.set(mod, rel);
    }
  }

  // Build bidirectional dependency adjacency list
  const outgoing = new Map(); // rel -> Set<rel>
  const incoming = new Map(); // rel -> Set<rel>
  const addLink = (from, to) => {
    if (!from || !to || from === to) return;
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    if (!incoming.has(to)) incoming.set(to, new Set());
    outgoing.get(from).add(to);
    incoming.get(to).add(from);
  };

  for (const [rel, rec] of files.entries()) {
    for (const imp of rec.imports) {
      if (imp.startsWith('.')) {
        // Relative JS/TS or Python import
        if (rel.endsWith('.py')) {
          const dots = imp.match(/^\.+/)?.[0].length || 1;
          let baseDir = rec.dir;
          for (let i = 1; i < dots; i += 1) baseDir = path.dirname(baseDir);
          const rest = imp.replace(/^\.+/, '').replace(/\./g, '/');
          const cands = [
            path.posix.normalize(`${baseDir}/${rest}.py`),
            path.posix.normalize(`${baseDir}/${rest}/__init__.py`),
          ];
          for (const c of cands) if (files.has(c)) addLink(rel, c);
        } else {
          const base = path.posix.normalize(path.posix.join(rec.dir, imp));
          for (const ext of ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.js']) {
            const c = `${base}${ext}`;
            if (files.has(c)) addLink(rel, c);
          }
        }
      } else {
        const lowerImp = imp.toLowerCase();
        if (byPyMod.has(lowerImp)) {
          addLink(rel, byPyMod.get(lowerImp));
        } else {
          // Go / Java / Python package suffix match
          const parts = lowerImp.split(/[/.]/).filter(Boolean);
          const tail = parts[parts.length - 1];
          const tail2 = parts.slice(-2).join('/');
          for (const cand of (byStem.get(tail) || []).slice(0, 4)) {
            if (!tail2 || cand.toLowerCase().includes(tail2)) addLink(rel, cand);
          }
          if (rel.endsWith('.go')) {
            for (const [dir, dFiles] of byDir.entries()) {
              if (dir !== '.' && lowerImp.endsWith(`/${dir.toLowerCase()}`)) {
                for (const df of dFiles.slice(0, 4)) addLink(rel, df);
              }
            }
          }
        }
      }
    }
  }

  return { files, outgoing, incoming, byDir };
}

/**
 * Localize candidate production files for an issue.
 * - variant === 'baseline': lexical filename + symbol + body token matching only.
 * - variant === 'engr': lexical seed + 1-2 hop bidirectional CodeGraph dependency expansion.
 */
export function localizeFilesWithCodeGraph({
  repoPath,
  issueText,
  variant = 'engr',
  topK = 10,
  includeTests = false,
} = {}) {
  const index = indexRepoForBenchmark(repoPath);
  const { pathHints, tokens } = tokenizeIssue(issueText);

  // Compute document frequency (IDF) across repo files so rare symbols like `separability_matrix` or `__slots__`
  // dominate over ubiquitous tokens that appear in hub files like `core.py` or `__init__.py`.
  const nonTestFiles = [...index.files.entries()].filter(([, rec]) => includeTests || !rec.isTest);
  const docCount = Math.max(1, nonTestFiles.length);
  const df = new Map();
  for (const [tok] of tokens.entries()) {
    let c = 0;
    for (const [, rec] of nonTestFiles) {
      if (rec.textLower.includes(tok)) c += 1;
    }
    df.set(tok, c);
  }

  const lexicalScores = new Map();
  for (const [rel, rec] of nonTestFiles) {
    let score = 0;
    const relLow = rel.toLowerCase();
    const stemLow = rec.stem;
    for (const ph of pathHints) {
      if (relLow === ph || relLow.endsWith(`/${ph}`) || relLow.includes(ph)) score += 60;
    }
    const symLow = rec.symbols.map((s) => s.toLowerCase());
    for (const [tok, weight] of tokens.entries()) {
      const freq = df.get(tok) || 0;
      if (freq === 0) continue;
      const idf = Math.log(1 + docCount / (1 + freq));
      if (stemLow === tok) score += weight * idf * 5.0;
      else if (relLow.includes(tok)) score += weight * idf * 2.5;
      if (symLow.some((s) => s === tok)) score += weight * idf * 5.5;
      else if (symLow.some((s) => s.includes(tok))) score += weight * idf * 2.2;
      if (rec.textLower.includes(tok)) score += weight * idf * 1.0;
    }
    // Slight damping on mega __init__.py barrel files unless explicitly mentioned
    if (relLow.endsWith('/__init__.py') && !pathHints.some((p) => p.endsWith('__init__.py'))) {
      score *= 0.45;
    }
    // General-purpose damping on documentation, demo, example, and build-script directories
    // so monorepo docs/examples never outrank real production source modules unless explicitly named
    if (DOC_DEMO_RE.test(relLow) && !pathHints.some((p) => relLow.includes(p))) {
      score *= 0.2;
    }
    if (score > 0) lexicalScores.set(rel, score);
  }

  const finalScores = new Map(lexicalScores);
  if (variant === 'engr') {
    const seeds = [...lexicalScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);
    // Hub-damped 1-hop & 2-hop bidirectional dependency propagation (prioritizes direct imports/superclasses like `_print_helpers.py` from `basic.py`)
    for (const [seedRel, seedScore] of seeds) {
      const out1 = index.outgoing.get(seedRel) || new Set();
      const in1 = index.incoming.get(seedRel) || new Set();
      for (const n1 of out1) {
        const rec1 = index.files.get(n1);
        if (!rec1 || (!includeTests && rec1.isTest)) continue;
        const hubDamp = 1 / Math.sqrt(1 + (index.incoming.get(n1)?.size || 0));
        finalScores.set(n1, (finalScores.get(n1) || 0) + seedScore * 0.42 * hubDamp);
      }
      for (const n1 of in1) {
        const rec1 = index.files.get(n1);
        if (!rec1 || (!includeTests && rec1.isTest)) continue;
        const hubDamp = 1 / Math.sqrt(1 + (index.outgoing.get(n1)?.size || 0));
        finalScores.set(n1, (finalScores.get(n1) || 0) + seedScore * 0.16 * hubDamp);
      }
      const hop1 = new Set([...out1, ...in1]);
      for (const n1 of hop1) {
        for (const n2 of (index.outgoing.get(n1) || [])) {
          if (n2 === seedRel || hop1.has(n2)) continue;
          const rec2 = index.files.get(n2);
          if (!rec2 || (!includeTests && rec2.isTest)) continue;
          const hubDamp = 1 / Math.sqrt(1 + (index.incoming.get(n2)?.size || 0));
          finalScores.set(n2, (finalScores.get(n2) || 0) + seedScore * 0.10 * hubDamp);
        }
      }
    }
  }

  const ranked = [...finalScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .map(([file, score]) => {
      const rec = index.files.get(file);
      return {
        file,
        score: Math.round(score * 100) / 100,
        symbols: (rec?.symbols || []).slice(0, 10),
        outDeps: [...(index.outgoing.get(file) || [])].slice(0, 6),
        inDeps: [...(index.incoming.get(file) || [])].slice(0, 6),
      };
    });

  return {
    variant,
    indexedFileCount: index.files.size,
    topFiles: ranked.map((r) => r.file),
    ranked,
  };
}

/**
 * General-purpose discovery of existing repository test files related to a set of modified production files.
 * Works across Python, Go, TypeScript, JavaScript, and Java without any repo-specific hardcoding.
 */
export function findRelatedExistingTests({ repoPath, modifiedFiles = [], limit = 6 } = {}) {
  const mods = (modifiedFiles || []).filter(Boolean);
  if (!mods.length) return [];
  const allFiles = listRepoSourceFiles(repoPath, 4000);
  const testFiles = allFiles.filter((f) => TEST_FILE_RE.test(f));
  if (!testFiles.length) return [];

  const modStems = new Set(mods.map((f) => path.basename(f).replace(/\.[^.]+$/, '').toLowerCase()).filter((s) => s.length >= 3 && s !== 'index' && s !== '__init__' && s !== 'base' && s !== 'utils'));
  const modDirs = new Set(mods.map((f) => path.dirname(f).toLowerCase()));
  const modDirLasts = new Set([...modDirs].map((d) => path.basename(d)).filter((s) => s && s !== '.' && s !== 'src' && s !== 'core'));

  const scored = [];
  for (const tf of testFiles) {
    const tfLow = tf.toLowerCase();
    const tfStem = path.basename(tfLow).replace(/\.[^.]+$/, '');
    const tfDir = path.dirname(tfLow);
    let score = 0;
    // Direct same-package Go/JS/TS colocated test (e.g. foo.go -> foo_test.go)
    if (modDirs.has(tfDir)) score += 12;
    for (const st of modStems) {
      if (tfStem === `test_${st}` || tfStem === `${st}_test` || tfStem === `${st}.test` || tfStem === `${st}.spec` || tfStem === `${st}.tests`) {
        score += 20;
      } else if (tfStem.includes(st)) {
        score += 10;
      } else if (tfLow.includes(st)) {
        score += 4;
      }
    }
    for (const dl of modDirLasts) {
      if (tfLow.includes(`/${dl}/`) || tfStem.includes(dl)) score += 5;
    }
    if (score > 0) scored.push({ file: tf, score });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, limit)
    .map((x) => x.file);
}

/**
 * General-purpose CodeGraph 1-hop impact & sibling file detector for adversarial review.
 * Surfaces untouched callers, callees, and same-directory siblings so the reviewer catches half-finished multi-file changes.
 */
export function findImpactSiblings({ repoPath, modifiedFiles = [], limit = 10 } = {}) {
  const mods = (modifiedFiles || []).filter(Boolean);
  if (!mods.length) return [];
  const modSet = new Set(mods);
  const index = indexRepoForBenchmark(repoPath);
  const candidates = new Map(); // rel -> { file, relations: Set<string>, symbols: string[] }

  const addCand = (rel, relation) => {
    if (!rel || modSet.has(rel)) return;
    const rec = index.files.get(rel);
    if (!rec || rec.isTest) return;
    if (!candidates.has(rel)) {
      candidates.set(rel, { file: rel, relations: new Set(), symbols: (rec.symbols || []).slice(0, 8), score: 0 });
    }
    const c = candidates.get(rel);
    c.relations.add(relation);
    c.score += relation === 'caller' ? 4 : relation === 'callee' ? 3 : 2;
  };

  for (const m of mods) {
    for (const inc of (index.incoming.get(m) || [])) addCand(inc, 'caller');
    for (const out of (index.outgoing.get(m) || [])) addCand(out, 'callee');
    const dir = path.dirname(m);
    for (const sib of (index.byDir.get(dir) || []).slice(0, 12)) addCand(sib, 'sibling');
  }

  return [...candidates.values()]
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, limit)
    .map((c) => ({
      file: c.file,
      relations: [...c.relations],
      symbols: c.symbols,
    }));
}

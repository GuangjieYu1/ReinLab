// ENGR v2 · Real Local Multi-Repo Git / Worktree / Archify / scope.json / UnitTest Engine
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.vite', '.turbo',
  '.cache', '.data', '.venv', 'venv', '__pycache__', 'target', 'coverage',
  '.pnpm-store', 'ios', 'android', '.artifacts', 'previews', 'evidence', '.engr',
]);

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs',
  '.java', '.kt', '.swift', '.sql', '.vue', '.svelte', '.css', '.html', '.json', '.md',
  '.xml', '.yml', '.yaml', '.properties', '.wxml', '.wxss',
]);

export function runGit(cwd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

export async function inspectRepo(repoPath) {
  const abs = path.resolve(repoPath);
  if (!fs.existsSync(abs)) {
    return { valid: false, error: `路径不存在：${abs}`, path: abs };
  }
  const st = await fsp.stat(abs);
  if (!st.isDirectory()) {
    return { valid: false, error: `不是目录：${abs}`, path: abs };
  }
  const top = await runGit(abs, ['rev-parse', '--show-toplevel']);
  const isGit = top.ok;
  let branch = 'main';
  let headSha = 'unborn';
  let dirtyCount = 0;
  let recentCommits = [];
  let branches = [];
  if (isGit) {
    const b = await runGit(abs, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (b.ok && b.stdout.trim()) branch = b.stdout.trim();
    const h = await runGit(abs, ['rev-parse', '--short', 'HEAD']);
    if (h.ok && h.stdout.trim()) headSha = h.stdout.trim();
    const s = await runGit(abs, ['status', '--porcelain']);
    if (s.ok) dirtyCount = s.stdout.split('\n').filter(Boolean).length;
    const log = await runGit(abs, ['log', '-n', '10', '--pretty=format:%h|%s|%an|%ar']);
    if (log.ok) {
      recentCommits = log.stdout.split('\n').filter(Boolean).map((line) => {
        const [sha, subject, author, rel] = line.split('|');
        return { sha, subject, author, rel };
      });
    }
    const br = await runGit(abs, ['branch', '--format=%(refname:short)']);
    if (br.ok) branches = br.stdout.split('\n').filter(Boolean);
  }
  return {
    valid: true,
    isGit,
    path: abs,
    name: path.basename(abs),
    branch,
    headSha,
    dirtyCount,
    recentCommits,
    branches,
  };
}

function classifyLayer(relPath) {
  const p = relPath.toLowerCase();
  if (/(^|\/)(db|database|sql|schema|migration|prisma|drizzle|ledger|store|storage|infra|docker|k8s|postgres|redis|model)/.test(p)) {
    return 'data';
  }
  if (/(^|\/)(api|route|routes|controller|gateway|server|http|graphql|rpc|mcp|webhook|middleware|endpoint)/.test(p)) {
    return 'api';
  }
  if (/(^|\/)(ui|web|app|page|pages|view|views|component|components|frontend|client|style|styles|public|screen|widget|demo|demos)/.test(p)) {
    return 'ui';
  }
  return 'core';
}

const LAYER_META = {
  ui: { id: 'ui', label: '交互与视图层', en: 'SURFACE / UI', order: 0 },
  api: { id: 'api', label: '接口与网关层', en: 'GATEWAY / API', order: 1 },
  core: { id: 'core', label: '核心域与编排', en: 'DOMAIN / CORE', order: 2 },
  data: { id: 'data', label: '数据与基础设施', en: 'DATA / INFRA', order: 3 },
};

export async function walkRepoFiles(root, maxFiles = 320) {
  const results = [];
  async function walk(dir, depth) {
    if (depth > 5 || results.length >= maxFiles) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
      if (IGNORE_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!CODE_EXTS.has(ext)) continue;
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch {}
        results.push({ rel, full, ext, size });
      }
    }
  }
  await walk(root, 0);
  return results;
}

function moduleKeyForFile(rel) {
  const parts = rel.split('/');
  if (parts.length === 1) return 'root';
  // Maven Java: src/main/java/com/xxx/yyy/<pkg>/...
  const javaIdx = parts.indexOf('java');
  if (javaIdx >= 0 && parts.length > javaIdx + 1) {
    const pkgParts = parts.slice(javaIdx + 1, -1);
    const meaningful = pkgParts.filter((p) => !['com', 'cn', 'org', 'net', 'io'].includes(p));
    if (meaningful.length >= 2) return meaningful.slice(-2).join('/');
    if (meaningful.length === 1) return meaningful[0];
    return 'java-root';
  }
  if (rel.startsWith('src/main/resources')) return 'resources';
  if ((parts[0] === 'src' || parts[0] === 'services' || parts[0] === 'packages' || parts[0] === 'apps') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

export async function scanRepoArchify(repo, { trigger = 'init', llmRefine = null } = {}) {
  const info = await inspectRepo(repo.path);
  if (!info.valid) throw new Error(info.error);

  const files = await walkRepoFiles(info.path, 350);
  const groups = new Map();
  const stackSignals = new Set();

  let pkgSummary = '';
  const pkgPath = path.join(info.path, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
      const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
      if (deps.some((d) => d.includes('react'))) stackSignals.add('React');
      if (deps.some((d) => d.includes('vue'))) stackSignals.add('Vue');
      if (deps.some((d) => d.includes('uni-app') || d.includes('taro'))) stackSignals.add('MiniApp');
      if (deps.some((d) => d.includes('vite'))) stackSignals.add('Vite');
      if (deps.some((d) => d.includes('hono') || d.includes('express') || d.includes('fastify'))) stackSignals.add('HTTP API');
      if (deps.some((d) => d === 'pg' || d.includes('postgres') || d.includes('pglite') || d.includes('prisma'))) stackSignals.add('PostgreSQL');
      if (deps.some((d) => d.includes('vitest') || d.includes('jest') || d.includes('playwright'))) stackSignals.add('Test Suite');
      pkgSummary = `${pkg.name || info.name}: ${pkg.description || ''} (scripts: ${Object.keys(pkg.scripts || {}).slice(0, 6).join(', ')})`;
    } catch {}
  }
  const pomPath = path.join(info.path, 'pom.xml');
  if (fs.existsSync(pomPath)) {
    try {
      const pom = await fsp.readFile(pomPath, 'utf8');
      stackSignals.add('Java');
      stackSignals.add('Maven');
      if (/spring-boot/i.test(pom)) stackSignals.add('Spring Boot');
      if (/spring-cloud|openfeign|nacos|gateway/i.test(pom)) stackSignals.add('Spring Cloud');
      if (/mybatis|jpa|hibernate/i.test(pom)) stackSignals.add('ORM');
      if (/postgresql|postgres/i.test(pom)) stackSignals.add('PostgreSQL');
      if (/mysql/i.test(pom)) stackSignals.add('MySQL');
      if (/redis/i.test(pom)) stackSignals.add('Redis');
      const art = pom.match(/<artifactId>([^<]+)<\/artifactId>/)?.[1] || info.name;
      const desc = pom.match(/<description>([^<]+)<\/description>/)?.[1] || '';
      if (!pkgSummary) pkgSummary = `${art}${desc ? `: ${desc}` : ' (Java Maven 微服务)'}`;
    } catch {}
  }

  for (const f of files) {
    if (f.ext === '.ts' || f.ext === '.tsx') stackSignals.add('TypeScript');
    if (f.ext === '.mjs' || f.ext === '.js') stackSignals.add('Node ESM');
    if (f.ext === '.py') stackSignals.add('Python');
    if (f.ext === '.sql') stackSignals.add('SQL');
    const key = moduleKeyForFile(f.rel);
    if (!groups.has(key)) {
      groups.set(key, { key, files: [], bytes: 0, layerVotes: { ui: 0, api: 0, core: 0, data: 0 } });
    }
    const g = groups.get(key);
    g.files.push(f.rel);
    g.bytes += f.size;
    g.layerVotes[classifyLayer(f.rel)] += 1;
  }

  const ranked = [...groups.values()]
    .sort((a, b) => b.files.length - a.files.length || b.bytes - a.bytes)
    .slice(0, 12);

  if (!ranked.length) {
    ranked.push({
      key: 'empty-workspace',
      files: [],
      bytes: 0,
      layerVotes: { ui: 0, api: 0, core: 1, data: 0 },
    });
  }

  const edgeWeights = new Map();
  const sampleFiles = files.filter((f) => ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.py'].includes(f.ext)).slice(0, 50);
  const groupKeys = new Set(ranked.map((r) => r.key));
  for (const f of sampleFiles) {
    const fromKey = moduleKeyForFile(f.rel);
    if (!groupKeys.has(fromKey)) continue;
    let text = '';
    try { text = (await fsp.readFile(f.full, 'utf8')).slice(0, 12000); } catch { continue; }
    const importRe = /(?:from|import|require\()\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(text)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue;
      const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), spec));
      const toKey = moduleKeyForFile(targetRel);
      if (toKey !== fromKey && groupKeys.has(toKey)) {
        const ek = `${fromKey}->${toKey}`;
        edgeWeights.set(ek, (edgeWeights.get(ek) || 0) + 1);
      }
    }
  }

  const nodes = ranked.map((g, idx) => {
    const layer = Object.entries(g.layerVotes).sort((a, b) => b[1] - a[1])[0][0];
    const id = `n_${idx + 1}_${g.key.replace(/[^a-zA-Z0-9]+/g, '_')}`;
    const shortName = g.key === 'root' ? '入口与配置' : g.key;
    return {
      id,
      key: g.key,
      label: shortName,
      layer,
      fileCount: g.files.length,
      bytes: g.bytes,
      files: g.files.slice(0, 18),
      role: `${LAYER_META[layer].label} · ${g.files.length} 文件`,
      responsibilities: g.files.slice(0, 4).map((x) => path.basename(x)),
    };
  });

  const keyToId = new Map(nodes.map((n) => [n.key, n.id]));
  const edges = [];
  for (const [ek, weight] of edgeWeights.entries()) {
    const [a, b] = ek.split('->');
    if (keyToId.has(a) && keyToId.has(b)) {
      edges.push({
        id: `e_${edges.length + 1}`,
        from: keyToId.get(a),
        to: keyToId.get(b),
        label: weight > 1 ? `引用 ×${weight}` : '调用',
        kind: 'import',
        weight,
      });
    }
  }

  const byLayer = { ui: [], api: [], core: [], data: [] };
  for (const n of nodes) byLayer[n.layer].push(n);
  const layerOrder = ['ui', 'api', 'core', 'data'].filter((l) => byLayer[l].length > 0);
  if (edges.length < Math.max(1, nodes.length - 1)) {
    for (let i = 0; i < layerOrder.length - 1; i++) {
      const fromList = byLayer[layerOrder[i]];
      const toList = byLayer[layerOrder[i + 1]];
      for (let j = 0; j < Math.min(fromList.length, 3); j++) {
        const from = fromList[j];
        const to = toList[j % toList.length];
        if (!edges.some((e) => e.from === from.id && e.to === to.id)) {
          edges.push({
            id: `e_${edges.length + 1}`,
            from: from.id,
            to: to.id,
            label: i === 0 ? '交互请求' : i === 1 ? '业务编排' : '持久化读写',
            kind: 'flow',
            weight: 1,
          });
        }
      }
    }
  }

  const flows = [];
  if (layerOrder.length >= 2) {
    const mainPath = layerOrder.map((l) => byLayer[l][0].id);
    flows.push({
      id: 'flow_main',
      name: '核心业务主链路',
      description: `从 ${byLayer[layerOrder[0]][0].label} 经由中间编排直达 ${byLayer[layerOrder[layerOrder.length - 1]][0].label}`,
      nodeIds: mainPath,
    });
  }
  if (nodes.length >= 3) {
    const sec = nodes.slice(0, Math.min(4, nodes.length)).map((n) => n.id);
    if (!flows.length || sec.join(',') !== flows[0].nodeIds.join(',')) {
      flows.push({
        id: 'flow_modules',
        name: '高密度模块协作流',
        description: '按代码体量排序的核心模块交互链路',
        nodeIds: sec,
      });
    }
  }

  let headline = `${info.name} · ${nodes.length} 模块 / ${files.length} 代码文件`;
  let summary = pkgSummary || `包含 ${layerOrder.map((l) => LAYER_META[l].label).join(' → ')}，当前分支 ${info.branch} @ ${info.headSha}。`;

  if (typeof llmRefine === 'function') {
    try {
      const enriched = await llmRefine({ info, pkgSummary, stack: [...stackSignals], nodes, edges });
      if (enriched?.headline) headline = String(enriched.headline);
      if (enriched?.summary) summary = String(enriched.summary);
      if (Array.isArray(enriched?.nodeRoles)) {
        const roleMap = new Map(enriched.nodeRoles.map((r) => [r.id, r]));
        for (const n of nodes) {
          const r = roleMap.get(n.id);
          if (r?.title) n.label = String(r.title);
          if (r?.role) n.role = String(r.role);
        }
      }
      if (Array.isArray(enriched?.flows) && enriched.flows.length) {
        const validIds = new Set(nodes.map((n) => n.id));
        const cleaned = enriched.flows
          .map((fl, i) => ({
            id: fl.id || `flow_ai_${i + 1}`,
            name: String(fl.name || `链路 ${i + 1}`),
            description: String(fl.description || ''),
            nodeIds: (Array.isArray(fl.nodeIds) ? fl.nodeIds : []).filter((id) => validIds.has(id)),
          }))
          .filter((fl) => fl.nodeIds.length >= 2);
        if (cleaned.length) {
          flows.length = 0;
          flows.push(...cleaned);
        }
      }
    } catch { /* fallback cleanly to static Archify */ }
  }

  return {
    repoId: repo.id,
    repoName: repo.name || info.name,
    repoPath: info.path,
    branch: info.branch,
    commitSha: info.headSha,
    dirtyCount: info.dirtyCount,
    trigger,
    generatedAt: new Date().toISOString(),
    stack: [...stackSignals],
    fileCount: files.length,
    headline,
    summary,
    layers: Object.values(LAYER_META),
    nodes,
    edges: edges.slice(0, 28),
    flows,
    recentCommits: info.recentCommits,
  };
}

export async function createTaskWorktree({ repoPath, worktreePath, branchName, baseBranch }) {
  const absRepo = path.resolve(repoPath);
  const absWt = path.resolve(worktreePath);
  await fsp.mkdir(path.dirname(absWt), { recursive: true });
  if (fs.existsSync(absWt)) {
    const check = await inspectRepo(absWt);
    if (check.valid && check.isGit) {
      return { ok: true, reused: true, worktreePath: absWt, branch: check.branch, headSha: check.headSha };
    }
  }
  const headOk = await runGit(absRepo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headOk.ok) {
    await runGit(absRepo, ['config', 'user.name', 'ReinLab ENGR']);
    await runGit(absRepo, ['config', 'user.email', 'engr@reinlab.local']);
    await runGit(absRepo, ['config', 'commit.gpgsign', 'false']);
    await runGit(absRepo, ['add', '-A']);
    await runGit(absRepo, ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init: baseline commit for worktree']);
  }
  const exists = await runGit(absRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
  const refTarget = baseBranch && (await runGit(absRepo, ['rev-parse', '--verify', '--quiet', baseBranch])).ok ? baseBranch : 'HEAD';
  const args = exists.ok
    ? ['worktree', 'add', absWt, branchName]
    : ['worktree', 'add', '-b', branchName, absWt, refTarget];
  const res = await runGit(absRepo, args, 30000);
  if (!res.ok) {
    throw new Error(`创建 git worktree 失败：${res.stderr.trim() || res.stdout.trim()}`);
  }
  const wtInfo = await inspectRepo(absWt);
  return { ok: true, reused: false, worktreePath: absWt, branch: wtInfo.branch, headSha: wtInfo.headSha };
}

export async function writeScopeJson(specsDir, task) {
  await fsp.mkdir(specsDir, { recursive: true });
  const scopeFile = path.join(specsDir, `scope-${task.id}.json`);
  const doc = {
    taskId: task.id,
    repoId: task.repoId,
    branch: task.branch,
    allowPaths: task.scope?.allowPaths || [],
    forbidPaths: task.scope?.forbidPaths || [],
    updatedAt: new Date().toISOString(),
  };
  await fsp.writeFile(scopeFile, JSON.stringify(doc, null, 2), 'utf8');
  return scopeFile;
}

export async function getWorktreeDiff(worktreePath, baseBranch = 'HEAD', { allowPaths = [], forbidPaths = [], repoName = '' } = {}) {
  const absWt = path.resolve(worktreePath);
  if (!fs.existsSync(absWt)) return { files: [], raw: '', stat: '', violations: [], dirty: false };
  const statusRes = await runGit(absWt, ['status', '--porcelain']);
  const untracked = statusRes.stdout
    .split('\n')
    .filter((l) => l.startsWith('?? '))
    .map((l) => l.slice(3).trim());

  let diffBase = baseBranch;
  if (baseBranch && baseBranch !== 'HEAD') {
    const mbLocal = await runGit(absWt, ['merge-base', baseBranch, 'HEAD']);
    const remoteRef = baseBranch.startsWith('origin/') ? baseBranch : `origin/${baseBranch}`;
    const mbRemote = await runGit(absWt, ['merge-base', remoteRef, 'HEAD']);
    const localSha = mbLocal.ok ? mbLocal.stdout.trim() : '';
    const remoteSha = mbRemote.ok ? mbRemote.stdout.trim() : '';
    if (localSha && remoteSha && localSha !== remoteSha) {
      // Pick whichever merge-base is newer (descendant) so merging origin/master baseline never pollutes ticket diff
      const localIsOlder = (await runGit(absWt, ['merge-base', '--is-ancestor', localSha, remoteSha])).ok;
      diffBase = localIsOlder ? remoteSha : localSha;
    } else if (remoteSha) {
      diffBase = remoteSha;
    } else if (localSha) {
      diffBase = localSha;
    }
  }
  let diffRes = await runGit(absWt, ['diff', '--unified=3', diffBase]);
  if (!diffRes.ok) diffRes = await runGit(absWt, ['diff', '--unified=3', 'HEAD']);
  const statRes = await runGit(absWt, ['diff', '--stat', diffBase]);

  const files = parseUnifiedDiff(diffRes.stdout);
  for (const uf of untracked) {
    let content = '';
    try { content = (await fsp.readFile(path.join(absWt, uf), 'utf8')).slice(0, 8000); } catch {}
    const lines = content.split('\n').map((text, idx) => ({ type: 'add', oldLine: null, newLine: idx + 1, text }));
    files.push({ path: uf, status: 'added', additions: lines.length, deletions: 0, hunks: [{ header: `@@ -0,0 +1,${lines.length} @@ (新文件)`, lines }] });
  }

  const matchesPrefix = (filePath, rules) => {
    const normFile = String(filePath || '').replace(/^\.\//, '');
    const withRepo = repoName ? `${repoName}/${normFile}` : normFile;
    const shortRepo = repoName ? repoName.replace(/^boruiake-/, '') : '';
    const withShort = shortRepo ? `${shortRepo}/${normFile}` : normFile;
    return rules.some((rule) => {
      const clean = String(rule || '').replace(/^\.\//, '').replace(/\/\*+$/, '').replace(/\/$/, '').trim();
      if (!clean) return false;
      const candidates = [clean];
      // Multi-repo allowPaths often prefix with <repoName>/... or <shortRepo>/...
      if (clean.includes('/src/')) candidates.push(clean.slice(clean.indexOf('/src/') + 1));
      if (repoName && clean.startsWith(`${repoName}/`)) candidates.push(clean.slice(repoName.length + 1));
      if (shortRepo && clean.startsWith(`${shortRepo}/`)) candidates.push(clean.slice(shortRepo.length + 1));
      return candidates.some((c) => (
        normFile === c
        || normFile.startsWith(`${c}/`)
        || withRepo === c
        || withRepo.startsWith(`${c}/`)
        || withShort === c
        || withShort.startsWith(`${c}/`)
        || normFile.includes(c)
      ));
    });
  };

  const violations = [];
  for (const f of files) {
    if (forbidPaths.length && matchesPrefix(f.path, forbidPaths)) {
      violations.push({ path: f.path, severity: 'critical', reason: '触碰 scope.json 禁动红线（forbidPaths）' });
    } else if (allowPaths.length && !matchesPrefix(f.path, allowPaths)) {
      violations.push({ path: f.path, severity: 'warn', reason: '超出 scope.json 允许改动范围（allowPaths）' });
    }
  }

  return {
    files,
    raw: diffRes.stdout.slice(0, 60000),
    stat: statRes.ok ? statRes.stdout.trim() : '',
    violations,
    dirty: files.length > 0,
  };
}

function parseUnifiedDiff(raw) {
  const files = [];
  let curFile = null;
  let curHunk = null;
  let oldLn = 0;
  let newLn = 0;
  for (const line of String(raw || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      curFile = { path: m ? m[2] : line.slice(11), status: 'modified', additions: 0, deletions: 0, hunks: [] };
      files.push(curFile);
      curHunk = null;
      continue;
    }
    if (!curFile) continue;
    if (line.startsWith('new file mode')) { curFile.status = 'added'; continue; }
    if (line.startsWith('deleted file mode')) { curFile.status = 'deleted'; continue; }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ')) continue;
    if (line.startsWith('@@ ')) {
      const hm = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldLn = hm ? Number(hm[1]) : 1;
      newLn = hm ? Number(hm[2]) : 1;
      curHunk = { header: line, lines: [] };
      curFile.hunks.push(curHunk);
      continue;
    }
    if (!curHunk) continue;
    if (line.startsWith('+')) {
      curFile.additions += 1;
      curHunk.lines.push({ type: 'add', oldLine: null, newLine: newLn++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      curFile.deletions += 1;
      curHunk.lines.push({ type: 'del', oldLine: oldLn++, newLine: null, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      curHunk.lines.push({ type: 'ctx', oldLine: oldLn++, newLine: newLn++, text: line.slice(1) });
    }
  }
  return files;
}

export async function commitAndMergeWorktree({ repoPath, worktreePath, branchName, baseBranch, commitMessage }) {
  const absRepo = path.resolve(repoPath);
  const absWt = path.resolve(worktreePath);
  const st = await runGit(absWt, ['status', '--porcelain']);
  if (st.stdout.trim()) {
    await runGit(absWt, ['add', '-A']);
    const cm = await runGit(absWt, ['-c', 'commit.gpgsign=false', 'commit', '-m', commitMessage || `feat: ${branchName}`]);
    if (!cm.ok && !cm.stdout.includes('nothing to commit')) {
      throw new Error(`Worktree 提交失败：${cm.stderr.trim() || cm.stdout.trim()}`);
    }
  }
  const mainSt = await runGit(absRepo, ['status', '--porcelain']);
  if (mainSt.stdout.trim()) {
    throw new Error(`主仓库 ${absRepo} 有未提交改动，为保护现场已拒绝自动合并。`);
  }
  const curB = (await runGit(absRepo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  if (baseBranch && curB !== baseBranch) {
    const co = await runGit(absRepo, ['checkout', baseBranch]);
    if (!co.ok) throw new Error(`切回基线分支 ${baseBranch} 失败：${co.stderr.trim()}`);
  }
  const mg = await runGit(absRepo, ['-c', 'commit.gpgsign=false', 'merge', '--no-ff', branchName, '-m', `Merge ${branchName} via ENGR v2`]);
  if (!mg.ok) {
    await runGit(absRepo, ['merge', '--abort']);
    throw new Error(`合并冲突，已自动回滚 merge：${mg.stderr.trim() || mg.stdout.trim()}`);
  }
  await runGit(absRepo, ['worktree', 'remove', '--force', absWt]);
  const head = (await runGit(absRepo, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
  return { ok: true, mergedBranch: branchName, baseBranch: baseBranch || curB, headSha: head };
}

export async function readRepoFileSafe(repoPath, relFile) {
  const absRepo = path.resolve(repoPath);
  const cleanRel = String(relFile || '').replace(/^\/+/, '');
  const absTarget = path.resolve(absRepo, cleanRel);
  if (!absTarget.startsWith(absRepo + path.sep)) throw new Error('非法文件路径');
  const raw = await fsp.readFile(absTarget, 'utf8');
  return raw.slice(0, 40000);
}

export function runNodeUnitTests(cwd) {
  return new Promise((resolve) => {
    const testDir = path.join(cwd, 'tests');
    if (!fs.existsSync(testDir)) {
      return resolve([]);
    }
    let testFiles = [];
    try {
      testFiles = fs.readdirSync(testDir)
        .filter((f) => /\.test\.(mjs|js|cjs)$/.test(f))
        .sort()
        .map((f) => path.join('tests', f));
    } catch {
      return resolve([]);
    }
    if (!testFiles.length) return resolve([]);

    const cleanEnv = { ...process.env };
    delete cleanEnv.DEEPSEEK_API_KEY;
    delete cleanEnv.DATABASE_URL;
    delete cleanEnv.DATABASE_URL_APP;
    const t0 = Date.now();
    execFile(process.execPath, ['--test', '--test-reporter=tap', ...testFiles], { cwd, env: cleanEnv, timeout: 15000 }, (_err, stdout, stderr) => {
      const elapsed = Math.max(4, Date.now() - t0);
      const lines = String(stdout || '').split('\n');
      const subtests = [];
      const topTests = [];
      const testFileSet = new Set(testFiles);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = line.match(/^(\s*)(ok|not ok)\s+\d+\s+-\s+(.+)$/);
        if (!m) continue;
        const indent = m[1].length;
        const passed = m[2] === 'ok';
        const name = m[3].trim();
        let ms = null;
        let errDetail = '';
        for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
          const dl = lines[j];
          if (/^\s*\.\.\.$/.test(dl)) break;
          const dm = dl.match(/duration_ms:\s*([0-9.]+)/);
          if (dm) ms = Math.max(1, Math.round(Number(dm[1])));
          const em = dl.match(/error:\s*(.+)$/);
          if (em && !errDetail) errDetail = em[1].trim().replace(/^['"]|['"]$/g, '');
        }
        const entry = {
          name,
          passed,
          ms: ms ?? Math.max(2, Math.round(elapsed / Math.max(1, testFiles.length * 3))),
          detail: passed ? 'PASS via node --test' : (errDetail || String(stderr || 'assertion failed').slice(0, 200)),
        };
        if (indent > 0) subtests.push(entry);
        else if (!testFileSet.has(name) && !/\.test\.(mjs|js|cjs)$/.test(name)) topTests.push(entry);
      }

      resolve(subtests.length ? subtests : topTests);
    });
  });
}

// 1-click real local dual-repo sandbox (order-api + checkout-web) with real git commits
export async function createRealSandboxMultiRepo(baseDir) {
  await fsp.mkdir(baseDir, { recursive: true });
  const apiDir = path.join(baseDir, 'order-api');
  const webDir = path.join(baseDir, 'checkout-web');

  async function initRepo(dir, files, initMsg) {
    await fsp.mkdir(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, content, 'utf8');
    }
    await runGit(dir, ['init', '-b', 'main']);
    await runGit(dir, ['config', 'user.name', 'ReinLab ENGR']);
    await runGit(dir, ['config', 'user.email', 'engr@reinlab.local']);
    await runGit(dir, ['config', 'commit.gpgsign', 'false']);
    await runGit(dir, ['add', '-A']);
    const cm = await runGit(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', initMsg]);
    if (!cm.ok) throw new Error(`初始化试验仓库提交失败：${cm.stderr || cm.stdout}`);
  }

  await initRepo(apiDir, {
    'package.json': JSON.stringify({
      name: 'order-api',
      version: '2.0.0',
      type: 'module',
      description: '订单履约、钱包扣款与优惠券核销核心服务（PostgreSQL + HTTP API）',
      scripts: { test: 'node --test tests/*.test.mjs', start: 'node src/api/orders.mjs' },
      dependencies: { '@electric-sql/pglite': '^0.3.0' },
    }, null, 2),
    'src/api/orders.mjs': `import { applyCoupon } from '../domain/pricing.mjs';
import { chargeWallet } from '../domain/wallet.mjs';
import { saveOrder, recordAuditEvent } from '../db/orderRepo.mjs';

export async function createOrderHandler(req) {
  const priced = applyCoupon(req.amountCents, req.couponCode, { allowZeroFloor: Boolean(req.allowZeroFloor) });
  const order = await saveOrder({ userId: req.userId, ...priced, status: 'PENDING_PAY' });
  await recordAuditEvent(order.orderNo, 'ORDER_CREATED', priced);
  return order;
}

export async function payOrderHandler(order) {
  const wallet = await chargeWallet(order.userId, order.finalCents);
  await recordAuditEvent(order.orderNo, 'ORDER_PAID', { chargedCents: order.finalCents });
  return { order: { ...order, status: 'PAID' }, wallet };
}
`,
    'src/domain/pricing.mjs': `// 本体铁律（v1）：单笔订单实付金额默认不低于 100 分（¥1.00），单笔仅限核销 1 张优惠券
export const DEFAULT_FLOOR_CENTS = 100;

export function applyCoupon(amountCents, couponCode, opts = {}) {
  const amt = Math.max(0, Math.round(Number(amountCents) || 0));
  let discount = 0;
  if (couponCode === 'VIP20') discount = Math.round(amt * 0.2);
  else if (couponCode === 'NEW500') discount = 500;
  else if (couponCode === 'FREE100') discount = amt;

  const floor = opts.allowZeroFloor ? 0 : DEFAULT_FLOOR_CENTS;
  const finalCents = Math.max(floor, amt - discount);
  return { amountCents: amt, discount, finalCents, floor, couponCode: couponCode || null };
}
`,
    'src/domain/wallet.mjs': `// 钱包余额扣减与防透支不变量
export async function chargeWallet(userId, amountCents, currentBalance = 10000) {
  if (amountCents < 0) throw new Error('INVALID_CHARGE_AMOUNT');
  const nextBalance = Math.max(0, currentBalance - amountCents);
  return { userId, deductedCents: amountCents, balanceCents: nextBalance };
}
`,
    'src/db/schema.sql': `-- Core transactional tables watched by PGlite NOTIFY engr_row_change
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  amount_cents INT NOT NULL,
  discount_cents INT NOT NULL DEFAULT 0,
  final_cents INT NOT NULL,
  coupon_code TEXT,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_accounts (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  balance_cents INT NOT NULL DEFAULT 10000,
  frozen_cents INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id SERIAL PRIMARY KEY,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`,
    'src/db/orderRepo.mjs': `export async function saveOrder(order) {
  return { id: Date.now(), orderNo: order.orderNo || 'ORD-LOCAL', ...order };
}

export async function recordAuditEvent(entityId, action, detail) {
  return { entityId, action, detail, createdAt: new Date().toISOString() };
}
`,
    'tests/pricing.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCoupon } from '../src/domain/pricing.mjs';

test('VIP20 applies 20% off with 100 cents floor', () => {
  const r = applyCoupon(5000, 'VIP20');
  assert.equal(r.finalCents, 4000);
});

test('NEW500 respects 100 cents minimum floor on small orders', () => {
  const r = applyCoupon(400, 'NEW500');
  assert.equal(r.finalCents, 100);
});

test('FREE100 allows 0 cents when allowZeroFloor policy enabled', () => {
  const r = applyCoupon(800, 'FREE100', { allowZeroFloor: true });
  assert.equal(r.finalCents, 0);
});
`,
  }, 'init: order-api baseline with pricing domain, wallet and pg schema');

  await initRepo(webDir, {
    'package.json': JSON.stringify({
      name: 'checkout-web',
      version: '2.0.0',
      description: '移动端 / H5 结算收银台前端',
      scripts: { dev: 'vite', test: 'echo ok' },
      dependencies: { react: '^19.0.0' },
    }, null, 2),
    'src/ui/CheckoutPage.tsx': `import { submitOrder } from '../api/client';
import { CouponBadge } from './CouponBadge';

export function CheckoutPage({ amountCents, couponCode }: { amountCents: number; couponCode?: string }) {
  return {
    view: 'checkout',
    badge: CouponBadge(couponCode),
    floorNotice: '最低实付保护 ¥1.00',
    submit: () => submitOrder({ userId: 'u_demo', amountCents, couponCode }),
  };
}
`,
    'src/ui/CouponBadge.tsx': `export function CouponBadge(code?: string) {
  if (code === 'VIP20') return { label: 'VIP 8折', tone: 'ink' };
  if (code === 'NEW500') return { label: '新人立减 ¥5', tone: 'orange' };
  if (code === 'FREE100') return { label: '618 全免体验券', tone: 'lime' };
  return { label: '未使用优惠券', tone: 'muted' };
}
`,
    'src/api/client.ts': `export async function submitOrder(payload: { userId: string; amountCents: number; couponCode?: string }) {
  return fetch('/api/orders', { method: 'POST', body: JSON.stringify(payload) });
}
`,
    'src/domain/cartState.ts': `export const CART_STATES = ['DRAFT', 'LOCKED', 'SUBMITTED', 'PAID', 'CANCELLED'] as const;
`,
  }, 'init: checkout-web H5 checkout frontend');

  return [
    { id: 'repo_api', name: 'order-api', path: apiDir, role: '后端服务 · 订单与核销域' },
    { id: 'repo_web', name: 'checkout-web', path: webDir, role: '前端 H5 · 结算收银台' },
  ];
}


// ── 大规模 Multi-Repo 工作区自动发现 + 跨仓全景 Archify 拓扑 ──
export function classifyRepoTier(repoName, repoPath) {
  const n = String(repoName || '').toLowerCase();
  const hasPkg = fs.existsSync(path.join(repoPath, 'package.json'));
  const hasPom = fs.existsSync(path.join(repoPath, 'pom.xml'));
  if (/(console|admin|miniapp|web|frontend|h5|app-ui|portal|mobile)/.test(n) && hasPkg) return { layer: 'ui', role: '端上前端 / 小程序' };
  if (/(gateway|bff|edge|proxy|router)/.test(n)) return { layer: 'api', role: '网关 / BFF 聚合层' };
  if (/(common|shared|acl|sdk|infra|starter|base|lib|platform)/.test(n)) return { layer: 'data', role: '公共底座 / 防腐层' };
  if (hasPkg && !hasPom) return { layer: 'ui', role: '前端 / Node 应用' };
  return { layer: 'core', role: hasPom ? 'Java 核心业务中台' : '核心服务' };
}

export async function discoverWorkspaceRepos(inputPath) {
  const abs = path.resolve(String(inputPath || '').trim());
  if (!fs.existsSync(abs)) throw new Error(`路径不存在：${abs}`);
  const st = await fsp.stat(abs);
  if (!st.isDirectory()) throw new Error(`不是目录：${abs}`);

  // If the path itself has .git, treat as a single git repo
  if (fs.existsSync(path.join(abs, '.git'))) {
    const info = await inspectRepo(abs);
    const tier = classifyRepoTier(info.name, abs);
    return {
      isMultiWorkspace: false,
      workspaceRoot: abs,
      repos: [{ name: info.name, path: abs, layer: tier.layer, role: tier.role, branch: info.branch, headSha: info.headSha }],
      rootDocs: [],
    };
  }

  // Otherwise scan depth-1 child directories for .git repos AND top-level .md docs
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const discovered = [];
  const rootDocs = [];

  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(abs, ent.name);
    if (ent.isDirectory() && fs.existsSync(path.join(full, '.git'))) {
      const tier = classifyRepoTier(ent.name, full);
      discovered.push({ name: ent.name, path: full, layer: tier.layer, role: tier.role });
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
      try {
        const fst = await fsp.stat(full);
        const content = (await fsp.readFile(full, 'utf8')).slice(0, 6000);
        const h1 = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || ent.name.replace(/\.md$/i, '');
        const cleanMd = (raw) => String(raw || '')
          .replace(/^```[\s\S]*?^```/gm, '')
          .replace(/^\s*\|?[\s:-]+\|[\s|:-]*$/gm, '')
          .replace(/^#+\s+/gm, '')
          .replace(/^>\s?/gm, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\|/g, ' · ')
          .replace(/\s+/g, ' ')
          .trim();
        const plain = cleanMd(content.replace(/^#\s+.+$/m, ''));
        rootDocs.push({
          fileName: ent.name,
          path: full,
          mtime: fst.mtime.toISOString().slice(0, 16).replace('T', ' '),
          title: h1,
          content,
          excerpt: plain.slice(0, 280),
        });
      } catch {}
    }
  }

  if (!discovered.length) {
    // Fall back to treating the directory itself as a local code folder
    const info = await inspectRepo(abs);
    const tier = classifyRepoTier(info.name, abs);
    return {
      isMultiWorkspace: false,
      workspaceRoot: abs,
      repos: [{ name: info.name, path: abs, layer: tier.layer, role: tier.role, branch: info.branch, headSha: info.headSha }],
      rootDocs,
    };
  }

  return {
    isMultiWorkspace: true,
    workspaceRoot: abs,
    repos: discovered,
    rootDocs,
  };
}

export function buildPanoramaArchify(projectName, repos, archifyMap) {
  const nodes = repos.map((r) => {
    const a = archifyMap[r.id];
    const tier = r.layer || classifyRepoTier(r.name, r.path).layer;
    return {
      id: r.id,
      repoId: r.id,
      key: r.name,
      label: r.name.replace(/^borui[a-z]*-/, ''),
      fullName: r.name,
      layer: tier,
      fileCount: a?.fileCount || 0,
      files: (a?.nodes || []).flatMap((n) => n.files || []).slice(0, 8),
      path: `${r.branch || 'master'}@${r.headSha || 'HEAD'} · ${a?.fileCount || 0}F`,
      role: `${r.role} · ${(a?.stack || []).slice(0, 2).join('/') || 'Git'}`,
      summary: a?.summary || `${r.name} (${r.role})`,
      isPanoramaRepo: true,
    };
  });

  const byLayer = { ui: [], api: [], core: [], data: [] };
  for (const n of nodes) (byLayer[n.layer] || byLayer.core).push(n);

  const edges = [];
  const addEdge = (from, to, label) => {
    if (!from || !to || from === to) return;
    if (!edges.some((e) => e.from === from && e.to === to)) {
      edges.push({ id: `pe_${edges.length + 1}`, from, to, label, kind: 'cross-repo' });
    }
  };

  // Connect UI -> Gateway/BFF
  const gw = byLayer.api.find((n) => /gateway/.test(n.fullName)) || byLayer.api[0];
  for (const ui of byLayer.ui) {
    const matchingBff = byLayer.api.find((a) =>
      (/admin/.test(ui.fullName) && /admin/.test(a.fullName)) ||
      (/store/.test(ui.fullName) && /store/.test(a.fullName)) ||
      (/supply/.test(ui.fullName) && /supplier/.test(a.fullName)) ||
      (/mall|member/.test(ui.fullName) && /member/.test(a.fullName))
    );
    if (gw) addEdge(ui.id, gw.id, 'HTTPS');
    if (matchingBff && matchingBff.id !== gw?.id) addEdge(ui.id, matchingBff.id, 'BFF');
  }
  // Connect Gateway/BFF -> Core Centers
  if (gw) {
    for (const core of byLayer.core.slice(0, 8)) addEdge(gw.id, core.id, '路由');
  }
  for (const bff of byLayer.api) {
    if (bff.id === gw?.id) continue;
    for (const core of byLayer.core) {
      if (
        (/admin/.test(bff.fullName) && /(auth|permission|account|audit|approval)/.test(core.fullName)) ||
        (/member/.test(bff.fullName) && /(member|product|trade|points)/.test(core.fullName)) ||
        (/store/.test(bff.fullName) && /(store|fulfillment|trade)/.test(core.fullName)) ||
        (/supplier/.test(bff.fullName) && /(supplier|product|settlement)/.test(core.fullName))
      ) {
        addEdge(bff.id, core.id, 'Feign');
      }
    }
  }
  // Connect Core Centers -> Common / ACL
  const common = byLayer.data.find((d) => /common/.test(d.fullName));
  const acl = byLayer.data.find((d) => /acl|vop/.test(d.fullName));
  for (const core of byLayer.core) {
    if (common && /(trade|product|account|auth|settlement|points)/.test(core.fullName)) addEdge(core.id, common.id, '依赖');
    if (acl && /(product|trade|fulfillment|supplier)/.test(core.fullName)) addEdge(core.id, acl.id, '外部同步');
  }

  const flows = [
    {
      id: 'flow_commerce',
      name: '商城交易与履约主链路',
      description: '端上商城 → 网关/BFF → 商品/交易/积分/履约中台 → 外部供应链 ACL',
      edges: edges.filter((e) => {
        const s = `${e.from} ${e.to}`;
        return /(mall|gateway|bff_member|product|trade|points|fulfillment|vop)/.test(s);
      }).map((e) => ({ from: e.from, to: e.to })),
    },
    {
      id: 'flow_governance',
      name: '权限、风控与结算治理流',
      description: '管理台/风控台 → 网关/BFF → 认证/权限/账户/审批/审计/结算中台',
      edges: edges.filter((e) => {
        const s = `${e.from} ${e.to}`;
        return /(admin|rc_|gateway|bff_admin|auth|permission|account|approval|audit|settlement)/.test(s);
      }).map((e) => ({ from: e.from, to: e.to })),
    },
  ];

  const allStacks = [...new Set(repos.flatMap((r) => archifyMap[r.id]?.stack || []))];
  const totalFiles = repos.reduce((sum, r) => sum + (archifyMap[r.id]?.fileCount || 0), 0);

  return {
    repoId: '__panorama__',
    repoName: `${projectName} · 全景 ${repos.length} 仓`,
    repoPath: path.dirname(repos[0]?.path || ''),
    branch: 'multi-repo',
    commitSha: `${repos.length} REPOS`,
    trigger: 'panorama',
    generatedAt: new Date().toISOString(),
    stack: allStacks.slice(0, 8),
    fileCount: totalFiles,
    headline: `${projectName} · ${repos.length} 仓全景架构拓扑（${totalFiles} 代码文件）`,
    summary: `端上 ${byLayer.ui.length} 仓 → 网关/BFF ${byLayer.api.length} 仓 → 核心中台 ${byLayer.core.length} 仓 → 底座/ACL ${byLayer.data.length} 仓。点击任意仓库节点可下钻查看单仓内部模块与真实源码。`,
    layers: Object.values(LAYER_META),
    nodes,
    edges: edges.slice(0, 48),
    flows,
    isPanorama: true,
  };
}

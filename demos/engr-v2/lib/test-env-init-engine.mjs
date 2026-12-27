// DSH-powered Remote Test Environment Initialization & YAML/Config Analyzer for 04 验收.
// Pure remote test-environment workflow: ZERO local build, ZERO local branch boot, ZERO Docker!
import fs from 'node:fs';
import path from 'node:path';

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.next', '.nuxt', '.engr', 'coverage', '__pycache__', '.venv']);
const IGNORE_FILES = new Set(['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'package-lock.json']);
const CONFIG_FILE_RE = /^(?:application[\w.-]*\.ya?ml|bootstrap[\w.-]*\.ya?ml|docker-compose[\w.-]*\.ya?ml|deploy[\w.-]*\.ya?ml|.*ingress.*\.ya?ml|.*k8s.*\.ya?ml|nginx[\w.-]*\.conf|\.env(?:\.[\w.-]+)?|vite\.config\.[jt]s|vue\.config\.[jt]s|package\.json|manifest\.json|README\.md)$/i;
const SECRET_LINE_RE = /(password|passwd|secret|token|api[-_]?key|private[-_]?key|access[-_]?key)\s*[:=]/i;
const URL_RE = /https?:\/\/[a-zA-Z0-9._-]+(?::\d+)?(?:\/[^\s"'`<>)]*)?/g;

function sanitizeId(raw, fallback = 'web') {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || fallback;
}

function walkConfigFiles(rootDir, maxDepth = 4, maxFiles = 24) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  function walk(dir, depth) {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        // Skip hidden dirs except .github / .gitlab
        if (ent.name.startsWith('.') && ent.name !== '.github') continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (IGNORE_FILES.has(ent.name)) continue;
        if (CONFIG_FILE_RE.test(ent.name) || /\.(?:ya?ml)$/i.test(ent.name)) {
          out.push(full);
        }
      }
    }
  }
  walk(rootDir, 0);
  return out;
}

function readRedactedSnippet(filePath, maxChars = 1600) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').slice(0, 90).map((line) => (
      SECRET_LINE_RE.test(line) ? line.replace(/([:=]\s*).+$/, '$1[REDACTED]') : line
    ));
    return lines.join('\n').slice(0, maxChars);
  } catch {
    return '';
  }
}

/**
 * Deterministically scan all repos in the project for YAML, .env, nginx, vite, package.json configs
 * to discover test environment URLs, frontend apps, base paths, and YAML evidence.
 */
export function scanProjectTestEnvArtifacts(bundle) {
  const repos = Array.isArray(bundle?.repos) ? bundle.repos : [];
  const analyzedFiles = [];
  const discoveredUrls = new Map(); // url -> Set<fileRel>
  const frontendCandidates = [];
  const yamlSummaries = [];

  for (const repo of repos) {
    if (!repo?.path || !fs.existsSync(repo.path)) continue;
    const files = walkConfigFiles(repo.path, 4, 18);
    let isFrontendRepo = false;
    let viteBase = '';
    let apiBase = '';
    let repoLabel = repo.name || repo.id;
    let repoSourceFile = '';

    for (const fp of files) {
      const rel = `${repo.name}/${path.relative(repo.path, fp)}`;
      const baseName = path.basename(fp);
      const text = readRedactedSnippet(fp, 2400);
      if (!text) continue;

      const isYaml = /\.ya?ml$/i.test(baseName);
      if (isYaml || /^(\.env|nginx|vite\.config|package\.json)/i.test(baseName)) {
        analyzedFiles.push(rel);
      }

      // Extract candidate URLs (prefer test/staging/uat/dev hosts, exclude npm/schema/github boilerplate)
      const matches = text.match(URL_RE) || [];
      for (const rawUrl of matches) {
        const clean = rawUrl.replace(/[.,;:'")\]}]+$/, '');
        if (/registry\.npmjs|github\.com|w3\.org|json-schema|apache\.org|xmlns|localhost|127\.0\.0\.1|example\.com|cdn\.|fonts\.|shields\.io/i.test(clean)) {
          continue;
        }
        try {
          const u = new URL(clean);
          const origin = u.origin;
          if (!discoveredUrls.has(origin)) discoveredUrls.set(origin, new Set());
          discoveredUrls.get(origin).add(rel);
        } catch {}
      }

      if (baseName === 'package.json') {
        try {
          const pkg = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
          if (deps.vue || deps.react || deps.vite || deps['@dcloudio/uni-app'] || pkg.scripts?.['build:h5']) {
            isFrontendRepo = true;
            if (!repoSourceFile) repoSourceFile = rel;
          }
        } catch {}
      }

      if (/^vite\.config\.[jt]s$/i.test(baseName)) {
        isFrontendRepo = true;
        repoSourceFile = rel;
        const mBase = text.match(/\bbase\s*:\s*['"`]([^'"`]+)['"`]/);
        if (mBase) viteBase = mBase[1];
      }

      if (/^\.env/i.test(baseName)) {
        const mApi = text.match(/VITE_API_BASE\s*=\s*([^\s#]+)/);
        if (mApi) apiBase = mApi[1].replace(/^['"]|['"]$/g, '');
        const mBase = text.match(/VITE_BASE(?:_PATH|_URL)?\s*=\s*([^\s#]+)/);
        if (mBase && !viteBase) viteBase = mBase[1].replace(/^['"]|['"]$/g, '');
      }

      if (isYaml && yamlSummaries.length < 18) {
        const interestingLines = text
          .split('\n')
          .filter((l) => /(url|host|domain|port|prefix|route|path|gateway|frontend|origin|test\.|staging|base|server|name:)/i.test(l))
          .slice(0, 10)
          .join('\n');
        if (interestingLines.trim()) {
          yamlSummaries.push({ file: rel, excerpt: interestingLines.slice(0, 500) });
        }
      }
    }

    if (isFrontendRepo) {
      let sid = sanitizeId(repo.name.replace(/^borui[a-z]*[-_]/i, '').replace(/[-_](console|h5|web|app|frontend)$/i, ''));
      if (/^boruiake[-_]admin[-_]console$/i.test(repo.name)) { sid = 'admin'; repoLabel = '管理后台 (admin)'; }
      else if (/admin/i.test(repo.name) && !/rc[-_]/i.test(repo.name)) { sid = 'admin'; repoLabel = '管理后台 (admin)'; }
      else if (/mall|member/i.test(repo.name)) { sid = 'mall'; repoLabel = '商城前台 C 端'; }
      else if (/store/i.test(repo.name)) { sid = 'store'; repoLabel = '门店控制台'; }
      else if (/suppl/i.test(repo.name)) { sid = 'supplier'; repoLabel = '供应商控制台'; }
      else if (/rc[-_]admin/i.test(repo.name)) { sid = 'rc_admin'; repoLabel = '风控/RC 管理台'; }
      else if (/rc[-_]miniapp/i.test(repo.name)) { sid = 'rc_miniapp'; repoLabel = '风控/RC 小程序'; }

      // Strictly normalize basePath to a pathname (never concatenate full https:// URLs!)
      let rawPath = viteBase || '';
      if (!rawPath && apiBase) {
        if (/^https?:\/\//i.test(apiBase)) {
          try { rawPath = new URL(apiBase).pathname.replace(/\/api\/?$/, '/'); } catch { rawPath = ''; }
        } else {
          rawPath = apiBase.replace(/\/api\/?$/, '/');
        }
      }
      if (!rawPath || rawPath === '/' || /^https?:\/\//i.test(rawPath)) {
        rawPath = `/${sid}/`;
      }
      const cleanPath = (rawPath.startsWith('/') ? rawPath : `/${rawPath}`).replace(/\/+$/, '') + '/';

      if (!frontendCandidates.some((x) => x.id === sid)) {
        frontendCandidates.push({
          id: sid,
          label: repoLabel,
          repoName: repo.name,
          basePath: cleanPath,
          apiBase,
          sourceFile: repoSourceFile || `${repo.name}/package.json`,
        });
      }
    }
  }

  // Pick best test environment origin (prioritize test.* / staging.* / uat.* / qa.*)
  const urlList = [...discoveredUrls.entries()].map(([origin, files]) => ({
    origin,
    files: [...files].slice(0, 5),
    score: /(test|staging|stage|uat|qa|dev|sandbox)\./i.test(origin) ? 10 : 1,
  })).sort((a, b) => b.score - a.score || b.files.length - a.files.length);

  // Also check existing runtimeProfile / sandboxConfig remoteOrigin as hints
  let bestOrigin = urlList[0]?.origin || '';
  if (!bestOrigin) {
    for (const r of repos) {
      if (r?.runtimeProfile?.proxy?.remoteOrigin) {
        bestOrigin = r.runtimeProfile.proxy.remoteOrigin;
        break;
      }
    }
  }
  if (!bestOrigin && bundle?.sandboxConfig?.remoteUpstreamUrl) {
    bestOrigin = bundle.sandboxConfig.remoteUpstreamUrl;
  }

  const surfaces = frontendCandidates.map((fc) => {
    const cleanPath = fc.basePath.endsWith('/') ? fc.basePath : `${fc.basePath}/`;
    return {
      id: fc.id,
      label: fc.label,
      remoteUrl: bestOrigin ? `${bestOrigin.replace(/\/+$/, '')}${cleanPath}` : '',
      basePath: cleanPath,
      role: fc.repoName,
      sourceFile: fc.sourceFile,
      defaultRoute: '',
      enabled: true,
    };
  });

  return {
    repoCount: repos.length,
    analyzedFiles: analyzedFiles.slice(0, 40),
    discoveredOrigins: urlList.slice(0, 8),
    bestOrigin,
    surfaces,
    yamlSummaries,
  };
}

function extractJsonBlock(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cand = fenced ? fenced[1].trim() : s;
  const first = cand.indexOf('{');
  const last = cand.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(cand.slice(first, last + 1)); } catch {}
  }
  return null;
}

/**
 * Conversational DSH / LLM analyzer for 04 Remote Test Environment setup.
 * Combines real YAML/config scan evidence + user's natural language description of test scope,
 * test content, and frontend URLs -> returns structured proposal for user confirmation.
 */
export async function analyzeTestEnvWithDsh({
  bundle,
  userMessage = '',
  existingConfig = null,
  tryCallModel,
  runDsh = null,
}) {
  const scan = scanProjectTestEnvArtifacts(bundle);
  const prev = existingConfig && typeof existingConfig === 'object' ? existingConfig : {};
  const history = Array.isArray(prev.conversation) ? prev.conversation : [];

  const nextHistory = [...history];
  if (userMessage && userMessage.trim()) {
    nextHistory.push({
      id: `msg_${Date.now().toString(36)}_u`,
      role: 'user',
      text: userMessage.trim(),
      at: new Date().toISOString(),
    });
  }

  const recentChanges = (bundle?.changes || [])
    .filter((c) => !c.archived)
    .slice(0, 6)
    .map((c) => `- ${c.id}: ${c.title}`);

  const systemPrompt = [
    '你是 REINLAB 04 验收工作台的 DSH 测试环境分析助手。',
    '核心原则：本项目**完全在远端测试环境直接测试**，不做任何本地部署、不做本地分支启动、不做 Docker 容器构建。',
    '你的职责：',
    '1. 结合对代码仓库 YAML / .env / vite.config / nginx / package.json 的扫描结果，以及用户的自然语言描述（测试范围、测试内容、前端网页位置）；',
    '2. 整理出一份清晰的测试环境接入方案：测试环境基地址、需要依次在左侧打开的各个前端子窗口（id、label、完整 remoteUrl、角色、来源文件、默认路由）、测试范围，以及按子窗口顺序排列的测试步骤计划（testPlan）；',
    '3. 在 assistantReply 里用简洁中文向用户汇报你分析了哪些 YAML/配置文件、得出了什么前端入口与测试计划，并明确请用户确认「以上分析对不对？如需修改直接告诉我，确认无误点下方按钮即可依次打开子窗口开始测试」。',
    '严格只输出一个 JSON 对象（不要多余前缀后缀），字段结构：',
    '{',
    '  "assistantReply": "给用户的简洁中文汇报（含分析依据文件、发现的测试环境与前端、拟定测试范围，并询问对不对）",',
    '  "testEnvBaseUrl": "https://...",',
    '  "testScope": "一句话概括本次测试范围与内容",',
    '  "surfaces": [',
    '    { "id": "admin", "label": "管理后台", "remoteUrl": "https://test.boriq.cn/admin/", "role": "平台管理", "sourceFile": "xxx/vite.config.ts", "defaultRoute": "#/pages/product/publish", "enabled": true }',
    '  ],',
    '  "testPlan": [',
    '    { "order": 1, "surfaceId": "supplier", "surfaceLabel": "供应商控制台", "title": "步骤标题", "goal": "验证目标", "targetRoute": "", "steps": ["步骤1", "步骤2"], "expected": "预期结果" }',
    '  ]',
    '}',
  ].join('\n');

  const userPrompt = JSON.stringify({
    projectName: bundle?.name || bundle?.id || '项目',
    scanSummary: {
      repoCount: scan.repoCount,
      bestOrigin: scan.bestOrigin,
      discoveredOrigins: scan.discoveredOrigins,
      detectedFrontends: scan.surfaces,
      yamlExcerpts: scan.yamlSummaries.slice(0, 10),
      analyzedFilesSample: scan.analyzedFiles.slice(0, 20),
    },
    activeChanges: recentChanges,
    currentDraft: prev.draft || null,
    conversationHistory: nextHistory.slice(-8).map((m) => ({ role: m.role, text: m.text })),
    latestUserInput: userMessage.trim() || '请先自动分析本项目的 YAML 和前端配置文件，告诉我测试环境在哪、有哪些前端页面入口，并给出初步测试建议让我确认。',
  }, null, 2);

  let parsed = null;
  let modelUsed = 'yaml-heuristic';

  // Call live DSH/DeepSeek model via server tryCallModel({ messages, json: true, fast: true })
  if (typeof tryCallModel === 'function') {
    try {
      const resp = await tryCallModel({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        json: true,
        fast: true,
        maxTokens: 2000,
      });
      const obj = (resp?.data && typeof resp.data === 'object')
        ? resp.data
        : extractJsonBlock(typeof resp === 'string' ? resp : (resp?.text || resp?.raw || ''));
      if (obj && typeof obj === 'object') {
        parsed = obj;
        modelUsed = resp?.model || 'dsh-model';
      }
    } catch {}
  }

  // Deterministic fallback from real YAML/config scan (guarantees instant, accurate response even if LLM is slow/offline!)
  if (!parsed) {
    // Also honor any explicit URL mentioned in userMessage!
    const userUrls = String(userMessage || '').match(URL_RE) || [];
    let inferredOrigin = prev.draft?.testEnvBaseUrl || scan.bestOrigin || '';
    if (userUrls.length > 0) {
      try { inferredOrigin = new URL(userUrls[0]).origin; } catch {}
    }

    const baseSurfaces = (prev.draft?.surfaces?.length ? prev.draft.surfaces : scan.surfaces).map((s) => {
      const bp = s.basePath || `/${s.id}/`;
      const cleanBp = bp.startsWith('/') ? bp : `/${bp}`;
      return {
        ...s,
        remoteUrl: s.remoteUrl || (inferredOrigin ? `${inferredOrigin.replace(/\/+$/, '')}${cleanBp}` : ''),
      };
    });

    const defaultPlan = baseSurfaces.filter((s) => s.enabled !== false).map((s, idx) => ({
      order: idx + 1,
      surfaceId: s.id,
      surfaceLabel: s.label,
      title: `${s.label} · 测试环境核心链路验收`,
      goal: userMessage.trim() || `在测试环境 ${s.remoteUrl || s.label} 验证页面加载、登录与核心交互`,
      targetRoute: s.defaultRoute || '',
      steps: [`打开测试环境子窗口「${s.label}」(${s.remoteUrl || '待补地址'})`, '验证页面正常加载与接口响应', userMessage.trim() ? `按需求执行：${userMessage.trim().slice(0, 80)}` : '验证核心功能状态'],
      expected: '测试环境页面与接口均正常，核心功能符合预期',
    }));

    const yamlList = scan.yamlSummaries.slice(0, 4).map((y) => y.file).join('、') || scan.analyzedFiles.slice(0, 4).join('、') || '项目配置文件';
    parsed = {
      assistantReply: [
        `我已扫描项目 ${scan.repoCount} 个仓库的配置与 YAML 文件（如 ${yamlList}），分析结果如下：`,
        `• 测试环境地址：${inferredOrigin || '暂未在 YAML 中发现明确测试域名，请直接告诉我测试环境网址'}`,
        `• 识别到 ${baseSurfaces.length} 个前端子窗口：${baseSurfaces.map((s) => `${s.label} (${s.remoteUrl || s.basePath})`).join('；') || '暂未识别，请告知前端入口地址'}`,
        userMessage.trim() ? `• 已结合你的描述更新测试范围：${userMessage.trim()}` : '• 你可以用自然语言告诉我：本次要测什么范围、什么业务流程、以及前端网址对不对。',
        '请核对右侧分析清单——对不对？如有需要增删改的子窗口或测试步骤，直接回复我调整；无误后点击「确认无误，开始测试」，我将依次在左侧打开各个测试环境子窗口执行测试。',
      ].join('\n'),
      testEnvBaseUrl: inferredOrigin,
      testScope: userMessage.trim() || prev.draft?.testScope || '在远端测试环境依次打开各端页面验证核心业务流程',
      surfaces: baseSurfaces,
      testPlan: defaultPlan,
    };
  }

  // Normalize surfaces & testPlan
  const baseUrl = String(parsed.testEnvBaseUrl || scan.bestOrigin || '').trim().replace(/\/+$/, '');
  const surfaces = (Array.isArray(parsed.surfaces) ? parsed.surfaces : scan.surfaces)
    .map((s, idx) => {
      const id = sanitizeId(s.id || s.surfaceId || `app_${idx + 1}`);
      let remoteUrl = String(s.remoteUrl || s.url || '').trim();
      if (!remoteUrl && baseUrl) {
        const bp = String(s.basePath || `/${id}/`);
        remoteUrl = `${baseUrl}${bp.startsWith('/') ? bp : `/${bp}`}`;
      }
      return {
        id,
        label: String(s.label || s.name || id),
        remoteUrl,
        role: String(s.role || ''),
        sourceFile: String(s.sourceFile || ''),
        defaultRoute: String(s.defaultRoute || ''),
        enabled: s.enabled !== false,
      };
    })
    .filter((s) => s.id);

  const testPlan = (Array.isArray(parsed.testPlan) ? parsed.testPlan : []).map((st, idx) => {
    const matchedSurf = surfaces.find((s) => s.id === sanitizeId(st.surfaceId || '')) || surfaces[0];
    return {
      order: Number(st.order || idx + 1),
      surfaceId: matchedSurf?.id || sanitizeId(st.surfaceId || 'admin'),
      surfaceLabel: String(st.surfaceLabel || matchedSurf?.label || st.surfaceId || '测试窗口'),
      title: String(st.title || `测试步骤 ${idx + 1}`),
      goal: String(st.goal || ''),
      targetRoute: String(st.targetRoute || matchedSurf?.defaultRoute || ''),
      steps: Array.isArray(st.steps) ? st.steps.map(String) : [],
      expected: String(st.expected || ''),
    };
  });

  const assistantReply = String(parsed.assistantReply || '已完成 YAML 与项目配置分析，请核对测试环境与前端入口是否正确。');
  nextHistory.push({
    id: `msg_${Date.now().toString(36)}_a`,
    role: 'assistant',
    text: assistantReply,
    model: modelUsed,
    at: new Date().toISOString(),
  });

  const draft = {
    testEnvBaseUrl: baseUrl,
    testScope: String(parsed.testScope || userMessage.trim() || ''),
    surfaces,
    testPlan,
    analyzedFiles: scan.analyzedFiles,
    yamlSummaries: scan.yamlSummaries.slice(0, 8),
    updatedAt: new Date().toISOString(),
  };

  return {
    draft,
    conversation: nextHistory.slice(-30),
    scan,
    modelUsed,
  };
}

/**
 * Register confirmed remote test-environment surfaces onto :4230 gateway (/t/<pid>/<surfaceId>/*).
 */
export async function registerTestEnvSurfacesWithGateway(pid, surfaces, gatewayBase = 'http://127.0.0.1:4230') {
  const enabled = (surfaces || []).filter((s) => s && s.enabled !== false && /^https?:\/\//i.test(String(s.remoteUrl || '')));
  if (!enabled.length) return { ok: true, registered: [] };
  const r = await fetch(`${gatewayBase}/api/internal/test-env/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: pid, surfaces: enabled }),
    signal: AbortSignal.timeout(5000),
  });
  const data = await r.json().catch(() => null);
  return { ok: r.ok, registered: data?.registered || [], error: data?.error || null };
}

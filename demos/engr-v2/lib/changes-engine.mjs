// ENGR v3 · Lightweight Change Order Engine (02 研讨与拍板 PLAN) + Project-Adaptive Verify Surfaces
// Replaces bureaucratic static PRD maintenance with: Drop Material → Impact Scope → 2-3 Decisions → Approve & Build.
import fs from 'node:fs';
import path from 'node:path';

function readTextSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

function detectPortFromRepo(repoPath) {
  for (const fname of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
    const txt = readTextSafe(path.join(repoPath, fname));
    if (!txt) continue;
    const m = txt.match(/port\s*:\s*(?:Number\([^)]*\)\s*\|\|\s*)?(\d{3,5})/);
    if (m) return Number(m[1]);
  }
  const pkg = readTextSafe(path.join(repoPath, 'package.json'));
  const pm = pkg.match(/--port\s+(\d{3,5})|PORT=(\d{3,5})/);
  if (pm) return Number(pm[1] || pm[2]);
  return null;
}

function detectWorkspaceQaUrls(repos) {
  if (!repos.length || !repos[0]?.path) return null;
  const wsRoot = path.dirname(repos[0].path);
  const qaFile = path.join(wsRoot, 'qa-runner', 'plans.urls.mjs');
  const txt = readTextSafe(qaFile);
  if (!txt) return null;
  const baseMatch = txt.match(/const\s+BASE\s*=\s*["'`](https?:\/\/[^"'`]+)["'`]/);
  return { base: baseMatch?.[1] || '', raw: txt };
}

const SURF_PREFIX_BY_KEY = {
  admin: '/admin',
  mall: '/mall',
  store: '/store',
  supplier: '/supplier',
};

// Discover every real route from UI repos' UniApp pages.json so AI knows exact pages (e.g. product/candidate vs product/published)
export function discoverProjectRoutes(bundle) {
  const repos = bundle?.repos || [];
  const surfaces = bundle?.verifySurfaces || [];
  const routes = [];
  for (const r of repos) {
    const name = String(r.name || '');
    const lower = name.toLowerCase();
    const surfKey = /admin-console/.test(lower) ? 'admin'
      : /mall-miniapp/.test(lower) ? 'mall'
      : /store-console/.test(lower) ? 'store'
      : /supply-console/.test(lower) ? 'supplier'
      : '';
    if (!surfKey || !r.path) continue;
    const prefix = SURF_PREFIX_BY_KEY[surfKey] || `/${surfKey}`;
    const sf = surfaces.find((s) => s.surfaceKey === surfKey || s.repoName === name);
    const pjPath = path.join(r.path, 'src', 'pages.json');
    const txt = readTextSafe(pjPath);
    if (!txt) continue;
    try {
      const pj = JSON.parse(txt);
      for (const p of (pj.pages || [])) {
        if (!p?.path || /pages\/login\//.test(p.path)) continue;
        const hash = `#/${p.path}`;
        const title = String(p.style?.navigationBarTitleText || p.path).trim();
        routes.push({
          surfaceId: sf?.id || `surf-${r.id}`,
          surfaceKey: surfKey,
          surfaceLabel: sf?.label || surfKey,
          route: `${prefix}/${hash}`,
          hash,
          title,
        });
      }
    } catch {}
  }
  return routes;
}

export function buildVerifySurfaces(bundle) {
  const repos = bundle?.repos || [];
  const custom = Array.isArray(bundle?.customVerifySurfaces) ? bundle.customVerifySurfaces : [];

  // 1. Highest priority: DSH-analyzed & user-confirmed remote test-environment sub-windows (pure test env, zero local!)
  if (
    bundle?.testEnvConfig?.initialized
    && Array.isArray(bundle.testEnvConfig.surfaces)
    && bundle.testEnvConfig.surfaces.length > 0
  ) {
    const confirmed = bundle.testEnvConfig.surfaces
      .filter((s) => s && s.enabled !== false && s.id)
      .map((s) => {
        const proxyUrl = s.proxyUrl || `/t/${bundle.id}/${s.id}/`;
        const remoteUrl = s.remoteUrl || '';
        const lower = `${s.id} ${s.label || ''} ${s.role || ''}`.toLowerCase();
        const isMobile = /miniapp|mall|h5|mobile|c 端|c端/.test(lower) && !/admin|console|管理/.test(lower);
        return {
          id: s.id,
          kind: isMobile ? 'frontend' : 'admin',
          surfaceKey: s.id,
          label: s.label || s.id,
          sub: remoteUrl || s.role || '远端测试环境',
          badge: 'TEST ENV',
          sourceMode: 'remote',
          device: isMobile ? 'mobile' : 'desktop',
          url: proxyUrl,
          remoteUrl,
          externalUrl: remoteUrl || proxyUrl,
          role: s.role || '',
          sourceFile: s.sourceFile || '',
          isRemoteTestEnv: true,
        };
      });
    const seenConfirmed = new Set(confirmed.map((x) => x.id));
    for (const c of custom) {
      if (c && c.url && !seenConfirmed.has(c.id)) {
        confirmed.push(c);
        seenConfirmed.add(c.id);
      }
    }
    return confirmed;
  }

  // 2. Pre-init fallback: pure remote test-environment discovery only (NO local Worktree H5, NO local builds, NO PGlite, NO 127.0.0.1 dev servers)
  const discovered = [];
  const qa = detectWorkspaceQaUrls(repos);
  const uiRepos = repos.filter((r) => r.layer === 'ui' || fs.existsSync(path.join(r.path || '', 'package.json')));

  for (const r of uiRepos) {
    const name = String(r.name || '');
    const lower = name.toLowerCase();

    if (qa && /admin-console/.test(lower)) {
      discovered.push({
        id: `surf-${r.id}-dash`,
        kind: 'admin',
        surfaceKey: 'admin',
        label: '管理后台',
        sub: qa.base ? `${qa.base}/admin/` : `${name} · 远端测试环境`,
        badge: 'TEST ENV',
        sourceMode: 'remote',
        isRemoteTestEnv: true,
        device: 'desktop',
        url: '/admin/#/pages/dashboard/index',
        remoteUrl: qa.base ? `${qa.base}/admin/` : '',
        externalUrl: qa.base ? `${qa.base}/admin/#/pages/dashboard/index` : '/admin/#/pages/dashboard/index',
        repoName: name,
        apiPrefix: '/admin/api',
      });
    } else if (qa && /mall-miniapp/.test(lower)) {
      discovered.push({
        id: `surf-${r.id}`,
        kind: 'frontend',
        surfaceKey: 'mall',
        label: '商城前台 · C 端 H5',
        sub: qa.base ? `${qa.base}/mall/` : `${name} · 远端测试环境`,
        badge: 'TEST ENV',
        sourceMode: 'remote',
        isRemoteTestEnv: true,
        device: 'mobile',
        url: '/mall/#/pages/home/home',
        remoteUrl: qa.base ? `${qa.base}/mall/` : '',
        externalUrl: qa.base ? `${qa.base}/mall/#/pages/home/home` : '/mall/#/pages/home/home',
        repoName: name,
        apiPrefix: '/mall/api',
      });
    } else if (qa && /store-console/.test(lower)) {
      discovered.push({
        id: `surf-${r.id}`,
        kind: 'admin',
        surfaceKey: 'store',
        label: '门店控制台',
        sub: qa.base ? `${qa.base}/store/` : `${name} · 远端测试环境`,
        badge: 'TEST ENV',
        sourceMode: 'remote',
        isRemoteTestEnv: true,
        device: 'desktop',
        url: '/store/#/pages/dashboard/index',
        remoteUrl: qa.base ? `${qa.base}/store/` : '',
        externalUrl: qa.base ? `${qa.base}/store/#/pages/dashboard/index` : '/store/#/pages/dashboard/index',
        repoName: name,
        apiPrefix: '/store/api',
      });
    } else if (qa && /supply-console/.test(lower)) {
      discovered.push({
        id: `surf-${r.id}`,
        kind: 'admin',
        surfaceKey: 'supplier',
        label: '供应商端',
        sub: qa.base ? `${qa.base}/supplier/` : `${name} · 远端测试环境`,
        badge: 'TEST ENV',
        sourceMode: 'remote',
        isRemoteTestEnv: true,
        device: 'desktop',
        url: '/supplier/#/pages/product/list',
        remoteUrl: qa.base ? `${qa.base}/supplier/` : '',
        externalUrl: qa.base ? `${qa.base}/supplier/#/pages/product/list` : '/supplier/#/pages/product/list',
        repoName: name,
        apiPrefix: '/supplier/api',
      });
    }
  }

  // Merge user-configured custom surfaces for THIS project (dedup by id)
  const seen = new Set(discovered.map((x) => x.id));
  for (const c of custom) {
    if (c && c.url && !seen.has(c.id)) {
      discovered.push(c);
      seen.add(c.id);
    }
  }

  return discovered;
}

export function buildDefaultChanges() {
  // Zero fake/seed changes: real projects start clean and only hold real user-submitted Change Orders.
  return [];
}

function normalizeGrillDecisions(rawList, fallback) {
  const src = Array.isArray(rawList) && rawList.length ? rawList : fallback;
  return src.slice(0, 3).map((q, i) => {
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const keys = ['A', 'B', 'C'];
    const opts = keys.map((k, idx) => {
      const item = rawOpts[idx];
      if (item && typeof item === 'object') {
        return {
          key: k,
          text: String(item.text || item.label || '').trim().slice(0, 22) || `方案 ${k}`,
          recommended: Boolean(item.recommended),
        };
      }
      const txt = String(item || '').trim();
      const isRec = /推荐/.test(txt) || idx === 0;
      const clean = txt.replace(/[（(]?\s*推荐\s*[)）]?/g, '').trim().slice(0, 22);
      return { key: k, text: clean || (idx === 0 ? '推荐默认方案' : idx === 1 ? '最小改动方案' : '扩展兼容方案'), recommended: isRec };
    });
    if (!opts.some((o) => o.recommended)) opts[0].recommended = true;
    const recKey = opts.find((o) => o.recommended)?.key || 'A';
    return {
      id: String(q.id || `Q${i + 1}`),
      question: String(q.question || '').trim().slice(0, 36),
      options: opts,
      recommended: recKey,
      chosenKey: '',
      chosen: '',
      customText: '',
    };
  }).filter((q) => q.question);
}

function buildMultimodalContent(payloadObj, imageDataUrl) {
  const jsonText = JSON.stringify(payloadObj);
  if (!imageDataUrl) return jsonText;
  return [
    { type: 'text', text: jsonText },
    { type: 'image_url', image_url: { url: imageDataUrl } },
  ];
}

export async function analyzeNewChange({ bundle, rawText, channelLabel, author, imageUrl, imageDataUrl = '', fileName, tryCallModel }) {
  const repos = bundle?.repos || [];
  const lockedRules = (bundle?.graph?.nodes || []).filter((n) => n.kind === 'rule' && n.locked);
  const repoDigest = repos.slice(0, 26).map((r) => ({
    name: r.name,
    layer: r.layer,
    role: r.role,
    modules: (bundle.archifyMap?.[r.id]?.nodes || []).slice(0, 4).map((n) => n.label),
  }));

  const llmRes = await tryCallModel({
    json: true,
    maxTokens: 2400,
    system: `你是 ReinLab ENGR 的资深架构拍板官（Grill + Plan 模式）。${imageDataUrl ? '【重要】用户附带了需求截图（含红框/标注/文字），请仔细识别截图中的界面区域、控件文字与标注要求，结合文字需求一起分析！' : ''}
你的职责是先让用户看清「你理解的需求、目标、基于真实代码准备怎么改」，再只问真正值得拍板的高杠杆问题：
1. brief（展示给用户的需求理解卡，通透精简，**核心词必须用 **加粗** 标出**）：
   - requirement：用 1~2 句话复述用户真实诉求与现状问题（≤55字）；
   - goal：1 句话说明要达成的业务/体验目标（≤40字）；
   - approach：2~3 句话说明基于真实代码的改造思路、波及模块与核心技术做法（≤110字）；
2. impact：波及 repos、真实 files（严格以全仓代码侦察到的真实文件路径为准，绝不编造不存在的 .tsx/.less 路径！）、sharedRisks（≤3条，每条 ≤26字）、ruleWarnings（≤3条）；
3. decisions（Grill-Me 拍板题，1~3 题）：
   - 【严禁在纯前端像素、边距、微弱样式细节上抠题！】非关键 UI 细节直接采用行业最佳实践默认方案；
   - 只问真正影响**业务口径、接口契约、数据来源、权限/状态流转或交互主路径**的高价值分歧；
   - 若需求本身非常清晰（如纯样式修复/单点明确改动），只出 1~2 道最高价值确认题即可；
   - 每题提供严格 3 个选项 A/B/C（每个 ≤16 字），恰好 1 个 recommended:true；
4. plan：summary（1句话≤36字）、briefMarkdown（2~4行通透要点，关键内容用 **加粗**）、checklist（3~4条）、worktreeSplits（**默认不拆卡！只输出 1 条统一主任务**，在 repos 数组列出全部真实涉事仓，repoName 填主入口仓，title/summary 概括整张单要做的事，allowPaths 填允许路径）。
严格返回 JSON：
{"title":"≤18字","aiSummary":"1句话≤32字","brief":{"requirement":"","goal":"","approach":""},"impact":{"repos":[""],"files":[""],"sharedRisks":[""],"ruleWarnings":[{"ruleId":"","severity":"warn|pass","text":""}]},"decisions":[{"id":"Q1","question":"≤26字高价值问题","options":[{"key":"A","text":"≤16字","recommended":true},{"key":"B","text":"≤16字","recommended":false},{"key":"C","text":"≤16字","recommended":false}]}],"plan":{"summary":"","briefMarkdown":"","checklist":[""],"worktreeSplits":[{"repoName":"","repos":[""],"title":"","summary":"≤32字说明此统一任务做什么","allowPaths":["src/"],"order":1}]}}`,
    messages: [{
      role: 'user',
      content: buildMultimodalContent({
        rawText,
        channelLabel,
        author,
        hasScreenshot: Boolean(imageDataUrl || imageUrl),
        fileName: fileName || '',
        repos: repoDigest,
        lockedRules: lockedRules.map((r) => ({ id: r.id, label: r.label, summary: r.summary })),
      }, imageDataUrl),
    }],
  });

  const d = llmRes?.data || {};
  const fallbackRepos = repos.slice(0, 2).map((r) => r.name);
  const impactRepos = Array.isArray(d.impact?.repos) && d.impact.repos.length ? d.impact.repos.map(String) : fallbackRepos;
  const fallbackDecisions = [
    {
      id: 'Q1',
      question: '改动范围仅限当前端上页面还是同步改接口？',
      options: [
        { key: 'A', text: '仅改端上布局与组件样式', recommended: true },
        { key: 'B', text: '端上联动 BFF 补齐字段/入参', recommended: false },
        { key: 'C', text: '同步升级底层中台契约', recommended: false },
      ],
    },
    {
      id: 'Q2',
      question: '公共组件或同类页面是否同步生效？',
      options: [
        { key: 'A', text: '仅当前页面局部生效，防误伤', recommended: true },
        { key: 'B', text: '抽象可选 props 供其他页复用', recommended: false },
        { key: 'C', text: '全站同类列表统一升级', recommended: false },
      ],
    },
  ];
  const brief = {
    requirement: String(d.brief?.requirement || `解决「${rawText.split('\n')[0].slice(0, 48)}」的当前痛点。`),
    goal: String(d.brief?.goal || `在不破坏既有功能的前提下，快速交付**清晰可用、可验证**的改动。`),
    approach: String(d.brief?.approach || `围绕 **${impactRepos.join(' / ')}** 定位真实源码完成最小精准改造，并通过编译校验与 04 验收台实测。`),
  };
  return {
    title: String(d.title || rawText.split(/[。！？\n]/)[0] || fileName || '新变更任务').trim().slice(0, 36),
    aiSummary: String(d.aiSummary || `扫描 ${repos.length} 仓拓扑完成，波及 ${impactRepos.join('、')}，请确认核心取舍。`),
    brief,
    round: 1,
    impact: {
      repos: impactRepos,
      files: Array.isArray(d.impact?.files) ? d.impact.files.map(String).slice(0, 10) : [],
      sharedRisks: Array.isArray(d.impact?.sharedRisks) ? d.impact.sharedRisks.map(String).slice(0, 4) : [],
      ruleWarnings: Array.isArray(d.impact?.ruleWarnings) && d.impact.ruleWarnings.length
        ? d.impact.ruleWarnings.slice(0, 4).map((w) => ({
          ruleId: String(w.ruleId || lockedRules[0]?.id || 'RULE'),
          severity: w.severity === 'pass' ? 'pass' : 'warn',
          text: String(w.text || ''),
        }))
        : lockedRules.slice(0, 2).map((r) => ({ ruleId: r.id, severity: 'warn', text: `需核对铁律：${r.label}` })),
    },
    decisions: normalizeGrillDecisions(d.decisions, fallbackDecisions),
    plan: (() => {
      const rawSplits = Array.isArray(d.plan?.worktreeSplits) && d.plan.worktreeSplits.length
        ? d.plan.worktreeSplits.slice(0, 4).map((s, idx) => {
          const itemRepos = [...new Set([
            ...(Array.isArray(s.repos) ? s.repos.map(String) : []),
            String(s.repoName || ''),
          ].filter(Boolean))];
          return {
            repoName: itemRepos[0] || impactRepos[0] || '',
            repos: itemRepos.length ? itemRepos : [impactRepos[0] || ''].filter(Boolean),
            title: String(s.title || d.title || '统一需求落地'),
            summary: String(s.summary || d.plan?.summary || ''),
            allowPaths: Array.isArray(s.allowPaths) && s.allowPaths.length ? s.allowPaths.map(String) : ['src/'],
            order: Number(s.order || idx + 1),
          };
        })
        : [];
      const mergedRepos = [...new Set([
        ...rawSplits.flatMap((s) => s.repos || [s.repoName]),
        ...impactRepos,
      ].filter(Boolean))].slice(0, 4);
      const mergedAllow = [...new Set(rawSplits.flatMap((s) => s.allowPaths || []))];
      const unifiedSplit = {
        repoName: mergedRepos[0] || impactRepos[0] || '',
        repos: mergedRepos,
        title: String(rawSplits[0]?.title || d.title || rawText.split(/[。！？\n]/)[0] || '统一需求落地').trim().slice(0, 36),
        summary: String(d.plan?.summary || rawSplits[0]?.summary || '单卡跨仓连续落地并自检').trim(),
        allowPaths: mergedAllow.length ? mergedAllow : ['src/'],
        order: 1,
      };
      return {
        summary: String(d.plan?.summary || '默认单卡跨仓连续落地（单 DSH 会话一次改完涉事仓），保证向后兼容与编译通过。'),
        briefMarkdown: String(d.plan?.briefMarkdown || `- **核心目标**：${brief.goal}\n- **实施路径**：${brief.approach}`),
        checklist: Array.isArray(d.plan?.checklist) && d.plan.checklist.length
          ? d.plan.checklist.map(String).slice(0, 6)
          : ['定位真实源码完成精准改造', '跑通类型检查与本地构建', '合流集成分支进入 04 验收台实测'],
        worktreeSplits: [unifiedSplit],
      };
    })(),
  };
}

// Point 4: Grill-Me "下一步" — AI decides whether another round of clarifying questions is needed, or converges into Plan -> To Spec!
export async function grillNextRound({ bundle, change, answers = {}, imageDataUrl = '', tryCallModel }) {
  const currentRound = Number(change.round || 1);
  const answeredSummary = (change.decisions || []).map((q) => {
    const ans = answers[q.id];
    const chosen = ans?.text || ans || q.chosen || '';
    return `${q.id} (${q.question}) → ${chosen}`;
  });

  // Cap at 2 rounds max: avoid dragging users through 3 rounds of UI nitpicks!
  const forceFinalize = currentRound >= 2;

  const llmRes = await tryCallModel({
    json: true,
    maxTokens: 2200,
    system: `你是 ReinLab ENGR 的 Grill + Plan 拍板裁判。${imageDataUrl ? '【重要】随附了用户上传的需求原图，请直接看图理解截图细节与标注！' : ''}
用户刚回答完第 ${currentRound} 轮拍板题，请严格判断：
- 【强约束】绝大多数需求在第 1 轮回答完后就应该收敛出可执行 Plan（needMoreRound: false）！严禁为了前端列宽/间距/省略号/颜色等细枝末节追问第 2 轮！
- 只有当存在**无法自行合理推断的业务语义矛盾或接口契约硬缺失**（且当前轮次 < 2）时，才返回 needMoreRound: true 并最多出 1~2 道高杠杆题；
- 当 needMoreRound: false 时，必须产出**简洁通透、重点用 **加粗** 标注的执行计划（plan）**：
  - summary：1 句话总纲（≤36字）；
  - briefMarkdown：3~4 行极简清晰计划（每行用 **关键词** 加粗核心做法、改动文件、验收口径，让用户 5 秒看懂）；
  - worktreeSplits：**默认不拆卡！只输出 1 条统一 To Spec 任务**（由单个连续 DSH 会话跨仓一次改完，效率最高）；在 repos 数组列出全部真实涉事仓，repoName 填主入口仓，title、summary（≤32字）、allowPaths（必须基于真实存在路径，不确定就用 ["src/"]）。除非用户明确要求按模块拆成多张卡，否则严禁拆多卡！
${forceFinalize ? '注意：已达最大轮次，本轮必须返回 needMoreRound: false 并收敛最终 Plan！' : ''}
严格返回 JSON：
{"needMoreRound":false,"reason":"1句话说明收敛依据或为何追问","nextQuestions":[{"id":"Q3","question":"≤26字","options":[{"key":"A","text":"≤16字","recommended":true},{"key":"B","text":"≤16字","recommended":false},{"key":"C","text":"≤16字","recommended":false}]}],"plan":{"summary":"1句话总纲","briefMarkdown":"- **改什么**：...\\n- **怎么改**：...\\n- **怎么验**：...","checklist":["≤26字"],"features":[{"id":"F-001","title":"简短条款标题","acceptance":"可客观验证的完成标准","verifyCmd":""}],"worktreeSplits":[{"repoName":"","repos":[""],"title":"","summary":"≤32字","allowPaths":["src/"],"order":1}]}}`,
    messages: [{
      role: 'user',
      content: buildMultimodalContent({
        round: currentRound,
        title: change.title,
        rawText: change.rawText,
        brief: change.brief,
        codeTrace: change.codeTrace,
        impact: change.impact,
        historyDecisions: change.decisionHistory || [],
        currentAnswers: answeredSummary,
        currentPlan: change.plan,
      }, imageDataUrl),
    }],
  });

  const d = llmRes?.data || {};
  const needMoreRound = !forceFinalize && Boolean(d.needMoreRound) && Array.isArray(d.nextQuestions) && d.nextQuestions.length > 0;
  const nextQuestions = needMoreRound
    ? normalizeGrillDecisions(
        d.nextQuestions.map((q, idx) => ({ ...q, id: q.id || `R${currentRound + 1}-Q${idx + 1}` })),
        []
      )
    : [];

  const rawSplits = Array.isArray(d.plan?.worktreeSplits) && d.plan.worktreeSplits.length
    ? d.plan.worktreeSplits
    : (change.plan?.worktreeSplits || []);
  const allSplitRepos = [...new Set([
    ...rawSplits.flatMap((s) => [...(Array.isArray(s.repos) ? s.repos : []), s.repoName]),
    ...(change.impact?.repos || []),
  ].map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 4);
  const allSplitAllows = [...new Set(rawSplits.flatMap((s) => (Array.isArray(s.allowPaths) ? s.allowPaths : [])).map(String).filter(Boolean))];
  const rawFeatures = Array.isArray(d.plan?.features) && d.plan.features.length
    ? d.plan.features
        .map((f, i) => ({
          id: String(f?.id || `F-${String(i + 1).padStart(3, '0')}`).trim(),
          title: String(f?.title || '').trim().slice(0, 140),
          acceptance: String(f?.acceptance || f?.title || '').trim().slice(0, 360),
          ...(f?.verifyCmd ? { verifyCmd: String(f.verifyCmd).trim().slice(0, 200) } : {}),
          passes: false,
        }))
        .filter((f) => f.title)
    : (Array.isArray(change.plan?.features) ? change.plan.features : []);
  const plan = d.plan?.summary ? {
    summary: String(d.plan.summary),
    briefMarkdown: String(d.plan.briefMarkdown || change.plan?.briefMarkdown || `- **执行总纲**：${d.plan.summary}`),
    checklist: Array.isArray(d.plan.checklist) && d.plan.checklist.length ? d.plan.checklist.map(String).slice(0, 5) : (change.plan?.checklist || []),
    features: rawFeatures,
    worktreeSplits: [{
      repoName: String(rawSplits[0]?.repoName || allSplitRepos[0] || change.impact?.repos?.[0] || ''),
      repos: allSplitRepos.length ? allSplitRepos : [String(change.impact?.repos?.[0] || '')].filter(Boolean),
      title: String(change.title || rawSplits[0]?.title || '统一需求落地'),
      summary: String(d.plan.summary || rawSplits[0]?.summary || ''),
      allowPaths: allSplitAllows.length ? allSplitAllows : ['src/'],
      order: 1,
    }],
  } : change.plan;

  return {
    needMoreRound,
    nextRound: needMoreRound ? currentRound + 1 : currentRound,
    reason: String(d.reason || (needMoreRound ? '存在关键业务/契约歧义，补充一轮确认。' : '核心决策已闭环，已生成可执行 Plan，确认顺序后即可派发 To Spec。')),
    nextQuestions,
    plan,
  };
}

export async function refineChangePlan({ bundle, change, answers = {}, message = '', tryCallModel }) {
  const chosenSummary = Object.entries(answers).map(([k, v]) => `${k}: ${v}`).join('；');
  const promptText = [chosenSummary, message].filter(Boolean).join(' | ');
  const llmRes = await tryCallModel({
    json: true,
    maxTokens: 1400,
    system: `你是 ReinLab ENGR 架构研讨 Agent。按用户拍板收敛极简方案，每条只用 1 句话（≤28字）。严格返回 JSON：
{"reply":"1句话确认","plan":{"summary":"1句话方案","checklist":["每条≤28字"],"features":[{"id":"F-001","title":"条款标题","acceptance":"可客观验证的完成标准"}],"worktreeSplits":[{"repoName":"","title":"","allowPaths":["src/"]}]}}`,
    messages: [{
      role: 'user',
      content: JSON.stringify({
        changeTitle: change.title,
        rawText: change.rawText,
        impact: change.impact,
        decisions: change.decisions,
        userUpdate: promptText,
      }),
    }],
  });
  const d = llmRes?.data || {};
  return {
    reply: String(d.reply || `已收敛方案，可直接点「拍板开干」。`),
    plan: d.plan?.summary ? {
      summary: String(d.plan.summary),
      checklist: Array.isArray(d.plan.checklist) && d.plan.checklist.length ? d.plan.checklist.map(String) : change.plan.checklist,
      features: Array.isArray(d.plan.features) && d.plan.features.length ? d.plan.features : (change.plan?.features || []),
      worktreeSplits: Array.isArray(d.plan.worktreeSplits) && d.plan.worktreeSplits.length ? d.plan.worktreeSplits : change.plan.worktreeSplits,
    } : change.plan,
  };
}

// Automatically distill a reusable 1-sentence System Iron Law on approve/merge (no manual user form!)
export async function autoDistillIronLaw({ bundle, change = null, task = null, tryCallModel }) {
  const existingRules = (bundle.graph?.nodes || []).filter((n) => n.kind === 'rule');
  const existingText = existingRules.map((r) => `${r.label}：${r.summary}`).join('\n');
  const contextPayload = change ? {
    source: change.id,
    title: change.title,
    decisions: (change.decisions || []).filter((d) => d.chosen).map((d) => `${d.question} → ${d.chosen}`),
    planSummary: change.plan?.summary || '',
    repos: change.impact?.repos || [],
  } : {
    source: task?.id || 'TASK',
    title: task?.title || '',
    spec: String(task?.specDoc || '').slice(0, 300),
    allowPaths: task?.scope?.allowPaths || [],
  };

  const llmRes = await tryCallModel({
    json: true,
    maxTokens: 400,
    system: `你是 ReinLab ENGR 系统铁律提炼引擎。判断这次拍板或合入是否沉淀出一条可复用给未来迭代的架构铁律。
规则：
1. 若已有铁律已覆盖，或只是纯一次性小改，返回 {"shouldAdd":false}；
2. 否则提炼 1 条极简铁律：title ≤16字，summary 用 1 句话（≤32字）说清边界。
严格返回 JSON：{"shouldAdd":true|false,"title":"","summary":""}`,
    messages: [{
      role: 'user',
      content: JSON.stringify({ existingRules: existingText, event: contextPayload }),
    }],
  });

  const d = llmRes?.data;
  if (!d || !d.shouldAdd || !String(d.title || '').trim()) return null;
  const cleanTitle = String(d.title).trim().replace(/^铁律[：:]\s*/, '').slice(0, 20);
  const label = `铁律：${cleanTitle}`;
  // Deduplicate by title/similarity
  if (existingRules.some((r) => r.label === label || String(r.summary || '').includes(cleanTitle))) {
    return null;
  }

  const newNodeId = `KG-RULE-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const targetRepo = change
    ? (bundle.repos || []).find((r) => (change.impact?.repos || []).includes(r.name))
    : (bundle.repos || []).find((r) => r.id === task?.repoId);
  const targetNode = (bundle.graph?.nodes || []).find((n) => n.repoId === targetRepo?.id) || bundle.graph?.nodes?.[0];
  const ruleNode = {
    id: newNodeId,
    label,
    kind: 'rule',
    repoId: targetRepo?.id || bundle.repos?.[0]?.id || '',
    summary: String(d.summary || cleanTitle).trim().slice(0, 60),
    locked: true,
    autoDistilled: true,
    sourceId: change?.id || task?.id || '',
    distilledAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
  };
  bundle.graph.nodes.push(ruleNode);
  if (targetNode) {
    bundle.graph.edges.push({ id: `E-${bundle.graph.edges.length + 1}`, from: newNodeId, to: targetNode.id, label: '自动提炼' });
  }
  if (change) {
    change.lockedRuleIds = [...new Set([...(change.lockedRuleIds || []), newNodeId])];
  }
  return ruleNode;
}

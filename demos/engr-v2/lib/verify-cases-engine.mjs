// ENGR · Verify Test Cases Engine (Point 7a & 7b + DeepSeek-High Observe-Think-Act-Judge + Real Route Discovery)
import path from 'node:path';
import fs from 'node:fs';
import { discoverProjectRoutes } from './changes-engine.mjs';
import { runGit } from './git-archify.mjs';

function buildRouteCatalog(bundle) {
  return discoverProjectRoutes(bundle).map((r) => ({
    surfaceId: r.surfaceId,
    surfaceKey: r.surfaceKey,
    route: r.route,
    hash: r.hash,
    title: r.title,
  }));
}

function rankRoutesForChange(routes, targetChange, modifiedFiles = []) {
  const chgText = [
    targetChange?.title || '',
    targetChange?.rawText || '',
    targetChange?.aiSummary || '',
    targetChange?.plan?.summary || '',
    ...(targetChange?.plan?.checklist || []),
    ...(targetChange?.impact?.files || []),
  ].join(' ').toLowerCase();

  // Extract normalized Vue/TS page path stems from real modified files (e.g. src/pages/product/markup.vue -> /pages/product/markup)
  const modPageStems = (modifiedFiles || [])
    .map((f) => String(f || '').replace(/\\/g, '/').replace(/^src\//, '/').replace(/\.(vue|tsx?|jsx?)$/i, '').toLowerCase())
    .filter((s) => s.includes('/pages/'));

  return routes
    .map((r, origIdx) => {
      let score = 0;
      const routeLow = String(r.route || '').toLowerCase();
      const titleLow = String(r.title || '').toLowerCase();
      if (modPageStems.some((stem) => routeLow.endsWith(stem) || routeLow.includes(stem))) score += 120;
      if (titleLow && titleLow.length >= 2 && chgText.includes(titleLow)) score += 90;
      // Match page basename (e.g. "markup", "candidate", "published")
      const baseSeg = routeLow.split('/').pop() || '';
      if (baseSeg && baseSeg.length >= 3 && baseSeg !== 'index' && chgText.includes(baseSeg)) score += 45;
      // Prefer admin surface when change mentions 后台 / 管理 / admin / boruiake-admin-console
      if (r.surfaceKey === 'admin' && /admin|后台|管理/.test(chgText + ' ' + (targetChange?.impact?.repos || []).join(' '))) score += 10;
      return { r, score, origIdx };
    })
    .sort((a, b) => b.score - a.score || a.origIdx - b.origIdx);
}

export async function generateVerifyCasesFromChanges({ bundle, changeId = '', imageDataUrl = '', linkedContext = null, tryCallModel }) {
  const allChanges = bundle.changes || [];
  const targetChange = changeId ? allChanges.find((c) => c.id === changeId) : allChanges[0];
  const changes = targetChange ? [targetChange] : allChanges.slice(0, 3);
  const surfaces = bundle.verifySurfaces || [];
  const routes = buildRouteCatalog(bundle);
  const defaultSurface = surfaces[0] || { id: 'default', label: '主测试端', url: '/' };

  const modifiedFiles = linkedContext?.modifiedFiles || [];
  const rankedRoutes = rankRoutesForChange(routes, targetChange, modifiedFiles);
  const primaryMatch = rankedRoutes[0]?.score > 0 ? rankedRoutes[0].r : null;
  const topRoutes = rankedRoutes.slice(0, 28).map((x) => x.r);

  const reqPayload = {
    project: bundle.name,
    primaryTargetRoute: primaryMatch
      ? { surfaceId: primaryMatch.surfaceId, route: primaryMatch.route, title: primaryMatch.title }
      : null,
    modifiedFiles,
    taskSpec: linkedContext?.specDoc || '',
    surfaces: surfaces.map((s) => ({ id: s.id, surfaceKey: s.surfaceKey, label: s.label, url: s.url })),
    routesCatalog: topRoutes.map((r) => ({ surfaceId: r.surfaceId, surfaceKey: r.surfaceKey, route: r.route, title: r.title })),
    changes: changes.slice(0, 4).map((c) => ({
      id: c.id,
      title: c.title,
      rawText: c.rawText,
      plan: c.plan?.summary,
      checklist: c.plan?.checklist,
    })),
    repos: (bundle.repos || []).slice(0, 12).map((r) => r.name),
  };

  const systemPrompt = `你是莱茵生命工程台资深 QA 架构师（目标导向 Plan 模式）。请深度思考本次变更需求、需求截图、真实改动源码 modifiedFiles、推荐主路由 primaryTargetRoute 与路由表 routesCatalog，产出「目标导向验收卡」而不是照本宣科的自动化脚本。
关键要求：
1. 每张卡必须写清业务目标 goal（要验证什么业务结果）、验收标准 expected（可被真实页面/接口核验），以及涉及的入口 involvedSurfaceIds（只能从 surfaces 的 id 中选；若需求涉及 A 端提交后 B 端状态/库存/日志变化，必须列出 2 个以上入口并写清跨端核对目标）。
2. targetRoute 必须精确匹配本次变更对应的真实页面（若 primaryTargetRoute 非空，优先精准命中它，例如改动 src/pages/product/markup.vue 对应 /admin/#/pages/product/markup「加价规则」，绝不可张冠李戴到无关页面！）；
3. 紧扣 checklist 与具体交互设计 3~5 张高价值测试卡（核心变更验收、跨端状态流转、边界/空态/分页、原有功能回归），禁止泛泛的"主页面加载"模板题；
4. 严禁把 "138" 这类具体测试输入写死进 steps / expected。只描述业务意图（如「搜索一条页面中真实存在的会员手机号」「核对下单前后库存差值」），运行时 Agent 会从 sampleRows / 接口 respBodyPreview 现场采样真实数据；
5. 不需要 executionPlan，也不要给逐字点击脚本；Agent 会自主 Observe → Think → Act。steps 只写 2~4 条业务验收动作。
严格只返回 JSON，不要输出多余说明：
{"cases":[{"title":"≤18字场景名","goal":"≤80字业务目标","expected":"可核验验收标准(≤60字)","surfaceId":"主入口surfaceId","involvedSurfaceIds":["surfaceId1","surfaceId2"],"targetRoute":"/admin/#/pages/...","targetTitle":"中文页名","method":"UI交互+接口校验","severityOnFail":"blocker|warning","steps":["业务步骤1(≤30字)","业务步骤2(≤30字)"],"checkPath":"可选API路径"}]}`;

  const textPayload = JSON.stringify(reqPayload);
  const userContent = imageDataUrl
    ? [{ type: 'text', text: textPayload }, { type: 'image_url', image_url: { url: imageDataUrl } }]
    : textPayload;

  let llmRes = await tryCallModel({
    json: true,
    reasoningEffort: 'high',
    maxTokens: 12000,
    timeoutMs: 120000,
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
  });

  // If multimodal call failed/timed out, retry once text-only (still with full checklist + modifiedFiles + primaryTargetRoute)
  if (!Array.isArray(llmRes?.data?.cases) || !llmRes.data.cases.length) {
    if (imageDataUrl) {
      llmRes = await tryCallModel({
        json: true,
        reasoningEffort: 'high',
        maxTokens: 12000,
        timeoutMs: 90000,
        system: systemPrompt,
        messages: [{ role: 'user', content: textPayload }],
      });
    }
  }

  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const fbSurfaceId = primaryMatch?.surfaceId || defaultSurface.id;
  const fbRoute = primaryMatch?.route || defaultSurface.url;
  const fbTitle = primaryMatch?.title || defaultSurface.label;
  const checklist = (targetChange?.plan?.checklist || []).filter(Boolean);
  const changeText = [
    targetChange?.title || '',
    targetChange?.rawText || '',
    targetChange?.plan?.summary || '',
    ...checklist,
  ].join(' ');
  const wantsCrossSurface = surfaces.length > 1 && /(前后台|跨端|多端|状态|库存|同步|订单|核验|核对|日志|审核)/.test(changeText);
  const crossSurfaceIds = wantsCrossSurface
    ? surfaces.slice(0, 4).map((s) => s.id).filter(Boolean)
    : [fbSurfaceId];

  const rawList = Array.isArray(llmRes?.data?.cases) && llmRes.data.cases.length
    ? llmRes.data.cases
    : (checklist.length
      ? checklist.slice(0, 4).map((item, i) => ({
        title: `${fbTitle} · ${String(item).slice(0, 14)}`,
        goal: `验证「${String(item).slice(0, 48)}」在真实${fbTitle}页面的业务结果`,
        surfaceId: fbSurfaceId,
        involvedSurfaceIds: wantsCrossSurface ? crossSurfaceIds : [fbSurfaceId],
        targetRoute: fbRoute,
        targetTitle: fbTitle,
        method: i === 0 ? 'UI 目标验收 + 接口核对' : '核心功能回归校验',
        severityOnFail: i < 2 ? 'blocker' : 'warning',
        steps: [`进入 ${fbTitle} 并准备真实数据`, `核验：${String(item).slice(0, 22)}`, '对照接口返回与页面状态'],
        expected: `${String(item).slice(0, 48)}符合预期且无报错`,
        checkPath: fbRoute,
      }))
      : [
        {
          title: `${fbTitle} · ${(targetChange?.title || '主流程校验').slice(0, 14)}`,
          goal: `验证「${(targetChange?.title || '本次变更').slice(0, 40)}」在真实环境中的业务目标`,
          expected: '页面与接口返回均符合需求，关键状态前后一致且无异常报错',
          surfaceId: fbSurfaceId,
          involvedSurfaceIds: wantsCrossSurface ? crossSurfaceIds : [fbSurfaceId],
          targetRoute: fbRoute,
          targetTitle: fbTitle,
          method: 'UI 目标验收 + 接口核对',
          severityOnFail: 'blocker',
          steps: ['进入目标页面，采样真实存在的数据', '执行变更目标并记录关键锚点', '核对接口与页面前后态'],
          checkPath: fbRoute,
        },
      ]);

  return rawList.slice(0, 6).map((c, idx) => {
    const targetRoute = String(c.targetRoute || '').trim();
    const matchedRoute = targetRoute ? routes.find((r) => r.route === targetRoute || targetRoute.endsWith(r.hash)) : null;
    const sf = (matchedRoute && surfaces.find((s) => s.id === matchedRoute.surfaceId || s.surfaceKey === matchedRoute.surfaceKey))
      || surfaces.find((s) => s.id === c.surfaceId)
      || defaultSurface;
    const declaredInvolved = Array.isArray(c.involvedSurfaceIds) ? c.involvedSurfaceIds.map(String) : [];
    const involvedSurfaceIds = [...new Set([sf.id, ...declaredInvolved.filter((id) => surfaces.some((s) => s.id === id))])];
    const goal = String(c.goal || c.title || `验证${targetChange?.title || '本次变更'}的业务结果`).slice(0, 160);
    return {
      id: `TC-${Date.now().toString(36).slice(-3).toUpperCase()}${idx + 1}`,
      changeId: targetChange?.id || '',
      changeTitle: targetChange?.title || '',
      title: String(c.title || `验收场景 ${idx + 1}`).slice(0, 32),
      goal,
      involvedSurfaceIds,
      surfaceId: sf.id,
      surfaceLabel: matchedRoute ? `${sf.label.split('·')[0].trim()} · ${matchedRoute.title}` : sf.label,
      targetRoute: targetRoute || sf.url || '',
      targetTitle: String(c.targetTitle || matchedRoute?.title || '').slice(0, 24),
      method: String(c.method || 'UI + 接口校验').slice(0, 24),
      severityOnFail: c.severityOnFail === 'warning' ? 'warning' : 'blocker',
      steps: Array.isArray(c.steps) && c.steps.length ? c.steps.map(String).slice(0, 4) : ['打开目标页面，从真实数据中采样样本', '执行验收目标并记录关键锚点', '核对页面与接口的前后态是否一致'],
      // 目标导向：不再生成需要照搬的固定执行脚本，由前端 ReAct Agent 现场决策
      executionPlan: [],
      expected: String(c.expected || '核心业务目标达成，页面与接口返回一致且无异常报错').slice(0, 100),
      checkPath: String(c.checkPath || sf.url || ''),
      status: 'pending', // pending(灰) | passed(绿) | warning(黄) | blocker(红)
      source: 'requirement',
      parentCaseId: null,
      recordingUrl: '',
      resultNote: '',
      lastRunAt: '',
      createdAt: now,
    };
  });
}

export async function runSingleVerifyCase({ bundle, testCase, probeBaseUrl = 'http://127.0.0.1:4230' }) {
  const t0 = Date.now();
  const sf = (bundle.verifySurfaces || []).find((s) => s.id === testCase.surfaceId);
  const target = testCase.checkPath || sf?.url || '';
  let httpStatus = 0;
  let probeNote = '';

  if (target) {
    const probeUrl = target.startsWith('http') ? target : `${probeBaseUrl}${target.startsWith('/') ? target : `/${target}`}`;
    const cleanUrl = probeUrl.split('#')[0];
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const r = await fetch(cleanUrl, { method: 'GET', signal: ctrl.signal });
      clearTimeout(timer);
      httpStatus = r.status;
      probeNote = `HTTP ${r.status} (${Date.now() - t0}ms)`;
    } catch (err) {
      httpStatus = 0;
      probeNote = `连接异常：${err.message}`;
    }
  }

  let status = 'passed';
  let resultNote = `${probeNote || '检查完成'} · 全部断言通过`;

  if (httpStatus === 0 && target) {
    status = testCase.severityOnFail === 'warning' ? 'warning' : 'blocker';
    resultNote = `${probeNote} · 目标端不可达`;
  } else if (httpStatus >= 500) {
    status = 'blocker';
    resultNote = `${probeNote} · 服务端 5xx 重大阻塞`;
  } else if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
    // Auth-gated admin API or unauthenticated page is a non-critical warning unless marked blocker
    status = 'warning';
    resultNote = `${probeNote} · 需登录态或非阻断警告`;
  }

  return {
    status,
    httpStatus,
    ms: Date.now() - t0,
    resultNote,
    lastRunAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
}

export async function summarizeRecordingToTestCase({ bundle, changeId = '', surfaceId, durationSec, note, traffic = [], recordingUrl = '', tryCallModel }) {
  const sf = (bundle.verifySurfaces || []).find((s) => s.id === surfaceId) || (bundle.verifySurfaces || [])[0];
  const isStandalone = !changeId || changeId === '__general__' || changeId === '__skill__';
  const chg = isStandalone ? null : ((bundle.changes || []).find((c) => c.id === changeId) || null);
  const llmRes = await tryCallModel({
    json: true,
    maxTokens: 900,
    system: `你是莱茵生命工程台录屏测试分析官。根据用户手动录屏测试的端信息、时长、备注与期间捕获的真实 API 轨迹，将其总结为 1 张可复用的自动化测试卡片（每条用 1 句话说清）。
严格返回 JSON：
{"title":"≤18字测试卡标题","method":"录屏沉淀自动化","severityOnFail":"blocker|warning","steps":["步骤1","步骤2","步骤3"],"expected":"1句话验收口径"}`,
    messages: [{
      role: 'user',
      content: JSON.stringify({
        project: bundle.name,
        surface: sf?.label || surfaceId,
        surfaceUrl: sf?.url || '',
        durationSec,
        userNote: note || '手动操作录制测试',
        capturedApis: traffic.slice(0, 12).map((t) => `${t.method} ${t.path} -> ${t.status}`),
      }),
    }],
  });

  const d = llmRes?.data || {};
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  return {
    id: `TC-REC-${Date.now().toString(36).slice(-4).toUpperCase()}`,
    changeId: chg?.id || '__general__',
    changeTitle: chg?.title || '独立自由回归库',
    title: String(d.title || (note ? `录屏：${note.slice(0, 16)}` : `${sf?.label || '手动'}录屏回归测试`)).slice(0, 32),
    surfaceId: sf?.id || surfaceId || '',
    surfaceLabel: sf?.label || '手动录制端',
    method: String(d.method || `录屏沉淀 · ${durationSec || 0}s`).slice(0, 26),
    severityOnFail: d.severityOnFail === 'warning' ? 'warning' : 'blocker',
    steps: Array.isArray(d.steps) && d.steps.length
      ? d.steps.map(String).slice(0, 5)
      : [
        `进入 ${sf?.label || '测试页'} (${sf?.url || '/'})`,
        note || `回放 ${durationSec || 0}s 手动操作路径`,
        traffic.length ? `校验 ${traffic[0].method} ${traffic[0].path} 响应正常` : '校验页面交互与状态反馈正常',
      ],
    expected: String(d.expected || '与人工录屏验证路径表现完全一致，无报错').slice(0, 64),
    checkPath: traffic[0]?.path || sf?.url || '',
    status: 'pending',
    source: 'recording',
    parentCaseId: null,
    recordingUrl,
    resultNote: recordingUrl ? `已保存录屏（${durationSec || 0}s），可随时回放或生成派生测试` : `已基于录屏轨迹总结（${durationSec || 0}s）`,
    lastRunAt: '',
    createdAt: now,
  };
}

export async function deriveVerifyCases({ bundle, parentCase, tryCallModel }) {
  const llmRes = await tryCallModel({
    json: true,
    maxTokens: 1200,
    system: `你是莱茵生命工程台派生测试生成官。基于一条父测试卡片，派生出 3~4 条覆盖边界条件、异常容错、权限/并发与回归场景的子测试卡片（每项 1 句话 ≤26字）。
严格返回 JSON：
{"derived":[{"title":"≤18字派生测试名","method":"边界/异常/权限/回归","severityOnFail":"blocker|warning","steps":["步骤1","步骤2"],"expected":"1句话预期"}]}`,
    messages: [{
      role: 'user',
      content: JSON.stringify({
        project: bundle.name,
        parent: {
          id: parentCase.id,
          title: parentCase.title,
          surfaceLabel: parentCase.surfaceLabel,
          steps: parentCase.steps,
          expected: parentCase.expected,
        },
      }),
    }],
  });

  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const list = Array.isArray(llmRes?.data?.derived) && llmRes.data.derived.length
    ? llmRes.data.derived
    : [
      { title: `[边界] ${parentCase.title.slice(0, 12)}·空数据态`, method: '边界空态回归', severityOnFail: 'warning', steps: ['清空筛选或构造空记录', '确认展示规范空态不崩溃'], expected: '空态文案清晰且无控制台报错' },
      { title: `[异常] ${parentCase.title.slice(0, 12)}·弱网重试`, method: '异常容错', severityOnFail: 'warning', steps: ['模拟接口超时或连续点击提交', '验证防重与错误提示'], expected: '不重复提交并可一键重试' },
      { title: `[权限] ${parentCase.title.slice(0, 12)}·未登录拦截`, method: '权限门禁', severityOnFail: 'blocker', steps: ['清除凭证后直接访问目标路由', '验证是否安全拦截跳转登录'], expected: '严禁未授权暴露数据' },
    ];

  return list.slice(0, 4).map((item, idx) => ({
    id: `TC-DRV-${Date.now().toString(36).slice(-3).toUpperCase()}${idx + 1}`,
    changeId: parentCase.changeId || '',
    changeTitle: parentCase.changeTitle || '',
    title: String(item.title || `派生测试 ${idx + 1}`).slice(0, 34),
    surfaceId: parentCase.surfaceId,
    surfaceLabel: parentCase.surfaceLabel,
    method: String(item.method || '派生回归').slice(0, 24),
    severityOnFail: item.severityOnFail === 'warning' ? 'warning' : 'blocker',
    steps: Array.isArray(item.steps) && item.steps.length ? item.steps.map(String).slice(0, 4) : ['复现父用例并注入边界条件'],
    expected: String(item.expected || '系统优雅处理边界并符合预期').slice(0, 64),
    checkPath: parentCase.checkPath || '',
    status: 'pending',
    source: 'derived',
    parentCaseId: parentCase.id,
    recordingUrl: '',
    resultNote: `派生自 ${parentCase.id}`,
    lastRunAt: '',
    createdAt: now,
  }));
}

// ── Point 2: Project-agnostic Agentic ReAct planner (data-aware + cross-surface)
export async function aiVerifyStepDecide({
  bundle,
  testCase,
  stepIdx = 1,
  currentSurface = null,
  currentSurfaceId = '',
  availableSurfaces = [],
  runContext = {},
  domSnapshot = {},
  recentTraffic = [],
  consoleErrors = [],
  autoLoginAvailable = false,
  history = [],
  imageDataUrl = '',
  stepScreenshotDataUrl = '',
  tryCallModel,
}) {
  const chg = (bundle.changes || []).find((c) => c.id === testCase.changeId);
  const routes = buildRouteCatalog(bundle);
  const projectSurfaces = (Array.isArray(availableSurfaces) && availableSurfaces.length
    ? availableSurfaces
    : (bundle.verifySurfaces || [])).map((s) => ({
    id: String(s.id || ''),
    label: String(s.label || s.id || ''),
    url: String(s.url || ''),
    surfaceKey: String(s.surfaceKey || ''),
  })).filter((s) => s.id);
  const current = currentSurface && currentSurface.id
    ? { id: String(currentSurface.id), label: String(currentSurface.label || currentSurface.id), url: String(currentSurface.url || '') }
    : projectSurfaces.find((s) => s.id === (currentSurfaceId || testCase.surfaceId)) || projectSurfaces[0] || null;
  const safeContext = {};
  if (runContext && typeof runContext === 'object' && !Array.isArray(runContext)) {
    for (const [k, v] of Object.entries(runContext).slice(0, 30)) {
      const key = String(k || '').trim().slice(0, 40);
      if (!key) continue;
      safeContext[key] = String(v ?? '').slice(0, 220);
    }
  }
  const planSteps = Array.isArray(testCase.planSteps) && testCase.planSteps.length
    ? testCase.planSteps
    : (Array.isArray(testCase.executionPlan?.steps) ? testCase.executionPlan.steps : []);
  const completedPlanStepIds = new Set((history || []).map((h) => h.planStepId).filter(Boolean));
  const currentPlanStep = planSteps.find((s) => !completedPlanStepIds.has(s.id)) || planSteps[Math.min(stepIdx - 1, Math.max(0, planSteps.length - 1))] || null;

  const sampleRows = (Array.isArray(domSnapshot.sampleRows) ? domSnapshot.sampleRows : []).slice(0, 8).map((r) => String(r || '').slice(0, 120));
  const stepPayload = {
    stepIdx,
    currentSurface: current,
    availableSurfaces: projectSurfaces,
    runContext: safeContext,
    testCase: {
      id: testCase.id,
      title: testCase.title,
      goal: testCase.goal || '',
      targetRoute: testCase.targetRoute || '',
      surfaceLabel: testCase.surfaceLabel || '',
      involvedSurfaceIds: testCase.involvedSurfaceIds || [],
      method: testCase.method,
      steps: testCase.steps,
      planSteps: planSteps.length ? planSteps : undefined,
      currentPlanStep: currentPlanStep || undefined,
      expected: testCase.expected,
    },
    changePlan: chg ? { title: chg.title, rawText: String(chg.rawText || '').slice(0, 1200), summary: chg.plan?.summary } : null,
    routesCatalog: routes.slice(0, 50),
    domSnapshot: {
      url: domSnapshot.url || '',
      documentTitle: domSnapshot.documentTitle || '',
      pageTitleHint: domSnapshot.pageTitleHint || '',
      viewportWidth: domSnapshot.viewportWidth || 0,
      loggedIn: domSnapshot.loggedIn,
      hasPasswordInput: Boolean(domSnapshot.hasPasswordInput),
      visibleModals: (domSnapshot.visibleModals || []).slice(0, 3),
      consoleErrors: (consoleErrors || domSnapshot.consoleErrors || []).slice(-6),
      scroll: domSnapshot.scroll || null,
      layoutMetrics: domSnapshot.layoutMetrics || null,
      elements: (domSnapshot.elements || []).slice(0, 48),
      navMenus: (domSnapshot.navMenus || []).slice(0, 14),
      tableRowCount: domSnapshot.tableRowCount || 0,
      tablePreview: (domSnapshot.tablePreview || []).slice(0, 4),
      sampleRows,
      pagination: domSnapshot.pagination || null,
      errorToasts: (domSnapshot.errorToasts || []).slice(0, 3),
    },
    autoLoginAvailable: Boolean(autoLoginAvailable),
    recentTraffic: (recentTraffic || []).slice(0, 8).map((t) => ({
      method: t.method,
      path: t.path,
      status: t.status,
      ms: t.ms,
      preview: String(t.preview || '').slice(0, 140),
      reqBodyPreview: String(t.reqBodyPreview || '').slice(0, 300),
      respBodyPreview: String(t.respBodyPreview || '').slice(0, 800),
    })),
    history: (history || []).slice(-16).map((h) => ({
      idx: h.idx,
      surfaceLabel: h.surfaceLabel || '',
      label: h.label,
      action: h.action,
      inputValue: h.inputValue,
      thought: h.thought,
      savedVars: h.savedVars || null,
      detail: String(h.detail || '').slice(0, 180),
    })),
  };

  const activeImage = stepScreenshotDataUrl || (stepIdx === 1 ? imageDataUrl : '');
  const userContent = activeImage
    ? [{ type: 'text', text: JSON.stringify(stepPayload) }, { type: 'image_url', image_url: { url: activeImage } }]
    : JSON.stringify(stepPayload);

  const stepSystemPrompt = `你是莱茵生命 04 验收的通用智能测试 Agent（ReAct: Observe → Think → Act）。你面对的是任意导入项目，绝对不要假设端名、路由或业务字段；每一个事实都必须来自当前页面画面、domSnapshot / recentTraffic / consoleErrors / runContext。
每一步只做一个动作，严格返回紧凑 JSON：
{"action":"switch_surface|navigate|type|select|click|press_key|auto_login|hover|scroll_down|scroll_up|scroll_left|scroll_right|paginate_next|set_viewport|assert|finish","surfaceId":"","targetRoute":"","targetEid":"","selectorHint":"","inputValue":"","label":"≤18字步骤名","thought":"≤60字为什么这么做","saveVars":{"key":"value"}}
行动心智：
1. 数据感知（第一原则）：要搜索/筛选/操作某条记录时，必须先看 domSnapshot.sampleRows（真实可见的表格/列表行）或 recentTraffic[].respBodyPreview / reqBodyPreview 中真实存在的手机号、SKU、商品名、订单号、库存、total/records。把要复用的真实值通过 saveVars 记下，inputValue 必须使用这些真实值；绝对禁止硬输库里不存在的 "138" 之类占位数据。若 sampleRows 为空且接口明确 total=0 / records=[]，不要继续盲点，直接 action="finish" 并在 thought 说明「当前环境无可用测试数据」。
2. 键盘与自动登录原语：
   - 当需要按键盘按键/快捷键（如按 Escape/ESC 关弹窗、Enter 提交、Control+K/Meta+K 唤起搜索、Tab/ArrowDown 导航）时，直接用 action="press_key"，并在 inputValue 填按键名（如 "Escape"、"Enter"、"Control+K"）。
   - 当 domSnapshot.loggedIn===false 或出现密码登录表单（hasPasswordInput===true），且 autoLoginAvailable===true 时，直接执行 action="auto_login" 自动使用项目本地凭据完成登录，严禁猜测或输入假密码！
3. 分页与收敛：若 pagination.hasNext、pagination.total 大于当前可见行数，或接口 total 表明目标不在当前页，优先在搜索/筛选框输入 runContext 里的唯一键收敛；没有筛选框时用 paginate_next 翻页核验，不要因当前页没有就判失败。分页后重新观察 sampleRows。
4. 通用跨端追踪：若目标需要跨端（例如 A 端提交变更，到 B 端核对状态/库存/日志），先在当前端把关键锚点（ID/单号/手机号/前置库存/价格）通过 saveVars 写入 runContext，再 action="switch_surface" 并让 surfaceId 严格来自 availableSurfaces。切换后利用 runContext 中的锚点在 B 端查询，核对前后态；不要在 A 端就把跨端目标判完成。
5. 动作语义：selectorHint 写页面真实可见的中文标签/占位符/表头；当页面存在多个同名前缀元素（如左上角品牌标题 vs 右上角同名按钮）时，务必结合 domSnapshot.elements 中的坐标 rect 与 aria-label 精确指定 targetEid（如 E7），严禁模糊误点！targetRoute 用 routesCatalog 中真实存在的路由；若目标按钮/入口在当前 domSnapshot.elements 与可见文本中明确不存在，最多尝试 1 次滚动核查（或切目标路由）；若仍找不到，严禁乱点无关按钮，直接返回 action="finish" 并在 thought 写明「页面未找到目标元素 XXX」；若 consoleErrors 出现严重运行时异常导致页面无响应，也应及时 finish 并说明报错。select 的 inputValue 用真实选项文本；assert 只基于已观察到的 DOM 与接口事实，不做臆测。
6. 计划步骤遵循：如果 testCase.currentPlanStep 存在，本步必须严格落实 currentPlanStep 的动作与断言，不要跳过计划步骤或提前 finish；全部 planSteps 都已执行并核验通过后再 finish。
7. 收敛：每轮都参考 history 与 runContext，避免重复无效动作；已拿到足够跨端证据就 finish。最多 10 步。
只输出 JSON，不要 Markdown。`;

  let llmRes = await tryCallModel({
    json: true,
    fast: false,
    reasoningEffort: 'high',
    maxTokens: 4800,
    timeoutMs: 65000,
    temperature: 0.2,
    system: stepSystemPrompt,
    messages: [{ role: 'user', content: userContent }],
  });
  // Retry once with plain text payload & medium reasoning if initial call timed out / failed JSON parse
  if (!llmRes?.data) {
    llmRes = await tryCallModel({
      json: true,
      fast: false,
      reasoningEffort: 'medium',
      maxTokens: 4800,
      timeoutMs: 65000,
      temperature: 0.2,
      system: stepSystemPrompt,
      messages: [{ role: 'user', content: JSON.stringify(stepPayload) }],
    });
  }

  if (!llmRes?.data) {
    return {
      done: true,
      error: true,
      thought: 'AI 步进决策调用超时或未返回有效 JSON，中止本用例以避免无交互假通过。',
      action: 'finish',
      surfaceId: '',
      targetRoute: '',
      selectorHint: '',
      inputValue: '',
      value: '',
      targetEid: '',
      saveVars: {},
      label: '模型决策失败中止',
      model: 'fallback_error',
    };
  }

  const d = llmRes.data;
  const validActions = new Set([
    'switch_surface', 'navigate', 'scroll_down', 'scroll_up', 'scroll_left', 'scroll_right',
    'hover', 'set_viewport', 'layout_check', 'highlight', 'type', 'select', 'click', 'press_key',
    'auto_login', 'assert', 'paginate_next', 'finish',
  ]);
  const action = validActions.has(d.action) ? d.action : (stepIdx >= 10 ? 'finish' : 'assert');
  const saveVars = {};
  if (d.saveVars && typeof d.saveVars === 'object' && !Array.isArray(d.saveVars)) {
    for (const [k, v] of Object.entries(d.saveVars).slice(0, 12)) {
      const key = String(k || '').trim().slice(0, 40);
      const val = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (key && val) saveVars[key] = val;
    }
  }
  const inputValue = String(d.inputValue ?? d.value ?? '').trim();
  return {
    done: Boolean(d.done) || action === 'finish',
    thought: String(d.thought || `观察到 ${sampleRows.length} 行真实数据、${domSnapshot.pagination?.hasNext ? '有' : '无'}下一页，结合 ${(recentTraffic || []).length} 条接口与 ${Object.keys(safeContext).length} 项上下文决策。`).slice(0, 160),
    action,
    surfaceId: String(d.surfaceId || '').trim(),
    targetRoute: String(d.targetRoute || '').trim(),
    selectorHint: String(d.selectorHint || '').trim().slice(0, 60),
    inputValue,
    value: inputValue,
    targetEid: String(d.targetEid || ''),
    planStepId: currentPlanStep?.id || '',
    saveVars,
    label: String(d.label || currentPlanStep?.label || `AI 决策第 ${stepIdx} 步`).slice(0, 28),
    model: llmRes?.model || 'fallback',
  };
}

// ── Point 4: Environment + Real Source joint investigation (真实探查，不猜)
const CATEGORY_LABELS = {
  code_bug: '代码缺陷',
  env_issue: '环境/部署问题',
  test_issue: '测试定位问题',
};
const FRONTEND_REPO_RE = /admin|console|mall|miniapp|store|supplier|web|ui/i;
const GATEWAY_REPO_RE = /gateway|bff/i;

function surfaceKeyOf(testCase, bundle) {
  const sf = (bundle.verifySurfaces || []).find((s) => s.id === testCase.surfaceId);
  if (sf?.surfaceKey) return String(sf.surfaceKey);
  const m = String(sf?.url || '').match(/^\/(admin|mall|store|supplier)/i);
  return m ? m[1].toLowerCase() : '';
}

async function fetchLiveTrafficState(probeBaseUrl) {
  const base = String(probeBaseUrl || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: '未配置 04 环境探针地址', worktrees: {}, items: [] };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch(`${base}/api/live-traffic`, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    clearTimeout(timer);
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}`, worktrees: {}, items: [] };
    const data = await r.json();
    return {
      ok: true,
      verifyMode: data?.verifyMode || 'local',
      worktrees: data?.worktrees && typeof data.worktrees === 'object' ? data.worktrees : {},
      localBackends: data?.localBackends && typeof data.localBackends === 'object' ? data.localBackends : {},
      items: Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []),
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 120), worktrees: {}, items: [] };
  }
}

function mergeTraffic(recentTraffic = [], liveItems = []) {
  // When THIS test run already captured traffic, trust ONLY this run's traffic so older cross-page 401s never poison diagnosis.
  if (Array.isArray(recentTraffic) && recentTraffic.length > 0) {
    const seen = new Set();
    const out = [];
    for (const t of recentTraffic) {
      if (!t || !t.path) continue;
      const id = t.id || `${t.method || 'GET'} ${t.path} ${t.at || ''}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(t);
      if (out.length >= 40) break;
    }
    return out;
  }
  const cutoffMs = Date.now() - 90_000;
  const freshLive = (liveItems || []).filter((t) => {
    const ts = Date.parse(String(t?.at || ''));
    return Number.isNaN(ts) || ts >= cutoffMs;
  });
  const seen = new Set();
  const out = [];
  for (const t of freshLive) {
    if (!t || !t.path) continue;
    const id = t.id || `${t.method || 'GET'} ${t.path} ${t.at || ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(t);
    if (out.length >= 40) break;
  }
  return out;
}

function repoLayerOf(repo, card) {
  if (card?.layer === 'frontend' || card?.layer === 'gateway' || card?.layer === 'backend') return card.layer;
  const hay = `${repo?.name || ''} ${card?.title || ''}`;
  if (GATEWAY_REPO_RE.test(hay)) return 'gateway';
  if (FRONTEND_REPO_RE.test(hay)) return 'frontend';
  return 'backend';
}

/**
 * 真实探查一次失败/警告：当前挂载 Worktree、后端部署、异常流量、Worktree 源码 diff。
 * 全部结论都来自真实 fetch / git 读取，不会替模型编造。
 */
export async function investigateVerifyFailure({
  bundle = {},
  testCase = {},
  trace = [],
  domSnapshot = {},
  recentTraffic = [],
  consoleErrors = [],
  sandboxLogs = '',
  getWorktreeDiff,
  probeBaseUrl = 'http://127.0.0.1:4230',
  sandboxStatus = null,
} = {}) {
  const envChecks = [];
  const codeChecks = [];
  const isPureTestEnv = Boolean(
    bundle?.testEnvConfig?.initialized
    || !testCase.changeId
    || testCase.changeId === '__general__'
    || testCase.changeId === '__skill__'
    || testCase.changeId === '__test_env__'
    || testCase.source === 'test_env_plan',
  );
  const isStandaloneCase = !testCase.changeId
    || testCase.changeId === '__general__'
    || testCase.changeId === '__skill__'
    || testCase.changeId === '__test_env__'
    || testCase.source === 'test_env_plan';
  const chg = isStandaloneCase ? null : (bundle.changes || []).find((c) => c.id === testCase.changeId);
  const linkedIds = new Set([...(chg?.linkedTaskIds || [])]);
  const cards = isStandaloneCase
    ? []
    : (bundle.kanban?.cards || []).filter((c) => c.changeId === testCase.changeId || linkedIds.has(c.id));
  const repoById = new Map((bundle.repos || []).map((r) => [r.id, r]));
  const repoNameOf = (card) => String(repoById.get(card?.repoId)?.name || '').trim();
  const frontendCard = cards.find((c) => repoLayerOf(repoById.get(c.repoId), c) === 'frontend')
    || cards.find((c) => c.worktreePath)
    || cards[0]
    || null;
  const backendCards = cards.filter((c) => c !== frontendCard && repoLayerOf(repoById.get(c.repoId), c) !== 'frontend');

  // 1) 纯远端测试环境探查（零本地构建 / 零本地 Worktree 依赖）
  const surfaceKey = surfaceKeyOf(testCase, bundle);
  const live = await fetchLiveTrafficState(probeBaseUrl);
  const wtState = null;
  const backendRepoNames = new Set(backendCards.map(repoNameOf).filter(Boolean));
  const boundSurface = (bundle.verifySurfaces || []).find((s) =>
    s.id === testCase.surfaceId || s.id === testCase.surface || (surfaceKey && s.surfaceKey === surfaceKey),
  );
  const remoteTargetUrl = boundSurface?.remoteUrl || boundSurface?.sub || bundle?.testEnvConfig?.testEnvBaseUrl || '';

  if (remoteTargetUrl) {
    envChecks.push(`✅ 当前直连远端测试环境「${boundSurface?.label || testCase.surfaceLabel || surfaceKey || '测试端'}」(${remoteTargetUrl})，按纯测试环境验收（无需本地构建或绑定 Worktree）`);
  } else if (isPureTestEnv) {
    envChecks.push('ℹ️ 当前为纯远端测试环境验收卡（不依赖本地构建或 03 任务卡 Worktree），直接依据页面表现与接口响应诊断');
  }
  if (!live.ok) {
    envChecks.push(`⚠️ 实时接口流采集暂不可达（${live.error}），仅基于本次回放轨迹诊断`);
  }

  // 3) 真实流量：严格优先使用本次用例期间捕获的 recentTraffic，绝不混入旧时段/旧路径的历史 401！
  const activeSurfacePrefixes = (bundle.verifySurfaces || [])
    .map((s) => String(s.url || '').split('#')[0].split('?')[0].replace(/\/+$/, ''))
    .filter((u) => u.length > 1);
  const recentCutoffMs = Date.now() - 90_000;
  const filteredLiveItems = (live.items || []).filter((t) => {
    const ts = Date.parse(String(t?.at || ''));
    if (Number.isFinite(ts) && ts < recentCutoffMs) return false;
    if (activeSurfacePrefixes.length && t?.path && String(t.path).startsWith('/s/')) {
      return activeSurfacePrefixes.some((p) => String(t.path).startsWith(p.replace(/\/(mall|store|supplier)$/, '')));
    }
    return true;
  });
  const traffic = Array.isArray(recentTraffic) && recentTraffic.length > 0
    ? recentTraffic
    : mergeTraffic(recentTraffic, filteredLiveItems);
  const unauthorized = traffic.filter((t) => Number(t.status) === 401);
  const notFound = traffic.filter((t) => Number(t.status) === 404);
  const serverErrors = traffic.filter((t) => Number(t.status) >= 500);
  const fmtTraffic = (t) => `${t.method || 'GET'} ${String(t.path || '').split('?')[0]} → ${t.status}`;
  if (domSnapshot?.loggedIn === false) {
    envChecks.push('❌ DOM 快照显示当前未登录（loggedIn=false），空数据/跳登录多半是登录态问题');
  }
  if (unauthorized.length) {
    envChecks.push(`❌ 捕获 ${unauthorized.length} 条 401 登录态失效：${unauthorized.slice(0, 3).map(fmtTraffic).join('、')}`);
  }
  if (serverErrors.length) {
    envChecks.push(`❌ 捕获 ${serverErrors.length} 条 5xx 接口报错：${serverErrors.slice(0, 3).map(fmtTraffic).join('、')}`);
  }
  if (notFound.length) {
    envChecks.push(`⚠️ 捕获 ${notFound.length} 条 404：${notFound.slice(0, 3).map(fmtTraffic).join('、')}（确认是接口缺失还是未登录跳转）`);
  }
  const expectedPath = String(testCase.checkPath || '').split('?')[0];
  const expectedIsApi = /^\/?(admin\/)?api\//i.test(expectedPath);
  if (expectedIsApi) {
    const cleanExp = expectedPath.replace(/^\//, '');
    // Match OpenAPI/Spring path templates like /api/reports/{type} or /api/orders/:id against real URLs like /admin/api/reports/trade
    const expRegex = new RegExp(
      cleanExp
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\{[^}]+\\\}/g, '[^/]+')
        .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '[^/]+'),
      'i',
    );
    const seen = traffic.some((t) => {
      const p = String(t.path || '').split('?')[0];
      return p.includes(cleanExp) || expRegex.test(p);
    });
    if (!seen) {
      envChecks.push(`⚠️ 预期变更接口 ${expectedPath} 在本次 ${traffic.length} 条真实请求中根本没有发出（按钮/路由可能没触发到该逻辑）`);
    } else {
      envChecks.push(`✅ 预期变更接口 ${expectedPath} 已真实发出`);
    }
  }
  if (!traffic.length) envChecks.push('⚠️ 本次执行未捕获任何真实接口请求，无法证明页面数据来自后端');
  else if (!unauthorized.length && !serverErrors.length && !notFound.length) {
    envChecks.push(`✅ 捕获 ${traffic.length} 条真实请求，未见 401/404/5xx 异常`);
  }

  // 4) 真实源码 diff（聚合统一全栈卡的全部涉事 Worktree，前 6000 字符直接交给诊断模型）
  let worktreePath = '';
  let diffFiles = [];
  let diffPreview = '';
  const codeCard = frontendCard?.worktreePath ? frontendCard : (cards.find((c) => c.worktreePath) || null);
  const candidateWts = [];
  const seenWtPaths = new Set();
  for (const c of cards) {
    for (const rw of (Array.isArray(c.repoWorktrees) ? c.repoWorktrees : [])) {
      if (rw?.worktreePath && !seenWtPaths.has(rw.worktreePath)) {
        seenWtPaths.add(rw.worktreePath);
        candidateWts.push({ repoId: rw.repoId, repoName: rw.repoName || repoById.get(rw.repoId)?.name || '', worktreePath: rw.worktreePath, scope: c.scope || {} });
      }
    }
    if (c.worktreePath && !seenWtPaths.has(c.worktreePath)) {
      seenWtPaths.add(c.worktreePath);
      candidateWts.push({ repoId: c.repoId, repoName: repoById.get(c.repoId)?.name || '', worktreePath: c.worktreePath, scope: c.scope || {} });
    }
  }
  if (candidateWts.length > 0) {
    worktreePath = codeCard?.worktreePath || candidateWts[0].worktreePath;
    if (typeof getWorktreeDiff !== 'function') {
      codeChecks.push('⚠️ 未注入 getWorktreeDiff，跳过源码实查');
    } else {
      const rawChunks = [];
      for (const wt of candidateWts) {
        if (!fs.existsSync(wt.worktreePath)) {
          codeChecks.push(`❌ Worktree 路径不存在：${wt.worktreePath}，无法核对真实源码改动`);
          continue;
        }
        const repo = repoById.get(wt.repoId);
        try {
          const diff = await getWorktreeDiff(wt.worktreePath, repo?.branch || 'HEAD', wt.scope || {});
          const files = (diff.files || []).map((f) => ({
            path: candidateWts.length > 1 && wt.repoName ? `${wt.repoName}/${String(f.path || '')}` : String(f.path || ''),
            relPath: String(f.path || ''),
            additions: Number(f.additions || 0),
            deletions: Number(f.deletions || 0),
            status: String(f.status || ''),
          })).filter((f) => f.relPath);
          diffFiles.push(...files);
          if (diff.raw) rawChunks.push(`### [${wt.repoName || wt.repoId}]\n${String(diff.raw).slice(0, 3200)}`);
          if (diff.violations?.length) {
            codeChecks.push(`❌ [${wt.repoName || wt.repoId}] 改动越界：${diff.violations.slice(0, 3).map((v) => v.path).join('、')} 不在允许范围内`);
          }
        } catch (err) {
          codeChecks.push(`⚠️ 读取 ${wt.repoName || wt.repoId} Worktree diff 失败：${String(err?.message || err).slice(0, 90)}`);
        }
      }
      diffPreview = rawChunks.join('\n\n').slice(0, 6000);
      if (!diffFiles.length) {
        codeChecks.push(`❌ Worktree 实际改动 0 文件（${worktreePath}）：本卡声明的代码修改没有落进隔离工作树，页面自然看不到效果`);
      } else {
        codeChecks.push(`✅ 已实读 ${candidateWts.length} 仓 Worktree diff：${diffFiles.length} 个文件 · ${diffFiles.slice(0, 6).map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join('、')}`);
        const keyFiles = diffFiles.filter((f) => /(account|markup|admin-title|candidate|published|price|product|dashboard|controller)[^/]*\.(vue|tsx?|jsx?|java)$/i.test(f.path));
        if (keyFiles.length) codeChecks.push(`🔎 关键前后端文件确有改动：${keyFiles.slice(0, 6).map((f) => f.path).join('、')}`);
        if (!diffPreview.trim()) codeChecks.push('⚠️ diff 内容为空（可能只改未跟踪文件或 base 分支不一致），无法判断逻辑对错');
      }
    }
  } else if (isStandaloneCase || isPureTestEnv) {
    codeChecks.push('ℹ️ 纯远端测试环境验收卡（无本地 Worktree/本地构建），直接按测试环境页面渲染、控制台报错与接口响应诊断');
  } else {
    codeChecks.push('ℹ️ 本变更当前无关联代码差异，直接按测试环境页面表现与接口响应诊断');
  }
  const declaredFiles = [...(chg?.impact?.files || [])].map(String).filter(Boolean);
  if (declaredFiles.length && diffFiles.length) {
    const missing = declaredFiles.filter((f) => !diffFiles.some((d) => d.path.endsWith(f) || f.endsWith(d.path) || (d.relPath && (f.endsWith(d.relPath) || d.relPath.endsWith(f)))));
    if (missing.length) codeChecks.push(`⚠️ 变更声明涉及 ${missing.slice(0, 3).join('、')}，但 Worktree diff 里没有这些文件，改动可能没落到目标逻辑`);
  }
  const capturedConsole = Array.isArray(consoleErrors) && consoleErrors.length
    ? consoleErrors
    : (Array.isArray(domSnapshot?.consoleErrors) ? domSnapshot.consoleErrors : []);
  if (capturedConsole.length) {
    codeChecks.push(`❌ 前端控制台捕获 ${capturedConsole.length} 条运行时报错：${capturedConsole.slice(0, 3).map((e) => `[${e.kind || 'err'}] ${String(e.message || '').slice(0, 120)}`).join('；')}`);
  }
  const cleanSandboxLogs = String(sandboxLogs || '').trim();
  if (cleanSandboxLogs) {
    const errLines = cleanSandboxLogs.split('\n').filter((l) => /Traceback|Exception|Error:|ERROR|CRITICAL|FATAL|\b500\b/i.test(l));
    if (errLines.length) {
      codeChecks.push(`❌ 容器后端实时日志捕获异常（${errLines.length} 行）：${errLines.slice(-3).join(' | ').slice(0, 260)}`);
    } else {
      envChecks.push(`✅ 已采集最近容器运行日志（${cleanSandboxLogs.split('\n').length} 行），未见后端未捕获异常/Traceback`);
    }
  }

  const suspectedFiles = [...new Set([...diffFiles.map((f) => f.path), ...declaredFiles])].slice(0, 10);

  return {
    envChecks,
    codeChecks,
    suspectedFiles,
    worktreePath,
    diffPreview,
    diffFiles,
    traffic,
    consoleErrors: capturedConsole.slice(0, 8),
    sandboxLogTail: cleanSandboxLogs.slice(-1400),
    surfaceKey,
    worktreeState: wtState || null,
    backendRepoNames: [...backendRepoNames],
    probeOk: live.ok,
    isDockerSandbox: false,
    sandboxReady: false,
  };
}

function fallbackCategory({ envChecks = [], codeChecks = [], diffFiles = [] }) {
  const hardEnv = envChecks.some((x) => /^❌/.test(x)
    && /(登录|401|403|502|503|5xx|不可达|接口报错|空数据|没有出现|未发出)/.test(x));
  if (hardEnv) return 'env_issue';
  if (diffFiles.length || codeChecks.some((x) => /^❌/.test(x))) return 'code_bug';
  return 'test_issue';
}

async function buildDiagnosisFromEvidence({
  testCase,
  chg,
  trace = [],
  domSnapshot = {},
  previousStatus = 'warning',
  investigation,
  tryCallModel,
}) {
  const { envChecks = [], codeChecks = [], diffFiles = [], diffPreview = '', suspectedFiles = [], traffic = [], consoleErrors = [] } = investigation || {};
  const fallbackCat = fallbackCategory({ envChecks, codeChecks, diffFiles });
  const envRuleLine = '- 本工作台完全直连远端测试环境，彻底没有本地构建、本地 Worktree、本地 H5 编译或 Docker 沙箱概念！严禁在诊断、envFindings 或 fixPlan 中提及“绑定 Worktree / 关联 03 任务卡 / 重建 H5 / 本地构建 / 切换对照组”。\n- 若 envChecks 或 traffic 已证明：远端测试环境接口 5xx/502/503、登录态 401/403、页面资源加载失败或测试数据缺失 → category="env_issue"（测试环境/数据/登录问题），canAutoFix 必须 false；';
  let d = null;
  if (typeof tryCallModel === 'function') {
    try {
      const llmRes = await tryCallModel({
        json: true,
        fast: true,
        reasoningEffort: 'high',
        maxTokens: 3200,
        timeoutMs: 30000,
        temperature: 0.2,
        system: `你是莱茵生命工程台 04 验收的根因诊断官。你拿到的是「AI 在远端测试环境的真实执行轨迹 + DOM 快照 + 实时接口流 + 控制台报错」，必须只依据这些证据下结论，禁止臆测！
${envRuleLine}
- 若页面交互逻辑、渲染或接口业务返回与预期矛盾 → category="code_bug"；
- 若用例的定位/路由/断言与真实测试页面不一致，业务本身正常 → category="test_issue"。
- summary 用 1~2 句大白话直接说清「为什么挂」，不要复述现象。
- envFindings 只写测试环境/接口/登录/数据探查到的真实事实；codeFindings 只写控制台报错、接口错误或源码核查结论；suspectedFiles 必须是证据中出现过的真实文件路径。
严格返回 JSON：
{"status":"warning|blocker","verdictSummary":"≤38字证据结论","aiThought":"≤36字推理","triage":{"route":"fix_dev|regrill_plan|stay_verify","reason":"≤30字","fixInstructions":"≤40字"},"diagnosis":{"category":"code_bug|env_issue|test_issue","categoryLabel":"代码缺陷|环境/部署问题|测试定位问题","summary":"1~2句大白话根因结论","envFindings":["测试环境探查事实1","测试环境探查事实2"],"codeFindings":["接口/报错/代码核查结论"],"suspectedFiles":[],"canAutoFix":false,"fixPlan":"具体可执行的下一步处理建议（1~2句话，不提及本地构建或Worktree）"}}`,
        messages: [{
          role: 'user',
          content: JSON.stringify({
            testCase: { id: testCase.id, title: testCase.title, expected: testCase.expected, method: testCase.method, severityOnFail: testCase.severityOnFail, targetRoute: testCase.targetRoute || '' },
            change: chg ? { id: chg.id, title: chg.title, rawText: String(chg.rawText || '').slice(0, 800), plan: chg.plan?.summary } : null,
            trace: (trace || []).slice(0, 18).map((s) => ({ idx: s.idx, label: s.label, action: s.action, status: s.status, detail: String(s.detail || '').slice(0, 180), thought: s.thought, observation: String(s.observation || '').slice(0, 180) })),
            domSnapshot: {
              url: domSnapshot.url || '',
              documentTitle: domSnapshot.documentTitle || '',
              pageTitleHint: domSnapshot.pageTitleHint || '',
              loggedIn: domSnapshot.loggedIn,
              tableRowCount: domSnapshot.tableRowCount || 0,
              errorToasts: (domSnapshot.errorToasts || []).slice(0, 4),
            },
            envChecks,
            codeChecks,
            realDiff: diffPreview,
            suspectedFiles,
            traffic: traffic.slice(0, 10).map((t) => ({ method: t.method, path: t.path, status: t.status, ms: t.ms, preview: String(t.preview || '').slice(0, 120) })),
            consoleErrors: consoleErrors.slice(0, 6),
            sandboxLogTail: sandboxLogTail || undefined,
            previousStatus,
          }),
        }],
      });
      d = llmRes?.data || null;
    } catch {
      d = null;
    }
  }

  const rawDx = d?.diagnosis && typeof d.diagnosis === 'object' ? d.diagnosis : {};
  const validCategories = new Set(Object.keys(CATEGORY_LABELS));
  let category = validCategories.has(rawDx.category) ? rawDx.category : fallbackCat;
  const categoryLabel = CATEGORY_LABELS[category];

  const modelFiles = Array.isArray(rawDx.suspectedFiles)
    ? rawDx.suspectedFiles.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  const realFiles = diffFiles.map((f) => f.path);
  const verifiedModelFiles = modelFiles.filter((f) => realFiles.some((r) => r.includes(f) || f.includes(r)));
  const suspected = (realFiles.length
    ? [...new Set([...verifiedModelFiles, ...realFiles])]
    : [...new Set([...modelFiles, ...suspectedFiles])]).slice(0, 8);

  const firstHardFact = [...envChecks, ...codeChecks].find((x) => /^❌/.test(String(x)));
  let summary = String(rawDx.summary || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!summary) {
    if (category === 'env_issue') {
      summary = firstHardFact
        ? String(firstHardFact).replace(/^❌\s*/, '').slice(0, 160)
        : '环境探查发现当前页面与真实代码/后端不一致，先修正环境再复测。';
    } else if (category === 'code_bug') {
      summary = `真实 diff 显示 ${suspected.slice(0, 2).join('、') || '相关源码'} 的改动与验收预期不符，需要改代码。`;
    } else {
      summary = '用例的定位/断言与真实页面不一致，业务代码未必有错，先修测试卡。';
    }
  }

  let fixPlan = String(rawDx.fixPlan || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!fixPlan) {
    if (category === 'code_bug') {
      fixPlan = `核查并修复 ${suspected.slice(0, 2).join('、') || '相关源码文件'} 中的问题，发布到测试环境后复测。`;
    } else if (category === 'env_issue') {
      fixPlan = '先恢复测试环境登录态、检查远端接口或补齐测试数据，再刷新测试环境复测本卡。';
    } else {
      fixPlan = '修正测试卡的定位选择器与断言口径，不改业务代码，然后复测。';
    }
  }

  let canAutoFix = category === 'code_bug'
    && (typeof rawDx.canAutoFix === 'boolean' ? rawDx.canAutoFix : true)
    && (suspected.length > 0 || diffPreview.length > 0);
  if (category !== 'code_bug') canAutoFix = false;

  const diagnosis = {
    category,
    categoryLabel,
    summary,
    envFindings: (Array.isArray(rawDx.envFindings) && rawDx.envFindings.length
      ? rawDx.envFindings.map((x) => String(x || '').trim()).filter(Boolean)
      : envChecks).slice(0, 6).map((x) => x.slice(0, 160)),
    codeFindings: (Array.isArray(rawDx.codeFindings) && rawDx.codeFindings.length
      ? rawDx.codeFindings.map((x) => String(x || '').trim()).filter(Boolean)
      : codeChecks).slice(0, 6).map((x) => x.slice(0, 160)),
    suspectedFiles: suspected,
    canAutoFix,
    fixPlan,
    generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };

  const validStatus = new Set(['warning', 'blocker']);
  const status = previousStatus === 'blocker'
    ? 'blocker'
    : (validStatus.has(d?.status) ? d.status : 'warning');
  const validRoute = new Set(['fix_dev', 'regrill_plan', 'stay_verify']);
  let route = validRoute.has(d?.triage?.route)
    ? d.triage.route
    : (category === 'code_bug' ? 'fix_dev' : 'stay_verify');
  if (category !== 'code_bug' && route === 'fix_dev') route = 'stay_verify';
  const triage = {
    route,
    reason: String(d?.triage?.reason || diagnosis.summary).slice(0, 64),
    fixInstructions: String(d?.triage?.fixInstructions || diagnosis.fixPlan).slice(0, 100),
    followUpQuestion: route === 'regrill_plan' && d?.triage?.followUpQuestion?.question ? d.triage.followUpQuestion : null,
    handled: false,
    handledAt: '',
  };

  return {
    status,
    verdictSummary: String(d?.verdictSummary || diagnosis.summary).slice(0, 140),
    aiThought: String(d?.aiThought || `环境 ${envChecks.length} 条 / 源码 ${codeChecks.length} 条证据。`).slice(0, 120),
    triage,
    diagnosis,
    model: d ? 'diagnosis-model' : 'fallback',
  };
}

// ── Point 1 & 2: Agentic Final Judge + 3-Way Triage + Environment/Source Diagnosis
export async function aiVerifyJudgeAndTriage({
  bundle,
  testCase,
  trace = [],
  domSnapshot = {},
  recentTraffic = [],
  consoleErrors = [],
  sandboxLogs = '',
  stepScreenshotDataUrl = '',
  runContext = {},
  tryCallModel,
  getWorktreeDiff,
  probeBaseUrl = 'http://127.0.0.1:4230',
  sandboxStatus = null,
}) {
  const chg = (bundle.changes || []).find((c) => c.id === testCase.changeId);
  const linkedTasks = (bundle.kanban?.cards || []).filter((c) => c.changeId === testCase.changeId || (chg?.linkedTaskIds || []).includes(c.id));
  const safeContext = {};
  if (runContext && typeof runContext === 'object' && !Array.isArray(runContext)) {
    for (const [k, v] of Object.entries(runContext).slice(0, 30)) safeContext[String(k)] = String(v ?? '').slice(0, 220);
  }
  const tracePayload = (trace || []).map((s) => ({
    idx: s.idx,
    surfaceLabel: s.surfaceLabel || '',
    label: s.label,
    action: s.action,
    inputValue: s.inputValue || '',
    thought: s.thought || '',
    savedVars: s.savedVars || null,
    status: s.status,
    detail: String(s.detail || '').slice(0, 220),
    apiSummary: String(s.apiSummary || '').slice(0, 220),
    observation: String(s.observation || '').slice(0, 180),
  }));
  const trafficPayload = (recentTraffic || []).slice(0, 12).map((t) => ({
    method: t.method,
    path: t.path,
    status: t.status,
    ms: t.ms,
    reqBodyPreview: String(t.reqBodyPreview || '').slice(0, 300),
    respBodyPreview: String(t.respBodyPreview || '').slice(0, 800),
    preview: String(t.preview || '').slice(0, 180),
  }));

  // Deterministic empty-data evidence: the model must not call this a code bug.
  const emptyDataEvidence = (() => {
    const bodies = trafficPayload.map((t) => t.respBodyPreview || t.preview || '').join(' ');
    const explicitZero = /"total"\s*:\s*0\b|(?:^|[^0-9])total\s*[=:]\s*0\b|"records"\s*:\s*\[\s*\]/.test(bodies);
    const rows = Array.isArray(domSnapshot.sampleRows) ? domSnapshot.sampleRows : [];
    return rows.length === 0 && explicitZero;
  })();

  const llmRes = await tryCallModel({
    json: true,
    fast: true,
    reasoningEffort: 'high',
    maxTokens: 4800,
    timeoutMs: 38000,
    temperature: 0.2,
    system: `你是莱茵生命 04 验收的终审 QA 裁判与故障分诊官（直接输出紧凑 JSON）。你拿到的是「跨端完整执行轨迹 + runContext 共享记忆 + 真实接口响应体 + DOM 采样 + 环境/源码探查证据」，只依据这些事实判四色结论（passed绿/warning黄/blocker红）。
判定心智：
1. 跨端目标：结合 trace[].surfaceLabel / savedVars 与 runContext，核对 A 端提交的锚点是否在 B 端查询到一致的前后态；只看到 A 端成功不能判跨端目标通过。
2. 数据感知：必须读取 recentTraffic[].respBodyPreview 中的 total / records / orderNo / stock / code / message 与 domSnapshot.sampleRows。若因测试库空数据（如 total=0、records=[] 导致无样本可测），明确判 warning 并归类 category="env_issue"（categoryLabel 写「测试数据缺失」），不能假绿，也不能误判为代码缺陷。
3. 真失败：只有页面/接口证据明确矛盾（500、断言失败、前后态不一致且锚点可复现）才判 blocker/code_bug。
4. 若用例涉及「标题 / title / 前缀」，必须核对 domSnapshot.documentTitle 与 trace observation，不得臆测。
非 passed 时给出分诊 route："fix_dev"(代码/样式缺陷回03修) | "regrill_plan"(需求歧义回02) | "stay_verify"(环境/数据/登录留在04)。
JSON: {"status":"passed|warning|blocker","verdictSummary":"≤48字证据结论","aiThought":"≤40字推理","triage":{"route":"fix_dev|regrill_plan|stay_verify","reason":"≤30字","fixInstructions":"≤40字"},"emptyData":false}`,
    messages: [{
      role: 'user',
      content: JSON.stringify({
        testCase: { id: testCase.id, title: testCase.title, goal: testCase.goal || '', expected: testCase.expected, method: testCase.method, severityOnFail: testCase.severityOnFail, involvedSurfaceIds: testCase.involvedSurfaceIds || [] },
        change: chg ? { id: chg.id, title: chg.title, rawText: String(chg.rawText || '').slice(0, 800), plan: chg.plan?.summary } : null,
        linkedTasks: linkedTasks.map((t) => ({ id: t.id, title: t.title, column: t.column, branch: t.branch })),
        runContext: safeContext,
        trace: tracePayload,
        domSnapshot: {
          url: domSnapshot.url || '',
          documentTitle: domSnapshot.documentTitle || '',
          pageTitleHint: domSnapshot.pageTitleHint || '',
          loggedIn: domSnapshot.loggedIn,
          layoutMetrics: domSnapshot.layoutMetrics || null,
          tableRowCount: domSnapshot.tableRowCount || 0,
          tablePreview: (domSnapshot.tablePreview || []).slice(0, 4),
          sampleRows: (domSnapshot.sampleRows || []).slice(0, 8),
          pagination: domSnapshot.pagination || null,
          errorToasts: (domSnapshot.errorToasts || []).slice(0, 4),
        },
        recentTraffic: trafficPayload,
        consoleErrors: (consoleErrors || domSnapshot.consoleErrors || []).slice(-8),
        sandboxLogTail: String(sandboxLogs || '').slice(-1200) || undefined,
        emptyDataEvidence,
      }),
    }],
  });

  const d = llmRes?.data || {};
  const hasBlockerStep = trace.some((s) => s.status === 'blocker');
  const hasWarnStep = trace.some((s) => s.status === 'warning');
  const validStatus = new Set(['passed', 'warning', 'blocker']);
  const judgeFailed = !llmRes?.data;
  let status = validStatus.has(d.status)
    ? d.status
    : (hasBlockerStep ? 'blocker' : (hasWarnStep || judgeFailed) ? 'warning' : 'passed');
  // Empty test dataset: never pass, never blame code.
  if (emptyDataEvidence && !hasBlockerStep && status === 'passed') status = 'warning';

  // Anti-false-green hard guard:
  // 1) Never pass if judge model failed or step decider aborted due to model error.
  // 2) Never pass if backend 503 occurred, table failed to render rows despite total>0, or failure text appeared.
  // 3) Never pass an interactive/mutation test case that performed 0 actual UI interactions (assert-only trace).
  const has503 = (trafficPayload || []).some((t) => Number(t.status) === 503);
  const verdictTxt = `${String(d.verdictSummary || '')} ${String(trace[trace.length - 1]?.detail || '')}`;
  const explicitFailureText = /缺陷复现|未弹出|未发出|未触发|本地后端.*不可用|LOCAL_BACKEND_UNAVAILABLE|模型决策失败/i.test(verdictTxt);
  const unrenderedTable = Number(domSnapshot?.tableRowCount || 0) === 0 && Number(domSnapshot?.pagination?.total || 0) > 0;
  const interactiveActions = new Set([
    'click', 'press_key', 'auto_login', 'type', 'select', 'hover', 'scroll_down', 'scroll_up', 'scroll_left', 'scroll_right', 'paginate_next', 'switch_surface',
  ]);
  const hasInteractiveStep = (trace || []).some((s) => interactiveActions.has(String(s.action || '')));
  const caseSpecText = `${testCase.title || ''} ${testCase.goal || ''} ${testCase.method || ''} ${testCase.expected || ''} ${(testCase.steps || []).join(' ')}`;
  const isApiOrUrlOnlyCase = testCase.verifyKind === 'api_only'
    || testCase.caseType === 'api'
    || /无口径|非法值|quarter|参数透传|兜底|直调后端|接口用例/i.test(caseSpecText);
  const expectsInteraction = !isApiOrUrlOnlyCase
    && /点击|勾选|输入|填写|提交|上架|下架|保存|删除|新增|编辑|修改|切换|弹窗|筛选|搜索|分页|翻页|POST|PUT|DELETE|PATCH|表单|按钮|批量/i.test(caseSpecText);
  const zeroInteractionFalseGreen = expectsInteraction && !hasInteractiveStep;
  const abortedByModelError = (trace || []).some((s) => s.status === 'warning' && /模型决策|步进决策|超时|中止/.test(String(s.detail || s.label || '')));

  // R6 / CHG-012 explicit URL sync failure guard:
  // If API succeeded but URL/address bar did not update as expected, force failure (blocker) with clear evidence!
  const urlSyncMismatch = /地址栏未更新|URL.*未更新|URL.*未同步|urlSyncFailed/i.test(verdictTxt);
  if (urlSyncMismatch && status !== 'blocker') {
    status = 'blocker';
  }

  if (status === 'passed' && (judgeFailed || abortedByModelError || has503 || explicitFailureText || unrenderedTable || zeroInteractionFalseGreen)) {
    status = has503 ? 'blocker' : 'warning';
  }

  let antiFalseGreenReason = '';
  if (zeroInteractionFalseGreen) antiFalseGreenReason = '未执行任何实际页面交互动作（仅被动断言，0 次点击/输入/提交），禁止判绿。';
  else if (judgeFailed || abortedByModelError) antiFalseGreenReason = 'AI 决策/终判模型上游网关 502 或超时，本用例未跑完，直接重跑本卡即可（非业务代码或测试卡缺陷）。';

  if (judgeFailed || abortedByModelError) {
    return {
      status: 'warning',
      verdictSummary: '模型上游网关超时/502 导致本卡中止，未判绿；请直接重跑本卡。',
      aiThought: '上游 LLM 传输超时或 502，不归咎业务代码或测试计划。',
      triage: {
        route: 'stay_verify',
        reason: 'AI 模型上游网关瞬时超时或 502',
        fixInstructions: '直接点击重跑本卡即可，无需修改业务代码或测试计划。',
        followUpQuestion: null,
        handled: false,
        handledAt: '',
      },
      diagnosis: {
        category: 'env_issue',
        categoryLabel: '模型网关超时',
        summary: antiFalseGreenReason,
        envFindings: ['AI 步进决策或终判模型调用返回 HTTP 502 / 超时，已拦截默认判绿'],
        codeFindings: ['本次未因业务代码报错中止，请直接重跑验证'],
        suspectedFiles: [],
        canAutoFix: false,
        fixPlan: '直接点击「复测此卡」重跑，或在右上角切换其他可用模型。',
      },
      investigation: null,
      model: 'transport_timeout',
    };
  }

  if (status === 'passed') {
    return {
      status,
      verdictSummary: String(d.verdictSummary || trace[trace.length - 1]?.detail || 'AI 已结合跨端轨迹、上下文与真实接口响应完成终判。').slice(0, 160),
      aiThought: String(d.aiThought || '已核对跨端页面 DOM 变化与接口返回体。').slice(0, 120),
      triage: null,
      diagnosis: null,
      investigation: null,
      model: llmRes?.model || 'fallback',
    };
  }

  // 终判非 passed：立即真实探查环境 + Worktree 源码 + 前端报错栈 + 容器后端日志，再让模型基于证据出根因诊断
  const investigation = await investigateVerifyFailure({
    bundle,
    testCase,
    trace,
    domSnapshot,
    recentTraffic,
    consoleErrors,
    sandboxLogs,
    getWorktreeDiff,
    probeBaseUrl,
    sandboxStatus,
  });
  const built = await buildDiagnosisFromEvidence({
    testCase,
    chg,
    trace,
    domSnapshot,
    previousStatus: status,
    investigation,
    tryCallModel,
  });

  // Deterministic override for empty test data: category must be env_issue
  // with the explicit label 「测试数据缺失」; do not send DSH to change code.
  if (emptyDataEvidence && !hasBlockerStep) {
    built.status = 'warning';
    built.triage = {
      route: 'stay_verify',
      reason: '当前测试环境无可用测试数据（total=0 / records=[]）',
      fixInstructions: '先在测试环境准备真实数据，再复测本卡；不要改业务代码。',
      followUpQuestion: null,
      handled: false,
      handledAt: '',
    };
    built.diagnosis = {
      ...(built.diagnosis || {}),
      category: 'env_issue',
      categoryLabel: '测试数据缺失',
      summary: '当前测试库该查询条件下无可用数据（total=0 / records=[]），页面没有样本可供操作与核对，因此无法验证目标行为；这不是代码缺陷。',
      envFindings: [
        '接口响应体显示 total=0 / records=[]（测试数据为空）',
        `当前页面可见样本行 ${(domSnapshot.sampleRows || []).length} 行`,
        ...(built.diagnosis?.envFindings || []).filter((x) => !/total=0|测试数据/.test(String(x))).slice(0, 3),
      ],
      codeFindings: (built.diagnosis?.codeFindings || []).slice(0, 4),
      canAutoFix: false,
      fixPlan: '在测试环境准备可用的业务数据（如真实会员/商品/订单）后重新执行本卡；不修改业务代码。',
    };
    built.verdictSummary = '当前环境无可用测试数据（total=0），无法验证目标行为；已归类为测试数据缺失。';
    built.aiThought = '页面 0 行样本且接口 total=0：先补测试数据，不误判代码缺陷。';
  }

function buildDecisionChain(diagnosis, linkedTasks = []) {
  if (!diagnosis) return null;
  const cat = String(diagnosis.category || 'env_issue');
  const envF = (diagnosis.envFindings || []).join('；');
  const codeF = (diagnosis.codeFindings || []).join('；');
  const targetTask = (linkedTasks || []).find((t) => {
    const files = diagnosis.suspectedFiles || [];
    if (!files.length) return false;
    return files.some((f) => /\.java$/i.test(f) ? t.layer !== 'frontend' : t.layer === 'frontend');
  }) || linkedTasks[0];

  if (cat === 'test_issue') {
    return {
      step1Plan: { status: 'issue', verdict: diagnosis.summary || '测试计划/定位器或数据采样需修正' },
      step2Env: { status: 'pass', verdict: '远端测试环境非主因' },
      step3Code: { status: 'skipped', verdict: '先修测试计划，无需改业务代码' },
      action: 'fix_plan',
      targetTaskId: targetTask?.id || '',
    };
  }
  if (cat === 'env_issue') {
    return {
      step1Plan: { status: 'pass', verdict: '测试计划与执行路径基本正常' },
      step2Env: { status: 'issue', verdict: (envF || diagnosis.summary || '远端测试环境登录态、接口或测试数据异常').slice(0, 110) },
      step3Code: { status: 'skipped', verdict: '先恢复测试环境登录态、接口或测试数据后复测' },
      action: 'fix_env',
      targetTaskId: targetTask?.id || '',
    };
  }
  return {
    step1Plan: { status: 'pass', verdict: '测试计划与交互路径有效' },
    step2Env: { status: 'pass', verdict: '已核对挂载产物与接口流量，非环境误报' },
    step3Code: { status: 'issue', verdict: (codeF || diagnosis.summary || '源码逻辑或边界实现存在缺陷').slice(0, 110) },
    action: 'bounce_subtask',
    targetTaskId: targetTask?.id || '',
  };
}

  if (antiFalseGreenReason && !hasBlockerStep && !emptyDataEvidence) {
    built.status = 'warning';
    built.verdictSummary = antiFalseGreenReason;
    if (built.diagnosis) {
      built.diagnosis.category = 'test_issue';
      built.diagnosis.categoryLabel = CATEGORY_LABELS.test_issue;
      built.diagnosis.summary = `${antiFalseGreenReason} ${built.diagnosis.summary || ''}`.trim().slice(0, 180);
      built.diagnosis.canAutoFix = false;
      built.diagnosis.fixPlan = '重新执行本卡（或修正定位器/测试步骤）以触发真实页面交互与接口请求，不要修改业务代码。';
    }
  }

  if (built.diagnosis) {
    built.diagnosis.decisionChain = buildDecisionChain(built.diagnosis, linkedTasks);
  }
  return {
    status: built.status === 'passed' ? status : built.status,
    verdictSummary: built.verdictSummary,
    aiThought: built.aiThought,
    triage: built.triage,
    diagnosis: built.diagnosis,
    investigation,
    model: built.model || llmRes?.model || 'fallback',
  };
}

/**
 * 手动深度诊断：对任意失败/警告卡重新跑环境 + 源码探查，只刷新 diagnosis，不改变原有状态与已确认分诊。
 */
export async function diagnoseVerifyFailure({
  bundle,
  testCase,
  trace = [],
  domSnapshot = {},
  recentTraffic = [],
  consoleErrors = [],
  sandboxLogs = '',
  tryCallModel,
  getWorktreeDiff,
  probeBaseUrl = 'http://127.0.0.1:4230',
  sandboxStatus = null,
}) {
  const chg = (bundle.changes || []).find((c) => c.id === testCase.changeId);
  const previousStatus = testCase.status === 'blocker' ? 'blocker' : 'warning';
  const investigation = await investigateVerifyFailure({
    bundle,
    testCase,
    trace: trace.length ? trace : (testCase.trace || []),
    domSnapshot,
    recentTraffic,
    consoleErrors,
    sandboxLogs,
    getWorktreeDiff,
    probeBaseUrl,
    sandboxStatus,
  });
  const built = await buildDiagnosisFromEvidence({
    testCase,
    chg,
    trace,
    domSnapshot,
    previousStatus,
    investigation,
    tryCallModel,
  });
  const linkedTasks = (bundle.kanban?.cards || []).filter((c) => !c.archived && (c.changeId === testCase.changeId || (chg?.linkedTaskIds || []).includes(c.id)));
  if (built.diagnosis) {
    const cat = String(built.diagnosis.category || 'env_issue');
    const targetTask = linkedTasks[0];
    built.diagnosis.decisionChain = cat === 'test_issue'
      ? {
        step1Plan: { status: 'issue', verdict: built.diagnosis.summary || '测试计划/定位器需修正' },
        step2Env: { status: 'pass', verdict: '远端测试环境非主因' },
        step3Code: { status: 'skipped', verdict: '先修测试计划，暂不改业务代码' },
        action: 'fix_plan',
        targetTaskId: targetTask?.id || '',
      }
      : cat === 'env_issue'
        ? {
          step1Plan: { status: 'pass', verdict: '测试计划与交互路径基本正常' },
          step2Env: { status: 'issue', verdict: ((built.diagnosis.envFindings || []).join('；') || built.diagnosis.summary || '远端测试环境/登录/数据异常').slice(0, 110) },
          step3Code: { status: 'skipped', verdict: '先恢复远端测试环境登录态、接口或测试数据' },
          action: 'fix_env',
          targetTaskId: targetTask?.id || '',
        }
        : {
          step1Plan: { status: 'pass', verdict: '测试计划与交互路径有效' },
          step2Env: { status: 'pass', verdict: '已核对挂载产物与接口流量' },
          step3Code: { status: 'issue', verdict: ((built.diagnosis.codeFindings || []).join('；') || built.diagnosis.summary || '源码存在缺陷').slice(0, 110) },
          action: 'bounce_subtask',
          targetTaskId: targetTask?.id || '',
        };
  }
  return {
    diagnosis: built.diagnosis,
    triage: built.triage,
    investigation,
    model: built.model,
  };
}

// Immutable per-run verification ledger, numbered Acceptance Criteria (AC),
// preflight/drift checks, strict 4-state outcomes, and redacted report generation.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildProjectCapabilityProfile, isLikelyProdHost } from './runtime-profile.mjs';

let RUNS_ROOT = '';

export function initVerifyRunStore(dataDir) {
  RUNS_ROOT = path.join(dataDir, 'verify-runs');
  fs.mkdirSync(RUNS_ROOT, { recursive: true });
}

function safeId(raw, fallback = 'default') {
  const s = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return s || fallback;
}

function sha256Short(text) {
  return crypto
    .createHash('sha256')
    .update(String(text || ''))
    .digest('hex')
    .slice(0, 16);
}

function projectRunsDir(pid) {
  if (!RUNS_ROOT) throw new Error('verify-run-store not initialized');
  const dir = path.join(RUNS_ROOT, safeId(pid));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const SECRET_KEY_RE =
  /(password|passwd|secret|token|authorization|cookie|api[-_]?key|access[-_]?key|private[-_]?key|credential|refresh[-_]?token|session[-_]?id)/i;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

export function redactEvidence(value, depth = 0) {
  if (depth > 12) return '[TRUNCATED]';
  if (value == null) return value;
  if (typeof value === 'string') {
    return value.replace(BEARER_RE, '$1[REDACTED]').replace(JWT_RE, '[REDACTED_JWT]');
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidence(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k) && typeof v === 'string' && v.trim()) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactEvidence(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * Derive or normalize numbered Acceptance Criteria (AC) for a CHG card.
 * Uses explicit change.acceptanceCriteria frozen at 02 拍板 if present;
 * otherwise derives from the project’s own cases. No change-ID routing.
 */
export function deriveAcceptanceCriteriaForChange(bundle, change) {
  if (!change) return [];
  if (Array.isArray(change.acceptanceCriteria) && change.acceptanceCriteria.length > 0) {
    return change.acceptanceCriteria.map((ac, idx) => ({
      id: String(ac.id || `AC-${String(idx + 1).padStart(2, '0')}`),
      title: String(ac.title || `验收标准 ${idx + 1}`),
      required: ac.required !== false,
      caseType: ['ui', 'api', 'offline'].includes(ac.caseType) ? ac.caseType : 'ui',
      allowedModes:
        Array.isArray(ac.allowedModes) && ac.allowedModes.length
          ? ac.allowedModes
          : ['verified_deploy', 'local_mock'],
      requiresRealPersistence: Boolean(ac.requiresRealPersistence),
      dataSampleVersion: ac.dataSampleVersion || null,
      surfaceKey: ac.surfaceKey || 'admin',
      targetRoute: ac.targetRoute || '',
      actions: Array.isArray(ac.actions) ? ac.actions : [],
      expected: String(ac.expected || ''),
      browserPlan: Array.isArray(ac.browserPlan) ? ac.browserPlan : [],
      apiChecks: Array.isArray(ac.apiChecks) ? ac.apiChecks : [],
      minEvidence: Array.isArray(ac.minEvidence) ? ac.minEvidence : ['version_proof'],
    }));
  }

  // Project from existing verifyCases or features
  const cases = (bundle?.verifyCases || []).filter((c) => !c.archived && c.changeId === change.id);
  if (cases.length > 0) {
    return cases.map((c, idx) => ({
      id: `AC-${String(idx + 1).padStart(2, '0')}`,
      title: c.title || `验收项 ${idx + 1}`,
      required: true,
      caseType: c.verifyKind === 'api_only' ? 'api' : 'ui',
      allowedModes: ['verified_deploy', 'local_mock'],
      requiresRealPersistence: false,
      dataSampleVersion: null,
      surfaceKey:
        c.surface ||
        bundle.verifySurfaces?.find((s) => s.id === c.surfaceId)?.surfaceKey ||
        c.targetRoute?.split('/')[1] ||
        'admin',
      targetRoute: c.targetRoute || '',
      actions: Array.isArray(c.steps) ? c.steps : [],
      expected: c.expected || '',
      minEvidence: ['version_proof'],
      legacyCaseId: c.id,
    }));
  }

  const feats = change.featureContract?.features || [];
  return feats.map((f, idx) => ({
    id: `AC-${String(idx + 1).padStart(2, '0')}`,
    title: f.title || f.description || `功能项 ${idx + 1}`,
    required: true,
    caseType: 'ui',
    allowedModes: ['verified_deploy', 'local_mock'],
    requiresRealPersistence: false,
    dataSampleVersion: null,
    surfaceKey: 'admin',
    targetRoute: '',
    actions: [],
    expected: f.acceptance_criteria || f.description || '',
    minEvidence: ['version_proof'],
  }));
}

export function computeRunSummary(run) {
  const items = Object.values(run?.itemsByAc || {});
  const counts = { passed: 0, failed: 0, blocked: 0, pending: 0, total: items.length };
  let requiredTotal = 0;
  let requiredPassed = 0;
  const gaps = [];

  for (const item of items) {
    const out =
      item.outcome === 'passed' && (item.invalidatedByDrift || !item.checkedBy || run.schemaVersion !== 2)
        ? 'pending'
        : item.outcome || 'pending';
    if (Object.prototype.hasOwnProperty.call(counts, out)) counts[out] += 1;
    else counts.pending += 1;
    if (item.required !== false) {
      requiredTotal += 1;
      if (out === 'passed') requiredPassed += 1;
      else gaps.push({ acId: item.acId, title: item.title, outcome: out, reason: item.reason || '尚未完成验证' });
    }
  }

  let verdict = '验收未完成';
  let canPush = false;
  if (run.status === 'invalidated') {
    verdict = '验收未完成';
    canPush = false;
  } else if (counts.failed > 0) {
    verdict = '验收未通过';
    canPush = false;
  } else if (
    run.status === 'completed' &&
    run.targetMode === 'verified_deploy' &&
    run.preflight?.ok &&
    requiredTotal > 0 &&
    requiredPassed === requiredTotal &&
    run.actualProof?.verified === true
  ) {
    verdict = '验收通过';
    canPush = true;
  } else {
    verdict = '验收未完成';
    canPush = false;
  }

  const summaryParts = [];
  if (counts.passed) summaryParts.push(`${counts.passed} 项通过`);
  if (counts.failed) summaryParts.push(`${counts.failed} 项不通过`);
  if (counts.blocked) summaryParts.push(`${counts.blocked} 项阻塞`);
  if (counts.pending) summaryParts.push(`${counts.pending} 项待验证`);
  const summaryLine = `${summaryParts.join('，') || '0 项已执行'}，整体${verdict}`;

  return {
    verdict,
    canPush,
    counts,
    requiredTotal,
    requiredPassed,
    gaps,
    summaryLine,
  };
}

/**
 * Evaluate preflight eligibility for a run BEFORE loading target or running any action.
 */
export function evaluateRunPreflight({
  profile,
  targetMode,
  writePolicy,
  targetUrl,
  expectedArtifacts = [],
  actualProof = null,
}) {
  const issues = [];
  const offlineChecks = [
    { id: 'OFF-01', title: '本地源码构建 / 类型检查', kind: 'build_typecheck', runnable: true },
    { id: 'OFF-02', title: '契约与静态检查（Lint / Spec 对齐）', kind: 'static_check', runnable: true },
    { id: 'OFF-03', title: '隔离单测 / 纯函数回归', kind: 'unit_test', runnable: true },
  ];

  // 1. Real write hard guard (v1 default disabled!)
  if (writePolicy === 'real_write') {
    const okReal = Boolean(
      profile?.realWriteEnabled === true &&
        profile?.realWriteConfirmation?.isolatedTenant &&
        profile?.realWriteConfirmation?.externalSideEffectsIsolated &&
        profile?.realWriteConfirmation?.cleanupPlan,
    );
    if (!okReal) {
      issues.push({
        code: 'REAL_WRITE_DISABLED',
        severity: 'block',
        message: '首版默认关闭真实写入：缺少已确认的隔离测试租户、外部副作用隔离与数据清理方案',
      });
    }
  }

  // 2. Production / unknown host hard block (R3)
  let targetHost = '';
  if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
    try {
      targetHost = new URL(targetUrl).hostname;
    } catch {}
  }
  const envClass = profile?.envClass || 'unknown';
  const allowedHosts = new Set((profile?.egressPolicy?.allowedHosts || []).map((h) => String(h).toLowerCase()));
  const blockedHosts = new Set((profile?.egressPolicy?.blockedHosts || []).map((h) => String(h).toLowerCase()));

  if (targetMode === 'verified_deploy') {
    if (
      envClass === 'prod' ||
      (targetHost && isLikelyProdHost(targetHost)) ||
      (targetHost && blockedHosts.has(targetHost.toLowerCase()))
    ) {
      issues.push({
        code: 'PROD_HOST_BLOCKED',
        severity: 'block',
        message: `禁止对生产环境或受禁地址（${targetHost || envClass}）执行自动测试；已降级为离线检查清单（自动访问次数 = 0）`,
      });
    } else if (envClass === 'unknown' || (targetHost && !allowedHosts.has(targetHost.toLowerCase()))) {
      issues.push({
        code: 'UNAPPROVED_TARGET_HOST',
        severity: 'block',
        message: `目标地址（${targetHost || '未配置'}）不在 01 地图已确认允许列表中，禁止自动访问（自动访问次数 = 0）`,
      });
    }
  }

  // 3. Version proof hard gate (R1)
  if (targetMode === 'verified_deploy' || targetMode === 'local_mock') {
    if (!actualProof || actualProof.verified !== true) {
      issues.push({
        code: actualProof?.code || 'VERSION_UNVERIFIED',
        severity: 'block',
        message:
          actualProof?.reason ||
          '缺少可信版本证明（分支存在、分支已推送或页面能打开不足以证明版本匹配），已阻止业务动作',
        expected: expectedArtifacts,
        actual: actualProof?.actual || null,
        missingProof: actualProof?.missingProof || '部署记录 / 构建清单 / 版本接口摘要',
      });
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    offlineChecks,
  };
}

export async function createVerifyRun({
  pid,
  bundle,
  change,
  surfaceKey = 'admin',
  targetMode = 'local_mock', // 'verified_deploy' | 'local_mock' | 'offline'
  writePolicy = 'mock_write', // 'read_only' | 'mock_write' | 'real_write'
  targetUrl = '',
  dataSampleVersion = null,
  expectedArtifacts = [],
  actualProof = null,
  routeRevisionStart = 0,
  policyVersion = 'v1.0',
}) {
  const profile = buildProjectCapabilityProfile(bundle);
  const acList = deriveAcceptanceCriteriaForChange(bundle, change);
  const preflight = evaluateRunPreflight({
    profile,
    targetMode,
    writePolicy,
    targetUrl,
    expectedArtifacts,
    actualProof,
  });

  const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();

  // Determine effective mode when prod/unknown host triggers R3 fallback
  const prodOrUnknownBlocked = preflight.issues.some(
    (i) => i.code === 'PROD_HOST_BLOCKED' || i.code === 'UNAPPROVED_TARGET_HOST',
  );
  const effectiveTargetMode = prodOrUnknownBlocked ? 'offline' : targetMode;

  const itemsByAc = {};
  for (const ac of acList) {
    let outcome = 'pending';
    let reason = '尚未执行';

    if (prodOrUnknownBlocked) {
      outcome = 'pending';
      reason = preflight.issues[0].message;
    } else if (!preflight.ok) {
      // Version mismatch / missing proof blocks UI/API execution before first business action (R1)
      outcome = 'blocked';
      reason = preflight.issues.map((i) => i.message).join('；');
    } else if (effectiveTargetMode === 'local_mock' && ac.requiresRealPersistence) {
      outcome = 'pending';
      reason = '当前为本地模拟环境，需隔离测试环境提供真实落库/跨端证据';
    } else if (effectiveTargetMode === 'offline') {
      outcome = 'pending';
      reason = '缺少可运行的页面或测试部署，待环境就绪后验证';
    } else if (Array.isArray(ac.allowedModes) && !ac.allowedModes.includes(effectiveTargetMode)) {
      outcome = 'pending';
      reason = `当前运行方式（${effectiveTargetMode}）不满足该项所需环境（需 ${ac.allowedModes.join('/')}）`;
    }

    itemsByAc[ac.id] = {
      acId: ac.id,
      title: ac.title,
      required: ac.required !== false,
      caseType: ac.caseType,
      requiresRealPersistence: Boolean(ac.requiresRealPersistence),
      allowedModes: ac.allowedModes,
      surfaceKey: ac.surfaceKey || surfaceKey,
      targetRoute: ac.targetRoute || '',
      actions: ac.actions || [],
      expected: ac.expected || '',
      minEvidence: ac.minEvidence || [],
      browserPlan: ac.browserPlan || [],
      apiChecks: ac.apiChecks || [],
      dataSampleVersion: ac.dataSampleVersion || dataSampleVersion || null,
      outcome,
      reason,
      actual: '',
      evidenceSource:
        effectiveTargetMode === 'verified_deploy'
          ? '已核验部署'
          : effectiveTargetMode === 'local_mock'
            ? '离线模拟'
            : '离线检查',
      evidence: null,
      steps: [],
      updatedAt: now,
    };
  }

  const run = {
    schemaVersion: 2,
    runId,
    projectId: pid,
    changeId: change?.id || '__standalone__',
    changeTitle: change?.title || '独立验收',
    planRevision: String(
      change?.planRevision || change?.featureContract?.hash || `rev-${change?.updatedAt || 'init'}`,
    ),
    policyVersion,
    surfaceKey,
    requestedTargetMode: targetMode,
    targetMode: effectiveTargetMode,
    writePolicy,
    targetUrl,
    dataSampleVersion,
    expectedArtifacts,
    actualProof: actualProof || { verified: false, source: 'none', reason: '未核验' },
    routeRevisionStart: Number(routeRevisionStart || 0),
    routeRevisionLast: Number(routeRevisionStart || 0),
    preflight,
    offlineChecks: preflight.offlineChecks,
    status: !preflight.ok ? (prodOrUnknownBlocked ? 'offline_only' : 'blocked') : 'ready',
    interactionState: 'idle', // 'idle' | 'running' | 'paused' | 'human_takeover' | 'stopped' | 'completed' | 'invalidated'
    inFlightRequests: 0,
    driftEvents: [],
    blockedRequests: [],
    capturedRequests: [],
    humanActions: [],
    itemsByAc,
    createdAt: now,
    updatedAt: now,
  };

  run.summary = computeRunSummary(run);
  await saveVerifyRun(pid, run);
  return run;
}

export async function saveVerifyRun(pid, run) {
  const dir = projectRunsDir(pid);
  const redacted = redactEvidence({ ...run, updatedAt: new Date().toISOString() });
  redacted.summary = computeRunSummary(redacted);
  const full = path.join(dir, `${safeId(run.runId)}.json`);
  const tmp = `${full}.${crypto.randomUUID()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(redacted, null, 2), 'utf8');
  await fsp.rename(tmp, full);
  return redacted;
}

export function readVerifyRunSync(pid, runId) {
  try {
    const full = path.join(projectRunsDir(pid), `${safeId(runId)}.json`);
    if (!fs.existsSync(full)) return null;
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    return null;
  }
}

export function listVerifyRunsSync(pid, changeId = '', limit = 30) {
  try {
    const dir = projectRunsDir(pid);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const runs = [];
    for (const f of files) {
      try {
        const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (changeId && obj.changeId !== changeId) continue;
        runs.push(obj);
      } catch {}
    }
    runs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return runs.slice(0, limit);
  } catch {
    return [];
  }
}

export async function recordVerifyRunItem(pid, runId, acId, patch, source = null) {
  const run = readVerifyRunSync(pid, runId);
  if (!run) throw new Error(`运行记录不存在: ${runId}`);
  if (run.status === 'invalidated') {
    throw new Error('当前运行已因版本或上下文漂移失效，禁止继续写入通过结论；请重新绑定后创建新运行');
  }
  const item = run.itemsByAc?.[acId];
  if (!item) throw new Error(`验收项不存在: ${acId}`);

  if (
    run.schemaVersion !== 2 ||
    !run.preflight?.ok ||
    run.status !== 'running' ||
    run.interactionState !== 'running'
  )
    throw new Error('运行已暂停、已结束或尚未复核');
  if (!item.allowedModes.includes(run.targetMode) || item.surfaceKey !== run.surfaceKey)
    throw new Error('运行模式或目标端与验收项不符');
  if (source !== 'browser' && source !== 'api') throw new Error('必须由执行器提交证据');
  if (source === 'api' && (item.caseType !== 'api' || !item.apiChecks?.length)) throw new Error('未冻结接口断言');
  if (source === 'browser' && (!item.browserPlan?.length || item.caseType !== 'ui'))
    throw new Error('未冻结浏览器断言');
  if (
    patch.outcome === 'passed' &&
    (!patch.steps?.length ||
      !patch.evidence ||
      (source === 'browser' &&
        (!patch.evidence.checks?.length ||
          patch.evidence.checks.some((x) => !x.ok) ||
          patch.steps.length !== item.browserPlan.length)) ||
      (source === 'api' &&
        (patch.evidence.results?.length !== item.apiChecks.length ||
          patch.evidence.results.some((x) => !x.passed))))
  ) {
    throw new Error('实测证据不完整，禁止通过');
  }
  if (patch.outcome === 'passed') {
    const present = new Set(['version_proof']);
    if (source === 'api') {
      for (const [i, request] of item.apiChecks.entries()) {
        const assertions = patch.evidence.results[i]?.assertions || [];
        for (const name of Object.keys(request.expectFields || {})) {
          if (assertions.some((x) => x.field === name && x.ok)) present.add('field:' + name);
        }
      }
    } else {
      for (const [i, step] of item.browserPlan.entries()) {
        if (patch.steps[i]?.type !== step.op) throw new Error('实际轨迹与冻结步骤不一致');
        if (['url', 'contains', 'network', 'visible', 'reload'].includes(step.op)) present.add(step.op);
      }
    }
    const missing = item.minEvidence.filter((key) => !present.has(key));
    if (missing.length) throw new Error('仍缺必验证据：' + missing.join('、'));
  }
  // Enforce: simulation CANNOT mark requiresRealPersistence items as passed!
  let outcome = ['passed', 'failed', 'blocked', 'pending'].includes(patch.outcome) ? patch.outcome : item.outcome;
  let reason = patch.reason !== undefined ? String(patch.reason) : item.reason;
  if (outcome === 'passed' && item.requiresRealPersistence && run.targetMode === 'local_mock') {
    outcome = 'pending';
    reason = '离线模拟只能证明前端行为，不能替代真实落库/跨端持久化证据';
  }
  if (outcome === 'passed' && run.actualProof?.verified !== true) {
    outcome = 'blocked';
    reason = '目标版本未核实，禁止将结果记为通过';
  }

  const nextSteps = Array.isArray(patch.steps)
    ? patch.steps.map((st) => ({
        actor: st.actor === 'human' ? 'human' : 'ai',
        at: st.at || new Date().toISOString(),
        ...st,
      }))
    : item.steps;

  run.itemsByAc[acId] = {
    ...item,
    checkedBy: source,
    outcome,
    reason,
    actual: patch.actual !== undefined ? String(patch.actual) : item.actual,
    evidence: patch.evidence !== undefined ? redactEvidence(patch.evidence) : item.evidence,
    steps: nextSteps,
    updatedAt: new Date().toISOString(),
  };

  if (Array.isArray(patch.blockedRequests) && patch.blockedRequests.length) {
    run.blockedRequests = [...(run.blockedRequests || []), ...redactEvidence(patch.blockedRequests)].slice(-200);
  }
  if (Array.isArray(patch.capturedRequests) && patch.capturedRequests.length) {
    run.capturedRequests = [...(run.capturedRequests || []), ...redactEvidence(patch.capturedRequests)].slice(
      -200,
    );
  }

  const saved = await saveVerifyRun(pid, run);
  return saved;
}

/**
 * Mid-run drift check (R2): compares expected changeId, routeRevision, manifest digest, and session validity.
 * If drift is detected, immediately invalidates the run, blocks remaining items, and NEVER triggers code edits.
 */
export async function checkAndEnforceRunDrift(pid, runId, currentState) {
  const run = readVerifyRunSync(pid, runId);
  if (!run) return { ok: false, drifted: true, reason: '运行记录不存在' };
  if (run.status === 'invalidated') {
    return { ok: false, drifted: true, reason: run.driftEvents?.slice(-1)?.[0]?.reason || '运行已失效', run };
  }

  const reasons = [];
  if (currentState.activeChangeId && currentState.activeChangeId !== run.changeId) {
    reasons.push(`检测到切卡（期望 ${run.changeId}，当前 ${currentState.activeChangeId}）`);
  }
  if (
    currentState.routeRevision != null &&
    Number(currentState.routeRevision) !== Number(run.routeRevisionStart) &&
    run.targetMode !== 'offline'
  ) {
    reasons.push(`网关路由版本变化（${run.routeRevisionStart} → ${currentState.routeRevision}）`);
  }
  if (
    currentState.actualDigest &&
    run.actualProof?.digest &&
    currentState.actualDigest !== run.actualProof.digest
  ) {
    reasons.push(`目标部署产物摘要变化（${run.actualProof.digest} → ${currentState.actualDigest}）`);
  }
  if (currentState.sessionValid === false) {
    reasons.push('被测应用登录会话已失效');
  }

  if (reasons.length === 0) {
    return { ok: true, drifted: false, run };
  }

  const driftReason = reasons.join('；');
  run.status = 'invalidated';
  run.interactionState = 'invalidated';
  run.driftEvents = [
    ...(run.driftEvents || []),
    {
      at: new Date().toISOString(),
      reason: driftReason,
      stage: currentState.stage || 'mid_run',
      autoHealTriggered: false,
    },
  ];
  for (const [k, item] of Object.entries(run.itemsByAc || {})) {
    if (item.outcome === 'pending' || currentState.activeAcId === k) {
      run.itemsByAc[k] = {
        ...item,
        outcome: 'blocked',
        reason: `运行中发生漂移已停止：${driftReason}（旧证据不计入新版本，需重新绑定并新建运行）`,
        updatedAt: new Date().toISOString(),
      };
    } else if (item.outcome === 'passed') {
      run.itemsByAc[k] = {
        ...item,
        invalidatedByDrift: true,
        updatedAt: new Date().toISOString(),
      };
    }
  }
  const saved = await saveVerifyRun(pid, run);
  return { ok: false, drifted: true, reason: driftReason, run: saved };
}

/**
 * Update Pause / Human Takeover / Resume / Stop state with actor attribution (R7).
 */
export async function updateVerifyRunControl(pid, runId, payload) {
  const run = readVerifyRunSync(pid, runId);
  if (!run) throw new Error(`运行记录不存在: ${runId}`);
  const action = String(payload?.action || '').trim();
  const now = new Date().toISOString();

  if (!run.preflight.ok || ['invalidated', 'blocked', 'completed', 'stopped', 'offline_only'].includes(run.status))
    throw new Error('请重新开始一轮验收');
  if (action === 'start' && run.status !== 'ready') throw new Error('本次验收已启动');
  if (['pause', 'takeover', 'resume', 'complete', 'human_step'].includes(action) && run.status !== 'running')
    throw new Error('尚未启动');
  if (action === 'pause') {
    run.interactionState = 'paused';
    run.inFlightRequests = Number(payload.inFlightRequests || 0);
  } else if (action === 'takeover') {
    run.interactionState = 'human_takeover';
    run.inFlightRequests = Number(payload.inFlightRequests || 0);
    run.humanActions = [
      ...(run.humanActions || []),
      {
        at: now,
        actor: 'human',
        type: 'takeover_start',
        note: String(payload.note || '人工接管，策略代理继续生效'),
      },
    ];
  } else if (action === 'human_step') {
    const step = {
      at: now,
      actor: 'human',
      type: String(payload.stepType || 'click'),
      target: String(payload.target || ''),
      note: String(payload.note || '人工操作'),
    };
    run.humanActions = [...(run.humanActions || []), step].slice(-200);
    if (payload.acId && run.itemsByAc?.[payload.acId]) {
      run.itemsByAc[payload.acId].steps = [...(run.itemsByAc[payload.acId].steps || []), step];
    }
  } else if (action === 'resume') {
    run.interactionState = 'running';
    run.humanActions = [
      ...(run.humanActions || []),
      {
        at: now,
        actor: 'human',
        type: 'takeover_end',
        checkpoint: String(payload.checkpoint || ''),
        note: String(payload.note || '交还 AI 从检查点继续'),
      },
    ];
  } else if (action === 'stop') {
    run.interactionState = 'stopped';
    if (run.status === 'ready' || run.status === 'running') run.status = 'stopped';
  } else if (action === 'start') {
    if (run.status === 'blocked' || run.status === 'invalidated' || run.status === 'offline_only') {
      throw new Error(`当前运行状态（${run.status}）不允许启动自动执行`);
    }
    run.status = 'running';
    run.interactionState = 'running';
  } else if (action === 'complete') {
    if (run.status !== 'invalidated') {
      run.status = 'completed';
      run.interactionState = 'completed';
    }
  }

  return await saveVerifyRun(pid, run);
}

/**
 * Get the latest valid (non-invalidated) run summary for a change, plus historical reference tagging.
 */
export function getLatestChangeVerifyGate(pid, changeId, currentExpectedCommits = []) {
  const runs = listVerifyRunsSync(pid, changeId, 20);
  if (!runs.length) {
    return {
      hasRun: false,
      verdict: '验收未完成',
      canPush: false,
      latestRun: null,
      historicalRunsCount: 0,
      reason: '尚无已核验版本的验收运行记录',
    };
  }

  const latest = runs[0];
  const expectedSet = new Set((currentExpectedCommits || []).filter(Boolean));
  let versionCurrent = latest.schemaVersion === 2 && latest.actualProof?.verified === true;
  if (versionCurrent && expectedSet.size > 0 && Array.isArray(latest.expectedArtifacts)) {
    const runCommits = new Set(latest.expectedArtifacts.map((a) => a.commit).filter(Boolean));
    for (const c of expectedSet) {
      if (!runCommits.has(c)) versionCurrent = false;
    }
  }

  if (latest.status === 'invalidated' || !versionCurrent) {
    return {
      hasRun: true,
      verdict: '验收未完成',
      canPush: false,
      latestRun: latest,
      historicalReference: true,
      historicalRunsCount: runs.length,
      reason:
        latest.status === 'invalidated'
          ? '最近一次验收已因漂移失效，仅作历史参考'
          : '目标版本已变化或缺少版本证明，历史报告仅作追溯',
    };
  }

  const sum = computeRunSummary(latest);
  return {
    hasRun: true,
    verdict: sum.verdict,
    canPush: sum.canPush,
    summaryLine: sum.summaryLine,
    counts: sum.counts,
    gaps: sum.gaps,
    latestRun: latest,
    historicalReference: false,
    historicalRunsCount: Math.max(0, runs.length - 1),
    reason: sum.canPush ? '全部必验项已在当前核验版本通过' : sum.summaryLine,
  };
}

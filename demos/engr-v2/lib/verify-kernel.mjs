// Unified 04 Verification Kernel.
// Orchestrates frozen VerifyPlan execution across both Live iframe and Headless Playwright drivers
// with readiness gates, bounded non-destructive backoff retries, auth/jitter detection, and deterministic verdicts.
import { validateVerifyPlan } from './verify-plan.mjs';
import { evaluateAssertions, computeDeterministicVerdict } from './verify-assertions.mjs';

const JITTER_STATUS_SET = new Set([502, 503, 504]);
const BUSINESS_ERROR_STATUS_SET = new Set([400, 403, 404, 409, 422, 500]);
const READ_BACKOFF_MS = [300, 900];

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error('ABORTED'));
  const t = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(t);
    reject(new Error('ABORTED'));
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

function detectAuthSignals(obs, step) {
  if (step?.allowAuthPage) return false;
  const net = obs?.network || [];
  if (net.some((n) => Number(n.status) === 401)) return true;
  if (net.some((n) => [301, 302, 303, 307].includes(Number(n.status)) && /\/(?:user\/login|login|signin)(?:[/?#]|$)/i.test(String(n.headers?.location || '')))) {
    return true;
  }
  const urlAfter = String(obs?.urlAfter || '');
  const urlBefore = String(obs?.urlBefore || '');
  const redirectedToLogin = /\/(?:user\/login|login|signin)(?:[/?#]|$)/i.test(urlAfter)
    && !/\/(?:user\/login|login|signin)(?:[/?#]|$)/i.test(urlBefore);
  if (redirectedToLogin) return true;
  if (obs?.dom?.loggedIn === false || obs?.dom?.hasPasswordInput === true) {
    if (!/\/(?:user\/login|login|signin)/i.test(String(step?.route || ''))) return true;
  }
  return false;
}

function detectJitterSignals(obs, err) {
  const msg = String(err?.message || err || '');
  if (/ECONNRESET|ETIMEDOUT|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_NETWORK|socket hang up/i.test(msg)) {
    return { jitter: true, reason: msg.slice(0, 120) };
  }
  const net = obs?.network || [];
  const bad = net.find((n) => JITTER_STATUS_SET.has(Number(n.status)) || n.failed === true);
  if (bad) {
    return {
      jitter: true,
      reason: bad.failed
        ? `网络请求失败 ${bad.method || 'GET'} ${bad.path || ''} (${bad.errorText || 'network_error'})`
        : `HTTP ${bad.status} ${bad.method || 'GET'} ${bad.path || ''}`,
    };
  }
  return { jitter: false, reason: '' };
}

function detectEmptyData(obs) {
  const net = obs?.network || [];
  const explicitZero = net.some((n) => {
    const raw = String(n.respBodyPreview || n.respBody || '');
    return /"total"\s*:\s*0\b|"totalCount"\s*:\s*0\b|"records"\s*:\s*\[\s*\]/.test(raw) || /^\s*\[\s*\]\s*$/.test(raw);
  });
  const rows = Number(obs?.dom?.rowCount ?? (obs?.dom?.sampleRows?.length || 0));
  return explicitZero && rows === 0;
}

/**
 * Execute a frozen VerifyPlan using any compliant driver (Playwright or Live iframe adapter).
 */
export async function executeVerifyPlan({
  plan,
  driver,
  versionProof = null,
  signal,
  maxDurationMs = 90000,
  vars = {},
  onStep,
}) {
  const validation = validateVerifyPlan(plan);
  if (!validation.ok) {
    return {
      outcome: 'blocked',
      uiStatus: 'warning',
      reasonCode: 'INVALID_PLAN',
      summary: `VerifyPlan 校验失败：${validation.errors.join('；')}`,
      planHash: plan?.planHash || '',
      stepResults: [],
      observations: [],
      assertionResults: [],
      retries: [],
      recoveredFrom: [],
      durationMs: 0,
    };
  }

  const startedAt = Date.now();
  const stepResults = [];
  const observations = [];
  const retries = [];
  const recoveredFrom = [];
  const runtimeVars = { ...vars };

  let authBlocked = false;
  let envJitterBlocked = false;
  let selectorDriftStep = null;
  let emptyDataDetected = false;

  const probeSelectors = [...new Set(
    (plan.assertions || [])
      .map((a) => (typeof a.target === 'object' && a.target?.css ? String(a.target.css) : ''))
      .filter(Boolean),
  )];

  for (const step of plan.steps) {
    if (signal?.aborted) {
      stepResults.push({
        stepId: step.id,
        op: step.op,
        effect: step.effect,
        executed: false,
        status: 'blocked',
        reasonCode: 'ABORTED',
        detail: '执行已被中止',
        attempts: 0,
        durationMs: 0,
      });
      break;
    }

    if (Date.now() - startedAt > maxDurationMs) {
      stepResults.push({
        stepId: step.id,
        op: step.op,
        effect: step.effect,
        executed: false,
        status: 'blocked',
        reasonCode: 'PLAN_TIMEOUT',
        detail: `整卡超时（>${maxDurationMs}ms）`,
        attempts: 0,
        durationMs: 0,
      });
      break;
    }

    const stepStart = Date.now();
    let attempt = 0;
    let maxAttempts = step.effect === 'read' ? 3 : 1; // 1 initial + up to 2 retries for read jitter / DOM detach
    let stepOutcome = null;
    let lastObs = null;

    while (attempt < maxAttempts) {
      attempt += 1;
      const attemptStart = Date.now();
      try {
        if (typeof driver.waitForReady === 'function') {
          await driver.waitForReady({ timeoutMs: step.timeoutMs || 5000, signal });
        }
        const execRes = await driver.runStep(step, { vars: runtimeVars, attempt, signal });
        if (typeof driver.waitForReady === 'function') {
          await driver.waitForReady({ timeoutMs: step.timeoutMs || 5000, signal });
        }
        const obs = typeof driver.captureObservation === 'function'
          ? await driver.captureObservation({
            stepId: step.id,
            op: step.op,
            attempt,
            durationMs: Date.now() - attemptStart,
            probeSelectors,
            ...(execRes?.mark || {}),
          })
          : (execRes?.observation || { stepId: step.id, op: step.op, attempt, durationMs: Date.now() - attemptStart, dom: {}, network: [], consoleErrors: [], pageErrors: [], captureStatus: 'unavailable' });
        obs.stepId = step.id;
        obs.op = step.op;
        obs.attempt = attempt;
        obs.durationMs = Date.now() - attemptStart;
        lastObs = obs;
        observations.push(obs);

        if (execRes?.savedVars && typeof execRes.savedVars === 'object') {
          Object.assign(runtimeVars, execRes.savedVars);
        }

        // Check auth expiry immediately (do not continue business flow!)
        if (detectAuthSignals(obs, step)) {
          authBlocked = true;
          stepOutcome = {
            stepId: step.id,
            op: step.op,
            effect: step.effect,
            executed: true,
            status: 'blocked',
            reasonCode: 'AUTH_EXPIRED',
            detail: '检测到 401 或登录重定向，中止业务流程',
            attempts: attempt,
            durationMs: Date.now() - stepStart,
          };
          break;
        }

        // Check selector drift (only retry on DOM detach, never blind-click)
        if (execRes?.code === 'DOM_DETACHED' && attempt < 3) {
          retries.push({ stepId: step.id, attempt, reason: 'DOM_DETACHED', elapsedMs: Date.now() - attemptStart });
          maxAttempts = Math.max(maxAttempts, 3);
          await sleep(250, signal);
          continue;
        }
        if (execRes?.code === 'SELECTOR_DRIFT' || execRes?.code === 'SELECTOR_AMBIGUOUS') {
          selectorDriftStep = { stepId: step.id, detail: execRes.detail || execRes.code };
          stepOutcome = {
            stepId: step.id,
            op: step.op,
            effect: step.effect,
            executed: false,
            status: 'blocked',
            reasonCode: 'SELECTOR_DRIFT',
            detail: execRes.detail || '目标控件无法唯一定位',
            attempts: attempt,
            durationMs: Date.now() - stepStart,
          };
          break;
        }

        // Check network jitter (retry ONLY for read steps, NEVER for write steps!)
        const jitter = detectJitterSignals(obs, null);
        if (jitter.jitter) {
          if (step.effect === 'read' && attempt <= READ_BACKOFF_MS.length) {
            const backoff = READ_BACKOFF_MS[attempt - 1];
            retries.push({ stepId: step.id, attempt, reason: jitter.reason, elapsedMs: Date.now() - attemptStart });
            await sleep(backoff, signal);
            continue;
          }
          envJitterBlocked = true;
          stepOutcome = {
            stepId: step.id,
            op: step.op,
            effect: step.effect,
            executed: step.effect === 'write',
            status: 'blocked',
            reasonCode: 'ENV_JITTER',
            detail: jitter.reason,
            attempts: attempt,
            durationMs: Date.now() - stepStart,
          };
          break;
        }

        // Check explicit business HTTP errors (400/403/404/409/422/500) -> NEVER retry blindly!
        const bizErr = (obs.network || []).find((n) => BUSINESS_ERROR_STATUS_SET.has(Number(n.status)) && n.isCore !== false);
        if (execRes?.ok === false) {
          stepOutcome = {
            stepId: step.id,
            op: step.op,
            effect: step.effect,
            executed: true,
            status: 'failed',
            reasonCode: execRes.code || 'STEP_FAILED',
            detail: execRes.detail || '步骤执行失败',
            attempts: attempt,
            durationMs: Date.now() - stepStart,
          };
          break;
        }

        if (attempt > 1) {
          recoveredFrom.push({ stepId: step.id, attempts: attempt, from: retries[retries.length - 1]?.reason || 'retry' });
        }

        if (detectEmptyData(obs)) emptyDataDetected = true;

        stepOutcome = {
          stepId: step.id,
          op: step.op,
          effect: step.effect,
          executed: true,
          status: 'passed',
          reasonCode: bizErr ? `HTTP_${bizErr.status}` : 'OK',
          detail: execRes?.detail || step.label,
          attempts: attempt,
          durationMs: Date.now() - stepStart,
        };
        break;
      } catch (err) {
        const msg = String(err?.message || err);
        if (msg === 'ABORTED' || signal?.aborted) {
          stepOutcome = {
            stepId: step.id,
            op: step.op,
            effect: step.effect,
            executed: false,
            status: 'blocked',
            reasonCode: 'ABORTED',
            detail: '执行已中止',
            attempts: attempt,
            durationMs: Date.now() - stepStart,
          };
          break;
        }
        const isDetach = /detached|stale|Execution context was destroyed/i.test(msg);
        if (isDetach && attempt < 3) {
          retries.push({ stepId: step.id, attempt, reason: 'DOM_DETACHED', elapsedMs: Date.now() - attemptStart });
          maxAttempts = Math.max(maxAttempts, 3);
          await sleep(250, signal);
          continue;
        }
        const jitter = detectJitterSignals(lastObs, err);
        if (jitter.jitter && step.effect === 'read' && attempt <= READ_BACKOFF_MS.length) {
          retries.push({ stepId: step.id, attempt, reason: jitter.reason, elapsedMs: Date.now() - attemptStart });
          await sleep(READ_BACKOFF_MS[attempt - 1], signal);
          continue;
        }
        if (jitter.jitter) {
          envJitterBlocked = true;
          stepOutcome = {
            stepId: step.id,
            op: step.op,
            effect: step.effect,
            executed: false,
            status: 'blocked',
            reasonCode: 'ENV_JITTER',
            detail: jitter.reason,
            attempts: attempt,
            durationMs: Date.now() - stepStart,
          };
          break;
        }
        stepOutcome = {
          stepId: step.id,
          op: step.op,
          effect: step.effect,
          executed: step.effect === 'write',
          status: 'failed',
          reasonCode: 'STEP_EXCEPTION',
          detail: msg.slice(0, 200),
          attempts: attempt,
          durationMs: Date.now() - stepStart,
        };
        break;
      }
    }

    stepResults.push(stepOutcome);
    if (typeof onStep === 'function') {
      try { await onStep(stepOutcome, lastObs); } catch {}
    }

    if (authBlocked || envJitterBlocked || selectorDriftStep || stepOutcome?.status === 'failed') {
      break;
    }
  }

  const assertionEval = evaluateAssertions(plan.assertions, {
    observations,
    vars: runtimeVars,
    reloaded: stepResults.some((r) => r.op === 'reload' && r.status === 'passed'),
  });

  const verdict = computeDeterministicVerdict({
    plan,
    stepResults,
    assertionEvaluation: assertionEval,
    observations,
    versionProof,
    authBlocked,
    envJitterBlocked,
    selectorDriftStep,
    emptyDataDetected,
  });

  return {
    outcome: verdict.outcome,
    uiStatus: verdict.uiStatus,
    reasonCode: verdict.reasonCode,
    summary: verdict.summary,
    planHash: plan.planHash,
    stepResults,
    observations,
    assertionResults: assertionEval.results,
    retries,
    recoveredFrom,
    vars: runtimeVars,
    durationMs: Date.now() - startedAt,
  };
}

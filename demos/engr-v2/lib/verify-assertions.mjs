// Deterministic Assertion Layer & Anti-False-Green Verdict Engine for ENGR 04.
// Supports 8 declarative assertion kinds (url, dom, text, number, network, console, layout, persistence)
// with zero arbitrary eval. LLM judge may explain evidence but can NEVER override deterministic failures.

export function kernelOutcomeToUiStatus(outcome) {
  if (outcome === 'passed') return 'passed';
  if (outcome === 'failed') return 'blocker';
  if (outcome === 'blocked') return 'warning';
  return 'pending';
}

export function extractJsonPath(obj, rawPath) {
  if (obj === null || obj === undefined) return undefined;
  const clean = String(rawPath || '').trim().replace(/^\$\.?/, '');
  if (!clean) return obj;
  const tokens = [];
  for (const part of clean.split('.')) {
    const re = /([^[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(part)) !== null) {
      tokens.push(m[1] !== undefined ? m[1] : Number(m[2]));
    }
  }
  let cur = obj;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[tok];
  }
  return cur;
}

function compareValues(operator, actual, expected) {
  switch (operator) {
    case 'eq':
      return actual === expected || (Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && String(actual).trim() !== '' && String(expected).trim() !== '' && Number(actual) === Number(expected));
    case 'neq':
      return !compareValues('eq', actual, expected);
    case 'contains':
      return String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
    case 'not_contains':
      return !String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
    case 'regex':
      try {
        return new RegExp(String(expected || ''), 'i').test(String(actual ?? ''));
      } catch {
        return false;
      }
    case 'gt':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) > Number(expected);
    case 'gte':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) >= Number(expected);
    case 'lt':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) < Number(expected);
    case 'lte':
      return Number.isFinite(Number(actual)) && Number.isFinite(Number(expected)) && Number(actual) <= Number(expected);
    case 'exists':
      return actual !== undefined && actual !== null && actual !== false && actual !== 0;
    case 'not_exists':
      return actual === undefined || actual === null || actual === false || actual === 0;
    case 'truthy':
      return Boolean(actual);
    case 'falsy':
      return !actual;
    case 'status_ok': {
      const code = Number(actual);
      return Number.isFinite(code) && code >= 200 && code < 300;
    }
    default:
      return false;
  }
}

function matchNetworkEntry(entry, target) {
  if (!entry) return false;
  if (!target || typeof target !== 'object') return true;
  if (target.method && String(entry.method || '').toUpperCase() !== String(target.method).toUpperCase()) return false;
  const p = String(entry.path || entry.url || '');
  if (target.path) {
    const tp = String(target.path);
    if (tp.includes('{') || tp.includes(':')) {
      const re = new RegExp(
        tp
          .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          .replace(/\\\{[^}]+\\\}/g, '[^/?#]+')
          .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '[^/?#]+'),
        'i',
      );
      if (!re.test(p)) return false;
    } else if (!p.includes(tp)) {
      return false;
    }
  }
  return true;
}

function parseMaybeJson(val) {
  if (val && typeof val === 'object') return val;
  if (typeof val !== 'string' || !val.trim()) return null;
  try {
    return JSON.parse(val);
  } catch {
    return null;
  }
}

export function evaluateAssertion(assertion, ctx = {}) {
  const obsList = Array.isArray(ctx.observations) ? ctx.observations : [];
  const targetObs = assertion.stepId
    ? [...obsList].reverse().find((o) => o.stepId === assertion.stepId) || obsList[obsList.length - 1]
    : obsList[obsList.length - 1];
  const allNetwork = ctx.network || obsList.flatMap((o) => o.network || []);
  const allConsoleErrors = ctx.consoleErrors || obsList.flatMap((o) => [...(o.consoleErrors || []), ...(o.pageErrors || [])]);
  const dom = targetObs?.dom || ctx.dom || {};
  const pageText = String(dom.textPreview || ctx.pageText || '');
  const url = String(targetObs?.urlAfter || dom.url || ctx.url || '');

  let actual = null;
  let passed = false;
  let detail = '';

  switch (assertion.kind) {
    case 'url': {
      actual = url;
      passed = compareValues(assertion.operator, actual, assertion.expected);
      detail = `URL ${passed ? '满足' : '不满足'} ${assertion.operator} ${JSON.stringify(assertion.expected)} (实际: ${actual})`;
      break;
    }
    case 'text': {
      const sel = typeof assertion.target === 'object' && assertion.target?.css ? String(assertion.target.css) : '';
      const probes = dom.probes && typeof dom.probes === 'object' ? dom.probes : {};
      if (sel && sel in probes) {
        actual = probes[sel];
      } else {
        actual = assertion.field && dom[assertion.field] !== undefined ? dom[assertion.field] : pageText;
      }
      passed = compareValues(assertion.operator, actual, assertion.expected);
      detail = `文本${sel ? `[${sel}]` : ''} ${passed ? '匹配' : '未匹配'} ${assertion.operator} ${JSON.stringify(assertion.expected)} (实际: ${String(actual ?? '').slice(0, 60)})`;
      break;
    }
    case 'dom': {
      const targetText = typeof assertion.target === 'string'
        ? assertion.target
        : (assertion.target?.text || assertion.target?.name || assertion.target?.css || assertion.field || '');
      const controls = Array.isArray(dom.visibleControls) ? dom.visibleControls : [];
      const probeMap = dom.probes && typeof dom.probes === 'object' ? dom.probes : {};
      if (assertion.field && dom[assertion.field] !== undefined) {
        actual = dom[assertion.field];
      } else if (targetText && probeMap[targetText] !== undefined) {
        actual = probeMap[targetText];
      } else if (targetText) {
        const hit = controls.some((c) =>
          String(c.name || c.text || c.ariaLabel || c.placeholder || '').toLowerCase().includes(String(targetText).toLowerCase())
          || (assertion.target?.css && c.selector === assertion.target.css),
        ) || pageText.toLowerCase().includes(String(targetText).toLowerCase());
        actual = hit;
      } else {
        actual = controls.length;
      }
      passed = compareValues(assertion.operator, actual, assertion.expected);
      detail = `DOM 断言 ${assertion.label} (${assertion.operator}, actual=${JSON.stringify(actual)})`;
      break;
    }
    case 'number': {
      let rawVal = assertion.field ? extractJsonPath(dom, assertion.field) : undefined;
      if (rawVal === undefined && assertion.target && typeof assertion.target === 'object') {
        const matched = [...allNetwork].reverse().find((n) => matchNetworkEntry(n, assertion.target));
        const bodyObj = parseMaybeJson(matched?.respBody ?? matched?.respBodyPreview);
        rawVal = assertion.field ? extractJsonPath(bodyObj, assertion.field) : matched?.status;
      }
      if (rawVal === undefined && assertion.field && ctx.vars) {
        rawVal = ctx.vars[assertion.field];
      }
      actual = rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== '' ? Number(rawVal) : null;
      passed = actual !== null && Number.isFinite(actual) && compareValues(assertion.operator, actual, assertion.expected);
      detail = `数值断言 ${assertion.field || ''} actual=${actual} ${assertion.operator} ${assertion.expected}`;
      break;
    }
    case 'network': {
      const matched = [...allNetwork].reverse().find((n) => matchNetworkEntry(n, assertion.target));
      if (!matched) {
        actual = null;
        passed = assertion.operator === 'not_exists';
        detail = `未捕获匹配请求 ${assertion.target?.method || '*'} ${assertion.target?.path || ''}`;
      } else if (assertion.field) {
        const bodyObj = parseMaybeJson(matched.respBody ?? matched.respBodyPreview);
        actual = assertion.field === 'status' ? matched.status : extractJsonPath(bodyObj, assertion.field);
        passed = compareValues(assertion.operator, actual, assertion.expected);
        detail = `接口 ${matched.method} ${matched.path} (${matched.status}) 字段 ${assertion.field}=${JSON.stringify(actual)}`;
      } else {
        actual = matched.status;
        passed = compareValues(assertion.operator, actual, assertion.expected);
        if (passed && assertion.operator === 'status_ok') {
          const bodyObj = parseMaybeJson(matched.respBody ?? matched.respBodyPreview);
          if (bodyObj && (bodyObj.ok === false || (typeof bodyObj.code === 'number' && bodyObj.code >= 400))) {
            passed = false;
            detail = `接口 ${matched.method} ${matched.path} HTTP ${matched.status} 但业务码失败 (ok=${bodyObj.ok}, code=${bodyObj.code})`;
            break;
          }
        }
        detail = `接口 ${matched.method} ${matched.path} 返回 HTTP ${matched.status}`;
      }
      break;
    }
    case 'console': {
      actual = allConsoleErrors.length;
      passed = compareValues(assertion.operator, actual, assertion.expected ?? 0);
      detail = passed
        ? `控制台/页面异常数 ${actual} 符合预期`
        : `捕获 ${actual} 条控制台/页面异常: ${allConsoleErrors.slice(0, 2).map((e) => e.message).join(' | ').slice(0, 160)}`;
      break;
    }
    case 'layout': {
      const lm = dom.layoutMetrics || {};
      actual = assertion.field ? extractJsonPath(lm, assertion.field) : Boolean(lm.hasHorizontalOverflow);
      passed = compareValues(assertion.operator, actual, assertion.expected ?? false);
      detail = `布局指标 ${assertion.field || 'hasHorizontalOverflow'}=${JSON.stringify(actual)}`;
      break;
    }
    case 'persistence': {
      const reloaded = Boolean(ctx.reloaded || obsList.some((o) => o.op === 'reload' && o.ok !== false));
      const readbackOk = Boolean(ctx.readbackVerified);
      if (!reloaded && !readbackOk) {
        actual = 'NOT_RELOADED';
        passed = false;
        detail = '持久化断言要求刷新或独立回读，但未执行 reload/回读';
      } else if (assertion.target && typeof assertion.target === 'object' && assertion.target.path) {
        const reloadIdx = obsList.map((o) => o.op).lastIndexOf('reload');
        const postNet = reloadIdx >= 0 ? obsList.slice(reloadIdx).flatMap((o) => o.network || []) : allNetwork;
        const matched = [...postNet].reverse().find((n) => matchNetworkEntry(n, assertion.target));
        const bodyObj = parseMaybeJson(matched?.respBody ?? matched?.respBodyPreview);
        actual = assertion.field ? extractJsonPath(bodyObj, assertion.field) : matched?.status;
        passed = matched ? compareValues(assertion.operator, actual, assertion.expected) : false;
        detail = `刷新回读接口 ${assertion.target.path} actual=${JSON.stringify(actual)}`;
      } else {
        actual = pageText;
        passed = compareValues(assertion.operator, actual, assertion.expected);
        detail = `刷新后页面回读 ${passed ? '保持预期值' : '回滚/丢失'}: ${JSON.stringify(assertion.expected)}`;
      }
      break;
    }
    default:
      detail = `未知断言类型 ${assertion.kind}`;
  }

  return {
    assertionId: assertion.id,
    kind: assertion.kind,
    stepId: assertion.stepId || null,
    label: assertion.label,
    required: assertion.required !== false,
    passed: Boolean(passed),
    expected: assertion.expected,
    actual: actual === undefined ? null : (typeof actual === 'string' && actual.length > 240 ? `${actual.slice(0, 240)}…` : actual),
    detail,
  };
}

export function evaluateAssertions(assertions = [], ctx = {}) {
  const results = assertions.map((a) => evaluateAssertion(a, ctx));
  const failedRequired = results.filter((r) => r.required && !r.passed);
  const failedOptional = results.filter((r) => !r.required && !r.passed);
  return {
    allRequiredPassed: failedRequired.length === 0,
    results,
    failedRequired,
    failedOptional,
    passedCount: results.filter((r) => r.passed).length,
    failedCount: results.length - results.filter((r) => r.passed).length,
  };
}

export function computeDeterministicVerdict({
  plan,
  stepResults = [],
  assertionEvaluation = null,
  observations = [],
  versionProof = null,
  authBlocked = false,
  envJitterBlocked = false,
  selectorDriftStep = null,
  emptyDataDetected = false,
}) {
  if (versionProof && versionProof.required && versionProof.verified !== true) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: versionProof.code || 'VERSION_UNVERIFIED',
      summary: versionProof.reason || '目标版本未核实或发生漂移，禁止判通过。',
    };
  }
  if (authBlocked) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: 'AUTH_EXPIRED',
      summary: '检测到登录态失效（401/重定向登录页/密码登录表单），已中止业务动作并标记待恢复登录。',
    };
  }
  if (envJitterBlocked) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: 'ENV_JITTER',
      summary: '目标环境出现未恢复的 502/503/504、连接重置或核心资源加载失败，标记环境抖动阻塞。',
    };
  }
  if (plan?.requiresSample && emptyDataDetected) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: 'EMPTY_DATA',
      summary: '当前环境无可用样本数据（total=0 / records=[]），禁止假绿也不归咎业务代码。',
    };
  }
  if (selectorDriftStep) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: 'SELECTOR_DRIFT',
      summary: `步骤 ${selectorDriftStep.stepId} 未能唯一定位目标控件（${selectorDriftStep.detail || '定位器漂移'}），需修正定位器。`,
    };
  }
  const plannedWrites = (plan?.steps || []).filter((s) => s.effect === 'write');
  const executedWrites = stepResults.filter((r) => r.effect === 'write' && r.executed === true);
  if (plannedWrites.length > 0 && executedWrites.length === 0) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: 'ZERO_WRITE_INTERACTION',
      summary: '计划包含写操作但实际执行 0 次写交互，触发防假绿拦截。',
    };
  }
  const failedSteps = stepResults.filter((r) => r.status === 'failed');
  if (failedSteps.length > 0) {
    return {
      outcome: 'failed',
      uiStatus: kernelOutcomeToUiStatus('failed'),
      reasonCode: failedSteps[0].reasonCode || 'STEP_FAILED',
      summary: `步骤 ${failedSteps[0].stepId} 执行失败：${failedSteps[0].detail || '业务异常'}`,
    };
  }
  const server500 = (observations || [])
    .flatMap((o) => (o.network || []).map((n) => ({ stepId: o.stepId, ...n })))
    .find((n) => Number(n.status) === 500 && n.isCore !== false);
  if (server500) {
    return {
      outcome: 'failed',
      uiStatus: kernelOutcomeToUiStatus('failed'),
      reasonCode: 'HTTP_500_SERVER_ERROR',
      summary: `步骤 ${server500.stepId || '?'} 触发服务端 500 内部错误：${server500.method || 'GET'} ${server500.path || ''}`,
    };
  }
  const evalRes = assertionEvaluation || evaluateAssertions(plan?.assertions || [], { observations });
  if (!evalRes.allRequiredPassed) {
    const first = evalRes.failedRequired[0];
    return {
      outcome: 'failed',
      uiStatus: kernelOutcomeToUiStatus('failed'),
      reasonCode: first.kind === 'persistence' ? 'PERSISTENCE_FAILED' : 'ASSERTION_FAILED',
      summary: `必需断言 ${first.assertionId}（${first.label}）失败：${first.detail}`,
    };
  }
  if (plan?.requiresPersistence) {
    const hasReloadOrReadback = stepResults.some((r) => r.op === 'reload' && r.status === 'passed')
      || evalRes.results.some((r) => r.kind === 'persistence' && r.passed);
    if (!hasReloadOrReadback) {
      return {
        outcome: 'blocked',
        uiStatus: kernelOutcomeToUiStatus('blocked'),
        reasonCode: 'PERSISTENCE_UNVERIFIED',
        summary: '用例要求验证真实持久化，但未完成刷新或独立回读断言，禁止判通过。',
      };
    }
  }
  const blockedSteps = stepResults.filter((r) => r.status === 'blocked');
  if (blockedSteps.length > 0) {
    return {
      outcome: 'blocked',
      uiStatus: kernelOutcomeToUiStatus('blocked'),
      reasonCode: blockedSteps[0].reasonCode || 'STEP_BLOCKED',
      summary: `步骤 ${blockedSteps[0].stepId} 受阻：${blockedSteps[0].detail}`,
    };
  }
  return {
    outcome: 'passed',
    uiStatus: kernelOutcomeToUiStatus('passed'),
    reasonCode: 'ALL_ASSERTIONS_PASSED',
    summary: `已执行 ${stepResults.length} 步，${evalRes.passedCount}/${evalRes.results.length} 条确定性断言全部通过。`,
  };
}

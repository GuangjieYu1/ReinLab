// Deterministic-first 6-class Fault Attribution & Triage Engine for ENGR 04.
// Categories: business_bug | auth_expired | env_jitter | empty_data | selector_drift | spec_ambiguity (or null when insufficient evidence).
// LLM calibration may only enrich summary/suspectedFiles — NEVER override deterministic classification or grant canAutoFix.

export const FAILURE_CATEGORY_META = {
  business_bug: { label: '业务缺陷', route: 'fix_dev', primaryActionLabel: '回流 03 修复' },
  auth_expired: { label: '登录失效', route: 'stay_verify', primaryActionLabel: '恢复登录并重跑' },
  env_jitter: { label: '环境抖动', route: 'stay_verify', primaryActionLabel: '重试本卡' },
  empty_data: { label: '测试数据缺失', route: 'stay_verify', primaryActionLabel: '查看样本要求' },
  selector_drift: { label: '定位漂移', route: 'stay_verify', primaryActionLabel: '重新定位并试跑' },
  spec_ambiguity: { label: '需求歧义', route: 'regrill_plan', primaryActionLabel: '回退 02 拍板' },
};

export const VALID_FAILURE_CATEGORIES = new Set(Object.keys(FAILURE_CATEGORY_META));

/**
 * Detect contradictory / ambiguous assertions inside a VerifyPlan before blaming code.
 */
export function detectSpecAmbiguity(plan) {
  const assertions = Array.isArray(plan?.assertions) ? plan.assertions : [];
  if (!assertions.length) return null;

  // Check conflicting text/url/number/dom expectations on the same kind+field+stepId
  const byKey = new Map();
  for (const a of assertions) {
    const key = `${a.kind}|${a.stepId || '*'}|${a.field || ''}|${typeof a.target === 'string' ? a.target : JSON.stringify(a.target || '')}`;
    const list = byKey.get(key) || [];
    list.push(a);
    byKey.set(key, list);
  }
  for (const [, list] of byKey.entries()) {
    if (list.length < 2) continue;
    const eqs = list.filter((a) => a.operator === 'eq');
    if (eqs.length >= 2 && new Set(eqs.map((a) => JSON.stringify(a.expected))).size > 1) {
      return {
        ruleId: 'R_SPEC_CONFLICT_EQ',
        detail: `断言 ${eqs.map((a) => a.id).join(' 与 ')} 对同一目标要求互相矛盾的精确值 (${eqs.map((a) => JSON.stringify(a.expected)).join(' vs ')})`,
        assertionIds: eqs.map((a) => a.id),
      };
    }
    for (const c of list.filter((a) => a.operator === 'contains')) {
      const opp = list.find((a) => a.operator === 'not_contains' && String(a.expected).toLowerCase() === String(c.expected).toLowerCase());
      if (opp) {
        return {
          ruleId: 'R_SPEC_CONFLICT_CONTAINS',
          detail: `断言 ${c.id} 与 ${opp.id} 同时要求包含与不包含 "${c.expected}"，验收口径冲突`,
          assertionIds: [c.id, opp.id],
        };
      }
    }
    const hasExists = list.find((a) => a.operator === 'exists');
    const hasNotExists = list.find((a) => a.operator === 'not_exists');
    if (hasExists && hasNotExists) {
      return {
        ruleId: 'R_SPEC_CONFLICT_EXISTS',
        detail: `断言 ${hasExists.id} 与 ${hasNotExists.id} 对同一元素存在性预期互相矛盾`,
        assertionIds: [hasExists.id, hasNotExists.id],
      };
    }
  }
  return null;
}

/**
 * Deterministically classify a non-passed verification execution into one of the 6 categories.
 */
export function diagnoseExecution({
  plan = null,
  result = {},
  versionProof = null,
  exactTaskBinding = false,
  budgetReserved = false,
  suspectedFiles = [],
} = {}) {
  const stepResults = Array.isArray(result.stepResults) ? result.stepResults : [];
  const observations = Array.isArray(result.observations) ? result.observations : [];
  const assertionResults = Array.isArray(result.assertionResults) ? result.assertionResults : [];
  const reasonCode = String(result.reasonCode || '').trim();
  const allNet = observations.flatMap((o) => o.network || []);
  const allConsole = observations.flatMap((o) => [...(o.consoleErrors || []), ...(o.pageErrors || [])]);

  const ruleIds = [];
  const evidenceIds = [];
  const envFindings = [];
  const codeFindings = [];

  // 0. Check spec ambiguity first (contradictory AC cannot be solved by patching code!)
  const specConflict = detectSpecAmbiguity(plan);
  if (specConflict) {
    ruleIds.push(specConflict.ruleId);
    evidenceIds.push(...specConflict.assertionIds);
    return buildDiagnosisObject({
      category: 'spec_ambiguity',
      confidence: 0.96,
      ruleIds,
      evidenceIds,
      reasonCode: 'SPEC_AMBIGUITY',
      summary: specConflict.detail,
      envFindings: ['验收计划内部存在冲突断言，非业务代码缺陷'],
      codeFindings: [],
      suspectedFiles: [],
      reproducible: true,
      fixPlan: '回退 02 拍板澄清冲突的验收口径，冻结唯一预期后重新验收。',
      versionProof,
      exactTaskBinding,
      budgetReserved,
    });
  }

  // 1. Auth expired (401, login redirect, password form, unauthenticated 403)
  const has401 = allNet.some((n) => Number(n.status) === 401);
  const hasLogin302 = allNet.some((n) => [301, 302, 303, 307].includes(Number(n.status)) && /\/(?:user\/login|login|signin)(?:[/?#]|$)/i.test(String(n.headers?.location || '')));
  const lastObs = observations[observations.length - 1];
  const hasLoginForm = observations.some((o) => o.dom?.hasPasswordInput === true && !/\/login/i.test(String(o.urlBefore || '')));
  const redirectedLogin = hasLogin302 || observations.some((o) => /\/(?:user\/login|login|signin)(?:[/?#]|$)/i.test(String(o.urlAfter || '')) && !/\/(?:user\/login|login|signin)(?:[/?#]|$)/i.test(String(o.urlBefore || '')));
  if (reasonCode === 'AUTH_EXPIRED' || has401 || hasLoginForm || redirectedLogin) {
    if (has401) {
      ruleIds.push('R_AUTH_401');
      const hit = allNet.find((n) => Number(n.status) === 401);
      envFindings.push(`捕获 HTTP 401 未认证响应：${hit.method} ${hit.path}`);
      evidenceIds.push(`net:${hit.method}:${hit.path}:401`);
    }
    if (redirectedLogin) {
      ruleIds.push('R_AUTH_REDIRECT_LOGIN');
      envFindings.push(`页面被重定向至登录页 (${lastObs?.urlAfter || '/login'})`);
    }
    if (hasLoginForm) {
      ruleIds.push('R_AUTH_PASSWORD_FORM');
      envFindings.push('页面出现密码登录表单，当前会话已失效');
    }
    return buildDiagnosisObject({
      category: 'auth_expired',
      confidence: 0.97,
      ruleIds,
      evidenceIds,
      reasonCode: 'AUTH_EXPIRED',
      summary: '目标测试环境登录态已失效（401 或重定向登录页），业务流程已中止，不归咎业务代码。',
      envFindings,
      codeFindings: ['本次未进入有效业务状态判断，需先恢复登录态'],
      suspectedFiles: [],
      reproducible: true,
      fixPlan: '在 04 验收受控页恢复有效登录态后直接重跑本卡。',
      versionProof,
      exactTaskBinding,
      budgetReserved,
    });
  }

  // 2. Environment jitter (502/503/504, connection reset, network failure, gateway timeout)
  const jitterNet = allNet.find((n) => [502, 503, 504].includes(Number(n.status)) || n.failed === true);
  if (reasonCode === 'ENV_JITTER' || reasonCode === 'PLAN_TIMEOUT' || (jitterNet && result.outcome !== 'passed')) {
    ruleIds.push(jitterNet ? 'R_ENV_GATEWAY_5XX_OR_RESET' : 'R_ENV_TIMEOUT');
    if (jitterNet) {
      envFindings.push(jitterNet.failed
        ? `核心网络请求中断：${jitterNet.method} ${jitterNet.path} (${jitterNet.errorText || 'connection_reset'})`
        : `上游网关返回 HTTP ${jitterNet.status}：${jitterNet.method} ${jitterNet.path}`);
      evidenceIds.push(`net:${jitterNet.method}:${jitterNet.path}:${jitterNet.status}`);
    } else {
      envFindings.push('执行过程发生环境响应超时');
    }
    return buildDiagnosisObject({
      category: 'env_jitter',
      confidence: 0.95,
      ruleIds,
      evidenceIds,
      reasonCode: 'ENV_JITTER',
      summary: envFindings[0] || '测试环境发生 502/503/504 或连接抖动，非业务代码缺陷。',
      envFindings,
      codeFindings: ['环境未稳定响应，禁止触发业务改码'],
      suspectedFiles: [],
      reproducible: false,
      fixPlan: '等待环境恢复后在 04 验收直接点击重试本卡。',
      versionProof,
      exactTaskBinding,
      budgetReserved,
    });
  }

  // 3. Empty data (explicit total=0 / records=[] + 0 visible rows on sample-requiring case)
  if (reasonCode === 'EMPTY_DATA') {
    ruleIds.push('R_EMPTY_DATASET');
    envFindings.push('目标环境查询返回空集合且页面无可见数据行（requiresSample=true）');
    return buildDiagnosisObject({
      category: 'empty_data',
      confidence: 0.95,
      ruleIds,
      evidenceIds: ['dom:rowCount=0'],
      reasonCode: 'EMPTY_DATA',
      summary: '当前测试环境缺少满足用例前置条件的真实样本数据（列表为空），无法验证业务行为。',
      envFindings,
      codeFindings: ['非代码缺陷，需补齐测试数据后重跑'],
      suspectedFiles: [],
      reproducible: true,
      fixPlan: '在隔离测试环境准备至少 1 条有效样本记录后复测本卡。',
      versionProof,
      exactTaskBinding,
      budgetReserved,
    });
  }

  // 4. Selector drift (page & API healthy, control could not be uniquely located)
  const driftStep = stepResults.find((s) => s.reasonCode === 'SELECTOR_DRIFT' || s.reasonCode === 'SELECTOR_AMBIGUOUS');
  if (reasonCode === 'SELECTOR_DRIFT' || driftStep) {
    const hasCoreApiError = allNet.some((n) => Number(n.status) >= 500 || Number(n.status) === 403);
    if (!hasCoreApiError && allConsole.length === 0) {
      ruleIds.push('R_SELECTOR_DRIFT');
      evidenceIds.push(`step:${driftStep?.stepId || 'unknown'}`);
      envFindings.push(`页面与核心接口正常，但步骤 ${driftStep?.stepId || '?'} 无法唯一定位目标控件`);
      return buildDiagnosisObject({
        category: 'selector_drift',
        confidence: 0.92,
        ruleIds,
        evidenceIds,
        reasonCode: 'SELECTOR_DRIFT',
        summary: `页面渲染和接口均正常，但控件定位器失效（${driftStep?.detail || '定位漂移'}），应更新测试定位器而非改业务代码。`,
        envFindings,
        codeFindings: ['无接口错误或运行时异常，排除业务代码缺陷'],
        suspectedFiles: [],
        reproducible: true,
        fixPlan: '在 04 验收重新校准目标控件的 role/aria-label/css 定位器并试跑。',
        versionProof,
        exactTaskBinding,
        budgetReserved,
      });
    }
  }

  // 5. Business bug (valid auth, healthy env, deterministic contract/assertion/persistence/permission/validation failure)
  const failedRequired = assertionResults.filter((a) => a.required && !a.passed);
  const failedStep = stepResults.find((s) => s.status === 'failed');
  const httpBizError = allNet.find((n) => [400, 403, 404, 409, 422, 500].includes(Number(n.status)) && n.isCore !== false);

  if (failedRequired.length > 0 || failedStep || httpBizError || allConsole.length > 0) {
    if (failedRequired.length > 0) {
      for (const fr of failedRequired.slice(0, 3)) {
        ruleIds.push(`R_ASSERT_FAIL_${String(fr.kind || 'unknown').toUpperCase()}`);
        evidenceIds.push(`ac:${fr.assertionId}`);
        codeFindings.push(`断言 ${fr.assertionId}（${fr.label}）失败：${fr.detail}`);
      }
    }
    if (httpBizError) {
      ruleIds.push(`R_HTTP_${httpBizError.status}`);
      evidenceIds.push(`net:${httpBizError.method}:${httpBizError.path}:${httpBizError.status}`);
      codeFindings.push(`已登录健康环境下核心接口返回 HTTP ${httpBizError.status}：${httpBizError.method} ${httpBizError.path}`);
    }
    if (allConsole.length > 0) {
      ruleIds.push('R_RUNTIME_CONSOLE_ERROR');
      evidenceIds.push(`console:${allConsole.length}`);
      codeFindings.push(`页面抛出 ${allConsole.length} 条控制台/未捕获异常：${allConsole[0].message}`);
    }
    if (failedStep && !codeFindings.length) {
      ruleIds.push('R_STEP_EXEC_FAILED');
      evidenceIds.push(`step:${failedStep.stepId}`);
      codeFindings.push(`步骤 ${failedStep.stepId} 执行失败：${failedStep.detail}`);
    }
    envFindings.push('登录态有效且无 502/503/504 环境抖动，排除环境误报');
    const summary = failedRequired[0]
      ? `业务契约验证失败（${failedRequired[0].label}）：${failedRequired[0].detail}`
      : codeFindings[0] || '检测到可复现业务功能缺陷';

    return buildDiagnosisObject({
      category: 'business_bug',
      confidence: 0.94,
      ruleIds,
      evidenceIds,
      reasonCode: reasonCode || 'BUSINESS_BUG',
      summary,
      envFindings,
      codeFindings,
      suspectedFiles,
      reproducible: true,
      fixPlan: '回流至关联的 03 改码任务卡修复业务缺陷，完成后重新部署并在 04 真实复测。',
      versionProof,
      exactTaskBinding,
      budgetReserved,
    });
  }

  // Insufficient evidence -> honest null category (never force a guess)
  return buildDiagnosisObject({
    category: null,
    confidence: 0.4,
    ruleIds: ['R_INSUFFICIENT_EVIDENCE'],
    evidenceIds,
    reasonCode: reasonCode || 'INSUFFICIENT_EVIDENCE',
    summary: result.summary || '证据不足以确定唯一故障归因，需人工核查运行日志与页面状态。',
    envFindings: envFindings.length ? envFindings : ['未捕获足够明确的业务失败或环境异常信号'],
    codeFindings,
    suspectedFiles: [],
    reproducible: false,
    fixPlan: '检查测试卡步骤与目标页面状态后手动重跑。',
    versionProof,
    exactTaskBinding,
    budgetReserved,
  });
}

function buildDiagnosisObject({
  category,
  confidence,
  ruleIds,
  evidenceIds,
  reasonCode,
  summary,
  envFindings,
  codeFindings,
  suspectedFiles,
  reproducible,
  fixPlan,
  versionProof,
  exactTaskBinding,
  budgetReserved,
}) {
  const meta = category ? FAILURE_CATEGORY_META[category] : null;
  const proofOk = versionProof ? versionProof.verified === true : false;
  const canAutoFix = Boolean(
    category === 'business_bug'
    && confidence >= 0.90
    && reproducible === true
    && proofOk
    && exactTaskBinding
    && budgetReserved,
  );
  return {
    category,
    categoryLabel: meta ? meta.label : '证据不足',
    confidence,
    ruleIds,
    evidenceIds,
    reasonCode,
    reproducible,
    summary: String(summary || '').slice(0, 220),
    envFindings: envFindings.slice(0, 6),
    codeFindings: codeFindings.slice(0, 6),
    suspectedFiles: [...new Set((suspectedFiles || []).map(String).filter(Boolean))].slice(0, 8),
    canAutoFix,
    route: meta ? meta.route : 'stay_verify',
    primaryActionLabel: meta ? meta.primaryActionLabel : '重试本卡',
    fixPlan: String(fixPlan || '').slice(0, 220),
    generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
}

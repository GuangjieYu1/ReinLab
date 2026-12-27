// Unified 04 Verification Plan compiler & validator.
// Freezes natural-language test cards, FlowDraft planSteps, executionPlan, or browserPlan
// into a single declarative VerifyPlan shared by both Live iframe and Headless Playwright drivers.
import crypto from 'node:crypto';

export const VALID_OPS = new Set([
  'goto',
  'click',
  'fill',
  'select',
  'check',
  'wait',
  'reload',
  'press_key',
  'assert',
]);

export const VALID_ASSERTION_KINDS = new Set([
  'url',
  'dom',
  'text',
  'number',
  'network',
  'console',
  'layout',
  'persistence',
]);

export const VALID_OPERATORS = new Set([
  'eq',
  'neq',
  'contains',
  'not_contains',
  'regex',
  'gt',
  'gte',
  'lt',
  'lte',
  'exists',
  'not_exists',
  'truthy',
  'falsy',
  'status_ok',
]);

const WRITE_ACTION_RE = /保存|提交|创建|新建|新增|编辑|修改|更新|删除|移除|关闭|重新打开|上架|下架|下单|支付|审批|驳回|回复|评论|submit|create|save|update|delete|close|reopen|post|put|patch/i;
const PERSISTENCE_RE = /刷新|重载|回读|持久化|落库|重新查询|reload|persist|refresh/i;
const SAMPLE_RE = /列表|表格|筛选|搜索|分页|编辑已有|详情|row|list|table|search|filter/i;
const UNSAFE_EXPR_RE = /(?:\b(?:eval|Function|window|document|process|require|import)\s*\(|=>\s*\{|<\s*script\b)/i;

function normalizeTarget(raw) {
  if (!raw) return undefined;
  if (typeof raw === 'string') {
    const t = raw.trim().slice(0, 160);
    return t ? { text: t } : undefined;
  }
  if (typeof raw !== 'object') return undefined;
  const out = {};
  for (const key of ['eid', 'role', 'name', 'ariaLabel', 'placeholder', 'text', 'css', 'testId']) {
    if (raw[key] !== undefined && raw[key] !== null && String(raw[key]).trim()) {
      out[key] = String(raw[key]).trim().slice(0, 200);
    }
  }
  if (raw.scope === 'activeDialog' || raw.scope === 'page') {
    out.scope = raw.scope;
  }
  return Object.keys(out).length ? out : undefined;
}

function mapLegacyActionToOp(rawAction, label = '') {
  const a = String(rawAction || '').trim().toLowerCase();
  if (VALID_OPS.has(a)) return a;
  if (a === 'navigate' || a === 'open' || a === 'visit') return 'goto';
  if (a === 'type' || a === 'input') return 'fill';
  if (a === 'checkbox' || a === 'toggle') return 'check';
  if (a === 'refresh') return 'reload';
  if (a === 'layout_check' || a === 'visible' || a === 'contains' || a === 'url' || a === 'network') return 'assert';
  const hay = `${a} ${label}`;
  if (/刷新|reload|refresh/i.test(hay)) return 'reload';
  if (/输入|填写|键入|fill|type/i.test(hay)) return 'fill';
  if (/选择|下拉|select/i.test(hay)) return 'select';
  if (/勾选|复选|check/i.test(hay)) return 'check';
  if (/进入|打开|跳转|访问|navigate|goto/i.test(hay)) return 'goto';
  if (/点击|提交|保存|创建|删除|关闭|click|submit/i.test(hay)) return 'click';
  if (/按键|回车|escape|enter|press/i.test(hay)) return 'press_key';
  if (/等待|wait/i.test(hay)) return 'wait';
  return 'assert';
}

function inferEffect(op, stepText = '', explicitEffect = '') {
  if (explicitEffect === 'read' || explicitEffect === 'write') return explicitEffect;
  if (op === 'fill' || op === 'select' || op === 'check') return 'write';
  if (op === 'click' || op === 'press_key') {
    return WRITE_ACTION_RE.test(stepText) ? 'write' : 'read';
  }
  return 'read';
}

function normalizeStep(raw, idx) {
  const id = String(raw?.id || `S${idx + 1}`).trim();
  const label = String(raw?.label || raw?.action || `Step ${idx + 1}`).trim().slice(0, 120);
  const op = mapLegacyActionToOp(raw?.op || raw?.action, label);
  const target = normalizeTarget(raw?.target || (raw?.selectorHint ? { text: raw.selectorHint, css: raw.selector || undefined } : raw?.selector ? { css: raw.selector } : undefined));
  const value = raw?.value !== undefined ? String(raw.value) : (raw?.inputValue !== undefined ? String(raw.inputValue) : undefined);
  const valueRef = raw?.valueRef ? String(raw.valueRef).trim().slice(0, 80) : undefined;
  const route = raw?.route || raw?.targetRoute || raw?.url ? String(raw.route || raw.targetRoute || raw.url).trim() : undefined;
  const effect = inferEffect(op, `${label} ${raw?.action || ''}`, raw?.effect);
  const timeoutMs = Number.isFinite(Number(raw?.timeoutMs))
    ? Math.max(500, Math.min(30000, Number(raw.timeoutMs)))
    : (op === 'goto' || op === 'reload' ? 12000 : 5000);
  const assertionIds = Array.isArray(raw?.assertionIds)
    ? raw.assertionIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const step = {
    id,
    label,
    op,
    effect,
    timeoutMs,
    assertionIds,
  };
  if (target) step.target = target;
  if (value !== undefined) step.value = value;
  if (valueRef) step.valueRef = valueRef;
  if (route) step.route = route;
  if (raw?.allowAuthPage === true) step.allowAuthPage = true;
  return step;
}

function normalizeAssertion(raw, idx) {
  const id = String(raw?.id || `AC-${String(idx + 1).padStart(2, '0')}`).trim();
  const kind = VALID_ASSERTION_KINDS.has(raw?.kind) ? raw.kind : 'text';
  const operator = VALID_OPERATORS.has(raw?.operator) ? raw.operator : (kind === 'network' ? 'status_ok' : kind === 'dom' ? 'exists' : 'contains');
  return {
    id,
    kind,
    stepId: raw?.stepId ? String(raw.stepId).trim() : undefined,
    label: String(raw?.label || `${kind}:${operator}`).trim().slice(0, 140),
    target: raw?.target && typeof raw.target === 'object' ? raw.target : (typeof raw?.target === 'string' ? raw.target : undefined),
    field: raw?.field ? String(raw.field).trim() : undefined,
    operator,
    expected: raw?.expected !== undefined ? raw.expected : null,
    required: raw?.required !== false,
    timeoutMs: Number.isFinite(Number(raw?.timeoutMs)) ? Math.max(500, Math.min(30000, Number(raw.timeoutMs))) : 5000,
  };
}

export function computePlanHash(plan) {
  const canonical = JSON.stringify({
    version: plan.version,
    caseId: plan.caseId,
    revision: plan.revision,
    surfaceId: plan.surfaceId,
    targetRoute: plan.targetRoute,
    steps: plan.steps,
    assertions: plan.assertions,
    requiresSample: plan.requiresSample,
    requiresPersistence: plan.requiresPersistence,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Compile a test case (modern VerifyPlan, FlowDraft planSteps, executionPlan, browserPlan, or legacy steps[])
 * into a frozen declarative VerifyPlan.
 */
export function compileVerifyPlan(testCase = {}, opts = {}) {
  const caseId = String(testCase.id || opts.caseId || 'TC-UNSET').trim();
  const revision = Number(testCase.revision ?? testCase.authoredFrom?.revision ?? opts.revision ?? 1);
  const surfaceId = String(testCase.surfaceId || opts.surfaceId || 'default').trim();
  const targetRoute = String(testCase.targetRoute || opts.targetRoute || '/').trim() || '/';
  const changeId = testCase.changeId && !String(testCase.changeId).startsWith('__')
    ? String(testCase.changeId)
    : (opts.changeId || null);

  let steps = [];
  let assertions = [];

  if (testCase.verifyPlan && Array.isArray(testCase.verifyPlan.steps) && testCase.verifyPlan.steps.length) {
    steps = testCase.verifyPlan.steps.map(normalizeStep);
    assertions = (testCase.verifyPlan.assertions || []).map(normalizeAssertion);
  } else if (Array.isArray(testCase.planSteps) && testCase.planSteps.length) {
    steps = testCase.planSteps.map(normalizeStep);
    testCase.planSteps.forEach((ps, idx) => {
      if (ps?.assertion && String(ps.assertion).trim()) {
        const acId = `AC-${String(idx + 1).padStart(2, '0')}`;
        steps[idx].assertionIds = [...new Set([...steps[idx].assertionIds, acId])];
        assertions.push(normalizeAssertion({
          id: acId,
          kind: 'text',
          stepId: steps[idx].id,
          label: String(ps.assertion).trim(),
          operator: 'truthy',
          expected: true,
          required: false,
        }, assertions.length));
      }
    });
  } else if (Array.isArray(testCase.browserPlan) && testCase.browserPlan.length) {
    steps = testCase.browserPlan.map((bp, idx) => normalizeStep({
      id: `S${idx + 1}`,
      op: bp.op,
      label: bp.label || `${bp.op} ${bp.target || ''}`.trim(),
      target: bp.target ? { text: bp.target } : undefined,
      value: bp.value,
      route: bp.url || bp.route,
    }, idx));
  } else if (Array.isArray(testCase.executionPlan) && testCase.executionPlan.length) {
    steps = testCase.executionPlan.map(normalizeStep);
  } else if (Array.isArray(testCase.steps) && testCase.steps.length) {
    steps = testCase.steps.map((s, idx) => normalizeStep({
      id: `S${idx + 1}`,
      label: String(s),
      action: String(s),
      route: idx === 0 ? targetRoute : undefined,
    }, idx));
  } else {
    steps = [
      normalizeStep({ id: 'S1', op: 'goto', label: `打开 ${targetRoute}`, route: targetRoute, effect: 'read' }, 0),
      normalizeStep({ id: 'S2', op: 'assert', label: '核验页面基础就绪与无报错', effect: 'read' }, 1),
    ];
  }

  // Merge explicit assertions from testCase.assertions if provided
  if (Array.isArray(testCase.assertions) && testCase.assertions.length) {
    const existingIds = new Set(assertions.map((a) => a.id));
    for (const rawA of testCase.assertions) {
      const norm = normalizeAssertion(rawA, assertions.length);
      if (!existingIds.has(norm.id)) {
        assertions.push(norm);
        existingIds.add(norm.id);
      }
    }
  }

  // Always ensure at least a default console-error cleanliness assertion if none was declared
  if (!assertions.length) {
    assertions.push(normalizeAssertion({
      id: 'AC-01',
      kind: 'console',
      label: '无新增控制台或页面未捕获异常',
      operator: 'eq',
      expected: 0,
      required: true,
    }, 0));
  }

  const specText = `${testCase.title || ''} ${testCase.goal || ''} ${testCase.expected || ''} ${steps.map((s) => s.label).join(' ')}`;
  const requiresPersistence = typeof testCase.requiresPersistence === 'boolean'
    ? testCase.requiresPersistence
    : (typeof testCase.verifyPlan?.requiresPersistence === 'boolean'
      ? testCase.verifyPlan.requiresPersistence
      : (steps.some((s) => s.op === 'reload') && steps.some((s) => s.effect === 'write')) || PERSISTENCE_RE.test(specText));
  const hasExplicitExpectedRecord = assertions.some((a) => (a.kind === 'text' || a.kind === 'network') && typeof a.expected === 'string' && a.expected.length >= 6);
  const requiresSample = typeof testCase.requiresSample === 'boolean'
    ? testCase.requiresSample
    : (typeof testCase.verifyPlan?.requiresSample === 'boolean'
      ? testCase.verifyPlan.requiresSample
      : (SAMPLE_RE.test(specText) && !hasExplicitExpectedRecord && !/空数据|空列表|empty/i.test(specText)));

  const plan = {
    version: 1,
    caseId,
    revision,
    changeId,
    surfaceId,
    targetRoute,
    steps,
    assertions,
    requiresSample,
    requiresPersistence,
  };
  plan.planHash = computePlanHash(plan);
  return Object.freeze(plan);
}

export function validateVerifyPlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') {
    return { ok: false, errors: ['VerifyPlan 必须是非空对象'] };
  }
  if (plan.version !== 1) errors.push(`不支持的 VerifyPlan 版本: ${plan.version}`);
  if (!plan.caseId || typeof plan.caseId !== 'string') errors.push('缺少 caseId');
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) errors.push('steps 不能为空');
  if (Array.isArray(plan.steps) && plan.steps.length > 25) errors.push(`steps 超出上限 (${plan.steps.length} > 25)`);

  const stepIds = new Set();
  for (const st of plan.steps || []) {
    if (!st?.id || stepIds.has(st.id)) errors.push(`重复或缺失 step.id: ${st?.id}`);
    stepIds.add(st?.id);
    if (!VALID_OPS.has(st?.op)) errors.push(`不支持的步骤 op: ${st?.op}`);
    if (st?.effect !== 'read' && st?.effect !== 'write') errors.push(`非法 effect: ${st?.effect}`);
    const inspectStr = `${st?.target?.css || ''} ${st?.value || ''} ${st?.route || ''}`;
    if (UNSAFE_EXPR_RE.test(inspectStr)) errors.push(`步骤 ${st?.id} 包含禁止的脚本表达式`);
  }

  if (!Array.isArray(plan.assertions)) {
    errors.push('assertions 必须是数组');
  } else {
    const acIds = new Set();
    for (const ac of plan.assertions) {
      if (!ac?.id || acIds.has(ac.id)) errors.push(`重复或缺失 assertion.id: ${ac?.id}`);
      acIds.add(ac?.id);
      if (!VALID_ASSERTION_KINDS.has(ac?.kind)) errors.push(`不支持的断言类型: ${ac?.kind}`);
      if (!VALID_OPERATORS.has(ac?.operator)) errors.push(`不支持的断言操作符: ${ac?.operator}`);
      if (ac?.field && UNSAFE_EXPR_RE.test(String(ac.field))) errors.push(`断言 ${ac?.id} 字段包含禁止表达式`);
    }
  }

  return { ok: errors.length === 0, errors };
}

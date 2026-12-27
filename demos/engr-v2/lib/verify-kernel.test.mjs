import test from 'node:test';
import assert from 'node:assert/strict';
import { compileVerifyPlan, validateVerifyPlan } from './verify-plan.mjs';
import { evaluateAssertions, computeDeterministicVerdict, extractJsonPath } from './verify-assertions.mjs';
import { executeVerifyPlan } from './verify-kernel.mjs';

test('compileVerifyPlan freezes declarative steps and rejects unsafe expressions', () => {
  const plan = compileVerifyPlan({
    id: 'TC-GITEA-01',
    title: '创建并刷新验证 Issue 持久化',
    surfaceId: 'gitea_web',
    targetRoute: '/org/repo/issues/new',
    verifyPlan: {
      steps: [
        { id: 'S1', op: 'goto', label: '打开新建 Issue', route: '/org/repo/issues/new', effect: 'read' },
        { id: 'S2', op: 'fill', label: '输入标题', target: { css: '#issue_title' }, value: 'Bench Issue', effect: 'write' },
        { id: 'S3', op: 'click', label: '提交 Issue', target: { text: 'Create Issue' }, effect: 'write' },
        { id: 'S4', op: 'reload', label: '刷新核验持久化', effect: 'read' },
      ],
      assertions: [
        { id: 'AC-01', kind: 'persistence', label: '刷新后仍可见标题', operator: 'contains', expected: 'Bench Issue' },
        { id: 'AC-02', kind: 'console', label: '无报错', operator: 'eq', expected: 0 },
      ],
    },
  });
  assert.equal(validateVerifyPlan(plan).ok, true);
  assert.equal(plan.requiresPersistence, true);
  assert.equal(plan.planHash.length, 16);

  const bad = validateVerifyPlan({
    ...plan,
    steps: [{ id: 'S1', op: 'click', label: 'bad', effect: 'read', target: { css: 'eval("1+1")' } }],
  });
  assert.equal(bad.ok, false);
});

test('evaluateAssertions supports all 8 kinds and blocks business error code on HTTP 200', () => {
  assert.equal(extractJsonPath({ data: { items: [{ price: 129 }] } }, '$.data.items[0].price'), 129);
  const res = evaluateAssertions(
    [
      { id: 'A1', kind: 'url', label: 'URL', operator: 'contains', expected: '/issues/1' },
      { id: 'A2', kind: 'text', label: 'Text', operator: 'contains', expected: 'Open' },
      { id: 'A3', kind: 'dom', label: 'DOM', target: { text: 'Close issue' }, operator: 'exists', expected: true },
      { id: 'A4', kind: 'number', label: 'Number', target: { method: 'GET', path: '/api/v1/repos' }, field: '$.total', operator: 'gt', expected: 0 },
      { id: 'A5', kind: 'network', label: 'Network biz err', target: { method: 'POST', path: '/api/v1/save' }, operator: 'status_ok', expected: 200 },
      { id: 'A6', kind: 'console', label: 'Console', operator: 'eq', expected: 0 },
      { id: 'A7', kind: 'layout', label: 'Layout', operator: 'eq', expected: false },
      { id: 'A8', kind: 'persistence', label: 'Persistence', operator: 'contains', expected: 'Bench Issue' },
    ],
    {
      reloaded: true,
      observations: [
        {
          stepId: 'S4',
          op: 'reload',
          ok: true,
          urlAfter: '/org/repo/issues/1',
          dom: {
            textPreview: 'Bench Issue · Open · Close issue',
            visibleControls: [{ name: 'Close issue', selector: 'button.close' }],
            layoutMetrics: { hasHorizontalOverflow: false },
          },
          network: [
            { method: 'GET', path: '/api/v1/repos', status: 200, respBodyPreview: '{"total": 3}' },
            { method: 'POST', path: '/api/v1/save', status: 200, respBodyPreview: '{"ok": false, "code": 500}' },
          ],
          consoleErrors: [],
          pageErrors: [],
        },
      ],
    },
  );
  assert.equal(res.results.find((r) => r.assertionId === 'A1').passed, true);
  assert.equal(res.results.find((r) => r.assertionId === 'A4').passed, true);
  assert.equal(res.results.find((r) => r.assertionId === 'A5').passed, false);
  assert.equal(res.results.find((r) => r.assertionId === 'A8').passed, true);
  assert.equal(res.allRequiredPassed, false);
});

test('verify-kernel retries read 502 with backoff, never retries write, and halts on 401 auth expiry', async () => {
  let readCalls = 0;
  let writeCalls = 0;
  const plan = compileVerifyPlan({
    id: 'TC-RETRY',
    verifyPlan: {
      steps: [
        { id: 'S1', op: 'goto', label: '加载列表', route: '/list', effect: 'read' },
        { id: 'S2', op: 'click', label: '提交创建', target: { text: 'Submit' }, effect: 'write' },
      ],
      assertions: [{ id: 'AC-1', kind: 'console', label: '无报错', operator: 'eq', expected: 0 }],
    },
  });

  // Case 1: Read recovers from single 502, write fails on 503 WITHOUT blind retry
  const r1 = await executeVerifyPlan({
    plan,
    driver: {
      async runStep(step) {
        if (step.id === 'S1') {
          readCalls += 1;
          return {
            ok: true,
            observation: {
              urlBefore: '/list',
              urlAfter: '/list',
              dom: { loggedIn: true, textPreview: 'ok' },
              network: [{ method: 'GET', path: '/list', status: readCalls === 1 ? 502 : 200 }],
              consoleErrors: [],
              pageErrors: [],
            },
          };
        }
        writeCalls += 1;
        return {
          ok: true,
          observation: {
            urlBefore: '/list',
            urlAfter: '/list',
            dom: { loggedIn: true, textPreview: 'err' },
            network: [{ method: 'POST', path: '/submit', status: 503 }],
            consoleErrors: [],
            pageErrors: [],
          },
        };
      },
    },
  });
  assert.equal(readCalls, 2);
  assert.equal(writeCalls, 1, 'write step MUST NOT be retried blindly');
  assert.equal(r1.recoveredFrom.length, 1);
  assert.equal(r1.outcome, 'blocked');
  assert.equal(r1.reasonCode, 'ENV_JITTER');

  // Case 2: 401 halts business flow immediately as AUTH_EXPIRED
  let step2Ran = false;
  const r2 = await executeVerifyPlan({
    plan,
    driver: {
      async runStep(step) {
        if (step.id === 'S2') step2Ran = true;
        return {
          ok: true,
          observation: {
            urlBefore: '/list',
            urlAfter: '/user/login',
            dom: { loggedIn: false, hasPasswordInput: true, textPreview: 'Sign In' },
            network: [{ method: 'GET', path: '/list', status: 401 }],
            consoleErrors: [],
            pageErrors: [],
          },
        };
      },
    },
  });
  assert.equal(step2Ran, false);
  assert.equal(r2.outcome, 'blocked');
  assert.equal(r2.reasonCode, 'AUTH_EXPIRED');

  // Case 3: Anti-false-green catches zero write interaction
  const v = computeDeterministicVerdict({
    plan,
    stepResults: [{ stepId: 'S1', op: 'goto', effect: 'read', executed: true, status: 'passed' }],
    assertionEvaluation: { allRequiredPassed: true, results: [], failedRequired: [], passedCount: 0, failedCount: 0 },
  });
  assert.equal(v.outcome, 'blocked');
  assert.equal(v.reasonCode, 'ZERO_WRITE_INTERACTION');
});

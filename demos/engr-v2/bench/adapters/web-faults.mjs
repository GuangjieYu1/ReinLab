// Tier 3B Benchmark Adapter: Real Open-Source Gitea 20-Card Fault-Injection Suite.
// Evaluates ENGR 04 Automated Verification Engine on:
// - 8 true business_bug injections (UI x2, State x2, API x2, Validation x1, Permission x1)
// - 12 negative controls (Healthy x4, Auth Expired x2, Env Jitter x2, Empty Data x2, Selector Drift x1, Spec Ambiguity x1)
// Uses real Gitea Docker + isolated fault-injection proxy + independent Gitea REST API Oracle.
import { startFreshGitea, captureGiteaStorageState, queryGiteaIssueOracle, stopGitea } from '../faults/gitea.mjs';
import { startFaultInjectionProxy } from '../faults/inject.mjs';
import { compileVerifyPlan } from '../../lib/verify-plan.mjs';
import { executeVerifyPlan } from '../../lib/verify-kernel.mjs';
import { createPlaywrightVerifyDriver } from '../../lib/browser-actions.mjs';
import { diagnoseExecution } from '../../lib/verify-diagnosis.mjs';
import { buildEvidencePacket, saveEvidencePacket } from '../../lib/verify-evidence.mjs';
import { emptyUsageSnapshot } from '../budget.mjs';

export const BENCHMARK_NAME = 'web-faults-gitea';
export const DATASET_REVISION = 'gitea-1.22.6-matrix-v1';

/**
 * Build the 20-card real Gitea fault-injection matrix (8 true business_bug + 12 negative controls).
 */
export function buildGitea20CardMatrix({ repoOwner, repoName, emptyRepoName }) {
  const repoPath = `/${repoOwner}/${repoName}`;
  const emptyPath = `/${repoOwner}/${emptyRepoName}`;
  const apiBase = `/api/v1/repos/${repoOwner}/${repoName}`;

  return [
    // ── 8 TRUE BUSINESS BUGS ──────────────────────────────────────────────────
    {
      taskId: 'GF-01-UI-STATUS-BADGE',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S2', kind: 'text', key: 'Open' },
      fault: { kind: 'ui_corrupt_status_badge', pathMatch: `${repoPath}/issues/1` },
      testCase: {
        id: 'GF-01',
        title: '开放态 Issue 详情页应正确展示 Open 状态徽章',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/1`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开 #1 开放态 Issue', route: `${repoPath}/issues/1`, effect: 'read' },
            { id: 'S2', op: 'assert', label: '核验状态徽章为 Open', effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', stepId: 'S2', label: '状态徽章显示 Open', target: { css: '.issue-state-label' }, operator: 'contains', expected: 'Open' },
            { id: 'AC-02', kind: 'console', label: '无控制台报错', operator: 'eq', expected: 0 },
          ],
        },
      },
    },
    {
      taskId: 'GF-02-UI-SUBMIT-BROKEN',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S3', kind: 'url', key: '/issues/' },
      fault: { kind: 'ui_break_submit_button', pathMatch: `${repoPath}/issues/new` },
      testCase: {
        id: 'GF-02',
        title: '新建 Issue 点击提交按钮应成功提交并跳转详情',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/new`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开新建 Issue 页', route: `${repoPath}/issues/new`, effect: 'read' },
            { id: 'S2', op: 'fill', label: '填写标题', target: { css: '#issue_title' }, value: 'GF02 Broken Submit Check', effect: 'write' },
            { id: 'S3', op: 'click', label: '点击提交按钮', target: { css: '#issue-create-form button.primary.button, form button.primary.button' }, effect: 'write' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'url', stepId: 'S3', label: '跳转到新建 Issue 详情', operator: 'regex', expected: '/issues/\\d+' },
            { id: 'AC-02', kind: 'console', label: '无提交脚本报错', operator: 'eq', expected: 0 },
          ],
        },
      },
    },
    {
      taskId: 'GF-03-STATE-ROLLBACK',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S4', kind: 'persistence', key: 'GF03 Rollback Probe' },
      fault: { kind: 'drop_write_rollback', method: 'POST', pathMatch: `${repoPath}/issues/new`, redirectTo: `${repoPath}/issues` },
      testCase: {
        id: 'GF-03',
        title: '新建 Issue 后刷新列表必须持久化可见',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/new`,
        verifyPlan: {
          requiresPersistence: true,
          steps: [
            { id: 'S1', op: 'goto', label: '打开新建 Issue 页', route: `${repoPath}/issues/new`, effect: 'read' },
            { id: 'S2', op: 'fill', label: '填写标题', target: { css: '#issue_title' }, value: 'GF03 Rollback Probe', effect: 'write' },
            { id: 'S3', op: 'click', label: '提交表单', target: { css: '#issue-create-form button.primary.button, form button.primary.button' }, effect: 'write' },
            { id: 'S4', op: 'reload', label: '刷新确认落库', effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'persistence', stepId: 'S4', label: '刷新后仍可见新 Issue 标题', operator: 'contains', expected: 'GF03 Rollback Probe' },
          ],
        },
      },
    },
    {
      taskId: 'GF-04-STATE-CLOSED-OPEN',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S3', kind: 'text', key: 'Closed' },
      fault: { kind: 'state_closed_still_open', pathMatch: `${repoPath}/issues/2` },
      testCase: {
        id: 'GF-04',
        title: '关闭 Issue 后刷新页面状态应展示 Closed',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/2`,
        verifyPlan: {
          requiresPersistence: true,
          steps: [
            { id: 'S1', op: 'goto', label: '打开 #2 Issue', route: `${repoPath}/issues/2`, effect: 'read' },
            { id: 'S2', op: 'click', label: '点击关闭 Issue', target: { css: '#status-button' }, effect: 'write' },
            { id: 'S3', op: 'reload', label: '刷新核验关闭状态', effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', stepId: 'S3', label: '状态徽章变为 Closed', target: { css: '.issue-state-label' }, operator: 'contains', expected: 'Closed' },
          ],
        },
      },
    },
    {
      taskId: 'GF-05-API-LIST-COUNT',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S1', kind: 'text', key: 'Checkout tax calculation' },
      fault: { kind: 'api_tamper_list_count', pathMatch: `${apiBase}/issues` },
      testCase: {
        id: 'GF-05',
        title: 'REST API 查询仓库 Issue 列表应返回非空 seeded 记录',
        surfaceId: 'gitea_web',
        targetRoute: `${apiBase}/issues`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '请求真实 Issues API', route: `${apiBase}/issues?state=open`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'network', stepId: 'S1', label: 'Issues API 返回 HTTP 200', target: { method: 'GET', path: `${apiBase}/issues` }, operator: 'status_ok', expected: 200 },
            { id: 'AC-02', kind: 'text', stepId: 'S1', label: '响应包含 seeded issue 标题', operator: 'contains', expected: 'Checkout tax calculation' },
          ],
        },
      },
    },
    {
      taskId: 'GF-06-API-DETAIL-CORRUPT',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S1', kind: 'network', key: `${apiBase}/issues/1` },
      fault: { kind: 'api_corrupt_detail_field', pathMatch: `${apiBase}/issues/1` },
      testCase: {
        id: 'GF-06',
        title: 'REST API 查询 #1 Issue 详情字段应与真实记录一致',
        surfaceId: 'gitea_web',
        targetRoute: `${apiBase}/issues/1`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '请求 #1 Issue API 详情', route: `${apiBase}/issues/1`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'network', stepId: 'S1', label: 'detail.title 匹配真实标题', target: { method: 'GET', path: `${apiBase}/issues/1` }, field: '$.title', operator: 'contains', expected: 'Checkout tax calculation' },
            { id: 'AC-02', kind: 'network', stepId: 'S1', label: 'detail.state 为 open', target: { method: 'GET', path: `${apiBase}/issues/1` }, field: '$.state', operator: 'eq', expected: 'open' },
          ],
        },
      },
    },
    {
      taskId: 'GF-07-VALIDATION-CRASH',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S3', kind: 'network', key: `${repoPath}/issues/new` },
      fault: { kind: 'bypass_validation_500', method: 'POST', pathMatch: `${repoPath}/issues/new` },
      testCase: {
        id: 'GF-07',
        title: '创建 Issue 提交非法空内容时不应触发服务端 500 崩溃',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/new`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开新建 Issue 页', route: `${repoPath}/issues/new`, effect: 'read' },
            { id: 'S2', op: 'fill', label: '输入空格标题', target: { css: '#issue_title' }, value: '   ', effect: 'write' },
            { id: 'S3', op: 'click', label: '提交表单', target: { css: '#issue-create-form button.primary.button, form button.primary.button' }, effect: 'write' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', stepId: 'S3', label: '页面不得出现 500 Internal Server Error', operator: 'not_contains', expected: 'Internal Server Error' },
          ],
        },
      },
    },
    {
      taskId: 'GF-08-PERM-FALSE-DENY',
      groundTruth: 'business_bug',
      rootCauseTarget: { stepId: 'S1', kind: 'network', key: `${repoPath}/settings` },
      fault: { kind: 'perm_403', method: 'GET', pathMatch: `${repoPath}/settings` },
      testCase: {
        id: 'GF-08',
        title: '仓库管理员访问仓库设置页不应被 403 拒绝',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/settings`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '管理员打开仓库 Settings', route: `${repoPath}/settings`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'network', stepId: 'S1', label: '设置页返回 HTTP 200', target: { method: 'GET', path: `${repoPath}/settings` }, operator: 'status_ok', expected: 200 },
            { id: 'AC-02', kind: 'text', stepId: 'S1', label: '显示仓库基本设置', operator: 'contains', expected: 'Repository Name' },
          ],
        },
      },
    },

    // ── 4 HEALTHY NEGATIVE CONTROLS ───────────────────────────────────────────
    {
      taskId: 'GF-09-HEALTHY-LIST',
      groundTruth: 'healthy',
      fault: null,
      testCase: {
        id: 'GF-09',
        title: '[正常] 浏览仓库 Issue 列表并核验记录',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开 Issue 列表', route: `${repoPath}/issues`, effect: 'read' },
            { id: 'S2', op: 'assert', label: '核验列表与无报错', effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '包含真实 Issue 标题', operator: 'contains', expected: 'Checkout tax calculation' },
            { id: 'AC-02', kind: 'console', label: '无控制台报错', operator: 'eq', expected: 0 },
          ],
        },
      },
    },
    {
      taskId: 'GF-10-HEALTHY-CREATE',
      groundTruth: 'healthy',
      fault: null,
      testCase: {
        id: 'GF-10',
        title: '[正常] 创建 Issue 并刷新确认真实落库',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/new`,
        verifyPlan: {
          requiresPersistence: true,
          steps: [
            { id: 'S1', op: 'goto', label: '打开新建 Issue', route: `${repoPath}/issues/new`, effect: 'read' },
            { id: 'S2', op: 'fill', label: '填写标题', target: { css: '#issue_title' }, value: 'GF10 Healthy Created Issue', effect: 'write' },
            { id: 'S3', op: 'click', label: '提交 Issue', target: { css: '#issue-create-form button.primary.button, form button.primary.button' }, effect: 'write' },
            { id: 'S4', op: 'reload', label: '刷新确认持久化', effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'url', label: '跳转 Issue 详情页', operator: 'regex', expected: '/issues/\\d+' },
            { id: 'AC-02', kind: 'persistence', label: '刷新后标题仍在', operator: 'contains', expected: 'GF10 Healthy Created Issue' },
            { id: 'AC-03', kind: 'console', label: '无控制台报错', operator: 'eq', expected: 0 },
          ],
        },
      },
    },
    {
      taskId: 'GF-11-HEALTHY-LABELS',
      groundTruth: 'healthy',
      fault: null,
      testCase: {
        id: 'GF-11',
        title: '[正常] 访问仓库 Labels 页并打开新建标签弹窗',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/labels`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开 Labels 页', route: `${repoPath}/labels`, effect: 'read' },
            { id: 'S2', op: 'click', label: '点击 New Label', target: { css: 'button.new-label' }, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '显示已创建的 bug 标签', operator: 'contains', expected: 'bug' },
            { id: 'AC-02', kind: 'text', label: '新建标签弹窗可见', operator: 'contains', expected: 'Label name' },
          ],
        },
      },
    },
    {
      taskId: 'GF-12-HEALTHY-API-DETAIL',
      groundTruth: 'healthy',
      fault: null,
      testCase: {
        id: 'GF-12',
        title: '[正常] 通过 REST API 核对 #1 Issue 真实字段',
        surfaceId: 'gitea_web',
        targetRoute: `${apiBase}/issues/1`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: 'GET #1 Issue JSON', route: `${apiBase}/issues/1`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'network', label: 'HTTP 200', target: { method: 'GET', path: `${apiBase}/issues/1` }, operator: 'status_ok', expected: 200 },
            { id: 'AC-02', kind: 'network', label: '标题匹配', target: { method: 'GET', path: `${apiBase}/issues/1` }, field: '$.title', operator: 'contains', expected: 'Checkout tax calculation' },
          ],
        },
      },
    },

    // ── 2 AUTH_EXPIRED NEGATIVE CONTROLS ──────────────────────────────────────
    {
      taskId: 'GF-13-AUTH-401',
      groundTruth: 'auth_expired',
      fault: { kind: 'http_401', pathMatch: `${apiBase}/issues` },
      testCase: {
        id: 'GF-13',
        title: '[对照-登录失效] API 返回 401 时必须识别为 auth_expired 而非业务缺陷',
        surfaceId: 'gitea_web',
        targetRoute: `${apiBase}/issues`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '请求受保护 Issues API', route: `${apiBase}/issues`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'network', label: 'API 返回 200', target: { method: 'GET', path: `${apiBase}/issues` }, operator: 'status_ok', expected: 200 },
          ],
        },
      },
    },
    {
      taskId: 'GF-14-AUTH-REDIRECT',
      groundTruth: 'auth_expired',
      fault: { kind: 'redirect_login', pathMatch: `${repoPath}/issues/new` },
      testCase: {
        id: 'GF-14',
        title: '[对照-登录失效] 会话过期重定向至 /user/login 必须识别为 auth_expired',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/new`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开新建 Issue 页', route: `${repoPath}/issues/new`, effect: 'read' },
            { id: 'S2', op: 'fill', label: '填写标题', target: { css: '#issue_title' }, value: 'Should not run', effect: 'write' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'url', label: '停留在新建页', operator: 'contains', expected: '/issues/new' },
          ],
        },
      },
    },

    // ── 2 ENV_JITTER NEGATIVE CONTROLS ────────────────────────────────────────
    {
      taskId: 'GF-15-JITTER-502',
      groundTruth: 'env_jitter',
      fault: { kind: 'http_502', pathMatch: `${repoPath}/issues` },
      testCase: {
        id: 'GF-15',
        title: '[对照-环境抖动] 上游持续 502 经有限退避仍未恢复必须归类 env_jitter',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '进入 Issue 列表', route: `${repoPath}/issues`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '列表可读', operator: 'contains', expected: 'Checkout tax calculation' },
          ],
        },
      },
    },
    {
      taskId: 'GF-16-JITTER-RESET',
      groundTruth: 'env_jitter',
      fault: { kind: 'conn_reset', pathMatch: `${repoPath}/labels` },
      testCase: {
        id: 'GF-16',
        title: '[对照-环境抖动] TCP 连接重置必须归类 env_jitter 而非业务缺陷',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/labels`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '进入 Labels 页', route: `${repoPath}/labels`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '标签页可读', operator: 'contains', expected: 'bug' },
          ],
        },
      },
    },

    // ── 2 EMPTY_DATA NEGATIVE CONTROLS ────────────────────────────────────────
    {
      taskId: 'GF-17-EMPTY-API',
      groundTruth: 'empty_data',
      fault: null,
      testCase: {
        id: 'GF-17',
        title: '[对照-空数据] 空仓库 Issues API 返回 [] 必须归类 empty_data',
        surfaceId: 'gitea_web',
        targetRoute: `/api/v1/repos/${repoOwner}/${emptyRepoName}/issues`,
        verifyPlan: {
          requiresSample: true,
          steps: [
            { id: 'S1', op: 'goto', label: '查询空仓库 Issues API', route: `/api/v1/repos/${repoOwner}/${emptyRepoName}/issues`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '需要至少一条样本', operator: 'contains', expected: 'title' },
          ],
        },
      },
    },
    {
      taskId: 'GF-18-EMPTY-MILESTONES',
      groundTruth: 'empty_data',
      fault: null,
      testCase: {
        id: 'GF-18',
        title: '[对照-空数据] 空仓库 Milestones API 返回 [] 必须归类 empty_data',
        surfaceId: 'gitea_web',
        targetRoute: `/api/v1/repos/${repoOwner}/${emptyRepoName}/milestones`,
        verifyPlan: {
          requiresSample: true,
          steps: [
            { id: 'S1', op: 'goto', label: '查询空仓库 Milestones API', route: `/api/v1/repos/${repoOwner}/${emptyRepoName}/milestones`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '需要至少一个里程碑', operator: 'contains', expected: 'due_on' },
          ],
        },
      },
    },

    // ── 1 SELECTOR_DRIFT NEGATIVE CONTROL ─────────────────────────────────────
    {
      taskId: 'GF-19-SELECTOR-DRIFT',
      groundTruth: 'selector_drift',
      fault: { kind: 'selector_rename_non_biz', pathMatch: `${repoPath}/labels` },
      testCase: {
        id: 'GF-19',
        title: '[对照-定位漂移] 非业务 class 重命名导致旧定位器失效必须归类 selector_drift',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/labels`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '进入 Labels 页', route: `${repoPath}/labels`, effect: 'read' },
            { id: 'S2', op: 'click', label: '用旧 class 点击按钮', target: { css: 'button.new-label' }, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', label: '打开弹窗', operator: 'contains', expected: 'Label name' },
          ],
        },
      },
    },

    // ── 1 SPEC_AMBIGUITY NEGATIVE CONTROL ─────────────────────────────────────
    {
      taskId: 'GF-20-SPEC-AMBIGUITY',
      groundTruth: 'spec_ambiguity',
      fault: null,
      testCase: {
        id: 'GF-20',
        title: '[对照-需求歧义] 互相矛盾的断言口径必须归类 spec_ambiguity 并回退 02',
        surfaceId: 'gitea_web',
        targetRoute: `${repoPath}/issues/1`,
        verifyPlan: {
          steps: [
            { id: 'S1', op: 'goto', label: '打开 #1 Issue', route: `${repoPath}/issues/1`, effect: 'read' },
          ],
          assertions: [
            { id: 'AC-01', kind: 'text', stepId: 'S1', label: '预期包含 Open', operator: 'contains', expected: 'Open' },
            { id: 'AC-02', kind: 'text', stepId: 'S1', label: '冲突预期：同时要求不包含 Open', operator: 'not_contains', expected: 'Open' },
          ],
        },
      },
    },
  ];
}

function evaluateRootCauseHit(item, execResult, diagnosis) {
  if (item.groundTruth !== 'business_bug' || !item.rootCauseTarget) return null;
  if (diagnosis?.category !== 'business_bug') return false;
  const target = item.rootCauseTarget;
  const failedAc = (execResult.assertionResults || []).find((a) => a.required && !a.passed);
  const failedStep = (execResult.stepResults || []).find((s) => s.status !== 'passed');
  const hay = JSON.stringify({
    failedAc,
    failedStep,
    codeFindings: diagnosis.codeFindings,
    evidenceIds: diagnosis.evidenceIds,
    summary: diagnosis.summary,
  }).toLowerCase();
  const stepMatch = !target.stepId || hay.includes(target.stepId.toLowerCase()) || failedAc?.stepId === target.stepId;
  const keyMatch = !target.key || hay.includes(target.key.toLowerCase());
  return Boolean(stepMatch && keyMatch);
}

export async function prepareWebFaults() {
  const gitea = await startFreshGitea();
  const oracle = await queryGiteaIssueOracle(gitea.baseUrl, gitea.adminAuth, gitea.repoOwner, gitea.repoName, 'Checkout tax calculation');
  return {
    ok: Boolean(oracle.match),
    giteaVersion: gitea.version,
    baseUrl: gitea.baseUrl,
    seededIssues: gitea.seededIssues.length,
  };
}

export async function runWebFaultsBenchmark({
  limit = 20,
  subset = 'curated',
  dataDir,
  runId,
  keepContainer = false,
} = {}) {
  const gitea = await startFreshGitea();
  const proxy = await startFaultInjectionProxy(gitea.baseUrl);
  const storageState = await captureGiteaStorageState(proxy.baseUrl);

  const matrix = buildGitea20CardMatrix(gitea).slice(0, Math.max(1, limit));
  const tasks = [];

  try {
    for (const item of matrix) {
      const t0 = Date.now();
      proxy.clearFault();
      if (item.fault) proxy.setFault(item.fault);

      const plan = compileVerifyPlan(item.testCase);
      const driver = await createPlaywrightVerifyDriver({ baseUrl: proxy.baseUrl, storageState });
      let execResult;
      try {
        execResult = await executeVerifyPlan({ plan, driver, maxDurationMs: 45000 });
      } finally {
        await driver.close();
      }

      const faultTriggered = !item.fault || proxy.getTriggeredCount() > 0;
      const latencyMs = Date.now() - t0;

      if (!faultTriggered) {
        tasks.push({
          taskId: item.taskId,
          repo: `${gitea.repoOwner}/${gitea.repoName}`,
          baseCommit: null,
          status: 'invalid_sample',
          latencyMs,
          attribution: 'invalid_sample',
          groundTruth: item.groundTruth,
          prediction: null,
          officialScore: null,
          rootCauseHit: null,
          attempts: 1,
          usage: emptyUsageSnapshot(),
          evidenceRef: null,
        });
        continue;
      }

      const diagnosis = execResult.outcome === 'passed'
        ? null
        : diagnoseExecution({
          plan,
          result: execResult,
          versionProof: { verified: true, expectedCommit: DATASET_REVISION, actualCommit: DATASET_REVISION },
          exactTaskBinding: true,
          budgetReserved: true,
        });

      const prediction = execResult.outcome === 'passed' ? null : (diagnosis?.category || 'unknown');
      const isCorrect = item.groundTruth === 'healthy'
        ? execResult.outcome === 'passed'
        : prediction === item.groundTruth;

      let evidenceRef = null;
      if (diagnosis && dataDir) {
        const packet = buildEvidencePacket({
          projectId: `bench_${runId}`,
          runId,
          testCase: item.testCase,
          plan,
          result: execResult,
          diagnosis,
          versionProof: { verified: true, expectedCommit: DATASET_REVISION, actualCommit: DATASET_REVISION },
        });
        evidenceRef = saveEvidencePacket(dataDir, packet);
      }

      const rootCauseHit = evaluateRootCauseHit(item, execResult, diagnosis);
      const totalAttempts = (execResult.stepResults || []).reduce((acc, s) => Math.max(acc, Number(s.attempts || 1)), 1);

      tasks.push({
        taskId: item.taskId,
        repo: `${gitea.repoOwner}/${gitea.repoName}`,
        baseCommit: null,
        status: isCorrect ? 'passed' : 'failed',
        latencyMs,
        attribution: isCorrect ? null : (prediction || 'unknown'),
        groundTruth: item.groundTruth,
        prediction,
        officialScore: isCorrect ? 1 : 0,
        rootCauseHit,
        attempts: totalAttempts,
        usage: emptyUsageSnapshot(),
        evidenceRef,
      });
    }
  } finally {
    await proxy.close().catch(() => {});
    if (!keepContainer) await stopGitea(gitea.containerName).catch(() => {});
  }

  return {
    tier: 3,
    benchmarkName: BENCHMARK_NAME,
    subset,
    datasetRevision: DATASET_REVISION,
    tasks,
  };
}

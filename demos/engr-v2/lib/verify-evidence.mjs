// Structured VerificationEvidencePacket builder, redactor, persistent store, and idempotent 02/03 flowback.
// Enforces zero secret/token leakage and exact change/task binding (NEVER falls back to changes[0]/cards[0]).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SENSITIVE_KEY_RE = /pass|password|secret|token|cookie|auth|authorization|session|key|credential|phone|idcard/i;
const SENSITIVE_VAL_RE = /(?:Bearer\s+[A-Za-z0-9._-]{8,}|Basic\s+[A-Za-z0-9+/=]{8,}|sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|i_like_gitea=[A-Za-z0-9_-]+)/gi;

export function scrubText(val, maxLen = 320) {
  return String(val ?? '')
    .replace(SENSITIVE_VAL_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function redactNetworkSummary(net = []) {
  return (Array.isArray(net) ? net : []).slice(-20).map((n) => {
    let safePreview = scrubText(n.respBodyPreview || n.preview || '', 260);
    // Redact JSON values of sensitive keys inside preview
    safePreview = safePreview.replace(/("(?:password|token|secret|cookie|authorization|session|api_key)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"');
    return {
      method: String(n.method || 'GET').toUpperCase(),
      path: scrubText(n.path || '', 180),
      status: Number(n.status || 0),
      failed: Boolean(n.failed),
      errorText: n.errorText ? scrubText(n.errorText, 80) : undefined,
      respSummary: safePreview,
    };
  });
}

export function redactObservations(observations = []) {
  return (Array.isArray(observations) ? observations : []).slice(-16).map((o) => ({
    stepId: String(o.stepId || ''),
    op: String(o.op || ''),
    attempt: Number(o.attempt || 1),
    durationMs: Number(o.durationMs || 0),
    urlBefore: scrubText(o.urlBefore || '', 180),
    urlAfter: scrubText(o.urlAfter || '', 180),
    dom: {
      title: scrubText(o.dom?.title || '', 100),
      loggedIn: o.dom?.loggedIn,
      hasPasswordInput: Boolean(o.dom?.hasPasswordInput),
      dialogs: (o.dom?.dialogs || []).slice(0, 3).map((d) => scrubText(d, 100)),
      rowCount: Number(o.dom?.rowCount ?? 0),
      loading: Boolean(o.dom?.loading),
      layoutMetrics: o.dom?.layoutMetrics || null,
    },
    network: redactNetworkSummary(o.network),
    consoleErrors: (o.consoleErrors || []).slice(0, 6).map((e) => ({ kind: e.kind || 'console.error', message: scrubText(e.message || '', 200) })),
    pageErrors: (o.pageErrors || []).slice(0, 6).map((e) => ({ kind: e.kind || 'pageerror', message: scrubText(e.message || '', 200) })),
    captureStatus: o.captureStatus || 'unavailable',
  }));
}

export function buildEvidencePacket({
  projectId,
  runId = '',
  testCase = {},
  plan = null,
  result = {},
  diagnosis = null,
  versionProof = null,
  taskIds = [],
} = {}) {
  const packetId = `evp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const failedAc = (result.assertionResults || []).find((a) => a.required && !a.passed) || null;
  const failedStep = (result.stepResults || []).find((s) => s.status !== 'passed') || (result.stepResults || []).at(-1) || null;

  const explicitChangeId = testCase.changeId && !String(testCase.changeId).startsWith('__')
    ? String(testCase.changeId)
    : (plan?.changeId || null);

  return {
    schemaVersion: 'reinlab.verify.evidence.v1',
    packetId,
    runId: runId || `run_${Date.now().toString(36)}`,
    projectId: String(projectId || 'default'),
    caseId: String(testCase.id || plan?.caseId || 'TC-UNSET'),
    caseRevision: Number(plan?.revision ?? testCase.revision ?? 1),
    changeId: explicitChangeId,
    taskIds: [...new Set((taskIds || []).map(String).filter(Boolean))],
    acIds: (result.assertionResults || []).filter((a) => !a.passed).map((a) => a.assertionId),
    surfaceId: String(testCase.surfaceId || plan?.surfaceId || ''),
    version: {
      expectedCommit: String(versionProof?.expectedCommit || 'unverified'),
      actualCommit: versionProof?.actualCommit ? String(versionProof.actualCommit) : null,
      verified: Boolean(versionProof?.verified === true),
      ...(versionProof?.artifactHash ? { artifactHash: String(versionProof.artifactHash) } : {}),
    },
    failure: {
      stepId: failedStep?.stepId || failedAc?.stepId || 'S1',
      assertionId: failedAc?.assertionId || undefined,
      expected: failedAc?.expected !== undefined ? failedAc.expected : null,
      actual: failedAc?.actual !== undefined ? failedAc.actual : (failedStep?.detail ? scrubText(failedStep.detail, 180) : null),
    },
    diagnosis: diagnosis || {
      category: null,
      categoryLabel: '证据不足',
      confidence: 0,
      ruleIds: [],
      evidenceIds: [],
      reasonCode: result.reasonCode || 'UNKNOWN',
      summary: scrubText(result.summary || '', 200),
      suspectedFiles: [],
      reproducible: false,
      canAutoFix: false,
    },
    trace: redactObservations(result.observations),
    reproduction: {
      entryRoute: scrubText(plan?.targetRoute || testCase.targetRoute || '/', 160),
      steps: (plan?.steps || []).map((s) => {
        const val = s.value !== undefined && !SENSITIVE_KEY_RE.test(`${s.label} ${s.target?.name || ''}`) ? ` = "${scrubText(s.value, 40)}"` : '';
        return `${s.id} [${s.op}] ${scrubText(s.label, 80)}${val}`;
      }).slice(0, 15),
      requiredData: plan?.requiresSample ? ['至少 1 条真实有效业务样本'] : [],
    },
    route: diagnosis?.route || 'stay_verify',
    createdAt: new Date().toISOString(),
  };
}

export function saveEvidencePacket(dataDir, packet) {
  if (!dataDir || !packet?.packetId) return '';
  const dir = path.join(dataDir, 'verify-evidence', String(packet.projectId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${packet.packetId}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(packet, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

export function readEvidencePacket(dataDir, projectId, packetId) {
  if (!dataDir || !packetId) return null;
  const file = path.join(
    dataDir,
    'verify-evidence',
    String(projectId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_'),
    `${String(packetId).replace(/[^a-zA-Z0-9._-]/g, '_')}.json`,
  );
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Idempotent root-cause evidence flowback into 02 ChangeOrder and 03 KanbanCard.
 * Strict rules:
 * - Draft runs NEVER mutate formal 02/03 cards.
 * - Exact changeId / taskId binding ONLY (never falls back to changes[0] or cards[0]).
 * - Only `business_bug` may append a fixRound to a 03 task card.
 */
export function flowBackEvidencePacket({ bundle, packet, testCase, isDraft = false } = {}) {
  const out = { flowedToChangeId: null, flowedToTaskId: null, skippedReason: '' };
  if (isDraft || !bundle || !packet) {
    out.skippedReason = isDraft ? 'DRAFT_RUN_ISOLATED' : 'MISSING_INPUT';
    return out;
  }

  const cat = packet.diagnosis?.category || null;
  const changeId = packet.changeId || null;

  // 1. Flow concise reference to exact 02 ChangeOrder (for business_bug & spec_ambiguity)
  if (changeId && (cat === 'business_bug' || cat === 'spec_ambiguity')) {
    const chg = (bundle.changes || []).find((c) => c.id === changeId);
    if (chg) {
      chg.verificationFeedback = Array.isArray(chg.verificationFeedback) ? chg.verificationFeedback : [];
      if (!chg.verificationFeedback.some((f) => f.packetId === packet.packetId)) {
        chg.verificationFeedback.push({
          packetId: packet.packetId,
          caseId: packet.caseId,
          category: cat,
          summary: scrubText(packet.diagnosis?.summary || '', 180),
          assertionIds: packet.acIds || [],
          status: 'open',
          createdAt: packet.createdAt,
        });
      }
      out.flowedToChangeId = chg.id;
    }
  }

  // 2. Flow concise fixRound to exact 03 KanbanCard ONLY for `business_bug`
  if (cat === 'business_bug') {
    const explicitIds = new Set(packet.taskIds || []);
    const candidates = (bundle.kanban?.cards || []).filter((c) => {
      if (c.archived) return false;
      if (explicitIds.size > 0) return explicitIds.has(c.id);
      if (changeId) {
        const chg = (bundle.changes || []).find((x) => x.id === changeId);
        return c.changeId === changeId || (chg?.linkedTaskIds || []).includes(c.id);
      }
      return false;
    });
    if (candidates.length === 1) {
      const task = candidates[0];
      task.fixRounds = Array.isArray(task.fixRounds) ? task.fixRounds : [];
      if (!task.fixRounds.some((r) => r.packetId === packet.packetId)) {
        const fixNo = task.fixRounds.length + 1;
        task.fixRounds.push({
          id: `FIX-${fixNo}`,
          at: packet.createdAt.slice(11, 19),
          packetId: packet.packetId,
          caseId: packet.caseId,
          caseTitle: String(testCase?.title || packet.caseId).slice(0, 80),
          reason: scrubText(packet.diagnosis?.summary || '04 验收发现业务缺陷', 160),
          instructions: scrubText(packet.diagnosis?.fixPlan || '根据证据包修复业务代码并复测', 180),
          suspectedFiles: (packet.diagnosis?.suspectedFiles || []).slice(0, 6),
          status: 'open',
        });
      }
      out.flowedToTaskId = task.id;
    } else if (candidates.length === 0) {
      out.skippedReason = 'NO_EXACT_TASK_BINDING';
    } else {
      out.skippedReason = 'AMBIGUOUS_TASK_BINDING';
    }
  } else {
    out.skippedReason = `NON_BUSINESS_BUG_${String(cat || 'UNKNOWN').toUpperCase()}`;
  }

  return out;
}

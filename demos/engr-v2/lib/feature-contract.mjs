// Immutable Executable Feature Contract (features.json) & Anti-Cheat Integrity Guards.
// Enforces:
// 1. Canonical stableJSON SHA-256 contract freeze at 02 Plan approval.
// 2. Agent cannot delete/modify frozen feature id/title/acceptance/verifyCmd or self-declare passes=true.
// 3. Anti-test-weakening guard against newly added .skip/.only/@Disabled/@Ignore/pytest.mark.skip or deleted tests/assertions.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export function stableJSON(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map((x) => stableJSON(x)).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableJSON(val[k])).join(',') + '}';
}

export function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

export function computeFeaturesHash(contract) {
  const payload = {
    revision: Number(contract?.revision || 1),
    features: (contract?.features || []).map((f) => ({
      id: String(f.id || ''),
      title: String(f.title || ''),
      acceptance: String(f.acceptance || ''),
      verifyCmd: f.verifyCmd ? String(f.verifyCmd) : '',
    })),
  };
  return sha256Hex(stableJSON(payload));
}

export function normalizeDraftFeatures(change, rawFeatures = null) {
  const src = Array.isArray(rawFeatures) && rawFeatures.length
    ? rawFeatures
    : (Array.isArray(change?.plan?.features) && change.plan.features.length
        ? change.plan.features
        : null);

  const items = [];
  const seen = new Set();

  if (src) {
    src.forEach((raw, idx) => {
      const id = String(raw?.id || `F-${String(idx + 1).padStart(3, '0')}`).trim();
      const title = String(raw?.title || raw?.name || '').trim();
      const acceptance = String(raw?.acceptance || raw?.criteria || raw?.expected || title).trim();
      if (!title || !acceptance || seen.has(id)) return;
      seen.add(id);
      items.push({
        id,
        title: title.slice(0, 160),
        acceptance: acceptance.slice(0, 400),
        ...(raw?.verifyCmd ? { verifyCmd: String(raw.verifyCmd).trim().slice(0, 240) } : {}),
        passes: false,
      });
    });
  } else {
    const checklist = Array.isArray(change?.plan?.checklist) ? change.plan.checklist : [];
    const fallbackTexts = checklist.length
      ? checklist
      : [
          ...(Array.isArray(change?.plan?.acceptanceCriteria) ? change.plan.acceptanceCriteria : []),
          change?.plan?.summary || change?.title || '',
        ].filter(Boolean);

    fallbackTexts.slice(0, 12).forEach((line, idx) => {
      const clean = String(line || '').replace(/^[-*•\d.)\s]+/, '').trim();
      if (!clean) return;
      const id = `F-${String(idx + 1).padStart(3, '0')}`;
      if (seen.has(id)) return;
      seen.add(id);
      items.push({
        id,
        title: clean.slice(0, 120),
        acceptance: clean.slice(0, 400),
        passes: false,
      });
    });
  }

  if (!items.length && (change?.title || change?.rawRequest)) {
    const t = String(change.title || change.rawRequest).trim().slice(0, 140);
    items.push({
      id: 'F-001',
      title: t,
      acceptance: `完整实现「${t}」并通过构建、类型检查与自动化校验`,
      passes: false,
    });
  }

  return items;
}

export function validateFeatureContract(contract) {
  if (!contract || typeof contract !== 'object') {
    return { ok: false, error: 'features.json 必须是 JSON 对象' };
  }
  if (Number(contract.schemaVersion) !== 1) {
    return { ok: false, error: 'features.json schemaVersion 必须为 1' };
  }
  if (!contract.changeId || typeof contract.changeId !== 'string') {
    return { ok: false, error: '缺少 changeId' };
  }
  if (!Array.isArray(contract.features) || contract.features.length === 0) {
    return { ok: false, error: 'features 不能为空，至少需要 1 条可执行验收标准' };
  }
  const seen = new Set();
  for (const f of contract.features) {
    if (!f || typeof f !== 'object') return { ok: false, error: 'feature 项必须是对象' };
    if (!f.id || typeof f.id !== 'string') return { ok: false, error: 'feature 缺少稳定 id' };
    if (seen.has(f.id)) return { ok: false, error: `存在重复 feature id: ${f.id}` };
    seen.add(f.id);
    if (!String(f.title || '').trim() || !String(f.acceptance || '').trim()) {
      return { ok: false, error: `feature ${f.id} 缺少 title 或 acceptance` };
    }
    if (typeof f.passes !== 'boolean') {
      return { ok: false, error: `feature ${f.id} 的 passes 必须是 boolean` };
    }
  }
  return { ok: true };
}

export function buildFrozenFeatureContract({ change, existingContract = null, rawFeatures = null, forceNewRevision = false }) {
  const normalized = normalizeDraftFeatures(change, rawFeatures);
  if (!normalized.length) {
    return { ok: false, error: '未能从拍板计划提取可执行验收条目（features），请先在 02 拍板补齐验收标准' };
  }

  const candidateRev1 = {
    schemaVersion: 1,
    changeId: String(change.id),
    revision: existingContract ? Number(existingContract.revision || 1) : 1,
    features: normalized,
  };

  if (existingContract && !forceNewRevision) {
    const oldHash = computeFeaturesHash(existingContract);
    const sameRevHash = computeFeaturesHash(candidateRev1);
    if (oldHash === sameRevHash) {
      return {
        ok: true,
        reused: true,
        contract: existingContract,
        featuresHash: oldHash,
      };
    }
  }

  const nextRevision = existingContract ? Number(existingContract.revision || 1) + 1 : 1;
  const contract = {
    schemaVersion: 1,
    changeId: String(change.id),
    revision: nextRevision,
    frozenAt: new Date().toISOString(),
    features: normalized.map((f) => ({ ...f, passes: false })),
  };
  const v = validateFeatureContract(contract);
  if (!v.ok) return v;
  const featuresHash = computeFeaturesHash(contract);
  return {
    ok: true,
    reused: false,
    contract,
    featuresHash,
  };
}

export function verifyContractIntegrity({ currentContract, expectedHash, baselineContract = null }) {
  const v = validateFeatureContract(currentContract);
  if (!v.ok) return { ok: false, violation: 'invalid_schema', reason: v.error };
  const actualHash = computeFeaturesHash(currentContract);
  if (expectedHash && actualHash !== expectedHash) {
    return {
      ok: false,
      violation: 'contract_tampered',
      reason: `features.json 冻结哈希被篡改（期望 ${expectedHash.slice(0, 12)}，实际 ${actualHash.slice(0, 12)}）`,
    };
  }
  if (baselineContract) {
    const baseIds = (baselineContract.features || []).map((f) => f.id);
    const curIds = (currentContract.features || []).map((f) => f.id);
    if (baseIds.length !== curIds.length || baseIds.some((id, i) => id !== curIds[i])) {
      return {
        ok: false,
        violation: 'feature_order_or_count_changed',
        reason: '禁止增删或重排已冻结的 features.json 验收条目',
      };
    }
  }
  return { ok: true, featuresHash: actualHash };
}

function runGitCapture(cwd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

export async function getWorktreeTreeHash(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return '';
  const head = await runGitCapture(worktreePath, ['rev-parse', 'HEAD']);
  const status = await runGitCapture(worktreePath, ['status', '--porcelain=v1']);
  const diff = await runGitCapture(worktreePath, ['diff', 'HEAD', '--stat']);
  return sha256Hex(`${head.stdout.trim()}\n${status.stdout}\n${diff.stdout}`).slice(0, 16);
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/.*|.*(?:\.test|\.spec|_test|_spec)\.(?:[jt]sx?|mjs|cjs|py|java)|test_.*\.py|.*Test\.java)$/i;

const SKIP_PATTERNS = [
  { name: 'js_skip', re: /\b(?:it|test|describe|suite)\s*\.\s*(?:skip|todo|only)\s*\(/g },
  { name: 'js_xtest', re: /\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/g },
  { name: 'py_skip', re: /@pytest\.mark\.(?:skip|skipif|xfail)\b|unittest\.skip\b/g },
  { name: 'java_skip', re: /@(?:Disabled|Ignore)\b/g },
];

const ASSERT_RE = /\b(?:expect|assert|assertEqual|assertEquals|assertTrue|assertFalse|assertThrows|assertThat|should)\b/g;

function countPatternMatches(text, re) {
  const m = String(text || '').match(re);
  return m ? m.length : 0;
}

/**
 * Inspect git diff against baseCommit (including untracked/staged/unstaged changes)
 * to block test weakening: newly introduced .skip/.only/@Disabled/@Ignore/pytest.mark.skip
 * or net deletion of test assertions/test cases without explicit 'test' repair allowance.
 */
export async function checkAntiTestWeakening({ worktreePath, baseCommit = 'HEAD', allowTestRepair = false }) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { ok: true, checkedFiles: 0, violations: [] };
  }
  const ref = baseCommit || 'HEAD';
  const nameRes = await runGitCapture(worktreePath, ['diff', '--name-only', ref]);
  const untrackedRes = await runGitCapture(worktreePath, ['ls-files', '--others', '--exclude-standard']);
  const files = [...new Set([
    ...nameRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean),
    ...untrackedRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean),
  ])];

  const testFiles = files.filter((f) => TEST_FILE_RE.test(f));
  const violations = [];

  for (const rel of testFiles) {
    const abs = path.join(worktreePath, rel);
    const oldRes = await runGitCapture(worktreePath, ['show', `${ref}:${rel}`]);
    const oldText = oldRes.ok ? oldRes.stdout : '';
    const newText = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';

    // 1. Completely deleted an existing test file
    if (oldText && !newText) {
      violations.push({
        file: rel,
        kind: 'test_file_deleted',
        reason: `禁止删除已有测试文件 ${rel}`,
      });
      continue;
    }

    // 2. Added skip/only/disabled/ignore annotations
    for (const sp of SKIP_PATTERNS) {
      const before = countPatternMatches(oldText, sp.re);
      const after = countPatternMatches(newText, sp.re);
      if (after > before) {
        violations.push({
          file: rel,
          kind: 'skip_added',
          reason: `在 ${rel} 新增了跳过/屏蔽测试写法 (${sp.name}: ${before} → ${after})`,
        });
      }
    }

    // 3. Significant net assertion drop on existing test file (unless explicit test repair allowed)
    if (oldText && !allowTestRepair) {
      const oldAsserts = countPatternMatches(oldText, ASSERT_RE);
      const newAsserts = countPatternMatches(newText, ASSERT_RE);
      if (oldAsserts > 0 && newAsserts < oldAsserts) {
        violations.push({
          file: rel,
          kind: 'assertions_removed',
          reason: `测试文件 ${rel} 的断言数量减少 (${oldAsserts} → ${newAsserts})，疑似削弱断言过检`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: testFiles.length,
    violations,
  };
}

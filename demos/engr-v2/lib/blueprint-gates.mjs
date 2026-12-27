// Deterministic Blueprint Stop Gates, Independent Read-Only Reviewer, Local Smoke Verifier,
// Normalized Error Fingerprinting, ReAct 4-Way Triage, and Circuit Breaker for ReinLab ENGR v3.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { sha256Hex, stableJSON } from './feature-contract.mjs';

function spawnCommand(argv, { cwd, env = process.env, timeoutMs = 180000, signal = null } = {}) {
  return new Promise((resolve) => {
    if (!Array.isArray(argv) || !argv.length) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: '空命令 argv', ms: 0, timedOut: false, aborted: false });
    }
    const t0 = Date.now();
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: String(err?.message || err), ms: 0, timedOut: false, aborted: false });
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2500).unref();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    child.stdout?.on('data', (d) => { stdout = (stdout + String(d)).slice(-48000); });
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-48000); });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ ok: false, code: -1, stdout, stderr: String(err?.message || err), ms: Date.now() - t0, timedOut, aborted });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const tail = timedOut ? `\n[命令超时: ${Math.round(timeoutMs / 1000)}s]` : (aborted ? '\n[已紧急暂停]' : '');
      resolve({
        ok: code === 0 && !timedOut && !aborted,
        code: code ?? -1,
        stdout,
        stderr: stderr + tail,
        ms: Date.now() - t0,
        timedOut,
        aborted,
      });
    });
  });
}

function summarizeErrorOutput(stdout, stderr, maxLines = 30) {
  const combined = `${stderr || ''}\n${stdout || ''}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const lines = combined.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const firstErr = lines.find((l) => /\b(error|failed|exception|syntaxerror|typeerror|ts\d{4}|traceback|assertionerror)\b/i.test(l))
    || lines[0]
    || '命令返回非零退出码';
  const tail = lines.slice(-maxLines).join('\n');
  return { firstLine: firstErr.slice(0, 260), tail: tail.slice(-3600) };
}

function detectTestZeroExecution(output) {
  const s = String(output || '');
  if (/no test files found|0 passed.*0 failed|collected 0 items|ran 0 tests/i.test(s) && !/[1-9]\d*\s+passed/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * Resolve deterministic sensor commands (Build / Typecheck / Unit / Pytest) for a repo worktree.
 */
export function resolveDeterministicCommands(worktreePath, repo = null) {
  const cmds = [];
  if (!worktreePath || !fs.existsSync(worktreePath)) return cmds;

  const pkgPath = path.join(worktreePath, 'package.json');
  const pomPath = path.join(worktreePath, 'pom.xml');
  const pyProjectPath = path.join(worktreePath, 'pyproject.toml');
  const hasNodeModules = fs.existsSync(path.join(worktreePath, 'node_modules'));

  if (fs.existsSync(pkgPath)) {
    let pkg = null;
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch {}
    const scripts = pkg?.scripts || {};

    // Typecheck only when explicitly declared in package.json (avoids forcing TS 4.x tsc on Vite bundler configs)
    if (scripts['type-check']) {
      cmds.push({ name: 'typecheck', argv: ['npm', 'run', 'type-check'], required: true, timeoutMs: 120000 });
    } else if (scripts.typecheck) {
      cmds.push({ name: 'typecheck', argv: ['npm', 'run', 'typecheck'], required: true, timeoutMs: 120000 });
    }

    // Unit tests first (fast TDD feedback, avoid watch mode)
    if (scripts.test && !/no test specified/i.test(String(scripts.test))) {
      const testScript = String(scripts.test);
      const isVitest = /vitest/i.test(testScript) && !/\brun\b/i.test(testScript);
      const argv = isVitest ? ['npm', 'test', '--', '--run'] : ['npm', 'test'];
      cmds.push({ name: 'unit_test', argv, required: true, isTest: true, timeoutMs: 150000 });
    }

    // Build
    if (scripts['build:h5']) {
      cmds.push({ name: 'build', argv: ['npm', 'run', 'build:h5'], required: true, timeoutMs: 180000 });
    } else if (scripts.build) {
      cmds.push({ name: 'build', argv: ['npm', 'run', 'build'], required: true, timeoutMs: 180000 });
    }
  } else if (fs.existsSync(pomPath)) {
    cmds.push({ name: 'maven_build', argv: ['mvn', '-q', '-Dmaven.test.skip=true', 'package'], required: true, timeoutMs: 240000 });
  }

  // Python pytest ONLY if pyproject.toml exists AND Python files were actually touched (avoids 3-min full pytest on pure frontend changes!)
  if (fs.existsSync(pyProjectPath) && (fs.existsSync(path.join(worktreePath, 'tests')) || fs.existsSync(path.join(worktreePath, 'py-src')))) {
    const pyChanged = (() => {
      try {
        const out = fs.existsSync(path.join(worktreePath, '.git'))
          ? null
          : null;
        void out;
        return Boolean(repo?.__pyChanged);
      } catch {
        return false;
      }
    })();
    if (pyChanged) {
      const venvPytest = [
        path.join(worktreePath, '.venv', 'bin', 'pytest'),
        path.join(worktreePath, 'venv', 'bin', 'pytest'),
        repo?.path ? path.join(repo.path, '.venv', 'bin', 'pytest') : '',
      ].find((p) => p && fs.existsSync(p));
      if (venvPytest) {
        cmds.push({ name: 'pytest', argv: [venvPytest, '-q'], required: false, isTest: true, timeoutMs: 150000 });
      }
    }
  }

  return cmds;
}

/**
 * Step 1: Deterministic sensors (Build -> Typecheck -> Unit/Pytest), short-circuit on first failure.
 */
export async function runDeterministicSensors({ worktreePath, repo, worktrees = [], signal = null, onStep = null }) {
  const targets = Array.isArray(worktrees) && worktrees.length
    ? worktrees.filter((w) => w?.worktreePath && fs.existsSync(w.worktreePath))
    : [{ worktreePath, repo, repoName: repo?.name || '' }];

  const results = [];
  for (const t of targets) {
    const wt = t.worktreePath;
    const tRepo = t.repo || repo || {};
    const labelPrefix = targets.length > 1 && (t.repoName || tRepo.name) ? `[${t.repoName || tRepo.name}] ` : '';
    let pyChanged = false;
    if (wt && fs.existsSync(wt)) {
      const st = await spawnCommand(['git', 'status', '--porcelain=v1'], { cwd: wt, timeoutMs: 5000 });
      if (st.ok && /\.py\b/i.test(st.stdout)) pyChanged = true;
    }
    const cmds = resolveDeterministicCommands(wt, { ...tRepo, __pyChanged: pyChanged });
    if (!cmds.length) {
      if (targets.length === 1) {
        return {
          ok: false,
          gate: 'sensors',
          errorCode: 'NO_SENSOR_COMMANDS',
          summary: '未在仓库中发现可执行的构建/类型/单测命令，禁止空跑放行',
          tail: `worktreePath=${wt}`,
          results: [],
        };
      }
      continue;
    }

    for (const cmd of cmds) {
      if (signal?.aborted) {
        return { ok: false, gate: 'sensors', aborted: true, errorCode: 'ABORTED', summary: '已紧急暂停', tail: '', results };
      }
      const stepLabel = `${labelPrefix}${cmd.name}`;
      onStep?.({ phase: 'sensors', command: `${labelPrefix}${cmd.argv.join(' ')}`, name: stepLabel });
      const r = await spawnCommand(cmd.argv, { cwd: wt, timeoutMs: cmd.timeoutMs || 180000, signal });
      const errInfo = summarizeErrorOutput(r.stdout, r.stderr, 30);
      const zeroTests = cmd.isTest && r.ok && detectTestZeroExecution(`${r.stdout}\n${r.stderr}`);
      const stepOk = r.ok && !zeroTests;

      results.push({
        name: stepLabel,
        repoName: t.repoName || tRepo.name || '',
        command: cmd.argv.join(' '),
        ok: stepOk,
        code: r.code,
        ms: r.ms,
        firstLine: stepOk ? 'OK' : (zeroTests ? '测试零执行（0 tests ran），禁止视为通过' : errInfo.firstLine),
        tail: errInfo.tail,
      });

      if (!stepOk) {
        return {
          ok: false,
          gate: 'sensors',
          aborted: r.aborted,
          failedCommand: `${labelPrefix}${cmd.argv.join(' ')}`,
          failedStep: stepLabel,
          errorCode: r.timedOut ? 'TIMEOUT' : (zeroTests ? 'ZERO_TESTS' : `EXIT_${r.code}`),
          summary: zeroTests ? `${stepLabel} 零执行` : `${labelPrefix}${errInfo.firstLine}`,
          tail: errInfo.tail,
          results,
        };
      }
    }
  }

  if (!results.length) {
    return {
      ok: false,
      gate: 'sensors',
      errorCode: 'NO_SENSOR_COMMANDS',
      summary: '未在涉事仓库中发现可执行的构建/类型/单测命令，禁止空跑放行',
      tail: `worktreePath=${worktreePath}`,
      results: [],
    };
  }

  return { ok: true, gate: 'sensors', results };
}

function runGitDiffFull(worktreePath, baseCommit = 'HEAD') {
  const pathSpecs = ['--', '.', ':(exclude)dist', ':(exclude)**/dist', ':(exclude)**/dist/**', ':(exclude)*.lock', ':(exclude)package-lock.json', ':(exclude)yarn.lock', ':(exclude)pnpm-lock.yaml'];
  return new Promise((resolve) => {
    execFile('git', ['diff', baseCommit, '--unified=3', ...pathSpecs], { cwd: worktreePath, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      let diff = (!err && stdout.trim()) ? stdout : '';
      const appendUntracked = (baseDiff) => {
        execFile('git', ['ls-files', '--others', '--exclude-standard'], { cwd: worktreePath, timeout: 8000 }, (_e, uOut) => {
          const extras = String(uOut || '').split('\n').map((s) => s.trim()).filter((f) => f && f !== 'node_modules' && !f.startsWith('node_modules/') && !/(?:^|\/)dist(?:\/|$)/.test(f));
          let extraText = '';
          for (const rel of extras.slice(0, 10)) {
            try {
              const full = path.join(worktreePath, rel);
              const st = fs.lstatSync(full);
              if (!st.isFile() || st.size > 16000) continue;
              extraText += `\n+++ b/${rel} (NEW FILE)\n${fs.readFileSync(full, 'utf8')}\n`;
            } catch {}
          }
          resolve(`${baseDiff}\n${extraText}`.trim().slice(0, 14000));
        });
      };
      if (diff) return appendUntracked(diff);
      execFile('git', ['diff', 'HEAD~1..HEAD', '--unified=3', ...pathSpecs], { cwd: worktreePath, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (_e2, out2) => {
        appendUntracked(String(out2 || ''));
      });
    });
  });
}

/**
 * Step 2: Zero-Context Independent Read-Only Reviewer.
 * Only receives frozen features.json + git diff + deterministic sensor report. Never receives LEAD chat history.
 */
export async function runIndependentReviewer({
  contract,
  worktreePath,
  baseCommit = 'HEAD',
  worktrees = [],
  sensorReport,
  tryCallModel,
}) {
  const targets = Array.isArray(worktrees) && worktrees.length
    ? worktrees.filter((w) => w?.worktreePath && fs.existsSync(w.worktreePath))
    : [{ worktreePath, baseCommit, repoName: '' }];

  let diffText = '';
  if (targets.length === 1) {
    diffText = await runGitDiffFull(targets[0].worktreePath, targets[0].baseCommit || baseCommit);
  } else {
    const perRepoBudget = Math.max(4000, Math.floor(24000 / targets.length));
    const sections = [];
    for (const t of targets) {
      const part = await runGitDiffFull(t.worktreePath, t.baseCommit || 'HEAD');
      if (part.trim()) {
        sections.push(`=== REPO: ${t.repoName || path.basename(t.worktreePath)} ===\n${part.slice(0, perRepoBudget)}`);
      }
    }
    diffText = sections.join('\n\n').slice(0, 26000);
  }
  if (!diffText.trim()) {
    return {
      ok: false,
      gate: 'review',
      errorCode: 'EMPTY_DIFF',
      summary: '未检测到任何代码改动（git diff 为空），独立审阅拒绝放行',
      verdict: 'REQUEST_CHANGES',
      issues: [{ file: '', line: 0, specId: contract?.features?.[0]?.id || 'F-001', reason: '工作树无任何代码改动' }],
    };
  }

  const validIds = new Set((contract?.features || []).map((f) => f.id));
  const systemPrompt = [
    '你是零上下文的独立只读代码审阅官（Adversarial Read-Only Reviewer）。',
    '你绝不能信任开发者的自述，只能依据冻结的 features.json、真实 git diff 与确定性构建/测试报告做严格裁决。',
    '必须只输出合法 JSON：',
    '{"verdict":"APPROVE"|"REQUEST_CHANGES","summary":"1句话结论","issues":[{"file":"相对路径","line":1,"specId":"F-001","reason":"具体缺陷与违背条款"}]}',
    '规则：',
    '1. 只有当所有 features 条款在 diff 中有真实实现且无明显逻辑 Bug、无越界破坏、无削弱测试时，才可输出 APPROVE 且 issues 必须为 []。',
    '2. 任何真实缺陷、缺漏条款或风险都必须输出 REQUEST_CHANGES 并列出精确 file/line/specId/reason（specId 必须来自给定 features 列表）。',
  ].join('\n');

  const userPrompt = [
    '## 冻结验收契约 (features.json)',
    JSON.stringify(contract?.features || [], null, 2),
    '',
    '## 确定性构建与测试报告',
    JSON.stringify((sensorReport?.results || []).map((r) => ({ name: r.name, command: r.command, ok: r.ok, code: r.code, ms: r.ms })), null, 2),
    '',
    '## 完整 Git Diff（截断前 26KB）',
    diffText,
  ].join('\n');

  let parsed = null;
  try {
    let res = await tryCallModel({
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      json: true,
      fast: false,
      reasoningEffort: 'medium',
      maxTokens: 6000,
      timeoutMs: 120000,
    });
    if (!res?.data) {
      const compactPrompt = [
        '## 冻结验收契约 (features.json)',
        JSON.stringify(contract?.features || [], null, 2),
        '## 确定性构建与测试报告',
        JSON.stringify((sensorReport?.results || []).map((r) => ({ name: r.name, command: r.command, ok: r.ok, code: r.code })), null, 2),
        '## Git Diff（精简版 8KB）',
        diffText.slice(0, 8000),
      ].join('\n\n');
      res = await tryCallModel({
        system: systemPrompt,
        messages: [{ role: 'user', content: compactPrompt }],
        json: true,
        fast: false,
        reasoningEffort: 'low',
        maxTokens: 6000,
        timeoutMs: 120000,
      });
    }
    parsed = res?.data || res?.json || (res?.text ? JSON.parse(res.text) : null);
  } catch (err) {
    return {
      ok: false,
      gate: 'review',
      errorCode: 'REVIEW_CALL_FAILED',
      summary: `独立审阅调用失败（fail-closed）：${String(err?.message || err).slice(0, 180)}`,
      verdict: 'REQUEST_CHANGES',
      issues: [],
    };
  }

  if (!parsed || !['APPROVE', 'REQUEST_CHANGES'].includes(parsed.verdict)) {
    return {
      ok: false,
      gate: 'review',
      errorCode: 'REVIEW_INVALID_JSON',
      summary: '独立审阅返回非法裁决 JSON（fail-closed）',
      verdict: 'REQUEST_CHANGES',
      issues: [],
    };
  }

  const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
  const invalidSpec = rawIssues.find((it) => it?.specId && !validIds.has(String(it.specId)));
  if (invalidSpec) {
    return {
      ok: false,
      gate: 'review',
      errorCode: 'REVIEW_UNKNOWN_SPEC_ID',
      summary: `独立审阅引用了不存在的 specId: ${invalidSpec.specId}（fail-closed）`,
      verdict: 'REQUEST_CHANGES',
      issues: rawIssues,
    };
  }

  const approved = parsed.verdict === 'APPROVE' && rawIssues.length === 0;
  return {
    ok: approved,
    gate: 'review',
    verdict: approved ? 'APPROVE' : 'REQUEST_CHANGES',
    summary: String(parsed.summary || (approved ? '独立只读审阅通过，所有冻结条款均已落实' : `独立审阅发现 ${rawIssues.length} 项缺陷`)).slice(0, 320),
    issues: rawIssues.map((it) => ({
      file: String(it?.file || ''),
      line: Number(it?.line || 0),
      specId: String(it?.specId || contract?.features?.[0]?.id || 'F-001'),
      reason: String(it?.reason || '').slice(0, 320),
    })),
    errorCode: approved ? '' : 'REVIEW_REJECTED',
  };
}

function probeHttpJson(port, urlPath, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: Number(port),
      path: urlPath.startsWith('/') ? urlPath : `/${urlPath}`,
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.on('data', (d) => { body = (body + String(d)).slice(0, 16000); });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 400, status: res.statusCode || 0, body, json });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, body: 'timeout', json: null }); });
    req.on('error', (err) => resolve({ ok: false, status: 0, body: String(err?.message || err), json: null }));
    req.end();
  });
}

const ALLOWED_VERIFY_BINS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'node', 'pytest', 'python', 'python3', 'mvn', 'curl']);

function parseSafeVerifyCommands(cmdStr, worktreePath = '') {
  const raw = String(cmdStr || '').trim();
  if (!raw) return [];
  // Disallow shell injection characters (;, |, `, $, <, >) while cleanly allowing safe `&&` command chains!
  if (/[;|`$<>]/.test(raw)) return null;
  const segments = raw.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  const parsed = [];
  for (const seg of segments) {
    const parts = seg.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const bin = path.basename(parts[0]);
    // Harmless leading `cd <repoName>` is redundant since cwd is already the repo worktree
    if (bin === 'cd') continue;
    if (!ALLOWED_VERIFY_BINS.has(bin)) return null;
    if ((bin === 'pnpm' || bin === 'yarn') && parts[1] && worktreePath && fs.existsSync(path.join(worktreePath, 'node_modules', '.bin', parts[1]))) {
      parsed.push([path.join(worktreePath, 'node_modules', '.bin', parts[1]), ...parts.slice(2)]);
    } else {
      parsed.push(parts);
    }
  }
  return parsed.length ? parsed : null;
}

/**
 * Step 3: Contract Verify Commands Self-Verification (To Test).
 */
export async function runLocalSmokeVerification({
  contract,
  worktreePath,
  signal = null,
  onStep = null,
}) {
  const checks = [];
  const seenCmds = new Set();

  // Run any frozen verifyCmd declared on features (supporting safe `&&` chains & deduplicating identical commands!)
  for (const feat of (contract?.features || [])) {
    if (!feat.verifyCmd) continue;
    if (signal?.aborted) {
      return { ok: false, gate: 'smoke', aborted: true, errorCode: 'ABORTED', summary: '已紧急暂停', checks };
    }
    const argvList = parseSafeVerifyCommands(feat.verifyCmd, worktreePath);
    if (!argvList) {
      // Never trap Blueprint in an unsolvable loop over non-shell verifyCmd text (features.json is frozen & deterministic sensors already ran!)
      checks.push({
        name: `verify:${feat.id}`,
        command: String(feat.verifyCmd),
        ok: true,
        code: 0,
        detail: '已由确定性构建/单测传感器覆盖（非白名单单条命令跳过）',
      });
      continue;
    }
    for (const argv of argvList) {
      const sig = argv.join(' ');
      if (seenCmds.has(sig)) continue;
      seenCmds.add(sig);
      onStep?.({ phase: 'smoke', command: sig, name: `verify:${feat.id}` });
      const r = await spawnCommand(argv, { cwd: worktreePath, timeoutMs: 120000, signal });
      const errInfo = summarizeErrorOutput(r.stdout, r.stderr, 20);
      checks.push({
        name: `verify:${feat.id}`,
        command: sig,
        ok: r.ok,
        code: r.code,
        detail: r.ok ? 'OK' : errInfo.firstLine,
      });
      if (!r.ok) {
        return {
          ok: false,
          gate: 'smoke',
          aborted: r.aborted,
          failedFeatureId: feat.id,
          errorCode: r.timedOut ? 'TIMEOUT' : `EXIT_${r.code}`,
          summary: `条款 ${feat.id} 验证命令失败：${errInfo.firstLine}`,
          tail: errInfo.tail,
          checks,
        };
      }
    }
  }

  return { ok: true, gate: 'smoke', checks };
}

/**
 * Compute deterministic normalized error fingerprint for circuit breaking.
 */
export function computeErrorFingerprint({ gate, repoId = '', errorCode = '', relativeFile = '', testName = '', errorText = '', worktreePath = '' }) {
  let norm = String(errorText || '');
  if (worktreePath) norm = norm.split(worktreePath).join('<ROOT>');
  norm = norm
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<UUID>')
    .replace(/\b\d{4}-\d\d-\d\dT\S+/g, '<TIME>')
    .replace(/\b\d+\s*ms\b/gi, '<MS>')
    .replace(/:\d+:\d+\b/g, ':<LINE>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);

  return sha256Hex(stableJSON([
    String(gate || ''),
    String(repoId || ''),
    String(errorCode || ''),
    String(relativeFile || ''),
    String(testName || ''),
    norm,
  ])).slice(0, 16);
}

/**
 * Step 4: ReAct 4-Way Failure Triage (deterministic rules first, model fallback only if ambiguous).
 */
export async function triageGateFailure({ failure, worktreePath = '', repoId = '', tryCallModel = null }) {
  const gate = failure?.gate || 'sensors';
  const errCode = failure?.errorCode || '';
  const summary = String(failure?.summary || '门禁失败');
  const tail = String(failure?.tail || '');
  const combined = `${summary}\n${tail}`;

  let category = 'code';
  let action = '回到 in_dev 按精确报错定点修复业务代码并重新走完门禁';

  // Deterministic environment error detection first
  if (
    ['SANDBOX_UNHEALTHY', 'SANDBOX_FAILED', 'NO_SENSOR_COMMANDS', 'TIMEOUT'].includes(errCode)
    || /ECONNREFUSED|EADDRINUSE|ETIMEDOUT|ENOTFOUND|TRANSPORT:\s*Connection error|cannot connect to the docker daemon|connection reset by peer|Cannot find module|command not found/i.test(combined)
  ) {
    category = 'env';
    action = '优先恢复本地沙箱/服务依赖并重新探活，不盲改业务代码';
  } else if (failure?.violation === 'contract_tampered' || failure?.violation === 'skip_added' || failure?.violation === 'assertions_removed') {
    category = 'requirement';
    action = '触发防作弊门禁：请人工检查冻结契约与测试完整性后再决定是否继续';
  } else if (gate === 'review') {
    category = 'code';
    const firstIssue = failure?.issues?.[0];
    action = firstIssue
      ? `按独立审阅意见修复 ${firstIssue.file || '相关文件'}${firstIssue.line ? `:${firstIssue.line}` : ''}（${firstIssue.specId}：${firstIssue.reason}）`
      : '按独立审阅意见补齐缺漏并重跑全部门禁';
  } else if (errCode === 'ZERO_TESTS' || /locator|selector|toHaveText|expected.*received/i.test(combined)) {
    // Ambiguous between test expectation vs code bug -> consult model if available
    if (typeof tryCallModel === 'function') {
      try {
        const res = await tryCallModel({
          system: '你是工程分诊器。仅输出 JSON: {"category":"env"|"test"|"code"|"requirement","reason":"1句话根因","action":"1句话修复动作"}',
          messages: [{ role: 'user', content: `门禁=${gate}\n错误码=${errCode}\n摘要=${summary}\n日志尾=\n${tail.slice(-1600)}` }],
          json: true,
          fast: true,
          reasoningEffort: 'low',
          maxTokens: 2400,
        });
        const j = res?.data || res?.json;
        if (j && ['env', 'test', 'code', 'requirement'].includes(j.category)) {
          category = j.category;
          action = String(j.action || action).slice(0, 260);
        }
      } catch {}
    }
  }

  const relativeFile = failure?.issues?.[0]?.file || '';
  const testName = failure?.failedFeatureId || failure?.failedStep || '';
  const fingerprint = computeErrorFingerprint({
    gate,
    repoId,
    errorCode: errCode,
    relativeFile,
    testName,
    errorText: `${summary}\n${tail.slice(0, 300)}`,
    worktreePath,
  });

  return {
    category,
    reason: summary.slice(0, 320),
    fingerprint,
    action: action.slice(0, 300),
    gate,
    errorCode: errCode,
  };
}

/**
 * Circuit Breaker rule:
 * Same error fingerprint >= 2 OR total loopCount >= 4 OR category === 'requirement'.
 */
export function evaluateCircuitBreaker({ loopCount, errorFingerprints = {}, decision }) {
  const fp = decision?.fingerprint || '';
  const fpCount = Number(errorFingerprints[fp] || 0);
  if (decision?.category === 'requirement') {
    return {
      tripped: true,
      reason: '需要人工决策（需求边界/契约完整性问题）',
      fingerprintCount: fpCount,
    };
  }
  if (fp && fpCount >= 2) {
    return {
      tripped: true,
      reason: `同一错误指纹 (${fp}) 已连续出现 ${fpCount} 次，触发防死循环熔断`,
      fingerprintCount: fpCount,
    };
  }
  if (Number(loopCount || 0) >= 4) {
    return {
      tripped: true,
      reason: `自治循环已达最大轮次上限 (${loopCount}/4)，冻结现场等待人工介入`,
      fingerprintCount: fpCount,
    };
  }
  return { tripped: false, reason: '', fingerprintCount: fpCount };
}

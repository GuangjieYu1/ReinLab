// Shared Budget-Controlled Test-Driven ReAct Repair Agent for ENGR 03 & Benchmark Tier 1/2.
// - Reads API keys strictly in-memory from ~/.config/reinlab/local.env (never env/argv/logs/scorecards).
// - Reserves conservative max call cost BEFORE every model call via budgetController.
// - Operates a real Blueprint loop: CodeGraph localize -> read_file / search_code -> edit_file -> run_test (in isolated Docker) -> self-heal -> Stop Gate verified git diff.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { localizeFilesWithCodeGraph } from './codegraph-engine.mjs';
import { readLocalEnvKeyInMemory, mergeUsageSnapshots, emptyUsageSnapshot } from '../bench/budget.mjs';

const TEST_FILE_EDIT_RE = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?|test_[^/]+\.py)$/i;
const FORBIDDEN_CMD_RE = /\b(?:rm\s+-rf\s+\/|shutdown|reboot|curl\s+|wget\s+|git\s+push|git\s+remote)\b/i;

async function resolveModelEndpoint(modelName = 'opencode-go/deepseek-v4.1-flash') {
  const deepseekKey = readLocalEnvKeyInMemory('DEEPSEEK_API_KEY');
  const reinlabUrl = readLocalEnvKeyInMemory('REINLAB_MODEL_BASE_URL');
  const reinlabKey = readLocalEnvKeyInMemory('REINLAB_MODEL_API_KEY');

  try {
    const probe = await fetch('http://127.0.0.1:3425/v1/models', { signal: AbortSignal.timeout(1500) });
    if (probe.ok) {
      const data = await probe.json();
      const ids = (data?.data || []).map((m) => m.id);
      const picked = ids.find((id) => id === modelName)
        || ids.find((id) => /opencode-go\/deepseek-v4\.1-flash/i.test(id))
        || ids.find((id) => /deepseek/i.test(id));
      if (picked) {
        return {
          url: 'http://127.0.0.1:3425/v1/chat/completions',
          apiKey: '',
          apiModel: picked,
          isLocalGateway: true,
        };
      }
    }
  } catch {}

  if (deepseekKey) {
    return {
      url: 'https://api.deepseek.com/v1/chat/completions',
      apiKey: deepseekKey,
      apiModel: modelName === 'deepseek-chat' ? 'deepseek-flash' : (modelName || 'deepseek-flash'),
      isLocalGateway: false,
    };
  }
  if (reinlabUrl && reinlabKey) {
    return {
      url: `${reinlabUrl.replace(/\/+$/, '')}/chat/completions`,
      apiKey: reinlabKey,
      apiModel: modelName || 'deepseek-v4.1-flash',
      isLocalGateway: false,
    };
  }
  return null;
}

function extractJsonObject(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cand = fenced ? fenced[1].trim() : s;
  try { return JSON.parse(cand); } catch {}
  const a = cand.indexOf('{');
  const b = cand.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(cand.slice(a, b + 1)); } catch {}
  }
  return null;
}

function safeRelPath(rel) {
  const clean = String(rel || '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.includes('..') || clean.startsWith('.git/')) return '';
  return clean;
}

function readNumberedLines(worktreePath, rel, startLine = 1, endLine = 200) {
  const clean = safeRelPath(rel);
  if (!clean) return { ok: false, output: 'Invalid file path' };
  const abs = path.join(worktreePath, clean);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return { ok: false, output: `File not found: ${clean}` };
  }
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  const s = Math.max(1, Number(startLine) || 1);
  const e = Math.min(lines.length, Math.max(s, Math.min(Number(endLine) || (s + 180), s + 240)));
  const slice = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n');
  return {
    ok: true,
    output: `FILE ${clean} (lines ${s}-${e} of ${lines.length}):\n${slice.slice(0, 12000)}`,
  };
}

function searchCode(worktreePath, query, pathHint = '') {
  const q = String(query || '').trim();
  if (!q || q.length < 2) return { ok: false, output: 'Query too short' };
  const args = ['grep', '-n', '-I', '-F', '--max-count', '4', q];
  const cleanPath = safeRelPath(pathHint);
  if (cleanPath) args.push('--', cleanPath);
  try {
    const out = execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024 });
    const lines = out.split(/\r?\n/).filter(Boolean).slice(0, 40);
    return { ok: true, output: lines.length ? lines.join('\n').slice(0, 6000) : 'No matches found.' };
  } catch (err) {
    if (err.status === 1) return { ok: true, output: 'No matches found.' };
    return { ok: false, output: `grep error: ${String(err.stderr || err.message).slice(0, 200)}` };
  }
}

function applySingleEdit(worktreePath, { file, search, replace }) {
  const clean = safeRelPath(file);
  if (!clean) return { ok: false, output: `Invalid file path: ${file}` };
  if (TEST_FILE_EDIT_RE.test(clean)) {
    return { ok: false, output: `Refused: editing test file ${clean} is forbidden; edit production source code only.` };
  }
  const abs = path.join(worktreePath, clean);
  if (!fs.existsSync(abs)) return { ok: false, output: `File not found: ${clean}` };
  const orig = fs.readFileSync(abs, 'utf8');
  const s = String(search ?? '');
  const r = String(replace ?? '');
  if (!s) return { ok: false, output: 'Empty search block' };
  const firstIdx = orig.indexOf(s);
  if (firstIdx < 0) return { ok: false, output: `Search block not found verbatim in ${clean}. Re-read the exact lines with read_file first.` };
  const secondIdx = orig.indexOf(s, firstIdx + 1);
  if (secondIdx >= 0) return { ok: false, output: `Search block matched multiple locations in ${clean}. Include 2-3 more surrounding lines to make it unique.` };
  const updated = orig.slice(0, firstIdx) + r + orig.slice(firstIdx + s.length);
  if (updated === orig) return { ok: false, output: `No-op edit on ${clean}` };
  fs.writeFileSync(abs, updated, 'utf8');

  // Immediate syntax sanity check
  if (clean.endsWith('.py')) {
    try {
      execFileSync('python3', ['-m', 'py_compile', abs], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
    } catch (e) {
      fs.writeFileSync(abs, orig, 'utf8');
      return { ok: false, output: `SyntaxError (reverted ${clean}): ${String(e.stderr || e.message).slice(0, 300)}` };
    }
  }
  return { ok: true, file: clean, output: `Applied surgical edit to ${clean} and passed syntax check.` };
}

function getModifiedFiles(worktreePath) {
  try {
    return execFileSync('git', ['diff', '--name-only'], { cwd: worktreePath, encoding: 'utf8' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function getGitDiff(worktreePath) {
  try {
    return execFileSync('git', ['diff'], { cwd: worktreePath, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  } catch {
    return '';
  }
}

/**
 * Run a real test-driven ReAct self-healing repair loop on an isolated git worktree.
 */
export async function runRepairAgent({
  worktreePath,
  issueText,
  repoName = '',
  variant = 'engr',
  model = 'opencode-go/deepseek-v4.1-flash',
  budget,
  testRunner = null,
  maxTurns = 10,
} = {}) {
  const endpoint = await resolveModelEndpoint(model);
  if (!endpoint) {
    return {
      ok: false,
      status: 'infra_error',
      reason: 'MODEL_KEY_MISSING: 未在 ~/.config/reinlab/local.env 找到可用模型密钥',
      patch: '',
      topFiles: [],
      changedFiles: [],
      usage: emptyUsageSnapshot(),
      attempts: 0,
    };
  }

  // 1. CodeGraph (or lexical baseline) localization
  const loc = localizeFilesWithCodeGraph({
    repoPath: worktreePath,
    issueText,
    variant,
    topK: 10,
    includeTests: false,
  });
  const topFiles = loc.topFiles;
  const candidateSummary = loc.ranked.slice(0, 8).map((r, i) => {
    const depPart = variant === 'engr'
      ? ` | out=[${r.outDeps.slice(0, 4).join(', ')}] in=[${r.inDeps.slice(0, 3).join(', ')}]`
      : '';
    return `${i + 1}. ${r.file} (score=${r.score}${depPart})`;
  }).join('\n');

  const hasTestRunner = Boolean(testRunner && typeof testRunner.run === 'function');

  const systemPrompt = `You are a principal software engineer solving a real GitHub issue in ${repoName || 'an open-source repository'}.
Work methodically like a top human engineer: inspect code -> reproduce the bug with a test -> edit production code -> re-run reproduction AND existing repo tests -> finish only when verified!

On EACH turn, return ONLY one strict JSON object choosing ONE action:
1) {"action":"search_code","query":"exact substring or symbol","pathHint":"optional subdir or file","thought":"why"}
2) {"action":"read_file","file":"relative/path.py","startLine":1,"endLine":180,"thought":"why"}
3) {"action":"edit_file","file":"relative/path.py","search":"exact verbatim lines","replace":"exact replacement lines","thought":"why"}
${hasTestRunner ? '4) {"action":"run_test","command":"python -c \\"...\\" OR pytest path/to/test_file.py -q","thought":"reproduce bug or verify fix"}\n' : ''}5) {"action":"finish","rootCause":"1-2 sentence verified root cause","thought":"summary"}

Critical Engineering Rules:
- NEVER guess file contents or class inheritance (e.g. if a class inherits from a mixin/base class in another module, READ that base class file before editing!).
- NEVER edit test files; edit production source code only.
- ${hasTestRunner ? 'Before calling "finish", you MUST run a real reproduction command AND relevant existing pytest suite AFTER your latest edit and confirm they exit 0!' : 'Ensure your edit is minimal, exact, and syntactically valid.'}
- Output ONLY strict JSON (no markdown fences, no extra prose).`;

  const messages = [
    {
      role: 'user',
      content: [
        `## Issue Description\n${String(issueText || '').slice(0, 7000)}`,
        `\n## Initial Code Localization (${variant === 'engr' ? 'ENGR CodeGraph 2-hop ranked' : 'Lexical baseline'})\n${candidateSummary}`,
        '\nStart by reading the most relevant file(s) or searching for the exact class/function mentioned in the issue.',
      ].join('\n'),
    },
  ];

  const usages = [];
  const errorCounts = new Map();
  let lastEditTurn = 0;
  let lastPassingTestTurn = 0;
  let totalTestsRun = 0;
  let attempts = 0;
  let rootCause = '';

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    attempts = turn;
    const estChars = systemPrompt.length + messages.reduce((s, m) => s + String(m.content || '').length, 0);
    const maxOutputTokens = 3200;
    const resv = budget.reserve({ estInputChars: estChars, maxOutputTokens });
    if (!resv.ok) {
      // If we already have a verified passing diff, return it instead of discarding good work!
      const existingPatch = getGitDiff(worktreePath);
      if (existingPatch.trim() && (!hasTestRunner || lastPassingTestTurn >= lastEditTurn)) {
        return {
          ok: true,
          status: 'patched',
          rootCause: rootCause || 'Budget reached after verified passing fix',
          patch: existingPatch,
          topFiles,
          changedFiles: getModifiedFiles(worktreePath),
          usage: mergeUsageSnapshots(usages),
          attempts,
        };
      }
      return {
        ok: false,
        status: 'budget_exhausted',
        reason: resv.reason,
        patch: existingPatch,
        topFiles,
        changedFiles: getModifiedFiles(worktreePath),
        usage: mergeUsageSnapshots(usages),
        attempts,
      };
    }

    let actionObj = null;
    try {
      const reqHeaders = { 'Content-Type': 'application/json' };
      if (endpoint.apiKey) reqHeaders.Authorization = `Bearer ${endpoint.apiKey}`;
      const bodyObj = {
        model: endpoint.apiModel,
        temperature: 0.15,
        max_tokens: endpoint.isLocalGateway ? Math.max(maxOutputTokens, 5000) : maxOutputTokens,
        stream: false,
        messages: [{ role: 'system', content: systemPrompt }, ...messages],
      };
      if (endpoint.isLocalGateway) bodyObj.reasoning_effort = 'high';
      else bodyObj.response_format = { type: 'json_object' };

      const resp = await fetch(endpoint.url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(120000),
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        usages.push(budget.settle(resv, { aborted: true }));
        messages.push({ role: 'user', content: `Upstream HTTP ${resp.status}. Please retry with a concise JSON action.` });
        continue;
      }
      const payload = JSON.parse(rawText);
      usages.push(budget.settle(resv, { usage: payload?.usage || null }));
      const content = String(payload?.choices?.[0]?.message?.content || '');
      actionObj = extractJsonObject(content);
      messages.push({ role: 'assistant', content: content.slice(0, 4000) });
      if (!actionObj || !actionObj.action) {
        messages.push({ role: 'user', content: 'Invalid response: you MUST return a single strict JSON object with "action".' });
        continue;
      }
    } catch (err) {
      usages.push(budget.settle(resv, { aborted: true }));
      messages.push({ role: 'user', content: `Call error: ${String(err?.message || err).slice(0, 180)}. Continue.` });
      continue;
    }

    const act = String(actionObj.action);
    let toolOutput = '';

    if (act === 'search_code') {
      const res = searchCode(worktreePath, actionObj.query, actionObj.pathHint);
      toolOutput = `[search_code "${actionObj.query}"]\n${res.output}`;
    } else if (act === 'read_file') {
      const res = readNumberedLines(worktreePath, actionObj.file, actionObj.startLine, actionObj.endLine);
      toolOutput = `[read_file ${actionObj.file}]\n${res.output}`;
    } else if (act === 'edit_file') {
      const res = applySingleEdit(worktreePath, actionObj);
      if (res.ok) {
        lastEditTurn = turn;
        toolOutput = `[edit_file OK] ${res.output}\nCurrent modified files: ${getModifiedFiles(worktreePath).join(', ')}. Now run_test to verify!`;
      } else {
        const fp = `edit:${actionObj.file}:${res.output.slice(0, 50)}`;
        const cnt = (errorCounts.get(fp) || 0) + 1;
        errorCounts.set(fp, cnt);
        toolOutput = `[edit_file FAILED] ${res.output}${cnt >= 2 ? '\nCIRCUIT BREAKER: Same edit failed twice — call read_file on exact target lines before editing again.' : ''}`;
      }
    } else if (act === 'run_test' && hasTestRunner) {
      const cmd = String(actionObj.command || '').trim();
      if (!cmd || FORBIDDEN_CMD_RE.test(cmd)) {
        toolOutput = '[run_test REFUSED] Command is empty or contains forbidden operation.';
      } else {
        totalTestsRun += 1;
        const modFiles = getModifiedFiles(worktreePath);
        const tr = await testRunner.run(cmd, { modifiedFiles: modFiles });
        if (tr.ok) {
          lastPassingTestTurn = turn;
          toolOutput = `[run_test PASSED exit=0 (${tr.durationMs}ms)]\n${tr.output.slice(0, 4500)}`;
        } else {
          const fp = `test:${tr.exitCode}:${tr.output.slice(-120)}`;
          const cnt = (errorCounts.get(fp) || 0) + 1;
          errorCounts.set(fp, cnt);
          toolOutput = `[run_test FAILED exit=${tr.exitCode} (${tr.durationMs}ms)]\n${tr.output.slice(-4500)}${cnt >= 2 ? '\nCIRCUIT BREAKER: Same test failure repeated twice — re-read the root cause & inherited/called modules instead of repeating the same fix.' : ''}`;
        }
      }
    } else if (act === 'finish') {
      const patch = getGitDiff(worktreePath);
      if (!patch.trim()) {
        toolOutput = '[STOP GATE REJECTED] git diff is empty! You must apply a real surgical fix via edit_file before calling finish.';
      } else if (hasTestRunner && (totalTestsRun === 0 || lastPassingTestTurn < lastEditTurn)) {
        toolOutput = '[STOP GATE REJECTED] You edited code but have NOT run a passing test via run_test AFTER your latest edit! Run your reproduction script and relevant pytest tests first.';
      } else {
        rootCause = String(actionObj.rootCause || '').slice(0, 260);
        return {
          ok: true,
          status: 'patched',
          rootCause,
          patch,
          topFiles,
          changedFiles: getModifiedFiles(worktreePath),
          usage: mergeUsageSnapshots(usages),
          attempts,
        };
      }
    } else {
      toolOutput = `Unknown action "${act}". Use search_code, read_file, edit_file, run_test, or finish.`;
    }

    const remaining = maxTurns - turn;
    if (remaining <= 2 && lastEditTurn === 0) {
      toolOutput += `\n[BUDGET NOTICE] Only ${remaining} turns left — localize the exact lines and apply your fix + test now.`;
    }
    messages.push({ role: 'user', content: toolOutput });
  }

  // Fallback on maxTurns: if a non-empty syntactically valid diff exists, return it for official grading
  const finalPatch = getGitDiff(worktreePath);
  if (finalPatch.trim()) {
    return {
      ok: true,
      status: 'patched',
      rootCause: rootCause || 'Reached max turns with candidate patch',
      patch: finalPatch,
      topFiles,
      changedFiles: getModifiedFiles(worktreePath),
      usage: mergeUsageSnapshots(usages),
      attempts,
    };
  }

  return {
    ok: false,
    status: 'patch_failed',
    reason: 'Unable to generate valid patch within maxTurns',
    patch: '',
    topFiles,
    changedFiles: [],
    usage: mergeUsageSnapshots(usages),
    attempts,
  };
}

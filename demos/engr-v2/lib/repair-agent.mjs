// ENGR Repair Harness v2 — SOTA Native Function-Calling + CodeGraph + Test-Driven Self-Healing + Independent Adversarial Reviewer.
// Designed to extract maximum capability from DeepSeek V4.1 Flash (high) while keeping strict budget caps,
// static prefix caching, zero secret leakage, and zero access to hidden oracle/test_patch files.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { localizeFilesWithCodeGraph, findRelatedExistingTests, findImpactSiblings } from './codegraph-engine.mjs';
import { readLocalEnvKeyInMemory, mergeUsageSnapshots, emptyUsageSnapshot } from '../bench/budget.mjs';

const TEST_FILE_EDIT_RE = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:_test\.go|\.test\.[jt]sx?|\.spec\.[jt]sx?|test_[^/]+\.py)$/i;
const FORBIDDEN_CMD_RE = /(?:rm\s+-rf\s+\/|\bshutdown\b|\breboot\b|\bcurl\b|\bwget\b|\burllib\b|\bhttp\.client\b|api\.github\.com|raw\.githubusercontent\.com|pypi\.org|files\.pythonhosted\.org|\bgit\s+(?:push|remote|fetch|pull|clone|fsck|reflog)\b|\bgit\s+log\b[^\n]*--all|\bpip\s+install\b|\.\.\/\.\.)/i;
const SLOW_POLL_CMD_RE = /(?:\bsleep\s+(?:[5-9]|[1-9]\d+)\b|\bsetsid\b)/i;
const EXISTING_TEST_CMD_RE = /(?:\bpytest\b|\bruntests\.py\b|\bunittest\b|\bgo\s+test\b|\bjest\b|\bvitest\b|\bmocha\b|\bnpm\s+test\b|\bpnpm\s+test\b|\byarn\s+test\b|\bmake\s+test\b|\bmvn\s+test\b|\bgradle\s+test\b|\bcargo\s+test\b)/i;

// Static OpenAI-compatible tool definitions (kept 100% immutable across turns for KV prefix caching!)
const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: 'List repository files matching a substring or path fragment (uses git ls-files). Useful for discovering modules, base classes, and existing test files.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Case-insensitive substring to match against relative paths (e.g. "separable", "test_compiler", "_base.py").' },
          dir: { type: 'string', description: 'Optional subdirectory prefix to restrict search (e.g. "django/db/models/sql").' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search code across the repository with git grep. Supports literal or regex search. Returns file:line:content matches.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search string or regex pattern.' },
          path_hint: { type: 'string', description: 'Optional relative file or directory path to scope search.' },
          regex: { type: 'boolean', description: 'If true, interpret query as extended regex (-E); default false (literal -F).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read exact line-numbered content from any file in the repository (production or existing tests). Up to 350 lines per call.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Relative path from repository root.' },
          start_line: { type: 'integer', description: '1-indexed start line (default 1).' },
          end_line: { type: 'integer', description: '1-indexed end line inclusive (max start_line + 349).' },
        },
        required: ['file'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Apply a surgical verbatim search-and-replace edit to a production source file. Immediately verifies syntax; reverts automatically on syntax error.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Relative path to production source file (do NOT edit test files).' },
          search: { type: 'string', description: 'Exact verbatim multi-line block currently in the file (include enough context to be unique).' },
          replace: { type: 'string', description: 'Exact replacement code.' },
        },
        required: ['file', 'search', 'replace'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_file',
      description: 'Create a NEW production source file (fails if file already exists; do NOT create test files). Stages intent-to-add so git_diff includes it.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Relative path for the new production source file.' },
          content: { type: 'string', description: 'Full file content.' },
        },
        required: ['file', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'revert_file',
      description: 'Revert all local edits to a single file back to base commit via git checkout.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Relative path to revert.' },
        },
        required: ['file'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_shell',
      description: 'Execute a command inside the isolated test environment (with your live edits synced). Use this to reproduce the bug and run tests (`pytest`, `python -c`, `go test`, `npx jest`/`vitest`, `tsc`, etc.).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute (e.g. "python -c \\"...\\"" or "pytest path/to/test.py -q").' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Inspect the full unified git diff of your current changes across the repository.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: 'Submit your verified patch. Only call AFTER you have reproduced the bug, applied a clean minimal production fix, verified the reproduction passes, AND run the relevant existing test suite with exit code 0.',
      parameters: {
        type: 'object',
        properties: {
          root_cause: { type: 'string', description: 'Concise 1-3 sentence explanation of the root cause and fix.' },
          verification_summary: { type: 'string', description: 'Summary of reproduction & test suite commands that passed after your final edit.' },
        },
        required: ['root_cause', 'verification_summary'],
      },
    },
  },
];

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

function safeRelPath(rel) {
  const clean = String(rel || '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.includes('..') || clean.startsWith('.git/')) return '';
  return clean;
}

function toolFindFiles(worktreePath, { pattern = '', dir = '' } = {}) {
  const pat = String(pattern || '').toLowerCase().trim();
  const cleanDir = safeRelPath(dir);
  try {
    const args = cleanDir ? ['ls-files', '--', cleanDir] : ['ls-files'];
    const out = execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    const all = out.split(/\r?\n/).filter(Boolean);
    const hits = pat ? all.filter((f) => f.toLowerCase().includes(pat)) : all;
    return hits.length
      ? `Found ${hits.length} files (showing up to 60):\n${hits.slice(0, 60).join('\n')}`
      : `No files matching "${pattern}"${cleanDir ? ` under ${cleanDir}` : ''}.`;
  } catch (err) {
    return `find_files error: ${String(err?.message || err).slice(0, 200)}`;
  }
}

function toolSearchCode(worktreePath, { query = '', path_hint = '', regex = false } = {}) {
  const q = String(query || '').trim();
  if (!q || q.length < 2) return 'Query too short (min 2 chars).';
  const args = ['grep', '-n', '-I', regex ? '-E' : '-F', '--max-count', '5', q];
  const cleanPath = safeRelPath(path_hint);
  if (cleanPath) args.push('--', cleanPath);
  try {
    const out = execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8', timeout: 12000, maxBuffer: 4 * 1024 * 1024 });
    const lines = out.split(/\r?\n/).filter(Boolean).slice(0, 60);
    return lines.length ? lines.join('\n').slice(0, 9000) : 'No matches found.';
  } catch (err) {
    if (err.status === 1) return 'No matches found.';
    return `search_code error: ${String(err.stderr || err.message).slice(0, 220)}`;
  }
}

function toolReadFile(worktreePath, { file = '', start_line = 1, end_line } = {}) {
  const clean = safeRelPath(file);
  if (!clean) return 'Invalid file path.';
  const abs = path.join(worktreePath, clean);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return `File not found: ${clean}`;
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  const s = Math.max(1, Number(start_line) || 1);
  const e = Math.min(lines.length, Math.max(s, Math.min(Number(end_line) || (s + 249), s + 349)));
  const body = lines.slice(s - 1, e).map((l, i) => `${s + i}: ${l}`).join('\n');
  return `FILE ${clean} (lines ${s}-${e} of ${lines.length}):\n${body.slice(0, 18000)}`;
}

function toolEditFile(worktreePath, { file = '', search = '', replace = '' } = {}) {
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
  if (!s) return { ok: false, output: 'Empty search block.' };
  const firstIdx = orig.indexOf(s);
  if (firstIdx < 0) {
    return { ok: false, output: `Search block not found verbatim in ${clean}. Call read_file on the target lines and copy exact indentation/whitespace.` };
  }
  if (orig.indexOf(s, firstIdx + 1) >= 0) {
    return { ok: false, output: `Search block matched multiple locations in ${clean}. Include 2-3 more surrounding lines to make it unique.` };
  }
  const updated = orig.slice(0, firstIdx) + r + orig.slice(firstIdx + s.length);
  if (updated === orig) return { ok: false, output: `No-op edit on ${clean}.` };
  fs.writeFileSync(abs, updated, 'utf8');

  if (clean.endsWith('.py')) {
    try {
      execFileSync('python3', ['-m', 'py_compile', abs], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
    } catch (e) {
      fs.writeFileSync(abs, orig, 'utf8');
      return { ok: false, output: `SyntaxError (reverted ${clean}): ${String(e.stderr || e.message).slice(0, 350)}` };
    }
  } else if (clean.endsWith('.js') || clean.endsWith('.mjs')) {
    try {
      execFileSync('node', ['--check', abs], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
    } catch (e) {
      fs.writeFileSync(abs, orig, 'utf8');
      return { ok: false, output: `SyntaxError (reverted ${clean}): ${String(e.stderr || e.message).slice(0, 350)}` };
    }
  }
  return { ok: true, file: clean, output: `Applied edit to ${clean} (syntax verified).` };
}

function toolCreateFile(worktreePath, { file = '', content = '' } = {}) {
  const clean = safeRelPath(file);
  if (!clean) return { ok: false, output: `Invalid file path: ${file}` };
  if (TEST_FILE_EDIT_RE.test(clean)) {
    return { ok: false, output: `Refused: creating test file ${clean} is forbidden; create production source code only.` };
  }
  const abs = path.join(worktreePath, clean);
  if (fs.existsSync(abs)) {
    return { ok: false, output: `File already exists: ${clean}. Use edit_file instead.` };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, String(content ?? ''), 'utf8');
  if (clean.endsWith('.py')) {
    try {
      execFileSync('python3', ['-m', 'py_compile', abs], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
    } catch (e) {
      fs.rmSync(abs, { force: true });
      return { ok: false, output: `SyntaxError (removed ${clean}): ${String(e.stderr || e.message).slice(0, 350)}` };
    }
  }
  try {
    execFileSync('git', ['add', '-N', '--', clean], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
  } catch {}
  return { ok: true, file: clean, output: `Created ${clean} and tracked via git add -N.` };
}

function toolRevertFile(worktreePath, { file = '' } = {}) {
  const clean = safeRelPath(file);
  if (!clean) return 'Invalid file path.';
  try {
    execFileSync('git', ['checkout', '--', clean], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
    return `Reverted ${clean} to base commit.`;
  } catch {
    try {
      execFileSync('git', ['reset', '--', clean], { cwd: worktreePath, stdio: 'pipe', timeout: 10000 });
      fs.rmSync(path.join(worktreePath, clean), { force: true });
      return `Removed newly created file ${clean}.`;
    } catch (err) {
      return `revert_file error: ${String(err?.message || err).slice(0, 180)}`;
    }
  }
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

async function callChatCompletion({ endpoint, messages, tools = null, budget, maxOutputTokens = 4096, reasoningEffort = 'high' }) {
  const estChars = messages.reduce((s, m) => s + String(m.content || '').length + JSON.stringify(m.tool_calls || '').length, 0) + (tools ? 3200 : 0);
  const resv = budget.reserve({ estInputChars: estChars, maxOutputTokens });
  if (!resv.ok) {
    return { ok: false, budgetExhausted: true, reason: resv.reason, usage: emptyUsageSnapshot() };
  }

  const reqHeaders = { 'Content-Type': 'application/json' };
  if (endpoint.apiKey) reqHeaders.Authorization = `Bearer ${endpoint.apiKey}`;
  const bodyObj = {
    model: endpoint.apiModel,
    temperature: 0.1,
    max_tokens: endpoint.isLocalGateway ? Math.max(maxOutputTokens, 6000) : maxOutputTokens,
    stream: false,
    messages,
  };
  if (tools && tools.length) {
    bodyObj.tools = tools;
    bodyObj.tool_choice = 'auto';
  }
  if (endpoint.isLocalGateway && reasoningEffort && reasoningEffort !== 'none') {
    bodyObj.reasoning_effort = reasoningEffort;
  }

  try {
    const resp = await fetch(endpoint.url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(150000),
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      const u = budget.settle(resv, { aborted: true });
      const fatalAuthOrBalance = resp.status === 401 || resp.status === 402 || /insufficient_balance/i.test(rawText);
      return { ok: false, fatal: fatalAuthOrBalance, reason: `HTTP ${resp.status}: ${rawText.slice(0, 260)}`, usage: u };
    }
    const payload = JSON.parse(rawText);
    const u = budget.settle(resv, { usage: payload?.usage || null });
    const msg = payload?.choices?.[0]?.message || {};
    return { ok: true, message: msg, finishReason: payload?.choices?.[0]?.finish_reason || '', usage: u };
  } catch (err) {
    const u = budget.settle(resv, { aborted: true });
    return { ok: false, reason: String(err?.message || err).slice(0, 220), usage: u };
  }
}

/**
 * Independent Read-Only Adversarial Reviewer (fresh zero-context check before accepting finish).
 * General-purpose v2.2: inspects Issue + Git Diff + CodeGraph 1-hop impact/sibling files + existing test contracts.
 */
async function runIndependentAdversarialReview({
  endpoint,
  budget,
  repoName,
  issueText,
  diff,
  verificationSummary,
  lastTestOutput,
  impactSiblings = [],
  relatedTestExcerpt = '',
}) {
  const sys = `You are an independent, strict, read-only adversarial code reviewer for ${repoName}.
Inspect the Issue Description, the proposed git diff, the CodeGraph 1-hop impact/sibling modules, existing test contract excerpts, and the verification output.
Output ONLY a strict JSON object:
{"verdict":"APPROVE|REQUEST_CHANGES","issues":["concrete bug, missed sibling/caller file, violated existing test contract, or missing edge case"]}
Be rigorous:
1. Check whether any untouched sibling/caller/callee file listed in the CodeGraph impact map MUST also be updated to keep the codebase consistent.
2. Check whether the diff violates any existing API, formatting, serialization, or assertion contract shown in the existing test excerpt.
3. APPROVE only if the diff cleanly fixes the root cause across ALL affected files without regressions or incomplete workarounds.`;

  const impactBlock = impactSiblings.length
    ? `\n## CodeGraph Untouched 1-Hop Impact / Sibling Modules\n${impactSiblings.map((s) => `- ${s.file} [${s.relations.join(',')}] symbols=[${s.symbols.join(', ')}]`).join('\n')}`
    : '';
  const testBlock = relatedTestExcerpt
    ? `\n## Existing Repository Test Contract Excerpt\n${relatedTestExcerpt.slice(0, 2600)}`
    : '';

  const user = [
    `## Issue\n${String(issueText || '').slice(0, 5000)}`,
    `\n## Proposed Git Diff\n${String(diff || '').slice(0, 10000)}`,
    impactBlock,
    testBlock,
    `\n## Verification Summary\n${String(verificationSummary || '').slice(0, 1200)}`,
    `\n## Last Test Output\n${String(lastTestOutput || '').slice(0, 2500)}`,
  ].join('\n');

  const res = await callChatCompletion({
    endpoint,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    tools: null,
    budget,
    maxOutputTokens: 1500,
  });
  if (!res.ok) return { verdict: 'APPROVE', issues: [], usage: res.usage };
  const txt = String(res.message?.content || '').trim();
  let parsed = null;
  try {
    const m = txt.match(/\{[\s\S]*\}/);
    if (m) parsed = JSON.parse(m[0]);
  } catch {}
  return {
    verdict: parsed?.verdict === 'REQUEST_CHANGES' ? 'REQUEST_CHANGES' : 'APPROVE',
    issues: Array.isArray(parsed?.issues) ? parsed.issues.map(String).slice(0, 5) : [],
    usage: res.usage,
  };
}

/**
 * Run ENGR Repair Harness v2 on an isolated git worktree.
 */
export async function runRepairAgent({
  worktreePath,
  issueText,
  repoName = '',
  variant = 'engr',
  model = 'opencode-go/deepseek-v4.1-flash',
  reasoningEffort = 'high',
  budget,
  testRunner = null,
  maxTurns = 40,
  tracePath = '',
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

  const writeTrace = (obj) => {
    if (!tracePath) return;
    try { fs.appendFileSync(tracePath, `${JSON.stringify({ at: new Date().toISOString(), ...obj })}\n`, 'utf8'); } catch {}
  };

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

  // Static system prompt (never mutated -> maximizes KV prefix cache hits!)
  const systemPrompt = `You are a world-class staff software engineer solving a real GitHub issue in ${repoName || 'an open-source repository'}.
You have full engineering tools (find_files, search_code, read_file, edit_file, revert_file, run_shell, git_diff, finish) and may invoke MULTIPLE read/search tools in parallel per turn to investigate quickly.

Follow this disciplined engineering workflow:
1. **Reproduce First**: Immediately use \`run_shell\` (e.g. \`python -c "..."\`, \`go test ./pkg/...\`, or \`npx jest ...\`) to observe the EXACT failure, traceback, or wrong behavior in the live runtime!
2. **Trace the True Root Cause**: Use \`search_code\`, \`find_files\`, and \`read_file\` (batched in parallel) to trace the full call chain, inherited base classes/mixins, and related modules. Never guess — read the exact code. Also inspect existing test files in the repo to understand conventions and edge cases.
3. **Minimal, Complete Fix**: Edit or create ONLY production source files via \`edit_file\` / \`create_file\`. Handle all related cases cleanly without breaking backward compatibility.
4. **Verify Thoroughly & Fast**: After your final edit, use \`run_shell\` with **targeted single-test / single-package invocations** first (e.g. \`pytest path/test.py::TestCls::test_fn -q\`, \`go test ./pkg/... -run TestName\`, \`npx jest file -t name\`) for fast feedback — NEVER run slow background \`sleep\` polling loops! Confirm BOTH:
   - Your reproduction & edge cases pass completely;
   - The **existing repository test file(s)** covering your modified modules pass with 0 regressions!
5. **Review & Submit Promptly**: As soon as your reproduction script AND relevant existing test suite both pass with exit code 0 after your final edit, call \`git_diff\` to verify the patch is clean and minimal, then call \`finish\` immediately — do NOT waste extra turns re-running identical checks.
6. **Air-Gapped Integrity & Focus**: The test environment is strictly offline (--network none) with truncated git history. NEVER waste turns probing git history (\`git log\`/\`fsck\`/\`reflog\`), parent directories, or network endpoints — focus 100% on reading the relevant code, reproducing the bug, applying your surgical fix, and verifying with local tests.`;

  const messages = [
    {
      role: 'system',
      content: systemPrompt,
    },
    {
      role: 'user',
      content: [
        `## Repository: ${repoName}`,
        `## Issue Description\n${String(issueText || '').slice(0, 9000)}`,
        `\n## Initial Code Localization (${variant === 'engr' ? 'ENGR CodeGraph 2-hop ranked' : 'Lexical baseline'})\n${candidateSummary}`,
        hasTestRunner
          ? '\nLive isolated test environment is ready via `run_shell`. Start by reproducing the issue AND reading the top relevant files in parallel!'
          : '\nNo live test container is available for this task; rely on deep code inspection (`search_code` + `read_file`) to produce a rock-solid, syntactically verified patch.',
      ].join('\n'),
    },
  ];

  const usages = [];
  const errorCounts = new Map();
  let lastEditTurn = 0;
  let lastPassingTestTurn = 0;
  let lastPassingRepoSuiteTurn = 0;
  let repoSuiteNudges = 0;
  let totalTestsRun = 0;
  let lastTestOutput = '';
  let reviewBounces = 0;
  let attempts = 0;
  let rootCause = '';

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    attempts = turn;
    const callRes = await callChatCompletion({
      endpoint,
      messages,
      tools: TOOL_DEFINITIONS,
      budget,
      maxOutputTokens: 4096,
      reasoningEffort,
    });
    usages.push(callRes.usage);

    if (callRes.budgetExhausted) {
      writeTrace({ turn, event: 'budget_exhausted', reason: callRes.reason });
      const existingPatch = getGitDiff(worktreePath);
      if (existingPatch.trim()) {
        return {
          ok: true,
          status: 'patched',
          rootCause: rootCause || 'Budget cap reached with candidate patch',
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
        reason: callRes.reason,
        patch: '',
        topFiles,
        changedFiles: [],
        usage: mergeUsageSnapshots(usages),
        attempts,
      };
    }

    if (!callRes.ok) {
      writeTrace({ turn, event: 'api_error', reason: callRes.reason, fatal: Boolean(callRes.fatal) });
      if (callRes.fatal) {
        return {
          ok: false,
          status: 'infra_error',
          reason: callRes.reason,
          patch: getGitDiff(worktreePath),
          topFiles,
          changedFiles: getModifiedFiles(worktreePath),
          usage: mergeUsageSnapshots(usages),
          attempts,
        };
      }
      messages.push({ role: 'user', content: `Transient API error (${callRes.reason}). Please continue.` });
      continue;
    }

    const assistantMsg = callRes.message;
    const toolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];

    // Preserve assistant message faithfully for OpenAI tool-call protocol
    messages.push({
      role: 'assistant',
      content: assistantMsg.content ?? null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    });

    if (!toolCalls.length) {
      writeTrace({ turn, event: 'text_only', contentPreview: String(assistantMsg.content || '').slice(0, 200) });
      messages.push({
        role: 'user',
        content: 'Please invoke tools directly (`read_file`, `search_code`, `edit_file`, `run_shell`, or `finish`) instead of replying with plain prose.',
      });
      continue;
    }

    let finishedReturn = null;

    for (const tc of toolCalls) {
      const fnName = tc.function?.name || '';
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}

      let resultText = '';
      if (fnName === 'find_files') {
        resultText = toolFindFiles(worktreePath, args);
      } else if (fnName === 'search_code') {
        resultText = toolSearchCode(worktreePath, args);
      } else if (fnName === 'read_file') {
        resultText = toolReadFile(worktreePath, args);
      } else if (fnName === 'edit_file') {
        const er = toolEditFile(worktreePath, args);
        if (er.ok) {
          lastEditTurn = turn;
          resultText = `${er.output} Modified files: ${getModifiedFiles(worktreePath).join(', ')}.`;
        } else {
          const fp = `edit:${args.file}:${er.output.slice(0, 50)}`;
          const cnt = (errorCounts.get(fp) || 0) + 1;
          errorCounts.set(fp, cnt);
          resultText = `${er.output}${cnt >= 2 ? '\n[CIRCUIT BREAKER] Re-read exact lines via read_file before retrying this edit.' : ''}`;
        }
      } else if (fnName === 'create_file') {
        const cr = toolCreateFile(worktreePath, args);
        if (cr.ok) {
          lastEditTurn = turn;
          resultText = `${cr.output} Modified files: ${getModifiedFiles(worktreePath).join(', ')}.`;
        } else {
          resultText = cr.output;
        }
      } else if (fnName === 'revert_file') {
        resultText = toolRevertFile(worktreePath, args);
      } else if (fnName === 'git_diff') {
        const d = getGitDiff(worktreePath);
        resultText = d.trim() ? d.slice(0, 14000) : '(git diff is currently empty)';
      } else if (fnName === 'run_shell') {
        if (!hasTestRunner) {
          resultText = 'No live test runner is available for this task.';
        } else {
          const cmd = String(args.command || '').trim();
          if (!cmd || FORBIDDEN_CMD_RE.test(cmd)) {
            resultText = 'Command refused (empty or forbidden operation).';
          } else if (SLOW_POLL_CMD_RE.test(cmd)) {
            resultText = 'Command refused: do NOT spawn background `setsid` or `sleep` polling loops. Run a targeted single test function/package directly (e.g. `pytest file.py::test_name -q`, `go test ./pkg -run TestName`, `npx jest file -t name`) for instant synchronous feedback.';
          } else {
            totalTestsRun += 1;
            const modFiles = getModifiedFiles(worktreePath);
            const wrappedCmd = `PYTHONUNBUFFERED=1 ${cmd}`;
            const tr = await testRunner.run(wrappedCmd, { modifiedFiles: modFiles });
            lastTestOutput = tr.output.slice(-3000);
            if (tr.ok) {
              lastPassingTestTurn = turn;
              if (EXISTING_TEST_CMD_RE.test(cmd)) {
                lastPassingRepoSuiteTurn = turn;
              }
              resultText = `[EXIT 0 in ${tr.durationMs}ms]\n${tr.output.slice(-7000)}`;
            } else {
              const fp = `shell:${tr.exitCode}:${tr.output.slice(-100)}`;
              const cnt = (errorCounts.get(fp) || 0) + 1;
              errorCounts.set(fp, cnt);
              const timeoutHint = /timed out|ETIMEDOUT|SIGTERM|124/i.test(tr.output)
                ? '\n[TIMEOUT HINT] That test scope was too broad. Narrow it to a single test file/function (e.g. `-k test_name` or `-run TestName`) for fast feedback!'
                : '';
              resultText = `[EXIT ${tr.exitCode} in ${tr.durationMs}ms]\n${tr.output.slice(-7000)}${timeoutHint}${cnt >= 2 ? '\n[CIRCUIT BREAKER] Same failure repeated — inspect the traceback/caller/base class deeply instead of repeating.' : ''}`;
            }
          }
        }
      } else if (fnName === 'finish') {
        const patch = getGitDiff(worktreePath);
        const modFiles = getModifiedFiles(worktreePath);
        const runnerAlive = hasTestRunner && (typeof testRunner.isHealthy !== 'function' || testRunner.isHealthy());
        const relatedTests = findRelatedExistingTests({ repoPath: worktreePath, modifiedFiles: modFiles, limit: 5 });
        if (!patch.trim()) {
          resultText = '[STOP GATE REJECTED] git diff is empty. Apply your production fix with edit_file first.';
        } else if (runnerAlive && (totalTestsRun === 0 || lastPassingTestTurn < lastEditTurn)) {
          resultText = '[STOP GATE REJECTED] You have NOT run a passing verification command via run_shell AFTER your latest edit! Run your reproduction + relevant test suite first.';
        } else if (
          runnerAlive
          && relatedTests.length > 0
          && lastPassingRepoSuiteTurn < lastEditTurn
          && repoSuiteNudges < 1
          && maxTurns - turn >= 4
        ) {
          repoSuiteNudges += 1;
          resultText = `[STOP GATE REJECTED — EXISTING SUITE REQUIRED] You only ran ad-hoc commands after your last edit. Run at least one existing repository test file (targeted fast subset) to verify existing contracts & zero regressions before finishing. Related test files found:\n- ${relatedTests.join('\n- ')}`;
        } else {
          // Stage 2: Independent Read-Only Adversarial Review with CodeGraph 1-hop Impact + Existing Test Excerpt (max 1 bounce)
          if (reviewBounces < 1 && maxTurns - turn >= 3) {
            const impactSiblings = findImpactSiblings({ repoPath: worktreePath, modifiedFiles: modFiles, limit: 10 });
            let relatedTestExcerpt = '';
            if (relatedTests.length > 0) {
              try {
                const firstTestAbs = path.join(worktreePath, relatedTests[0]);
                if (fs.existsSync(firstTestAbs)) {
                  const rawT = fs.readFileSync(firstTestAbs, 'utf8');
                  relatedTestExcerpt = `FILE ${relatedTests[0]} (head):\n${rawT.slice(0, 2400)}`;
                }
              } catch {}
            }
            const rev = await runIndependentAdversarialReview({
              endpoint,
              budget,
              repoName,
              issueText,
              diff: patch,
              verificationSummary: args.verification_summary,
              lastTestOutput,
              impactSiblings,
              relatedTestExcerpt,
            });
            usages.push(rev.usage);
            writeTrace({ turn, event: 'adversarial_review', verdict: rev.verdict, issues: rev.issues });
            if (rev.verdict === 'REQUEST_CHANGES' && rev.issues.length > 0) {
              reviewBounces += 1;
              resultText = `[ADVERSARIAL REVIEWER REQUEST_CHANGES]\nFix or verify these concrete issues before calling finish again:\n- ${rev.issues.join('\n- ')}`;
            } else {
              rootCause = String(args.root_cause || '').slice(0, 300);
              resultText = 'APPROVED by independent reviewer.';
              finishedReturn = {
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
            rootCause = String(args.root_cause || '').slice(0, 300);
            resultText = 'Patch accepted.';
            finishedReturn = {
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
        }
      } else {
        resultText = `Unknown tool: ${fnName}`;
      }

      writeTrace({ turn, tool: fnName, argsPreview: JSON.stringify(args).slice(0, 180), outPreview: String(resultText).slice(0, 220) });

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: String(resultText || '').slice(0, 18000),
      });
    }

    if (finishedReturn) return finishedReturn;

    // Gentle turn-budget reminder near the end so the agent finalizes its patch instead of running out of turns mid-read!
    const remaining = maxTurns - turn;
    if ((remaining === 10 || remaining === 5) && lastEditTurn === 0) {
      messages.push({
        role: 'user',
        content: `[TIME CHECK] ${remaining} turns remaining and no edits applied yet. Stop exploring, apply your best surgical fix via edit_file now, and run tests to verify!`,
      });
    } else if (remaining === 3) {
      messages.push({
        role: 'user',
        content: '[TIME CHECK] 3 turns remaining. Finish verifying your diff via run_shell and call `finish` promptly.',
      });
    }
  }

  // Fallback on maxTurns: if a non-empty syntactically valid diff exists, submit it for official grading
  const finalPatch = getGitDiff(worktreePath);
  if (finalPatch.trim()) {
    return {
      ok: true,
      status: 'patched',
      rootCause: rootCause || 'Reached maxTurns with candidate patch',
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

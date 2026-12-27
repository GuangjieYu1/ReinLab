// Ticket Lead Engine: 1 Requirement = 1 Persistent Lead DSH Session + Isolated Subagents
// (Scout / Builder / Reviewer / Verifier / Pusher) + Event-Sourced Disk Ledger.
// Connects Stage 1 (Plan&Grill) -> Stage 2 (Matt Pocock + Converge&Boot)
// -> Stage 3 (Smart Test <-> ReAct Auto-Rework) -> Stage 4 (One-Button Multi-Repo Smart Push).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  appendTicketChat,
  appendTicketTimeline,
  readTicketChat,
  readTicketTimeline,
  readTicketDecisions,
  writeTicketArtifact,
  readTicketArtifact,
  readFeatureContract,
  writeFeatureContract,
  readAutonomyState,
  writeAutonomyState,
  writeBlockEvidence,
  readLatestBlockEvidence,
  getTicketAnalytics,
} from './ticket-ledger.mjs';
import { getLatestChangeVerifyGate } from './verify-run-store.mjs';
import {
  buildFrozenFeatureContract,
  computeFeaturesHash,
  verifyContractIntegrity,
  getWorktreeTreeHash,
  checkAntiTestWeakening,
} from './feature-contract.mjs';
import {
  runDeterministicSensors,
  runIndependentReviewer,
  runLocalSmokeVerification,
  triageGateFailure,
  evaluateCircuitBreaker,
} from './blueprint-gates.mjs';

const JAVA_HOME_DEFAULT = '/Users/guangjieyu/Library/Java/JavaVirtualMachines/corretto-17.0.6/Contents/Home';

// Active Lead runtime state keyed by `${pid}:${chgId}`
const leadStates = new Map();
// Active Blueprint controllers keyed by `${pid}:${chgId}`
const activeBlueprints = new Map();
// Active local BFF child process spawned by converge-boot (keyed by port)
const managedBffProcs = new Map();

function leadKey(pid, chgId) {
  return `${pid}:${chgId}`;
}

export function getLeadRuntime(pid, chgId) {
  const st = leadStates.get(leadKey(pid, chgId));
  return st ? { ...st } : {
    running: false,
    phase: '',
    agent: 'LEAD',
    activeAction: '',
    startedAt: 0,
    reworkRounds: 0,
    maxReworkRounds: 2,
  };
}

function setLeadRuntime(pid, chgId, patch) {
  const k = leadKey(pid, chgId);
  const cur = leadStates.get(k) || {
    running: false,
    phase: '',
    agent: 'LEAD',
    activeAction: '',
    startedAt: 0,
    reworkRounds: 0,
    maxReworkRounds: 2,
  };
  const next = { ...cur, ...patch };
  leadStates.set(k, next);
  return next;
}

function runShell(cmd, args, cwd, envExtra = {}, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...envExtra };
    delete env.DEEPSEEK_API_KEY;
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let done = false;
    const finish = (code, timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, code: code ?? -1, timedOut, stdout: out.slice(-4000), stderr: err.slice(-4000) });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish(-1, true);
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { err += String(e?.message || e); finish(-1); });
    child.on('close', (code) => finish(code));
  });
}

function resolveParentTicketId(bundle, chg) {
  const linkedIds = new Set(chg?.linkedTaskIds || []);
  const cards = (bundle.kanban?.cards || []).filter((c) => c && (c.changeId === chg?.id || linkedIds.has(c.id)));
  for (const c of cards) {
    if (c.parentTicketId) return String(c.parentTicketId);
    const m = String(c.id || '').match(/^(TSK-\d+)/i);
    if (m) return m[1].toUpperCase();
  }
  const num = String(chg?.id || '1').replace(/\D+/g, '') || '1';
  return `TSK-${num}`;
}

async function restartLocalAdminBff({ jarPath, port = 8089, repoName, branch, pushStackLog, pid, chgId }) {
  const prev = managedBffProcs.get(port);
  if (prev && !prev.killed) {
    try { prev.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 800));
  }
  // Also kill any external java running on the same port so the new jar binds cleanly
  await runShell('bash', ['-lc', `lsof -tiTCP:${port} -sTCP:LISTEN | xargs -r kill 2>/dev/null || true`], process.cwd(), {}, 5000);
  await new Promise((r) => setTimeout(r, 600));

  const javaBin = fs.existsSync(path.join(JAVA_HOME_DEFAULT, 'bin/java'))
    ? path.join(JAVA_HOME_DEFAULT, 'bin/java')
    : 'java';
  const args = [
    '-jar', jarPath,
    `--server.port=${port}`,
    '--mock.delay-ms=0',
    '--auth-center.token-exchange-url=https://test.boriq.cn/svc/auth-center/oauth2/token',
    '--member-center.base-url=https://test.boriq.cn/svc/member-center',
    '--points-center.base-url=https://test.boriq.cn/svc/points-center',
    '--supplier-center.base-url=https://test.boriq.cn/svc/supplier-center',
    '--store-center.base-url=https://test.boriq.cn/svc/store-center',
    '--permission-center.base-url=https://test.boriq.cn/svc/permission-center',
    '--account-center.base-url=https://test.boriq.cn/svc/account-center',
    '--product-center.base-url=https://test.boriq.cn/svc/product-center',
    '--approval-center.base-url=https://test.boriq.cn/svc/approval-center',
    '--fulfillment-center.base-url=https://test.boriq.cn/svc/fulfillment-center',
    '--trade-center.base-url=https://test.boriq.cn/svc/trade-center',
    '--settlement-center.base-url=https://test.boriq.cn/svc/settlement-center',
    '--audit-center.base-url=https://test.boriq.cn/svc/audit-center',
  ];
  const child = spawn(javaBin, args, { cwd: path.dirname(jarPath), detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
  managedBffProcs.set(port, child);
  child.on('exit', () => {
    if (managedBffProcs.get(port) === child) managedBffProcs.delete(port);
  });

  // Poll health for up to 15s
  let healthy = false;
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) { healthy = true; break; }
    } catch {}
  }

  // Register with :4230 gateway
  if (healthy) {
    try {
      await fetch('http://127.0.0.1:4230/api/local-backend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ surfaceKey: 'admin', url: `http://127.0.0.1:${port}`, repo: repoName, branch }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
    pushStackLog?.(pid, chgId, 'info', `本地 Admin BFF (${repoName} @ ${branch}) 已启动在 :${port} 并挂载到 :4230`);
  }
  return { ok: healthy, url: `http://127.0.0.1:${port}`, port };
}

export function createTicketLeadEngine(deps) {
  const {
    WORKTREES_DIR,
    resolveProjectRootDir,
    runGit,
    dshAvailable,
    runDshHeadless,
    cancelActiveDshRun,
    buildWorktreeFrontend,
    convergeParentTicketIntegration,
    runtimeEngine,
    integrationBranchFor,
    parentTicketOfCard,
    materializeChangeCards,
    saveProjectBundle,
    loadProjectBundle,
    pushStackLog,
    pushTaskProgress,
    recordUserOp,
    pgliteInfo,
    tryCallModel,
    getSandboxEngine,
  } = deps;

  // Discover all repos touched by this change (cards + existing int/tsk-xxx worktrees on disk)
  async function discoverTicketRepos(pid, bundle, chg) {
    const parentTicketId = resolveParentTicketId(bundle, chg);
    const intBranch = integrationBranchFor(parentTicketId);
    const intPrefix = `int-${parentTicketId.toLowerCase()}-`;
    const cards = (bundle.kanban?.cards || []).filter((c) => c && !c.archived
      && (c.changeId === chg.id || (chg.linkedTaskIds || []).includes(c.id) || parentTicketOfCard(c) === parentTicketId));

    const repoMap = new Map();
    for (const c of cards) {
      const cardRepoIds = [...new Set([
        c.repoId,
        ...(Array.isArray(c.targetRepoIds) ? c.targetRepoIds : []),
        ...(Array.isArray(c.repoWorktrees) ? c.repoWorktrees.map((w) => w.repoId) : []),
      ].filter(Boolean))];
      for (const rid of cardRepoIds) {
        const r = (bundle.repos || []).find((x) => x.id === rid);
        if (r && r.path && fs.existsSync(r.path)) {
          const entry = repoMap.get(r.id) || { repo: r, cards: [], intWorktreePath: '' };
          if (!entry.cards.includes(c)) entry.cards.push(c);
          const rw = (c.repoWorktrees || []).find((w) => w.repoId === r.id && w.worktreePath && fs.existsSync(w.worktreePath));
          if (rw && !entry.intWorktreePath) entry.intWorktreePath = rw.worktreePath;
          repoMap.set(r.id, entry);
        }
      }
    }

    // Also scan WORKTREES_DIR/<pid>/ for any int-tsk-xxx-* worktree (catches BFFs added dynamically!)
    const wtBase = path.join(WORKTREES_DIR, pid);
    if (fs.existsSync(wtBase)) {
      for (const name of fs.readdirSync(wtBase)) {
        if (!name.toLowerCase().startsWith(intPrefix)) continue;
        const suffix = name.slice(intPrefix.length);
        const r = (bundle.repos || []).find((x) => x.id.toLowerCase() === suffix.toLowerCase());
        if (!r || !r.path || !fs.existsSync(r.path)) continue;
        const entry = repoMap.get(r.id) || { repo: r, cards: [], intWorktreePath: '' };
        entry.intWorktreePath = path.join(wtBase, name);
        repoMap.set(r.id, entry);
      }
    }

    // Also inspect each repo to see if refs/heads/<intBranch> exists and has commits ahead of origin/master
    const results = [];
    for (const entry of repoMap.values()) {
      const r = entry.repo;
      const baseBranch = r.branch || 'master';
      const hasInt = (await runGit(r.path, ['show-ref', '--verify', '--quiet', `refs/heads/${intBranch}`], 8000)).ok;
      let intAhead = 0;
      if (hasInt) {
        const cnt = await runGit(r.path, ['rev-list', '--count', `${baseBranch}..${intBranch}`], 12000);
        intAhead = cnt.ok ? (Number(cnt.stdout.trim()) || 0) : 0;
      }
      const masterAheadRes = await runGit(r.path, ['rev-list', '--count', `origin/${baseBranch}..${baseBranch}`], 12000);
      const masterAhead = masterAheadRes.ok ? (Number(masterAheadRes.stdout.trim()) || 0) : 0;
      const intWtPath = entry.intWorktreePath || path.join(wtBase, `${intPrefix}${r.id}`);
      results.push({
        repo: r,
        cards: entry.cards,
        baseBranch,
        intBranch,
        hasIntBranch: hasInt,
        intWorktreePath: fs.existsSync(intWtPath) ? intWtPath : '',
        intAhead,
        masterAhead,
      });
    }
    return { parentTicketId, intBranch, repos: results, cards };
  }

  // ── Stage 2 -> Stage 3 Seamless Bridge: Converge ALL ticket repos + build H5 & Java BFF + snapshot
  async function convergeAndBootTicket({ pid, chgId, bundle: optBundle }) {
    const bundle = optBundle || await loadProjectBundle(pid);
    const chg = (bundle.changes || []).find((c) => c.id === chgId);
    if (!chg) throw new Error(`未找到变更单 ${chgId}`);

    setLeadRuntime(pid, chgId, {
      running: true,
      phase: 'CONVERGE',
      agent: 'LEAD',
      activeAction: '合流原票集成分支并构建全栈本地环境',
      startedAt: Date.now(),
    });
    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'LEAD',
      phase: 'CONVERGE',
      text: `进入 Stage 2→3 合流与起全栈阶段：正在合并本需求全部涉事仓到统一集成分支、编译前端 H5 与本地后端 BFF，并生成环境快照。`,
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'converge_boot',
      agent: 'LEAD',
      kind: 'status',
      summary: '启动 Stage 2→3 统一合流与全栈构建',
    });

    const discovered = await discoverTicketRepos(pid, bundle, chg);
    const { parentTicketId, intBranch } = discovered;
    let repoReports = [];
    let allOk = true;

    if (runtimeEngine) {
      const rt = await runtimeEngine.ensureChangeRuntime({
        pid,
        bundle,
        changeId: chgId,
        mode: 'review_gate',
        pushProgress: (p) => {
          setLeadRuntime(pid, chgId, { activeAction: p.message || `全栈构建与热启 (${p.pct || 50}%)` });
          pushStackLog?.(pid, chgId, 'info', p.message || '');
        },
      });
      allOk = Boolean(rt.ok);
      repoReports = (rt.reports || []).map((r) => ({
        repoId: r.repoId,
        repoName: r.repoName,
        intBranch,
        ok: r.ok !== false,
        kind: r.kind || 'other',
        commit: r.commit || '',
        localUrl: r.localUrl || '',
        worktreePath: r.worktreePath || '',
        note: r.note || '',
      }));
      for (const e of (rt.errors || [])) {
        if (!repoReports.some((r) => r.repoId === e.repoId && !r.ok)) {
          repoReports.push({ repoId: e.repoId || '', repoName: e.repoId || 'runtime', intBranch, ok: false, kind: 'error', note: e.message });
        }
      }
    } else {
      for (const item of discovered.repos) {
        const { repo, cards } = item;
        const rep = { repoId: repo.id, repoName: repo.name, intBranch, ok: true, kind: 'other', note: '' };
        if (cards.length > 0) {
          const gate = await convergeParentTicketIntegration({ bundle, pid, card: cards[0], repo }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
          rep.ok = Boolean(gate.ok);
          rep.worktreePath = gate.integrationWorktreePath || item.intWorktreePath;
          rep.note = gate.ok ? (gate.summary || '已合流') : (gate.error || '合流失败');
          if (!gate.ok) allOk = false;
        }
        repoReports.push(rep);
      }
    }

    // Fetch live proxy & localBackend state from :4230 to build real env-snapshot.json
    let proxyLive = { verifyMode: 'local', upstream: 'test.boriq.cn', worktrees: {}, localBackends: {} };
    try {
      const r = await fetch('http://127.0.0.1:4230/api/live-traffic', { signal: AbortSignal.timeout(3000) });
      if (r.ok) proxyLive = await r.json();
    } catch {}

    const snapshot = {
      changeId: chgId,
      parentTicketId,
      integrationBranch: intBranch,
      ok: allOk,
      verifyMode: proxyLive.verifyMode || 'local',
      upstream: proxyLive.upstream || 'test.boriq.cn',
      worktrees: proxyLive.worktrees || {},
      localBackends: proxyLive.localBackends || {},
      pglite: { available: Boolean(pgliteInfo?.available), version: pgliteInfo?.version || '' },
      repos: repoReports,
    };
    await writeTicketArtifact(pid, chgId, 'env-snapshot.json', snapshot);

    // Move converged cards smoothly to to_test when allOk, and clear any superseded DEV-GATE / build error residue
    if (allOk) {
      const convergedAt = new Date().toISOString();
      const builtAtFmt = convergedAt.slice(0, 19).replace('T', ' ');
      const okLine = `✅ 合流起全栈通过（${intBranch}）：${repoReports.map((r) => `${r.repoName}[${r.commit || 'ok'}]`).join(', ')}`;
      for (const c of discovered.cards) {
        if (!['to_test', 'done'].includes(c.column)) {
          c.column = 'to_test';
        }
        c.signal = 'green';
        c.worktreeBuilt = true;
        c.worktreeBuiltAt = builtAtFmt;
        c.integrationBuiltAt = builtAtFmt;
        c.logs = [...(c.logs || []).filter((l) => l.step !== 'in_dev_gate'), {
          at: convergedAt,
          step: 'build_h5',
          engine: 'CONVERGE-BOOT',
          text: okLine,
        }];
        c.lastStageSummary = {
          stage: 'to_test',
          stageLabel: '合流起全栈 → 待验收',
          pct: 100,
          elapsedSec: c.lastStageSummary?.elapsedSec || 0,
          summary: okLine,
          milestones: [
            { at: convergedAt.slice(11, 19), pct: 100, phase: '合流起全栈', text: okLine },
          ],
          updatedAt: convergedAt,
        };
      }
      chg.status = 'verifying';
      chg.updatedAt = convergedAt;
      await saveProjectBundle(bundle);
    }

    const summary = allOk
      ? `✅ Stage 2→3 合流起全栈完成（${parentTicketId} / ${intBranch}）：${repoReports.map((r) => `${r.repoName}[${r.commit || 'ok'}]`).join(', ')}。环境快照已落盘，可直接进入 Stage 3 智能验收。`
      : `⛔ Stage 2→3 合流/构建存在异常：${repoReports.filter((r) => !r.ok).map((r) => `${r.repoName}: ${r.note}`).join(' ; ')}`;

    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'LEAD',
      phase: allOk ? 'VERIFY' : 'CONVERGE',
      text: summary,
      detail: JSON.stringify(repoReports, null, 2),
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'converge_boot',
      agent: 'LEAD',
      kind: 'snapshot',
      summary,
      meta: { ok: allOk, repoCount: repoReports.length },
    });
    recordUserOp?.(bundle, `CONVERGE-BOOT ${chgId} (${parentTicketId}): ${allOk ? 'READY' : 'FAILED'}`);
    setLeadRuntime(pid, chgId, { running: false, phase: allOk ? 'VERIFY' : 'CONVERGE', activeAction: '' });
    return { ok: allOk, snapshot, project: bundle, summary };
  }

  // ── Stage 3 -> Stage 2 ReAct Auto-Rework Loop
  async function runReactRework({ pid, chgId, caseId = '', note = '', maxReworkRounds = 2 }) {
    const bundle = await loadProjectBundle(pid);
    const chg = (bundle.changes || []).find((c) => c.id === chgId);
    if (!chg) throw new Error(`未找到变更单 ${chgId}`);
    const curState = getLeadRuntime(pid, chgId);
    const nextRound = (curState.reworkRounds || 0) + 1;
    const limit = Math.max(1, Math.min(5, Number(maxReworkRounds || curState.maxReworkRounds || 2)));

    if (nextRound > limit) {
      const msg = `⚠️ 已达到自动返工上限（${limit}/${limit} 轮），暂停自动循环，请你在右侧主控对话给出人工指示。`;
      appendTicketChat(pid, chgId, { role: 'assistant', agent: 'LEAD', phase: 'VERIFY', text: msg });
      appendTicketTimeline(pid, chgId, { stage: 'react_rework', agent: 'LEAD', kind: 'rework', summary: msg });
      return { ok: false, exhausted: true, reworkRounds: curState.reworkRounds, maxReworkRounds: limit, summary: msg };
    }

    const cases = (bundle.verifyCases || []).filter((tc) => !tc.archived && (caseId ? tc.id === caseId : tc.changeId === chgId));
    const failing = cases.filter((tc) => tc.status === 'blocker' || tc.status === 'warning' || (caseId && tc.id === caseId));
    const snapshot = readTicketArtifact(pid, chgId, 'env-snapshot.json');
    const rootCwd = resolveProjectRootDir ? resolveProjectRootDir(bundle) : ((bundle.rootPath && fs.existsSync(bundle.rootPath)) ? bundle.rootPath : process.cwd());

    setLeadRuntime(pid, chgId, {
      running: true,
      phase: 'REACT',
      agent: 'LEAD',
      activeAction: `ReAct 第 ${nextRound}/${limit} 轮：先核查环境快照与失败证据`,
      startedAt: Date.now(),
      reworkRounds: nextRound,
      maxReworkRounds: limit,
    });

    // Step 1: Check environment health first! (Is local frontend or local BFF missing/down?)
    let liveInfo = null;
    try {
      const r = await fetch('http://127.0.0.1:4230/api/live-traffic', { signal: AbortSignal.timeout(2500) });
      if (r.ok) liveInfo = await r.json();
    } catch {}
    const envLooksStale = !snapshot?.ok
      || (liveInfo && liveInfo.verifyMode === 'local' && !liveInfo.worktrees?.admin?.live);

    if (envLooksStale) {
      appendTicketChat(pid, chgId, {
        role: 'assistant',
        agent: 'LEAD',
        phase: 'REACT',
        text: `🔍 ReAct 第 ${nextRound} 轮分诊：检测到本地联调环境未就绪或快照过期，先自动执行 2→3 合流起全栈自愈，再复测。`,
      });
      const healed = await convergeAndBootTicket({ pid, chgId, bundle });
      return { ok: healed.ok, action: 'env_healed_retest', retestNow: healed.ok, reworkRounds: nextRound, maxReworkRounds: limit, summary: healed.summary, project: healed.project };
    }

    // Step 2: Code / Missing-Repo defect -> dispatch Builder (in Lead continuous session) + isolated read-only Reviewer!
    if (!dshAvailable()) {
      setLeadRuntime(pid, chgId, { running: false, activeAction: '' });
      return { ok: false, action: 'dsh_unavailable', summary: 'DSH 不可用，无法执行自动返工' };
    }

    const discovered = await discoverTicketRepos(pid, bundle, chg);
    const failureBrief = failing.map((tc) => [
      `- [${tc.status}] ${tc.id} ${tc.title}`,
      tc.resultNote ? `  结果：${tc.resultNote}` : '',
      tc.diagnosis?.summary ? `  诊断：${tc.diagnosis.summary}` : '',
      tc.diagnosis?.fixPlan ? `  修复建议：${tc.diagnosis.fixPlan}` : '',
    ].filter(Boolean).join('\n')).join('\n') || note || '用户要求按最新验收异常排查并修复';

    const wtList = discovered.repos.map((r) => `- ${r.repo.name}: ${r.intWorktreePath || r.repo.path} (branch ${r.intBranch})`).join('\n');
    const fixPrompt = [
      `【ReAct 第 ${nextRound}/${limit} 轮自动返工】Stage 3 验收未通过，请像原生全栈工程师一样先定位真实根因（前端、BFF、后端中心都要查），再精准修复：`,
      `需求：${chg.id} ${chg.title}\n${chg.rawText || ''}`,
      `验收失败证据：\n${failureBrief}`,
      `当前环境快照：verifyMode=${liveInfo?.verifyMode || 'local'}, adminBffLive=${Boolean(liveInfo?.localBackends?.admin?.live)}`,
      `本票已关联的集成 Worktree（请在对应 Worktree 内改码，勿污染主仓 master）：\n${wtList}`,
      `如果发现漏改了某个仓（如 BFF 缺接口），直接在 ${path.join(WORKTREES_DIR, pid)} 创建 int-${discovered.parentTicketId.toLowerCase()}-<repoId> worktree（分支 ${discovered.intBranch}）并补齐！`,
      '要求：定位根因 → 精准修码 → 本地编译校验通过 → 最后用 2 句话汇报改了什么、为什么能解决上述失败。',
    ].join('\n\n');

    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'BUILDER',
      phase: 'REACT',
      text: `🔧 ReAct 第 ${nextRound}/${limit} 轮：环境快照正常，确认进入 Stage 2 返工修码。正在派发 Builder（延续主控上下文）定位并修复：\n${failureBrief.slice(0, 320)}`,
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'react_rework',
      agent: 'BUILDER',
      kind: 'rework',
      summary: `ReAct 第 ${nextRound} 轮打回 Stage 2 修复：${failing.map((f) => f.id).join(', ') || chgId}`,
    });

    const collectWorktreeAddDirs = (discObj) => {
      const dirs = new Set();
      const wtRoot = path.join(WORKTREES_DIR, pid);
      if (fs.existsSync(wtRoot)) dirs.add(wtRoot);
      for (const item of (discObj?.repos || [])) {
        if (item.intWorktreePath && fs.existsSync(item.intWorktreePath)) dirs.add(item.intWorktreePath);
        for (const c of (item.cards || [])) {
          if (c.worktreePath && fs.existsSync(c.worktreePath)) dirs.add(c.worktreePath);
          for (const rw of (c.repoWorktrees || [])) {
            if (rw.worktreePath && fs.existsSync(rw.worktreePath)) dirs.add(rw.worktreePath);
          }
        }
      }
      return [...dirs];
    };
    const reworkAddDirs = collectWorktreeAddDirs(discovered);
    let sid = (chg.dshSessionCwd === rootCwd && chg.dshSessionId) ? chg.dshSessionId : '';
    let buildRes = await runDshHeadless({
      cwd: rootCwd,
      prompt: fixPrompt,
      sessionId: sid,
      permissionMode: 'workspace-write',
      reasoningEffort: 'high',
      extraAddDirs: reworkAddDirs,
      idleTimeoutMs: 210000,
      maxWallMs: 1200000,
      cancelKey: `${pid}:lead:${chgId}`,
      onEvent: (ev) => {
        if (ev.type === 'session' && ev.sessionId) sid = String(ev.sessionId);
        if (ev.type === 'tool_call') {
          const inp = ev.input || {};
          const rawTarget = String(inp.file_path || inp.path || inp.pattern || inp.command || '').replace(/^\s*cd\s+[^\s;&|]+\s*&&\s*/i, '');
          const target = rawTarget.slice(0, 64);
          setLeadRuntime(pid, chgId, { agent: 'BUILDER', activeAction: `Builder(${ev.tool}): ${target}` });
          appendTicketChat(pid, chgId, {
            role: 'tool',
            agent: 'BUILDER',
            phase: 'REACT',
            toolName: String(ev.tool || 'tool'),
            text: `${ev.tool}: ${target}`,
          });
        }
      },
    });
    if (!buildRes.ok && /was recorded in\s+"[^"]+",\s+not\s+"[^"]+"/i.test(buildRes.stderr || '')) {
      sid = '';
      buildRes = await runDshHeadless({
        cwd: rootCwd,
        prompt: fixPrompt,
        sessionId: '',
        permissionMode: 'workspace-write',
        extraAddDirs: reworkAddDirs,
        idleTimeoutMs: 210000,
        maxWallMs: 1200000,
        cancelKey: `${pid}:lead:${chgId}`,
      });
    }
    if (buildRes.sessionId) sid = buildRes.sessionId;
    if (sid) {
      chg.dshSessionId = sid;
      chg.dshSessionCwd = rootCwd;
    }

    // Isolated Read-Only Reviewer Subagent (fresh context, read-only permission, verifies real diff!)
    setLeadRuntime(pid, chgId, { agent: 'REVIEWER', activeAction: '只读 Reviewer 独立核验本次返工 Diff…' });
    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'REVIEWER',
      phase: 'REVIEW',
      text: `🛡 派发独立只读 Reviewer 子 Agent 复核本次返工改动（隔离视角，只信真实 git diff 与构建结果）。`,
    });
    const reviewRes = await runDshHeadless({
      cwd: rootCwd,
      prompt: [
        `你是独立只读代码评审员（禁止修改文件）。请检查本票 Worktree 的真实 git diff（${wtList}），核验是否真正修复了以下问题且无越界/语法漏洞：`,
        failureBrief,
        '最后只输出 2 句话：第一句写「PASS」或「REWORK」，第二句写依据。',
      ].join('\n\n'),
      permissionMode: 'read-only',
      idleTimeoutMs: 60000,
      maxWallMs: 120000,
      cancelKey: `${pid}:lead:${chgId}:review`,
    });
    const reviewSummary = String(reviewRes.stdout || 'PASS（只读核验完成）').trim().slice(-400);
    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'REVIEWER',
      phase: 'REVIEW',
      text: `Reviewer 裁决：${reviewSummary}`,
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'react_rework',
      agent: 'REVIEWER',
      kind: 'dispatch',
      summary: `Reviewer 核验：${reviewSummary.slice(0, 120)}`,
    });

    // Re-run Stage 2->3 converge & boot to rebuild frontend H5 / local BFF and refresh env-snapshot.json!
    const reconverged = await convergeAndBootTicket({ pid, chgId, bundle });
    await writeTicketArtifact(pid, chgId, 'verify-report.json', {
      lastReworkRound: nextRound,
      failingCaseIds: failing.map((f) => f.id),
      builderOk: buildRes.ok,
      reviewSummary,
      reconvergedOk: reconverged.ok,
    });
    await saveProjectBundle(bundle);
    return {
      ok: Boolean(buildRes.ok && reconverged.ok),
      action: 'reworked_retest',
      retestNow: Boolean(buildRes.ok && reconverged.ok),
      reworkRounds: nextRound,
      maxReworkRounds: limit,
      reviewSummary,
      summary: `ReAct 第 ${nextRound} 轮返工完成并已重新合流起全栈：${reviewSummary.slice(0, 120)}`,
      project: bundle,
    };
  }

  // ── Stage 4: Ticket-Level One-Button Smart Push Across ALL Touched Repos (AI self-tested → merge & push to remote test env, auto-archiving change + 03 cards!)
  async function smartPushTicket({ pid, chgId, dryRun = false, archive = true }) {
    const bundle = await loadProjectBundle(pid);
    const chg = (bundle.changes || []).find((c) => c.id === chgId);
    if (!chg) throw new Error(`未找到变更单 ${chgId}`);

    setLeadRuntime(pid, chgId, {
      running: true,
      phase: 'PUSH',
      agent: 'PUSHER',
      activeAction: '扫描本需求全部涉事仓并准备一键合并推送至测试服…',
      startedAt: Date.now(),
    });
    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'PUSHER',
      phase: 'PUSH',
      text: `▲ 启动需求级一键全仓合并推送（${chg.id} ${chg.title}）：正在自动汇总所有涉事仓的集成分支改动，逐仓 fetch → 合并主干 → 自动解冲突并验编 → push origin（触发测试服自动构建部署）。`,
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'smart_push',
      agent: 'PUSHER',
      kind: 'push',
      summary: `开始全仓一键合并推送 ${chg.id}`,
    });

    const discovered = await discoverTicketRepos(pid, bundle, chg);
    const targets = discovered.repos.filter((r) => r.intAhead > 0 || r.masterAhead > 0);

    if (dryRun) {
      setLeadRuntime(pid, chgId, { running: false, activeAction: '' });
      return {
        ok: true,
        dryRun: true,
        parentTicketId: discovered.parentTicketId,
        intBranch: discovered.intBranch,
        targets: targets.map((t) => ({ repoId: t.repo.id, repoName: t.repo.name, baseBranch: t.baseBranch, intBranch: t.intBranch, intAhead: t.intAhead, masterAhead: t.masterAhead })),
      };
    }

    const repoResults = [];
    let needsHuman = false;

    for (const t of targets) {
      const { repo, baseBranch, intBranch } = t;
      const rep = { repoId: repo.id, repoName: repo.name, branch: baseBranch, ok: false, needsHuman: false, note: '' };
      setLeadRuntime(pid, chgId, { agent: 'PUSHER', activeAction: `正在合并并推送 ${repo.name}:${baseBranch}…` });

      // 1) Fetch remote
      await runGit(repo.path, ['fetch', 'origin', baseBranch], 30000);
      await runGit(repo.path, ['checkout', baseBranch], 15000);

      // Helper to merge a ref and auto-resolve conflict via DSH if needed
      const mergeWithAutoResolve = async (refName, label) => {
        const mg = await runGit(repo.path, ['-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', refName], 60000);
        if (mg.ok) return { ok: true, resolvedByDsh: false };
        if (!dshAvailable()) {
          await runGit(repo.path, ['merge', '--abort'], 15000);
          return { ok: false, needsHuman: true, note: `合并 ${label} 发生冲突且 DSH 不可用` };
        }
        appendTicketChat(pid, chgId, {
          role: 'assistant',
          agent: 'PUSHER',
          phase: 'PUSH',
          text: `⚡ ${repo.name} 合并 ${label} 遇到冲突，派发 DSH 自动解冲突并校验编译…`,
        });
        const conflictDsh = await runDshHeadless({
          cwd: repo.path,
          prompt: [
            `仓库 ${repo.name} 在将 ${refName} 合并到 ${baseBranch} 时产生 git 冲突。`,
            `需求背景：${chg.id} ${chg.title} — ${chg.plan?.summary || chg.rawText || ''}`,
            '请查看 git status 和冲突标记，保留双方合理改动解决冲突，运行对应类型检查/编译校验无错后执行 git add -A && git -c commit.gpgsign=false commit --no-edit。',
            '如果遇到无法安全判定的高风险业务语义冲突，不要强行提交，请输出「NEED_HUMAN: <原因>」。',
          ].join('\n'),
          permissionMode: 'workspace-write',
          idleTimeoutMs: 120000,
          maxWallMs: 300000,
          cancelKey: `${pid}:lead:${chgId}:push`,
        });
        const unmerged = await runGit(repo.path, ['diff', '--name-only', '--diff-filter=U'], 10000);
        const stillConflicted = Boolean((unmerged.stdout || '').trim()) || /NEED_HUMAN:/i.test(conflictDsh.stdout || '');
        if (stillConflicted) {
          await runGit(repo.path, ['merge', '--abort'], 15000);
          return { ok: false, needsHuman: true, note: `需要人工介入解冲突：${String(conflictDsh.stdout || '').slice(-180)}` };
        }
        return { ok: true, resolvedByDsh: true };
      };

      // 2) Merge int/tsk-xxx into master (if ahead)
      let stepOk = true;
      if (t.intAhead > 0 && t.hasIntBranch) {
        const m1 = await mergeWithAutoResolve(intBranch, intBranch);
        if (!m1.ok) {
          stepOk = false;
          rep.needsHuman = Boolean(m1.needsHuman);
          rep.note = m1.note;
        }
      }
      // 3) Pull/merge origin/master into master so push won't reject non-fast-forward
      if (stepOk) {
        const behindRes = await runGit(repo.path, ['rev-list', '--count', `HEAD..origin/${baseBranch}`], 12000);
        const behind = behindRes.ok ? (Number(behindRes.stdout.trim()) || 0) : 0;
        if (behind > 0) {
          const m2 = await mergeWithAutoResolve(`origin/${baseBranch}`, `origin/${baseBranch}`);
          if (!m2.ok) {
            stepOk = false;
            rep.needsHuman = Boolean(m2.needsHuman);
            rep.note = m2.note;
          }
        }
      }

      // 4) Push to origin
      if (stepOk) {
        const pushRes = await runGit(repo.path, ['push', 'origin', baseBranch], 45000);
        if (pushRes.ok) {
          const head = await runGit(repo.path, ['rev-parse', '--short', 'HEAD'], 8000);
          rep.ok = true;
          rep.commit = head.ok ? head.stdout.trim() : '';
          rep.note = `已推送 origin/${baseBranch} (${rep.commit})`;
          // Best-effort cleanup of merged worktrees for this ticket
          if (t.intWorktreePath && fs.existsSync(t.intWorktreePath)) {
            await runGit(repo.path, ['worktree', 'remove', '--force', t.intWorktreePath], 15000);
          }
          await runGit(repo.path, ['branch', '-d', intBranch], 8000);
        } else {
          const errMsg = String(pushRes.stderr || pushRes.stdout || 'push 失败').slice(-220);
          rep.ok = false;
          rep.needsHuman = /403|401|Authentication|Permission|denied|protected/i.test(errMsg);
          rep.note = `推送失败：${errMsg}`;
        }
      }
      if (rep.needsHuman) needsHuman = true;
      repoResults.push(rep);
      appendTicketChat(pid, chgId, {
        role: 'tool',
        agent: 'PUSHER',
        phase: 'PUSH',
        toolName: `git-push:${repo.name}`,
        text: `${rep.ok ? '✅' : '⛔'} ${repo.name}:${baseBranch} — ${rep.note}`,
      });
    }

    const allPushed = targets.length === 0 || repoResults.every((r) => r.ok);
    const now = new Date().toISOString();
    let cleanedWorktrees = 0;
    if (allPushed) {
      // Clean up ALL integration & sub-card worktrees and merged branches across EVERY repo of this ticket
      // (including 0-commit sibling repos so 05 仓库 never accumulates zombie worktrees!)
      const wtBase = path.join(WORKTREES_DIR, pid);
      const pLower = discovered.parentTicketId.toLowerCase();
      const diskTicketDirs = fs.existsSync(wtBase)
        ? fs.readdirSync(wtBase).filter((n) => {
          const nl = n.toLowerCase();
          return nl.startsWith(`int-${pLower}-`) || nl.startsWith(`${pLower}-`);
        })
        : [];
      for (const item of discovered.repos) {
        const { repo, intBranch, intWorktreePath, cards } = item;
        const dirsToRemove = new Set();
        if (intWorktreePath) dirsToRemove.add(intWorktreePath);
        for (const c of (cards || [])) {
          if (c.repoId === repo.id && c.worktreePath) dirsToRemove.add(c.worktreePath);
          for (const rw of (c.repoWorktrees || [])) {
            if (rw.repoId === repo.id && rw.worktreePath) dirsToRemove.add(rw.worktreePath);
          }
        }
        for (const dn of diskTicketDirs) {
          if (dn.toLowerCase().endsWith(`-${repo.id.toLowerCase()}`)) {
            dirsToRemove.add(path.join(wtBase, dn));
          }
        }
        for (const wtDir of dirsToRemove) {
          if (fs.existsSync(wtDir)) {
            await runGit(repo.path, ['worktree', 'remove', '--force', wtDir], 15000);
            cleanedWorktrees += 1;
          }
        }
        await runGit(repo.path, ['worktree', 'prune'], 10000);
        await runGit(repo.path, ['branch', '-d', intBranch], 8000);
        for (const c of (cards || [])) {
          if (c.branch && c.branch !== item.baseBranch) {
            await runGit(repo.path, ['branch', '-d', c.branch], 8000);
          }
        }
      }
      chg.status = archive ? 'pushed' : 'verifying';
      chg.pushedAt = now;
      chg.delivery = {
        ...(chg.delivery || {}),
        branchPushedAt: chg.delivery?.branchPushedAt || now,
        mergedToMainAt: now,
        mergeCommits: repoResults.filter((r) => r.ok).map((r) => ({ repoId: r.repoId, repoName: r.repoName, branch: r.branch, commit: r.commit })),
        deployedAt: chg.delivery?.deployedAt || null,
        releasedAt: archive ? now : (chg.delivery?.releasedAt || null),
      };
      if (archive) {
        chg.archived = true;
        chg.archivedAt = now;
      }
      for (const c of discovered.cards) {
        c.column = 'done';
        c.signal = 'green';
        c.pushedToTestEnv = true;
        c.pushedAt = now;
        if (archive) {
          c.archived = true;
          c.archivedAt = now;
        }
      }
      await saveProjectBundle(bundle);
    }

    const summary = allPushed
      ? (targets.length
        ? (archive
          ? `✅ 需求 ${chg.id} 全部 ${targets.length} 个仓已合并推送至远端，需求卡与开发卡已自动归档：${repoResults.map((r) => `${r.repoName}(${r.commit || 'ok'})`).join('、')}${cleanedWorktrees ? `，已清理 ${cleanedWorktrees} 个临时 Worktree` : ''}。可前往 04 验收在测试服验证。`
          : `✅ 需求 ${chg.id} 全部 ${targets.length} 个仓已合并推送至远端（触发测试服构建）：${repoResults.map((r) => `${r.repoName}(${r.commit || 'ok'})`).join('、')}${cleanedWorktrees ? `，已清理 ${cleanedWorktrees} 个临时 Worktree` : ''}。可前往 04 验收在测试服进行验证。`)
        : (archive
          ? `✅ 需求 ${chg.id} 所有相关仓均已与远端同步，需求卡与开发卡已自动归档${cleanedWorktrees ? `并清理 ${cleanedWorktrees} 个临时 Worktree` : ''}。`
          : `✅ 需求 ${chg.id} 所有相关仓均已推送并与远端同步${cleanedWorktrees ? `（已清理 ${cleanedWorktrees} 个临时 Worktree）` : ''}，可前往 04 验收在测试服验证。`))
      : `⛔ 部分仓库推送未完成（${needsHuman ? '需人工处理权限或高风险冲突' : '请查看详情'}）：${repoResults.filter((r) => !r.ok).map((r) => `${r.repoName}: ${r.note}`).join(' ; ')}`;

    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'PUSHER',
      phase: allPushed ? (archive ? 'DONE' : 'VERIFY') : 'PUSH',
      text: summary,
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'smart_push',
      agent: 'PUSHER',
      kind: 'push',
      summary,
      meta: { ok: allPushed, needsHuman, archive, repos: repoResults },
    });
    recordUserOp?.(bundle, `ONE-BUTTON PUSH ${chg.id}: ${allPushed ? 'OK' : 'PARTIAL'}`);
    setLeadRuntime(pid, chgId, { running: false, phase: allPushed ? (archive ? 'DONE' : 'VERIFY') : 'PUSH', activeAction: '' });
    return { ok: allPushed, needsHuman, repos: repoResults, summary, project: bundle };
  }

  // ── Ticket Lead Master Chat Turn (with non-blocking steering queue when Blueprint is running)
  async function sendLeadMessage({ pid, chgId, text, interrupt = false, clientMsgId = '' }) {
    const bundle = await loadProjectBundle(pid);
    const chg = (bundle.changes || []).find((c) => c.id === chgId);
    if (!chg) throw new Error(`未找到变更单 ${chgId}`);
    if (!dshAvailable()) throw new Error('本机未检测到 DeepSeek Harness，无法启动主控对话');

    const k = leadKey(pid, chgId);
    const bpActive = activeBlueprints.get(k);
    const prev = getLeadRuntime(pid, chgId);

    // Non-blocking steering queue when Blueprint autonomous loop or Lead is actively running and interrupt is false
    if ((bpActive || prev.running) && !interrupt) {
      const q = await enqueueSteering({ pid, chgId, text, clientMsgId });
      const fresh = await loadProjectBundle(pid);
      return {
        ok: true,
        queued: true,
        messageId: q.messageId,
        position: q.position,
        reply: `已加入转向队列（第 ${q.position} 位），将在当前原子步骤完成后自动注入主控上下文。`,
        state: getLeadStatePayload(pid, chgId, fresh),
        project: fresh,
      };
    }

    const cancelKey = `${pid}:lead:${chgId}`;
    if (prev.running && interrupt) {
      if (bpActive) await pauseBlueprint({ pid, chgId, runId: bpActive.runId, silent: true });
      cancelActiveDshRun(cancelKey);
      appendTicketTimeline(pid, chgId, { stage: prev.phase || 'lead', agent: 'LEAD', kind: 'interrupt', summary: `用户打断主控并插入新指令：${String(text).slice(0, 80)}` });
      appendTicketChat(pid, chgId, { role: 'system', agent: 'LEAD', phase: prev.phase, text: '⏸ 已打断上一轮操作，主控保留原会话记忆立即响应你的新指令。' });
      await new Promise((r) => setTimeout(r, 350));
    }

    appendTicketChat(pid, chgId, { role: 'user', agent: 'USER', phase: prev.phase, text: String(text || '').trim() });

    const rootCwd = resolveProjectRootDir ? resolveProjectRootDir(bundle) : ((bundle.rootPath && fs.existsSync(bundle.rootPath)) ? bundle.rootPath : process.cwd());
    const discovered = await discoverTicketRepos(pid, bundle, chg);
    const snapshot = readTicketArtifact(pid, chgId, 'env-snapshot.json');
    const decisions = readTicketDecisions(pid, chgId);
    const cardsSummary = discovered.cards.map((c) => {
      const rName = (bundle.repos || []).find((x) => x.id === c.repoId)?.name || c.repoId;
      return `- ${c.id} [${c.column}] (${rName}) ${c.title} | wt=${c.worktreePath || '-'}`;
    }).join('\n') || '（暂无已拆任务卡）';

    const recentChat = readTicketChat(pid, chgId, 10)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-6)
      .map((m) => `[${m.role === 'user' ? '用户' : (m.agent || 'LEAD')}] ${String(m.text || '').slice(0, 180)}`)
      .join('\n');

    let sid = (chg.dshSessionCwd === rootCwd && chg.dshSessionId) ? chg.dshSessionId : '';
    const prompt = [
      `你是当前需求单 ${chg.id}「${chg.title}」的持久化主控 Agent（Ticket Lead），左侧看板和验收台是你向人类展示记录的玻璃盒，用户可随时在侧边主对话里打断你或给你下新指令。`,
      `全仓根目录（全仓 25 仓视野）：${rootCwd}`,
      `原始主票：${discovered.parentTicketId} · 集成分支：${discovered.intBranch}`,
      `当前需求背景：${chg.rawText || chg.title}\n方案摘要：${chg.plan?.summary || '待收敛'}`,
      decisions.length ? `已落盘的拍板决策：\n${decisions.slice(-6).map((d) => `- R${d.round} ${d.question}: ${d.chosenText}`).join('\n')}` : '',
      `当前 03 看板任务卡与 Worktree：\n${cardsSummary}`,
      discovered.repos.length ? `本票集成 Worktree 路径：\n${discovered.repos.map((r) => `- ${r.repo.name}: ${r.intWorktreePath || r.repo.path} (branch=${r.intBranch})`).join('\n')}` : '',
      snapshot ? `最新环境快照：ok=${snapshot.ok}, verifyMode=${snapshot.verifyMode}, adminBffLive=${Boolean(snapshot.localBackends?.admin?.live)}` : '',
      (!sid && recentChat) ? `最近主控对话记录（用于无缝延续上下文）：\n${recentChat}` : '',
      '透明直播规范（非常重要）：',
      '- 始终用简洁自然的中文告诉用户「你正在做什么、在哪个文件/卡片上写什么、下一步准备干什么」；',
      '- 如需实时把动作投影到左侧看板，可在回复中输出以下单行标签（系统会自动执行并刷新界面）：',
      '  - `[PHASE:PLAN|SPEC|TDD|DEV|REVIEW|CONVERGE|VERIFY|PUSH]` 更新当前主控阶段',
      '  - `[ACTION:SPLIT_CARD repo=<仓名> title=<卡片标题>]` 在 03 看板拆出并展示新 Spec 卡',
      '  - `[ACTION:STAGE card=<TSK-ID> col=<to_spec|to_tdd|in_dev|to_review|to_test|done> note=<一句话说明>]` 推进某张卡到指定列',
      '  - `[ACTION:CONVERGE_BOOT]` 触发 Stage 2→3 合流起全栈并刷新环境快照',
      '  - `[ACTION:SMART_PUSH]` 触发 Stage 4 一键全仓智能推送',
      '---',
      `用户最新消息：${String(text || '').trim()}`,
    ].filter(Boolean).join('\n\n');

    setLeadRuntime(pid, chgId, {
      running: true,
      phase: prev.phase || 'DEV',
      agent: 'LEAD',
      activeAction: '主控 DSH 正在思考与执行…',
      startedAt: Date.now(),
    });

    const triggeredActions = new Set();
    let lastThinkAt = 0;

    const handleLiveTags = async (chunkText) => {
      const s = String(chunkText || '');
      const pm = s.match(/\[PHASE:(PLAN|SPEC|TDD|DEV|REVIEW|CONVERGE|VERIFY|PUSH)\]/i);
      if (pm) {
        const nextP = pm[1].toUpperCase();
        setLeadRuntime(pid, chgId, { phase: nextP });
      }
      // Parse [ACTION:STAGE card=... col=... note=...]
      const stageRe = /\[ACTION:STAGE\s+card=([^\s\]]+)\s+col=([a-z_]+)(?:\s+note=([^\]]+))?\]/gi;
      let m;
      while ((m = stageRe.exec(s)) !== null) {
        const key = `stage:${m[1]}:${m[2]}`;
        if (triggeredActions.has(key)) continue;
        triggeredActions.add(key);
        const card = (bundle.kanban?.cards || []).find((c) => c.id.toLowerCase() === m[1].toLowerCase());
        if (card) {
          card.column = m[2];
          const noteTxt = (m[3] || '').trim();
          if (noteTxt) {
            card.logs = [...(card.logs || []), { at: new Date().toISOString(), step: m[2], engine: 'TICKET-LEAD', text: noteTxt }];
          }
          await saveProjectBundle(bundle).catch(() => {});
          appendTicketTimeline(pid, chgId, { stage: m[2], agent: 'LEAD', kind: 'status', cardId: card.id, summary: `看板投影：${card.id} → ${m[2]} ${noteTxt}` });
        }
      }
      // Parse [ACTION:SPLIT_CARD repo=... title=...]
      const splitRe = /\[ACTION:SPLIT_CARD\s+repo=([^\s\]]+)\s+title=([^\]]+)\]/gi;
      while ((m = splitRe.exec(s)) !== null) {
        const key = `split:${m[1]}:${m[2]}`;
        if (triggeredActions.has(key)) continue;
        triggeredActions.add(key);
        const repoName = m[1].trim();
        const title = m[2].trim();
        const splitRes = await materializeChangeCards({
          pid,
          bundle,
          chg,
          splits: [{ repoName, title, allowPaths: ['src/'] }],
          column: 'to_spec',
          step: 'lead_split',
          sourceLabel: 'Ticket Lead',
          logText: `由主控对话实时拆出 Spec 卡：${title}`,
          createWorktree: true,
        }).catch(() => null);
        if (splitRes?.cards?.length) {
          chg.linkedTaskIds = [...new Set([...(chg.linkedTaskIds || []), ...splitRes.cards.map((c) => c.id)])];
          await saveProjectBundle(bundle).catch(() => {});
          appendTicketTimeline(pid, chgId, { stage: 'matt_pocock', agent: 'LEAD', kind: 'dispatch', cardId: splitRes.cards[0].id, summary: `主控拆出新卡 ${splitRes.cards.map((c) => c.id).join(', ')} (${repoName})` });
        }
      }
    };

    const leadAddDirs = (() => {
      const dirs = new Set();
      const wtRoot = path.join(WORKTREES_DIR, pid);
      if (fs.existsSync(wtRoot)) dirs.add(wtRoot);
      for (const item of (discovered?.repos || [])) {
        if (item.intWorktreePath && fs.existsSync(item.intWorktreePath)) dirs.add(item.intWorktreePath);
        for (const c of (item.cards || [])) {
          if (c.worktreePath && fs.existsSync(c.worktreePath)) dirs.add(c.worktreePath);
          for (const rw of (c.repoWorktrees || [])) {
            if (rw.worktreePath && fs.existsSync(rw.worktreePath)) dirs.add(rw.worktreePath);
          }
        }
      }
      return [...dirs];
    })();

    const runLeadTurn = (resumeSid) => runDshHeadless({
      cwd: rootCwd,
      prompt,
      sessionId: resumeSid,
      permissionMode: 'workspace-write',
      reasoningEffort: 'high',
      extraAddDirs: leadAddDirs,
      idleTimeoutMs: 240000,
      maxWallMs: 1800000,
      cancelKey,
      onEvent: (ev) => {
        if (ev.type === 'session' && ev.sessionId) sid = String(ev.sessionId);
        if (ev.type === 'tool_call') {
          const inp = ev.input || {};
          const rawTarget = String(inp.file_path || inp.path || inp.pattern || inp.command || '').replace(/^\s*cd\s+[^\s;&|]+\s*&&\s*/i, '');
          const target = rawTarget.slice(0, 64);
          setLeadRuntime(pid, chgId, { activeAction: `正在调用 ${ev.tool}: ${target}` });
          appendTicketChat(pid, chgId, {
            role: 'tool',
            agent: 'LEAD',
            phase: getLeadRuntime(pid, chgId).phase,
            toolName: String(ev.tool || 'tool'),
            text: `${ev.tool} → ${target || '(执行中)'}`,
          });
        } else if (ev.type === 'thinking' && ev.text && Date.now() - lastThinkAt > 5000) {
          lastThinkAt = Date.now();
          setLeadRuntime(pid, chgId, { activeAction: `思考：${String(ev.text).replace(/\s+/g, ' ').trim().slice(0, 56)}…` });
        }
      },
    });

    let dshRes = await runLeadTurn(sid);
    if (!dshRes.ok && !dshRes.cancelled && /was recorded in\s+"[^"]+",\s+not\s+"[^"]+"/i.test(dshRes.stderr || '')) {
      sid = '';
      dshRes = await runLeadTurn('');
    }
    if (dshRes.sessionId) sid = dshRes.sessionId;
    if (sid) {
      chg.dshSessionId = sid;
      chg.dshSessionCwd = rootCwd;
      await saveProjectBundle(bundle).catch(() => {});
    }

    const replyText = dshRes.cancelled
      ? '⏸ 本轮执行已被打断。'
      : (String(dshRes.stdout || '').trim() || (dshRes.ok ? '已完成本轮处理。' : `执行异常退出(${dshRes.code})：${String(dshRes.stderr || '').slice(-200)}`));

    await handleLiveTags(replyText);

    const cleanedReply = replyText.replace(/\[(?:PHASE|ACTION):[^\]]+\]\s*/gi, '').trim() || replyText;
    appendTicketChat(pid, chgId, {
      role: 'assistant',
      agent: 'LEAD',
      phase: getLeadRuntime(pid, chgId).phase,
      text: cleanedReply,
      sessionId: sid,
    });
    appendTicketTimeline(pid, chgId, {
      stage: getLeadRuntime(pid, chgId).phase || 'lead',
      agent: 'LEAD',
      kind: dshRes.cancelled ? 'interrupt' : 'status',
      summary: cleanedReply.replace(/\s+/g, ' ').slice(0, 140),
      meta: { toolCalls: dshRes.toolCalls, sessionId: sid },
    });

    // Follow-up triggers if Lead requested CONVERGE_BOOT or SMART_PUSH
    let postAction = null;
    if (!dshRes.cancelled && /\[ACTION:CONVERGE_BOOT\]/i.test(replyText)) {
      postAction = await convergeAndBootTicket({ pid, chgId, bundle });
    } else if (!dshRes.cancelled && /\[ACTION:SMART_PUSH\]/i.test(replyText)) {
      setLeadRuntime(pid, chgId, { running: false, activeAction: '' });
      postAction = { pushed: false, message: '发布由你决定，请在验收后手动确认推送。' };
      appendTicketChat(pid, chgId, { role:'assistant', agent:'LEAD', phase:'TEST', text:postAction.message });
    } else {
      setLeadRuntime(pid, chgId, { running: false, activeAction: '' });
    }

    const freshBundle = await loadProjectBundle(pid);
    return {
      ok: Boolean(dshRes.ok && !dshRes.cancelled),
      cancelled: Boolean(dshRes.cancelled),
      sessionId: sid,
      reply: cleanedReply,
      postAction,
      state: getLeadStatePayload(pid, chgId, freshBundle),
      project: freshBundle,
    };
  }

  function interruptLead(pid, chgId) {
    const stopped = cancelActiveDshRun(`${pid}:lead:${chgId}`);
    if (stopped) {
      appendTicketTimeline(pid, chgId, { stage: getLeadRuntime(pid, chgId).phase || 'lead', agent: 'LEAD', kind: 'interrupt', summary: '用户手动暂停主控对话' });
      appendTicketChat(pid, chgId, { role: 'system', agent: 'LEAD', text: '■ 已暂停主控当前动作，你可以直接发新指令继续。' });
      setLeadRuntime(pid, chgId, { running: false, activeAction: '' });
    }
    return { ok: true, stopped };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ENGR v3 Phase 1: Deterministic Blueprint Autonomous Loop + Steering Queue
  // ═══════════════════════════════════════════════════════════════════════════

  function matchingCardsForChange(bundle, chgId, cardId = '') {
    const chg = (bundle?.changes || []).find((c) => c.id === chgId);
    const cards = (bundle?.kanban?.cards || []).filter((c) => c && !c.archived && (
      (cardId && c.id === cardId)
      || c.changeId === chgId
      || (chg?.linkedTaskIds || []).includes(c.id)
    ));
    return cards;
  }

  async function projectAutonomyToCards(pid, chgId, state, extra = {}) {
    const bundle = await loadProjectBundle(pid);
    if (!bundle) return null;
    const cards = matchingCardsForChange(bundle, chgId, state?.cardId || '');
    const now = new Date().toISOString();
    for (const c of cards) {
      c.blueprintVersion = 1;
      c.autonomyState = state.autonomyState;
      c.phase = state.phase;
      c.loopCount = state.loopCount;
      c.errorFingerprints = state.errorFingerprints || {};
      c.steeringQueue = state.steeringQueue || [];
      c.triageDecision = state.triageDecision || null;
      c.featureIds = state.featureIds || c.featureIds || [];
      c.runId = state.runId || c.runId || '';
      c.evidenceRef = state.evidenceRef || '';
      c.lastHeartbeatAt = now;
      if (extra.column) c.column = extra.column;
      if (extra.logText) {
        c.logs = [...(c.logs || []).slice(-60), {
          at: now,
          step: state.phase || c.column || 'dev',
          engine: extra.engine || 'BLUEPRINT',
          text: String(extra.logText).slice(0, 320),
        }];
      }
    }
    await saveProjectBundle(bundle).catch(() => {});
    return bundle;
  }

  async function freezeChangeFeatureContract({ pid, chgId, bundle: optBundle = null, rawFeatures = null, forceNewRevision = false }) {
    const bundle = optBundle || await loadProjectBundle(pid);
    const chg = (bundle?.changes || []).find((c) => c.id === chgId);
    if (!chg) return { ok: false, error: `未找到变更单 ${chgId}` };

    const existing = readFeatureContract(pid, chgId);
    const res = buildFrozenFeatureContract({ change: chg, existingContract: existing, rawFeatures, forceNewRevision });
    if (!res.ok) return res;

    await writeFeatureContract(pid, chgId, res.contract);

    // Record base commits per touched repo in contract.json
    const discovered = await discoverTicketRepos(pid, bundle, chg);
    const baseCommits = {};
    for (const r of discovered.repos || []) {
      const wt = r.intWorktreePath || r.repo?.path;
      if (wt && fs.existsSync(wt)) {
        const h = await runGit(wt, ['rev-parse', 'HEAD'], 5000).catch(() => ({ ok: false }));
        if (h.ok) baseCommits[r.repo.id] = h.stdout.trim();
      }
    }
    const prevMeta = readTicketArtifact(pid, chgId, 'contract.json') || {};
    await writeTicketArtifact(pid, chgId, 'contract.json', {
      ...prevMeta,
      changeId: chgId,
      title: chg.title,
      revision: res.contract.revision,
      featuresHash: res.featuresHash,
      baseCommits: Object.keys(baseCommits).length ? baseCommits : (prevMeta.baseCommits || {}),
    });

    const featureIds = (res.contract.features || []).map((f) => f.id);
    for (const c of matchingCardsForChange(bundle, chgId)) {
      c.blueprintVersion = 1;
      c.featureIds = featureIds;
      if (!c.autonomyState) c.autonomyState = 'idle';
    }
    await saveProjectBundle(bundle).catch(() => {});

    return { ok: true, reused: res.reused, contract: res.contract, featuresHash: res.featuresHash, revision: res.contract.revision };
  }

  async function enqueueSteering({ pid, chgId, text, clientMsgId = '' }) {
    const clean = String(text || '').trim();
    if (!clean) throw Object.assign(new Error('转向指令不能为空'), { status: 400 });
    const state = readAutonomyState(pid, chgId) || {
      changeId: chgId,
      blueprintVersion: 1,
      autonomyState: getLeadRuntime(pid, chgId).running ? 'running' : 'idle',
      phase: 'dev',
      loopCount: 0,
      errorFingerprints: {},
      steeringQueue: [],
      triageDecision: null,
      runId: '',
    };
    state.steeringQueue = Array.isArray(state.steeringQueue) ? state.steeringQueue : [];

    if (clientMsgId) {
      const dupIdx = state.steeringQueue.findIndex((m) => m.clientMsgId === clientMsgId);
      if (dupIdx >= 0) {
        return { queued: true, messageId: state.steeringQueue[dupIdx].id, position: dupIdx + 1, deduplicated: true };
      }
    }

    const msg = {
      id: `ST-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      clientMsgId: clientMsgId || '',
      text: clean.slice(0, 1200),
      createdAt: new Date().toISOString(),
      status: 'queued',
    };
    state.steeringQueue.push(msg);
    await writeAutonomyState(pid, chgId, state);
    await projectAutonomyToCards(pid, chgId, state);

    appendTicketChat(pid, chgId, {
      role: 'user',
      agent: 'USER',
      phase: state.phase || 'dev',
      text: `[转向队列] ${msg.text}`,
    });
    appendTicketTimeline(pid, chgId, {
      stage: 'steering',
      agent: 'USER',
      kind: 'decision',
      summary: `加入转向队列：${msg.text.slice(0, 90)}`,
    });

    const queuedPos = state.steeringQueue.filter((m) => m.status === 'queued').length;
    return { queued: true, messageId: msg.id, position: queuedPos };
  }

  async function pauseBlueprint({ pid, chgId, runId = '', silent = false }) {
    const k = leadKey(pid, chgId);
    const active = activeBlueprints.get(k);
    let stopped = false;
    if (active && (!runId || active.runId === runId)) {
      active.controller.abort();
      stopped = true;
    }
    const dshStopped = cancelActiveDshRun(`${pid}:blueprint:${chgId}`) || cancelActiveDshRun(`${pid}:lead:${chgId}`);
    stopped = stopped || dshStopped;

    const state = readAutonomyState(pid, chgId) || {
      changeId: chgId,
      blueprintVersion: 1,
      autonomyState: 'paused',
      phase: 'dev',
      loopCount: 0,
      errorFingerprints: {},
      steeringQueue: [],
      runId: runId || active?.runId || '',
    };
    state.autonomyState = 'paused';
    state.pauseReason = '用户手动紧急暂停（Worktree 现场已完整保留）';
    await writeAutonomyState(pid, chgId, state);
    await projectAutonomyToCards(pid, chgId, state, { logText: '⏸ 已紧急暂停，Worktree 现场完整保留' });
    setLeadRuntime(pid, chgId, { running: false, activeAction: '' });

    if (!silent) {
      appendTicketTimeline(pid, chgId, { stage: state.phase || 'dev', agent: 'LEAD', kind: 'interrupt', summary: '用户点击紧急暂停，已保留 Worktree 现场' });
      appendTicketChat(pid, chgId, { role: 'system', agent: 'LEAD', phase: state.phase, text: '⏸ 已触发紧急暂停，所有子进程已终止且 Worktree 未做任何清理或重置，随时可点击「保留现场继续」。' });
    }
    return { ok: true, stopped, state, worktreePreserved: true };
  }

  async function startBlueprint({ pid, chgId, cardId = '', resumeNote = '' }) {
    const k = leadKey(pid, chgId);
    if (activeBlueprints.has(k)) {
      throw Object.assign(new Error('该需求已有正在运行的 Blueprint 自治闭环，请通过转向队列发消息或先紧急暂停'), { status: 409 });
    }
    const bundle = await loadProjectBundle(pid);
    const chg = (bundle?.changes || []).find((c) => c.id === chgId);
    if (!chg) throw Object.assign(new Error(`未找到变更单 ${chgId}`), { status: 404 });

    // Ensure frozen features.json exists before starting autonomy
    const frozen = await freezeChangeFeatureContract({ pid, chgId, bundle });
    if (!frozen.ok) {
      throw Object.assign(new Error(frozen.error || '契约冻结失败，禁止启动自治闭环'), { status: 422 });
    }

    const runId = `bp_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const prevAutonomy = readAutonomyState(pid, chgId);
    const state = {
      changeId: chgId,
      cardId: cardId || matchingCardsForChange(bundle, chgId)[0]?.id || '',
      blueprintVersion: 1,
      runId,
      autonomyState: 'running',
      phase: 'dev',
      loopCount: 0,
      maxLoops: 4,
      featuresHash: frozen.featuresHash,
      contractRevision: frozen.revision,
      featureIds: (frozen.contract.features || []).map((f) => f.id),
      errorFingerprints: {},
      steeringQueue: Array.isArray(prevAutonomy?.steeringQueue) ? prevAutonomy.steeringQueue : [],
      triageDecision: null,
      evidenceRef: '',
      attempts: [],
      startedAt: new Date().toISOString(),
    };

    if (resumeNote) {
      state.steeringQueue.push({
        id: `ST-${Date.now().toString(36)}`,
        text: String(resumeNote).trim().slice(0, 1200),
        createdAt: new Date().toISOString(),
        status: 'queued',
      });
    }

    const controller = new AbortController();
    activeBlueprints.set(k, { runId, controller, startedAt: Date.now() });
    await writeAutonomyState(pid, chgId, state);
    await projectAutonomyToCards(pid, chgId, state, { column: 'in_dev', logText: `▶ 启动 Blueprint 确定性自治闭环 (${runId})` });
    setLeadRuntime(pid, chgId, { running: true, phase: 'DEV', agent: 'LEAD', activeAction: 'Blueprint 自治闭环启动中…', startedAt: Date.now() });

    appendTicketTimeline(pid, chgId, {
      stage: 'blueprint',
      agent: 'LEAD',
      kind: 'status',
      cardId: state.cardId,
      summary: `启动 Blueprint 确定性自治闭环（冻结 ${state.featureIds.length} 条验收契约，上限 4 轮）`,
    });

    // Run asynchronously so POST returns 202 immediately
    void runBlueprintLoop({ pid, chgId, runId, state, controller }).finally(() => {
      const cur = activeBlueprints.get(k);
      if (cur && cur.runId === runId) activeBlueprints.delete(k);
    });

    return { ok: true, runId, state };
  }

  async function resumeBlueprint({ pid, chgId, optionId = '', text = '' }) {
    const note = [optionId ? `[人工决策:${optionId}]` : '', String(text || '').trim()].filter(Boolean).join(' ');
    return startBlueprint({ pid, chgId, resumeNote: note });
  }

  async function runBlueprintLoop({ pid, chgId, runId, state, controller }) {
    const { signal } = controller;
    const cancelKey = `${pid}:blueprint:${chgId}`;

    const isStaleRun = () => signal.aborted || activeBlueprints.get(leadKey(pid, chgId))?.runId !== runId;

    const persistProgress = async (patch = {}, cardExtra = {}) => {
      if (isStaleRun()) return false;
      // Preserve any steeringQueue messages enqueued concurrently to disk while DSH was running!
      const diskState = readAutonomyState(pid, chgId);
      if (Array.isArray(diskState?.steeringQueue) && diskState.steeringQueue.length) {
        const curIds = new Set((state.steeringQueue || []).map((m) => m.id));
        for (const dm of diskState.steeringQueue) {
          if (dm?.id && !curIds.has(dm.id)) {
            state.steeringQueue = [...(state.steeringQueue || []), dm];
          }
        }
      }
      Object.assign(state, patch);
      await writeAutonomyState(pid, chgId, state);
      await projectAutonomyToCards(pid, chgId, state, cardExtra);
      setLeadRuntime(pid, chgId, {
        running: state.autonomyState === 'running',
        phase: String(state.phase || 'DEV').toUpperCase(),
        activeAction: cardExtra.logText || `第 ${state.loopCount}/4 轮 · ${state.phase}`,
      });
      return true;
    };

    try {
      let bundle = await loadProjectBundle(pid);
      const chg = (bundle?.changes || []).find((c) => c.id === chgId);
      const discovered = await discoverTicketRepos(pid, bundle, chg);
      const primaryEntry = discovered.repos?.[0] || null;
      const primaryCard = matchingCardsForChange(bundle, chgId, state.cardId)[0] || null;
      const primaryWorktree = (primaryCard?.worktreePath && fs.existsSync(primaryCard.worktreePath))
        ? primaryCard.worktreePath
        : (primaryEntry?.intWorktreePath || primaryEntry?.repo?.path || bundle?.repos?.[0]?.path || '');
      const primaryRepo = primaryEntry?.repo || (bundle?.repos || []).find((r) => r.id === primaryCard?.repoId) || bundle?.repos?.[0] || null;

      if (!primaryWorktree || !fs.existsSync(primaryWorktree)) {
        throw new Error('未找到可用的隔离 Worktree 或仓库目录，无法运行自治闭环');
      }

      const contractMeta = readTicketArtifact(pid, chgId, 'contract.json') || {};
      const baseCommit = (primaryRepo?.id && contractMeta.baseCommits?.[primaryRepo.id]) || 'HEAD';
      let pendingRepair = null;

      while (state.loopCount < 4 && !isStaleRun()) {
        state.loopCount += 1;
        await persistProgress({ phase: 'dev' }, { column: 'in_dev', logText: `第 ${state.loopCount}/4 轮：准备上下文与转向指令` });

        // 1. Consume pending steering queue (FIFO)
        const freshState = readAutonomyState(pid, chgId);
        if (Array.isArray(freshState?.steeringQueue)) {
          state.steeringQueue = freshState.steeringQueue;
        }
        const pendingSteering = (state.steeringQueue || []).filter((m) => m.status === 'queued');
        let steeringBlock = '';
        if (pendingSteering.length) {
          steeringBlock = pendingSteering.map((m, i) => `${i + 1}. ${m.text}`).join('\n');
          for (const m of pendingSteering) m.status = 'applied';
          await persistProgress({}, { logText: `已注入 ${pendingSteering.length} 条人类转向指令` });
        }

        // 2. Execute dev / targeted repair turn via DSH
        const frozenContract = readFeatureContract(pid, chgId);
        let gateFailure = null;
        if (pendingRepair?.category === 'env') {
          await persistProgress({ phase: 'smoke' }, { logText: `环境自愈：尝试恢复沙箱/服务后重跑门禁 (${pendingRepair.reason})` });
          const sbEngine = typeof getSandboxEngine === 'function' ? getSandboxEngine() : null;
          if (sbEngine) {
            try {
              const sb = await sbEngine.getSandboxStatus({ pid, bundle });
              if (sb && !sb.legacyBoriq && sb.hasManifest && sb.phase !== 'ready') {
                await sbEngine.startUpOrRebuild({ pid, bundle, mode: 'up' });
                await new Promise((r) => setTimeout(r, 4000));
              }
            } catch {}
          }
        } else if (dshAvailable()) {
          const isRepair = Boolean(pendingRepair);
          const wsRoot = resolveProjectRootDir ? resolveProjectRootDir(bundle) : ((bundle.rootPath && fs.existsSync(bundle.rootPath)) ? bundle.rootPath : process.cwd());
          const allWtPaths = [...new Set([
            primaryWorktree,
            ...(Array.isArray(primaryCard?.repoWorktrees) ? primaryCard.repoWorktrees.map((w) => w.worktreePath) : []),
            ...(discovered?.repos || []).map((r) => r.intWorktreePath),
          ].filter((p) => p && fs.existsSync(p)))];
          const wtListText = (Array.isArray(primaryCard?.repoWorktrees) && primaryCard.repoWorktrees.length
            ? primaryCard.repoWorktrees.map((w) => `- [${w.repoName}] 分支=${w.branch || ''} · 写入目录=${w.worktreePath}`)
            : [`- [${primaryRepo?.name || primaryCard?.repoId || ''}] 写入目录=${primaryWorktree}`]).join('\n');
          let bpSid = (chg.dshSessionCwd === wsRoot && chg.dshSessionId)
            ? chg.dshSessionId
            : ((chg.blueprintSessionCwd === wsRoot && chg.blueprintSessionId) ? chg.blueprintSessionId : '');
          const resumingFrom02 = Boolean(bpSid);

          const prompt = [
            resumingFrom02
              ? `【03 落地 · 续跑同一 DSH 主会话（第 ${state.loopCount}/4 轮）】用户已确认拍板，现在由你直接完成真实代码实现与自测验证。`
              : `你是 ReinLab ENGR 主控 DSH（第 ${state.loopCount}/4 轮）。全仓只读目录：${wsRoot}`,
            `【隔离写入目录（所有文件改动必须且只能写入以下 Worktree 目录，严禁直接修改 ${wsRoot} 下的主仓 master！）】：\n${wtListText}`,
            `需求：${chg.id} ${chg.title}`,
            chg.rawText ? `原始需求：${chg.rawText}` : '',
            `验收标准契约 (features.json，严禁篡改该文件或删减/.skip既有测试)：\n${JSON.stringify(frozenContract?.features || [], null, 2)}`,
            steeringBlock ? `【人类最新转向指令（必须严格落实）】：\n${steeringBlock}` : '',
            isRepair
              ? `【上轮门禁失败分诊 (${pendingRepair.category}) — 请追查真实根因并定点修复】：\n根因：${pendingRepair.reason}\n修复动作：${pendingRepair.action}\n错误摘要：\n${String(pendingRepair.tail || '').slice(-2200)}`
              : [
                '【原生自治开发要求】：',
                '1. 像在终端里独立交付高质量修复一样工作：先核实完整根因链（前端排版/出界问题务必向上排查父级 Layout / Workspace 宿主容器 / flex min-width:0 / overflow；接口问题追查前端 → BFF → 底层服务），不要盲从过早假设；',
                '2. 直接在隔离 Worktree 内完成全部必要代码改动与针对性测试；',
                '3. 改完后在 Worktree 内亲自跑通对应的类型检查 / 编译构建 / 单测，确认真正解决后再汇报。',
              ].join('\n'),
            '完成后用 2~3 句话清晰汇报：真实根因、改动文件与实际自测结果。',
          ].filter(Boolean).join('\n\n');

          await persistProgress({ phase: 'dev' }, { logText: isRepair ? `第 ${state.loopCount}/4 轮：按分诊结论定点修复 (${pendingRepair.category})` : `第 ${state.loopCount}/4 轮：${resumingFrom02 ? `续跑 02 主控 DSH (${bpSid.slice(0, 8)})` : '主控 DSH (high) 实现与自测'}` });
          const runBpDsh = (resumeSid) => runDshHeadless({
            cwd: wsRoot,
            prompt,
            sessionId: resumeSid,
            permissionMode: 'workspace-write',
            reasoningEffort: 'high',
            extraAddDirs: allWtPaths,
            idleTimeoutMs: 240000,
            maxWallMs: 1200000,
            cancelKey,
            onEvent: (ev) => {
              if (ev.type === 'tool_call') {
                const inp = ev.input || {};
                const target = String(inp.file_path || inp.path || inp.command || ev.tool || '').replace(`${wsRoot}/`, '').slice(0, 64);
                setLeadRuntime(pid, chgId, { running: true, phase: 'DEV', activeAction: `第 ${state.loopCount}/4 轮 · ${ev.tool}: ${target}` });
                appendTicketChat(pid, chgId, {
                  role: 'tool',
                  agent: 'BUILDER',
                  phase: 'DEV',
                  toolName: String(ev.tool || 'tool'),
                  text: `${ev.tool} → ${target || '(执行中)'}`,
                });
              }
            },
          });
          let dshRes = await runBpDsh(bpSid);
          if (!dshRes.ok && !dshRes.cancelled && /was recorded in\s+"[^"]+",\s+not\s+"[^"]+"/i.test(dshRes.stderr || '')) {
            bpSid = '';
            dshRes = await runBpDsh('');
          }
          // Transparent 2x transport-level retry on transient network/gateway disconnects (does NOT consume circuit-breaker loops!)
          const TRANSIENT_TRANSPORT_RE = /TRANSPORT:|Connection error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|\b502\b|\b503\b|\b504\b/i;
          for (let retry = 1; retry <= 2 && !dshRes.ok && !dshRes.cancelled && !isStaleRun(); retry += 1) {
            const errText = `${dshRes.stderr || ''}\n${dshRes.stdout || ''}`;
            if (!TRANSIENT_TRANSPORT_RE.test(errText)) break;
            const waitMs = retry === 1 ? 2200 : 5000;
            appendTicketTimeline(pid, chgId, {
              stage: 'dev',
              agent: 'LEAD',
              kind: 'status',
              cardId: state.cardId,
              summary: `检测到模型传输层瞬时抖动，${Math.round(waitMs / 1000)}s 后自动静默重试（第 ${retry}/2 次，不计入熔断）`,
            });
            setLeadRuntime(pid, chgId, { running: true, phase: 'DEV', activeAction: `网络抖动，自动重试 (${retry}/2)…` });
            await new Promise((r) => setTimeout(r, waitMs));
            if (isStaleRun()) return;
            dshRes = await runBpDsh(dshRes.sessionId || bpSid);
          }
          if (isStaleRun() || dshRes.cancelled) return;
          if (dshRes.sessionId) {
            chg.dshSessionId = dshRes.sessionId;
            chg.dshSessionCwd = wsRoot;
            chg.blueprintSessionId = dshRes.sessionId;
            chg.blueprintSessionCwd = wsRoot;
            if (primaryCard) {
              primaryCard.dshSessionId = dshRes.sessionId;
              primaryCard.dshSessionCwd = wsRoot;
            }
            await saveProjectBundle(bundle).catch(() => {});
          }
          appendTicketChat(pid, chgId, {
            role: 'assistant',
            agent: 'LEAD',
            phase: 'DEV',
            text: dshRes.ok
              ? `[第 ${state.loopCount}/4 轮实现] ${String(dshRes.stdout || '已完成本轮改码').trim().slice(0, 600)}`
              : `[第 ${state.loopCount}/4 轮执行异常 exit=${dshRes.code}] ${String(dshRes.stderr || dshRes.stdout || '').slice(-320)}`,
          });
          if (!dshRes.ok) {
            gateFailure = {
              gate: 'dev',
              errorCode: `DSH_EXIT_${dshRes.code}`,
              summary: `DSH 编码回合异常退出 (${dshRes.code})：${String(dshRes.stderr || '').slice(-200)}`,
              tail: String(dshRes.stderr || dshRes.stdout || '').slice(-1600),
            };
          }
        }

        if (isStaleRun()) return;

        // 3. Anti-cheat contract & test integrity check
        const latestContract = readFeatureContract(pid, chgId);
        const integrity = verifyContractIntegrity({
          currentContract: latestContract,
          expectedHash: state.featuresHash,
          baselineContract: frozenContract,
        });
        if (!gateFailure && !integrity.ok) {
          gateFailure = {
            gate: 'integrity',
            violation: integrity.violation,
            errorCode: 'CONTRACT_TAMPERED',
            summary: integrity.reason,
            tail: integrity.reason,
          };
        } else if (!gateFailure) {
          const antiWeak = await checkAntiTestWeakening({
            worktreePath: primaryWorktree,
            baseCommit,
            allowTestRepair: pendingRepair?.category === 'test',
          });
          if (!antiWeak.ok) {
            gateFailure = {
              gate: 'integrity',
              violation: antiWeak.violations[0]?.kind || 'skip_added',
              errorCode: 'TEST_WEAKENING_BLOCKED',
              summary: antiWeak.violations.map((v) => v.reason).join('；'),
              tail: JSON.stringify(antiWeak.violations, null, 2),
            };
          }
        }

        // Build deduplicated list of ALL active worktrees for this ticket (supports multi-repo full-stack sensors & Reviewer!)
        const activeWtEntries = (() => {
          const seen = new Set();
          const out = [];
          const pushWt = (wtPath, rObj) => {
            if (!wtPath || !fs.existsSync(wtPath) || seen.has(wtPath)) return;
            seen.add(wtPath);
            const rBase = (rObj?.id && contractMeta.baseCommits?.[rObj.id]) || (rObj?.branch || 'HEAD');
            out.push({
              worktreePath: wtPath,
              repo: rObj || null,
              repoName: rObj?.name || path.basename(wtPath),
              baseCommit: rBase,
            });
          };
          pushWt(primaryWorktree, primaryRepo);
          for (const rw of (Array.isArray(primaryCard?.repoWorktrees) ? primaryCard.repoWorktrees : [])) {
            const rObj = (bundle?.repos || []).find((x) => x.id === rw.repoId);
            pushWt(rw.worktreePath, rObj || { id: rw.repoId, name: rw.repoName });
          }
          for (const item of (discovered?.repos || [])) {
            pushWt(item.intWorktreePath, item.repo);
          }
          return out;
        })();

        // 4. Stop Gate Step 1: Deterministic Sensors across ALL touched worktrees (Build -> Typecheck -> Unit/Pytest)
        let sensorReport = null;
        if (!gateFailure) {
          await persistProgress({ phase: 'sensors' }, { logText: `第 ${state.loopCount}/4 轮：执行跨仓确定性传感器 (${activeWtEntries.map((w) => w.repoName).join(' + ')})` });
          sensorReport = await runDeterministicSensors({
            worktreePath: primaryWorktree,
            repo: primaryRepo,
            worktrees: activeWtEntries,
            signal,
            onStep: (s) => {
              setLeadRuntime(pid, chgId, { running: true, phase: 'SENSORS', activeAction: `门禁①: ${s.command}` });
            },
          });
          if (isStaleRun() || sensorReport.aborted) return;
          if (!sensorReport.ok) gateFailure = sensorReport;
        }

        // 5. Stop Gate Step 2: Zero-Context Independent Read-Only Reviewer across ALL touched worktrees!
        let reviewReport = null;
        if (!gateFailure && typeof tryCallModel === 'function') {
          await persistProgress({ phase: 'review' }, { column: 'to_review', logText: `第 ${state.loopCount}/4 轮：触发零上下文独立只读 Reviewer (${activeWtEntries.map((w) => w.repoName).join(' + ')})` });
          const reviewStartMs = Date.now();
          setLeadRuntime(pid, chgId, { running: true, phase: 'REVIEW', activeAction: '门禁②: 零上下文独立只读审阅中 (0s)…' });
          const reviewHeartbeat = setInterval(() => {
            if (isStaleRun()) return;
            const sec = Math.round((Date.now() - reviewStartMs) / 1000);
            setLeadRuntime(pid, chgId, { running: true, phase: 'REVIEW', activeAction: `门禁②: 独立只读审阅核对 diff 与契约中 (${sec}s)…` });
          }, 15000);
          try {
            reviewReport = await runIndependentReviewer({
              contract: latestContract,
              worktreePath: primaryWorktree,
              baseCommit,
              worktrees: activeWtEntries,
              sensorReport,
              tryCallModel,
            });
          } finally {
            clearInterval(reviewHeartbeat);
          }
          if (isStaleRun()) return;
          if (!reviewReport.ok) gateFailure = reviewReport;
        }

        // 6. Stop Gate Step 3: Local Smoke / Sandbox Self-Verification (To Test)
        let smokeReport = null;
        if (!gateFailure) {
          await persistProgress({ phase: 'smoke' }, { column: 'to_test', logText: `第 ${state.loopCount}/4 轮：执行本地沙箱与契约自验 (To Test)` });
          smokeReport = await runLocalSmokeVerification({
            pid,
            bundle,
            contract: latestContract,
            worktreePath: primaryWorktree,
            sandboxEngine: typeof getSandboxEngine === 'function' ? getSandboxEngine() : null,
            signal,
            onStep: (s) => {
              setLeadRuntime(pid, chgId, { running: true, phase: 'SMOKE', activeAction: `门禁③: ${s.command}` });
            },
          });
          if (isStaleRun() || smokeReport.aborted) return;
          if (!smokeReport.ok) gateFailure = smokeReport;
        }

        // 7. ALL GATES PASSED -> Check if human queued new steering mid-round; otherwise commit ready!
        if (!gateFailure) {
          const diskAfterGates = readAutonomyState(pid, chgId);
          if (Array.isArray(diskAfterGates?.steeringQueue)) {
            const curIds = new Set((state.steeringQueue || []).map((m) => m.id));
            for (const dm of diskAfterGates.steeringQueue) {
              if (dm?.id && !curIds.has(dm.id)) state.steeringQueue.push(dm);
            }
          }
          const unappliedSteering = (state.steeringQueue || []).filter((m) => m.status === 'queued');
          if (unappliedSteering.length > 0 && state.loopCount < 4) {
            pendingRepair = {
              category: 'code',
              reason: `本轮期间收到 ${unappliedSteering.length} 条人类转向指令，进入下一轮落实并复跑门禁`,
              action: unappliedSteering.map((m) => m.text).join('；'),
              tail: '',
            };
            await persistProgress({}, { logText: `收到 ${unappliedSteering.length} 条转向指令，自动进入第 ${state.loopCount + 1}/4 轮落实` });
            continue;
          }
          const treeHash = await getWorktreeTreeHash(primaryWorktree);
          const verifiedAt = new Date().toISOString();
          const lastCmd = sensorReport?.results?.map((r) => r.command).join(' && ') || 'blueprint_gates';
          const updatedContract = {
            ...latestContract,
            features: (latestContract.features || []).map((f) => ({
              ...f,
              passes: true,
              evidence: {
                runId,
                treeHash,
                command: f.verifyCmd || lastCmd,
                exitCode: 0,
                logRef: `autonomy.json#${runId}`,
                verifiedAt,
              },
            })),
          };
          await writeFeatureContract(pid, chgId, updatedContract);

          // Auto-commit any clean Worktree edits onto the ticket's integration branch so "▲ 合并推测试服" immediately finds commits!
          const commitWts = [...new Set([
            primaryWorktree,
            ...(Array.isArray(primaryCard?.repoWorktrees) ? primaryCard.repoWorktrees.map((w) => w.worktreePath) : []),
            ...(discovered?.repos || []).map((r) => r.intWorktreePath),
          ].filter((p) => p && fs.existsSync(p)))];
          for (const wtDir of commitWts) {
            try {
              const st = await runGit(wtDir, ['status', '--porcelain'], 8000);
              if (st.ok && st.stdout.trim()) {
                await runGit(wtDir, ['add', '-A'], 12000);
                await runGit(wtDir, ['-c', 'commit.gpgsign=false', 'commit', '-m', `feat(${state.cardId || chgId}): ${chg?.title || 'auto-verified changes'}`], 20000);
              }
            } catch {}
          }

          state.autonomyState = 'ready';
          state.phase = 'smoke';
          state.triageDecision = null;
          state.lastReview = reviewReport ? { verdict: reviewReport.verdict, summary: reviewReport.summary } : null;
          state.lastSensors = sensorReport?.results?.map((r) => ({ name: r.name, command: r.command, ok: r.ok, ms: r.ms })) || [];
          state.lastSmoke = smokeReport?.checks || [];
          state.completedAt = verifiedAt;

          await writeAutonomyState(pid, chgId, state);
          await projectAutonomyToCards(pid, chgId, state, {
            column: 'done',
            logText: `✅ Blueprint 第 ${state.loopCount}/4 轮全门禁绿灯（Build/Test + 独立审阅通过，已提交集成分支），可点「▲ 合并推测试服」`,
          });
          setLeadRuntime(pid, chgId, { running: false, phase: 'VERIFY', activeAction: '' });

          appendTicketChat(pid, chgId, {
            role: 'assistant',
            agent: 'REVIEWER',
            phase: 'VERIFY',
            text: `✅ 自治闭环完成（共 ${state.loopCount} 轮）：${updatedContract.features.length}/${updatedContract.features.length} 条契约全绿，独立审阅 APPROVE，改动已提交至集成分支。现在可点击「▲ 合并推测试服」触发远端 CI 构建，再到 04 验收实测。`,
          });
          appendTicketTimeline(pid, chgId, {
            stage: 'blueprint',
            agent: 'REVIEWER',
            kind: 'status',
            cardId: state.cardId,
            summary: `Blueprint 全门禁通过（${state.loopCount} 轮，${updatedContract.features.length} 条契约全绿）→ 待推测试服/验收`,
          });
          return;
        }

        // 8. Gate Failed -> ReAct 4-Way Triage + Error Fingerprint Circuit Breaker
        await persistProgress({ phase: 'triage' }, { logText: `门禁拦截 (${gateFailure.gate})：进入 ReAct 四分类分诊` });
        const decision = await triageGateFailure({
          failure: gateFailure,
          worktreePath: primaryWorktree,
          repoId: primaryRepo?.id || '',
          tryCallModel,
        });
        state.errorFingerprints = state.errorFingerprints || {};
        state.errorFingerprints[decision.fingerprint] = Number(state.errorFingerprints[decision.fingerprint] || 0) + 1;
        state.triageDecision = decision;
        state.attempts = [...(state.attempts || []).slice(-8), {
          round: state.loopCount,
          at: new Date().toISOString(),
          gate: decision.gate,
          category: decision.category,
          fingerprint: decision.fingerprint,
          reason: decision.reason,
          action: decision.action,
        }];

        const cb = evaluateCircuitBreaker({
          loopCount: state.loopCount,
          errorFingerprints: state.errorFingerprints,
          decision,
        });

        appendTicketTimeline(pid, chgId, {
          stage: 'triage',
          agent: 'LEAD',
          kind: cb.tripped ? 'error' : 'rework',
          cardId: state.cardId,
          summary: `[第 ${state.loopCount}/4 轮 · ${decision.category}] ${decision.reason.slice(0, 110)}`,
          meta: { fingerprint: decision.fingerprint, count: cb.fingerprintCount, tripped: cb.tripped },
        });

        if (cb.tripped) {
          const evidence = {
            runId,
            changeId: chgId,
            cardId: state.cardId,
            trippedAt: new Date().toISOString(),
            circuitBreakerReason: cb.reason,
            round: state.loopCount,
            maxLoops: 4,
            gate: decision.gate,
            category: decision.category,
            fingerprint: decision.fingerprint,
            fingerprintCount: cb.fingerprintCount,
            errorSummary: decision.reason,
            recommendedAction: decision.action,
            tail: String(gateFailure.tail || '').slice(-2600),
            worktreePath: primaryWorktree,
            attempts: state.attempts,
            options: [
              { id: 'resume_fix', label: '补充说明并恢复自治闭环' },
              { id: 'replan', label: '退回 02 拍板修订契约' },
            ],
          };
          const evFile = await writeBlockEvidence(pid, chgId, runId, evidence);
          state.autonomyState = 'blocked';
          state.evidenceRef = path.basename(evFile);
          await writeAutonomyState(pid, chgId, state);
          await projectAutonomyToCards(pid, chgId, state, {
            logText: `🛑 触发熔断进入「待人工介入」：${cb.reason}`,
          });
          setLeadRuntime(pid, chgId, { running: false, phase: 'BLOCKED', activeAction: '' });

          appendTicketChat(pid, chgId, {
            role: 'assistant',
            agent: 'LEAD',
            phase: 'BLOCKED',
            text: `🛑 Blueprint 自治闭环已熔断冻结现场（第 ${state.loopCount}/4 轮）：\n- **熔断原因**：${cb.reason}\n- **分诊归类**：${decision.category} · ${decision.reason}\n- **建议处理**：${decision.action}\n\n请直接在下方输入指导后点「保留现场继续」，或退回 02 拍板调整验收契约。`,
          });
          return;
        }

        pendingRepair = { ...decision, tail: gateFailure.tail || '' };
        await persistProgress({}, { logText: `分诊 [${decision.category}]：准备第 ${state.loopCount + 1}/4 轮自动修复` });
      }
    } catch (err) {
      if (isStaleRun()) return;
      const msg = String(err?.message || err).slice(0, 400);
      state.autonomyState = 'blocked';
      state.triageDecision = { category: 'env', reason: msg, fingerprint: 'runtime_exc', action: '检查运行日志后恢复自治' };
      const evFile = await writeBlockEvidence(pid, chgId, runId, {
        runId,
        changeId: chgId,
        trippedAt: new Date().toISOString(),
        circuitBreakerReason: `执行异常：${msg}`,
        round: state.loopCount,
        category: 'env',
        errorSummary: msg,
        options: [{ id: 'resume_fix', label: '重试恢复自治' }],
      });
      state.evidenceRef = path.basename(evFile);
      await writeAutonomyState(pid, chgId, state);
      await projectAutonomyToCards(pid, chgId, state, { logText: `🛑 自治异常冻结：${msg}` });
      setLeadRuntime(pid, chgId, { running: false, phase: 'BLOCKED', activeAction: '' });
    }
  }

  function getLeadStatePayload(pid, chgId, bundle) {
    const chg = (bundle?.changes || []).find((c) => c.id === chgId);
    const runtime = getLeadRuntime(pid, chgId);
    const autonomy = readAutonomyState(pid, chgId);
    const features = readFeatureContract(pid, chgId);
    const blockEvidence = readLatestBlockEvidence(pid, chgId, autonomy?.runId || '');
    return {
      ok: true,
      changeId: chgId,
      changeTitle: chg?.title || '',
      changeStatus: chg?.status || '',
      sessionId: chg?.dshSessionId || '',
      runtime,
      autonomy,
      steeringQueue: autonomy?.steeringQueue || [],
      blockEvidence,
      features,
      featuresHash: features ? computeFeaturesHash(features) : '',
      chat: readTicketChat(pid, chgId, 120),
      timeline: readTicketTimeline(pid, chgId, 120),
      decisions: readTicketDecisions(pid, chgId),
      contract: readTicketArtifact(pid, chgId, 'contract.json'),
      envSnapshot: readTicketArtifact(pid, chgId, 'env-snapshot.json'),
      verifyReport: readTicketArtifact(pid, chgId, 'verify-report.json'),
      analytics: getTicketAnalytics(pid, chgId),
    };
  }

  return {
    discoverTicketRepos,
    convergeAndBootTicket,
    runReactRework,
    smartPushTicket,
    sendLeadMessage,
    interruptLead,
    getLeadStatePayload,
    freezeChangeFeatureContract,
    startBlueprint,
    resumeBlueprint,
    pauseBlueprint,
    enqueueSteering,
  };
}

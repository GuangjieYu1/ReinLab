// Conversational Test-Flow Authoring Skill Engine (`engr-test-flow-author`).
// 4-step loop: Describe -> Confirm FlowDraft -> Live Trial on controlled iframe (isolated DRAFT-* case) -> Confirm & Save into verify-cases.json.
// Never pollutes formal verifyCases during drafting/trial; enforces revision + passed-trial matching before save.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SKILL_ID = 'engr-test-flow-author';

export function loadTestFlowSkillDoc(repoRoot) {
  const candidates = [
    path.join(repoRoot || process.cwd(), '.agents', 'skills', SKILL_ID, 'SKILL.md'),
    path.resolve(process.cwd(), '.agents', 'skills', SKILL_ID, 'SKILL.md'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return { id: SKILL_ID, path: p, content: fs.readFileSync(p, 'utf8') };
      } catch {}
    }
  }
  return {
    id: SKILL_ID,
    path: '',
    content: '根据用户自然语言描述创建结构化测试流程草案（FlowDraft），试跑通过并经用户确认后留存为正式测试卡片。',
  };
}

function safeSegment(s, fallback = 'default') {
  return String(s || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_') || fallback;
}

function scrubSensitiveText(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(sk-[A-Za-z0-9]{12,})\b/g, '[redacted]');
}

export function validateFlowDraft(raw, validSurfaceIds = []) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'FlowDraft 必须是 JSON 对象' };
  }
  const title = String(raw.title || '').trim().slice(0, 120);
  const goal = String(raw.goal || title).trim().slice(0, 400);
  const expected = String(raw.expected || goal).trim().slice(0, 400);
  let surfaceId = String(raw.surfaceId || '').trim();
  if (validSurfaceIds.length && (!surfaceId || !validSurfaceIds.includes(surfaceId))) {
    surfaceId = validSurfaceIds[0];
  }
  const targetRoute = String(raw.targetRoute || '/').trim().slice(0, 200) || '/';

  const rawSteps = Array.isArray(raw.planSteps) ? raw.planSteps : [];
  if (rawSteps.length < 1 || rawSteps.length > 10) {
    return { ok: false, error: `planSteps 必须在 1～10 步之间（当前 ${rawSteps.length} 步）` };
  }

  const planSteps = rawSteps.map((st, idx) => ({
    id: String(st?.id || `S${idx + 1}`).trim(),
    label: String(st?.label || st?.action || `步骤 ${idx + 1}`).trim().slice(0, 100),
    action: String(st?.action || st?.label || '').trim().slice(0, 240),
    ...(st?.selectorHint ? { selectorHint: String(st.selectorHint).trim().slice(0, 120) } : {}),
    ...(st?.inputValue !== undefined && st?.inputValue !== '' ? { inputValue: scrubSensitiveText(String(st.inputValue)).slice(0, 160) } : {}),
    assertion: String(st?.assertion || '页面响应符合预期且无报错').trim().slice(0, 240),
  })).filter((s) => s.action);

  if (!title || !planSteps.length) {
    return { ok: false, error: 'FlowDraft 缺少 title 或有效 planSteps' };
  }

  return {
    ok: true,
    draft: {
      title,
      goal,
      surfaceId,
      targetRoute,
      planSteps,
      expected,
    },
  };
}

export function createTestFlowSkillEngine({
  dataDir,
  repoRoot,
  loadProjectBundle,
  saveProjectBundle,
  tryCallModel,
  recordUserOp,
}) {
  const sessionsRoot = path.join(dataDir, 'test-flow-sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const skillDoc = loadTestFlowSkillDoc(repoRoot);

  function sessionFile(pid, sid) {
    const dir = path.join(sessionsRoot, safeSegment(pid));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${safeSegment(sid)}.json`);
  }

  function readSession(pid, sid) {
    const f = sessionFile(pid, sid);
    if (!fs.existsSync(f)) return null;
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  }

  function writeSession(pid, sess) {
    const f = sessionFile(pid, sess.sessionId);
    const tmp = `${f}.tmp`;
    sess.updatedAt = new Date().toISOString();
    fs.writeFileSync(tmp, JSON.stringify(sess, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return sess;
  }

  function listSessions(pid) {
    const dir = path.join(sessionsRoot, safeSegment(pid));
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
      } catch {}
    }
    return out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  function buildSurfaceSummary(bundle, preferredSurfaceId = '') {
    const surfaces = Array.isArray(bundle?.verifySurfaces) ? bundle.verifySurfaces : [];
    const primary = surfaces.find((s) => s.id === preferredSurfaceId) || surfaces[0] || null;
    const validIds = surfaces.map((s) => s.id).filter(Boolean);
    return { surfaces, primary, validIds };
  }

  async function synthesizeDraft({ bundle, session, userText }) {
    const { surfaces, primary, validIds } = buildSurfaceSummary(bundle, session.surfaceId);
    const surfaceCatalog = surfaces.map((s) => ({
      id: s.id,
      label: s.label,
      url: s.url,
      routes: Array.isArray(s.routes) ? s.routes.slice(0, 12) : [],
    }));

    const chgIdClean = (session.changeId && session.changeId !== '__general__' && session.changeId !== '__skill__')
      ? session.changeId
      : '';
    const change = chgIdClean ? ((bundle?.changes || []).find((c) => c.id === chgIdClean) || null) : null;
    const historyText = (session.messages || []).slice(-8).map((m) => `${m.role === 'user' ? '用户' : '智能体'}: ${m.text}`).join('\n');

    const systemPrompt = [
      `你正在执行 ENGR 内置技能「${SKILL_ID}」。`,
      skillDoc.content,
      '',
      '请你根据用户自然语言描述与项目绑定页面，生成或修订一份可直接由受控 iframe 执行器试跑的 FlowDraft JSON。',
      '必须严格只输出合法 JSON：',
      '{"reply":"给用户的简洁确认说明（列出拟执行步骤与预期，请用户确认或补充）","draft":{"title":"12-28字测试卡片标题","goal":"一句话验证目标","surfaceId":"必须取自已绑定页面 id","targetRoute":"入口路由如 / 或 #/pages/...","planSteps":[{"id":"S1","label":"简短步骤名","action":"具体界面交互动作（如点击右上角版本与快捷帮助按钮）","selectorHint":"可选可见文案/位置提示","inputValue":"可选输入值，绝不含真实密码","assertion":"该步完成后页面必须满足的可观测断言"}],"expected":"整体通过标准"}}',
      '规则：',
      '1. planSteps 控制在 1～8 步，每步必须是真实可见 UI 操作或核验，不要合并过多动作到一步。',
      '2. 若是修订旧草案，务必保留用户没要求改的步骤，只按最新要求增删改。',
      '3. surfaceId 必须来自给定已绑定页面列表。',
    ].join('\n');

    const userPrompt = [
      `项目：${bundle?.name || bundle?.id}`,
      change ? `当前关联变更：${change.id} ${change.title}` : '',
      `已绑定页面：${JSON.stringify(surfaceCatalog)}`,
      session.draft ? `当前草案（revision=${session.revision}）：\n${JSON.stringify(session.draft, null, 2)}` : '当前尚无草案（首次创建）。',
      historyText ? `历史对话：\n${historyText}` : '',
      `用户最新输入：\n${userText}`,
    ].filter(Boolean).join('\n\n');

    let parsed = null;
    try {
      const res = await tryCallModel({
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        json: true,
        fast: true,
        reasoningEffort: 'medium',
        maxTokens: 4200,
      });
      parsed = res?.data || res?.json || (res?.text ? JSON.parse(res.text) : null);
    } catch {}

    let validated = parsed?.draft ? validateFlowDraft(parsed.draft, validIds) : { ok: false };
    let reply = String(parsed?.reply || '').trim();

    if (!validated.ok) {
      // Deterministic fallback draft so the user is never blocked even if model JSON hiccups
      const fallbackDraft = {
        title: userText.trim().slice(0, 28) || '自定义对话测试流程',
        goal: userText.trim().slice(0, 220),
        surfaceId: primary?.id || 'main',
        targetRoute: '/',
        planSteps: [
          {
            id: 'S1',
            label: '执行描述操作',
            action: userText.trim().slice(0, 180),
            assertion: '目标交互响应正常且页面无报错',
          },
          {
            id: 'S2',
            label: '核验最终状态',
            action: '核对页面展示内容与预期一致',
            assertion: '页面关键元素与内容完整可见',
          },
        ],
        expected: userText.trim().slice(0, 220),
      };
      validated = validateFlowDraft(fallbackDraft, validIds);
      reply = `我已根据你的描述整理了测试流程草案「${fallbackDraft.title}」（共 ${fallbackDraft.planSteps.length} 步），请核对右侧步骤或继续补充；确认无误后点击「▶ 确认并试跑一遍」。`;
    }

    if (!reply) {
      reply = `已更新测试流程草案「${validated.draft.title}」（共 ${validated.draft.planSteps.length} 步）。请确认步骤是否符合预期，确认后点「▶ 确认并试跑一遍」。`;
    }

    return { reply, draft: validated.draft };
  }

  async function createSession({ pid, changeId = '', surfaceId = '', message }) {
    const bundle = await loadProjectBundle(pid);
    if (!bundle) throw Object.assign(new Error('项目不存在'), { status: 404 });
    const text = scrubSensitiveText(String(message || '').trim());
    if (!text) throw Object.assign(new Error('请先描述要测试的流程'), { status: 400 });

    const { primary } = buildSurfaceSummary(bundle, surfaceId);
    const sid = `tfs_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const sess = {
      sessionId: sid,
      projectId: pid,
      skillId: SKILL_ID,
      changeId: String(changeId || ''),
      surfaceId: primary?.id || String(surfaceId || ''),
      revision: 1,
      messages: [{ id: `m1`, role: 'user', text, at: new Date().toISOString() }],
      draft: null,
      lastTrial: null,
      savedCaseId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const { reply, draft } = await synthesizeDraft({ bundle, session: sess, userText: text });
    sess.draft = draft;
    sess.surfaceId = draft.surfaceId || sess.surfaceId;
    sess.messages.push({ id: `m2`, role: 'assistant', text: reply, at: new Date().toISOString() });
    writeSession(pid, sess);
    return {
      sessionId: sess.sessionId,
      revision: sess.revision,
      reply,
      draft: sess.draft,
      messages: sess.messages,
      lastTrial: sess.lastTrial,
    };
  }

  async function postMessage({ pid, sessionId, revision, text }) {
    const bundle = await loadProjectBundle(pid);
    if (!bundle) throw Object.assign(new Error('项目不存在'), { status: 404 });
    const sess = readSession(pid, sessionId);
    if (!sess) throw Object.assign(new Error('测试流程会话不存在'), { status: 404 });
    if (revision !== undefined && Number(revision) !== Number(sess.revision)) {
      throw Object.assign(new Error(`草案版本已变更（当前 revision=${sess.revision}），请刷新后重试`), { status: 409 });
    }
    const cleanText = scrubSensitiveText(String(text || '').trim());
    if (!cleanText) throw Object.assign(new Error('请输入补充或修订内容'), { status: 400 });

    sess.messages.push({ id: `m${sess.messages.length + 1}`, role: 'user', text: cleanText, at: new Date().toISOString() });
    const { reply, draft } = await synthesizeDraft({ bundle, session: sess, userText: cleanText });
    sess.draft = draft;
    sess.surfaceId = draft.surfaceId || sess.surfaceId;
    sess.revision = Number(sess.revision || 1) + 1;
    // Invalidate previous trial eligibility whenever draft changes
    if (sess.lastTrial) {
      sess.lastTrial.stale = true;
    }
    sess.messages.push({ id: `m${sess.messages.length + 1}`, role: 'assistant', text: reply, at: new Date().toISOString() });
    writeSession(pid, sess);
    return {
      sessionId: sess.sessionId,
      revision: sess.revision,
      reply,
      draft: sess.draft,
      messages: sess.messages,
      lastTrial: sess.lastTrial,
    };
  }

  async function startTrial({ pid, sessionId, revision }) {
    const bundle = await loadProjectBundle(pid);
    if (!bundle) throw Object.assign(new Error('项目不存在'), { status: 404 });
    const sess = readSession(pid, sessionId);
    if (!sess || !sess.draft) throw Object.assign(new Error('测试流程草案不存在'), { status: 404 });
    if (revision !== undefined && Number(revision) !== Number(sess.revision)) {
      throw Object.assign(new Error(`草案版本过期（期望 revision=${sess.revision}）`), { status: 409 });
    }

    const trialId = `tr_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const draftCaseId = `DRAFT-${trialId}`;
    const surface = (bundle.verifySurfaces || []).find((s) => s.id === sess.draft.surfaceId) || bundle.verifySurfaces?.[0] || null;

    const allSurfaces = Array.isArray(bundle.verifySurfaces) ? bundle.verifySurfaces : [];
    const flowText = `${sess.draft.title} ${sess.draft.goal} ${sess.draft.planSteps.map((s) => `${s.label} ${s.action}`).join(' ')}`;
    const involvedSurfaceIds = [...new Set([
      surface?.id || sess.draft.surfaceId || '',
      ...allSurfaces
        .filter((s) => s?.id && (flowText.includes(String(s.label || '').split('·')[0].trim()) || (s.surfaceKey && flowText.toLowerCase().includes(String(s.surfaceKey).toLowerCase()))))
        .map((s) => s.id),
    ].filter(Boolean))];

    const draftCase = {
      id: draftCaseId,
      changeId: sess.changeId || '__general__',
      changeTitle: `对话技能试跑 · ${sess.draft.title}`,
      title: sess.draft.title,
      surfaceId: surface?.id || sess.draft.surfaceId || '',
      surfaceLabel: surface?.label || '受控页面',
      involvedSurfaceIds,
      targetRoute: sess.draft.targetRoute || '/',
      steps: sess.draft.planSteps.map((s) => `${s.label}：${s.action}（断言：${s.assertion}）`),
      planSteps: sess.draft.planSteps,
      executionPlan: sess.draft.planSteps.map((s) => ({
        action: s.action || 'click',
        label: s.label,
        selectorHint: s.selectorHint || '',
        inputValue: s.inputValue || '',
      })),
      expected: sess.draft.expected,
      category: '对话建卡试跑',
      source: 'skill_authored',
      status: 'pending',
      isDraft: true,
      sessionId: sess.sessionId,
      trialId,
      draftRevision: sess.revision,
      trace: [],
      createdAt: new Date().toISOString(),
    };

    sess.lastTrial = {
      trialId,
      draftCaseId,
      revision: sess.revision,
      status: 'running',
      stale: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      summary: '',
      trace: [],
      draftCase,
    };
    writeSession(pid, sess);
    return { trialId, draftCaseId, revision: sess.revision, draftCase };
  }

  function findDraftCase(pid, caseId) {
    if (!String(caseId || '').startsWith('DRAFT-')) return null;
    for (const sess of listSessions(pid)) {
      if (sess.lastTrial?.draftCaseId === caseId && sess.lastTrial?.draftCase) {
        return { session: sess, draftCase: sess.lastTrial.draftCase };
      }
    }
    return null;
  }

  function recordTrialOutcome(pid, caseId, patch = {}) {
    const found = findDraftCase(pid, caseId);
    if (!found) return null;
    const { session } = found;
    const tr = session.lastTrial;
    if (patch.status) tr.status = patch.status;
    if (patch.summary !== undefined) tr.summary = String(patch.summary || '').slice(0, 600);
    if (Array.isArray(patch.trace)) tr.trace = patch.trace;
    if (patch.judged) tr.judged = patch.judged;
    if (patch.triage) tr.triage = patch.triage;
    if (patch.status && patch.status !== 'running') {
      tr.finishedAt = new Date().toISOString();
    }
    if (tr.draftCase) {
      tr.draftCase.status = tr.status;
      tr.draftCase.lastSummary = tr.summary;
      tr.draftCase.trace = tr.trace;
    }
    writeSession(pid, session);
    return session;
  }

  async function saveVerifiedFlow({ pid, sessionId, revision, trialId, targetChangeId }) {
    const sess = readSession(pid, sessionId);
    if (!sess || !sess.draft) throw Object.assign(new Error('测试流程会话不存在'), { status: 404 });
    if (Number(revision) !== Number(sess.revision)) {
      throw Object.assign(new Error('草案已被修订，请先重新试跑最新版后再留存'), { status: 409 });
    }
    const tr = sess.lastTrial;
    if (!tr || tr.trialId !== trialId || tr.stale || Number(tr.revision) !== Number(sess.revision)) {
      throw Object.assign(new Error('试跑记录与当前草案版本不匹配，请先试跑通过'), { status: 409 });
    }
    if (tr.status !== 'passed') {
      throw Object.assign(new Error(`仅允许留存试跑通过的流程（当前状态：${tr.status}）`), { status: 422 });
    }

    // Re-read fresh bundle right before atomic append so we never clobber concurrent edits
    const bundle = await loadProjectBundle(pid);
    if (!bundle) throw Object.assign(new Error('项目不存在'), { status: 404 });
    bundle.verifyCases = Array.isArray(bundle.verifyCases) ? bundle.verifyCases : [];

    // Idempotent check by sessionId + revision + trialId
    const existing = bundle.verifyCases.find((c) =>
      c?.authoredFrom?.sessionId === sessionId
      && Number(c?.authoredFrom?.revision) === Number(revision)
      && c?.authoredFrom?.trialId === trialId
    );
    if (existing) {
      return { testCase: existing, cases: bundle.verifyCases, project: bundle, idempotent: true };
    }

    const tcId = `TC-${Date.now().toString(36).toUpperCase().slice(-4)}`;
    const surface = (bundle.verifySurfaces || []).find((s) => s.id === sess.draft.surfaceId) || bundle.verifySurfaces?.[0] || null;
    const rawTarget = targetChangeId !== undefined ? String(targetChangeId || '').trim() : String(sess.changeId || '').trim();
    const isStandalone = !rawTarget || rawTarget === '__general__' || rawTarget === '__skill__';
    const chg = isStandalone ? null : ((bundle.changes || []).find((c) => c.id === rawTarget) || null);

    const newCase = {
      id: tcId,
      changeId: chg?.id || '__general__',
      changeTitle: chg?.title || '独立自由回归库',
      title: sess.draft.title,
      surfaceId: surface?.id || sess.draft.surfaceId || '',
      surfaceLabel: surface?.label || '受控页面',
      involvedSurfaceIds: Array.isArray(tr.draftCase?.involvedSurfaceIds) ? tr.draftCase.involvedSurfaceIds : undefined,
      targetRoute: sess.draft.targetRoute || '/',
      steps: sess.draft.planSteps.map((s) => `${s.label}：${s.action}（断言：${s.assertion}）`),
      planSteps: sess.draft.planSteps,
      executionPlan: sess.draft.planSteps.map((s) => ({
        action: s.action || 'click',
        label: s.label,
        selectorHint: s.selectorHint || '',
        inputValue: s.inputValue || '',
      })),
      expected: sess.draft.expected,
      category: '对话留存流程卡',
      source: 'skill_authored',
      status: 'passed',
      lastSummary: tr.summary || '试跑已验证通过并留存',
      trace: Array.isArray(tr.trace) ? tr.trace : [],
      verifiedTrajectory: Array.isArray(tr.trace) ? tr.trace : [],
      authoredFrom: {
        sessionId,
        revision: Number(revision),
        trialId,
        skillId: SKILL_ID,
      },
      createdAt: new Date().toISOString(),
      lastRunAt: tr.finishedAt || new Date().toISOString(),
    };

    bundle.verifyCases = [newCase, ...bundle.verifyCases];
    await saveProjectBundle(bundle);
    sess.savedCaseId = tcId;
    writeSession(pid, sess);
    recordUserOp?.(bundle, `SKILL AUTHORED TEST CASE ${tcId}: ${newCase.title}`);
    return { testCase: newCase, cases: bundle.verifyCases, project: bundle, idempotent: false };
  }

  return {
    skillId: SKILL_ID,
    skillDoc,
    readSession,
    listSessions,
    createSession,
    postMessage,
    startTrial,
    findDraftCase,
    recordTrialOutcome,
    saveVerifiedFlow,
  };
}

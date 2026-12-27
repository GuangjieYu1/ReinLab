// Native Single-Session DSH Grill & Plan Engine
// Replaces the legacy split (90s medium Scout + blind text-only LLM) with ONE real high-reasoning
// DSH session rooted at the workspace directory that persists from 02 拍板 → 03 落地 → 04 返工.

import path from 'node:path';

function extractJsonObject(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  const fencedMatches = [...txt.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    try {
      const obj = JSON.parse(fencedMatches[i][1].trim());
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  const first = txt.indexOf('{');
  const last = txt.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const obj = JSON.parse(txt.slice(first, last + 1));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  return null;
}

function normalizeDecisions(rawList) {
  const src = Array.isArray(rawList) ? rawList.slice(0, 3) : [];
  return src.map((q, idx) => {
    const opts = Array.isArray(q?.options) ? q.options.slice(0, 3) : [];
    const keys = ['A', 'B', 'C'];
    const mapped = keys.map((k, i) => ({
      key: k,
      text: String(opts[i]?.text || opts[i] || (i === 0 ? '采用推荐方案' : i === 1 ? '最小范围改动' : '同步覆盖关联模块')).trim().slice(0, 28),
      recommended: Boolean(opts[i]?.recommended),
    }));
    if (!mapped.some((o) => o.recommended)) mapped[0].recommended = true;
    const rec = mapped.find((o) => o.recommended)?.key || 'A';
    return {
      id: String(q?.id || `Q${idx + 1}`),
      question: String(q?.question || q?.title || '').trim(),
      options: mapped,
      recommended: rec,
    };
  }).filter((q) => q.question);
}

function normalizePlan(rawPlan, { title, impactRepos, fallbackChecklist = [] }) {
  const p = rawPlan && typeof rawPlan === 'object' ? rawPlan : {};
  const rawSplits = Array.isArray(p.worktreeSplits) ? p.worktreeSplits.slice(0, 4) : [];
  const mergedRepos = [...new Set([
    ...rawSplits.flatMap((s) => (Array.isArray(s?.repos) ? s.repos : [s?.repoName])),
    ...(Array.isArray(impactRepos) ? impactRepos : []),
  ].map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 5);

  const checklist = Array.isArray(p.checklist) && p.checklist.length
    ? p.checklist.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
    : (fallbackChecklist.length ? fallbackChecklist : ['问题现象在真实复现路径中彻底消除', '相关仓类型检查/构建零报错', '关联页面/接口回归无破坏']);

  const features = Array.isArray(p.features) && p.features.length
    ? p.features.slice(0, 6).map((f, idx) => ({
      id: String(f?.id || `F-${String(idx + 1).padStart(3, '0')}`),
      title: String(f?.title || `验收项 ${idx + 1}`).trim().slice(0, 40),
      acceptance: String(f?.acceptance || '').trim(),
      passes: false,
    })).filter((f) => f.acceptance)
    : checklist.map((c, idx) => ({
      id: `F-${String(idx + 1).padStart(3, '0')}`,
      title: c.slice(0, 24),
      acceptance: c,
      passes: false,
    }));

  const summary = String(p.summary || `围绕 ${mergedRepos.join(' / ') || '目标仓'} 完成根因修复与自测验证`).trim();
  const briefMarkdown = String(
    p.briefMarkdown
    || [
      `- **根因与目标**：${summary}`,
      `- **涉及仓库**：**${mergedRepos.join(' / ') || '待定'}**`,
      `- **怎么验**：${checklist.slice(0, 2).join('；')}`,
    ].join('\n'),
  ).trim();

  return {
    summary,
    briefMarkdown,
    checklist,
    features,
    worktreeSplits: [{
      repoName: mergedRepos[0] || '',
      repos: mergedRepos,
      title: String(rawSplits[0]?.title || title || '统一需求落地').trim().slice(0, 40),
      summary,
      allowPaths: ['src/'],
      order: 1,
    }],
  };
}

export async function runDshInitialGrill({
  bundle,
  rawText,
  rootDir,
  pid,
  changeId,
  imageFilePaths = [],
  runDshHeadless,
  onStep,
  pushStackLog,
}) {
  const repos = bundle?.repos || [];
  const repoNames = repos.map((r) => r.name).filter(Boolean);
  const validRepoSet = new Set(repoNames);
  const lockedRules = (bundle?.graph?.nodes || [])
    .filter((n) => n.kind === 'rule' && n.locked)
    .map((n) => `- [${n.id}] ${n.label}: ${n.summary}`)
    .join('\n');
  const validImages = (Array.isArray(imageFilePaths) ? imageFilePaths : []).filter(Boolean);

  const prompt = [
    '你就是本需求的全程主控 DSH（同一会话将贯穿 02 拍板 → 03 开发落地 → 04 验收返工，绝不割裂上下文）。',
    `当前处于【02 拍板 · 只读侦察与 Grill-Me】阶段。工作区根目录：${rootDir}`,
    `工作区仓库列表（共 ${repoNames.length} 仓）：${repoNames.join(', ')}`,
    lockedRules ? `系统铁律：\n${lockedRules}` : '',
    validImages.length > 0
      ? [
        '【第 0 步 · 必须先调用 read_image 亲眼看图！严禁跳过看图盲猜仓库】：',
        '用户附带了真实界面截图文件（本地绝对路径）：',
        ...validImages.map((p) => `- ${p}`),
        '你必须第一步立刻调用 `read_image` 工具逐张读取上述截图，严格依据图中真实文字与视觉内容判断：',
        '1) 左上角品牌/端名（如「管理端」→ admin-console、「供应商端」→ supply-console、「门店端」→ store-console、「商城前台/小程序」→ mall-miniapp 等）；',
        '2) 顶部面包屑、左侧菜单高亮项、当前激活的页签名称、表格表头与现有按钮文案；',
        '3) 必须严格按截图中真实出现的端与页面去检索对应仓库源码，绝不能看错端或张冠李戴！',
      ].join('\n')
      : '',
    `【用户原始需求】：\n${rawText}`,
    [
      '【深度根因排查要求 — 像在原生终端里独立解决工程问题一样思考】：',
      validImages.length > 0
        ? '1. 先用 `read_image` 看清截图中的真实端名、页面名称与现状，再用只读代码工具精准定位对应仓库和页面源码，绝不凭猜测选错仓库！'
        : '1. 用你的只读工具直接排查真实源码，绝不凭文件名猜结论！',
      '2. 【自底向上追完整链路】：',
      '   - 若是前端页面/排版/出界/滚动/弹窗类问题：除了看目标页面本身，**必须顺着外层 Layout / Workspace 多标签宿主容器 / 路由包裹层 / 全局样式一路向上查清完整渲染父链**（特别检查 flex 容器是否缺 `min-width: 0`、`overflow` 裁切、sticky/z-index 上下文等）！',
      '   - 若是接口/数据/状态类问题：必须顺着 前端调用 → BFF/Controller → Service/DTO/SQL 查清完整调用链，确认接口是否存在、字段与权限是否齐全。',
      '3. 【Grill-Me 只问真分歧，不抠琐碎细节】：',
      '   - 只针对真正存在业务口径、范围取舍或交互歧义的地方提 0～2 道高价值拍板题（每题 3 个简短选项 A/B/C，标 1 个 recommended:true）。',
      '   - 如果需求本身非常明确（例如显而易见的 bug 修复）且你已查清根因，decisions 可以只给 1 道简明确认题，或者给空数组 `[]` 并设 `"planReady": true`。',
      '4. 【禁止过早写死僵硬代码处方】：',
      '   - `brief.approach`、`plan.briefMarkdown` 和 `plan.features` 应锁定**「已查证的真实根因链 + 涉及仓库与影响面 + 客观可验证的验收标准」**，不要在未改码验证前用僵硬清单限制下一阶段（你自己开发时）的根因排查自由度。',
      '5. 最后严格只输出一个 ```json``` 代码块，结构如下：',
      '```json',
      '{',
      '  "title": "≤20字简明标题",',
      '  "aiSummary": "1句话总结真实根因与待拍板重点（≤45字）",',
      '  "planReady": false,',
      '  "brief": {',
      '    "requirement": "1-2句话复述用户真实痛点与现状（关键点用**加粗**）",',
      '    "goal": "1句话说明达成目标（关键点用**加粗**）",',
      '    "approach": "2-3句话基于已查证的真实源码/父链/调用链说明根因与解决思路（关键点用**加粗**）"',
      '  },',
      '  "impact": {',
      '    "repos": ["真实命中的仓库名（从工作区列表中选）"],',
      '    "files": ["仓库名/相对路径（必须是你亲自核实存在的文件，含真正出问题的宿主/上游文件）"],',
      '    "sharedRisks": ["≤3条真实回归风险，每条≤28字"],',
      '    "ruleWarnings": [{"ruleId": "规则ID或ROOT_CAUSE", "severity": "warn|pass", "text": "≤30字"}]',
      '  },',
      '  "codeTrace": {',
      '    "summary": "2句话概括查到的真实调用链/渲染宿主链与根因位置",',
      '    "existingEndpoints": [],',
      '    "missingEndpoints": []',
      '  },',
      '  "decisions": [',
      '    {',
      '      "id": "Q1",',
      '      "question": "≤28字高价值业务/范围取舍问题",',
      '      "options": [',
      '        {"key": "A", "text": "≤18字", "recommended": true},',
      '        {"key": "B", "text": "≤18字", "recommended": false},',
      '        {"key": "C", "text": "≤18字", "recommended": false}',
      '      ]',
      '    }',
      '  ],',
      '  "plan": {',
      '    "summary": "1句话概括目标与交付标准",',
      '    "briefMarkdown": "- **根因**：...\\n- **范围**：...\\n- **怎么验**：...",',
      '    "checklist": ["客观可验证的验收标准1", "验收标准2", "验收标准3"],',
      '    "features": [{"id": "F-001", "title": "条款标题", "acceptance": "客观可验证标准（现象/行为/几何/接口结果，而非僵硬CSS写法）"}],',
      '    "worktreeSplits": [{"repoName": "主仓名", "repos": ["所有需改仓库名"], "title": "统一主票标题", "summary": "概括交付目标", "allowPaths": ["src/"], "order": 1}]',
      '  }',
      '}',
      '```',
    ].join('\n'),
  ].filter(Boolean).join('\n\n');

  const seenRepos = new Set();
  const seenFiles = new Set();
  const recordPath = (raw) => {
    const s = String(raw || '');
    for (const rn of repoNames) {
      if (!s.includes(rn)) continue;
      seenRepos.add(rn);
      const re = new RegExp(`${rn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([\\w./-]+\\.(?:vue|tsx?|jsx?|scss|css|java|mjs|json|yml|yaml))`, 'gi');
      let m;
      while ((m = re.exec(s)) !== null) seenFiles.add(`${rn}/${m[1]}`);
    }
  };

  let toolIdx = 0;
  let lastThinkAt = 0;
  const res = await runDshHeadless({
    cwd: rootDir,
    prompt,
    permissionMode: 'read-only',
    reasoningEffort: 'high',
    idleTimeoutMs: 120000,
    maxWallMs: 360000,
    cancelKey: `${pid}:${changeId}:grill`,
    onEvent: (ev) => {
      if (ev.type === 'tool_call') {
        toolIdx += 1;
        const tName = String(ev.tool || 'tool');
        const inp = ev.input || {};
        const target = String(inp.file_path || inp.path || inp.pattern || inp.command || '')
          .replace(`${rootDir}/`, '')
          .slice(0, 96);
        recordPath(inp.file_path || inp.path || inp.command || '');
        const isImgRead = /read_image/i.test(tName);
        onStep?.({
          phase: isImgRead ? 'DSH 主控读图识别页面与端归属' : 'DSH 主控全仓根因侦察 (high)',
          pct: Math.min(82, 14 + toolIdx * 6),
          kind: 'tool',
          toolName: tName,
          stepText: isImgRead ? `read_image → ${path.basename(target || '需求截图')}` : `${tName} → ${target || '检索中…'}`,
        });
      } else if (ev.type === 'thinking' && ev.text && Date.now() - lastThinkAt > 3000) {
        lastThinkAt = Date.now();
        recordPath(ev.text);
        onStep?.({
          phase: 'DSH 主控推理分析中',
          pct: Math.min(86, 20 + toolIdx * 5),
          kind: 'think',
          stepText: String(ev.text).replace(/\s+/g, ' ').trim().slice(0, 120),
        });
      }
    },
  });

  recordPath(res.stdout || '');
  const parsed = extractJsonObject(res.stdout || '');
  pushStackLog?.(pid, changeId, parsed ? 'info' : 'warn', `DSH 主控 02 拍板侦察完成：tools=${res.toolCalls} parsed=${Boolean(parsed)} sid=${res.sessionId || '-'}`);

  if (!parsed) {
    return {
      ok: false,
      sessionId: res.sessionId || '',
      codeTrace: {
        at: new Date().toISOString(),
        sessionId: res.sessionId || '',
        ok: seenRepos.size > 0 || seenFiles.size > 0,
        realRepos: [...seenRepos].slice(0, 4),
        keyFiles: [...seenFiles].slice(0, 14),
        existingEndpoints: [],
        missingEndpoints: [],
        summary: String(res.stdout || '').replace(/\s+/g, ' ').trim().slice(0, 260),
      },
    };
  }

  const parsedRepos = Array.isArray(parsed.impact?.repos)
    ? [...new Set(parsed.impact.repos.map((x) => String(x || '').trim()).filter((x) => validRepoSet.has(x)))]
    : [];
  const impactRepos = parsedRepos.length ? parsedRepos : ([...seenRepos].slice(0, 4).length ? [...seenRepos].slice(0, 4) : repos.slice(0, 1).map((r) => r.name));
  const parsedFiles = Array.isArray(parsed.impact?.files) ? parsed.impact.files.map(String).filter(Boolean) : [];
  const impactFiles = [...new Set([...parsedFiles, ...seenFiles])].slice(0, 16);
  const title = String(parsed.title || rawText.split(/[。！？\n]/)[0] || '新变更任务').trim().slice(0, 36);
  const decisions = normalizeDecisions(parsed.decisions);
  const plan = normalizePlan(parsed.plan, { title, impactRepos });

  const brief = {
    requirement: String(parsed.brief?.requirement || `解决「${rawText.split('\n')[0].slice(0, 48)}」的实际问题。`),
    goal: String(parsed.brief?.goal || '彻底根治问题并通过真实测试环境验证。'),
    approach: String(parsed.brief?.approach || plan.summary),
  };

  return {
    ok: true,
    sessionId: res.sessionId || '',
    planReady: Boolean(parsed.planReady && decisions.length === 0),
    analyzed: {
      title,
      aiSummary: String(parsed.aiSummary || brief.approach.replace(/\*\*/g, '').slice(0, 56)),
      brief,
      round: 1,
      impact: {
        repos: impactRepos,
        files: impactFiles,
        sharedRisks: Array.isArray(parsed.impact?.sharedRisks) ? parsed.impact.sharedRisks.map(String).slice(0, 4) : [],
        ruleWarnings: Array.isArray(parsed.impact?.ruleWarnings)
          ? parsed.impact.ruleWarnings.slice(0, 4).map((w) => ({
            ruleId: String(w.ruleId || 'ROOT_CAUSE'),
            severity: w.severity === 'pass' ? 'pass' : 'warn',
            text: String(w.text || ''),
          }))
          : [],
      },
      decisions,
      plan,
    },
    codeTrace: {
      at: new Date().toISOString(),
      sessionId: res.sessionId || '',
      ok: true,
      realRepos: impactRepos,
      keyFiles: impactFiles,
      existingEndpoints: Array.isArray(parsed.codeTrace?.existingEndpoints) ? parsed.codeTrace.existingEndpoints.map(String).slice(0, 12) : [],
      missingEndpoints: Array.isArray(parsed.codeTrace?.missingEndpoints) ? parsed.codeTrace.missingEndpoints.map(String).slice(0, 12) : [],
      summary: String(parsed.codeTrace?.summary || brief.approach.replace(/\*\*/g, '')).slice(0, 320),
    },
  };
}

export async function runDshFollowupGrill({
  bundle,
  change,
  answers = {},
  rootDir,
  pid,
  imageFilePaths = [],
  runDshHeadless,
  onStep,
  pushStackLog,
}) {
  const currentRound = Number(change.round || 1);
  const forceConverge = currentRound >= 2;
  const repoNames = (bundle?.repos || []).map((r) => r.name).filter(Boolean);
  const validRepoSet = new Set(repoNames);
  const ansSummary = (change.decisions || []).map((q) => {
    const a = answers[q.id];
    const picked = a && typeof a === 'object' ? `${a.key || ''}: ${a.text || ''}` : String(a || q.chosen || '');
    return `- ${q.id}（${q.question}） → 用户选择：${picked}`;
  }).join('\n');

  const prompt = [
    `【02 拍板 · 第 ${currentRound} 轮用户拍板回复（同一 DSH 主会话续跑）】`,
    ansSummary || '用户已确认默认推荐选项。',
    forceConverge
      ? '当前已达第 2 轮，请直接收敛（needMoreRound 必须为 false）并输出最终精炼计划！'
      : '请基于用户的回答判断是否还有重大业务/契约歧义；如果需要进一步查证源码，直接使用只读工具核实；若已清晰则设 needMoreRound: false 并输出最终计划。',
    '提醒：plan.briefMarkdown 与 plan.features 只锁定真实根因、涉及仓库边界与可客观验证的验收标准，不要写死限制开发的僵硬逐行处方。',
    '最后严格只输出一个 ```json``` 代码块：',
    '```json',
    '{',
    '  "needMoreRound": false,',
    '  "reason": "1句话说明收敛结论或为何追问（≤40字）",',
    '  "impactRepos": ["最终确认的真实涉事仓名"],',
    '  "impactFiles": ["新增核实的关键文件路径（可选）"],',
    '  "nextQuestions": [],',
    '  "plan": {',
    '    "summary": "1句话方案目标",',
    '    "briefMarkdown": "- **根因**：...\\n- **范围**：...\\n- **怎么验**：...",',
    '    "checklist": ["客观验收标准1", "验收标准2", "验收标准3"],',
    '    "features": [{"id": "F-001", "title": "条款标题", "acceptance": "可客观验证标准"}],',
    '    "worktreeSplits": [{"repoName": "主仓名", "repos": ["全部需改仓"], "title": "统一主票标题", "summary": "交付目标", "allowPaths": ["src/"], "order": 1}]',
    '  }',
    '}',
    '```',
  ].join('\n\n');

  let sid = (change.dshSessionCwd === rootDir && change.dshSessionId) ? change.dshSessionId : '';
  const validImages = (Array.isArray(imageFilePaths) ? imageFilePaths : []).filter(Boolean);
  const runTurn = (resumeSid) => runDshHeadless({
    cwd: rootDir,
    prompt: resumeSid
      ? prompt
      : `背景需求：${change.id} ${change.title}\n原始需求：${change.rawText}${validImages.length ? `\n附带截图（可用 read_image 查看）：${validImages.join(', ')}` : ''}\n此前侦察结论：${change.codeTrace?.summary || change.aiSummary || ''}\n\n${prompt}`,
    sessionId: resumeSid,
    permissionMode: 'read-only',
    reasoningEffort: 'high',
    idleTimeoutMs: 120000,
    maxWallMs: 300000,
    cancelKey: `${pid}:${change.id}:grill`,
    onEvent: (ev) => {
      if (ev.type === 'tool_call') {
        const inp = ev.input || {};
        const target = String(inp.file_path || inp.path || inp.pattern || inp.command || '').replace(`${rootDir}/`, '').slice(0, 88);
        onStep?.({ phase: 'DSH 结合拍板继续核查代码', pct: 60, kind: 'tool', toolName: String(ev.tool || 'tool'), stepText: `${ev.tool} → ${target}` });
      }
    },
  });

  let res = await runTurn(sid);
  if (!res.ok && !res.cancelled && /was recorded in\s+"[^"]+",\s+not\s+"[^"]+"/i.test(res.stderr || '')) {
    sid = '';
    res = await runTurn('');
  }
  const finalSid = res.sessionId || sid;
  const parsed = extractJsonObject(res.stdout || '');
  pushStackLog?.(pid, change.id, parsed ? 'info' : 'warn', `DSH 主控 Grill 第 ${currentRound} 轮收敛：parsed=${Boolean(parsed)} sid=${finalSid || '-'}`);

  if (!parsed) {
    return { ok: false, sessionId: finalSid };
  }

  const nextQuestions = forceConverge ? [] : normalizeDecisions(parsed.nextQuestions);
  const needMoreRound = !forceConverge && Boolean(parsed.needMoreRound) && nextQuestions.length > 0;
  const updatedRepos = Array.isArray(parsed.impactRepos)
    ? [...new Set(parsed.impactRepos.map((x) => String(x || '').trim()).filter((x) => validRepoSet.has(x)))]
    : [];
  const impactRepos = updatedRepos.length ? updatedRepos : (change.impact?.repos || []);
  const extraFiles = Array.isArray(parsed.impactFiles) ? parsed.impactFiles.map(String).filter(Boolean) : [];
  const plan = parsed.plan
    ? normalizePlan(parsed.plan, { title: change.title, impactRepos, fallbackChecklist: change.plan?.checklist || [] })
    : change.plan;

  return {
    ok: true,
    sessionId: finalSid,
    needMoreRound,
    nextRound: needMoreRound ? currentRound + 1 : currentRound,
    reason: String(parsed.reason || (needMoreRound ? '存在关键业务歧义，补充一轮确认。' : '核心边界已收敛，可进入 03 落地由同一 DSH 会话继续实现。')),
    nextQuestions,
    impactRepos,
    extraFiles,
    plan,
  };
}

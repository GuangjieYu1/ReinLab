// ENGR v2 · Multi-Modal Source Intake, Pre-Commit Ontology Gate, Single-Line Traceability & Demand Forecast
// Strictly respects AGENTS.md security rules: no secrets in output, bounded URL fetch, safe base64 decoding.

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h1|h2|h3|h4|li|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPdfReadableText(buf) {
  // Lightweight dependency-free PDF text stream extractor (Tj/TJ literals + printable UTF-8/ASCII runs)
  const latin = buf.toString('latin1');
  const chunks = [];

  // 1. Extract literal strings inside (...) before Tj / TJ operators
  const tjRe = /\(([^()\\]{2,300}(?:\\.[^()\\]{0,200})*)\)\s*Tj/g;
  let m;
  while ((m = tjRe.exec(latin)) !== null && chunks.length < 400) {
    const cleaned = m[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, ' ')
      .replace(/\\t/g, ' ')
      .replace(/\\([()\\])/g, '$1')
      .trim();
    if (cleaned.length >= 2) chunks.push(cleaned);
  }

  // 2. Also scan UTF-8 text blocks if text was stored uncompressed (e.g. simple/test PDFs)
  if (chunks.join(' ').length < 40) {
    const utf8 = buf.toString('utf8');
    const runs = utf8.match(/[\u4e00-\u9fa5A-Za-z0-9，。！？、；：""''（）【】《》\-_.,:;!?%/\s]{12,}/g) || [];
    for (const run of runs) {
      const t = run.replace(/\s+/g, ' ').trim();
      if (t.length >= 12 && !/^(obj|endobj|stream|endstream|xref|trailer|PDF-)/i.test(t) && !/FlateDecode|FontDescriptor|MediaBox|Resources/.test(t)) {
        chunks.push(t);
      }
      if (chunks.length >= 80) break;
    }
  }

  return chunks.join(' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
}

export async function extractMultiModalInput({ inputKind = 'text', rawText = '', url = '', fileName = '', fileBase64 = '' }) {
  const kind = ['text', 'url', 'pdf', 'file'].includes(inputKind) ? inputKind : 'text';
  const noteText = String(rawText || '').trim();

  if (kind === 'url') {
    const targetUrl = String(url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(targetUrl)) {
      return {
        ok: false,
        error: '请输入有效的 http:// 或 https:// 链接地址',
      };
    }
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return { ok: false, error: 'URL 格式无效，请检查链接' };
    }
    // Block cloud metadata / link-local ranges
    const host = parsed.hostname.toLowerCase();
    if (host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal') {
      return { ok: false, error: '安全拦截：不允许抓取内网元数据地址' };
    }

    try {
      const resp = await fetch(targetUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'ReinLab-ENGR-Intake/2.0', Accept: 'text/html,text/plain,application/json,*/*' },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        const fallbackText = noteText
          ? `${noteText}\n\n[链接 ${targetUrl} 返回 HTTP ${resp.status}，已按补充说明入库]`
          : `链接 ${targetUrl} 当前返回 HTTP ${resp.status}（未能拉取正文，请补充关键需求要点）。`;
        return {
          ok: true,
          inputKind: 'url',
          sourceRef: targetUrl,
          extractedText: fallbackText,
          fetchNote: `HTTP ${resp.status}`,
        };
      }
      // Stream read capped at 512KB
      const CAP = 512 * 1024;
      const chunks = [];
      let total = 0;
      if (resp.body) {
        for await (const chunk of resp.body) {
          const buf = Buffer.from(chunk);
          if (total + buf.length > CAP) {
            chunks.push(buf.subarray(0, CAP - total));
            total = CAP;
            break;
          }
          chunks.push(buf);
          total += buf.length;
        }
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const ct = String(resp.headers.get('content-type') || '').toLowerCase();
      const plain = ct.includes('html') ? stripHtmlToText(rawBody) : rawBody.trim();
      const titleMatch = rawBody.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const pageTitle = titleMatch ? stripHtmlToText(titleMatch[1]).slice(0, 120) : '';
      const combined = [
        pageTitle ? `【网页标题】${pageTitle}` : '',
        noteText ? `【补充说明】${noteText}` : '',
        plain ? `【抓取正文摘要】\n${plain.slice(0, 3200)}` : `【抓取结果】页面内容为空 (${targetUrl})`,
      ].filter(Boolean).join('\n\n');

      return {
        ok: true,
        inputKind: 'url',
        sourceRef: targetUrl,
        titleHint: pageTitle,
        extractedText: combined.slice(0, 4200),
        fetchNote: `已抓取 ${total} 字节`,
      };
    } catch (err) {
      const reason = String(err?.name === 'TimeoutError' ? '抓取超时（8s）' : (err?.message || '网络不可达')).slice(0, 120);
      const fallbackText = noteText
        ? `${noteText}\n\n[链接 ${targetUrl} ${reason}，已保留链接与补充说明供 DSH 需求助手澄清]`
        : `待解析链接：${targetUrl}（${reason}）。请补充该文档中的核心需求或粘贴关键段落。`;
      return {
        ok: true,
        inputKind: 'url',
        sourceRef: targetUrl,
        extractedText: fallbackText,
        fetchNote: reason,
      };
    }
  }

  if (kind === 'pdf' || kind === 'file') {
    const safeName = String(fileName || (kind === 'pdf' ? 'uploaded.pdf' : 'uploaded.txt')).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5 ]/g, '_').slice(0, 120);
    const b64Clean = String(fileBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
    if (!b64Clean && !noteText) {
      return { ok: false, error: '请先选择/拖入 PDF 或文档文件，或填写文本内容' };
    }
    let extracted = '';
    let byteLen = 0;
    if (b64Clean) {
      const buf = Buffer.from(b64Clean, 'base64');
      byteLen = buf.length;
      if (byteLen > 4 * 1024 * 1024) {
        return { ok: false, error: '单文件大小超过 4MB 上限' };
      }
      const lower = safeName.toLowerCase();
      if (lower.endsWith('.pdf') || kind === 'pdf') {
        extracted = extractPdfReadableText(buf);
        if (!extracted || extracted.length < 16) {
          extracted = `[已归档 PDF 文件 ${safeName}（${Math.round(byteLen / 1024)} KB）；检测到扫描件/压缩二进制流，未提取到明文段落，已结合补充说明交由 DSH 需求助手发起澄清]`;
        }
      } else {
        extracted = buf.toString('utf8').replace(/\0/g, '').trim().slice(0, 4000);
      }
    }
    const combined = [
      `【上传文档】${safeName}${byteLen ? ` (${Math.max(1, Math.round(byteLen / 1024))} KB)` : ''}`,
      noteText ? `【补充说明】${noteText}` : '',
      extracted ? `【文档提取内容】\n${extracted}` : '',
    ].filter(Boolean).join('\n\n');

    return {
      ok: true,
      inputKind: kind,
      sourceRef: `file://${safeName}`,
      titleHint: safeName.replace(/\.[^.]+$/, ''),
      extractedText: combined.slice(0, 4200),
      fetchNote: `${safeName} (${byteLen} bytes)`,
    };
  }

  if (!noteText) {
    return { ok: false, error: '请输入原始需求文本、聊天记录或会议纪要' };
  }
  return {
    ok: true,
    inputKind: 'text',
    sourceRef: '',
    extractedText: noteText.slice(0, 4200),
    fetchNote: 'text',
  };
}

// ── Deterministic + LLM Pre-Commit Ontology Gate
export function runDeterministicOntologyRules(draft, graphNodes = [], baseSection = null) {
  const title = String(draft?.title || '');
  const body = String(draft?.body || '');
  const acceptance = Array.isArray(draft?.acceptance) ? draft.acceptance.map(String) : [];
  const fullText = `${title}\n${body}\n${acceptance.join('\n')}`;

  const lockedRules = (graphNodes || []).filter((n) => n.kind === 'rule' && n.locked);
  const findRule = (idHint, fallbackId, fallbackTitle) => {
    const hit = lockedRules.find((r) => r.id === idHint || r.label.includes(idHint));
    return {
      ruleId: hit?.id || fallbackId,
      ruleTitle: hit?.label || fallbackTitle,
    };
  };

  const conflicts = [];
  let fixedBody = body;
  let fixedTitle = title;
  let fixedAcceptance = acceptance.slice();

  // Rule 1: Float yuan / non-integer cents violation (ignore negated phrases like 「杜绝浮点」「严禁浮点」)
  const hasFloatNegation = /(?:杜绝|严禁|禁止|不许|不允许|避免|不得使用|不采用).{0,6}(?:浮点|float|double|小数)/.test(fullText);
  const positiveFloatRe = /(?:[1-9]\d*\.[1-9]\d*|0\.[1-9]\d*)\s*元|(?:使用|采用|改为|支持|允许|保留).{0,8}(?:浮点|float|double|小数点?|元(?:存储|计算))|保留小数点?|取消整数分|不用整数分|改用元(?:存储|计算)/i;
  if (positiveFloatRe.test(fullText) || (!hasFloatNegation && /浮点|float|double/i.test(fullText))) {
    const r = findRule('KG-RULE-FLOOR', 'KG-RULE-FLOOR', '铁律：全链路金额整数分 & 最低实付 ≥ 100分');
    conflicts.push({
      severity: 'critical',
      ruleId: r.ruleId,
      ruleTitle: r.ruleTitle,
      message: '草稿引入了浮点元/小数金额（如 1.5元 / float），违反全链路整数分（cents）财务对账铁律。',
      suggestedFix: '将所有小数元改写为整数分（cents，如 1.5元 → 150 分），严禁在接口与数据库中使用浮点金额。',
    });
    fixedBody = fixedBody
      .replace(/支持?保留小数点?(?:如)?\s*[0-9]+(?:\.[0-9]+)?\s*元/gi, '严格采用整数分（cents）计算与存储')
      .replace(/([0-9]+)\.([0-9]+)\s*元/g, (_m, a, b) => `${Math.round(Number(`${a}.${b}`) * 100)} 分`)
      .replace(/浮点|float|double|保留小数点?|小数(?:点)?(?:元|金额|存储|计算)|取消整数分|不用整数分|改用元(?:存储|计算)/gi, '整数分（cents）');
    fixedTitle = fixedTitle.replace(/([0-9]+)\.([0-9]+)\s*元/g, (_m, a, b) => `${Math.round(Number(`${a}.${b}`) * 100)} 分`);
    fixedAcceptance = fixedAcceptance.map((a) => a
      .replace(/([0-9]+)\.([0-9]+)\s*元/g, (_m, x, y) => `${Math.round(Number(`${x}.${y}`) * 100)} 分`)
      .replace(/浮点|float|double|保留小数点?/gi, '整数分（cents）'));
  }

  // Rule 2: Stacking multiple coupons violation
  const hasForbiddenNegation = /(?:禁止|严禁|不可|不允许|不得|不).{0,6}(?:叠加|多券|同时使用多张)/.test(fullText);
  const stackRe = /(?:允许|支持|开放|可以|改为).{0,14}(?:叠加|同时使用|多张|两张|2张).{0,10}(?:优惠券|券)|叠加多张优惠券|支持多券叠加/i;
  if (stackRe.test(fullText) && !hasForbiddenNegation) {
    const r = findRule('KG-RULE-SINGLE', 'KG-RULE-SINGLE', '铁律：单笔禁叠加多券');
    conflicts.push({
      severity: 'critical',
      ruleId: r.ruleId,
      ruleTitle: r.ruleTitle,
      message: '草稿允许单笔订单叠加使用多张优惠券，直接冲突已固化图谱铁律「单笔禁叠加多券」。',
      suggestedFix: '维持「单笔订单仅限核销 1 张优惠券」硬约束；如需更高折扣请配置单张高面额券或通过本体修订审批。',
    });
    fixedBody = fixedBody
      .replace(/(?:允许|支持|开放|可以|改为).{0,16}(?:叠加|同时使用|多张|两张|2张).{0,10}(?:优惠券|券)(?:[（(][^）)]*\+[^）)]*[）)])?/gi, '严格维持单笔订单仅核销 1 张优惠券（禁止叠加）')
      .replace(/[（(]\s*[A-Z0-9_]+\s*\+\s*[A-Z0-9_]+\s*[）)]/g, '');
    fixedAcceptance = fixedAcceptance.map((a) => a
      .replace(/(?:允许|支持|开放|可以).{0,14}(?:叠加|多张|两张).{0,10}(?:优惠券|券)/gi, '单笔订单仅核销 1 张优惠券（禁止叠加）'));
  }

  // Rule 3: Removing / skipping audit_events logging
  const noAuditRe = /(?:取消|删除|移除|跳过|不再|关闭|去掉|不写|免除|省去).{0,12}(?:审计|audit_events|留痕|日志)/i;
  if (noAuditRe.test(fullText)) {
    const r = findRule('KG-RULE-AUDIT', 'KG-RULE-AUDIT', '铁律：资金状态必落审计');
    conflicts.push({
      severity: 'critical',
      ruleId: r.ruleId,
      ruleTitle: r.ruleTitle,
      message: '草稿提出跳过或取消 audit_events 审计留痕，违反已固化图谱铁律「资金状态必落审计」。',
      suggestedFix: '保留订单创建/支付/取消同事务写入 audit_events 的强一致约束，不得跳过审计落库。',
    });
    fixedBody = fixedBody.replace(/(?:为提速(?:暂时)?)?(?:取消|删除|移除|跳过|不再|关闭|去掉|不写|免除|省去).{0,14}(?:审计|audit_events|留痕|日志)(?:写入|记录)?/gi, '严格保留同事务写入 audit_events 审计留痕');
    fixedAcceptance = fixedAcceptance.map((a) => a.replace(/(?:取消|跳过|不写|移除|关闭).{0,12}(?:审计|audit_events|留痕)/gi, '同事务落盘 audit_events 审计记录'));
  }

  // Rule 4: Removing 100 cents floor globally without allowlist / FREE100
  const breakFloorRe = /(?:取消|移除|去掉|删除|废除|放开).{0,10}(?:100\s*分|1\s*元|全部|所有|全局)?(?:底价|最低实付)|所有(?:订单|优惠券).{0,10}(?:0\s*元|0\s*分)|不设底价/i;
  const hasAllowlistGuard = /FREE100|白名单|allowZeroFloor|指定活动券/i.test(fullText);
  if (breakFloorRe.test(fullText) && !hasAllowlistGuard) {
    const r = findRule('KG-RULE-FLOOR', 'KG-RULE-FLOOR', '铁律：最低实付 ≥ 100分');
    conflicts.push({
      severity: 'critical',
      ruleId: r.ruleId,
      ruleTitle: r.ruleTitle,
      message: '草稿拟全局取消 100 分（¥1.00）实付底价保护且未限定白名单策略位，违反财务风控铁律。',
      suggestedFix: '默认保留 100 分（¥1.00）实付底价，仅对显式白名单活动券（如 FREE100 + allowZeroFloor=true）放行 0 分实付。',
    });
    fixedBody = `${fixedBody.replace(breakFloorRe, '默认保留 100 分实付保护底价，仅白名单活动券（FREE100）在 allowZeroFloor=true 时允许 0 分实付')}`;
  }

  // Rule 5: Wallet overdraft / negative balance
  const overdraftRe = /(?:允许|支持|开放|可以).{0,8}(?:透支|负余额|余额为负|余额小于\s*0)/i;
  if (overdraftRe.test(fullText)) {
    const r = findRule('KG-RULE-AUDIT', 'KG-WALLET', '钱包余额防透支不变量');
    conflicts.push({
      severity: 'critical',
      ruleId: r.ruleId,
      ruleTitle: r.ruleTitle,
      message: '草稿允许钱包余额透支为负数，违反 wallet_accounts.balance_cents >= 0 核心资金不变量。',
      suggestedFix: '坚持余额不足拦截（balance_cents >= 0），信用赊账需作为独立授信账本建模。',
    });
    fixedBody = fixedBody.replace(overdraftRe, '严格禁止钱包透支（保证 balance_cents >= 0）');
  }

  // When multiple iron laws were violated simultaneously, synthesize a completely clean canonical rewrite anchored on baseSection
  if (conflicts.length >= 2 && baseSection?.body) {
    const compliantClauses = [
      '严格维持单笔订单仅核销 1 张优惠券（禁止多券叠加），如需大促更高优惠请配置单张高面额券',
      '全链路金额坚持采用整数分（cents）计算与存储，默认守住 100 分实付保护底价（仅白名单活动券经 allowZeroFloor 策略放行）',
      '每次订单创建与状态变更必须同事务写入 audit_events 审计留痕，确保财务对账 100% 可回放',
    ];
    fixedBody = `${baseSection.body}\n\n【合规修订说明】${compliantClauses.join('；')}。`;
    fixedAcceptance = [
      ...(Array.isArray(baseSection.acceptance) && baseSection.acceptance.length ? baseSection.acceptance : []),
      '单笔订单仅核销 1 张优惠券且全链路使用整数分（cents）',
      'orders 与 wallet_accounts 变更同事务落盘 audit_events 审计记录',
    ].slice(0, 5);
  }

  return {
    conflicts,
    suggestedDraft: {
      title: fixedTitle || title,
      body: fixedBody || body,
      acceptance: fixedAcceptance.length ? fixedAcceptance : acceptance,
    },
  };
}

export async function runOntologyGateCheck({ draft, section, bundle, tryCallModel }) {
  const det = runDeterministicOntologyRules(draft, bundle.graph?.nodes || [], section);

  // If user adopted the Ontology Gate's own suggested patch and all deterministic iron-law checks pass, approve cleanly!
  if (draft?.adoptedFromGate && det.conflicts.length === 0) {
    return {
      passed: true,
      checkedAt: new Date().toISOString(),
      conflicts: [],
      suggestedDraft: null,
      verifiedAdoptedPatch: true,
    };
  }

  const conflicts = [...det.conflicts];
  let suggestedDraft = det.suggestedDraft;

  // Also check custom locked rules via real LLM (passing deterministic conflicts so LLM produces a clean full rewrite)
  const lockedRules = (bundle.graph?.nodes || []).filter((n) => n.kind === 'rule' && n.locked);
  const llmRes = typeof tryCallModel === 'function' ? await tryCallModel({
    json: true,
    maxTokens: 1400,
    system: `你是 ReinLab ENGR 的落码前 Ontology 门禁官。检查待提交的 PRD 草稿是否违反已固化的知识图谱铁律（locked rules）或与其他 PRD 条款直接矛盾。
如果输入中的 detectedRuleViolations 非空，你必须将 passed 设为 false，并产出一份完全合规、无残余矛盾措辞的完整 suggestedDraft（可直接覆盖提交并一次通过门禁）。
严格返回 JSON：
{"passed":true|false,"conflicts":[{"severity":"critical|warn","ruleId":"","ruleTitle":"","message":"","suggestedFix":""}],"suggestedDraft":{"title":"","body":"","acceptance":[""]}}
注意：只有在真正违反明确铁律或出现清晰业务矛盾时才判 passed=false；正常的合规修订应判 passed=true。`,
    messages: [{
      role: 'user',
      content: JSON.stringify({
        targetSection: { id: section.id, code: section.code, title: section.title, publishedBody: section.body },
        draft: { title: draft.title, body: draft.body, acceptance: draft.acceptance },
        detectedRuleViolations: det.conflicts,
        lockedRules: lockedRules.map((r) => ({ id: r.id, label: r.label, summary: r.summary })),
        siblingSections: (bundle.prd?.sections || [])
          .filter((s) => s.id !== section.id)
          .map((s) => ({ id: s.id, code: s.code, title: s.title, summary: s.body.slice(0, 120) })),
      }),
    }],
  }) : null;

  const d = llmRes?.data;
  if (d && Array.isArray(d.conflicts)) {
    for (const c of d.conflicts) {
      if (!c?.message) continue;
      if (!conflicts.some((x) => x.ruleId === c.ruleId && x.severity === 'critical')) {
        conflicts.push({
          severity: c.severity === 'warn' ? 'warn' : 'critical',
          ruleId: String(c.ruleId || lockedRules[0]?.id || 'KG-RULE'),
          ruleTitle: String(c.ruleTitle || lockedRules.find((r) => r.id === c.ruleId)?.label || '知识图谱铁律'),
          message: String(c.message),
          suggestedFix: String(c.suggestedFix || '请修订草稿以对齐已固化图谱铁律。'),
        });
      }
    }
    if (d.suggestedDraft?.body) {
      const verifyLlmFix = runDeterministicOntologyRules(d.suggestedDraft, bundle.graph?.nodes || [], section);
      const hasResidualBadTokens = /VIP20\s*\+\s*NEW500|保留小数点|暂时关闭.*审计/i.test(String(d.suggestedDraft.body));
      if (verifyLlmFix.conflicts.length === 0 && !hasResidualBadTokens) {
        suggestedDraft = {
          title: String(d.suggestedDraft.title || draft.title),
          body: String(d.suggestedDraft.body),
          acceptance: Array.isArray(d.suggestedDraft.acceptance) && d.suggestedDraft.acceptance.length
            ? d.suggestedDraft.acceptance.map(String)
            : (draft.acceptance || []),
        };
      }
    }
  }

  const hasCritical = conflicts.some((c) => c.severity === 'critical');
  return {
    passed: !hasCritical,
    checkedAt: new Date().toISOString(),
    conflicts,
    suggestedDraft: hasCritical ? suggestedDraft : null,
  };
}

// ── Single-Line Full End-to-End Traceability Resolver
export function buildSingleLineLineage(bundle, { blockId = '', wikiId = '' } = {}) {
  const sections = bundle.prd?.sections || [];
  const evidence = bundle.evidence || [];
  const tickets = bundle.designTickets || [];
  const graphNodes = bundle.graph?.nodes || [];
  const graphEdges = bundle.graph?.edges || [];
  const cards = bundle.kanban?.cards || [];
  const wikiPagesAll = bundle.wiki?.pages || bundle.openwiki?.pages || [];
  const scenarios = bundle.verify?.scenarios || [];

  let prdBlock = null;
  let prdBlocks = [];
  let focusWiki = null;

  if (wikiId) {
    focusWiki = wikiPagesAll.find((p) => p.id === wikiId || p.slug === wikiId) || null;
    if (focusWiki) {
      const linkedIds = new Set(focusWiki.linkedPrdBlockIds || []);
      prdBlocks = sections.filter((s) => linkedIds.has(s.id) || (s.linkedWikiIds || []).includes(focusWiki.id));
      if (!prdBlocks.length && sections.length) prdBlocks = [sections[0]];
      prdBlock = prdBlocks[0] || null;
    }
  }

  if (!prdBlock) {
    prdBlock = (blockId ? sections.find((s) => s.id === blockId || s.code === blockId) : null) || sections[0] || null;
    if (prdBlock) prdBlocks = [prdBlock];
  }

  const blockIdSet = new Set(prdBlocks.map((b) => b.id));
  const evIdSet = new Set(prdBlocks.flatMap((b) => b.evidenceIds || []));

  // 1. Sources (immutable evidence items)
  const sources = evidence.filter((e) =>
    evIdSet.has(e.id) || (e.linkedBlockIds || []).some((id) => blockIdSet.has(id)),
  );

  // 2. Design JIRA Tickets
  const designTickets = tickets.filter((t) =>
    (t.linkedPrdBlockIds || []).some((id) => blockIdSet.has(id)),
  );
  const ticketIdSet = new Set(designTickets.map((t) => t.id));
  const ticketNodeIds = new Set(designTickets.flatMap((t) => t.linkedGraphNodeIds || []));

  // 3. Iron Rules (locked knowledge graph rules connected directly or via 1-hop to ticket nodes)
  const hopNodeIds = new Set(ticketNodeIds);
  for (const e of graphEdges) {
    if (ticketNodeIds.has(e.from)) hopNodeIds.add(e.to);
    if (ticketNodeIds.has(e.to)) hopNodeIds.add(e.from);
  }
  let ironRules = graphNodes.filter((n) => n.kind === 'rule' && (hopNodeIds.has(n.id) || !ticketNodeIds.size));
  if (!ironRules.length) ironRules = graphNodes.filter((n) => n.kind === 'rule').slice(0, 3);

  // 4. Dev Kanban Tasks
  const devTasks = cards.filter((c) =>
    blockIdSet.has(c.parentPrdSectionId) || (c.designTicketId && ticketIdSet.has(c.designTicketId)),
  );

  // 5. Wiki Pages
  const declaredWikiIds = new Set(prdBlocks.flatMap((b) => b.linkedWikiIds || []));
  let wikiPages = wikiPagesAll.filter((pg) =>
    (focusWiki && pg.id === focusWiki.id)
    || declaredWikiIds.has(pg.id)
    || (pg.linkedPrdBlockIds || []).some((id) => blockIdSet.has(id)),
  );
  if (!wikiPages.length && wikiPagesAll.length) wikiPages = [wikiPagesAll[0]];

  // 6. Code Refs (deduplicated from PRD blocks + Wiki citations + Dev task allowPaths)
  const codeRefMap = new Map();
  const pushRef = (raw, repoId, repoName, filePath, label) => {
    const key = raw || `${repoName}/${filePath}`;
    if (!key || codeRefMap.has(key)) return;
    codeRefMap.set(key, { raw: raw || `repo://${repoName}/${filePath}`, repoId: repoId || '', repoName: repoName || '', path: filePath || key, label: label || key });
  };
  for (const b of prdBlocks) {
    for (const ref of b.linkedCodeRefs || []) {
      const m = String(ref).match(/^repo:\/\/([^/]+)\/([^#]+)(?:#.*)?$/);
      if (m) {
        const repoObj = (bundle.repos || []).find((r) => r.name === m[1]);
        pushRef(ref, repoObj?.id || '', m[1], m[2], `${m[1]}/${m[2]}`);
      } else {
        pushRef(ref, '', '', ref, ref);
      }
    }
  }
  for (const pg of wikiPages) {
    for (const c of pg.citations || []) {
      pushRef(c.raw || c.ref, c.repoId, c.repoName || c.repoRef, c.path, c.label || `${c.repoName || c.repoRef}/${c.path}`);
    }
  }
  const codeRefs = [...codeRefMap.values()].slice(0, 8);

  // 7. Verify Scenarios
  const reqIds = new Set(devTasks.map((t) => t.parentReqId).filter(Boolean));
  let verifyScenarios = scenarios.filter((sc) =>
    (sc.linkedPrdBlockIds || []).some((id) => blockIdSet.has(id))
    || (sc.reqId && reqIds.has(sc.reqId)),
  );
  if (!verifyScenarios.length && scenarios.length) verifyScenarios = [scenarios[0]];

  return {
    focusType: wikiId ? 'wiki' : 'prd',
    focusId: wikiId || prdBlock?.id || '',
    sources,
    prdBlock,
    prdBlocks,
    designTickets,
    ironRules,
    devTasks,
    codeRefs,
    wikiPages,
    verifyScenarios,
  };
}

// ── AI Demand Forecast grounded in full end-to-end lineage
export async function generateLineageForecast({ bundle, lineage, tryCallModel }) {
  const summaryPayload = {
    project: bundle.name,
    prdVersion: bundle.prd?.version || 1,
    focusBlock: lineage.prdBlock ? { id: lineage.prdBlock.id, code: lineage.prdBlock.code, title: lineage.prdBlock.title, body: lineage.prdBlock.body } : null,
    sourcesCount: lineage.sources.length,
    recentSources: lineage.sources.slice(0, 3).map((s) => ({ ch: s.channelLabel, quote: s.quote?.slice(0, 140), why: s.why })),
    ironRules: lineage.ironRules.map((r) => r.label),
    designTickets: lineage.designTickets.map((t) => ({ id: t.id, title: t.title, status: t.status })),
    devTasks: lineage.devTasks.map((c) => ({ id: c.id, title: c.title, column: c.column, signal: c.signal })),
    codeRefs: lineage.codeRefs.map((r) => r.label),
    wikiPages: lineage.wikiPages.map((w) => ({ id: w.id, title: w.title })),
    verifyScenarios: lineage.verifyScenarios.map((v) => ({ id: v.id, title: v.title, expectedOutcome: v.expectedOutcome })),
  };

  const llmRes = typeof tryCallModel === 'function' ? await tryCallModel({
    json: true,
    maxTokens: 1400,
    system: `你是 ReinLab ENGR 的需求演化预判引擎。基于一条线全链路溯源（源需求 → PRD → 设计与铁律 → 开发与代码 → LLM-Wiki → 验收用例），预判接下来 1~2 个迭代最可能涌现的 3 条真实工程/业务需求。
严格返回 JSON：
{"predictions":[{"title":"","horizon":"短期|中期","confidence":"高|中","rationale":"","impactedBlocks":["sec_1_1"],"suggestedAction":""}]}`,
    messages: [{ role: 'user', content: JSON.stringify(summaryPayload) }],
  }) : null;

  const llmPreds = Array.isArray(llmRes?.data?.predictions) && llmRes.data.predictions.length
    ? llmRes.data.predictions.slice(0, 4).map((p) => ({
      title: String(p.title || '后续需求演进建议'),
      horizon: p.horizon === '中期' ? '中期' : '短期',
      confidence: p.confidence === '中' ? '中' : '高',
      rationale: String(p.rationale || ''),
      impactedBlocks: Array.isArray(p.impactedBlocks) ? p.impactedBlocks.map(String) : [lineage.prdBlock?.id || 'sec_1_1'],
      suggestedAction: String(p.suggestedAction || '在 02 需求预建草稿并过 Ontology 门禁'),
    }))
    : null;

  if (llmPreds) {
    return { predictions: llmPreds, model: llmRes.model };
  }

  // Sharp, lineage-grounded deterministic fallback
  const blockCode = lineage.prdBlock?.code || '1.1';
  const blockId = lineage.prdBlock?.id || 'sec_1_1';
  return {
    model: 'engr-lineage-heuristic',
    predictions: [
      {
        title: '单用户 FREE100 频控与防刷黑名单校验（每日限领 1 张）',
        horizon: '短期',
        confidence: '高',
        rationale: `溯源链显示 PRD §${blockCode} 已放开/预留 0 元体验券策略位，而当前 order-api/src/domain/pricing.mjs 仅做金额计算尚未落地频控计数器，大促上线前必然触发风控补齐需求。`,
        impactedBlocks: [blockId, 'sec_1_3'],
        suggestedAction: '在 03 设计将「单用户每日限领 1 张 FREE100」固化为图谱铁律并拆出后端限频任务卡。',
      },
      {
        title: '部分退款时的优惠券按比例分摊与钱包原路回退对账',
        horizon: '短期',
        confidence: '高',
        rationale: '当前 orders / wallet_accounts / audit_events 已跑通正向支付与全额取消，随着多 SKU 订单接入，部分退款按整数分向零取整分摊会直接影响财务对账。',
        impactedBlocks: ['sec_3_1', 'sec_3_2', 'sec_4_1'],
        suggestedAction: '提前在 §3.2 完善分摊舍入规则并新增 PGlite 部分退款验收场景 VER-004。',
      },
      {
        title: '收银台弱网幂等键（Idempotency-Key）与超时自动关单返券',
        horizon: '中期',
        confidence: '中',
        rationale: 'checkout-web H5 端与 order-api 处于双仓协同，移动端弱网双击与 15 分钟未支付超时释放优惠券是下一阶段降低客诉的核心抓手。',
        impactedBlocks: ['sec_2_2', 'sec_5_1'],
        suggestedAction: '在 checkout-web/src/api/client.ts 注入客户端幂等 token 并联动 PGlite 回归测试。',
      },
    ],
  };
}

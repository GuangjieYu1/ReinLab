/**
 * Batch 4 Frontend: Dual-Gate Mastery Panel (Feynman Teach-Back + Remediation Loop + Closed-Book Header).
 * Integrates seamlessly into the existing Rhine Lab Proctored Examination Room (#curr-examroom).
 */

export interface MasteryPanelDeps {
  esc: (s: unknown) => string;
  renderRichMd: (md: string, opts?: Record<string, unknown>) => string;
  api: (method: string, path: string, body?: unknown) => Promise<any>;
  toast: (msg: string, kind?: string) => void;
  onProjectUpdate: (project: any) => void;
  onJumpLesson: (lessonNo: string) => void;
  onStartTargetedExam: (patchId: string) => void;
  onStartFullExam: () => void;
  onCloseExam: () => void;
}

const dismissedTeachbackIds = new Set<string>();

export function activePatchForNode(p: any, nodeId: string): any | null {
  const patches: any[] = Array.isArray(p?.patches) ? p.patches : [];
  const node = (p?.nodes || []).find((x: any) => x.id === nodeId);
  const activeId = node?.mastery?.activePatchId;
  if (activeId) {
    const found = patches.find((pt) => pt.id === activeId && pt.status !== 'resolved');
    if (found) return found;
  }
  return patches.find((pt) => pt.nodeId === nodeId && pt.status !== 'resolved') || null;
}

export function renderDualGateStepperHtml(node: any): string {
  const m = node?.mastery;
  if (!m || m.policy !== 'dual_gate') return '';
  const tbDone = !!m.teachbackPassed;
  const exDone = !!m.practicalPassed || node?.status === 'mastered';
  const rem = m.phase === 'remediation';
  return `
    <div class="curr-dg-bar" data-phase="${m.phase || 'learning'}">
      <span class="curr-dg-step" data-st="${tbDone ? 'done' : m.phase === 'teachback' ? 'cur' : 'todo'}"><b>① 费曼复述</b><small>${tbDone ? '已通关' : '教懂困惑学徒 ≥80'}</small></span>
      <i class="curr-dg-arr">→</i>
      <span class="curr-dg-step" data-st="${exDone ? 'done' : m.phase === 'exam_active' || m.phase === 'exam_ready' ? 'cur' : 'todo'}"><b>② 闭卷实战</b><small>${exDone ? '已通关' : '工作台闭卷 ≥80%'}</small></span>
      ${rem ? `<i class="curr-dg-arr">→</i><span class="curr-dg-step" data-st="warn"><b>↻ 回炉补洞</b><small>薄弱项定向补课与复考</small></span>` : ''}
    </div>`;
}

/**
 * Renders either the Remediation Patch view or the Feynman Teach-Back view inside `room`.
 * Returns true if it took over rendering (meaning caller should not render the exam paper yet).
 */
export function renderMasteryGateIfNeeded(
  room: HTMLElement,
  p: any,
  n: any,
  telemetryHtml: string,
  deps: MasteryPanelDeps,
): boolean {
  const m = n?.mastery;
  if (!m || m.policy !== 'dual_gate') return false;
  if (m.phase === 'exam_active') return false;
  const patch = activePatchForNode(p, n.id);

  // ── View A: Auto-Remediation Patch Card ──────────────────────────────
  if (m.phase === 'remediation' && patch) {
    const lessonNos: string[] = Array.isArray(patch.lessonNos) ? patch.lessonNos : [];
    const retestReady = patch.status === 'retest_ready';
    room.dataset.sealed = '0';
    room.innerHTML = `${telemetryHtml}
      ${renderDualGateStepperHtml(n)}
      <div class="curr-dg-stage">
        <article class="curr-rem-card">
          <header class="curr-rem-head">
            <div>
              <small>REMEDIATION PATCH // ${deps.esc(patch.id)}</small>
              <h3>回炉补洞处方 · ${patch.source === 'teachback' ? '费曼复述纠偏' : '闭卷实战补洞'}</h3>
            </div>
            <span class="curr-rem-st" data-ready="${retestReady ? '1' : '0'}">${retestReady ? '已可定向复考' : '待完成微练'}</span>
          </header>
          ${(patch.failedConceptIds || []).length ? `<div class="curr-rem-tags">${patch.failedConceptIds.map((c: string) => `<span>${deps.esc(c)}</span>`).join('')}</div>` : ''}
          <section class="curr-rem-sec">
            <h4>卡点直击</h4>
            <div>${deps.renderRichMd(patch.explanation || '')}</div>
          </section>
          ${patch.example ? `<section class="curr-rem-sec"><h4>对照纠偏例子</h4><div>${deps.renderRichMd(patch.example)}</div></section>` : ''}
          ${
            lessonNos.length
              ? `<div class="curr-rem-lessons">
                  <span>建议回看微课：</span>
                  ${lessonNos.map((no) => `<button type="button" class="curr-rem-jump" data-jump-lesson="${deps.esc(no)}">跳回第 ${deps.esc(no)} 节 ↗</button>`).join('')}
                </div>`
              : ''
          }
          <section class="curr-rem-sec curr-rem-ex">
            <h4>补洞迁移微练</h4>
            <div class="curr-rem-q">${deps.renderRichMd(patch.exercise || '用你自己的话重新解释刚才出错的核心概念，并举 1 个新例子。')}</div>
            <textarea id="curr-rem-ans" rows="4" placeholder="写下你的补洞练习解答…">${deps.esc(patch.lastAnswer || '')}</textarea>
            ${patch.lastFeedback ? `<p class="curr-rem-fb">${deps.esc(patch.lastFeedback)}</p>` : ''}
            <div class="curr-rem-btns">
              <button type="button" class="curr-dg-primary" id="curr-rem-submit">提交补洞微练 →</button>
              ${
                retestReady
                  ? `<button type="button" class="curr-dg-accent" id="curr-rem-retest">${
                      patch.source === 'teachback' ? '进入定向费曼复述 →' : '进入定向闭卷复考 →'
                    }</button>`
                  : ''
              }
            </div>
          </section>
        </article>
      </div>`;

    room.querySelector('#curr-exam-close')?.addEventListener('click', deps.onCloseExam);
    room.querySelectorAll<HTMLElement>('[data-jump-lesson]').forEach((btn) => {
      btn.addEventListener('click', () => deps.onJumpLesson(btn.dataset.jumpLesson || '01'));
    });
    room.querySelector('#curr-rem-submit')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      const ans = (room.querySelector('#curr-rem-ans') as HTMLTextAreaElement | null)?.value?.trim() || '';
      if (!ans) {
        deps.toast('请先写下补洞微练解答', 'error');
        return;
      }
      btn.disabled = true;
      btn.textContent = '评审中…';
      try {
        const r = await deps.api('POST', `/api/projects/${p.id}/nodes/${n.id}/patches/${patch.id}/complete`, {
          answer: ans,
        });
        if (r?.project) deps.onProjectUpdate(r.project);
        deps.toast(r?.passed ? '补洞微练通过！现可进入定向复考' : '还差一点，请按反馈再修正一下', r?.passed ? 'ok' : '');
      } catch (e: any) {
        deps.toast(`提交失败：${e?.message || '未知错误'}`, 'error');
        btn.disabled = false;
        btn.textContent = '提交补洞微练 →';
      }
    });
    room.querySelector('#curr-rem-retest')?.addEventListener('click', async () => {
      if (patch.source === 'teachback') {
        try {
          const r = await deps.api('POST', `/api/projects/${p.id}/nodes/${n.id}/teachback/start`, {
            patchId: patch.id,
          });
          if (r?.project) deps.onProjectUpdate(r.project);
        } catch (e: any) {
          deps.toast(`重启费曼复述失败：${e?.message || '未知错误'}`, 'error');
        }
      } else {
        deps.onStartTargetedExam(patch.id);
      }
    });
    return true;
  }

  // ── View B: Gate 1 — Feynman Teach-Back (含通过后的评分总结页，点按钮再入第 ② 关) ──
  const tb = p?.teachbacks?.[n.id] || null;
  const showPassSummary =
    !!m.teachbackPassed &&
    !n.exam &&
    !!tb?.verdict?.passed &&
    !dismissedTeachbackIds.has(String(tb.id || ''));
  if (!m.teachbackPassed || showPassSummary) {
    const isActive = tb && tb.status === 'active';
    const verdict = tb?.verdict || null;
    room.dataset.sealed = '0';
    room.innerHTML = `${telemetryHtml}
      ${renderDualGateStepperHtml(n)}
      <div class="curr-dg-stage">
        <article class="curr-tb-card">
          <header class="curr-tb-head">
            <div>
              <small>GATE 01 // FEYNMAN TEACH-BACK · ${deps.esc(n.id)}</small>
              <h3>第一关：费曼复述（把困惑的学徒真正教懂）</h3>
            </div>
            ${tb ? `<span class="curr-tb-badge">第 ${tb.learnerTurns || 0} / 3 轮</span>` : ''}
          </header>
          ${
            !tb
              ? `<div class="curr-tb-empty">
                  <p>AI 将扮演一名带着典型认知迷思的学徒，向你追问 2–3 轮。请你用自己的语言、直觉例子和边界条件把它讲通（总分 ≥80 且核心概念达标即通过第一关，解锁第二关闭卷实战）。</p>
                  <button type="button" class="curr-dg-primary" id="curr-tb-start">开始费曼复述 →</button>
                </div>`
              : `<div class="curr-tb-chat" id="curr-tb-chat">
                  ${(tb.rounds || [])
                    .map(
                      (turn: any) => `<div class="curr-tb-msg" data-role="${deps.esc(turn.role)}">
                        <span>${turn.role === 'mentee' ? deps.esc(tb.menteeName || '困惑学徒') : '我（讲授者）'}</span>
                        <div>${deps.renderRichMd(turn.content || '')}</div>
                      </div>`,
                    )
                    .join('')}
                </div>
                ${
                  verdict
                    ? `<div class="curr-tb-verdict" data-pass="${verdict.passed ? '1' : '0'}">
                        <div class="curr-tb-vhead">
                          <strong>${verdict.passed ? '✓ 费曼复述通过' : '✗ 复述未达标 · 已生成回炉补丁'}</strong>
                          <b>${verdict.total} / 100</b>
                        </div>
                        <div class="curr-tb-scores">
                          <span>核心概念 ${verdict.coreCorrectness}/40</span>
                          <span>自述举例 ${verdict.ownWordsExample}/20</span>
                          <span>纠正迷思 ${verdict.misconceptionFix}/25</span>
                          <span>边界迁移 ${verdict.boundaryTransfer}/15</span>
                        </div>
                        <p>${deps.esc(verdict.feedback || '')}</p>
                      </div>`
                    : ''
                }
                ${
                  isActive
                    ? `<div class="curr-tb-input">
                        <textarea id="curr-tb-ta" rows="3" placeholder="用自己的话向学徒解释，尽量举一个具体例子并点破它的误解…"></textarea>
                        <button type="button" class="curr-dg-primary" id="curr-tb-send">发送我的讲解 →</button>
                      </div>`
                    : `<div class="curr-tb-foot">
                        ${
                          verdict?.passed
                            ? `<button type="button" class="curr-dg-accent" id="curr-tb-next">进入第二关：闭卷实战考核 →</button>`
                            : `<button type="button" class="curr-dg-primary" id="curr-tb-start">重新发起费曼复述 ↻</button>`
                        }
                      </div>`
                }`
          }
        </article>
      </div>`;

    room.querySelector('#curr-exam-close')?.addEventListener('click', deps.onCloseExam);
    room.querySelector('#curr-tb-start')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = '学徒入场中…';
      try {
        const r = await deps.api('POST', `/api/projects/${p.id}/nodes/${n.id}/teachback/start`, {
          ...(patch?.status === 'retest_ready' ? { patchId: patch.id } : {}),
        });
        if (r?.project) deps.onProjectUpdate(r.project);
      } catch (e: any) {
        deps.toast(`启动费曼复述失败：${e?.message || '未知错误'}`, 'error');
        btn.disabled = false;
        btn.textContent = '开始费曼复述 →';
      }
    });
    room.querySelector('#curr-tb-send')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      const ta = room.querySelector('#curr-tb-ta') as HTMLTextAreaElement | null;
      const answer = (ta?.value || '').trim();
      if (!answer) {
        deps.toast('请先写下你的解释', 'error');
        return;
      }
      btn.disabled = true;
      btn.textContent = '学徒思考中…';
      try {
        const r = await deps.api('POST', `/api/projects/${p.id}/nodes/${n.id}/teachback/answer`, {
          sessionId: tb.id,
          answer,
        });
        if (r?.project) deps.onProjectUpdate(r.project);
        if (r?.verdict) {
          deps.toast(
            r.verdict.passed ? '费曼复述通过！第二关闭卷实战已解锁' : '复述未通过，已为你生成定向回炉补洞处方',
            r.verdict.passed ? 'ok' : '',
          );
        }
      } catch (e: any) {
        deps.toast(`发送失败：${e?.message || '未知错误'}`, 'error');
        btn.disabled = false;
        btn.textContent = '发送我的讲解 →';
      }
    });
    room.querySelector('#curr-tb-next')?.addEventListener('click', () => {
      if (tb?.id) dismissedTeachbackIds.add(String(tb.id));
      deps.onStartFullExam();
    });
    return true;
  }

  return false;
}

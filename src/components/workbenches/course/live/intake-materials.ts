/**
 * 01 Consult Inline Material Intake + GAP Diagnosis Panel (Batch 3).
 * Naturally embeds into 01 Consult (no separate parallel mode):
 * - Multi-file drag/drop (PDF / MD / TXT / code files, max 3 concurrent uploads)
 * - Quick URL & pasted note ingest
 * - One-click AI material deconstruction -> Socratic GAP diagnosis
 * - GAP checklist + binary toggle ("发起 GAP 群研并融合原材" vs "跳过群研直接用现有材料")
 */

export const INTAKE_ACCEPT =
  '.pdf,.txt,.md,.markdown,.py,.ts,.tsx,.js,.jsx,.c,.cpp,.h,.rs,.go,.java,.json,.yaml,.yml';

export interface IntakePanelDeps {
  esc: (s: unknown) => string;
  api: (method: string, path: string, body?: unknown) => Promise<any>;
  toast: (msg: string, kind?: string) => void;
  onProjectUpdate: (project: any) => void;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

function fileToText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('文本读取失败'));
    reader.readAsText(file, 'utf-8');
  });
}

function userUploadedMaterials(p: any): any[] {
  return (p?.materials || []).filter(
    (m: any) => m && m.status !== 'dropped' && (m.origin === 'user_upload' || m.uploaded),
  );
}

/**
 * Collapsible inline material drop bar inside 01 Consult chat panel.
 */
export function renderConsultMaterialsHtml(p: any, open: boolean, esc: (s: unknown) => string): string {
  const uploads = userUploadedMaterials(p);
  const graph = p?.conceptGraph;
  const diag = p?.gapDiagnosis;
  const hiddenCount = Array.isArray(graph?.hiddenPrerequisites) ? graph.hiddenPrerequisites.length : 0;
  const statusChip = diag?.completed
    ? `<em class="curr-mbar-chip" data-s="done">GAP 诊断已完成</em>`
    : diag?.active
      ? `<em class="curr-mbar-chip" data-s="diag">GAP 诊断第 ${diag.rounds || 0}/8 轮</em>`
      : graph
        ? `<em class="curr-mbar-chip" data-s="graph">已拆解 ${hiddenCount} 项隐性前置</em>`
        : uploads.length
          ? `<em class="curr-mbar-chip" data-s="ready">已投放 ${uploads.length} 份资料</em>`
          : `<em class="curr-mbar-chip">可选 · 有现成资料直接扔进来</em>`;

  return `
    <div class="curr-mbar" id="curr-mbar" data-open="${open ? '1' : '0'}">
      <div class="curr-mbar-head">
        <button type="button" class="curr-mbar-toggle" id="curr-mbar-toggle" aria-expanded="${open ? 'true' : 'false'}">
          <b>📎 自有资料投放</b>
          <span>PDF / 笔记 / 代码 / 网页</span>
          ${statusChip}
          <i>${open ? '收起 ▴' : '展开 ▾'}</i>
        </button>
      </div>
      <div class="curr-mbar-body" id="curr-mbar-body" ${open ? '' : 'hidden'}>
        <div class="curr-mbar-drop" id="curr-mbar-drop">
          <input type="file" id="curr-mbar-file" multiple accept="${INTAKE_ACCEPT}" hidden />
          <span>拖入多个 PDF、MD/TXT、源代码文件，或</span>
          <button type="button" class="curr-mbar-pick" id="curr-mbar-pick">选择文件</button>
          <button type="button" class="curr-mbar-tab" data-mtab="url">+ 网页 URL</button>
          <button type="button" class="curr-mbar-tab" data-mtab="note">+ 粘贴笔记</button>
        </div>
        <div class="curr-mbar-sub" id="curr-mbar-urlbox" hidden>
          <input type="url" id="curr-mbar-url" placeholder="粘贴公开技术文档/讲义网页地址（https://...）" />
          <button type="button" id="curr-mbar-urlgo">拉取正文</button>
        </div>
        <div class="curr-mbar-sub curr-mbar-notebox" id="curr-mbar-notebox" hidden>
          <input type="text" id="curr-mbar-ntitle" placeholder="笔记标题（可选，如：架构草稿）" />
          <textarea id="curr-mbar-ntext" rows="3" placeholder="直接粘贴零散笔记、概念摘录或代码片段…"></textarea>
          <button type="button" id="curr-mbar-notego">添加笔记</button>
        </div>
        <div class="curr-mbar-queue" id="curr-mbar-queue"></div>
        ${
          uploads.length
            ? `<div class="curr-mbar-list">
                ${uploads
                  .map(
                    (m: any) => `<span class="curr-mbar-pill" title="${esc(m.uploadNote || m.title)}">
                      <b>${esc(m.id)}</b>${esc(m.fileName || m.title)}${m.chunkCount ? `<small>${m.chunkCount}片</small>` : ''}
                    </span>`,
                  )
                  .join('')}
              </div>
              <div class="curr-mbar-foot">
                <span class="curr-mbar-hint">${
                  graph
                    ? `已识别 ${graph.concepts?.length || 0} 个概念、${hiddenCount} 项隐性前置。${diag?.active ? '继续在下方回答顾问问题即可。' : ''}`
                    : 'AI 将拆解概念依赖并定位「材料默认你懂但未解释的前置概念」，再在对话里摸底。'
                }</span>
                <button type="button" class="curr-mbar-analyze" id="curr-mbar-analyze">${
                  graph ? '重新分析材料 ↻' : '开始分析并启动 GAP 诊断 →'
                }</button>
              </div>`
            : `<p class="curr-mbar-empty">没有现成资料也没关系，直接在下方与顾问对话即可开启标准学科学习。</p>`
        }
      </div>
    </div>`;
}

export function bindConsultMaterials(
  root: HTMLElement,
  p: any,
  state: { open: boolean; setOpen: (v: boolean) => void },
  deps: IntakePanelDeps,
): void {
  const bar = root.querySelector('#curr-mbar') as HTMLElement | null;
  if (!bar) return;

  bar.querySelector('#curr-mbar-toggle')?.addEventListener('click', () => {
    const next = !state.open;
    state.setOpen(next);
    bar.dataset.open = next ? '1' : '0';
    const body = bar.querySelector('#curr-mbar-body') as HTMLElement | null;
    if (body) body.hidden = !next;
    const btn = bar.querySelector('#curr-mbar-toggle') as HTMLElement | null;
    btn?.setAttribute('aria-expanded', next ? 'true' : 'false');
    const ic = btn?.querySelector('i');
    if (ic) ic.textContent = next ? '收起 ▴' : '展开 ▾';
  });

  const urlBox = bar.querySelector('#curr-mbar-urlbox') as HTMLElement | null;
  const noteBox = bar.querySelector('#curr-mbar-notebox') as HTMLElement | null;
  bar.querySelectorAll<HTMLElement>('.curr-mbar-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.mtab;
      if (urlBox) urlBox.hidden = tab !== 'url' ? true : !urlBox.hidden;
      if (noteBox) noteBox.hidden = tab !== 'note' ? true : !noteBox.hidden;
    });
  });

  const fileInput = bar.querySelector('#curr-mbar-file') as HTMLInputElement | null;
  const dropZone = bar.querySelector('#curr-mbar-drop') as HTMLElement | null;
  const queueEl = bar.querySelector('#curr-mbar-queue') as HTMLElement | null;

  const uploadBatch = async (files: FileList | File[]) => {
    const list = Array.from(files || []);
    if (!list.length) return;
    if (queueEl) {
      queueEl.innerHTML = `<span class="curr-mbar-busy">正在上传并切片解析 ${list.length} 份文件…</span>`;
    }
    let okCount = 0;
    let latestProject = p;
    const concurrency = 3;
    let cursor = 0;

    const worker = async () => {
      while (cursor < list.length) {
        const f = list[cursor++];
        const isPdf = /\.pdf$/i.test(f.name);
        try {
          const payload = isPdf
            ? { filename: f.name, base64: await fileToBase64(f) }
            : { filename: f.name, text: await fileToText(f) };
          const res = await deps.api('POST', `/api/projects/${p.id}/materials/upload`, payload);
          if (res?.project) latestProject = res.project;
          okCount += 1;
        } catch (err: any) {
          deps.toast(`「${f.name}」上传失败：${err?.message || '未知错误'}`, 'error');
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()));
    if (okCount > 0) {
      deps.toast(`已成功导入 ${okCount} 份资料，点「开始分析」即可拆解前置缺口`, 'ok');
      state.setOpen(true);
      deps.onProjectUpdate(latestProject);
    } else if (queueEl) {
      queueEl.innerHTML = '';
    }
  };

  bar.querySelector('#curr-mbar-pick')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    if (fileInput.files?.length) void uploadBatch(fileInput.files);
    fileInput.value = '';
  });
  dropZone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.dataset.drag = '1';
  });
  dropZone?.addEventListener('dragleave', () => {
    delete dropZone.dataset.drag;
  });
  dropZone?.addEventListener('drop', (e) => {
    e.preventDefault();
    delete dropZone.dataset.drag;
    if (e.dataTransfer?.files?.length) void uploadBatch(e.dataTransfer.files);
  });

  bar.querySelector('#curr-mbar-urlgo')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    const inp = bar.querySelector('#curr-mbar-url') as HTMLInputElement | null;
    const url = (inp?.value || '').trim();
    if (!url) {
      deps.toast('请输入公开网页 URL', 'error');
      return;
    }
    btn.disabled = true;
    btn.textContent = '拉取中…';
    try {
      const res = await deps.api('POST', `/api/projects/${p.id}/materials/ingest`, { kind: 'url', url });
      if (inp) inp.value = '';
      deps.toast(`网页资料「${res?.source?.title || url}」已导入`, 'ok');
      if (res?.project) deps.onProjectUpdate(res.project);
    } catch (err: any) {
      deps.toast(`网页抓取失败：${err?.message || '请改用粘贴笔记'}`, 'error');
      btn.disabled = false;
      btn.textContent = '拉取正文';
    }
  });

  bar.querySelector('#curr-mbar-notego')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    const titleInp = bar.querySelector('#curr-mbar-ntitle') as HTMLInputElement | null;
    const textInp = bar.querySelector('#curr-mbar-ntext') as HTMLTextAreaElement | null;
    const text = (textInp?.value || '').trim();
    if (!text) {
      deps.toast('请先粘贴笔记内容', 'error');
      return;
    }
    btn.disabled = true;
    btn.textContent = '添加中…';
    try {
      const res = await deps.api('POST', `/api/projects/${p.id}/materials/ingest`, {
        kind: 'note',
        title: (titleInp?.value || '').trim() || '粘贴笔记',
        text,
      });
      if (titleInp) titleInp.value = '';
      if (textInp) textInp.value = '';
      deps.toast('零散笔记已入库并切片', 'ok');
      if (res?.project) deps.onProjectUpdate(res.project);
    } catch (err: any) {
      deps.toast(`笔记添加失败：${err?.message || '未知错误'}`, 'error');
      btn.disabled = false;
      btn.textContent = '添加笔记';
    }
  });

  bar.querySelector('#curr-mbar-analyze')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = '正在解构概念依赖与隐性前置…';
    try {
      const goalVal = (root.querySelector('#bp-goal') as HTMLTextAreaElement | null)?.value?.trim() || '';
      const res = await deps.api('POST', `/api/projects/${p.id}/materials/analyze`, {
        ...(goalVal ? { goal: goalVal } : {}),
      });
      deps.toast('材料解构完成！请在右侧继续回答顾问的 GAP 诊断问题', 'ok');
      if (res?.project) deps.onProjectUpdate(res.project);
    } catch (err: any) {
      deps.toast(`材料分析失败：${err?.message || '未知错误'}`, 'error');
      btn.disabled = false;
      btn.textContent = '开始分析并启动 GAP 诊断 →';
    }
  });
}

const GAP_LVL_LABEL: Record<string, string> = {
  solid: '已掌握',
  shaky: '不稳',
  missing: '缺口',
  unverified: '待验',
};

/**
 * SEC-00C row inside the 01 Archival Dossier showing GAP diagnosis results
 * and letting the learner choose whether to dispatch Swarm for GAP materials.
 */
export function renderGapReportRowHtml(p: any, esc: (s: unknown) => string): string {
  const diag = p?.gapDiagnosis;
  const graph = p?.conceptGraph;
  if (!diag && !graph) return '';
  const items: any[] = Array.isArray(diag?.items) ? diag.items : [];
  const counts = {
    missing: items.filter((x) => x.level === 'missing').length,
    shaky: items.filter((x) => x.level === 'shaky').length,
    solid: items.filter((x) => x.level === 'solid').length,
    unverified: items.filter((x) => x.level === 'unverified').length,
  };
  const useSwarm = diag ? diag.useSwarmForGaps !== false : true;
  const issued = !!p?.contractConfirmed;

  return `
    <div class="curr-bpfield curr-dos-row curr-gap-row" data-f="gap">
      <label class="curr-dos-rowlab"><b>SEC-00C</b><span>前置缺口</span><small>GAP REPORT</small></label>
      <div class="curr-dos-rowbody curr-gap-body">
        <div class="curr-gap-head">
          <span class="curr-gap-st" data-done="${diag?.completed ? '1' : '0'}">${
            diag?.completed ? `诊断完成（${diag.rounds || 0} 轮）` : `诊断中（第 ${diag?.rounds || 0}/8 轮）`
          }</span>
          <span class="curr-gap-stat">缺口 ${counts.missing} · 不稳 ${counts.shaky} · 已会 ${counts.solid}${counts.unverified ? ` · 待验 ${counts.unverified}` : ''}</span>
        </div>
        ${
          items.length
            ? `<div class="curr-gap-list">
                ${items
                  .map(
                    (it) => `<label class="curr-gap-item" data-lvl="${esc(it.level)}">
                      <input type="checkbox" class="curr-gap-chk" data-cid="${esc(it.conceptId)}" ${it.selectedForSwarm ? 'checked' : ''} ${issued ? 'disabled' : ''}/>
                      <b>${esc(it.name)}</b>
                      <em>${esc(GAP_LVL_LABEL[it.level] || it.level)}</em>
                      ${it.reason ? `<small>${esc(it.reason)}</small>` : ''}
                    </label>`,
                  )
                  .join('')}
              </div>`
            : `<p class="curr-gap-empty">已解构 ${graph?.concepts?.length || 0} 个概念，未发现明显隐性前置缺口。</p>`
        }
        <div class="curr-gap-mode">
          <label><input type="radio" name="curr-gap-swarm" value="1" ${useSwarm ? 'checked' : ''} ${issued ? 'disabled' : ''}/> 针对勾选 GAP 发起群研补材，并与我的原材融合</label>
          <label><input type="radio" name="curr-gap-swarm" value="0" ${!useSwarm ? 'checked' : ''} ${issued ? 'disabled' : ''}/> 跳过群研，直接用我上传的原材建图开课</label>
        </div>
      </div>
    </div>`;
}

export function bindGapReportRow(root: HTMLElement, p: any, deps: IntakePanelDeps): void {
  const box = root.querySelector('.curr-gap-row') as HTMLElement | null;
  if (!box || p?.contractConfirmed) return;

  const persistGapPrefs = async () => {
    const selectedGapIds = Array.from(box.querySelectorAll<HTMLInputElement>('.curr-gap-chk'))
      .filter((c) => c.checked)
      .map((c) => c.dataset.cid || '')
      .filter(Boolean);
    const swarmRadio = box.querySelector<HTMLInputElement>('input[name="curr-gap-swarm"]:checked');
    const useSwarmForGaps = swarmRadio ? swarmRadio.value === '1' : true;
    try {
      const res = await deps.api('PUT', `/api/projects/${p.id}/contract`, {
        contract: p.searchContract || {},
        confirm: false,
        useSwarmForGaps,
        selectedGapIds,
      });
      if (res?.project) deps.onProjectUpdate(res.project);
    } catch (err: any) {
      deps.toast(`GAP 偏好保存失败：${err?.message || '未知错误'}`, 'error');
    }
  };

  box.querySelectorAll('input').forEach((inp) => {
    inp.addEventListener('change', () => void persistGapPrefs());
  });
}

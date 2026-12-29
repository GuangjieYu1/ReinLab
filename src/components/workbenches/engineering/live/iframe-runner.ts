import { api } from './api';
import type { LiveTrafficItem, ProjectBundle, VerifyCaseStatus, VerifyDiagnosis, VerifyPlanAction, VerifyStepTrace, VerifySurface, VerifyTestCase, VerifyTriage } from './types';

export interface TakeoverProgress {
  caseId: string;
  caseTitle: string;
  stepIdx: number;
  totalSteps: number;
  label: string;
  action: string;
  thought?: string;
  status: 'running' | VerifyCaseStatus;
  detail: string;
  mode: 'run' | 'replay' | 'heal';
}

export interface TakeoverResult {
  status: VerifyCaseStatus;
  resultNote: string;
  aiThought?: string;
  triage?: VerifyTriage | null;
  diagnosis?: VerifyDiagnosis | null;
  trace: VerifyStepTrace[];
  project?: ProjectBundle;
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const nowHms = () => new Date().toTimeString().slice(0, 8);

const ROUTE_TITLE_MAP: Record<string, { title: string; group: string }> = {
  '/pages/product/candidate': { title: '商品候选', group: '商品中心' },
  '/pages/product/published': { title: '已上架商品', group: '商品中心' },
  '/pages/product/publish': { title: '商品发布', group: '商品中心' },
  '/pages/product/category': { title: '商品类目', group: '商品中心' },
  '/pages/product/markup': { title: '加价规则', group: '商品中心' },
  '/pages/dashboard/index': { title: '工作台', group: '工作台' },
  '/pages/order/list': { title: '订单列表', group: '订单中心' },
  '/pages/member/list': { title: '会员列表', group: '会员中心' },
  '/pages/store/index': { title: '门店列表', group: '门店管理' },
  '/pages/supplier/index': { title: '供应商管理', group: '供应商管理' },
  '/pages/product/list': { title: '我的供货商品', group: '商品' },
};

/* ── Rhine Lab Visual Spotlight & HUD ── */
const LAYER_ID = 'rh-takeover-layer';
const STYLE_ID = 'rh-takeover-style';

function ensureOverlay(doc: Document) {
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${LAYER_ID} { position: fixed; inset: 0; z-index: 2147483640; pointer-events: none; overflow: hidden; }
      #${LAYER_ID} .rh-spot {
        position: fixed; border: 2.5px solid #ff7a1a; background: rgba(255, 122, 26, 0.14);
        box-shadow: 0 0 0 1px rgba(20,18,19,0.5), 0 0 18px rgba(255, 122, 26, 0.35);
        transition: all 240ms cubic-bezier(.22,1,.36,1); box-sizing: border-box;
      }
      #${LAYER_ID} .rh-spot[data-state="passed"] { border-color: #16a34a; background: rgba(22, 163, 74, 0.13); box-shadow: 0 0 16px rgba(22,163,74,.32); }
      #${LAYER_ID} .rh-spot[data-state="warning"] { border-color: #d97706; background: rgba(217, 119, 6, 0.14); box-shadow: 0 0 16px rgba(217,119,6,.32); }
      #${LAYER_ID} .rh-spot[data-state="blocker"] { border-color: #dc2626; background: rgba(220, 38, 38, 0.16); box-shadow: 0 0 18px rgba(220,38,38,.4); }
      #${LAYER_ID} .rh-badge {
        position: absolute; left: -2px; top: -26px; white-space: nowrap;
        background: #141213; color: #fbfbf9; border-left: 3px solid #ff7a1a;
        padding: 3px 8px; font: 600 11px/1.3 'IBM Plex Mono', ui-monospace, monospace;
        letter-spacing: 0.04em; box-shadow: 0 4px 12px rgba(0,0,0,.28);
      }
      #${LAYER_ID} .rh-cursor {
        position: fixed; width: 16px; height: 16px; margin-left: -8px; margin-top: -8px;
        border: 2px solid #ff7a1a; background: rgba(255,122,26,0.28);
        transition: all 260ms cubic-bezier(.22,1,.36,1);
      }
      #${LAYER_ID} .rh-cursor::after { content: ''; position: absolute; inset: 3px; background: #ff7a1a; }
      #${LAYER_ID} .rh-pulse {
        position: fixed; width: 32px; height: 32px; margin-left: -16px; margin-top: -16px;
        border: 2px solid #ff7a1a; animation: rhClickRipple 420ms ease-out forwards;
      }
      #${LAYER_ID} .rh-hud {
        position: fixed; right: 14px; top: 12px; max-width: 380px;
        background: rgba(20, 18, 19, 0.95); color: #f2f0ec;
        border: 1px solid #34312f; border-left: 4px solid #ff7a1a;
        padding: 8px 12px; font: 500 11.5px/1.45 'IBM Plex Mono', -apple-system, sans-serif;
        box-shadow: 0 8px 24px rgba(0,0,0,.35);
      }
      #${LAYER_ID} .rh-hud-k { color: #ff7a1a; font-size: 10px; letter-spacing: .12em; display: block; margin-bottom: 3px; }
      #${LAYER_ID} .rh-hud-t { color: #c2f63a; font-size: 11px; display: block; margin-top: 4px; }
      @keyframes rhClickRipple {
        0% { transform: scale(0.4); opacity: 1; }
        100% { transform: scale(2.0); opacity: 0; }
      }
    `;
    doc.head?.appendChild(style);
  }
  let layer = doc.getElementById(LAYER_ID);
  if (!layer) {
    layer = doc.createElement('div');
    layer.id = LAYER_ID;
    layer.innerHTML = `<div class="rh-spot" style="display:none"><span class="rh-badge"></span></div><div class="rh-cursor" style="display:none"></div><div class="rh-hud"></div>`;
    doc.body?.appendChild(layer);
  }
  return {
    layer,
    spot: layer.querySelector('.rh-spot') as HTMLElement,
    badge: layer.querySelector('.rh-badge') as HTMLElement,
    cursor: layer.querySelector('.rh-cursor') as HTMLElement,
    hud: layer.querySelector('.rh-hud') as HTMLElement,
  };
}

export function clearIframeOverlay(iframe: HTMLIFrameElement | null) {
  try { iframe?.contentDocument?.getElementById(LAYER_ID)?.remove(); } catch {}
}

function escHtml(s: string) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function showSpotlight(
  doc: Document,
  rect: { x: number; y: number; w: number; h: number } | null,
  badgeText: string,
  hudKicker: string,
  hudText: string,
  state: 'running' | VerifyCaseStatus = 'running',
  pulse = false,
  aiThought?: string,
  hudNote?: string,
) {
  const { layer, spot, badge, cursor, hud } = ensureOverlay(doc);
  hud.innerHTML = `<span class="rh-hud-k">■ ${escHtml(hudKicker)}</span>${escHtml(hudText)}${aiThought ? `<span class="rh-hud-t">AI 思考：${escHtml(aiThought)}</span>` : ''}${hudNote ? `<span class="rh-hud-t">${escHtml(hudNote)}</span>` : ''}`;
  if (rect && rect.w > 2 && rect.h > 2) {
    const pad = 4;
    spot.style.display = 'block';
    spot.dataset.state = state;
    spot.style.left = `${Math.max(2, rect.x - pad)}px`;
    spot.style.top = `${Math.max(2, rect.y - pad)}px`;
    spot.style.width = `${rect.w + pad * 2}px`;
    spot.style.height = `${rect.h + pad * 2}px`;
    badge.textContent = badgeText;
    badge.style.top = rect.y < 36 ? `${rect.h + pad * 2 + 4}px` : '-26px';

    const cx = rect.x + rect.w * 0.5;
    const cy = rect.y + rect.h * 0.5;
    cursor.style.display = 'block';
    cursor.style.left = `${cx}px`;
    cursor.style.top = `${cy}px`;

    if (pulse) {
      const p = doc.createElement('div');
      p.className = 'rh-pulse';
      p.style.left = `${cx}px`;
      p.style.top = `${cy}px`;
      layer.appendChild(p);
      window.setTimeout(() => p.remove(), 460);
    }
  } else {
    spot.style.display = 'none';
    cursor.style.display = 'none';
  }
}

function rectOf(el: Element | null): { x: number; y: number; w: number; h: number } | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
}

function isVisible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  const cs = el.ownerDocument?.defaultView?.getComputedStyle(el);
  return !!cs && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05;
}

function describeSelector(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : '';
  const ph = el.getAttribute('placeholder');
  if (ph) return `${tag}[placeholder="${ph.slice(0, 20)}"]`;
  const cls = typeof el.className === 'string'
    ? el.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('rh-')).slice(0, 2).map((c) => `.${c}`).join('')
    : '';
  return `${tag}${id}${cls}`;
}

function findVisibleAll(doc: Document, sel: string): HTMLElement[] {
  return Array.from(doc.querySelectorAll(sel)).filter((el): el is HTMLElement => el.nodeType === 1 && isVisible(el));
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const win = el.ownerDocument?.defaultView as any;
  const proto = el.tagName === 'TEXTAREA' ? win?.HTMLTextAreaElement?.prototype : win?.HTMLInputElement?.prototype;
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

async function fetchTraffic(projectId?: string): Promise<LiveTrafficItem[]> {
  try {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    const r = await api<any>(`/api/live-traffic${q}`);
    return Array.isArray(r) ? r : r?.items || [];
  } catch {
    return [];
  }
}

/* Wait until UniApp loading spinner clears AND real /api traffic settles (prevents 0-row false warnings!) */
async function waitForUiAndTrafficSettle(doc: Document, baseIds: Set<string>, minWaitMs = 450, maxWaitMs = 2800, signal?: AbortSignal, projectId?: string) {
  const t0 = Date.now();
  await wait(minWaitMs, signal);
  while (Date.now() - t0 < maxWaitMs) {
    const loadingSpin = findVisibleAll(doc, '.ac-spinner, .ac-state').some((el) => /加载中|loading/i.test(el.innerText || ''));
    const traffic = await fetchTraffic(projectId);
    const gotNew = traffic.some((t) => !baseIds.has(t.id));
    if (!loadingSpin && (gotNew || Date.now() - t0 > 1350)) {
      return traffic;
    }
    await wait(240, signal);
  }
  return fetchTraffic(projectId);
}

function activePageTitle(doc: Document): string {
  const candidates = findVisibleAll(doc, '.ac-topbar-title, .ac-card-title, .pagehead__title, h1, h2');
  return candidates.map((c) => (c.innerText || '').trim()).filter(Boolean).join(' · ').slice(0, 60);
}

/* ── Smart Scroll Containers & Human-Parity Scroll Telemetry ──── */
function findScrollTargets(doc: Document) {
  const all = Array.from(doc.querySelectorAll('.workspace-body, .content, .ac-table-wrap, .ppf, main, [class*="scroll"], [class*="wrap"]'))
    .filter((el): el is HTMLElement => el.nodeType === 1 && isVisible(el));
  const horiz = all.find((el) => el.scrollWidth > el.clientWidth + 4) || doc.documentElement;
  const vert = all.find((el) => el.scrollHeight > el.clientHeight + 8) || doc.scrollingElement || doc.documentElement;
  return { horiz, vert };
}

function performSmartScroll(doc: Document, win: Window, direction: 'scroll_down' | 'scroll_up' | 'scroll_left' | 'scroll_right', hintEl?: Element | null) {
  const { horiz, vert } = findScrollTargets(doc);
  const delta = 320;
  let container: Element = direction === 'scroll_left' || direction === 'scroll_right' ? horiz : vert;
  if (hintEl && (direction === 'scroll_left' || direction === 'scroll_right') && hintEl.scrollWidth > hintEl.clientWidth + 4) {
    container = hintEl;
  }
  const beforeX = Math.round(container.scrollLeft || win.scrollX || 0);
  const beforeY = Math.round(container.scrollTop || win.scrollY || 0);
  if (direction === 'scroll_down') {
    if (container.scrollHeight > container.clientHeight + 4) container.scrollTop += delta;
    else win.scrollBy({ top: delta, behavior: 'smooth' });
  } else if (direction === 'scroll_up') {
    if (container.scrollHeight > container.clientHeight + 4) container.scrollTop = Math.max(0, container.scrollTop - delta);
    else win.scrollBy({ top: -delta, behavior: 'smooth' });
  } else if (direction === 'scroll_right') {
    if (container.scrollWidth > container.clientWidth + 4) container.scrollLeft += delta;
    else win.scrollBy({ left: delta, behavior: 'smooth' });
  } else if (direction === 'scroll_left') {
    if (container.scrollWidth > container.clientWidth + 4) container.scrollLeft = Math.max(0, container.scrollLeft - delta);
    else win.scrollBy({ left: -delta, behavior: 'smooth' });
  }
  const afterX = Math.round(container.scrollLeft || win.scrollX || 0);
  const afterY = Math.round(container.scrollTop || win.scrollY || 0);
  const maxX = Math.max(0, Math.round((container.scrollWidth || 0) - (container.clientWidth || 0)));
  const maxY = Math.max(0, Math.round((container.scrollHeight || 0) - (container.clientHeight || 0)));
  return { container, beforeX, afterX, beforeY, afterY, maxX, maxY };
}

/* ── Clickable candidate discovery (UniApp table actions / modal / sidebar) ──
   UniApp H5 renders most actions as uni-text / uni-view / a / span instead of
   <button>, so the old button-only sweep missed 「停用」「复制」「已上架商品」and
   silently fell back to the first .btn--primary (「查询」). */
const CLICKABLE_STRONG_SELECTOR = 'button, uni-button, [role="button"], .uni-button, .uni-modal__btn, input[type="checkbox"], uni-checkbox, [role="checkbox"], [class*="chk"], [class*="checkbox"]';
const CLICKABLE_CLASS_SELECTOR = 'a, select, uni-picker, [class*="btn"], [class*="link"], [class*="action"], [class*="op"], [class*="menu"], [class*="nav"], [class*="select"], [class*="picker"], [class*="chip"]';
const CLICKABLE_TEXT_SELECTOR = 'uni-text, uni-view, span';
const MODAL_SCOPE_SELECTOR = '.uni-modal, uni-modal, [class*="modal"], [class*="dialog"], [class*="popup"], [role="dialog"]';
const ACTION_LABEL_WORDS = [
  '查询', '搜索', '筛选', '重置', '刷新', '确认', '确定', '取消', '关闭', '提交', '保存',
  '新增', '添加', '新建', '创建', '编辑', '修改', '删除', '移除', '复制', '详情', '查看', '预览',
  '停用', '启用', '上架', '下架', '导出', '导入', '下载', '上传', '返回', '登录', '退出', '注销',
  '付款', '支付', '结算', '发货', '退款', '审核', '通过', '驳回', '批准', '拒绝', '分配', '撤销',
  '恢复', '同步', '发布', '下一步', '上一步', '展开', '收起', '全选', '批量',
];
const HINT_PREFIX_NOISE = /^(?:请|麻烦|需要|然后|接着|再|去|并)?(?:点击|单击|点按|轻点|双击|点一下|按一下|选择|打开|进入|跳转至|跳转到|切换到|触发|执行)+/;
const HINT_SUFFIX_NOISE = /(?:按钮|按键|链接|超链接|菜单项|子菜单|菜单|导航项|导航|标签页|页签|弹窗|弹框|对话框|浮层|确认框|提示框|区域|区块|入口|图标)+$/;
const HINT_STRUCTURE_NOISE = /(?:侧边菜单|侧边栏|左侧菜单|左侧导航|左边菜单|顶部菜单|表格行|表格|整行|行内|行尾|操作列|操作区|操作栏)/g;

function normalizeUiText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function checkboxSemanticLabel(el: Element): string {
  const cls = String((el as HTMLElement).className || '').toLowerCase();
  const isChk = el.tagName === 'UNI-CHECKBOX'
    || (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'checkbox')
    || el.getAttribute('role') === 'checkbox'
    || /\bchk\b|checkbox|check-box/.test(cls);
  if (!isChk) return '';
  const inHeader = Boolean(el.closest('thead, [class*="thead"], [class*="header"], [class*="head"]'));
  if (inHeader) return '表头全选复选框 全选';
  const row = el.closest('tr, [class*="table-row"], [class*="group-row"], [class*="sku-row"], [class*="row"]');
  const rowTxt = row ? normalizeUiText((row as HTMLElement).innerText).slice(0, 26) : '';
  return rowTxt ? `勾选行复选框 ${rowTxt}` : '复选框 勾选';
}

function elementVisibleText(el: Element): string {
  const sources = [
    (el as HTMLElement).innerText,
    el.getAttribute('aria-label'),
    el.getAttribute('title'),
    el.getAttribute('placeholder'),
    el.tagName === 'INPUT' ? (el as HTMLInputElement).value : '',
    checkboxSemanticLabel(el),
  ];
  for (const source of sources) {
    const text = normalizeUiText(source);
    if (text) return text;
  }
  return '';
}

/* Reject wrapper containers (e.g. sidebar / button-group) so we click the
   leaf label, not a giant region whose text happens to contain the keyword. */
function hasTextContainerChildren(el: HTMLElement, text: string): boolean {
  const textKids = Array.from(el.children)
    .filter((c) => c.nodeType === 1 && isVisible(c))
    .map((c) => normalizeUiText((c as HTMLElement).innerText))
    .filter(Boolean);
  if (!textKids.length) return false;
  if (textKids.length >= 3) return true;
  if (textKids.some((t) => t === text)) return true;
  const totalKidLen = textKids.reduce((sum, t) => sum + t.length, 0);
  return textKids.length >= 2 && totalKidLen >= Math.max(4, text.length * 0.6);
}

function collectClickableCandidates(doc: Document): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const out: HTMLElement[] = [];
  const add = (el: Element, kind: 'strong' | 'class' | 'text') => {
    if (!el || el.nodeType !== 1) return;
    const ht = el as HTMLElement;
    if (seen.has(ht) || !isVisible(ht)) return;
    const text = elementVisibleText(ht);
    if (!text || text.length > (kind === 'text' ? 24 : 40)) return;
    if (kind !== 'strong' && hasTextContainerChildren(ht, text)) return;
    seen.add(ht);
    out.push(ht);
  };

  for (const el of Array.from(doc.querySelectorAll(CLICKABLE_STRONG_SELECTOR))) add(el, 'strong');
  for (const el of Array.from(doc.querySelectorAll(CLICKABLE_CLASS_SELECTOR))) {
    const prefilter = normalizeUiText((el as HTMLElement).textContent || el.getAttribute('aria-label') || '');
    if (!prefilter || prefilter.length > 40) continue;
    add(el, 'class');
  }
  for (const el of Array.from(doc.querySelectorAll(CLICKABLE_TEXT_SELECTOR))) {
    const prefilter = normalizeUiText((el as HTMLElement).textContent || '');
    if (!prefilter || prefilter.length > 24) continue;
    add(el, 'text');
  }
  return out.slice(0, 400);
}

function visibleModalScopes(doc: Document): HTMLElement[] {
  return findVisibleAll(doc, MODAL_SCOPE_SELECTOR).slice(0, 12);
}

/* Strip structural words from a plan hint: 「点击整行复制按钮」→「复制」,
   「确认停用弹窗」→「确认停用」, 「点击侧边菜单已上架商品」→「已上架商品」. */
function hintKeywordParts(hint: string): string[] {
  const raw = normalizeUiText(hint).toLowerCase();
  if (!raw) return [];
  let core = raw.replace(HINT_PREFIX_NOISE, '').replace(HINT_STRUCTURE_NOISE, '');
  core = core.replace(/^(?:在|于|从)?(?:弹窗|弹框|对话框|浮层|确认框|提示框)(?:中的|里的|内的|中|里|内)?/, '');
  core = core.replace(/^(?:中的|里的|内的|中|里|内)/, '');
  core = core.replace(HINT_SUFFIX_NOISE, '').replace(/^[的\s]+|[的\s]+$/g, '');
  const words: string[] = [];
  const add = (word: string) => {
    const w = normalizeUiText(word).toLowerCase();
    if (!w || w.length > 24 || words.includes(w)) return;
    words.push(w);
  };
  add(core);
  add(raw);
  // Only action words in the head of the cleaned phrase are trustworthy.
  // 「点击查询核对接口返回」must not fall through to a stray 「返回」button.
  ACTION_LABEL_WORDS
    .map((word) => ({ word, pos: core.indexOf(word) }))
    .filter((x) => x.pos >= 0 && x.pos <= 3)
    .sort((a, b) => (a.pos - b.pos) || (b.word.length - a.word.length))
    .forEach((x) => add(x.word));
  core.split(/[^\u4e00-\u9fa5a-z0-9]+/i).forEach(add);
  return words.slice(0, 12);
}

interface ActionTargetMatch {
  el: HTMLElement | null;
  keyword: string;
  matchedText: string;
  exact: boolean;
  inModal: boolean;
  candidateCount: number;
  modalCount: number;
}

const KEYWORD_TEXT_ALIASES: Record<string, string[]> = {
  '确认': ['确定', '同意'],
  '确定': ['确认', '同意'],
  '取消': ['关闭', '否'],
  '删除': ['移除'],
  '查看': ['详情'],
  '详情': ['查看'],
};

function matchActionTarget(doc: Document, hints: string[], _action: 'click' | 'hover'): ActionTargetMatch {
  const candidates = collectClickableCandidates(doc);
  const modals = visibleModalScopes(doc);
  const result: ActionTargetMatch = {
    el: null, keyword: '', matchedText: '', exact: false, inModal: false,
    candidateCount: candidates.length, modalCount: modals.length,
  };
  if (!candidates.length) return result;

  let bestScore = Number.NEGATIVE_INFINITY;
  const hintList = hints.map(normalizeUiText).filter(Boolean);
  hintList.forEach((hint, hintIdx) => {
    const wantsModal = /弹窗|弹框|对话框|浮层|确认框|modal|dialog|popup/i.test(hint);
    const wantsConfirm = /确认|确定|提交|保存|同意/.test(hint);
    const words = hintKeywordParts(hint);
    words.forEach((word, wordIdx) => {
      if (!word) return;
      if (word.length < 2 && hint.length > 1) return;
      const aliases = KEYWORD_TEXT_ALIASES[word] || [];
      const variants = [word, ...aliases];
      candidates.forEach((el) => {
        const text = elementVisibleText(el);
        if (!text) return;
        const low = text.toLowerCase();
        const compact = low.replace(/[\s·:：|/()（）]+/g, '');
        const variant = variants.find((v) => compact === v || low === v || low.includes(v));
        if (!variant) return;
        const exact = compact === variant || low === variant;
        if (!exact && variant.length < 2) return;
        const inModal = modals.some((m) => m.contains(el));
        const looksConfirm = inModal && /确认|确定|提交|保存|同意/.test(text);
        const isActionWord = ACTION_LABEL_WORDS.includes(word);
        const isStrongControl = el.matches('button, uni-button, [role="button"], .uni-button, .uni-modal__btn');
        const isClassControl = el.matches('a, [class*="btn"], [class*="link"], [class*="action"], [class*="op"], [class*="menu"], [class*="nav"]');
        const inNav = Boolean(el.closest('.nav-item, .ac-nav-child, .ac-nav-label, [class*="nav-item"], [class*="menu-item"], [class*="workspace-tab"]'));
        const inTableAction = Boolean(el.closest('td, tbody tr, [class*="table-action"], [class*="action-cell"], [class*="operation"]'));

        let score = exact ? 260 : 150;
        score += Math.min(variant.length, 8) * 8;
        // Earlier (more specific) keywords must dominate a generic action word:
        // 「已上架商品」must beat an unrelated 「上架」button.
        score += Math.max(0, 10 - wordIdx) * 30;
        score += hintIdx === 0 ? 12 : 0;
        score += inModal ? (wantsModal ? 240 : 60) : 0;
        score += looksConfirm && wantsConfirm ? 120 : 0;
        score += inModal && wantsConfirm && /^(确认|确定|提交|保存|同意|好|是)$/.test(text.trim()) ? 120 : 0;
        score += isActionWord ? 25 : 0;
        score += isStrongControl ? 30 : isClassControl ? 15 : 0;
        score += inNav ? 30 : 0;
        score += inTableAction ? 20 : 0;
        score -= Math.max(0, text.length - variant.length) * 3;
        score -= Math.min(text.length, 20);
        if (el.tagName === 'A') score += 5;
        if (score > bestScore) {
          bestScore = score;
          result.el = el;
          result.keyword = word;
          result.matchedText = text;
          result.exact = exact;
          result.inModal = inModal;
        }
      });
    });
  });
  return result;
}

const TITLE_SENSITIVE_RE = /标题|title|前缀/i;

function titleObservation(snap: { documentTitle?: string; url?: string }): string {
  const title = normalizeUiText(snap.documentTitle || '').slice(0, 80);
  return `document.title=「${title || '(空)'}」`;
}

/* ── Generic data observation: real visible rows + pagination state ────────
   Project-agnostic: never hardcode business fields. The Agent receives actual
   cell text (phone / SKU / orderNo / product name...) instead of guessing. */
function extractSampleRows(doc: Document): string[] {
  const candidates = Array.from(doc.querySelectorAll(
    'tbody tr, [role="row"], [class*="table-row"], [class*="list-row"], [class*="goods-item"], [class*="order-item"], [class*="record-item"]',
  )).filter((el): el is HTMLElement => el.nodeType === 1 && isVisible(el) && !el.closest('thead'));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of candidates) {
    const cellEls = Array.from(row.querySelectorAll('td, [class*="cell"], [class*="column"], [class*="col-"]'))
      .filter((c): c is HTMLElement => c.nodeType === 1 && isVisible(c));
    let parts: string[] = [];
    if (cellEls.length >= 2) {
      parts = cellEls.slice(0, 6)
        .map((c) => normalizeUiText(c.innerText || c.textContent || '').slice(0, 32))
        .filter(Boolean);
    } else {
      const text = normalizeUiText(row.innerText || row.textContent || '');
      if (!text) continue;
      parts = text.split(/\s{2,}|\n|\t/).map((s) => s.trim()).filter(Boolean).slice(0, 6);
      if (parts.length <= 1) parts = [text];
    }
    const line = parts.join(' | ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (line.length < 2 || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
    if (out.length >= 8) break;
  }
  return out;
}

function isDisabledPagerEl(el: HTMLElement): boolean {
  if ((el as HTMLButtonElement).disabled) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  const cls = typeof el.className === 'string' ? el.className : '';
  return /(?:^|\s)(?:disabled|is-disabled|uni-disabled|btn-disabled)(?:\s|$)/i.test(cls);
}

function findPagerControl(doc: Document, dir: 'next' | 'prev', candidates?: HTMLElement[]): HTMLElement | null {
  const pattern = dir === 'next'
    ? /^(?:下一页|下页|next|›|»|>|》|→)$/i
    : /^(?:上一页|上页|prev|previous|‹|«|<|《|←)$/i;
  const list = candidates || collectClickableCandidates(doc);
  const scoped = list.filter((el) => el.closest('[class*="pagination"], [class*="pager"], [class*="page-nav"], [class*="pagebar"], [class*="page-bar"]'));
  const pool = [...scoped, ...list];
  for (const el of pool) {
    const text = normalizeUiText(elementVisibleText(el) || el.textContent || '');
    if (!pattern.test(text)) continue;
    if (isDisabledPagerEl(el)) continue;
    return el;
  }
  return null;
}

function extractPagination(doc: Document, candidates?: HTMLElement[]) {
  const text = normalizeUiText(doc.body?.innerText || '').slice(0, 160000);
  const totalMatch = text.match(/(?:共|总计|total)\s*[:：]?\s*(\d{1,7})\s*(?:条|项|个|records?)?/i);
  const pageOfMatch = text.match(/(?:第\s*)?(\d{1,5})\s*\/\s*(\d{1,5})\s*页?/);
  const currentMatch = text.match(/(?:当前)?第\s*(\d{1,5})\s*页/);
  const totalPagesMatch = text.match(/共\s*(\d{1,5})\s*页/);
  const pageSizeMatch = text.match(/(?:每页|pageSize)\s*[:：]?\s*(\d{1,4})/i);
  const nextEl = findPagerControl(doc, 'next', candidates);
  const prevEl = findPagerControl(doc, 'prev', candidates);
  const total = totalMatch ? Number(totalMatch[1]) : null;
  const currentPage = pageOfMatch ? Number(pageOfMatch[1]) : (currentMatch ? Number(currentMatch[1]) : null);
  const totalPages = pageOfMatch ? Number(pageOfMatch[2]) : (totalPagesMatch ? Number(totalPagesMatch[1]) : null);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : null;
  return {
    total,
    currentPage,
    totalPages,
    pageSize,
    hasNext: Boolean(nextEl),
    hasPrev: Boolean(prevEl),
    nextLabel: nextEl ? normalizeUiText(elementVisibleText(nextEl)).slice(0, 12) : '',
    prevLabel: prevEl ? normalizeUiText(elementVisibleText(prevEl)).slice(0, 12) : '',
  };
}

export interface CapturedConsoleError {
  at: string;
  ts: number;
  kind: 'console.error' | 'window.error' | 'unhandledrejection';
  message: string;
  stack?: string;
}

function installIframeErrorProbe(win: Window | null) {
  if (!win) return;
  const w = win as any;
  if (w.__rhErrorProbeInstalled) return;
  try {
    w.__rhErrorProbeInstalled = true;
    const buf: CapturedConsoleError[] = (w.__rhCapturedErrors = Array.isArray(w.__rhCapturedErrors) ? w.__rhCapturedErrors : []);
    const pushErr = (kind: CapturedConsoleError['kind'], message: string, stack = '') => {
      const cleanMsg = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 320);
      if (!cleanMsg) return;
      buf.push({
        at: nowHms(),
        ts: Date.now(),
        kind,
        message: cleanMsg,
        stack: String(stack || '').slice(0, 420) || undefined,
      });
      if (buf.length > 40) buf.splice(0, buf.length - 40);
    };
    const origConsoleError = w.console?.error;
    if (typeof origConsoleError === 'function') {
      w.console.error = (...args: any[]) => {
        try {
          const msg = args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'object' ? JSON.stringify(a).slice(0, 180) : String(a))).join(' ');
          const errObj = args.find((a) => a instanceof Error);
          pushErr('console.error', msg, errObj?.stack || '');
        } catch {}
        return origConsoleError.apply(w.console, args);
      };
    }
    w.addEventListener('error', (ev: ErrorEvent) => {
      pushErr('window.error', ev?.message || 'Uncaught script error', ev?.error?.stack || `${ev?.filename || ''}:${ev?.lineno || ''}`);
    });
    w.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
      const r = ev?.reason;
      const msg = r instanceof Error ? `${r.name}: ${r.message}` : String(r ?? 'Unhandled promise rejection');
      pushErr('unhandledrejection', msg, r instanceof Error ? (r.stack || '') : '');
    });
  } catch {}
}

function readCapturedConsoleErrors(win: Window | null, sinceTs = 0): CapturedConsoleError[] {
  try {
    const buf: CapturedConsoleError[] = (win as any)?.__rhCapturedErrors || [];
    return buf.filter((e) => e && e.ts >= sinceTs).slice(-12);
  } catch {
    return [];
  }
}

async function captureIframeScreenshot(doc: Document, win: Window): Promise<string> {
  try {
    const vw = Math.min(Math.max(win.innerWidth || 960, 320), 1440);
    const vh = Math.min(Math.max(win.innerHeight || 640, 240), 960);
    const scale = vw > 960 ? 960 / vw : 1;
    const outW = Math.round(vw * scale);
    const outH = Math.round(vh * scale);

    const clone = doc.documentElement.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(`#${LAYER_ID}, #${STYLE_ID}, script, noscript, iframe`).forEach((n) => n.remove());
    // Inline same-origin stylesheet rules so SVG foreignObject renders real styles accurately
    let cssText = '';
    for (const sheet of Array.from(doc.styleSheets || [])) {
      try {
        const rules = Array.from(sheet.cssRules || []);
        for (const r of rules) cssText += `${r.cssText}\n`;
      } catch {}
      if (cssText.length > 180000) break;
    }
    if (cssText) {
      const styleEl = doc.createElement('style');
      styleEl.textContent = cssText;
      clone.querySelector('head')?.appendChild(styleEl);
    }
    clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    const serialized = new XMLSerializer().serializeToString(clone);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}"><foreignObject width="100%" height="100%">${serialized}</foreignObject></svg>`;
    const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    const dataUrl = await new Promise<string>((resolve) => {
      const img = new Image();
      const timer = window.setTimeout(() => resolve(''), 450);
      img.onload = () => {
        window.clearTimeout(timer);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = outW;
          canvas.height = outH;
          const ctx = canvas.getContext('2d');
          if (!ctx) return resolve('');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, outW, outH);
          ctx.drawImage(img, 0, 0, outW, outH);
          const jpg = canvas.toDataURL('image/jpeg', 0.62);
          resolve(jpg.length <= 220000 ? jpg : canvas.toDataURL('image/jpeg', 0.42));
        } catch {
          resolve('');
        }
      };
      img.onerror = () => {
        window.clearTimeout(timer);
        resolve('');
      };
      img.src = svgUrl;
    });
    return dataUrl;
  } catch {
    return '';
  }
}

function performKeyPress(doc: Document, win: Window, keySpec: string): { key: string; label: string; targetDesc: string } {
  const raw = String(keySpec || 'Escape').trim();
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  let ctrlKey = false;
  let metaKey = false;
  let altKey = false;
  let shiftKey = false;
  let key = parts[parts.length - 1] || 'Escape';
  for (const mod of parts.slice(0, -1)) {
    const m = mod.toLowerCase();
    if (m === 'ctrl' || m === 'control') ctrlKey = true;
    else if (m === 'meta' || m === 'cmd' || m === 'command') metaKey = true;
    else if (m === 'alt' || m === 'option') altKey = true;
    else if (m === 'shift') shiftKey = true;
  }
  const keyAliases: Record<string, { key: string; code: string; keyCode: number }> = {
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    return: { key: 'Enter', code: 'Enter', keyCode: 13 },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    space: { key: ' ', code: 'Space', keyCode: 32 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  };
  const norm = keyAliases[key.toLowerCase()] || {
    key,
    code: key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key,
    keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
  };
  const init: KeyboardEventInit = {
    key: norm.key,
    code: norm.code,
    keyCode: norm.keyCode,
    which: norm.keyCode,
    ctrlKey,
    metaKey,
    altKey,
    shiftKey,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  const target = (doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : doc.body) as HTMLElement;
  const EvCtor = (win as any).KeyboardEvent || KeyboardEvent;
  target?.dispatchEvent(new EvCtor('keydown', init));
  if (norm.key === 'Enter' || norm.key.length === 1) {
    target?.dispatchEvent(new EvCtor('keypress', init));
  }
  target?.dispatchEvent(new EvCtor('keyup', init));
  // Also dispatch on doc & win if not stopped, matching React window.addEventListener('keydown', ...)
  if (target === doc.body) {
    win.dispatchEvent(new EvCtor('keydown', init));
    win.dispatchEvent(new EvCtor('keyup', init));
  }
  const comboLabel = [ctrlKey && 'Ctrl', metaKey && 'Cmd', altKey && 'Alt', shiftKey && 'Shift', norm.key].filter(Boolean).join('+');
  return { key: norm.key, label: comboLabel, targetDesc: describeSelector(target || doc.body) };
}

/* ── Observe: Extract controls + sidebar + scrollability + layout geometry ── */
function captureDomSnapshot(doc: Document, win: Window) {
  const textAll = (doc.body?.innerText || '').trim();
  const fullUrl = `${win.location?.pathname || ''}${win.location?.hash || ''}` || '/';
  const hasPasswordInput = findVisibleAll(doc, 'input[type="password"]').length > 0;
  const isLoginRoute = /login|signin/i.test(fullUrl);
  const hasLoggedInSignals = /退出|超级管理员|工作台|已发布商品|商品候选|商品名称|SKU|订单|门店|供应商|首页/.test(textAll);
  const loggedIn = !((isLoginRoute || hasPasswordInput) && !hasLoggedInSignals);
  const pageTitleHint = activePageTitle(doc) || textAll.split('\n').slice(0, 3).join(' ').slice(0, 48);

  const selects = findVisibleAll(doc, 'select, uni-picker, [class*="select"], [class*="picker"], [class*="chip"]');
  const inputs = findVisibleAll(doc, 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="password"]), textarea');
  const buttons = findVisibleAll(doc, `${CLICKABLE_STRONG_SELECTOR}, [class*="btn"]`);
  const clickables = collectClickableCandidates(doc);

  const elMap = new Map<string, HTMLElement>();
  const elements: any[] = [];
  const labelOf = (el: HTMLElement) => {
    if (el.tagName === 'SELECT') {
      const s = el as HTMLSelectElement;
      return `${s.options?.[0]?.text || ''} (${el.className})`.trim().slice(0, 36);
    }
    const base = (
      el.getAttribute('placeholder')
      || el.innerText
      || el.getAttribute('aria-label')
      || el.getAttribute('title')
      || el.getAttribute('name')
      || ''
    ).replace(/\s+/g, ' ').trim();
    if (base) return base.slice(0, 36);
    const svg = el.querySelector('svg');
    const svgCls = svg ? String(svg.getAttribute('class') || '') : '';
    const iconMatch = svgCls.match(/lucide-([a-z0-9-]+)/i);
    if (iconMatch) return `[icon:${iconMatch[1]}]`;
    return el.tagName.toLowerCase();
  };
  const pushEl = (el: HTMLElement, prefix = 'E') => {
    if (Array.from(elMap.values()).includes(el)) return;
    const eid = `${prefix}${elMap.size + 1}`;
    elMap.set(eid, el);
    const r = rectOf(el);
    const tag = el.tagName.toLowerCase();
    const item: any = { eid, tag, label: labelOf(el), rect: r };
    if (tag === 'input' || tag === 'textarea') item.value = (el as HTMLInputElement).value.slice(0, 24);
    if (tag === 'select') {
      const s = el as HTMLSelectElement;
      item.optionsCount = s.options?.length || 0;
      item.sampleOptions = Array.from(s.options || []).slice(0, 4).map((o) => o.text.slice(0, 14));
    }
    elements.push(item);
  };

  selects.slice(0, 6).forEach((e) => pushEl(e, 'E'));
  inputs.slice(0, 6).forEach((e) => pushEl(e, 'E'));
  const prioritizedClickables = clickables.filter((b) =>
    Boolean(b.closest('[role="dialog"], dialog, footer, [class*="footer"], [class*="modal"]'))
    || /查询|搜索|筛选|重置|确认|确定|取消|关闭|提交|保存|详情|编辑|删除|复制|停用|启用|上架|下架|加入|导出|更多|状态|沙箱|帮助|版本|模式|菜单|账号|退出/.test(elementVisibleText(b))
  );
  prioritizedClickables.slice(0, 18).forEach((e) => pushEl(e, 'E'));
  clickables.filter((b) => !prioritizedClickables.includes(b)).slice(0, 24).forEach((e) => pushEl(e, 'E'));

  const navNodes = findVisibleAll(doc, '.nav-item, .ac-nav-child, .ac-nav-label, [class*="workspace-tab"], [class*="menu-item"]');
  const navMenus: string[] = [];
  navNodes.forEach((n) => {
    const txt = (n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 18);
    if (txt && !navMenus.includes(txt)) {
      navMenus.push(txt);
      if (elMap.size < 42) pushEl(n, 'M');
    }
  });

  const visibleSearchBtn = buttons.find((b) => /查询|搜索/.test(b.innerText || ''));
  const filterBar = findVisibleAll(doc, '.ppf, [class*="filter"]')[0] || null;
  const filterControls = [selects[0], selects[1], inputs[0], visibleSearchBtn].filter((x): x is HTMLElement => Boolean(x));
  let layoutMetrics: any = null;
  if (filterControls.length >= 2) {
    const rects = filterControls.map((c) => c.getBoundingClientRect());
    const minTop = Math.min(...rects.map((r) => r.top));
    const maxTop = Math.max(...rects.map((r) => r.top));
    const maxWidth = Math.round(Math.max(...rects.map((r) => r.width)));
    const filterCanScrollX = filterBar ? filterBar.scrollWidth > filterBar.clientWidth + 4 : false;
    layoutMetrics = {
      filterCount: filterControls.length,
      singleRowDeltaY: Math.round(maxTop - minTop),
      isSingleRow: Math.round(maxTop - minTop) <= 18,
      maxControlWidth: maxWidth,
      filterScrollableX: filterCanScrollX,
      filterScrollWidth: filterBar ? Math.round(filterBar.scrollWidth) : 0,
      filterClientWidth: filterBar ? Math.round(filterBar.clientWidth) : 0,
      horizontalOverflowPx: Math.max(0, Math.round(Math.max(...rects.map((r) => r.right)) - (win.innerWidth || 1200))),
    };
  }

  const { horiz, vert } = findScrollTargets(doc);
  const maxX = Math.max(0, Math.round((horiz?.scrollWidth || 0) - (horiz?.clientWidth || 0)));
  const maxY = Math.max(0, Math.round((vert?.scrollHeight || 0) - (vert?.clientHeight || 0)));
  const scroll = {
    top: Math.round(vert?.scrollTop || 0),
    maxY,
    left: Math.round(horiz?.scrollLeft || 0),
    maxX,
    canDown: Math.round(vert?.scrollTop || 0) < maxY - 8,
    canUp: Math.round(vert?.scrollTop || 0) > 8,
    canRight: Math.round(horiz?.scrollLeft || 0) < maxX - 4,
    canLeft: Math.round(horiz?.scrollLeft || 0) > 4,
  };

  const rows = Array.from(doc.querySelectorAll('tbody tr, [class*="table-row"], [class*="goods-item"]')).filter(isVisible);
  const tablePreview = rows.slice(0, 4).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90));
  const sampleRows = extractSampleRows(doc);
  const pagination = extractPagination(doc, clickables);
  const errorToasts = findVisibleAll(doc, '[class*="toast"], [class*="error"], [class*="alert"], [role="alert"]')
    .map((e) => (e.innerText || '').trim().slice(0, 60))
    .filter(Boolean);
  const visibleModals = visibleModalScopes(doc).slice(0, 3).map((m) => ({
    textPreview: normalizeUiText(m.innerText || m.textContent || '').slice(0, 180),
    rect: rectOf(m),
  }));

  return {
    snapshot: {
      url: fullUrl,
      documentTitle: normalizeUiText(doc.title || '').slice(0, 120),
      pageTitleHint,
      viewportWidth: win.innerWidth || 1200,
      loggedIn,
      hasPasswordInput,
      visibleModals,
      textLength: textAll.length,
      scroll,
      elements,
      navMenus: navMenus.slice(0, 24),
      layoutMetrics,
      tableRowCount: rows.length,
      tablePreview,
      sampleRows,
      pagination,
      errorToasts,
    },
    elMap,
  };
}

function resolveExpectedMeta(tc: VerifyTestCase): { route: string; title: string; group: string } {
  const route = String(tc.targetRoute || '').trim();
  const hashClean = route.includes('#') ? route.slice(route.indexOf('#') + 1).split('?')[0] : '';
  const mapped = ROUTE_TITLE_MAP[hashClean];
  const title = tc.targetTitle
    || mapped?.title
    || (tc.surfaceLabel.includes('·') ? tc.surfaceLabel.split('·').pop()!.trim() : '');
  return { route, title, group: mapped?.group || '' };
}

async function navigateIframeToRoute({
  iframe,
  targetRoute,
  targetTitle,
  groupHint,
  onNavigateSurface,
  signal,
}: {
  iframe: HTMLIFrameElement | null;
  targetRoute: string;
  targetTitle?: string;
  groupHint?: string;
  onNavigateSurface?: (route: string) => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; method: string }> {
  const doc = iframe?.contentDocument || null;
  const win = iframe?.contentWindow || null;
  if (!doc || !win) return { ok: false, method: 'no-doc' };

  const clean = String(targetRoute || '').trim();
  const hashClean = clean.includes('#') ? clean.slice(clean.indexOf('#') + 1).split('?')[0] : (clean.startsWith('/pages/') ? clean : '');
  const title = targetTitle || ROUTE_TITLE_MAP[hashClean]?.title || '';
  const group = groupHint || ROUTE_TITLE_MAP[hashClean]?.group || '';
  const curPath = win.location?.pathname || '';
  const targetPrefixMatch = clean.match(/^(\/[a-z]+)\/?#/i);
  const targetPrefix = targetPrefixMatch ? targetPrefixMatch[1] : '';

  if (targetPrefix && !curPath.startsWith(targetPrefix) && onNavigateSurface) {
    await onNavigateSurface(clean);
    await wait(450, signal);
    return { ok: true, method: 'cross-surface' };
  }

  const findMenuByText = (d: Document, txt: string, selectors: string) => {
    if (!txt) return null;
    const all = findVisibleAll(d, selectors);
    return all.find((el) => (el.innerText || '').replace(/[▸▾\s]+/g, ' ').trim() === txt)
      || all.find((el) => (el.innerText || '').includes(txt))
      || null;
  };

  if (title) {
    let targetMenu = findMenuByText(doc, title, '.ac-nav-child, .nav-item, [class*="tab"], [class*="menu-item"]');
    if (!targetMenu && group) {
      const parentGroup = findMenuByText(doc, group, '.ac-nav-label, [class*="nav-label"], [class*="menu-group"]');
      if (parentGroup) {
        parentGroup.scrollIntoView({ block: 'center', behavior: 'smooth' });
        showSpotlight(doc, rectOf(parentGroup), `展开左侧菜单「${group}」`, 'SIDEBAR NAV', `点击菜单分组以显示「${title}」`, 'running', true);
        parentGroup.click();
        await wait(280, signal);
        targetMenu = findMenuByText(doc, title, '.ac-nav-child, .nav-item, [class*="menu-item"]');
      }
    }
    if (targetMenu) {
      targetMenu.scrollIntoView({ block: 'center', behavior: 'smooth' });
      showSpotlight(doc, rectOf(targetMenu), `点击菜单「${title}」`, 'SIDEBAR NAV', `从左侧菜单切换至「${title}」`, 'running', true);
      targetMenu.click();
      for (let i = 0; i < 16; i++) {
        await wait(260, signal);
        const curT = activePageTitle(doc);
        const loadingSpin = findVisibleAll(doc, '.ac-spinner').length > 0;
        if (!loadingSpin && (curT.includes(title) || (doc.body?.innerText || '').includes(title))) {
          await wait(260, signal);
          return { ok: true, method: `sidebar-click:${title}` };
        }
      }
      return { ok: true, method: `sidebar-click:${title}` };
    }
  }

  if (hashClean) {
    if (curPath.startsWith('/admin') && !/workspace/.test(hashClean)) {
      win.location.hash = `#/pages/workspace/index?target=${encodeURIComponent(hashClean)}`;
    } else {
      win.location.hash = `#${hashClean}`;
    }
    for (let i = 0; i < 14; i++) {
      await wait(260, signal);
      const curT = activePageTitle(doc);
      if (title ? curT.includes(title) : (doc.body?.innerText || '').trim().length > 25) break;
    }
    return { ok: true, method: `hash:${hashClean}` };
  }

  return { ok: false, method: 'not-found' };
}

function matchControlByHint(doc: Document, hint: string, action: string): HTMLElement | null {
  const h = String(hint || '').trim().toLowerCase();
  const selects = findVisibleAll(doc, 'select, uni-picker, [class*="select"], [class*="picker"], [class*="chip"]');
  const inputs = findVisibleAll(doc, 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="password"]), textarea');
  const buttons = findVisibleAll(doc, `${CLICKABLE_STRONG_SELECTOR}, [class*="btn"]`);

  const controlText = (el: HTMLElement) => {
    if (el.tagName === 'SELECT') {
      const s = el as HTMLSelectElement;
      return `${s.options?.[0]?.text || ''} ${el.className}`.toLowerCase();
    }
    return `${el.getAttribute('placeholder') || ''} ${el.innerText || ''} ${el.getAttribute('name') || ''} ${el.className || ''}`.toLowerCase();
  };

  const byText = (list: HTMLElement[]) => list.find((el) => h && controlText(el).includes(h));

  if (action === 'type') return byText(inputs) || inputs[0] || null;
  if (action === 'select') return byText(selects) || (/供应商/.test(h) && selects[1] ? selects[1] : selects[0]) || null;
  // click/hover use matchActionTarget() and never fall back to an unrelated
  // 「查询」button when the requested label is absent.
  if (action === 'click') return byText(buttons) || null;
  if (action === 'layout_check') {
    if (/供应商/.test(h) && selects[1]) return byText(selects) || selects[1];
    return byText([...selects, ...inputs, ...buttons]) || selects[0] || inputs[0] || null;
  }
  if (action === 'hover') return byText([...selects, ...inputs, ...buttons]) || null;
  return byText([...inputs, ...selects, ...buttons]) || null;
}

/* Strict lookup for the ReAct Agent: only use an unambiguous control. Never
   silently type into the first input when the requested label is absent. */
function findControlForAgent(doc: Document, hint: string, action: 'type' | 'select'): HTMLElement | null {
  const h = normalizeUiText(hint).toLowerCase();
  const list = action === 'type'
    ? findVisibleAll(doc, 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="password"]), textarea')
    : findVisibleAll(doc, 'select, uni-picker, [class*="select"], [class*="picker"], [class*="chip"]');
  if (!list.length) return null;
  const textOf = (el: HTMLElement) => normalizeUiText([
    el.getAttribute('placeholder'),
    el.getAttribute('aria-label'),
    el.getAttribute('name'),
    el.getAttribute('title'),
    el.innerText,
    el.className,
    el.closest('label, [class*="form-item"], [class*="field"]')?.textContent,
  ].filter(Boolean).join(' ')).toLowerCase();
  if (h) {
    const exact = list.find((el) => textOf(el).includes(h));
    if (exact) return exact;
    const keywords = h.split(/[^\u4e00-\u9fa5a-z0-9]+/i).filter((w) => w.length >= 2);
    const byWord = list.find((el) => keywords.some((w) => textOf(el).includes(w)));
    if (byWord) return byWord;
  }
  return list.length === 1 ? list[0] : null;
}

/* ── Point 1 & User Human-Parity Agent Loop (Click/Type/Select/Hover/Scroll/Viewport + Adaptive Recovery) ── */
export async function runLiveTakeoverTest({
  projectId,
  iframe,
  testCase,
  onProgress,
  onNavigateSurface,
  onSetViewport,
  signal,
}: {
  projectId: string;
  iframe: HTMLIFrameElement | null;
  testCase: VerifyTestCase;
  onProgress: (p: TakeoverProgress) => void;
  onNavigateSurface?: (route: string) => Promise<void>;
  onSetViewport?: (widthPx: number | null) => Promise<void>;
  signal?: AbortSignal;
}): Promise<TakeoverResult> {
  const trace: VerifyStepTrace[] = [];
  const plan: VerifyPlanAction[] = testCase.executionPlan?.length
    ? [...testCase.executionPlan]
    : [
      { action: 'layout_check', label: '核验当前页面与筛选区布局', selectorHint: '类目', inputValue: '' },
      { action: 'type', label: '输入关键字触发列表过滤', selectorHint: '商品', inputValue: '洗车' },
      { action: 'click', label: '点击查询核对接口返回', selectorHint: '查询', inputValue: '' },
    ];

  // Auto-inject narrow viewport test if case expects 窄屏 / 768px and Plan didn't explicitly include set_viewport
  if (/窄屏|768|横滚/.test(`${testCase.title} ${testCase.expected}`) && !plan.some((p) => p.action === 'set_viewport')) {
    plan.unshift({ action: 'set_viewport', label: '缩窄视口至 768px 实测窄屏', selectorHint: '', inputValue: '768' });
  }

  const expected = resolveExpectedMeta(testCase);
  let doc: Document | null = null;
  let win: Window | null = null;
  try { doc = iframe?.contentDocument || null; win = iframe?.contentWindow || null; } catch { doc = null; }

  if (!doc || !win || !doc.body) {
    trace.push({ idx: 1, at: nowHms(), label: '接管左侧桌面', action: 'attach', status: 'warning', detail: '目标页尚未加载或跨域', ms: 20 });
    return { status: 'warning', resultNote: '左侧目标页未就绪或跨域受限', trace };
  }

  const baseTraffic = await fetchTraffic(projectId);
  const baseIds = new Set(baseTraffic.map((t) => t.id));
  const restoredInputs: { el: HTMLInputElement; orig: string }[] = [];
  let viewportChanged = false;
  let aiRetryNeeded = false;
  const caseTitleSensitive = TITLE_SENSITIVE_RE.test([
    testCase.title,
    testCase.expected,
    testCase.method,
    ...(testCase.executionPlan || []).flatMap((p) => [p.label, p.selectorHint || '']),
  ].join(' '));

  const execOneStep = async (
    stepAction: string,
    stepLabel: string,
    selectorHint: string,
    stepValue: string,
    thought: string,
    explicitEl?: HTMLElement | null,
  ) => {
    const t0 = Date.now();
    const snapshotBefore = captureDomSnapshot(doc!, win!).snapshot;
    const titleMatters = caseTitleSensitive || TITLE_SENSITIVE_RE.test(`${stepLabel} ${selectorHint} ${thought}`);
    const totalSteps = plan.length + 3;
    onProgress({
      caseId: testCase.id,
      caseTitle: testCase.title,
      stepIdx: trace.length + 1,
      totalSteps,
      label: stepLabel,
      action: stepAction,
      thought,
      status: 'running',
      detail: `正执行：${stepLabel}`,
      mode: 'run',
    });

    if (stepAction === 'set_viewport' && onSetViewport) {
      const w = stepValue === 'desktop' || !stepValue ? null : Number(stepValue) || 768;
      await onSetViewport(w);
      viewportChanged = true;
      await wait(320, signal);
      const snapAfter = captureDomSnapshot(doc!, win!).snapshot;
      const lm = snapAfter.layoutMetrics;
      const detail = w
        ? `视口已调整为 ${snapAfter.viewportWidth}px · ${lm ? `筛选ΔY=${lm.singleRowDeltaY}px · 横滚=${lm.filterScrollableX ? '可横滚' : '无'} (${lm.filterScrollWidth}/${lm.filterClientWidth}px)` : '完成排版检测'}`
        : `视口已恢复桌面全宽 (${snapAfter.viewportWidth}px)`;
      showSpotlight(doc!, rectOf(doc!.querySelector('.ppf') || doc!.body), `视口 ${snapAfter.viewportWidth}px`, `${testCase.id} // VIEWPORT`, detail, 'passed', true, thought);
      trace.push({ idx: trace.length + 1, at: nowHms(), label: stepLabel, action: stepAction, thought, inputValue: String(w || 'desktop'), targetRect: rectOf(doc!.body), status: 'passed', detail, ms: Date.now() - t0 });
      await wait(240, signal);
      return;
    }

    if (stepAction === 'scroll_down' || stepAction === 'scroll_up' || stepAction === 'scroll_left' || stepAction === 'scroll_right') {
      const hintContainer = doc!.querySelector('.ppf, .ac-table-wrap') as HTMLElement | null;
      const sc = performSmartScroll(doc!, win!, stepAction, hintContainer);
      const dirLabel = { scroll_down: '↓ 向下滚动', scroll_up: '↑ 向上滚动', scroll_right: '→ 向右横滚', scroll_left: '← 向左横滚' }[stepAction];
      const detail = `${dirLabel}：X(${sc.beforeX}→${sc.afterX}/${sc.maxX}px) Y(${sc.beforeY}→${sc.afterY}/${sc.maxY}px)`;
      showSpotlight(doc!, rectOf(sc.container), dirLabel, `${testCase.id} // SCROLL`, detail, 'passed', true, thought);
      await wait(380, signal);
      const snapAfterScroll = captureDomSnapshot(doc!, win!).snapshot;
      trace.push({
        idx: trace.length + 1,
        at: nowHms(),
        label: stepLabel,
        action: stepAction,
        thought,
        selector: describeSelector(sc.container),
        targetRect: rectOf(sc.container),
        status: 'passed',
        detail: `${detail} · 现可见 ${snapAfterScroll.tableRowCount} 行`,
        ms: Date.now() - t0,
      });
      return;
    }

    let targetEl: HTMLElement | null = explicitEl || null;
    let matchInfo: ActionTargetMatch | null = null;
    if (!targetEl && (stepAction === 'click' || stepAction === 'hover')) {
      matchInfo = matchActionTarget(doc!, [selectorHint, stepLabel], stepAction);
      targetEl = matchInfo.el;
    }
    if ((stepAction === 'click' || stepAction === 'hover') && !targetEl) {
      // Never silently click an unrelated primary button (e.g. 「查询」) just
      // because the requested table action / modal / sidebar item wasn't found.
      const wanted = selectorHint || stepLabel;
      const detail = `未找到「${wanted}」对应的可见可点击元素（候选 ${matchInfo?.candidateCount || 0} 个，弹窗 ${matchInfo?.modalCount || 0} 个）。已拒绝兜底点击「查询」等无关按钮；建议先滚动/切换页面或处理弹窗后再试。`;
      aiRetryNeeded = true;
      showSpotlight(doc!, rectOf(doc!.body), '未找到操作目标', `${testCase.id} // ACT`, detail, 'warning', false, thought);
      trace.push({
        idx: trace.length + 1,
        at: nowHms(),
        label: stepLabel,
        action: stepAction,
        thought,
        selector: '',
        targetRect: rectOf(doc!.body),
        status: 'warning',
        detail,
        observation: titleMatters ? titleObservation(snapshotBefore) : undefined,
        ms: Date.now() - t0,
      });
      await wait(260, signal);
      return;
    }
    if (!targetEl) targetEl = matchControlByHint(doc!, selectorHint, stepAction);
    const el = targetEl || doc!.body;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await wait(160, signal);
    const tRect = rectOf(el);
    let stepDetail = thought;
    let stepSt: VerifyCaseStatus = 'passed';
    let finalVal = stepValue;

    if (stepAction === 'type' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
      const inp = el as HTMLInputElement;
      const firstCell = doc!.querySelector('tbody td, tr td');
      const val = stepValue || (firstCell?.textContent || '').trim().slice(0, 4) || '洗车';
      restoredInputs.push({ el: inp, orig: inp.value });
      inp.focus();
      showSpotlight(doc!, tRect, `输入「${val}」`, `${testCase.id} // ACT`, stepLabel, 'running', true, thought);
      let acc = '';
      for (const ch of val) { acc += ch; setNativeInputValue(inp, acc); await wait(55, signal); }
      finalVal = val;
      stepDetail = `已键入「${val}」`;
      await wait(160, signal);
    } else if (stepAction === 'select' && el.tagName === 'SELECT') {
      const sel = el as HTMLSelectElement;
      const optIdx = Math.min(Math.max(0, Number(stepValue || 1)), Math.max(0, sel.options.length - 1));
      const chosenTxt = sel.options[optIdx]?.text || `选项 ${optIdx}`;
      showSpotlight(doc!, tRect, `选择「${chosenTxt}」`, `${testCase.id} // ACT`, stepLabel, 'running', true, thought);
      sel.selectedIndex = optIdx;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      finalVal = chosenTxt;
      const postTraffic = await waitForUiAndTrafficSettle(doc!, baseIds, 400, 2200, signal);
      stepDetail = `已选「${chosenTxt}」（共 ${sel.options.length} 项）· 列表 ${captureDomSnapshot(doc!, win!).snapshot.tableRowCount} 行`;
      if (postTraffic.some((t) => t.status >= 500)) stepSt = 'blocker';
    } else if (stepAction === 'hover') {
      showSpotlight(doc!, tRect, `悬停「${(el.innerText || selectorHint || '控件').trim().slice(0, 12)}」`, `${testCase.id} // HOVER`, stepLabel, 'running', true, thought);
      el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await wait(320, signal);
      const tip = el.getAttribute('title') || (el.tagName === 'SELECT' ? (el as HTMLSelectElement).selectedOptions?.[0]?.text : '');
      stepDetail = `已悬停测量：${tip ? `展示全名/提示「${tip}」` : `控件文本「${(el.innerText || '').trim().slice(0, 24)}」`}`;
    } else if (stepAction === 'click' && targetEl) {
      showSpotlight(doc!, tRect, `点击「${(el.innerText || stepLabel).trim().slice(0, 10)}」`, `${testCase.id} // ACT`, stepLabel, 'running', true, thought);
      el.click();
      const postTraffic = await waitForUiAndTrafficSettle(doc!, baseIds, 550, 2600, signal);
      const afterSnap = captureDomSnapshot(doc!, win!).snapshot;
      const matchNote = matchInfo
        ? `（匹配「${matchInfo.matchedText.slice(0, 16)}」${matchInfo.inModal ? ' · 弹窗内' : ''}）`
        : '';
      stepDetail = `已点击「${(el.innerText || stepLabel).trim().slice(0, 12)}」${matchNote} · 返回 ${afterSnap.tableRowCount} 行（捕获 ${postTraffic.filter((t) => !baseIds.has(t.id)).length} 条接口）`;
      if (postTraffic.some((t) => t.status >= 500)) stepSt = 'blocker';
    } else if (stepAction === 'layout_check') {
      const lm = snapshotBefore.layoutMetrics;
      const titlePart = titleMatters ? ` · 实测 ${titleObservation(snapshotBefore)}` : '';
      if (lm && !lm.isSingleRow && /单行|一行/.test(testCase.title + testCase.expected) && snapshotBefore.viewportWidth >= 900) {
        stepSt = 'warning';
        stepDetail = `视口 ${snapshotBefore.viewportWidth}px 下未单行 (ΔY=${lm.singleRowDeltaY}px)${titlePart}`;
      } else if (lm) {
        stepDetail = `视口 ${snapshotBefore.viewportWidth}px · ${lm.filterCount} 控件 ΔY=${lm.singleRowDeltaY}px · 最大宽 ${lm.maxControlWidth}px · 可横滚=${lm.filterScrollableX} · 表格 ${snapshotBefore.tableRowCount} 行${titlePart}`;
      } else {
        stepDetail = `已核验「${snapshotBefore.pageTitleHint || snapshotBefore.url}」，可见 ${snapshotBefore.elements.length} 控件 / ${snapshotBefore.tableRowCount} 行${titlePart}`;
      }
      showSpotlight(doc!, tRect, stepSt === 'passed' ? '布局校验通过' : '发现布局偏差', `${testCase.id} // CHECK`, stepDetail, stepSt, true, thought);
      await wait(320, signal);
    } else if (stepAction === 'assert') {
      const afterSnap = captureDomSnapshot(doc!, win!).snapshot;
      const titlePart = titleMatters ? ` · 实测 ${titleObservation(afterSnap)}` : '';
      stepDetail = `断言核对：${stepLabel}${titlePart} · 页面标题「${afterSnap.pageTitleHint || '-'}」 · 表格 ${afterSnap.tableRowCount} 行 · 可见 ${afterSnap.elements.length} 控件`;
      if (afterSnap.errorToasts.length) stepDetail += ` · 页面提示「${afterSnap.errorToasts[0]}」`;
      showSpotlight(doc!, tRect, titleMatters ? '断言已采集标题' : '断言核对完成', `${testCase.id} // ASSERT`, stepDetail, stepSt, false, thought);
      await wait(240, signal);
    } else {
      showSpotlight(doc!, tRect, stepLabel, `${testCase.id} // STEP`, stepDetail, stepSt, false, thought);
      await wait(240, signal);
    }

    const postTraffic = (await fetchTraffic(projectId)).filter((t) => !baseIds.has(t.id));
    const apiSum = postTraffic.length
      ? postTraffic.slice(0, 2).map((t) => `${t.method} ${t.path.split('?')[0]} → ${t.status} (${t.ms}ms)`).join(' · ')
      : '';
    const observationSnap = titleMatters && (stepAction === 'assert' || stepAction === 'layout_check')
      ? captureDomSnapshot(doc!, win!).snapshot
      : null;
    trace.push({
      idx: trace.length + 1,
      at: nowHms(),
      label: stepLabel,
      action: stepAction,
      thought,
      selector: describeSelector(el),
      inputValue: finalVal || undefined,
      targetRect: tRect,
      apiSummary: apiSum || undefined,
      status: stepSt,
      detail: stepDetail,
      observation: observationSnap
        ? `${titleObservation(observationSnap)} · URL ${observationSnap.url}`
        : undefined,
      ms: Date.now() - t0,
    });
  };

  try {
    // 1. Auto-navigate if current tab doesn't match target page
    const snap0 = captureDomSnapshot(doc, win).snapshot;
    const wrongPage = Boolean(
      expected.title && expected.title !== '工作台'
        ? !snap0.pageTitleHint.includes(expected.title)
        : (expected.route && !snap0.url.includes(expected.route.replace(/^\/[a-z]+\/?#/, '')))
    );
    if (snap0.loggedIn && wrongPage && (expected.route || expected.title)) {
      const tNav = Date.now();
      onProgress({ caseId: testCase.id, caseTitle: testCase.title, stepIdx: 1, totalSteps: plan.length + 2, label: `切换到「${expected.title || expected.route}」`, action: 'navigate', thought: `当前在「${snap0.pageTitleHint || snap0.url}」，先切到目标页`, status: 'running', detail: `正在进入 ${expected.title || expected.route}`, mode: 'run' });
      const navRes = await navigateIframeToRoute({ iframe, targetRoute: expected.route, targetTitle: expected.title, groupHint: expected.group, onNavigateSurface, signal });
      try { doc = iframe?.contentDocument || doc; win = iframe?.contentWindow || win; } catch {}
      await waitForUiAndTrafficSettle(doc, baseIds, 450, 2400, signal, projectId);
      const navSnap = captureDomSnapshot(doc, win).snapshot;
      const navTitlePart = caseTitleSensitive ? ` · 实测 ${titleObservation(navSnap)}` : '';
      trace.push({
        idx: trace.length + 1,
        at: nowHms(),
        label: `导航至「${expected.title || expected.route}」`,
        action: 'navigate',
        thought: `通过 ${navRes.method} 切换至目标页`,
        targetRoute: expected.route,
        targetRect: rectOf(doc.body),
        status: navRes.ok ? 'passed' : 'warning',
        detail: `已到达「${activePageTitle(doc) || expected.title}」${navTitlePart}`,
        observation: caseTitleSensitive ? `${titleObservation(navSnap)} · URL ${navSnap.url}` : undefined,
        ms: Date.now() - tNav,
      });
    }

    // 2. Run Plan steps cleanly & fast
    for (let i = 0; i < plan.length; i++) {
      const st = plan[i];
      await execOneStep(st.action, st.label || `步骤 ${i + 1}`, st.selectorHint || '', st.inputValue || '', `按 Plan 执行：${st.label}`);
    }

    // 3. Intelligent Recovery Check: If output falls short (e.g. 0 rows / scrollable offscreen / no API traffic captured), summon DeepSeek HIGH to ask: "是不是没滚动或漏操作？"
    for (let rIdx = 0; rIdx < 2; rIdx++) {
      const midSnap = captureDomSnapshot(doc, win).snapshot;
      const midTraffic = (await fetchTraffic(projectId)).filter((t) => !baseIds.has(t.id));
      const needsScrollOrRecovery = aiRetryNeeded
        || !midSnap.loggedIn
        || midSnap.errorToasts.length > 0
        || (midSnap.tableRowCount === 0 && (midSnap.scroll.canDown || midTraffic.length === 0))
        || (midSnap.scroll.canRight && !trace.some((t) => t.action === 'scroll_right'))
        || (midSnap.scroll.canDown && /下拉|懒加载|更多|翻页/.test(testCase.title + testCase.expected) && !trace.some((t) => t.action === 'scroll_down'));

      if (!needsScrollOrRecovery) break;

      onProgress({
        caseId: testCase.id,
        caseTitle: testCase.title,
        stepIdx: trace.length + 1,
        totalSteps: trace.length + 2,
        label: '结果待补证 · AI 思考是否需要滚动或重试…',
        action: 'think',
        status: 'running',
        detail: `行数=${midSnap.tableRowCount}，横滚=${midSnap.scroll.canRight}，纵滚=${midSnap.scroll.canDown}，接口=${midTraffic.length}`,
        mode: 'run',
      });
      try {
        const { elMap } = captureDomSnapshot(doc, win);
        const ai = await api<any>(`/api/projects/${projectId}/verify/cases/${testCase.id}/ai-step`, {
          method: 'POST',
          body: { stepIdx: trace.length + 1, domSnapshot: midSnap, recentTraffic: midTraffic, history: trace },
        });
        aiRetryNeeded = false;
        if (ai.done || ai.action === 'finish') break;
        if (ai.action === 'navigate' && ai.targetRoute) {
          await navigateIframeToRoute({ iframe, targetRoute: ai.targetRoute, onNavigateSurface, signal });
          try { doc = iframe?.contentDocument || doc; win = iframe?.contentWindow || win; } catch {}
        } else {
          const pickedEl = ai.targetEid ? elMap.get(ai.targetEid) || null : null;
          await execOneStep(ai.action, ai.label || 'AI 自适应补测', '', ai.value || '', ai.thought || 'AI 触发补救操作', pickedEl);
        }
      } catch { break; }
    }

    // 4. Final DeepSeek HIGH Judge on settled DOM & full captured traffic (BEFORE restoring search input!)
    const finalSnap = captureDomSnapshot(doc, win).snapshot;
    const finalTraffic = (await fetchTraffic(projectId)).filter((t) => !baseIds.has(t.id));
    onProgress({
      caseId: testCase.id,
      caseTitle: testCase.title,
      stepIdx: trace.length + 1,
      totalSteps: trace.length + 1,
      label: '汇总实测证据与接口返回并判定…',
      action: 'judge',
      status: 'running',
      detail: `${trace.length} 步操作 · 表格 ${finalSnap.tableRowCount} 行 · ${finalTraffic.length} 条真实接口`,
      mode: 'run',
    });

    const judgedRes = await api<{ testCase?: VerifyTestCase; judged?: any; project?: ProjectBundle }>(
      `/api/projects/${projectId}/verify/cases/${testCase.id}/ai-judge`,
      { method: 'POST', body: { trace, domSnapshot: finalSnap, recentTraffic: finalTraffic } },
    );

    const finalStatus: VerifyCaseStatus = (judgedRes.judged?.status || judgedRes.testCase?.status || 'passed') as VerifyCaseStatus;
    const verdictSummary = judgedRes.judged?.verdictSummary || judgedRes.testCase?.resultNote || 'AI 终判完成';
    const aiThought = judgedRes.judged?.aiThought || judgedRes.testCase?.aiThought || '';
    const triage: VerifyTriage | null = judgedRes.judged?.triage || judgedRes.testCase?.triage || null;
    const diagnosis: VerifyDiagnosis | null = judgedRes.judged?.diagnosis || judgedRes.testCase?.diagnosis || null;

    const tableEl = doc.querySelector('table, tbody, [class*="table"], main') || doc.body;
    showSpotlight(doc, rectOf(tableEl), `终判 · ${finalStatus === 'passed' ? '完全通过' : finalStatus === 'warning' ? '非重要阻塞' : '重大阻塞'}`, `${testCase.id} // VERDICT`, verdictSummary, finalStatus, false, aiThought);
    await wait(480, signal);

    return { status: finalStatus, resultNote: verdictSummary, aiThought, triage, diagnosis, trace, project: judgedRes.project };
  } finally {
    for (const r of restoredInputs) {
      try { setNativeInputValue(r.el, r.orig); } catch {}
    }
    if (viewportChanged && onSetViewport) {
      await onSetViewport(null).catch(() => {});
    }
  }
}

/* ── Project-Agnostic Agentic Verify: true ReAct Observe → Think → Act loop ──
   No static script. Every step observes the live DOM (real sampleRows /
   pagination / documentTitle) + real API bodies, asks the model for ONE action,
   executes it on whatever surface the model chooses, and keeps runContext
   across surfaces. */
export interface AgenticVerifyOptions {
  projectId: string;
  iframe?: HTMLIFrameElement | null;
  getIframe?: () => HTMLIFrameElement | null;
  testCase: VerifyTestCase;
  surfaces: VerifySurface[];
  onProgress: (p: TakeoverProgress) => void;
  onSwitchSurface?: (surfaceId: string, targetRoute?: string) => Promise<void>;
  onNavigateSurface?: (route: string) => Promise<void>;
  onSetViewport?: (widthPx: number | null) => Promise<void>;
  signal?: AbortSignal;
}

const MAX_AGENT_STEPS = 10;

export async function runAgenticVerifyInIframe({
  projectId,
  iframe,
  getIframe,
  testCase,
  surfaces,
  onProgress,
  onSwitchSurface,
  onNavigateSurface,
  onSetViewport,
  signal,
}: AgenticVerifyOptions): Promise<TakeoverResult> {
  const trace: VerifyStepTrace[] = [];
  const runContext: Record<string, string> = {};
  const restoredInputs: { el: HTMLInputElement | HTMLTextAreaElement; orig: string }[] = [];
  const surfaceById = new Map(surfaces.map((s) => [s.id, s]));
  let currentSurfaceId = testCase.surfaceId || surfaces[0]?.id || '';
  let viewportChanged = false;
  let closedByModel = false;

  const getIframeEl = () => {
    try { return getIframe?.() || iframe || null; } catch { return iframe || null; }
  };
  const readDoc = (): { doc: Document; win: Window } | null => {
    try {
      const ifr = getIframeEl();
      const doc = ifr?.contentDocument;
      const win = ifr?.contentWindow;
      if (doc?.body && win) return { doc, win };
    } catch {}
    return null;
  };
  const surfaceLabelOf = (id: string) => surfaceById.get(id)?.label || id || '当前端';

  const waitIframeReady = async (minWait = 350, maxWait = 4800) => {
    const t0 = Date.now();
    await wait(minWait, signal);
    while (Date.now() - t0 < maxWait) {
      const d = readDoc();
      if (d && (d.doc.body?.innerText || '').trim().length > 12) return d;
      await wait(220, signal);
    }
    return readDoc();
  };

  const inferSurfaceId = (rawUrl: string) => {
    const pathname = String(rawUrl || '').split('#')[0].split('?')[0].replace(/\/+$/, '') || '/';
    const hit = surfaces.find((s) => {
      let prefix = String(s.url || '');
      try { if (/^https?:/i.test(prefix)) prefix = new URL(prefix).pathname; } catch {}
      prefix = prefix.split('#')[0].split('?')[0].replace(/\/+$/, '');
      return prefix.length > 1 && pathname.startsWith(prefix);
    });
    return hit?.id || currentSurfaceId;
  };

  const seenTrafficIds = new Set<string>((await fetchTraffic(projectId)).map((t) => t.id));
  const fmtTraffic = (t: LiveTrafficItem) => {
    const base = `${t.method} ${String(t.path || '').split('?')[0]} → ${t.status} (${t.ms}ms)`;
    const body = t.respBodyPreview || t.preview || '';
    return `${base}${body ? ` · ${body}` : ''}`.slice(0, 220);
  };
  const collectStepTraffic = async () => {
    const fresh = (await fetchTraffic(projectId)).filter((t) => !seenTrafficIds.has(t.id));
    fresh.forEach((t) => seenTrafficIds.add(t.id));
    return fresh;
  };
  const apiSummaryOf = (fresh: LiveTrafficItem[]) => (fresh.length ? fresh.slice(0, 2).map(fmtTraffic).join(' · ').slice(0, 420) : undefined);

  let currentPlanStepId = '';
  const pushTrace = (base: {
    label: string;
    action: string;
    status: VerifyCaseStatus;
    detail: string;
    startedAt: number;
    thought?: string;
    surfaceLabel?: string;
    savedVars?: Record<string, string>;
    targetRoute?: string;
    selector?: string;
    inputValue?: string;
    targetRect?: { x: number; y: number; w: number; h: number } | null;
    apiSummary?: string;
    observation?: string;
  }) => {
    trace.push({
      idx: trace.length + 1,
      at: nowHms(),
      label: String(base.label || `AI 步骤 ${trace.length + 1}`).slice(0, 60),
      action: base.action,
      thought: base.thought,
      surfaceLabel: base.surfaceLabel || surfaceLabelOf(currentSurfaceId),
      savedVars: base.savedVars && Object.keys(base.savedVars).length ? base.savedVars : undefined,
      targetRoute: base.targetRoute,
      selector: base.selector,
      inputValue: base.inputValue ? String(base.inputValue).slice(0, 90) : undefined,
      targetRect: base.targetRect || null,
      apiSummary: base.apiSummary,
      status: base.status,
      detail: String(base.detail || '').slice(0, 360),
      observation: base.observation,
      planStepId: currentPlanStepId || undefined,
      ms: Date.now() - base.startedAt,
    });
  };

  const attach = readDoc();
  if (!attach) {
    trace.push({ idx: 1, at: nowHms(), label: '接管左侧桌面', action: 'attach', surfaceLabel: surfaceLabelOf(currentSurfaceId), status: 'warning', detail: '目标页尚未加载或跨域', ms: 20 });
    return { status: 'warning', resultNote: '左侧目标页未就绪或跨域受限', trace };
  }
  let { doc, win } = attach;
  const runStartedTs = Date.now();
  installIframeErrorProbe(win);

  try {
    for (let step = 1; step <= MAX_AGENT_STEPS; step++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const d = readDoc();
      if (!d) {
        trace.push({ idx: trace.length + 1, at: nowHms(), label: '页面不可读', action: 'observe', surfaceLabel: surfaceLabelOf(currentSurfaceId), status: 'warning', detail: '当前端 iframe 不可读，停止执行', ms: 10 });
        break;
      }
      doc = d.doc;
      win = d.win;
      installIframeErrorProbe(win);
      const consoleErrorsNow = readCapturedConsoleErrors(win, runStartedTs);
      const snap = {
        ...captureDomSnapshot(doc, win).snapshot,
        consoleErrors: consoleErrorsNow.slice(-6),
      };
      const recentTraffic = (await fetchTraffic(projectId)).slice(0, 10);
      const stepScreenshotDataUrl = await captureIframeScreenshot(doc, win);

      onProgress({
        caseId: testCase.id,
        caseTitle: testCase.title,
        stepIdx: step,
        totalSteps: MAX_AGENT_STEPS,
        label: `观察「${snap.pageTitleHint || snap.documentTitle || snap.url}」`,
        action: 'think',
        thought: `采样 ${snap.sampleRows?.length || 0} 行数据 · ${recentTraffic.length} 条接口${consoleErrorsNow.length ? ` · ⚠ ${consoleErrorsNow.length} 条前端报错` : ''}${stepScreenshotDataUrl ? ' · 👁 实时截屏' : ''}`,
        status: 'running',
        detail: `在「${surfaceLabelOf(currentSurfaceId)}」观察画面、DOM 与接口返回，等待 AI 决策下一步`,
        mode: 'run',
      });

      let decision: any = null;
      try {
        const res = await api<any>(`/api/projects/${projectId}/verify/cases/${testCase.id}/ai-step`, {
          method: 'POST',
          body: {
            stepIdx: step,
            currentSurfaceId,
            currentSurface: { id: currentSurfaceId, label: surfaceLabelOf(currentSurfaceId), url: surfaceById.get(currentSurfaceId)?.url || '' },
            availableSurfaces: surfaces.map((s) => ({ id: s.id, label: s.label, url: s.url, surfaceKey: s.surfaceKey || '' })),
            runContext,
            domSnapshot: snap,
            recentTraffic,
            consoleErrors: consoleErrorsNow,
            stepScreenshotDataUrl: stepScreenshotDataUrl || undefined,
            history: trace.slice(-12),
          },
        });
        decision = res?.decision || res || {};
      } catch (err: any) {
        if (err?.name === 'AbortError') throw err;
        pushTrace({
          label: 'AI 决策失败',
          action: 'think',
          status: 'warning',
          detail: `调用 ai-step 失败：${err?.message || err}。保留已观测证据，交终判处理。`,
          thought: '模型决策接口异常，本轮无法继续自主操作。',
          startedAt: Date.now(),
        });
        break;
      }

      const action = String(decision.action || '').trim();
      currentPlanStepId = String(decision.planStepId || '').trim();
      const thought = String(decision.thought || '').slice(0, 180);
      const label = String(decision.label || `AI 决策第 ${step} 步`).slice(0, 52);
      const savedVars: Record<string, string> = {};
      if (decision.saveVars && typeof decision.saveVars === 'object' && !Array.isArray(decision.saveVars)) {
        for (const [k, v] of Object.entries(decision.saveVars as Record<string, unknown>).slice(0, 12)) {
          const key = String(k || '').trim().slice(0, 40);
          const val = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
          if (!key || !val) continue;
          runContext[key] = val;
          savedVars[key] = val;
        }
      }
      const savedNote = Object.keys(savedVars).length
        ? `记住: ${Object.entries(savedVars).map(([k, v]) => `${k}=${v}`).join(' · ')}`
        : Object.keys(runContext).length
          ? `上下文: ${Object.entries(runContext).slice(-4).map(([k, v]) => `${k}=${v}`).join(' · ')}`
          : '';
      const stepStart = Date.now();

      if (decision.error || decision.model === 'fallback_error') {
        const reason = String(decision.thought || 'AI 步进决策超时或异常，已中止执行以防假绿。').slice(0, 220);
        pushTrace({
          label: label || '模型决策失败中止',
          action: 'finish',
          status: 'warning',
          detail: reason,
          thought: reason,
          savedVars,
          surfaceLabel: surfaceLabelOf(currentSurfaceId),
          startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(doc.body), '决策异常中止', `${testCase.id} // WARN`, reason, 'warning', false, reason, savedNote);
        closedByModel = true;
        break;
      }

      if (!action || action === 'finish') {
        const reason = String(decision.detail || decision.reason || thought || '').slice(0, 300);
        pushTrace({
          label: label || 'AI 判定证据充分',
          action: 'finish',
          status: 'passed',
          detail: reason || `AI 在「${surfaceLabelOf(currentSurfaceId)}」结束执行（已 ${trace.length} 步）。`,
          thought,
          savedVars,
          surfaceLabel: surfaceLabelOf(currentSurfaceId),
          startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(doc.body), 'AI 结束执行', `${testCase.id} // FINISH`, reason || '证据已足够，进入终判', 'passed', false, thought, savedNote);
        closedByModel = true;
        break;
      }

      if (action === 'switch_surface') {
        const targetId = String(decision.surfaceId || '').trim();
        const targetRoute = String(decision.targetRoute || '').trim();
        const targetSf = surfaceById.get(targetId);
        if (!targetSf) {
          pushTrace({
            label, action, status: 'warning',
            detail: `AI 指定切换到未知端「${targetId || '(空)'}」，可选端：${surfaces.map((s) => `${s.id}=${s.label}`).join(' / ')}`,
            thought, savedVars, startedAt: stepStart,
          });
          continue;
        }
        if (!onSwitchSurface) {
          pushTrace({
            label, action, status: 'warning',
            detail: `前端未提供 onSwitchSurface，无法切到「${targetSf.label}」`,
            thought, savedVars, startedAt: stepStart,
          });
          continue;
        }
        onProgress({
          caseId: testCase.id, caseTitle: testCase.title, stepIdx: step, totalSteps: MAX_AGENT_STEPS,
          label: `跨端切换 → ${targetSf.label}`, action, thought, status: 'running',
          detail: `保持上下文 ${Object.keys(runContext).length} 项，切换到「${targetSf.label}」${targetRoute ? ` · ${targetRoute}` : ''}`, mode: 'run',
        });
        await onSwitchSurface(targetId, targetRoute || undefined);
        currentSurfaceId = targetId;
        const ready = await waitIframeReady(420, 5200);
        if (ready) { doc = ready.doc; win = ready.win; }
        const after = captureDomSnapshot(doc, win).snapshot;
        const fresh = await collectStepTraffic();
        pushTrace({
          label, action, status: ready ? 'passed' : 'warning', thought, savedVars,
          surfaceLabel: targetSf.label, targetRoute: targetRoute || undefined,
          detail: `已切换到「${targetSf.label}」${ready ? `，页面就绪：${after.pageTitleHint || after.documentTitle || after.url}` : '，但页面 5s 内未就绪'}；上下文保留 ${Object.keys(runContext).length} 项`,
          apiSummary: apiSummaryOf(fresh), targetRect: rectOf(doc.body), startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(doc.body), `已切换「${targetSf.label}」`, `${testCase.id} // SWITCH SURFACE`, `当前端 ${targetSf.label} · 上下文 ${Object.keys(runContext).length} 项`, ready ? 'passed' : 'warning', false, thought, savedNote);
        await wait(320, signal);
        continue;
      }

      if (action === 'navigate') {
        const route = String(decision.targetRoute || decision.inputValue || decision.value || '').trim();
        if (!route) {
          pushTrace({ label, action, status: 'warning', detail: 'AI 要求导航但未给出 targetRoute', thought, savedVars, startedAt: stepStart });
          continue;
        }
        const nav = await navigateIframeToRoute({
          iframe: getIframeEl(),
          targetRoute: route,
          targetTitle: String(decision.targetTitle || ''),
          onNavigateSurface,
          signal,
        });
        const refreshed = readDoc();
        if (refreshed) { doc = refreshed.doc; win = refreshed.win; }
        await waitForUiAndTrafficSettle(doc, seenTrafficIds, 420, 2400, signal);
        currentSurfaceId = inferSurfaceId(`${doc.location?.pathname || ''}${doc.location?.hash || ''}`);
        const after = captureDomSnapshot(doc, win).snapshot;
        const fresh = await collectStepTraffic();
        pushTrace({
          label, action, status: nav.ok ? 'passed' : 'warning', thought, savedVars,
          surfaceLabel: surfaceLabelOf(currentSurfaceId), targetRoute: route,
          detail: nav.ok ? `已导航至「${after.pageTitleHint || after.documentTitle || route}」（${nav.method}）` : `导航未完成：${nav.method}`,
          apiSummary: apiSummaryOf(fresh), targetRect: rectOf(doc.body), startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(doc.body), `导航「${after.pageTitleHint || route}」`, `${testCase.id} // NAVIGATE`, `当前端「${surfaceLabelOf(currentSurfaceId)}」`, nav.ok ? 'passed' : 'warning', false, thought, savedNote);
        await wait(320, signal);
        continue;
      }

      if (action === 'set_viewport') {
        const raw = String(decision.inputValue || decision.value || '').trim();
        if (!onSetViewport) {
          pushTrace({ label, action, status: 'warning', detail: '前端未提供 onSetViewport', thought, savedVars, startedAt: stepStart });
          continue;
        }
        const w = !raw || raw === 'desktop' ? null : Number(raw) || 768;
        await onSetViewport(w);
        viewportChanged = true;
        await wait(360, signal);
        const after = captureDomSnapshot(doc, win).snapshot;
        pushTrace({
          label, action, status: 'passed', thought, savedVars, inputValue: String(w || 'desktop'),
          detail: `视口已调整为 ${after.viewportWidth}px · 表格 ${after.tableRowCount} 行 · 采样 ${after.sampleRows?.length || 0} 行`,
          targetRect: rectOf(doc.body), startedAt: stepStart,
        });
        continue;
      }

      if (action === 'press_key') {
        const keySpec = String(decision.inputValue || decision.value || decision.selectorHint || 'Escape').trim() || 'Escape';
        const kp = performKeyPress(doc, win, keySpec);
        showSpotlight(doc, rectOf(doc.activeElement || doc.body), `⌨ 按键 ${kp.label}`, `${testCase.id} // KEY`, label, 'running', true, thought, savedNote);
        await waitForUiAndTrafficSettle(doc, seenTrafficIds, 320, 1400, signal);
        const after = captureDomSnapshot(doc, win).snapshot;
        const fresh = await collectStepTraffic();
        pushTrace({
          label, action, status: 'passed', thought, savedVars,
          inputValue: kp.label,
          selector: kp.targetDesc,
          targetRect: rectOf(doc.activeElement || doc.body),
          detail: `已发送键盘事件「${kp.label}」，当前弹窗 ${after.visibleModals?.length || 0} 个 · 页面「${after.pageTitleHint || after.documentTitle || after.url}」`,
          apiSummary: apiSummaryOf(fresh),
          observation: `${titleObservation(after)} · modals=${after.visibleModals?.length || 0}`,
          startedAt: stepStart,
        });
        await wait(240, signal);
        continue;
      }

      if (action === 'auto_login') {
        showSpotlight(doc, rectOf(doc.body), '🔑 本地凭据自动登录', `${testCase.id} // AUTO LOGIN`, label, 'running', true, thought, savedNote);
        try {
          const cred = await api<{ available: boolean; username?: string; password?: string; usernameKey?: string; hint?: string }>(
            `/api/projects/${projectId}/verify/auto-login-credentials`,
            { method: 'POST', body: {} },
          );
          if (!cred.available || !cred.username || !cred.password) {
            pushTrace({
              label, action, status: 'warning', thought, savedVars,
              detail: cred.hint || '本地凭据文件尚未配置测试登录账密（如 ADMIN_USERNAME / ADMIN_PASSWORD），请先点击 🔑 凭据 填写后再测。',
              startedAt: stepStart,
            });
            continue;
          }
          const pwdInput = findVisibleAll(doc, 'input[type="password"]')[0] as HTMLInputElement | undefined;
          const userInput = findVisibleAll(doc, 'input[type="text"], input[type="email"], input[type="tel"], input:not([type])')
            .find((el) => el !== pwdInput) as HTMLInputElement | undefined;
          if (!pwdInput) {
            pushTrace({
              label, action, status: 'warning', thought, savedVars,
              detail: '当前页面未检测到可见密码输入框，跳过表单自动填充。',
              startedAt: stepStart,
            });
            continue;
          }
          if (userInput) {
            userInput.focus();
            setNativeInputValue(userInput, cred.username);
          }
          pwdInput.focus();
          setNativeInputValue(pwdInput, cred.password);
          await wait(180, signal);
          const submitBtn = findVisibleAll(doc, 'button[type="submit"], button, [role="button"], .uni-button')
            .find((el) => /登录|登入|Sign\s*in|Log\s*in|提交|进入/i.test(elementVisibleText(el) || el.textContent || ''));
          if (submitBtn) submitBtn.click();
          else performKeyPress(doc, win, 'Enter');
          await waitForUiAndTrafficSettle(doc, seenTrafficIds, 700, 3500, signal);
          const refreshed = readDoc();
          if (refreshed) { doc = refreshed.doc; win = refreshed.win; installIframeErrorProbe(win); }
          const after = captureDomSnapshot(doc, win).snapshot;
          const fresh = await collectStepTraffic();
          pushTrace({
            label, action, status: after.loggedIn ? 'passed' : 'warning', thought, savedVars,
            inputValue: `••• (${cred.usernameKey || '本地凭据'}自动登录)`,
            detail: after.loggedIn
              ? `已使用本地凭据自动登录成功，进入「${after.pageTitleHint || after.documentTitle || after.url}」`
              : `已提交本地凭据登录，但页面仍停留在登录态（${after.errorToasts[0] || after.url}）`,
            apiSummary: apiSummaryOf(fresh),
            startedAt: stepStart,
          });
          await wait(280, signal);
        } catch (e: any) {
          pushTrace({
            label, action, status: 'warning', thought, savedVars,
            detail: `自动登录调用失败：${e?.message || e}`,
            startedAt: stepStart,
          });
        }
        continue;
      }

      if (action === 'scroll_down' || action === 'scroll_up' || action === 'scroll_left' || action === 'scroll_right') {
        const hintContainer = doc.querySelector('.ppf, .ac-table-wrap, [class*="table-wrap"], [class*="scroll"]') as HTMLElement | null;
        const sc = performSmartScroll(doc, win, action, hintContainer);
        const dirLabel = { scroll_down: '↓ 向下滚动', scroll_up: '↑ 向上滚动', scroll_right: '→ 向右横滚', scroll_left: '← 向左横滚' }[action];
        const fresh = await collectStepTraffic();
        pushTrace({
          label, action, status: 'passed', thought, savedVars,
          selector: describeSelector(sc.container), targetRect: rectOf(sc.container),
          detail: `${dirLabel}：X(${sc.beforeX}→${sc.afterX}/${sc.maxX}px) Y(${sc.beforeY}→${sc.afterY}/${sc.maxY}px)`,
          apiSummary: apiSummaryOf(fresh), startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(sc.container), dirLabel, `${testCase.id} // SCROLL`, `X ${sc.afterX}/${sc.maxX} · Y ${sc.afterY}/${sc.maxY}`, 'passed', true, thought, savedNote);
        await wait(320, signal);
        continue;
      }

      if (action === 'paginate_next') {
        const nextEl = findPagerControl(doc, 'next');
        if (!nextEl) {
          const pag = extractPagination(doc);
          pushTrace({
            label, action, status: 'warning', thought, savedVars,
            detail: `未找到可点击的「下一页 / › / Next」控件（当前 ${pag.currentPage ?? '?'}/${pag.totalPages ?? '?'}，total=${pag.total ?? '?'}）；改用筛选收敛或结束。`,
            startedAt: stepStart,
          });
          continue;
        }
        nextEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await wait(120, signal);
        showSpotlight(doc, rectOf(nextEl), `翻到下一页「${normalizeUiText(elementVisibleText(nextEl))}」`, `${testCase.id} // PAGINATE`, `当前 ${extractPagination(doc).currentPage ?? '?'} 页`, 'running', true, thought, savedNote);
        nextEl.click();
        await waitForUiAndTrafficSettle(doc, seenTrafficIds, 520, 2600, signal);
        const after = captureDomSnapshot(doc, win).snapshot;
        const fresh = await collectStepTraffic();
        pushTrace({
          label, action, status: 'passed', thought, savedVars,
          selector: describeSelector(nextEl), targetRect: rectOf(nextEl),
          detail: `已翻页：当前第 ${after.pagination?.currentPage ?? '?'}/${after.pagination?.totalPages ?? '?'} 页 · 可见 ${after.tableRowCount} 行 · 采样 ${after.sampleRows?.length || 0} 行`,
          apiSummary: apiSummaryOf(fresh), startedAt: stepStart,
        });
        await wait(320, signal);
        continue;
      }

      if (action === 'assert' || action === 'layout_check') {
        const after = captureDomSnapshot(doc, win).snapshot;
        const fresh = await collectStepTraffic();
        const sample = (after.sampleRows || []).slice(0, 2).join(' / ');
        const detail = [
          `断言核对「${after.pageTitleHint || after.documentTitle || after.url}」`,
          `document.title=「${after.documentTitle || '(空)'}」`,
          (after.tableRowCount > 0 || after.pagination?.total !== null)
            ? `表格 ${after.tableRowCount} 行 · 分页 total=${after.pagination?.total ?? '?'} next=${after.pagination?.hasNext ? '有' : '无'}`
            : (after.visibleModals?.length ? `可见弹窗 ${after.visibleModals.length} 个` : '主界面无弹窗'),
          sample ? `样本：${sample}` : '',
          after.errorToasts.length ? `页面提示「${after.errorToasts[0]}」` : '',
        ].filter(Boolean).join(' · ');
        const st: VerifyCaseStatus = after.errorToasts.length ? 'warning' : 'passed';
        pushTrace({
          label, action, status: st, thought, savedVars,
          surfaceLabel: surfaceLabelOf(currentSurfaceId),
          detail, apiSummary: apiSummaryOf(fresh), targetRect: rectOf(doc.body),
          observation: `document.title=「${after.documentTitle || '(空)'}」 · URL ${after.url}`,
          startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(doc.body), st === 'passed' ? '断言核对完成' : '断言发现页面提示', `${testCase.id} // ASSERT`, detail, st, false, thought, savedNote);
        await wait(260, signal);
        continue;
      }

      // target-based actions: type / select / click / hover
      const hint = String(decision.selectorHint || decision.label || '').trim();
      const inputValue = String(decision.inputValue ?? decision.value ?? '').trim();
      const { elMap } = captureDomSnapshot(doc, win);
      let targetEl: HTMLElement | null = decision.targetEid ? elMap.get(String(decision.targetEid)) || null : null;
      let matchInfo: ActionTargetMatch | null = null;
      if (!targetEl && (action === 'click' || action === 'hover')) {
        matchInfo = matchActionTarget(doc, [hint, label], action);
        targetEl = matchInfo.el;
      }
      if (!targetEl && (action === 'type' || action === 'select')) {
        targetEl = findControlForAgent(doc, hint, action);
      }
      if (!targetEl && action !== 'type' && action !== 'select' && action !== 'click' && action !== 'hover') {
        pushTrace({ label, action, status: 'warning', detail: `未知动作「${action}」，已跳过`, thought, savedVars, startedAt: stepStart });
        continue;
      }
      if (!targetEl) {
        pushTrace({
          label, action, status: 'warning', thought, savedVars,
          detail: `未找到「${hint || label}」对应的可见元素（候选 ${matchInfo?.candidateCount || 0} 个，弹窗 ${matchInfo?.modalCount || 0} 个）；不盲点兜底控件。`,
          startedAt: stepStart,
        });
        showSpotlight(doc, rectOf(doc.body), '未找到操作目标', `${testCase.id} // ACT`, `未找到「${hint || label}」，等待 AI 调整策略`, 'warning', false, thought, savedNote);
        await wait(240, signal);
        continue;
      }

      targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
      await wait(150, signal);
      const tRect = rectOf(targetEl);
      let detail = '';
      let st: VerifyCaseStatus = 'passed';

      if (action === 'type') {
        if (!inputValue) {
          pushTrace({ label, action, status: 'warning', detail: 'AI 要求输入但 inputValue 为空；拒绝清空字段。', thought, savedVars, targetRect: tRect, startedAt: stepStart });
          continue;
        }
        const inp = targetEl as HTMLInputElement | HTMLTextAreaElement;
        restoredInputs.push({ el: inp, orig: inp.value });
        inp.focus();
        showSpotlight(doc, tRect, `输入「${inputValue.slice(0, 16)}」`, `${testCase.id} // TYPE`, label, 'running', true, thought, savedNote);
        setNativeInputValue(inp, inputValue);
        await wait(220, signal);
        detail = `已在「${hint || describeSelector(targetEl)}」输入真实采样值「${inputValue.slice(0, 60)}」`;
      } else if (action === 'select') {
        if (!inputValue) {
          pushTrace({ label, action, status: 'warning', detail: 'AI 要求选择但 inputValue 为空。', thought, savedVars, targetRect: tRect, startedAt: stepStart });
          continue;
        }
        if (targetEl.tagName === 'SELECT') {
          const sel = targetEl as HTMLSelectElement;
          const opts = Array.from(sel.options || []);
          const idxByText = opts.findIndex((o) => normalizeUiText(o.text).includes(inputValue) || inputValue.includes(normalizeUiText(o.text)));
          const idx = idxByText >= 0 ? idxByText : Math.min(Math.max(0, Number(inputValue) || 0), Math.max(0, opts.length - 1));
          const chosen = opts[idx]?.text || inputValue;
          showSpotlight(doc, tRect, `选择「${chosen.slice(0, 16)}」`, `${testCase.id} // SELECT`, label, 'running', true, thought, savedNote);
          sel.selectedIndex = idx;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          detail = `已选「${chosen}」（共 ${opts.length} 项）`;
        } else {
          showSpotlight(doc, tRect, `打开选择器「${hint || label}」`, `${testCase.id} // SELECT`, label, 'running', true, thought, savedNote);
          targetEl.click();
          await wait(320, signal);
          const opt = collectClickableCandidates(doc).find((el) => normalizeUiText(elementVisibleText(el)) === inputValue)
            || collectClickableCandidates(doc).find((el) => normalizeUiText(elementVisibleText(el)).includes(inputValue));
          if (opt) {
            opt.click();
            detail = `已选择「${normalizeUiText(elementVisibleText(opt))}」`;
          } else {
            st = 'warning';
            detail = `已打开选择器但未找到选项「${inputValue}」，未盲选第一项。`;
          }
          await wait(260, signal);
        }
      } else if (action === 'hover') {
        showSpotlight(doc, tRect, `悬停「${(elementVisibleText(targetEl) || hint || '控件').slice(0, 14)}」`, `${testCase.id} // HOVER`, label, 'running', true, thought, savedNote);
        targetEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        targetEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await wait(300, signal);
        const tip = targetEl.getAttribute('title') || targetEl.getAttribute('aria-label') || '';
        detail = `已悬停「${(elementVisibleText(targetEl) || hint || '控件').slice(0, 24)}」${tip ? `，提示「${tip}」` : ''}`;
      } else if (action === 'click') {
        showSpotlight(doc, tRect, `点击「${(elementVisibleText(targetEl) || label).slice(0, 14)}」`, `${testCase.id} // CLICK`, label, 'running', true, thought, savedNote);
        targetEl.click();
        await waitForUiAndTrafficSettle(doc, seenTrafficIds, 520, 2600, signal);
        const after = captureDomSnapshot(doc, win).snapshot;
        const matchNote = matchInfo ? `（匹配「${matchInfo.matchedText.slice(0, 16)}」${matchInfo.inModal ? ' · 弹窗内' : ''}）` : '';
        detail = `已点击「${(elementVisibleText(targetEl) || label).slice(0, 18)}」${matchNote} · 现可见 ${after.tableRowCount} 行 · 分页 next=${after.pagination?.hasNext ? '有' : '无'}`;
      } else {
        pushTrace({ label, action, status: 'warning', detail: `未知动作「${action}」`, thought, savedVars, startedAt: stepStart });
        continue;
      }

      const fresh = await collectStepTraffic();
      if (fresh.some((t) => t.status >= 500)) st = 'blocker';
      const after = captureDomSnapshot(doc, win).snapshot;
      pushTrace({
        label, action, status: st, thought, savedVars,
        selector: describeSelector(targetEl),
        inputValue: inputValue || undefined,
        targetRect: tRect,
        detail: `${detail} · 页面「${after.pageTitleHint || after.documentTitle || '-'}」`,
        apiSummary: apiSummaryOf(fresh),
        startedAt: stepStart,
      });
      showSpotlight(doc, tRect, `${st === 'passed' ? '完成' : '注意'}「${label}」`, `${testCase.id} // ${action.toUpperCase()}`, detail, st, true, thought, savedNote);
      await wait(300, signal);
    }

    if (!closedByModel && trace.length >= MAX_AGENT_STEPS) {
      trace.push({
        idx: trace.length + 1,
        at: nowHms(),
        label: '达到 10 步上限',
        action: 'finish',
        surfaceLabel: surfaceLabelOf(currentSurfaceId),
        status: 'warning',
        detail: 'Agent 已执行 10 步 ReAct 循环，主动收束进入终判。',
        ms: 0,
      });
    }

    const finalRead = readDoc();
    if (finalRead) { doc = finalRead.doc; win = finalRead.win; }
    const finalSnap = captureDomSnapshot(doc, win).snapshot;
    const finalTraffic = await fetchTraffic(projectId);
    onProgress({
      caseId: testCase.id,
      caseTitle: testCase.title,
      stepIdx: Math.min(MAX_AGENT_STEPS, trace.length + 1),
      totalSteps: MAX_AGENT_STEPS,
      label: '汇总跨端轨迹与真实接口返回并终判…',
      action: 'judge',
      thought: `跨端 ${new Set(trace.map((t) => t.surfaceLabel)).size} 个入口 · 上下文 ${Object.keys(runContext).length} 项`,
      status: 'running',
      detail: `${trace.length} 步操作 · 表格 ${finalSnap.tableRowCount} 行 · ${finalTraffic.length} 条真实接口`,
      mode: 'run',
    });

    const allConsoleErrors = readCapturedConsoleErrors(win, runStartedTs);
    const finalScreenshotDataUrl = await captureIframeScreenshot(doc, win);
    let judgedRes: any = {};
    try {
      judgedRes = await api<any>(`/api/projects/${projectId}/verify/cases/${testCase.id}/ai-judge`, {
        method: 'POST',
        body: {
          trace,
          domSnapshot: { ...finalSnap, consoleErrors: allConsoleErrors },
          recentTraffic: finalTraffic,
          consoleErrors: allConsoleErrors,
          stepScreenshotDataUrl: finalScreenshotDataUrl || undefined,
          runContext,
        },
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err;
      return {
        status: 'warning',
        resultNote: `AI 终判接口失败：${err?.message || err}`,
        trace,
      };
    }

    const finalStatus: VerifyCaseStatus = (judgedRes.judged?.status || judgedRes.testCase?.status || 'warning') as VerifyCaseStatus;
    const verdictSummary = judgedRes.judged?.verdictSummary || judgedRes.testCase?.resultNote || 'AI 终判完成';
    const aiThought = judgedRes.judged?.aiThought || judgedRes.testCase?.aiThought || '';
    const triage: VerifyTriage | null = judgedRes.judged?.triage || judgedRes.testCase?.triage || null;
    const diagnosis: VerifyDiagnosis | null = judgedRes.judged?.diagnosis || judgedRes.testCase?.diagnosis || null;
    const tableEl = doc.querySelector('table, tbody, [class*="table"], main') || doc.body;
    const ctxNote = Object.keys(runContext).length
      ? `上下文: ${Object.entries(runContext).slice(-4).map(([k, v]) => `${k}=${v}`).join(' · ')}`
      : '';
    showSpotlight(doc, rectOf(tableEl), `终判 · ${finalStatus === 'passed' ? '完全通过' : finalStatus === 'warning' ? '非重要阻塞' : '重大阻塞'}`, `${testCase.id} // VERDICT`, verdictSummary, finalStatus, false, aiThought, ctxNote);
    await wait(480, signal);

    const observedSurfaces = [...new Set(trace.map((t) => t.surfaceLabel).filter(Boolean))];
    return {
      status: finalStatus,
      resultNote: observedSurfaces.length > 1 ? `${verdictSummary}（跨端：${observedSurfaces.join(' → ')}）` : verdictSummary,
      aiThought,
      triage,
      diagnosis,
      trace,
      project: judgedRes.project,
    };
  } finally {
    for (const r of restoredInputs) {
      try { setNativeInputValue(r.el, r.orig); } catch {}
    }
    if (viewportChanged && onSetViewport) {
      await onSetViewport(null).catch(() => {});
    }
  }
}

/* ── Visual Step-by-Step Replay of a Saved Trace ──────────────────────────── */
export async function replayTraceOnIframe({
  iframe,
  testCase,
  singleStepIdx,
  onProgress,
  onNavigateSurface,
  signal,
}: {
  iframe: HTMLIFrameElement | null;
  testCase: VerifyTestCase;
  singleStepIdx?: number;
  onProgress: (p: TakeoverProgress) => void;
  onNavigateSurface?: (route: string) => Promise<void>;
  signal?: AbortSignal;
}) {
  const trace = testCase.trace || [];
  if (!trace.length) return;
  let doc: Document | null = null;
  let win: Window | null = null;
  try { doc = iframe?.contentDocument || null; win = iframe?.contentWindow || null; } catch { doc = null; }
  if (!doc || !win || !doc.body) return;

  const list = singleStepIdx !== undefined ? trace.filter((s) => s.idx === singleStepIdx) : trace;
  for (const step of list) {
    if (step.action === 'navigate' && step.targetRoute && singleStepIdx === undefined) {
      await navigateIframeToRoute({ iframe, targetRoute: step.targetRoute, onNavigateSurface, signal });
      try { doc = iframe?.contentDocument || doc; win = iframe?.contentWindow || win; } catch {}
    }
    let rect = step.targetRect || null;
    if (step.selector) {
      try {
        const el = doc.querySelector(step.selector);
        if (el) {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          rect = rectOf(el) || rect;
        }
      } catch {}
    }
    const badge = `REPLAY 0${step.idx} · ${step.inputValue ? `输入「${step.inputValue}」` : step.label}`;
    showSpotlight(doc, rect, badge, `REPLAY ${testCase.id} // ${step.idx}/${trace.length}`, step.detail, step.status, true, step.thought);
    onProgress({
      caseId: testCase.id,
      caseTitle: testCase.title,
      stepIdx: step.idx,
      totalSteps: trace.length,
      label: step.label,
      action: step.action,
      thought: step.thought,
      status: step.status,
      detail: step.detail,
      mode: 'replay',
    });
    if (singleStepIdx === undefined) await wait(850, signal);
  }
}

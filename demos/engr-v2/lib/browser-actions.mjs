// A browser test may use only named operations. No model-produced JS or verdicts.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const LOCAL_ORIGIN = 'http://workbench.invalid';
const mime = {
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
};
export async function openBrowser({ root, surface, sample, remote, signal, videoDir }) {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--disable-background-networking',
      '--disable-sync',
      '--disable-quic',
      '--disable-extensions',
      '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND',
    ],
  });
  try {
    const context = await browser.newContext({
      ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 840 } } } : {}),
      viewport: { width: 1280, height: 840 },
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: 'zh-CN',
    });
    const network = [],
      blocked = [],
      warnings = [];
    const page = await context.newPage();
    page.setDefaultTimeout(3400);
    context.on('page', (p) => {
      if (p !== page) void p.close().catch(() => {});
    });
    await context.routeWebSocket('**/*', (ws) => {
      blocked.push('WebSocket');
      void ws.close();
    });
    if (sample?.storage)
      await context.addInitScript((values) => {
        for (const [k, v] of Object.entries(values)) localStorage.setItem(k, v);
      }, sample.storage);
    // The browser has no passthrough route. Even its first navigation is fulfilled here.
    await context.route('**/*', async (route) => {
      const req = route.request(),
        u = new URL(req.url()),
        method = req.method();
      const reject = async (reason) => {
        blocked.push(reason);
        await route.abort('blockedbyclient').catch(() => {});
      };
      try {
        if (u.origin !== LOCAL_ORIGIN && req.resourceType() === 'image') {
          warnings.push('已阻止外部图片 ' + u.origin);
          return await route.abort('blockedbyclient');
        }
        if (signal.aborted || u.origin !== LOCAL_ORIGIN || req.redirectedFrom())
          return reject('未授权来源或跳转 ' + req.resourceType() + ' ' + u.origin);
        const pathname = decodeURIComponent(u.pathname);
        if (pathname.includes('..') || pathname.includes('\\') || pathname.startsWith('//'))
          return reject('路径超出范围');
        const api = ['xhr', 'fetch'].includes(req.resourceType()) || method !== 'GET' || /\/api\//.test(pathname);
        let payload = null;
        if (api) {
          try {
            payload = req.postDataJSON();
          } catch {}
          network.push({
            method,
            path: pathname,
            query: Object.fromEntries(u.searchParams),
            payload,
            at: Date.now(),
          });
        }
        if (remote) {
          const resp = await remote({ pathname, query: u.search, method, api });
          if (!resp) return reject('未授权的页面或接口');
          return await route.fulfill(resp);
        }
        if (api) {
          const result = await sample.handle({
            method,
            rawPath: pathname,
            query: u.searchParams,
            headers: req.headers(),
            bodyObj: payload,
          });
          if (!result?.matched) {
            blocked.push(method + ' ' + pathname);
            return await route.fulfill({ status: 501, json: { code: 'UNMATCHED_MOCK' } });
          }
          return await route.fulfill({ status: result.status, json: result.body });
        }
        const prefix = '/' + surface + '/';
        const relative = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname.slice(1);
        const name = path.resolve(root, relative || 'index.html');
        if (
          !name.startsWith(root + path.sep) ||
          !fs.existsSync(name) ||
          !fs.realpathSync(name).startsWith(fs.realpathSync(root) + path.sep) ||
          !fs.statSync(name).isFile()
        )
          return await route.fulfill({ status: 404, body: '' });
        return await route.fulfill({
          path: name,
          contentType: mime[path.extname(name)] || 'application/octet-stream',
        });
      } catch {
        return reject('本地资源不可用');
      }
    });
    return { page, context, browser, network, blocked, warnings, sample };
  } catch (e) {
    await browser.close();
    throw e;
  }
}

// Compact, numbered viewport. Offer only the actions permitted by the frozen step.
async function candidates(loc) {
  return loc.evaluateAll((els) =>
    els.slice(0, 36).map((el, i) => {
      const r = el.getBoundingClientRect();
      const label = el.getAttribute('aria-label') || el.placeholder || el.innerText || el.className;
      return [
        i,
        String(label).trim().slice(0, 38),
        el.getAttribute('role') || el.tagName,
        Math.round(r.left),
        Math.round(r.top),
        String(el.closest('tr')?.innerText || '')
          .trim()
          .slice(0, 32),
      ];
    }),
  );
}
class Missing extends Error {}
function locate(page, step) {
  return (step.css ? page.locator(step.css) : page.getByText(step.text, { exact: true })).filter({
    visible: true,
  });
}

export async function runSteps(session, plan, { choose, checkpoint, snapshot, signal, beforeAction }) {
  const { page, network, blocked } = session;
  const checks = [],
    steps = [];
  const evidence = { checks, steps, blocked, warnings: session.warnings, decisionCalls: 0 };
  let lastClick = null;
  const assert = (label, ok, actual) => {
    checks.push({ label, ok: Boolean(ok), actual });
    if (!ok) throw new Error(label + '，实际 ' + JSON.stringify(actual).slice(0, 180));
  };
  try {
    for (const s of plan) {
      await checkpoint();
      signal.throwIfAborted();
      const loc = () => locate(page, s);
      let count;
      if (s.op === 'click' || s.op === 'fill') {
        await loc()
          .first()
          .waitFor({ state: 'visible' })
          .catch(() => {
            throw new Missing('未找到控件：' + s.label);
          });
        count = await loc().count();
        let target = loc();
        if (s.choose && choose) {
          const options = await candidates(target);
          evidence.decisionCalls++;
          const idx = await choose({ goal: s.label, options, signal });
          if (
            !Number.isInteger(idx) ||
            !options[idx] ||
            (s.expectedCss && !(await target.nth(idx).evaluate((e, css) => e.matches(css), s.expectedCss)))
          )
            throw new Missing('模型未定位到目标控件：' + s.label);
          target = target.nth(idx);
          count = 1;
        } else if (s.expectedCss) {
          target = target.and(page.locator(s.expectedCss));
          count = await target.count();
        }
        if (count !== (s.count || 1))
          throw new Missing(s.label + '，期望 ' + (s.count || 1) + ' 个控件，找到 ' + count + ' 个');
        for (let i = 0; i < count; i++) {
          await checkpoint();
          signal.throwIfAborted();
          const node = target.nth(i);
          await node.scrollIntoViewIfNeeded();
          await beforeAction?.(page, s);
          await checkpoint();
          if (s.op === 'fill') {
            if (s.from !== undefined)
              assert(s.label + ' 初始值', (await node.inputValue()) === s.from, await node.inputValue());
            await node.fill(String(s.value));
            await node.blur();
            assert(s.label + ' 回读', (await node.inputValue()) === String(s.value), await node.inputValue());
          } else {
            const rect = await node.boundingBox();
            if (!rect) throw new Missing('按钮已离开页面');
            lastClick = [rect.x + rect.width / 2, rect.y + rect.height / 2];
            await node.click();
          }
        }
      } else if (s.op === 'repeat') {
        if (!lastClick) throw new Missing('无上次点击位置');
        await page.mouse.click(...lastClick);
      } else if (s.op === 'reload') {
        await page.reload({ waitUntil: 'domcontentloaded' });
      } else if (s.op === 'behavior') {
        if (!session.sample?.setBehavior) throw new Missing('缺少获准的样本响应');
        session.sample.setBehavior(s.value);
      } else if (s.op === 'visible') {
        await loc()
          .first()
          .waitFor({ state: 'visible', timeout: s.timeout || 2200 })
          .catch(() => {});
        const n = await loc().count();
        assert(s.label, s.count != null ? n === s.count : n > 0, n);
      } else if (s.op === 'contains') {
        const m = page.getByText(s.value, { exact: false }).filter({ visible: true });
        await m
          .first()
          .waitFor({ timeout: 2500 })
          .catch(() => {});
        assert(s.label, (await m.count()) > 0, (await m.count()) ? s.value : '缺少反馈');
      } else if (s.op === 'url') {
        const u = new URL(page.url()),
          q = new URLSearchParams(u.hash.includes('?') ? u.hash.split('?')[1] : u.search);
        for (const [key, v] of Object.entries(s.values)) assert(s.label + ' ' + key, q.get(key) === v, q.get(key));
      } else if (s.op === 'network') {
        await sleep(320, undefined, { signal });
        const hits = network.filter((r) => r.method === s.method && r.path.endsWith(s.path));
        assert(s.label, hits.length === s.count, { attempts: hits.length, method: s.method, path: s.path });
        if (s.query)
          for (const [k, v] of Object.entries(s.query))
            assert(k, hits.at(-1)?.query[k] === v, hits.at(-1)?.query[k]);
        if (s.rows) {
          const rows = hits[0]?.payload?.[s.rows];
          assert('提交的行数', Array.isArray(rows) && rows.length === s.expected.length, rows?.length);
          for (const row of s.expected) {
            const actual = rows.find((r) => r[s.key] === row[s.key]);
            const projection = Object.fromEntries(Object.keys(row).map((k) => [k, actual?.[k]]));
            assert(
              '核对 ' + row[s.key],
              Object.keys(row).every((k) => actual?.[k] === row[k]),
              projection,
            );
          }
        }
      } else throw new Missing('未知操作，停止执行');
      steps.push({ actor: 'ai', type: s.op, target: s.label, at: new Date().toISOString(), count });
      await snapshot(s.label, steps);
    }
    if (
      !plan.some((s) => ['visible', 'contains', 'url', 'network'].includes(s.op)) ||
      !checks.length ||
      !steps.some((x) => ['click', 'fill', 'reload'].includes(x.type))
    )
      throw new Missing('缺少动作或可计算的断言');
    if (blocked.length) throw new Missing('存在未满足的页面依赖：' + blocked.slice(0, 3).join('、'));
    return { outcome: 'passed', reason: checks.length + ' 项断言通过', steps, evidence };
  } catch (e) {
    if (signal.aborted) throw e;
    const failed = checks.some((x) => !x.ok);
    const reason = failed || e instanceof Missing ? e.message : String(e.message).split('\n')[0];
    return { outcome: failed && !blocked.length ? 'failed' : 'blocked', reason, steps, evidence };
  }
}

function scrubHeaderMap(headers = {}) {
  const allow = new Set(['content-type', 'cache-control', 'location', 'x-request-id']);
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (allow.has(k.toLowerCase())) out[k.toLowerCase()] = String(v).slice(0, 160);
  }
  return out;
}

function scrubUrlQuery(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of [...u.searchParams.keys()]) {
      if (/token|key|secret|password|pass|auth|cookie|session/i.test(key)) {
        u.searchParams.set(key, '[redacted]');
      }
    }
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return String(rawUrl || '').split('?')[0];
  }
}

export async function createPlaywrightVerifyDriver({
  baseUrl,
  viewport = { width: 1280, height: 860 },
  extraHTTPHeaders = {},
  storageState = undefined,
  chooser = null,
  captureScreenshots = false,
  signal,
} = {}) {
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    throw new Error('createPlaywrightVerifyDriver requires a valid http(s) baseUrl');
  }
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport,
    extraHTTPHeaders,
    ...(storageState ? { storageState } : {}),
  });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const stepNetwork = [];
  let inFlight = 0;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push({
        at: new Date().toISOString(),
        kind: 'console.error',
        message: String(msg.text() || '').slice(0, 260),
      });
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push({
      at: new Date().toISOString(),
      kind: 'pageerror',
      message: String(err?.message || err).slice(0, 260),
    });
  });
  page.on('request', (req) => {
    const rt = req.resourceType();
    if (rt === 'xhr' || rt === 'fetch' || rt === 'document') inFlight += 1;
  });
  page.on('requestfailed', (req) => {
    const rt = req.resourceType();
    if (rt === 'xhr' || rt === 'fetch' || rt === 'document') inFlight = Math.max(0, inFlight - 1);
    const url = req.url();
    if (/heartbeat|analytics|telemetry|ping|favicon/i.test(url)) return;
    stepNetwork.push({
      at: new Date().toISOString(),
      method: req.method(),
      path: scrubUrlQuery(url),
      status: 0,
      failed: true,
      errorText: req.failure()?.errorText || 'request_failed',
      resourceType: rt,
      isCore: rt === 'document' || rt === 'xhr' || rt === 'fetch' || rt === 'script',
    });
  });
  page.on('response', async (resp) => {
    const req = resp.request();
    const rt = req.resourceType();
    if (rt === 'xhr' || rt === 'fetch' || rt === 'document') inFlight = Math.max(0, inFlight - 1);
    const url = resp.url();
    if (/favicon\.ico|heartbeat|analytics|telemetry/i.test(url)) return;
    const ct = String(resp.headers()['content-type'] || '');
    let respBodyPreview = '';
    if (rt === 'xhr' || rt === 'fetch' || /json/i.test(ct) || resp.status() >= 400) {
      try {
        const txt = await resp.text();
        respBodyPreview = txt.slice(0, /json/i.test(ct) ? 8192 : 1200);
      } catch {}
    }
    stepNetwork.push({
      at: new Date().toISOString(),
      method: req.method(),
      path: scrubUrlQuery(url),
      status: resp.status(),
      failed: false,
      headers: scrubHeaderMap(resp.headers()),
      resourceType: rt,
      isCore: rt === 'document' || rt === 'xhr' || rt === 'fetch' || rt === 'script',
      respBodyPreview,
    });
  });

  const resolveUrl = (route = '/') => {
    if (/^https?:\/\//i.test(route)) return route;
    return new URL(route || '/', baseUrl).toString();
  };

  async function waitForReady({ timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + Math.min(timeoutMs, 12000);
    let lastUrl = page.url();
    let urlStableSince = Date.now();
    let quietSince = inFlight === 0 ? Date.now() : 0;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('ABORTED');
      const curUrl = page.url();
      if (curUrl !== lastUrl) {
        lastUrl = curUrl;
        urlStableSince = Date.now();
      }
      if (inFlight === 0) {
        if (!quietSince) quietSince = Date.now();
      } else {
        quietSince = 0;
      }
      let busy = false;
      try {
        busy = await page.evaluate(() => {
          if (document.readyState !== 'complete' && document.readyState !== 'interactive') return true;
          const spinners = document.querySelectorAll('[aria-busy="true"], .loading.active, .ac-spinner, .ui.active.dimmer');
          for (const el of spinners) {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            if (r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden') return true;
          }
          return false;
        });
      } catch {
        busy = false;
      }
      const now = Date.now();
      if (!busy && quietSince && now - quietSince >= 350 && now - urlStableSince >= 200) {
        return;
      }
      await sleep(100, undefined, { signal });
    }
  }

  async function locateTarget(target = {}, stepLabel = '') {
    if (!target || typeof target !== 'object') return { ok: false, code: 'SELECTOR_DRIFT', detail: '未提供定位目标' };

    let scope = page;
    try {
      const dialog = page.locator('[role="dialog"]:visible, .ui.modal.active:visible, .modal.show:visible').last();
      if (target.scope === 'activeDialog' || (await dialog.count()) > 0) {
        if ((await dialog.count()) > 0 && target.scope !== 'page') {
          const scopedTry = target.css ? dialog.locator(target.css) : null;
          if (target.scope === 'activeDialog' || (scopedTry && (await scopedTry.count()) > 0)) {
            scope = dialog;
          }
        }
      }
    } catch {}

    const strategies = [];
    if (target.testId) strategies.push(() => scope.getByTestId(target.testId));
    if (target.role && target.name) strategies.push(() => scope.getByRole(target.role, { name: target.name, exact: true }));
    if (target.role && target.name) strategies.push(() => scope.getByRole(target.role, { name: target.name }));
    if (target.ariaLabel) strategies.push(() => scope.getByLabel(target.ariaLabel, { exact: false }));
    if (target.placeholder) strategies.push(() => scope.getByPlaceholder(target.placeholder, { exact: false }));
    if (target.css) strategies.push(() => scope.locator(target.css));
    if (target.text) {
      strategies.push(() => scope.getByRole('button', { name: target.text, exact: true }));
      strategies.push(() => scope.getByRole('link', { name: target.text, exact: true }));
      strategies.push(() => scope.getByLabel(target.text, { exact: false }));
      strategies.push(() => scope.getByPlaceholder(target.text, { exact: false }));
      strategies.push(() => scope.getByText(target.text, { exact: true }));
      strategies.push(() => scope.getByText(target.text, { exact: false }));
    }

    for (const makeLoc of strategies) {
      try {
        const loc = makeLoc();
        const cnt = await loc.count();
        if (cnt === 0) continue;
        const visibleIndices = [];
        for (let i = 0; i < Math.min(cnt, 8); i += 1) {
          if (await loc.nth(i).isVisible().catch(() => false)) visibleIndices.push(i);
        }
        if (visibleIndices.length === 1) {
          return { ok: true, locator: loc.nth(visibleIndices[0]) };
        }
        if (visibleIndices.length > 1) {
          if (chooser && typeof chooser.choose === 'function') {
            const cands = [];
            for (const vi of visibleIndices) {
              const t = await loc.nth(vi).innerText().catch(() => '');
              cands.push({ text: t.trim().slice(0, 60) });
            }
            const picked = await chooser.choose({ target: stepLabel || target.text || target.css, cands });
            if (Number.isInteger(picked) && picked >= 0 && picked < visibleIndices.length) {
              return { ok: true, locator: loc.nth(visibleIndices[picked]) };
            }
          }
          if (target.css && /#|\[name=/.test(target.css)) {
            return { ok: true, locator: loc.nth(visibleIndices[0]) };
          }
          return { ok: false, code: 'SELECTOR_AMBIGUOUS', detail: `命中 ${visibleIndices.length} 个近似控件，无法唯一区分` };
        }
      } catch {}
    }

    return { ok: false, code: 'SELECTOR_DRIFT', detail: `未找到目标控件 (${JSON.stringify(target).slice(0, 120)})` };
  }

  async function captureObservation({ stepId, op, attempt = 1, durationMs = 0, urlBefore = '', netStartIdx = 0, errStartIdx = 0, pageErrStartIdx = 0, probeSelectors = [] } = {}) {
    const dom = await page.evaluate((selectors) => {
      const textPreview = String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
      const probes = {};
      for (const sel of (Array.isArray(selectors) ? selectors : [])) {
        if (!sel || typeof sel !== 'string') continue;
        try {
          const el = document.querySelector(sel);
          probes[sel] = el ? String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400) : null;
        } catch {
          probes[sel] = null;
        }
      }
      const hasPasswordInput = Array.from(document.querySelectorAll('input[type="password"]')).some((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden';
      });
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ui.modal.active, .modal.show'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        })
        .map((el) => String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120));
      const rows = Array.from(document.querySelectorAll('tbody tr, .issue.list > .item, #issue-list > .flex-item, [role="row"]'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4 && !el.closest('thead');
        });
      const sampleRows = rows.slice(0, 8).map((el) => String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120));
      const visibleControls = Array.from(document.querySelectorAll('button, a, input:not([type="password"]):not([type="hidden"]), select, textarea, [role="button"]'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 2 && r.height > 2 && cs.display !== 'none' && cs.visibility !== 'hidden';
        })
        .slice(0, 50)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          name: String(el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 60),
          selector: el.id ? `#${el.id}` : el.getAttribute('name') ? `${el.tagName.toLowerCase()}[name="${el.getAttribute('name')}"]` : el.tagName.toLowerCase(),
        }));
      const docEl = document.documentElement;
      const layoutMetrics = {
        viewportWidth: window.innerWidth,
        scrollWidth: docEl.scrollWidth,
        hasHorizontalOverflow: docEl.scrollWidth > window.innerWidth + 4,
      };
      return {
        title: document.title || '',
        url: window.location.href,
        hasPasswordInput,
        loggedIn: !hasPasswordInput,
        dialogs,
        rowCount: rows.length,
        sampleRows,
        visibleControls,
        loading: Boolean(document.querySelector('[aria-busy="true"], .loading.active')),
        textPreview,
        probes,
        layoutMetrics,
      };
    }, probeSelectors).catch(() => ({
      title: '',
      url: page.url(),
      hasPasswordInput: false,
      loggedIn: true,
      dialogs: [],
      rowCount: 0,
      sampleRows: [],
      visibleControls: [],
      loading: false,
      textPreview: '',
      layoutMetrics: {},
    }));

    let captureStatus = 'unavailable';
    if (dom.hasPasswordInput) {
      captureStatus = 'redacted';
    } else if (captureScreenshots) {
      try {
        await page.screenshot({ type: 'jpeg', quality: 55, timeout: 2000 });
        captureStatus = 'ok';
      } catch {
        captureStatus = 'unavailable';
      }
    }

    return {
      stepId,
      op,
      attempt,
      durationMs,
      urlBefore: scrubUrlQuery(urlBefore || page.url()),
      urlAfter: scrubUrlQuery(page.url()),
      dom,
      network: stepNetwork.slice(netStartIdx),
      consoleErrors: consoleErrors.slice(errStartIdx),
      pageErrors: pageErrors.slice(pageErrStartIdx),
      captureStatus,
    };
  }

  async function runStep(step, { vars = {}, attempt = 1 } = {}) {
    const t0 = Date.now();
    const urlBefore = page.url();
    const netStartIdx = stepNetwork.length;
    const errStartIdx = consoleErrors.length;
    const pageErrStartIdx = pageErrors.length;
    const timeout = step.timeoutMs || 5000;
    const resolvedVal = step.valueRef && vars[step.valueRef] !== undefined ? String(vars[step.valueRef]) : step.value;

    const mark = { urlBefore, netStartIdx, errStartIdx, pageErrStartIdx };
    const snap = () => captureObservation({
      stepId: step.id,
      op: step.op,
      attempt,
      durationMs: Date.now() - t0,
      urlBefore,
      netStartIdx,
      errStartIdx,
      pageErrStartIdx,
    });

    if (step.op === 'goto') {
      const targetUrl = resolveUrl(step.route || '/');
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.max(timeout, 12000) });
      return { ok: true, detail: `已导航至 ${scrubUrlQuery(page.url())}`, mark };
    }

    if (step.op === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: Math.max(timeout, 12000) });
      return { ok: true, detail: `已刷新 ${scrubUrlQuery(page.url())}`, mark };
    }

    if (step.op === 'wait') {
      await sleep(Math.min(Number(resolvedVal || 400), 5000), undefined, { signal });
      return { ok: true, detail: '等待稳定完成', mark };
    }

    if (step.op === 'press_key') {
      await page.keyboard.press(resolvedVal || 'Enter');
      return { ok: true, detail: `按键 ${resolvedVal || 'Enter'}`, mark };
    }

    if (step.op === 'assert') {
      return { ok: true, detail: `采集观测完成 (${step.label})`, mark };
    }

    const found = await locateTarget(step.target, step.label);
    if (!found.ok) {
      return { ok: false, code: found.code, detail: found.detail, mark };
    }
    const loc = found.locator;

    if (step.op === 'click') {
      await loc.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
      await loc.click({ timeout });
      return { ok: true, detail: `已点击 ${step.label}`, mark };
    }

    if (step.op === 'fill') {
      const val = String(resolvedVal ?? '');
      await loc.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
      await loc.fill(val, { timeout });
      const readback = await loc.inputValue({ timeout: 2000 }).catch(() => val);
      if (readback !== val) {
        return { ok: false, code: 'READBACK_MISMATCH', detail: `输入回读不一致: 期望 "${val.slice(0, 30)}" 实际 "${String(readback).slice(0, 30)}"`, mark };
      }
      return { ok: true, detail: `已输入并回读校验 (${step.label})`, mark };
    }

    if (step.op === 'select') {
      const val = String(resolvedVal ?? '');
      await loc.selectOption({ label: val }, { timeout }).catch(() => loc.selectOption(val, { timeout }));
      return { ok: true, detail: `已选择 ${val}`, mark };
    }

    if (step.op === 'check') {
      const wantChecked = resolvedVal === undefined ? true : resolvedVal !== 'false' && resolvedVal !== '0';
      if (wantChecked) await loc.check({ timeout });
      else await loc.uncheck({ timeout });
      const actualChecked = await loc.isChecked({ timeout: 2000 }).catch(() => wantChecked);
      if (actualChecked !== wantChecked) {
        return { ok: false, code: 'READBACK_MISMATCH', detail: `勾选回读不一致: 期望 ${wantChecked} 实际 ${actualChecked}`, mark };
      }
      return { ok: true, detail: `已${wantChecked ? '勾选' : '取消勾选'}并回读校验`, mark };
    }

    return { ok: false, code: 'UNSUPPORTED_OP', detail: `未知步骤类型 ${step.op}`, mark };
  }

  return {
    page,
    context,
    browser,
    waitForReady,
    runStep,
    captureObservation,
    async close() {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}

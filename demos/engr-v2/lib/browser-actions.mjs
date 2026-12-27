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

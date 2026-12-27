import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openBrowser, runSteps, LOCAL_ORIGIN } from './browser-actions.mjs';
import { openSample, samplePlans } from '../../engr-opus/mock-scenarios/chg-011-combo-publish.mjs';
import { resolve } from 'node:path';

const root = process.env.ENGR_TEST_FRONTEND;
async function exercise(plan, mutation) {
  const signal = new AbortController().signal,
    sample = openSample();
  const session = await openBrowser({ root: resolve(root), surface: 'admin', sample, signal });
  session.sample = sample;
  try {
    const page = session.page;
    await page.goto(LOCAL_ORIGIN + '/admin/#/pages/product/publish');
    const result = await runSteps(session, plan, {
      signal,
      checkpoint: async () => {},
      snapshot: async () => {},
      beforeAction: mutation,
    });

    return result;
  } finally {
    await session.browser.close();
  }
}
for (const item of samplePlans().filter((x) => x.plan)) {
  test('已有前端 / ' + item.title, { skip: !root }, async () => {
    const result = await exercise(item.plan);
    assert.equal(result.outcome, 'passed', result.reason);
  });
}
test('同一用例：确认按钮不响应时必须失败', { skip: !root }, async () => {
  const result = await exercise(samplePlans()[0].plan, async (page, step) => {
    if (step.text === '确认上架')
      await page
        .getByText(step.text, { exact: true })
        .evaluate((el) => el.addEventListener('click', (e) => e.stopImmediatePropagation(), true));
  });
  assert.equal(result.outcome, 'failed', result.reason);
  assert.match(result.reason, /库存/);
});
test('同一流程：回写旧积分价时必须识别错误', { skip: !root }, async () => {
  const result = await exercise(samplePlans()[1].plan, async (page, step) => {
    if (step.text === '确认上架') {
      // Simulate a stale serializer after the user has typed 12. Scope is this disposable page.
      await page.evaluate(() => {
        const send = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function (body) {
          if (typeof body === 'string' && body.includes('pointsSalePrice')) {
            const message = JSON.parse(body);
            message.items[0].pointsSalePrice = 10;
            return send.call(this, JSON.stringify(message));
          }
          return send.call(this, body);
        };
      });
    }
  });
  assert.equal(result.outcome, 'failed', result.reason);
  assert.equal(result.evidence.checks.at(-1).actual.pointsSalePrice, 10);
});
test('没有实际确认按钮时只能阻塞', { skip: !root }, async () => {
  const result = await exercise(samplePlans()[0].plan, async (page, step) => {
    if (step.op === 'fill')
      await page.getByText('确认上架', { exact: true }).evaluate((n) => (n.style.display = 'none'));
  });
  assert.equal(result.outcome, 'blocked', result.reason);
});

test('画面文字定位：通过本机 OCR 找到上架入口', { skip: !root || process.platform !== 'darwin' }, async () => {
  const { readLabels } = await import('./visual-control.mjs');
  const signal = new AbortController().signal;
  const session = await openBrowser({ root: resolve(root), surface: 'admin', sample: openSample(), signal });
  try {
    const { page } = session;
    await page.goto(LOCAL_ORIGIN + '/admin/#/pages/product/publish');
    await page.locator('.pp-group-row .pc-check').click();
    await page.getByText('上架', { exact: true }).waitFor();
    const labels = await readLabels(page, signal);
    const entry = labels.find(([name]) => name.replace(/\s/g, '') === '上架');
    assert.ok(entry, '应在真实页面识别出上架按钮');
    await page.mouse.click(entry[1] * 1280, entry[2] * 840);
    await page.getByText('确认上架', { exact: true }).waitFor();
  } finally {
    await session.browser.close();
  }
});

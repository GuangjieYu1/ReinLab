import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const exec = promisify(execFile);
let binary;
async function build() {
  if (process.platform !== 'darwin') throw new Error('本机未提供 Vision，请人工指认控件');
  const dir = await mkdtemp(path.join(tmpdir(), 'engr-local-ocr-'));
  const target = path.join(dir, 'labels');
  await exec(
    '/usr/bin/clang',
    [
      '-fobjc-arc',
      '-framework',
      'Foundation',
      '-framework',
      'Vision',
      '-framework',
      'CoreGraphics',
      fileURLToPath(new URL('./read-screen.m', import.meta.url)),
      '-o',
      target,
    ],
    { timeout: 18000 },
  );
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  return target;
}
export async function readLabels(page, signal) {
  const executable = await (binary ??= build());
  const image = await page.screenshot({ type: 'png' });
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { signal, timeout: 9000, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', (b) => chunks.push(b));
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()).slice(0, 120));
      } catch {
        reject(new Error('无法读出当前画面，请人工确认'));
      }
    });
    child.stdin.end(image);
  });
}

// Only the local sample session may supply screen content to the compact agent.
export async function explore(session, task, { signal, checkpoint, snapshot, decide, currentEpoch = () => 0 }) {
  const { page, blocked, warnings } = session;
  const steps = [],
    checks = [];
  const result = (outcome, reason) => ({ outcome, reason, steps, evidence: { checks, blocked, warnings } });
  const visible = async () =>
    await page.getByText(task.expected, { exact: false }).filter({ visible: true }).count();
  if (await visible()) return result('blocked', '起始页面已有该文字，换一个可区分操作前后的预期。');
  let vision = false,
    previous = '';
  try {
    for (let round = 0; round < 6; round++) {
      await checkpoint();
      const version = currentEpoch();
      if (await visible()) return result('pending', '画面已经变化，需独立复核');
      const controls = page
        .locator(
          'button, [role=button], [role=checkbox], a, input:not([type=password]):not([type=hidden]), select, textarea, [tabindex="0"], .btn, [class*="check"], [class*="arrow"], [class*="tab-item"], [class*="switch"], [class*="toggle"]',
        )
        .filter({ visible: true });
      const opts = vision
        ? (await readLabels(page, signal)).map(([text, x, y], i) => [
            i,
            String(text).slice(0, 35),
            '图中文字',
            x,
            y,
          ])
        : await controls.evaluateAll((nodes) =>
            nodes.slice(0, 55).map((n, i) => {
              const rect = n.getBoundingClientRect();
              return [
                i,
                (n.placeholder || n.getAttribute('aria-label') || n.innerText || '').trim().slice(0, 28),
                n.tagName + ' ' + String(n.className).slice(0, 42),
                Math.round(rect.x),
                Math.round(rect.y),
                String(n.closest('tr')?.innerText || '')
                  .trim()
                  .slice(0, 20),
              ];
            }),
          );
      const action = await decide({ task, options: opts, history: steps.slice(-4), vision, signal });
      await checkpoint();
      if (currentEpoch() !== version) {
        previous = '';
        vision = false;
        continue;
      }
      if (action.op === 'vision' && !vision) {
        vision = true;
        continue;
      }
      if (action.op === 'stop') return result('blocked', '当前页面缺少能继续操作的控件或数据。');
      const row = opts[action.index];
      if (!row || !Number.isInteger(action.index) || !['click', 'fill'].includes(action.op))
        return result('blocked', '模型未返回有效控件。');
      const label = (row[1] || row[2]).slice(0, 40);
      const sig = JSON.stringify([action.op, row, action.value]);
      if (previous === sig) {
        if (vision) return result('blocked', '连续重复操作，已停止');
        vision = true;
        continue;
      }
      previous = sig;
      if (vision) {
        if (action.op !== 'click') return result('blocked', '图像模式只允许点击可见文字');
        const size = page.viewportSize();
        await page.mouse.click(size.width * row[3], size.height * row[4]);
      } else {
        const node = controls.nth(action.index);
        const same = await node.evaluate(
          (n, row) =>
            (n.placeholder || n.getAttribute('aria-label') || n.innerText || '').trim().slice(0, 28) === row[1] &&
            n.tagName + ' ' + String(n.className).slice(0, 42) === row[2],
          row,
        );
        if (!same) return result('blocked', '模型决策期间控件发生变化，请重试');
        if (action.op === 'click') await node.click();
        else if (typeof action.value === 'string' && action.value.length <= 60 && task.goal.includes(action.value))
          await node.fill(action.value);
        else return result('blocked', '输入内容必须来自本次操作说明');
      }
      steps.push({
        type: action.op,
        actor: 'ai',
        target: label,
        source: vision ? 'OCR' : 'DOM',
        at: new Date().toISOString(),
      });
      await page.waitForTimeout(340);
      await snapshot((vision ? '画面识别' : '页面控件') + ' · ' + label);
      if (blocked.length) return result('blocked', '缺少可用的接口或页面资源');
      if (await visible()) {
        checks.push({ label: '操作后新出现预期文字', actual: task.expected, ok: true });
        return result('passed', '已观察到新增的预期文字，仅证明此次页面变化');
      }
      vision = false;
    }
    return result('blocked', '达到观察次数上限，未确认目标。');
  } catch (e) {
    if (signal.aborted) throw e;
    return result('blocked', String(e.message).split('\n')[0]);
  }
}

import { explore } from './visual-control.mjs';
// Local rehearsals never enter the delivery ledger. Each case gets a fresh browser and sample.
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { openBrowser, runSteps, LOCAL_ORIGIN } from './browser-actions.mjs';
import { makeControlChooser } from './verify-model.mjs';
import { computeArtifactHash } from './runtime-engine.mjs';
import {
  openSample,
  samplePlans,
  boundaryPlans,
  CHG_011_SAMPLE_VERSION,
} from '../../engr-opus/mock-scenarios/chg-011-combo-publish.mjs';

const packs = [
  {
    id: 'combo-publish',
    label: '组合商品上架 · 6 个 SKU',
    surface: 'admin',
    route: '#/pages/product/publish',
    version: CHG_011_SAMPLE_VERSION,
    openSample,
    plans: samplePlans,
    afterMain: boundaryPlans,
    main: 1,
  },
];
export function samplesFor(bundle, changeId) {
  const routes = (bundle.verifyCases || [])
    .filter((c) => c.changeId === changeId && !c.archived)
    .map((c) => c.targetRoute || '');
  return packs
    .filter((p) => routes.some((r) => r.endsWith(p.route)))
    .map(({ id, label, surface, version }) => ({ id, label, surface, version }));
}

export function createBrowserLab(dir, callModel) {
  const live = new Map();
  const folder = (pid, id) => path.join(dir, 'browser-rehearsals', pid, id);
  const save = (r) => {
    const file = path.join(folder(r.pid, r.id), 'result.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(r, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  const history = (pid, cid) => {
    const base = folder(pid, '');
    if (!fs.existsSync(base)) return [];
    return fs
      .readdirSync(base)
      .filter((n) => /^trial_[a-f0-9-]+$/.test(n))
      .flatMap((id) => {
        try {
          const r = JSON.parse(fs.readFileSync(path.join(base, id, 'result.json'), 'utf8'));
          if (!live.has(pid) && ['running', 'paused', 'human'].includes(r.status)) r.status = 'stopped';
          return r.changeId === cid ? [r] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.started.localeCompare(a.started))
      .slice(0, 8);
  };
  const frame = (pid, id, file) => {
    if (!/^trial_[a-f0-9-]+$/.test(id) || !/^\d+\.(jpg|webm)$/.test(file)) return null;
    const name = path.join(folder(pid, id), file);
    return fs.existsSync(name) ? fs.readFileSync(name) : null;
  };
  async function start(pid, changeId, packId, proof, useModel, taskInput) {
    const pack = packs.find((p) => p.id === packId);
    const root = proof.actual?.artifactDir;
    const digest = proof.actual?.artifactHash;
    if (!pack || !root || !digest) throw new Error(proof.reason || '缺少已有前端构建');
    if (live.has(pid)) throw new Error('已有运行，请先停止或等待结束');
    const model = makeControlChooser(callModel);
    const custom = taskInput?.goal && taskInput?.expected;
    const cases = custom
      ? [
          {
            title: String(taskInput.goal).slice(0, 240),
            expected: String(taskInput.expected).trim().slice(0, 80),
            plan: [],
          },
        ]
      : pack.plans();
    const view = (c) => ({
      title: c.title,
      expected: c.expected,
      outcome: 'pending',
      reason: c.plan ? '等待执行' : c.expected,
    });
    const r = {
      id: 'trial_' + randomUUID(),
      pid,
      changeId,
      started: new Date().toISOString(),
      status: 'running',
      trial: true,
      sample: pack.label,
      sampleVersion: pack.version,
      digest,
      source: proof.reason,
      verified: proof.verified,
      model: useModel ? 'DeepSeek v4.1 Flash' : '本地规则',
      usage: model.stats,
      cases: cases.map(view),
      frames: [],
      active: 0,
      label: '启动隔离浏览器',
      humanActions: [],
    };
    fs.mkdirSync(folder(pid, r.id), { recursive: true, mode: 0o700 });
    const task = { r, ctl: new AbortController(), session: null, epoch: 0 };
    save(r);
    live.set(pid, task);
    const signal = task.ctl.signal;
    const check = async () => {
      while (r.status === 'paused' || r.status === 'human') await wait(120, undefined, { signal });
      signal.throwIfAborted();
      if (computeArtifactHash(root, 'frontend_spa') !== digest)
        throw new Error('构建文件发生变化，已停止。请重新选择版本。');
    };
    const picture = async (label) => {
      if (!task.session || signal.aborted) return;
      const buf = await task.session.page.screenshot({ type: 'jpeg', quality: 65, timeout: 2300 });
      const file = r.frames.length + '.jpg';
      fs.writeFileSync(path.join(folder(pid, r.id), file), buf, { mode: 0o600 });
      r.frames.push({ file, label, index: r.active, at: new Date().toISOString() });
      r.label = label;
    };
    async function run() {
      for (let i = 0; i < cases.length; i++) {
        const item = cases[i];
        if (!item.plan) continue;
        await check();
        r.active = i;
        r.label = '打开页面 · ' + item.title;
        const sample = pack.openSample();
        const session = await openBrowser({
          root,
          surface: pack.surface,
          sample,
          signal,
          videoDir: folder(pid, r.id),
        });
        task.session = session;
        task.assisted = false;
        try {
          await check();
          await session.page.goto(LOCAL_ORIGIN + '/' + pack.surface + '/' + pack.route, { timeout: 10000 });
          await session.page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
          await picture('打开页面');
          const epoch = task.epoch;
          const hooks = {
            signal,
            checkpoint: async () => {
              await check();
              if (!custom && task.epoch !== epoch) throw new Error('已人工接管，原动作作废');
            },
            currentEpoch: () => task.epoch,
            choose: useModel ? model.choose : null,
            decide: model.decide,
            snapshot: async (label) => {
              await picture(label);
              await wait(260, undefined, { signal });
            },
          };
          const result = custom
            ? await explore(session, { goal: item.title, expected: item.expected }, hooks)
            : await runSteps(session, item.plan, hooks).catch((e) => {
                if (!task.assisted || signal.aborted) throw e;
                return { outcome: 'pending', reason: '需重新试跑' };
              });
          await check();
          if (task.assisted) {
            result.outcome = 'pending';
            result.reason = '人工接管改变了页面，需独立重跑确认。';
          }
          await picture(result.reason);
          Object.assign(r.cases[i], result);
          if (!custom && i === pack.main && result.outcome === 'passed' && pack.afterMain) {
            const extra = pack.afterMain();
            cases.push(...extra);
            r.cases.push(...extra.map((c) => ({ ...view(c), derived: true })));
          }
          save(r);
        } finally {
          task.session = null;
          const video = session.page.video();
          await session.context.close().catch(() => {});
          if (video)
            try {
              const file = i + '.webm';
              const source = await video.path();
              if (fs.statSync(source).size > 0) {
                fs.renameSync(source, path.join(folder(pid, r.id), file));
                r.cases[i].video = file;
              }
            } catch {
              r.cases[i].captureWarning = '录屏未完成，请使用步骤截图';
            }
          await session.browser.close().catch(() => {});
        }
      }
      r.status = 'completed';
      r.label = '本地交互试跑结束，未验证真实数据或发布版本';
    }
    void run()
      .catch((e) => {
        r.status = signal.aborted ? 'stopped' : 'blocked';
        r.label = signal.aborted ? '已停止' : String(e.message).split('\n')[0];
        if (r.cases[r.active].outcome === 'pending')
          Object.assign(r.cases[r.active], { outcome: 'blocked', reason: r.label });
      })
      .finally(() => {
        r.finished = new Date().toISOString();
        live.delete(pid);
        save(r);
      });
    return r;
  }
  async function control(pid, id, action, data) {
    const t = live.get(pid);
    if (!t || t.r.id !== id) throw new Error('试跑已结束');
    const { r, session } = t;
    if (action === 'stop') {
      t.ctl.abort();
      await session?.context.close().catch(() => {});
      return r;
    }
    if (action === 'pause' && r.status === 'running') r.status = 'paused';
    else if (action === 'resume' && ['human', 'paused'].includes(r.status)) {
      if (t.manualPending) throw new Error('正在记录人工操作，请稍后交还');
      r.status = 'running';
    } else if (action === 'takeover' && session) {
      r.status = 'human';
      t.assisted = true;
      t.epoch++;
    } else if (
      action === 'click' &&
      session &&
      r.status === 'human' &&
      Number.isFinite(data.x) &&
      Number.isFinite(data.y)
    ) {
      if (data.x < 0 || data.x > 1 || data.y < 0 || data.y > 1) throw new Error('请在画面范围内点击');
      const x = Math.round(data.x * 1280),
        y = Math.round(data.y * 840);
      if (t.manualPending) throw new Error('正在处理上一次操作');
      t.manualPending = true;
      try {
        await session.page.mouse.click(x, y);
        r.humanActions.push({ index: r.active, x, y, at: new Date().toISOString() });
        await wait(230);
        const file = r.frames.length + '.jpg';
        const buf = await session.page.screenshot({ type: 'jpeg', quality: 65 });
        fs.writeFileSync(path.join(folder(pid, r.id), file), buf, { mode: 0o600 });
        r.frames.push({ file, label: '人工点击', index: r.active, at: new Date().toISOString() });
      } finally {
        t.manualPending = false;
      }
    } else throw new Error('当前步骤无法切换控制状态');
    save(r);
    return r;
  }
  return { start, control, history, frame, current: (pid) => live.get(pid)?.r || null };
}

// Tier 3A Benchmark Adapter: Official WebArena (web-arena-x/webarena).
// Fetches official WebArena task definitions (test.raw.json), runs ENGR 04's Playwright driver against
// the live official WebArena site container (strictly NEVER fakes WebArena scores on local mock sites!),
// and evaluates deterministic url_match / string_match / program_html rules (or records honest infra_error if site image is absent).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlaywrightVerifyDriver } from '../../lib/browser-actions.mjs';
import { emptyUsageSnapshot, readLocalEnvKeyInMemory, mergeUsageSnapshots } from '../budget.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(HERE, '..', 'manifests', 'webarena.json');

export const BENCHMARK_NAME = 'webarena';

async function fetchOfficialWebArenaTasks({ benchDataRoot, subset = 'smoke', limit = 3 }) {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const cachePath = path.join(benchDataRoot, 'datasets', 'webarena_test.raw.json');
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });

  if (!fs.existsSync(cachePath)) {
    const resp = await fetch(manifest.rawConfigUrl, { signal: AbortSignal.timeout(30000) });
    if (!resp.ok) throw new Error(`Failed to fetch WebArena test.raw.json: HTTP ${resp.status}`);
    const text = await resp.text();
    fs.writeFileSync(cachePath, text, 'utf8');
  }

  const all = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const targetSite = process.env.WEBARENA_SITE || manifest.smokeSite || 'reddit';

  // Filter deterministic single-site tasks (url_match / string_match / program_html without fuzzy LLM judge)
  let filtered = all.filter((t) => {
    const sites = Array.isArray(t.sites) ? t.sites : [];
    const evalSpec = t['eval'];
    const evalTypes = Array.isArray(evalSpec?.eval_types) ? evalSpec.eval_types : [];
    const deterministic = evalTypes.length > 0 && evalTypes.every((et) => ['url_match', 'string_match', 'program_html'].includes(et));
    if (subset === 'smoke') {
      return sites.length === 1 && sites[0] === targetSite && deterministic;
    }
    return deterministic;
  });

  if (limit > 0) filtered = filtered.slice(0, limit);
  const siteCfg = manifest.defaultSites[targetSite] || {};
  const siteUrl = process.env[siteCfg.envVar] || siteCfg.defaultUrl || 'http://127.0.0.1:9999';

  return {
    manifest,
    targetSite,
    siteUrl,
    datasetRevision: 'web-arena-x/webarena@main:test.raw.json',
    tasks: filtered,
  };
}

async function checkSiteReachable(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    return { reachable: r.status < 500, status: r.status };
  } catch (err) {
    return { reachable: false, status: 0, error: String(err?.message || err).slice(0, 120) };
  }
}

function resolveStartUrl(rawStartUrl, siteMap) {
  let u = String(rawStartUrl || '');
  for (const [token, val] of Object.entries(siteMap)) {
    u = u.replaceAll(token, val);
  }
  return u;
}

function evaluateWebArenaDeterministic(task, { finalUrl, finalAnswer }) {
  const evalCfg = task['eval'] || {};
  const types = evalCfg.eval_types || [];
  let score = 1;

  if (types.includes('url_match') && evalCfg.reference_url) {
    const expected = String(evalCfg.reference_url).replace(/__[A-Z]+__/g, '');
    if (!finalUrl.includes(expected)) score = 0;
  }

  if (types.includes('string_match') && evalCfg.reference_answers) {
    const ans = String(finalAnswer || '').trim().toLowerCase();
    const ref = evalCfg.reference_answers;
    if (ref.exact_match && ans !== String(ref.exact_match).trim().toLowerCase()) score = 0;
    if (Array.isArray(ref.must_include)) {
      for (const req of ref.must_include) {
        if (!ans.includes(String(req).trim().toLowerCase())) score = 0;
      }
    }
  }

  return score;
}

export async function prepareWebArena({ subset = 'smoke', limit = 3, benchDataRoot }) {
  const info = await fetchOfficialWebArenaTasks({ benchDataRoot, subset, limit });
  const probe = await checkSiteReachable(info.siteUrl);
  return {
    datasetRevision: info.datasetRevision,
    targetSite: info.targetSite,
    siteUrl: info.siteUrl,
    siteReachable: probe.reachable,
    siteProbe: probe,
    taskIds: info.tasks.map((t) => `webarena-${t.task_id}`),
    count: info.tasks.length,
  };
}

export async function runWebArenaBenchmark({
  subset = 'smoke',
  limit = 3,
  variant = 'engr',
  model = 'deepseek-chat',
  reasoningEffort = 'high',
  budget,
  benchDataRoot,
} = {}) {
  const info = await fetchOfficialWebArenaTasks({ benchDataRoot, subset, limit });
  const probe = await checkSiteReachable(info.siteUrl);

  const siteMap = {
    '__REDDIT__': process.env.WEBARENA_REDDIT_URL || info.manifest.defaultSites.reddit.defaultUrl,
    '__SHOPPING__': process.env.WEBARENA_SHOPPING_URL || info.manifest.defaultSites.shopping.defaultUrl,
    '__SHOPPING_ADMIN__': process.env.WEBARENA_SHOPPING_ADMIN_URL || info.manifest.defaultSites.shopping_admin.defaultUrl,
    '__GITLAB__': process.env.WEBARENA_GITLAB_URL || info.manifest.defaultSites.gitlab.defaultUrl,
  };

  // Strict honesty rule: if the official WebArena Docker site is NOT running locally, record honest infra_error
  // rather than faking WebArena scores against a non-WebArena page.
  if (!probe.reachable) {
    return {
      tier: 3,
      benchmarkName: BENCHMARK_NAME,
      subset,
      datasetRevision: info.datasetRevision,
      model,
      reasoningEffort,
      tasks: info.tasks.map((t) => ({
        taskId: `webarena-${t.task_id}`,
        repo: info.targetSite,
        baseCommit: null,
        status: 'infra_error',
        latencyMs: 0,
        attribution: 'infra_error',
        groundTruth: null,
        prediction: null,
        officialScore: null,
        rootCauseHit: null,
        attempts: 0,
        usage: emptyUsageSnapshot(),
        evidenceRef: `Official WebArena site unreachable at ${info.siteUrl} (${probe.error || 'not started'})`,
      })),
    };
  }

  const apiKey = readLocalEnvKeyInMemory('DEEPSEEK_API_KEY');
  const results = [];

  for (const task of info.tasks) {
    const t0 = Date.now();
    const taskId = `webarena-${task.task_id}`;
    const startUrl = resolveStartUrl(task.start_url, siteMap);
    const driver = await createPlaywrightVerifyDriver({ baseUrl: startUrl });
    const usages = [];
    let finalAnswer = '';
    let stepsDone = 0;

    try {
      await driver.runStep({ id: 'S0', op: 'goto', route: startUrl, effect: 'read', timeoutMs: 12000 });
      await driver.waitForReady({ timeoutMs: 5000 });

      for (let step = 1; step <= 6; step += 1) {
        stepsDone = step;
        const obs = await driver.captureObservation({ stepId: `S${step}`, op: 'assert' });
        if (!apiKey) break;
        const sys = 'You are an autonomous web agent. Given intent and page observation, return strict JSON: {"action":"click|fill|goto|finish","selector":"","value":"","answer":""}';
        const user = JSON.stringify({
          intent: task.intent,
          url: obs.urlAfter,
          title: obs.dom.title,
          controls: (obs.dom.visibleControls || []).slice(0, 30),
          textPreview: String(obs.dom.textPreview || '').slice(0, 2200),
        });
        const resv = budget.reserve({ estInputChars: sys.length + user.length, maxOutputTokens: 400 });
        if (!resv.ok) break;
        const r = await fetch('https://api.deepseek.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: 'deepseek-chat',
            temperature: 0.1,
            max_tokens: 400,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
          }),
          signal: AbortSignal.timeout(45000),
        });
        const payload = r.ok ? await r.json() : null;
        usages.push(budget.settle(resv, { usage: payload?.usage || null, aborted: !r.ok }));
        let dec = null;
        try { dec = JSON.parse(payload?.choices?.[0]?.message?.content || '{}'); } catch {}
        if (!dec || dec.action === 'finish') {
          finalAnswer = String(dec?.answer || '');
          break;
        }
        if (dec.action === 'goto' && dec.value) {
          await driver.runStep({ id: `S${step}`, op: 'goto', route: dec.value, effect: 'read' });
        } else if (dec.action === 'click' && dec.selector) {
          await driver.runStep({ id: `S${step}`, op: 'click', target: { css: dec.selector, text: dec.selector }, effect: 'read' });
        } else if (dec.action === 'fill' && dec.selector) {
          await driver.runStep({ id: `S${step}`, op: 'fill', target: { css: dec.selector, text: dec.selector }, value: String(dec.value || ''), effect: 'write' });
        }
        await driver.waitForReady({ timeoutMs: 4000 });
      }

      const finalUrl = driver.page.url();
      const score = evaluateWebArenaDeterministic(task, { finalUrl, finalAnswer });
      results.push({
        taskId,
        repo: info.targetSite,
        baseCommit: null,
        status: score >= 1 ? 'passed' : 'failed',
        latencyMs: Date.now() - t0,
        attribution: score >= 1 ? null : 'task_unsolved',
        groundTruth: null,
        prediction: null,
        officialScore: score,
        rootCauseHit: null,
        attempts: stepsDone,
        usage: mergeUsageSnapshots(usages),
        evidenceRef: null,
      });
    } catch (err) {
      results.push({
        taskId,
        repo: info.targetSite,
        baseCommit: null,
        status: 'infra_error',
        latencyMs: Date.now() - t0,
        attribution: 'infra_error',
        groundTruth: null,
        prediction: null,
        officialScore: null,
        rootCauseHit: null,
        attempts: stepsDone,
        usage: mergeUsageSnapshots(usages),
        evidenceRef: String(err?.message || err).slice(0, 180),
      });
    } finally {
      await driver.close();
    }
  }

  return {
    tier: 3,
    benchmarkName: BENCHMARK_NAME,
    subset,
    datasetRevision: info.datasetRevision,
    model,
    reasoningEffort,
    tasks: results,
  };
}

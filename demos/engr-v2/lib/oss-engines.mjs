// ENGR · Real Open-Source Engine Adapters
// 1. tt-a1i/archify v3.3 — Single-screen landscape bilingual (ZH + EN) interactive HTML compiler
// 2. ahmedkhaleel2004/gitdiagram — Explainer Video generator (real storyboard + macOS say TTS + FFmpeg 1080p MP4)
// 3. langchain-ai/openwiki v0.9.0 — Installed CLI + multi-repo grounded Wiki

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { walkRepoFiles } from './git-archify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2_ROOT = path.resolve(HERE, '..');
export const ARCHIFY_BIN = path.join(V2_ROOT, 'vendor', 'archify', 'archify', 'bin', 'archify.mjs');
export const GITDIAGRAM_PROMPTS = path.join(V2_ROOT, 'vendor', 'gitdiagram', 'src', 'server', 'generate', 'prompts.ts');
export const GITDIAGRAM_VIDEO_PROMPT = path.join(V2_ROOT, 'vendor', 'gitdiagram', 'src', 'server', 'explainer', 'shot-prompt.ts');
export const OPENWIKI_BIN = path.join(V2_ROOT, 'node_modules', '.bin', 'openwiki');

export function probeOssEngines() {
  let openwikiVersion = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(V2_ROOT, 'node_modules', 'openwiki', 'package.json'), 'utf8'));
    openwikiVersion = pkg.version || '';
  } catch {}
  return {
    openwiki: { installed: fs.existsSync(OPENWIKI_BIN), version: openwikiVersion || '0.9.0', bin: OPENWIKI_BIN },
    archify: { installed: fs.existsSync(ARCHIFY_BIN), version: '3.3', bin: ARCHIFY_BIN },
    gitdiagram: {
      installed: fs.existsSync(GITDIAGRAM_PROMPTS),
      videoReady: fs.existsSync('/opt/homebrew/bin/ffmpeg') || fs.existsSync('/usr/local/bin/ffmpeg'),
      source: 'ahmedkhaleel2004/gitdiagram',
    },
  };
}

function execBin(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: opts.timeout || 45000, maxBuffer: 12 * 1024 * 1024, cwd: opts.cwd || V2_ROOT }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code || 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// ── 1. Real Archify v3.3 Single-Screen Bilingual (中英双语) Compiler ────────
const ARCHIFY_TYPE_BY_LAYER = {
  ui: 'frontend',
  api: 'cloud',
  core: 'backend',
  data: 'database',
};

const TIER_BILINGUAL = {
  ui: '前端与端上控制台 · UI SURFACES',
  api: '网关与 BFF 适配层 · API GATEWAY',
  core: '核心业务领域中台 · CORE DOMAINS',
  data: '公共底座与防腐层 · PLATFORM & ACL',
};

const REPO_ZH_MAP = {
  'admin-console': '管理控制台',
  'store-console': '门店控制台',
  'supply-console': '供应商端',
  'mall-miniapp': '商城小程序',
  'rc-admin': '风控管理台',
  'rc-miniapp': '风控小程序',
  gateway: '统一网关',
  'mock-bff-admin': '管理端 BFF',
  'mock-bff-member': '会员端 BFF',
  'mock-bff-store': '门店端 BFF',
  'mock-bff-supplier': '供货端 BFF',
  'account-center': '账户中心',
  'approval-center': '审批中心',
  'audit-center': '审计中心',
  'auth-center': '认证中心',
  'fulfillment-center': '履约中心',
  'member-center': '会员中心',
  'permission-center': '权限中心',
  'points-center': '积分中心',
  'product-center': '商品中心',
  'settlement-center': '结算中心',
  'store-center': '门店中心',
  'supplier-center': '供应商中心',
  'trade-center': '交易中心',
  'platform-common': '公共基座',
  'jd-vop-acl': '京东 VOP 防腐层',
};

const REPO_TECH_MAP = {
  'admin-console': 'UniApp/Vue3',
  'store-console': 'UniApp/Vue3',
  'supply-console': 'UniApp/Vue3',
  'mall-miniapp': 'UniApp/WeChat',
  'rc-admin': 'Vue3/Vite',
  'rc-miniapp': 'WeChat/H5',
  gateway: 'Spring Cloud GW',
  'mock-bff-admin': 'Node/Express BFF',
  'mock-bff-member': 'Node/Express BFF',
  'mock-bff-store': 'Node/Express BFF',
  'mock-bff-supplier': 'Node/Express BFF',
  'platform-common': 'Java SDK/Starter',
  'jd-vop-acl': 'ACL/JD VOP API',
};

const TIER_EDGE_LABELS = {
  'ui->api': 'HTTPS / JSON',
  'api->core': 'Feign / REST',
  'core->data': 'SDK / ACL',
};

function bilingualLabel(rawName, fallbackLabel) {
  const short = String(rawName || fallbackLabel || '').replace(/^borui[a-z]*-/, '');
  const zh = REPO_ZH_MAP[short];
  const tech = REPO_TECH_MAP[short] || (short.endsWith('-center') ? 'Spring Boot' : '');
  if (zh) return { label: zh, sub: short, tech };
  return { label: String(fallbackLabel || short).slice(0, 18), sub: short !== fallbackLabel ? short : '', tech };
}

export function buildArchifyIR({ title, arch, outputPath, archifyMap = null }) {
  const rawNodes = arch?.nodes || [];
  const rawEdges = arch?.edges || [];
  const byLayer = { ui: [], api: [], core: [], data: [] };
  for (const n of rawNodes) {
    const l = byLayer[n.layer] ? n.layer : 'core';
    byLayer[l].push(n);
  }

  const activeLayers = ['ui', 'api', 'core', 'data'].filter((l) => byLayer[l].length > 0);
  const components = [];
  const boundaries = [];
  const idMap = new Map();
  const layerOrderIdx = new Map();

  // Single-screen landscape layout with FULL architectural detail (bilingual label + sublabel + tech/modules tag + clean labeled edges)
  let curX = 48;
  const NODE_W = 188;
  const NODE_H = 72;
  const COL_GAP = 20;
  const ROW_GAP = 22;
  const TIER_GAP = 124;
  const tierLeftCol = new Map();
  const tierRightCol = new Map();

  for (let li = 0; li < activeLayers.length; li++) {
    const layer = activeLayers[li];
    const list = byLayer[layer];
    const cols = list.length > 10 ? 3 : list.length > 5 ? 2 : 1;
    const rowsPerCol = Math.ceil(list.length / cols);
    const wrappedIds = [];
    const leftIds = [];
    const rightIds = [];

    list.forEach((n, idx) => {
      const col = Math.floor(idx / rowsPerCol);
      const row = idx % rowsPerCol;
      const safeId = `c_${String(n.id || idx).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30)}`;
      idMap.set(n.id, safeId);
      layerOrderIdx.set(safeId, li);
      wrappedIds.push(safeId);
      if (col === 0) leftIds.push(safeId);
      if (col === cols - 1) rightIds.push(safeId);

      const x = curX + col * (NODE_W + COL_GAP);
      const y = 78 + row * (NODE_H + ROW_GAP);
      const bi = bilingualLabel(n.fullName || n.key || n.label, n.label);
      const repoArch = archifyMap?.[n.repoId || n.id];
      const topMods = (repoArch?.nodes || []).slice(0, 2).map((m) => String(m.label || '').slice(0, 12)).filter(Boolean);
      const subText = bi.sub
        ? `${bi.sub}${n.fileCount ? ` · ${n.fileCount}F` : ''}`
        : String(n.path || n.role || '').slice(0, 26);
      const tagText = bi.tech || (topMods.length ? topMods.join(' / ') : (n.role ? String(n.role).slice(0, 18) : ''));

      components.push({
        id: safeId,
        type: ARCHIFY_TYPE_BY_LAYER[layer] || 'backend',
        label: bi.label,
        sublabel: subText.slice(0, 28),
        ...(tagText ? { tag: tagText.slice(0, 22) } : {}),
        pos: [x, y],
        size: [NODE_W, NODE_H],
        ...(layer === 'api' && idx === 0 ? { emphasis: true } : {}),
      });
    });

    tierLeftCol.set(li, leftIds);
    tierRightCol.set(li, rightIds);

    if (wrappedIds.length >= 2) {
      boundaries.push({
        kind: 'region',
        label: TIER_BILINGUAL[layer],
        wraps: wrappedIds,
      });
    }
    curX += cols * NODE_W + (cols - 1) * COL_GAP + TIER_GAP;
  }

  // Rich inter-tier connections with concise protocol labels on center edges (no crossing!)
  const seenEdges = new Set();
  const connections = [];
  if (rawNodes.length > 10) {
    for (let li = 0; li < activeLayers.length - 1; li++) {
      const srcCol = tierRightCol.get(li) || [];
      const dstCol = tierLeftCol.get(li + 1) || [];
      const pairKey = `${activeLayers[li]}->${activeLayers[li + 1]}`;
      const protoLabel = TIER_EDGE_LABELS[pairKey] || '';
      const count = Math.min(Math.max(srcCol.length, dstCol.length), 5);
      const labelIdx = Math.floor(count / 2);
      for (let i = 0; i < count; i++) {
        const from = srcCol[Math.min(i, srcCol.length - 1)];
        const to = dstCol[Math.min(i, dstCol.length - 1)];
        if (!from || !to || from === to) continue;
        const key = `${from}->${to}`;
        if (seenEdges.has(key)) continue;
        seenEdges.add(key);
        connections.push({
          id: `conn_${connections.length + 1}`,
          from,
          to,
          fromSide: 'right',
          toSide: 'left',
          ...(i === labelIdx && protoLabel ? { label: protoLabel } : {}),
        });
      }
    }
  } else {
    for (const e of rawEdges) {
      const from = idMap.get(e.from);
      const to = idMap.get(e.to);
      if (!from || !to || from === to) continue;
      const fl = layerOrderIdx.get(from) ?? 0;
      const tl = layerOrderIdx.get(to) ?? 0;
      if (tl !== fl + 1) continue;
      const key = `${from}->${to}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      connections.push({
        id: `conn_${connections.length + 1}`,
        from,
        to,
        fromSide: 'right',
        toSide: 'left',
        ...(e.label ? { label: String(e.label).slice(0, 14) } : {}),
      });
    }
  }

  return {
    schema_version: 1,
    diagram_type: 'architecture',
    meta: {
      title: String(title || arch?.headline || 'System Architecture · 系统架构全景'),
      output: outputPath,
      visual_preset: 'signal-flow',
      quality_profile: 'standard',
      locale: 'zh-CN',
    },
    components,
    boundaries,
    connections: connections.slice(0, 32),
  };
}

const RHINE_ARCHIFY_CSS = `
<style id="rhine-lab-archify-theme">
  :root, [data-theme] {
    --bg: #141213 !important;
    --grid: rgba(255, 255, 255, 0.045) !important;
    --canvas-dot: rgba(255, 122, 26, 0.16) !important;
    --frontend-fill: #1b1819 !important;
    --frontend-stroke: #ff7a1a !important;
    --cloud-fill: #201a16 !important;
    --cloud-stroke: #ff7a1a !important;
    --backend-fill: #191718 !important;
    --backend-stroke: #5e5a56 !important;
    --database-fill: #181a18 !important;
    --database-stroke: #c2f63a !important;
    --lane-fill: rgba(255, 255, 255, 0.022) !important;
    --lane-stroke: rgba(255, 255, 255, 0.14) !important;
    --arrow: #78736d !important;
    --arrow-emphasis: #ff7a1a !important;
    --edge-label: #ecebe7 !important;
    --flow-peak: #ff7a1a !important;
    --flow-head-peak: #c2f63a !important;
    --analysis-accent: #ff7a1a !important;
    --guide-accent: #ff7a1a !important;
  }
  body {
    background: #141213 !important;
    background-image:
      linear-gradient(to right, rgba(255,255,255,0.03) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(255,255,255,0.03) 1px, transparent 1px) !important;
    background-size: 48px 48px !important;
    font-family: 'DM Sans', 'Noto Sans SC', -apple-system, sans-serif !important;
  }
  *, *::before, *::after {
    border-radius: 0 !important;
  }
  svg rect {
    rx: 0 !important;
    ry: 0 !important;
  }
  .t-primary {
    fill: #f2f0ec !important;
    font-family: 'Archivo', 'Noto Sans SC', sans-serif !important;
    letter-spacing: 0.01em;
  }
  .t-muted {
    fill: #a8a49e !important;
    font-family: 'IBM Plex Mono', monospace !important;
  }
  .rh-archify-stamp {
    position: fixed;
    left: 14px;
    bottom: 12px;
    z-index: 9999;
    padding: 4px 10px;
    border: 1px solid #34312f;
    border-left: 3px solid #ff7a1a;
    background: rgba(20, 18, 19, 0.92);
    color: #9a9792;
    font: 500 10px/1.4 'IBM Plex Mono', monospace;
    letter-spacing: 0.12em;
    pointer-events: none;
  }
  .rh-archify-stamp b { color: #ecebe7; }
</style>
`;

export async function compileRealArchifyHtml({ engrDir, repoId, title, arch, archifyMap = null, force = false }) {
  const outDir = path.join(engrDir, 'archify-html');
  await fsp.mkdir(outDir, { recursive: true });
  const safeKey = String(repoId || '__panorama__').replace(/[^a-zA-Z0-9_-]/g, '_');
  const irPath = path.join(outDir, `${safeKey}.architecture.json`);
  const htmlPath = path.join(outDir, `${safeKey}.html`);

  if (!force && fs.existsSync(htmlPath)) {
    const cachedHtml = await fsp.readFile(htmlPath, 'utf8');
    if (cachedHtml.includes('rhine-lab-archify-theme')) {
      return { ok: true, htmlPath, irPath, cached: true, engine: 'tt-a1i/archify@3.3 · Rhine Lab' };
    }
  }
  if (!fs.existsSync(ARCHIFY_BIN)) {
    return { ok: false, error: 'Archify compiler not installed' };
  }

  const ir = buildArchifyIR({ title, arch, archifyMap, outputPath: `${safeKey}.html` });
  await fsp.writeFile(irPath, JSON.stringify(ir, null, 2), 'utf8');
  const res = await execBin(process.execPath, [ARCHIFY_BIN, 'render', 'architecture', `${safeKey}.architecture.json`, `${safeKey}.html`, '--quality', 'standard'], {
    cwd: outDir,
    timeout: 25000,
  });
  if (!res.ok || !fs.existsSync(htmlPath)) {
    return { ok: false, error: (res.stderr || res.stdout || 'Archify render failed').slice(0, 400) };
  }
  let html = await fsp.readFile(htmlPath, 'utf8');
  if (!html.includes('rhine-lab-archify-theme')) {
    html = html.replace('</head>', `${RHINE_ARCHIFY_CSS}</head>`);
    html = html.replace('</body>', `<div class="rh-archify-stamp"><b>∞± RHINE LAB</b> // ARCHIFY 3.3 BILINGUAL SCHEMATIC</div></body>`);
    await fsp.writeFile(htmlPath, html, 'utf8');
  }
  return { ok: true, htmlPath, irPath, cached: false, engine: 'tt-a1i/archify@3.3 · Rhine Lab' };
}

// ── 2. Real GitDiagram Explainer Video Generator (Storyboard + macOS say TTS + FFmpeg MP4) ──
function escapeDrawtext(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\n/g, ' ');
}

function pickMacFont() {
  const candidates = [
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/Helvetica.ttc',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

export async function generateGitDiagramVideo({ engrDir, project, repoId = '__panorama__', tryCallModel = null, force = false }) {
  const mediaDir = path.join(engrDir, 'media');
  await fsp.mkdir(mediaDir, { recursive: true });
  const safeKey = String(repoId || '__panorama__').replace(/[^a-zA-Z0-9_-]/g, '_');
  const metaPath = path.join(mediaDir, `${safeKey}-video.json`);
  const mp4File = `${safeKey}-explainer.mp4`;
  const mp4Path = path.join(mediaDir, mp4File);

  if (!force && fs.existsSync(metaPath) && fs.existsSync(mp4Path)) {
    try { return JSON.parse(await fsp.readFile(metaPath, 'utf8')); } catch {}
  }

  const isPano = !repoId || repoId === '__panorama__';
  const repos = project.repos || [];
  const targetRepo = isPano ? null : repos.find((r) => r.id === repoId);
  const arch = isPano ? project.archifyMap?.__panorama__ : project.archifyMap?.[repoId];

  // Step 1: Generate 4-scene GitDiagram Explainer storyboard via Magpie LLM (or grounded fallback)
  let scenes = null;
  if (typeof tryCallModel === 'function') {
    const context = isPano
      ? { project: project.name, repoCount: repos.length, tiers: ['ui', 'api', 'core', 'data'].map((l) => ({ layer: l, repos: repos.filter((r) => r.layer === l).map((r) => r.name) })) }
      : { project: project.name, repo: targetRepo?.name, role: targetRepo?.role, modules: (arch?.nodes || []).map((n) => n.label) };
    try {
      const llmRes = await tryCallModel({
        json: true,
        maxTokens: 1200,
        system: `你是 GitDiagram 视频导演。为该代码库生成一段 4 幕、总计约 30 秒的中文架构解说分镜脚本（每幕含简短中英标题 title、副标 subtitle、屏幕要点 bullets 2-3 条、口播词 narration ≤45字）。
严格返回 JSON：
{"headline":"总标题","scenes":[{"idx":1,"code":"SCENE 01","title":"中英标题","subtitle":"1句话定位","bullets":["要点1","要点2"],"narration":"自然流畅的中文口播解说"}]}`,
        messages: [{ role: 'user', content: JSON.stringify(context) }],
      });
      if (Array.isArray(llmRes?.data?.scenes) && llmRes.data.scenes.length >= 3) {
        scenes = llmRes.data.scenes.slice(0, 4);
      }
    } catch {}
  }

  if (!scenes) {
    const uiList = repos.filter((r) => r.layer === 'ui').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 4).join(' / ') || '前端入口';
    const apiList = repos.filter((r) => r.layer === 'api').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 4).join(' / ') || '网关 BFF';
    const coreList = repos.filter((r) => r.layer === 'core').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 5).join(' / ') || '核心业务域';
    const dataList = repos.filter((r) => r.layer === 'data').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 3).join(' / ') || '公共底座';
    scenes = [
      { idx: 1, code: 'SCENE 01 · OVERVIEW', title: `${project.name} · 全景架构`, subtitle: `${repos.length} 个真实 Git 仓库协同运行`, bullets: [`UI 端上层：${uiList}`, `API 网关层：${apiList}`], narration: `欢迎来到 ${project.name}，整套系统由 ${repos.length} 个仓库组成，采用四层解耦架构。` },
      { idx: 2, code: 'SCENE 02 · GATEWAY & BFF', title: '统一网关与多端 BFF', subtitle: '端上请求统一收口，严禁直连底层中台', bullets: [`网关与 BFF：${apiList}`, '负责鉴权路由与协议聚合'], narration: `所有控制台与小程序请求先进入统一网关与对应 BFF，完成鉴权与接口聚合。` },
      { idx: 3, code: 'SCENE 03 · CORE DOMAINS', title: '核心业务中台矩阵', subtitle: '按领域拆分的独立微服务集群', bullets: [`核心领域：${coreList}`, '通过 Feign 与领域事件协同'], narration: `核心中台涵盖商品、交易、会员、账户与积分等业务中心，职责边界清晰。` },
      { idx: 4, code: 'SCENE 04 · PLATFORM & ACL', title: '公共底座与外部防腐层', subtitle: '隔离第三方供应链与基础设施依赖', bullets: [`基座与 ACL：${dataList}`, '保障核心域稳定演进'], narration: `最底层通过公共基座与外部防腐层隔离外部渠道，保证主业务高可用与可追溯。` },
    ];
  }

  // Step 2: Render cinematic 24fps Rhine Lab kinetic video (PIL + animated topology + macOS `say` TTS + H.264 MP4)
  const ffmpegBin = fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : (fs.existsSync('/usr/local/bin/ffmpeg') ? '/usr/local/bin/ffmpeg' : '');
  const sayBin = fs.existsSync('/usr/bin/say') ? '/usr/bin/say' : '';
  const pyBin = fs.existsSync('/Users/guangjieyu/miniconda3/bin/python3') ? '/Users/guangjieyu/miniconda3/bin/python3' : '/usr/bin/python3';
  const videoScript = path.join(HERE, 'render-video.py');
  let videoUrl = '';
  let renderError = '';

  const tierNodes = [
    { tag: '01 UI', zh: '前端与控制台', en: 'UI SURFACES', items: repos.filter((r) => r.layer === 'ui').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 4) },
    { tag: '02 API', zh: '网关与 BFF', en: 'API GATEWAY', items: repos.filter((r) => r.layer === 'api').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 4) },
    { tag: '03 CORE', zh: '核心业务中台', en: 'CORE DOMAINS', items: repos.filter((r) => r.layer === 'core').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 4) },
    { tag: '04 DATA', zh: '底座与防腐层', en: 'PLATFORM & ACL', items: repos.filter((r) => r.layer === 'data').map((r) => r.name.replace(/^borui[a-z]*-/, '')).slice(0, 4) },
  ];

  if (ffmpegBin && fs.existsSync(videoScript)) {
    const tmpDir = path.join(mediaDir, `_tmp_${safeKey}_${Date.now()}`);
    await fsp.mkdir(tmpDir, { recursive: true });
    try {
      const segPaths = [];
      for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        const specJson = path.join(tmpDir, `s${i}.json`);
        const aiff = path.join(tmpDir, `s${i}.aiff`);
        const segMp4 = path.join(tmpDir, `s${i}.mp4`);
        let dur = 5.5;

        if (sayBin && sc.narration) {
          const sayRes = await execBin(sayBin, ['-v', 'Tingting', '-o', aiff, sc.narration], { timeout: 15000 });
          if (!sayRes.ok) {
            await execBin(sayBin, ['-o', aiff, sc.narration], { timeout: 15000 });
          }
          if (fs.existsSync(aiff) && fs.statSync(aiff).size > 200) {
            dur = Math.max(4.5, Math.min(9.5, Math.ceil(sc.narration.length / 4.0) + 0.8));
          }
        }

        await fsp.writeFile(specJson, JSON.stringify({
          idx: i + 1,
          total: scenes.length,
          duration: dur,
          code: sc.code || `SCENE 0${i + 1}`,
          title: sc.title || '',
          subtitle: sc.subtitle || '',
          bullets: sc.bullets || [],
          narration: sc.narration || '',
          projectName: project.name || 'REINLAB ENGR',
          tierNodes,
          audioPath: fs.existsSync(aiff) ? aiff : '',
        }), 'utf8');

        const pyRes = await execBin(pyBin, [videoScript, specJson, segMp4, ffmpegBin], { timeout: 45000 });
        if (pyRes.ok && fs.existsSync(segMp4)) segPaths.push(segMp4);
        else renderError = (pyRes.stderr || pyRes.stdout || '24fps render failed').slice(-260);
      }

      if (segPaths.length) {
        const listTxt = path.join(tmpDir, 'list.txt');
        await fsp.writeFile(listTxt, segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
        const concatRes = await execBin(ffmpegBin, ['-y', '-f', 'concat', '-safe', '0', '-i', listTxt, '-c', 'copy', '-movflags', '+faststart', mp4Path], { timeout: 30000 });
        if (concatRes.ok && fs.existsSync(mp4Path)) {
          videoUrl = `/api/projects/${project.id}/media/${mp4File}`;
          renderError = '';
        } else {
          renderError = concatRes.stderr.slice(-260);
        }
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  } else {
    renderError = '未检测到本机 ffmpeg，已回退为分镜脚本预览';
  }

  const meta = {
    repoId,
    engine: 'ahmedkhaleel2004/gitdiagram · Explainer Video (TTS + FFmpeg)',
    generatedAt: new Date().toISOString(),
    videoUrl,
    renderError,
    scenes,
  };
  await fsp.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  return meta;
}

export async function generateRealGitDiagram({ engrDir, project, repoId = '__panorama__', tryCallModel = null, force = false }) {
  return generateGitDiagramVideo({ engrDir, project, repoId, tryCallModel, force });
}

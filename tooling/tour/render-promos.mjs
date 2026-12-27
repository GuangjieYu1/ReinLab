#!/usr/bin/env node
/**
 * ReinLab 60.000 FPS Remotion Short-Form Promo Producer (Hero90 + Sizzle40 × ZH/EN/JA)
 *
 * Layered 60fps Remotion + Crisp Vector Overlay Architecture:
 *   1. Renders language-neutral 60fps UI footage + 2.5D camera moves + CRTV 1:1 seam + RSCH/ENGR splits
 *      ONCE per tier natively in Remotion (`renderLayer: "video-only"`),
 *   2. Renders language-authentic Act 08 Open-Jaw tails (`zh`/`en`/`ja`) natively in Remotion,
 *   3. Reuses any existing Remotion alpha `.mov` OR renders razor-sharp 1920x1080 transparent Chromium
 *      overlay plates (exact Rhine Lab Swiss chrome, kinetic hits, 5-lab rail, 1:1 badges, Q11 subtitles)
 *      driven directly from `promo-remotion/src/planData.ts` (~3s/lang vs 9m/lang ProRes!),
 *   4. Composites + muxes bit-exact `-14.00 LUFS` 48kHz stereo broadcast audio (`-c:a copy`) into
 *      final H.264 High Profile 60.000 FPS CFR 1920x1080 BT.709 `yuv420p` `+faststart` MP4s!
 *
 * Run:
 *   npx tsx tooling/tour/render-promos.mjs [--tiers sizzle40,hero90] [--langs zh,en,ja]
 */

import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const REMOTION_DIR = path.join(ROOT, 'tooling/tour/promo-remotion');
const RAW_DIR = path.join(ROOT, 'out/promo/raw');
const AUDIO_DIR = path.join(ROOT, 'out/promo/audio');
const OUT_DIR = path.join(ROOT, 'out/promo');
const BROWSER = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const LAB_META = [
  { num: '01', code: 'RSCH', zh: '研究', en: 'RESEARCH', ja: '研究' },
  { num: '02', code: 'CURR', zh: '课程', en: 'CURRICULUM', ja: '課程' },
  { num: '03', code: 'CRTV', zh: '创作', en: 'CREATIVE', ja: '創作' },
  { num: '04', code: 'EXPL', zh: '探索', en: 'EXPLORATION', ja: '探索' },
  { num: '05', code: 'ENGR', zh: '工程', en: 'ENGINEERING', ja: '工学' },
];

function loadPlansFromTs() {
  const src = fs.readFileSync(path.join(REMOTION_DIR, 'src/planData.ts'), 'utf8');
  const hMatch = src.match(/export const HERO90_PLAN[^=]*=\s*(\{[\s\S]*?\n\});/);
  const sMatch = src.match(/export const SIZZLE40_PLAN[^=]*=\s*(\{[\s\S]*?\n\});/);
  if (!hMatch || !sMatch) throw new Error('Failed to parse HERO90_PLAN / SIZZLE40_PLAN from planData.ts');
  return { HERO90_PLAN: JSON.parse(hMatch[1]), SIZZLE40_PLAN: JSON.parse(sMatch[1]) };
}

const { HERO90_PLAN, SIZZLE40_PLAN } = loadPlansFromTs();

const TIER_SPECS = {
  sizzle40: {
    compId: 'ReinLabSizzle40',
    tag: '40s',
    tierLabel: '40S SIZZLE CUT',
    isSizzle: true,
    plan: SIZZLE40_PLAN,
    durationSec: 40.0,
    totalFrames: 2400,
    act8StartFrame: 1993, // 33.214s * 60
  },
  hero90: {
    compId: 'ReinLabHero90',
    tag: '90s',
    tierLabel: '90S LAUNCH FILM',
    isSizzle: false,
    plan: HERO90_PLAN,
    durationSec: 90.0,
    totalFrames: 5400,
    act8StartFrame: 4950, // 82.500s * 60
  },
};

function parseArgs(argv) {
  const opts = {
    tiers: ['sizzle40', 'hero90'],
    langs: ['zh', 'en', 'ja'],
    concurrency: 8,
    skipExisting: true,
    crf: 17,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--tiers') opts.tiers = argv[++i].split(',').map((s) => s.trim());
    else if (k === '--langs') opts.langs = argv[++i].split(',').map((s) => s.trim());
    else if (k === '--concurrency') opts.concurrency = Number(argv[++i]);
    else if (k === '--force') opts.skipExisting = false;
    else if (k === '--crf') opts.crf = Number(argv[++i]);
  }
  return opts;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function runCmd(cmd, args, cwd, label) {
  return new Promise((resolve, reject) => {
    console.log(`[render-promos] ▶ ${label}`);
    const t0 = performance.now();
    const proc = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const onData = (d) => {
      const s = d.toString();
      tail += s;
      if (tail.length > 6000) tail = tail.slice(-6000);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', reject);
    proc.on('close', (code) => {
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      if (code === 0) {
        console.log(`[render-promos] ✓ ${label} (${sec}s)`);
        resolve();
      } else {
        reject(new Error(`${label} exited ${code} after ${sec}s:\n${tail.slice(-1800)}`));
      }
    });
  });
}

function ffprobeSummary(filePath) {
  const raw = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration,size:stream=codec_type,codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels',
        '-of', 'json',
        filePath,
      ],
      { encoding: 'utf8' },
    ),
  );
  const v = raw.streams.find((s) => s.codec_type === 'video');
  const a = raw.streams.find((s) => s.codec_type === 'audio');
  return {
    sizeMB: +(Number(raw.format.size) / 1048576).toFixed(2),
    duration: +Number(raw.format.duration).toFixed(3),
    video: `${v.width}x${v.height} ${v.r_frame_rate} ${v.pix_fmt} ${v.profile}`,
    audio: a ? `${a.codec_name} ${a.sample_rate}Hz ${a.channels}ch` : 'none',
  };
}

function isValidMedia(filePath) {
  if (!fs.existsSync(filePath)) return false;
  if (fs.statSync(filePath).size < 100_000) return false;
  try {
    execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath], {
      stdio: 'pipe',
    });
    return true;
  } catch {
    return false;
  }
}

async function renderRemotionVideoSlice({ compId, outPath, framesRange, propsObj, concurrency, label }) {
  const args = [
    'remotion', 'render', 'src/index.ts', compId, outPath,
    `--frames=${framesRange}`,
    `--props=${JSON.stringify(propsObj)}`,
    `--browser-executable=${BROWSER}`,
    '--codec=h264',
    '--pixel-format=yuv420p',
    '--crf=15',
    '--x264-preset=veryfast',
    `--concurrency=${concurrency}`,
    '--gl=angle',
    '--muted',
  ];
  try {
    await runCmd('npx', args, REMOTION_DIR, label);
  } catch (err) {
    console.warn(`[render-promos] Retrying ${label} with concurrency=3 after transient error: ${err.message.slice(0, 200)}`);
    const retryArgs = args.map((a) => (a.startsWith('--concurrency=') ? '--concurrency=3' : a));
    await runCmd('npx', retryArgs, REMOTION_DIR, `${label} (retry)`);
  }
}

/**
 * Computes exact piecewise-constant visual overlay intervals for a tier plan
 * and renders razor-sharp 1920x1080 transparent PNG plates via headless Chrome (~3s/lang).
 */
async function buildOverlayPlatesConcat(spec, lang, platesDir) {
  fs.mkdirSync(platesDir, { recursive: true });
  const { plan, tierLabel, isSizzle } = spec;

  const boundaries = new Set([0, plan.durationSec, plan.openJawCutSec]);
  for (const s of plan.scenes) {
    boundaries.add(s.startSec);
    boundaries.add(s.endSec);
    if (s.titleHoldUntilSec !== undefined) boundaries.add(s.titleHoldUntilSec);
    if (s.cleanAfterSec !== undefined) boundaries.add(s.cleanAfterSec);
    if (s.splitSec !== undefined) boundaries.add(s.splitSec);
    if (s.seamStartSec !== undefined) boundaries.add(s.seamStartSec);
    if (s.seamEndSec !== undefined) boundaries.add(s.seamEndSec);
    if (s.layoutMode === 'rsch-split-expand') {
      boundaries.add(Number((s.startSec + 3.8).toFixed(3)));
      boundaries.add(Number((s.startSec + 4.2).toFixed(3)));
    }
    if (s.layoutMode === 'crtv-1to1-seam') {
      boundaries.add(Number((s.startSec + 3.2).toFixed(3)));
    }
    if (s.id === 's40-access') {
      boundaries.add(Number((s.startSec + 3.75).toFixed(3)));
    }
  }
  for (const sub of plan.subtitles) {
    boundaries.add(Math.max(0, sub.startSec));
    boundaries.add(Math.min(plan.openJawCutSec - 0.02, sub.endSec));
  }

  const pts = Array.from(boundaries)
    .map((t) => Number(Math.max(0, Math.min(plan.durationSec, t)).toFixed(4)))
    .sort((a, b) => a - b)
    .filter((t, i, arr) => i === 0 || t - arr[i - 1] > 0.008);

  const css = `
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; width: 1920px; height: 1080px;
      background: transparent; overflow: hidden;
      font-family: 'DM Sans', 'PingFang SC', 'Hiragino Sans GB', 'Hiragino Kaku Gothic ProN', 'Noto Sans SC', -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .mono { font-family: 'IBM Plex Mono', 'SF Mono', Menlo, ui-monospace, monospace; }
    .disp { font-family: 'Archivo', 'PingFang SC', 'Hiragino Sans GB', 'Hiragino Kaku Gothic ProN', 'Noto Sans SC', -apple-system, sans-serif; }
    .tick { position: fixed; width: 13px; height: 13px; }
    .stamp {
      position: fixed; top: 14px; right: 28px;
      display: inline-flex; align-items: center; gap: 10px;
      padding: 6px 13px; border-left: 3px solid #FF6A00;
      font-size: 12px; font-weight: 600; letter-spacing: 0.15em; text-transform: uppercase;
    }
    .hero-wrap {
      position: fixed; inset: 0; display: flex; align-items: center; padding: 0 110px;
    }
    .hero-card {
      max-width: 1320px; padding: 38px 48px 42px 44px;
      background: rgba(8, 8, 8, 0.84);
      border: 1px solid rgba(255, 255, 255, 0.16); border-left: 5px solid #FF6A00;
      box-shadow: 0 24px 68px rgba(0, 0, 0, 0.56); color: #FBFBF9;
    }
    .plate {
      position: fixed; left: 34px; top: 62px;
      padding: 14px 24px 16px 20px;
      border: 1px solid rgba(255, 255, 255, 0.15); border-left: 4px solid #FF6A00;
      color: #FBFBF9; box-shadow: 0 14px 36px rgba(0, 0, 0, 0.34);
    }
    .eyebrow {
      display: flex; align-items: center; gap: 8px;
      font-size: 12.5px; font-weight: 600; letter-spacing: 0.15em;
      text-transform: uppercase; color: #FFB066; margin-bottom: 6px;
    }
    .sq { width: 6px; height: 6px; background: #FF6A00; display: inline-block; }
    .rail {
      margin-top: 14px; padding-top: 12px; border-top: 1px solid rgba(255,255,255,0.14);
      display: flex; flex-wrap: wrap; gap: 8px;
    }
    .chip {
      display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.14);
      font-size: 13px; color: #FBFBF9;
    }
    .badge {
      position: fixed; bottom: 112px; padding: 8px 16px;
      background: rgba(8, 8, 8, 0.90); border: 1px solid rgba(255,255,255,0.18);
      border-left: 3px solid #FF6A00; font-size: 15px; font-weight: 600;
      letter-spacing: 0.1em; color: #FBFBF9;
    }
    .sub-wrap {
      position: fixed; left: 0; right: 0; bottom: 34px;
      display: flex; justify-content: center; padding: 0 96px;
    }
    .sub-box {
      max-width: 1460px; padding: 14px 28px 15px 26px;
      background: rgba(14, 13, 14, 0.89); border: 1px solid rgba(255,255,255,0.14);
      border-left: 4px solid #FF6A00; box-shadow: 0 14px 36px rgba(0, 0, 0, 0.38);
      text-align: center; color: #FBFBF9;
    }
    .sub-box.sec {
      background: rgba(8, 8, 8, 0.94); border-color: rgba(255, 106, 0, 0.56);
      color: #FFE0C2;
    }
  `;

  function buildHtmlAt(tMid) {
    const isCutBlack = tMid >= plan.openJawCutSec - 0.004;
    if (isCutBlack) return `<!doctype html><html><head><style>${css}</style></head><body></body></html>`;

    const scene = plan.scenes.find((s) => tMid >= s.startSec && tMid < s.endSec) ?? plan.scenes[plan.scenes.length - 1];
    const isOpenJaw = scene.layoutMode === 'open-jaw-hero' || scene.layoutMode === 'open-jaw-sizzle';
    const isCleanBreathing = scene.cleanAfterSec !== undefined && tMid >= scene.cleanAfterSec;
    const dark = scene.theme === 'obsidian';

    const parts = [];

    // 1. Swiss frame chrome
    if (!isOpenJaw && !isCleanBreathing) {
      const stroke = dark ? 'rgba(255,255,255,0.22)' : 'rgba(20,18,19,0.22)';
      const fg = dark ? 'rgba(244,243,239,0.82)' : 'rgba(20,18,19,0.78)';
      const bg = dark ? 'rgba(8,8,8,0.82)' : 'rgba(244,243,239,0.90)';
      const border = dark ? 'rgba(255,255,255,0.14)' : 'rgba(20,18,19,0.16)';
      const strongColor = dark ? '#FBFBF9' : '#141213';
      parts.push(`
        <div class="tick" style="top:20px;left:24px;border-top:1.5px solid ${stroke};border-left:1.5px solid ${stroke}"></div>
        <div class="tick" style="top:20px;right:24px;border-top:1.5px solid ${stroke};border-right:1.5px solid ${stroke}"></div>
        <div class="tick" style="bottom:20px;left:24px;border-bottom:1.5px solid ${stroke};border-left:1.5px solid ${stroke}"></div>
        <div class="tick" style="bottom:20px;right:24px;border-bottom:1.5px solid ${stroke};border-right:1.5px solid ${stroke}"></div>
        <div class="stamp mono" style="background:${bg};border:1px solid ${border};border-left:3px solid #FF6A00;color:${fg}">
          <strong style="color:${strongColor}">REINLAB</strong>
          <span style="opacity:0.4">|</span><span>${escapeHtml(tierLabel)}</span>
          <span style="opacity:0.4">|</span><span style="color:#FF6A00">${lang.toUpperCase()}</span>
        </div>
      `);
    }

    // 2. Scene title / kinetic hit / comparison badges
    if (!isOpenJaw && !isCleanBreathing) {
      let titleVisible = true;
      if (scene.titleHoldUntilSec !== undefined && tMid >= scene.titleHoldUntilSec) titleVisible = false;
      if (scene.layoutMode === 'rsch-split-expand' && tMid >= scene.startSec + 3.8) titleVisible = false;
      if (scene.layoutMode === 'crtv-1to1-seam' && tMid >= scene.startSec + 3.2) titleVisible = false;
      if (scene.layoutMode === 'engr-split-expand' && scene.splitSec !== undefined && tMid >= scene.splitSec) titleVisible = false;
      if (scene.id === 's40-access' && tMid >= scene.startSec + 3.75) titleVisible = false;

      if (titleVisible) {
        const title = scene.title[lang] || scene.title.zh;
        const purpose = scene.purposeLine[lang] || scene.purposeLine.zh;
        const kinetic = scene.kineticHit?.[lang];
        if (scene.layoutMode === 'hero-intro' || scene.id === 's40-access') {
          parts.push(`
            <div class="hero-wrap"><div class="hero-card">
              <div class="eyebrow mono" style="font-size:18px;margin-bottom:14px">
                <span class="sq" style="width:9px;height:9px"></span>
                <span>${escapeHtml(scene.eyebrow || 'REINLAB LLC · ANALYSIS OS')}</span>
              </div>
              <div class="disp" style="font-size:${isSizzle ? 76 : 68}px;font-weight:800;line-height:1.08">${escapeHtml(title)}</div>
              ${kinetic ? `<div class="disp" style="margin-top:16px;display:inline-block;padding:6px 16px;background:#FF6A00;color:#080808;font-size:30px;font-weight:800;letter-spacing:0.06em">${escapeHtml(kinetic)}</div>` : ''}
              ${purpose ? `<div style="margin-top:18px;font-size:30px;font-weight:500;line-height:1.38;color:rgba(244,243,239,0.88)">${escapeHtml(purpose)}</div>` : ''}
            </div></div>
          `);
        } else {
          const surfaceBg = dark ? 'rgba(8, 8, 8, 0.90)' : 'rgba(18, 17, 18, 0.92)';
          const railHtml =
            scene.layoutMode === 'archive-rail'
              ? `<div class="rail">${LAB_META.map(
                  (l) => `<span class="chip mono"><strong style="color:#FF6A00">${l.code}</strong><span style="opacity:0.86">${escapeHtml(l[lang])}</span></span>`,
                ).join('')}</div>`
              : '';
          parts.push(`
            <div class="plate" style="background:${surfaceBg};max-width:${isSizzle ? 700 : 760}px">
              ${scene.eyebrow ? `<div class="eyebrow mono"><span class="sq"></span><span>${escapeHtml(scene.eyebrow)}</span></div>` : ''}
              ${
                isSizzle && kinetic
                  ? `<div class="disp" style="font-size:52px;font-weight:800;line-height:1.08">${escapeHtml(kinetic)}</div>
                     <div style="margin-top:6px;font-size:22px;font-weight:500;color:rgba(255,196,148,0.92)">${escapeHtml(title)}</div>`
                  : `<div class="disp" style="font-size:40px;font-weight:800;line-height:1.12">${escapeHtml(title)}</div>
                     ${purpose ? `<div style="margin-top:6px;font-size:22px;font-weight:500;line-height:1.38;color:rgba(244,243,239,0.84)">${escapeHtml(purpose)}</div>` : ''}`
              }
              ${railHtml}
            </div>
          `);
        }
      }

      // Context badges
      if (scene.layoutMode === 'crtv-1to1-seam') {
        const preVisLabel = lang === 'zh' ? '3D 实时预演 · PRE-VIS' : lang === 'ja' ? '3D プリビズ · PRE-VIS' : '3D PRE-VIS';
        const finalLabel = scene.secondaryLabel?.[lang] || (lang === 'zh' ? '最终成片 · FINAL FILM' : 'FINAL RENDERED FILM');
        if (tMid < (scene.seamEndSec ?? scene.startSec + 3.214)) {
          parts.push(`<div class="badge mono" style="left:32px">${escapeHtml(preVisLabel)}</div>`);
        }
        if (tMid >= (scene.seamStartSec ?? scene.startSec + 2.143)) {
          parts.push(`<div class="badge mono" style="right:480px">${escapeHtml(finalLabel)}</div>`);
        }
      } else if (scene.layoutMode === 'rsch-split-expand' && tMid < scene.startSec + 4.2 && scene.secondaryLabel?.[lang]) {
        parts.push(`<div class="badge mono" style="left:32px">${escapeHtml(scene.secondaryLabel[lang])}</div>`);
      } else if (scene.layoutMode === 'engr-split-expand' && scene.splitSec !== undefined && tMid >= scene.splitSec && scene.secondaryLabel?.[lang]) {
        parts.push(`<div class="badge mono" style="right:32px">${escapeHtml(scene.secondaryLabel[lang])}</div>`);
      } else if (scene.layoutMode === 'sequential-cut' && scene.splitSec !== undefined && tMid >= scene.splitSec && scene.secondaryLabel?.[lang]) {
        parts.push(`<div class="badge mono" style="right:32px">${escapeHtml(scene.secondaryLabel[lang])}</div>`);
      }
    }

    // 3. Localized broadcast subtitle
    const sub = plan.subtitles.find((c) => tMid >= c.startSec && tMid < Math.min(c.endSec, plan.openJawCutSec - 0.02));
    if (sub) {
      const txt = sub.text[lang] || sub.text.zh;
      if (txt) {
        const fsPx = lang === 'en' ? 32 : 34;
        parts.push(`
          <div class="sub-wrap">
            <div class="sub-box ${sub.voice === 'security' ? 'sec' : ''}">
              <div style="font-size:${fsPx}px;font-weight:600;line-height:1.38;letter-spacing:${lang === 'en' ? '0.01em' : '0.025em'}">${escapeHtml(txt)}</div>
            </div>
          </div>
        `);
      }
    }

    return `<!doctype html><html><head><style>${css}</style></head><body>${parts.join('\n')}</body></html>`;
  }

  const browser = await chromium.launch({
    headless: true,
    channel: 'chrome',
    args: ['--headless=new', '--window-size=1920,1080', '--force-device-scale-factor=1'],
  });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const page = await context.newPage();

  const htmlCache = new Map();
  const concatLines = ['ffconcat version 1.0'];
  let lastPlate = '';
  let renderedCount = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const t0 = pts[i];
    const t1 = pts[i + 1];
    const dur = Number((t1 - t0).toFixed(4));
    if (dur <= 0.002) continue;
    const html = buildHtmlAt((t0 + t1) / 2);
    let platePath = htmlCache.get(html);
    if (!platePath) {
      platePath = path.join(platesDir, `ov-${String(renderedCount++).padStart(3, '0')}.png`);
      await page.setContent(html);
      await page.screenshot({ path: platePath, omitBackground: true });
      htmlCache.set(html, platePath);
    }
    concatLines.push(`file '${platePath.replace(/'/g, "'\\''")}'`);
    concatLines.push(`duration ${dur}`);
    lastPlate = platePath;
  }
  if (lastPlate) {
    concatLines.push(`file '${lastPlate.replace(/'/g, "'\\''")}'`);
  }
  await browser.close();

  const concatPath = path.join(platesDir, `overlays-${lang}.ffconcat`);
  fs.writeFileSync(concatPath, concatLines.join('\n') + '\n');
  console.log(`[render-promos] ✓ Rendered ${renderedCount} crisp transparent overlay plates for ${spec.tag}-${lang} (${pts.length - 1} intervals)`);
  return concatPath;
}

async function main() {
  const opts = parseArgs(process.argv);
  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  for (const tier of opts.tiers) {
    const spec = TIER_SPECS[tier];
    if (!spec) throw new Error(`Unknown tier: ${tier}`);
    const layerDir = path.join(RAW_DIR, `layers-${spec.tag}`);
    fs.mkdirSync(layerDir, { recursive: true });

    const langsNeedingLayers = [];
    for (const lang of opts.langs) {
      const preRenderedFull = path.join(RAW_DIR, `remotion-${spec.tag}-${lang}.mp4`);
      if (opts.skipExisting && isValidMedia(preRenderedFull)) {
        console.log(`[render-promos] Reusing complete Remotion render: ${path.basename(preRenderedFull)}`);
      } else {
        langsNeedingLayers.push(lang);
      }
    }

    // 1. Render shared language-neutral Remotion 60fps video base ONCE (chunked <= 1700 frames for rock-solid proxy stability)
    const sharedBasePath = path.join(layerDir, `base-0-${spec.act8StartFrame - 1}.mp4`);
    if (langsNeedingLayers.length > 0 && (!opts.skipExisting || !isValidMedia(sharedBasePath))) {
      const CHUNK = 1650;
      if (spec.act8StartFrame > CHUNK) {
        const chunkPaths = [];
        for (let f0 = 0; f0 < spec.act8StartFrame; f0 += CHUNK) {
          const f1 = Math.min(spec.act8StartFrame - 1, f0 + CHUNK - 1);
          const cp = path.join(layerDir, `base-chunk-${f0}-${f1}.mp4`);
          chunkPaths.push(cp);
          if (!opts.skipExisting || !isValidMedia(cp)) {
            await renderRemotionVideoSlice({
              compId: spec.compId,
              outPath: cp,
              framesRange: `${f0}-${f1}`,
              propsObj: { lang: 'zh', renderLayer: 'video-only' },
              concurrency: opts.concurrency,
              label: `${spec.compId} shared video-only chunk (${f0}-${f1})`,
            });
          } else {
            console.log(`[render-promos] Reusing valid chunk: ${path.basename(cp)}`);
          }
        }
        const concatTxt = path.join(layerDir, 'base-chunks.ffconcat');
        fs.writeFileSync(
          concatTxt,
          'ffconcat version 1.0\n' +
            chunkPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') +
            '\n',
        );
        await runCmd(
          'ffmpeg',
          ['-y', '-loglevel', 'warning', '-f', 'concat', '-safe', '0', '-i', concatTxt, '-c:v', 'copy', '-movflags', '+faststart', sharedBasePath],
          ROOT,
          `Concat ${chunkPaths.length} shared video-only chunks -> ${path.basename(sharedBasePath)}`,
        );
      } else {
        await renderRemotionVideoSlice({
          compId: spec.compId,
          outPath: sharedBasePath,
          framesRange: `0-${spec.act8StartFrame - 1}`,
          propsObj: { lang: 'zh', renderLayer: 'video-only' },
          concurrency: opts.concurrency,
          label: `${spec.compId} shared video-only base (0-${spec.act8StartFrame - 1})`,
        });
      }
    }

    // 2. Render per-language Act 08 Open-Jaw tail in Remotion + crisp transparent overlay track
    const overlaySources = {};
    for (const lang of langsNeedingLayers) {
      const act8Path = path.join(layerDir, `act8-${lang}.mp4`);
      if (!opts.skipExisting || !isValidMedia(act8Path)) {
        await renderRemotionVideoSlice({
          compId: spec.compId,
          outPath: act8Path,
          framesRange: `${spec.act8StartFrame}-${spec.totalFrames - 1}`,
          propsObj: { lang, renderLayer: 'video-only' },
          concurrency: opts.concurrency,
          label: `${spec.compId} Act 08 video-only (${lang}, ${spec.act8StartFrame}-${spec.totalFrames - 1})`,
        });
      }

      const preMov = path.join(layerDir, `overlays-${lang}.mov`);
      if (opts.skipExisting && isValidMedia(preMov)) {
        console.log(`[render-promos] Reusing existing Remotion alpha overlay: ${path.basename(preMov)}`);
        overlaySources[lang] = { kind: 'mov', path: preMov };
      } else {
        const concatPath = await buildOverlayPlatesConcat(spec, lang, path.join(layerDir, `plates-${lang}`));
        overlaySources[lang] = { kind: 'concat', path: concatPath };
      }
    }

    // 3. Final composite + bit-exact broadcast audio mux
    for (const lang of opts.langs) {
      const upper = lang.toUpperCase();
      const outPath = path.join(OUT_DIR, `ReinLab-${spec.tag}-${upper}-60fps.mp4`);
      const audioPath = path.join(AUDIO_DIR, `${tier}-${lang}.m4a`);
      if (!fs.existsSync(audioPath)) {
        throw new Error(`Missing broadcast audio master: ${audioPath}`);
      }

      const preRenderedFull = path.join(RAW_DIR, `remotion-${spec.tag}-${lang}.mp4`);
      if (isValidMedia(preRenderedFull)) {
        await runCmd(
          'ffmpeg',
          [
            '-y', '-loglevel', 'warning',
            '-i', preRenderedFull,
            '-i', audioPath,
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-vf', 'scale=in_range=full:out_range=tv,format=yuv420p',
            '-c:v', 'libx264',
            '-preset', 'fast',
            '-crf', String(opts.crf),
            '-profile:v', 'high',
            '-level', '4.2',
            '-pix_fmt', 'yuv420p',
            '-color_range', 'tv',
            '-colorspace', 'bt709',
            '-color_primaries', 'bt709',
            '-color_trc', 'bt709',
            '-r', '60',
            '-fps_mode', 'cfr',
            '-g', '120',
            '-c:a', 'copy',
            '-t', spec.durationSec.toFixed(3),
            '-movflags', '+faststart',
            outPath,
          ],
          ROOT,
          `Normalize & mux ${path.basename(outPath)}`,
        );
      } else {
        const act8Path = path.join(layerDir, `act8-${lang}.mp4`);
        const ovSrc = overlaySources[lang];
        const ovInputs = ovSrc.kind === 'concat' ? ['-f', 'concat', '-safe', '0', '-i', ovSrc.path] : ['-i', ovSrc.path];
        await runCmd(
          'ffmpeg',
          [
            '-y', '-loglevel', 'warning',
            '-i', sharedBasePath,
            '-i', act8Path,
            ...ovInputs,
            '-i', audioPath,
            '-filter_complex',
            '[0:v]fps=60,scale=in_range=full:out_range=tv,format=yuv420p[v0];' +
              '[1:v]fps=60,scale=in_range=full:out_range=tv,format=yuv420p[v1];' +
              '[v0][v1]concat=n=2:v=1:a=0[base];' +
              '[2:v]fps=60,format=rgba[ov];' +
              '[base][ov]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[outv]',
            '-map', '[outv]',
            '-map', '3:a:0',
            '-c:v', 'libx264',
            '-preset', 'fast',
            '-crf', String(opts.crf),
            '-profile:v', 'high',
            '-level', '4.2',
            '-pix_fmt', 'yuv420p',
            '-color_range', 'tv',
            '-colorspace', 'bt709',
            '-color_primaries', 'bt709',
            '-color_trc', 'bt709',
            '-r', '60',
            '-fps_mode', 'cfr',
            '-g', '120',
            '-c:a', 'copy',
            '-t', spec.durationSec.toFixed(3),
            '-movflags', '+faststart',
            outPath,
          ],
          ROOT,
          `Composite & mux ${path.basename(outPath)}`,
        );
      }

      console.log(`[render-promos] PROBE ${path.basename(outPath)}:`, ffprobeSummary(outPath));
    }
  }
}

main().catch((err) => {
  console.error('[render-promos] FATAL:', err);
  process.exit(1);
});

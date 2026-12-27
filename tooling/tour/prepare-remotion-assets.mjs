#!/usr/bin/env node
/**
 * Slices ultra-crisp 60.000 FPS subclips from our live 1920x1080 master captures
 * according to 6.3 Astra High's `tooling/tour/astra-promo-blueprint.json`,
 * copies broadcast audio masters into `tooling/tour/promo-remotion/public/audio/`,
 * and generates `tooling/tour/promo-remotion/src/planData.ts`!
 *
 * Run:
 *   node tooling/tour/prepare-remotion-assets.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const BLUEPRINT_PATH = path.join(ROOT, 'tooling/tour/astra-promo-blueprint.json');
const RAW_DIR = path.join(ROOT, 'out/promo/raw');
const AUDIO_SRC_DIR = path.join(ROOT, 'out/promo/audio');
const REMOTION_DIR = path.join(ROOT, 'tooling/tour/promo-remotion');
const CLIPS_OUT_DIR = path.join(REMOTION_DIR, 'public/clips');
const AUDIO_OUT_DIR = path.join(REMOTION_DIR, 'public/audio');
const PLAN_OUT_PATH = path.join(REMOTION_DIR, 'src/planData.ts');

const MASTER_ZH = path.join(RAW_DIR, 'master-full-zh-clean.mp4');
const ACT8_EN = path.join(RAW_DIR, 'act08-en-clean.mp4');
const ACT8_JA = path.join(RAW_DIR, 'act08-ja-clean.mp4');
const ACT8_START_SEC = 330.0;

function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg (${label}) exited ${code}:\n${stderr.slice(-1000)}`));
    });
  });
}

/**
 * Slices an exact-60fps CFR high-quality subclip with playbackRate baked in
 * and a +1.2s cloned-frame tail pad so Remotion <OffthreadVideo> never hits EOF.
 */
async function sliceSubclip({ srcFile, startSec, endSec, rate = 1.0, outAbs, label }) {
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const dur = Math.max(0.25, endSec - startSec);
  const safeRate = rate && Number.isFinite(rate) && rate > 0.1 ? rate : 1.0;
  const vf = `setpts=(PTS-STARTPTS)/${safeRate.toFixed(6)},fps=60,tpad=stop_mode=clone:stop_duration=1.2,format=yuv420p`;

  // Fast seek (-ss before -i for large offsets, then accurate trim)
  const preSeek = Math.max(0, startSec - 2.0);
  const innerSeek = startSec - preSeek;

  const args = [
    '-y',
    '-loglevel', 'warning',
    '-ss', preSeek.toFixed(4),
    '-i', srcFile,
    '-ss', innerSeek.toFixed(4),
    '-t', dur.toFixed(4),
    '-an',
    '-vf', vf,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '15',
    '-g', '15',
    '-pix_fmt', 'yuv420p',
    '-r', '60',
    '-fps_mode', 'cfr',
    '-movflags', '+faststart',
    outAbs,
  ];
  await runFfmpeg(args, label);
}

function detectLabMeta(sourceAct, eyebrow) {
  const s = `${sourceAct || ''} ${eyebrow || ''}`.toUpperCase();
  if (s.includes('RSCH')) return { labNum: '01', labCode: 'RSCH' };
  if (s.includes('CURR')) return { labNum: '02', labCode: 'CURR' };
  if (s.includes('CRTV')) return { labNum: '03', labCode: 'CRTV' };
  if (s.includes('EXPL')) return { labNum: '04', labCode: 'EXPL' };
  if (s.includes('ENGR')) return { labNum: '05', labCode: 'ENGR' };
  if (s.includes('OPEN') || s.includes('AUTO') || s.includes('DATA')) return { labNum: '06–07', labCode: 'AUTO · DATA' };
  if (s.includes('ARCHIVE')) return { labNum: '00', labCode: 'ARCHIVE' };
  return { labNum: undefined, labCode: undefined };
}

function mapCameraMotion(raw) {
  const m = String(raw || 'push-in').toLowerCase();
  if (['push-in', 'pull-back', 'orbit-tilt', 'match-cut', 'split-compare', 'hard-cut', 'static'].includes(m)) {
    return m;
  }
  return 'push-in';
}

async function runPool(jobs, concurrency = 4) {
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < jobs.length) {
      const idx = nextIdx++;
      await jobs[idx]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
}

async function main() {
  if (!fs.existsSync(BLUEPRINT_PATH)) {
    throw new Error(`Missing blueprint: ${BLUEPRINT_PATH}`);
  }
  if (!fs.existsSync(MASTER_ZH)) {
    throw new Error(`Missing master 60fps capture: ${MASTER_ZH}`);
  }

  const bp = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf8'));
  fs.mkdirSync(CLIPS_OUT_DIR, { recursive: true });
  fs.mkdirSync(AUDIO_OUT_DIR, { recursive: true });

  // Copy broadcast audio masters into Remotion public/audio/
  const audioCopied = {};
  for (const tier of ['hero90', 'sizzle40']) {
    audioCopied[tier] = {};
    for (const lang of ['zh', 'en', 'ja']) {
      const src = path.join(AUDIO_SRC_DIR, `${tier}-${lang}.m4a`);
      const dstRel = `audio/${tier}-${lang}.m4a`;
      const dst = path.join(REMOTION_DIR, 'public', dstRel);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dst);
        audioCopied[tier][lang] = dstRel;
      } else {
        console.warn(`[prepare-remotion] Audio not ready yet: ${src}`);
        audioCopied[tier][lang] = '';
      }
    }
  }

  const sliceJobs = [];

  const onlyRefresh = process.argv.includes('--refresh-act8-and-engr');
  const audioOnly = process.argv.includes('--audio-only');

  async function queueClipFiltered(tier, name, sourceAct, startSec, endSec, rate = 1.0) {
    return null;
  }
  void queueClipFiltered;

  function queueClip(tier, name, sourceAct, startSec, endSec, rate = 1.0) {
    const isAct8 = sourceAct === 'act-08-open-jaw' || startSec >= ACT8_START_SEC;
    if (isAct8) {
      const byLang = {};
      for (const lang of ['zh', 'en', 'ja']) {
        const useAlt = (lang === 'en' && fs.existsSync(ACT8_EN)) || (lang === 'ja' && fs.existsSync(ACT8_JA));
        const srcFile = lang === 'en' && useAlt ? ACT8_EN : lang === 'ja' && useAlt ? ACT8_JA : MASTER_ZH;
        const localStart = useAlt ? Math.max(0, startSec - ACT8_START_SEC) : startSec;
        const localEnd = useAlt ? Math.max(localStart + 0.3, endSec - ACT8_START_SEC) : endSec;
        const rel = `clips/${tier}/${name}-${lang}.mp4`;
        byLang[lang] = rel;
        const outAbs = path.join(REMOTION_DIR, 'public', rel);
        if (!audioOnly && (!onlyRefresh || lang !== 'zh' || !fs.existsSync(outAbs))) {
          sliceJobs.push(() =>
            sliceSubclip({
              srcFile,
              startSec: localStart,
              endSec: localEnd,
              rate,
              outAbs,
              label: `${tier}/${name}-${lang}`,
            }),
          );
        }
      }
      return byLang;
    }

    const rel = `clips/${tier}/${name}.mp4`;
    const outAbs = path.join(REMOTION_DIR, 'public', rel);
    if (!audioOnly && (!onlyRefresh || name === '12-engr-pass' || !fs.existsSync(outAbs))) {
      sliceJobs.push(() =>
        sliceSubclip({
          srcFile: MASTER_ZH,
          startSec,
          endSec,
          rate,
          outAbs,
          label: `${tier}/${name}`,
        }),
      );
    }
    return { zh: rel, en: rel, ja: rel };
  }

  // ── NORMALIZE HERO90 (13 scenes, 90.000s, Open-Jaw cut at 88.929s) ──
  const hero90Scenes = bp.hero90.scenes.map((s) => {
    const { labNum, labCode } = detectLabMeta(s.sourceAct, s.eyebrow);
    const base = {
      id: s.id,
      index: s.index,
      startSec: s.startSec,
      endSec: s.endSec,
      theme: s.theme === 'paper' ? 'paper' : 'obsidian',
      eyebrow: s.eyebrow || '',
      labNum,
      labCode,
      title: { zh: s.titleZh || '', en: s.titleEn || '', ja: s.titleJa || '' },
      purposeLine: { zh: s.purposeLineZh || '', en: s.purposeLineEn || '', ja: s.purposeLineJa || '' },
      secondaryLabel: s.secondaryClip?.labelZh
        ? {
            zh: s.secondaryClip.labelZh,
            en: s.secondaryClip.labelEn || s.secondaryClip.labelZh,
            ja: s.secondaryClip.labelJa || s.secondaryClip.labelZh,
          }
        : undefined,
      cameraMotion: mapCameraMotion(s.cameraMotion),
      layoutMode: 'standard',
      clipByLang: { zh: '', en: '', ja: '' },
      // R4: exactly 2 full-frame slams in Hero90 at Bar 4 (scene 3) & Bar 30 (scene 11)
      slamOnEntry: s.id === 'research-network' || s.id === 'engineering-diagnosis',
      wipeOnEntry: ['archive-five', 'curriculum-live', 'cinema-control', 'exploration-light'].includes(s.id),
    };

    if (s.id === 'access-os') {
      base.layoutMode = 'hero-intro';
      base.titleHoldUntilSec = 3.75;
      base.clipByLang = queueClip('hero90', '01-access', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
    } else if (s.id === 'archive-five') {
      base.layoutMode = 'archive-rail';
      base.titleHoldUntilSec = 7.5;
      base.clipByLang = queueClip('hero90', '02-archive', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
    } else if (s.id === 'research-network') {
      base.layoutMode = 'rsch-split-expand';
      base.clipByLang = queueClip('hero90', '03-rsch-bus', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
      if (s.secondaryClip) {
        base.secondaryClipByLang = queueClip('hero90', '03-rsch-budget', s.secondaryClip.sourceAct, s.secondaryClip.sourceStartSec, s.secondaryClip.sourceEndSec, 1.4);
      }
    } else if (s.id === 'curriculum-live') {
      base.layoutMode = 'sequential-cut';
      base.splitSec = 23.571;
      base.clipByLang = queueClip('hero90', '05-curr-map', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
      if (s.secondaryClip) {
        base.secondaryClipByLang = queueClip('hero90', '05-curr-wb', s.secondaryClip.sourceAct, s.secondaryClip.sourceStartSec, s.secondaryClip.sourceEndSec, 1.073333);
      }
    } else if (s.id === 'cinema-match') {
      base.layoutMode = 'crtv-1to1-seam';
      base.seamStartSec = 35.357;
      base.seamEndSec = 36.429;
      base.clipByLang = queueClip('hero90', '07-crtv-previs', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
      if (s.secondaryClip) {
        base.secondaryClipByLang = queueClip('hero90', '07-crtv-final', s.secondaryClip.sourceAct, s.secondaryClip.sourceStartSec, s.secondaryClip.sourceEndSec, 1.12);
      }
    } else if (s.id === 'exploration-light') {
      base.layoutMode = 'sequential-cut';
      base.splitSec = 48.75;
      base.clipByLang = queueClip('hero90', '09-expl-map', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
      if (s.secondaryClip) {
        base.secondaryClipByLang = queueClip('hero90', '09-expl-wb', s.secondaryClip.sourceAct, s.secondaryClip.sourceStartSec, s.secondaryClip.sourceEndSec, 1.442424);
      }
    } else if (s.id === 'exploration-flight') {
      base.layoutMode = 'coastal-breathe';
      base.cleanAfterSec = 60.0;
      base.clipByLang = queueClip('hero90', '10-expl-flight', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
    } else if (s.id === 'engineering-diagnosis') {
      base.layoutMode = 'sequential-cut';
      base.splitSec = 69.107;
      base.clipByLang = queueClip('hero90', '11-engr-map', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
      if (s.secondaryClip) {
        base.secondaryClipByLang = queueClip('hero90', '11-engr-plan', s.secondaryClip.sourceAct, s.secondaryClip.sourceStartSec, s.secondaryClip.sourceEndSec, 1.348148);
      }
    } else if (s.id === 'engineering-proof') {
      base.layoutMode = 'engr-split-expand';
      base.splitSec = 78.75;
      base.clipByLang = queueClip('hero90', '12-engr-lanes', s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
      if (s.secondaryClip) {
        // Start right once live pre-authenticated admin edit matrix has painted (no white iframe blank!)
        const verifyStart = Math.max(s.secondaryClip.sourceStartSec, 317.8);
        const verifyEnd = Math.max(s.secondaryClip.sourceEndSec, 328.8);
        base.secondaryClipByLang = queueClip('hero90', '12-engr-pass', s.secondaryClip.sourceAct, verifyStart, verifyEnd, 1.38);
      }
    } else if (s.id === 'open-jaw') {
      base.layoutMode = 'open-jaw-hero';
      // 82.500..84.643: secondary convergence (340.257..342.400)
      base.secondaryClipByLang = queueClip('hero90', '13-oj-conv', 'act-08-open-jaw', 340.257, 342.4, 1.0);
      // 84.643..86.786: glitch + open-jaw reveal (342.400..344.543)
      base.clipByLang = queueClip('hero90', '13-oj-reveal', 'act-08-open-jaw', 342.4, 344.543, 1.0);
      // 86.786..88.929: cold security broadcast tail (351.429..353.571)
      base.tertiaryClipByLang = queueClip('hero90', '13-oj-tail', 'act-08-open-jaw', 351.429, 353.571, 1.0);
    } else {
      const slug = `${String(s.index).padStart(2, '0')}-${s.id}`;
      base.clipByLang = queueClip('hero90', slug, s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate);
    }

    return base;
  });

  // ── NORMALIZE SIZZLE40 (11 scenes, 40.000s, Open-Jaw cut at 39.000s) ──
  const sizzle40Scenes = bp.sizzle40.scenes.map((s) => {
    const { labNum, labCode } = detectLabMeta(s.sourceAct, s.eyebrow);
    const slug = `${String(s.index).padStart(2, '0')}-${s.id}`;
    const hasSeqSec = Boolean(s.secondaryClip && s.secondaryClip.atSec !== undefined && s.id !== 's40-open-jaw-cut');

    const base = {
      id: s.id,
      index: s.index,
      startSec: s.startSec,
      endSec: s.endSec,
      theme: s.theme === 'paper' ? 'paper' : 'obsidian',
      eyebrow: s.eyebrow || '',
      labNum,
      labCode,
      title: { zh: s.titleZh || '', en: s.titleEn || '', ja: s.titleJa || '' },
      purposeLine: { zh: s.purposeLineZh || '', en: s.purposeLineEn || '', ja: s.purposeLineJa || '' },
      kineticHit: s.kineticHitZh
        ? { zh: s.kineticHitZh, en: s.kineticHitEn || s.kineticHitZh, ja: s.kineticHitJa || s.kineticHitZh }
        : undefined,
      cameraMotion: mapCameraMotion(s.cameraMotion),
      layoutMode:
        s.id === 's40-access'
          ? 'sequential-cut'
          : s.id === 's40-open-jaw-cut'
            ? 'open-jaw-sizzle'
            : hasSeqSec
              ? 'sequential-cut'
              : 'standard',
      clipByLang: queueClip('sizzle40', `${slug}-a`, s.sourceAct, s.sourceStartSec, s.sourceEndSec, s.playbackRate || 1.0),
      // R4: exactly 3 full-frame slams in Sizzle40 at frames 0 (#1), 771 (#4), 1671 (#9)
      slamOnEntry: s.index === 1 || s.index === 4 || s.index === 9,
      wipeOnEntry: [2, 3, 6, 8].includes(s.index),
    };

    if (hasSeqSec && s.secondaryClip) {
      base.splitSec = s.secondaryClip.atSec;
      base.secondaryClipByLang = queueClip(
        'sizzle40',
        `${slug}-b`,
        s.secondaryClip.sourceAct || s.sourceAct,
        s.secondaryClip.sourceStartSec,
        s.secondaryClip.sourceEndSec,
        s.secondaryClip.playbackRate || 1.0,
      );
    }

    return base;
  });

  console.log(`[prepare-remotion] Slicing ${sliceJobs.length} crisp 60fps subclips in parallel (concurrency=4)...`);
  const t0 = performance.now();
  await runPool(sliceJobs, 4);
  console.log(`[prepare-remotion] Sliced ${sliceJobs.length} subclips in ${((performance.now() - t0) / 1000).toFixed(1)}s!`);

  const normSubs = (list) =>
    (list || []).map((c) => ({
      startSec: c.atSec,
      endSec: c.endSec,
      voice: c.voice === 'security' ? 'security' : 'narrator',
      text: { zh: c.zh || '', en: c.en || '', ja: c.ja || '' },
    }));

  const hero90Plan = {
    tier: 'hero90',
    durationSec: bp.hero90.totalSec,
    openJawCutSec: bp.hero90.openJawCutSec,
    audioByLang: audioCopied.hero90,
    scenes: hero90Scenes,
    subtitles: normSubs(bp.hero90.subtitles),
  };

  const sizzle40Plan = {
    tier: 'sizzle40',
    durationSec: bp.sizzle40.totalSec,
    openJawCutSec: bp.sizzle40.openJawCutSec,
    audioByLang: audioCopied.sizzle40,
    scenes: sizzle40Scenes,
    subtitles: normSubs(bp.sizzle40.subtitles),
  };

  const outTs = `// Auto-generated from tooling/tour/astra-promo-blueprint.json by prepare-remotion-assets.mjs
import type { NormalizedTierPlan } from './theme';

export const HERO90_PLAN: NormalizedTierPlan = ${JSON.stringify(hero90Plan, null, 2)};

export const SIZZLE40_PLAN: NormalizedTierPlan = ${JSON.stringify(sizzle40Plan, null, 2)};
`;
  fs.writeFileSync(PLAN_OUT_PATH, outTs);
  console.log(`[prepare-remotion] Wrote ${PLAN_OUT_PATH}`);
}

main().catch((err) => {
  console.error('[prepare-remotion] FATAL:', err);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * ReinLab Full Walkthrough 60fps Tri-Language Assembler
 *
 * Combines:
 *   - Clean 60fps master capture of Acts 01..07 (+ ZH Act 08): out/promo/raw/master-full-zh-clean.mp4
 *   - Clean 60fps EN & JA Act 08 Open-Jaw captures:          out/promo/raw/act08-{en,ja}-clean.mp4
 *   - Authoritative subtitle timeline from src/tour/script.ts (rendered as razor-sharp 1920x1080
 *     transparent PNG plates via Chromium with authentic Rhine Lab .to-subs styling)
 *   - Broadcast -14 LUFS stereo audio masters:               out/promo/audio/full-{zh,en,ja}.m4a
 *
 * Outputs:
 *   - out/promo/ReinLab-Full-ZH-60fps.mp4
 *   - out/promo/ReinLab-Full-EN-60fps.mp4
 *   - out/promo/ReinLab-Full-JA-60fps.mp4
 *
 * Run with:
 *   npx tsx tooling/tour/build-full-videos.mjs [--langs zh,en,ja] [--crf 18]
 */

import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TOUR_ACTS, TOUR_TOTAL_SEC } from '../../src/tour/script.ts';

const ROOT = process.cwd();
const RAW_DIR = path.join(ROOT, 'out/promo/raw');
const AUDIO_DIR = path.join(ROOT, 'out/promo/audio');
const PLATES_DIR = path.join(ROOT, 'out/promo/raw/sub-plates');
const OUT_DIR = path.join(ROOT, 'out/promo');

const ACT8_START_SEC = TOUR_ACTS[TOUR_ACTS.length - 1].startSec; // 330.0
const ACT8_DUR_SEC = Number((TOUR_TOTAL_SEC - ACT8_START_SEC).toFixed(3)); // 24.643

function parseArgs(argv) {
  const opts = {
    langs: ['zh', 'en', 'ja'],
    crf: 18,
    preset: 'fast',
    masterZh: path.join(RAW_DIR, 'master-full-zh-clean.mp4'),
    act8En: path.join(RAW_DIR, 'act08-en-clean.mp4'),
    act8Ja: path.join(RAW_DIR, 'act08-ja-clean.mp4'),
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--langs') opts.langs = argv[++i].split(',').map((s) => s.trim().toLowerCase());
    else if (k === '--crf') opts.crf = Number(argv[++i]);
    else if (k === '--preset') opts.preset = argv[++i];
    else if (k === '--master-zh') opts.masterZh = path.resolve(argv[++i]);
    else if (k === '--act8-en') opts.act8En = path.resolve(argv[++i]);
    else if (k === '--act8-ja') opts.act8Ja = path.resolve(argv[++i]);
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

function collectSubtitleIntervals() {
  const cues = [];
  for (const act of TOUR_ACTS) {
    for (let i = 0; i < act.subtitles.length; i++) {
      const cur = act.subtitles[i];
      const next = act.subtitles[i + 1];
      const start = Number((act.startSec + cur.atSec).toFixed(3));
      const endLocal = cur.endSec ?? (next ? next.atSec : act.durationSec);
      const end = Number(Math.min(TOUR_TOTAL_SEC, act.startSec + endLocal).toFixed(3));
      if (end > start + 0.05) {
        cues.push({
          start,
          end,
          zh: cur.zh,
          en: cur.en,
          ja: cur.ja,
          voice: cur.voice ?? 'narrator',
        });
      }
    }
  }
  cues.sort((a, b) => a.start - b.start);
  // Clamp any micro-overlaps so concat durations are strictly non-negative
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i].end > cues[i + 1].start) {
      cues[i].end = cues[i + 1].start;
    }
  }
  return cues;
}

async function renderSubtitlePlates(langs, cues) {
  fs.mkdirSync(PLATES_DIR, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    channel: 'chrome',
    args: ['--headless=new', '--window-size=1920,1080', '--force-device-scale-factor=1'],
  });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  // Render single transparent blank plate
  const blankPath = path.join(PLATES_DIR, 'blank.png');
  await page.setContent(`<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent"></body></html>`);
  await page.screenshot({ path: blankPath, omitBackground: true });

  const baseStyle = `
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; width: 1920px; height: 1080px;
      background: transparent; overflow: hidden;
      font-family: 'PingFang SC', 'Hiragino Sans GB', 'Hiragino Kaku Gothic ProN', 'Noto Sans SC', -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      position: fixed;
      left: 50%;
      bottom: 30px;
      transform: translateX(-50%);
      width: 1440px;
      display: flex;
      justify-content: center;
    }
    .box {
      max-width: 100%;
      padding: 14px 28px 15px 26px;
      background: rgba(16, 15, 16, 0.89);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-left: 4px solid #ff6a00;
      color: #fbfbf9;
      text-align: center;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.34);
    }
    .box.security {
      background: rgba(8, 8, 8, 0.94);
      border-color: rgba(255, 106, 0, 0.52);
      border-left-color: #ff6a00;
      box-shadow: 0 0 32px rgba(255, 106, 0, 0.24);
    }
    .primary {
      margin: 0;
      font-size: 26px;
      line-height: 1.42;
      font-weight: 600;
      letter-spacing: 0.025em;
      color: #fbfbf9;
    }
    .primary.en {
      font-family: 'DM Sans', 'Helvetica Neue', -apple-system, sans-serif;
      font-size: 25px;
      letter-spacing: 0.01em;
    }
    .secondary {
      margin: 6px 0 0;
      font-family: 'IBM Plex Mono', 'SF Mono', Menlo, 'PingFang SC', monospace;
      font-size: 14.5px;
      line-height: 1.38;
      letter-spacing: 0.05em;
      color: rgba(240, 238, 234, 0.72);
    }
    .box.security .secondary {
      color: #ff9c52;
    }
  `;

  const concatFiles = {};

  for (const lang of langs) {
    const langDir = path.join(PLATES_DIR, lang);
    fs.mkdirSync(langDir, { recursive: true });
    const lines = ['ffconcat version 1.0'];
    let cursor = 0;

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (cue.start > cursor + 0.005) {
        const gap = Number((cue.start - cursor).toFixed(4));
        lines.push(`file '${blankPath.replace(/'/g, "'\\''")}'`);
        lines.push(`duration ${gap}`);
        cursor = cue.start;
      }

      const primary = lang === 'zh' ? cue.zh : lang === 'en' ? cue.en : cue.ja;
      const secondary = lang === 'zh' ? cue.en : cue.zh;
      const platePath = path.join(langDir, `sub-${String(i).padStart(3, '0')}.png`);
      const html = `<!doctype html><html><head><style>${baseStyle}</style></head><body>
        <div class="wrap">
          <div class="box ${cue.voice === 'security' ? 'security' : ''}">
            <p class="primary ${lang}">${escapeHtml(primary)}</p>
            ${secondary && secondary !== primary ? `<p class="secondary">${escapeHtml(secondary)}</p>` : ''}
          </div>
        </div>
      </body></html>`;
      await page.setContent(html);
      await page.screenshot({ path: platePath, omitBackground: true });

      const dur = Number((cue.end - cursor).toFixed(4));
      if (dur > 0.005) {
        lines.push(`file '${platePath.replace(/'/g, "'\\''")}'`);
        lines.push(`duration ${dur}`);
        cursor = cue.end;
      }
    }

    if (TOUR_TOTAL_SEC > cursor + 0.005) {
      lines.push(`file '${blankPath.replace(/'/g, "'\\''")}'`);
      lines.push(`duration ${Number((TOUR_TOTAL_SEC - cursor).toFixed(4))}`);
    }
    // Concat demuxer requires repeating the last file without a duration directive
    lines.push(`file '${blankPath.replace(/'/g, "'\\''")}'`);

    const concatPath = path.join(PLATES_DIR, `subs-${lang}.ffconcat`);
    fs.writeFileSync(concatPath, lines.join('\n') + '\n');
    concatFiles[lang] = concatPath;
    console.log(`[build-full] Rendered ${cues.length} crisp Rhine Lab subtitle plates for ${lang.toUpperCase()}`);
  }

  await browser.close();
  return concatFiles;
}

function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg (${label}) exited ${code}:\n${stderr.slice(-1800)}`));
    });
  });
}

function ffprobeJson(filePath) {
  return JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration,size,bit_rate:stream=codec_type,codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels',
        '-of', 'json',
        filePath,
      ],
      { encoding: 'utf8' },
    ),
  );
}

async function main() {
  const opts = parseArgs(process.argv);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (!fs.existsSync(opts.masterZh)) {
    throw new Error(`Missing clean master capture: ${opts.masterZh}`);
  }

  const cues = collectSubtitleIntervals();
  console.log(`[build-full] Loaded ${cues.length} subtitle intervals from src/tour/script.ts (total=${TOUR_TOTAL_SEC}s, Act8=${ACT8_START_SEC}s)`);

  const concatFiles = await renderSubtitlePlates(opts.langs, cues);

  for (const lang of opts.langs) {
    const upper = lang.toUpperCase();
    const outPath = path.join(OUT_DIR, `ReinLab-Full-${upper}-60fps.mp4`);
    const audioPath = path.join(AUDIO_DIR, `full-${lang}.m4a`);
    if (!fs.existsSync(audioPath)) {
      throw new Error(`Missing broadcast audio master: ${audioPath}`);
    }

    const useSeparateAct8 =
      (lang === 'en' && fs.existsSync(opts.act8En)) ||
      (lang === 'ja' && fs.existsSync(opts.act8Ja));
    const act8Path = lang === 'en' ? opts.act8En : opts.act8Ja;

    const args = ['-y', '-loglevel', 'warning'];
    if (useSeparateAct8) {
      // Input 0: Acts 01..07 clean master
      // Input 1: Language-specific Act 08 Open-Jaw clean capture
      // Input 2: Transparent Rhine Lab subtitle plate concat stream
      // Input 3: Broadcast -14 LUFS audio master
      args.push(
        '-i', opts.masterZh,
        '-i', act8Path,
        '-f', 'concat', '-safe', '0', '-i', concatFiles[lang],
        '-i', audioPath,
        '-filter_complex',
        `[0:v]trim=start=0:end=${ACT8_START_SEC},setpts=PTS-STARTPTS,fps=60[v0];` +
          `[1:v]trim=start=0:end=${ACT8_DUR_SEC},setpts=PTS-STARTPTS,fps=60[v1];` +
          `[v0][v1]concat=n=2:v=1:a=0[base];` +
          `[2:v]fps=60,format=rgba[sub];` +
          `[base][sub]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[outv]`,
        '-map', '[outv]',
        '-map', '3:a:0',
      );
    } else {
      // Input 0: Full clean master (already has ZH Act 08)
      // Input 1: Transparent Rhine Lab subtitle plate concat stream
      // Input 2: Broadcast -14 LUFS audio master
      args.push(
        '-i', opts.masterZh,
        '-f', 'concat', '-safe', '0', '-i', concatFiles[lang],
        '-i', audioPath,
        '-filter_complex',
        `[0:v]trim=start=0:end=${TOUR_TOTAL_SEC},setpts=PTS-STARTPTS,fps=60[base];` +
          `[1:v]fps=60,format=rgba[sub];` +
          `[base][sub]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[outv]`,
        '-map', '[outv]',
        '-map', '2:a:0',
      );
    }

    args.push(
      '-c:v', 'libx264',
      '-preset', opts.preset,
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
      '-t', TOUR_TOTAL_SEC.toFixed(3),
      '-movflags', '+faststart',
      outPath,
    );

    console.log(`[build-full] Encoding ${path.basename(outPath)} (separateAct8=${useSeparateAct8})...`);
    const t0 = performance.now();
    await runFfmpeg(args, `full-${lang}`);
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    const info = ffprobeJson(outPath);
    const v = info.streams.find((s) => s.codec_type === 'video');
    const a = info.streams.find((s) => s.codec_type === 'audio');
    console.log(
      `[build-full] DONE ${path.basename(outPath)} in ${sec}s | size=${(Number(info.format.size) / 1048576).toFixed(1)}MB | dur=${Number(info.format.duration).toFixed(3)}s | ${v.width}x${v.height} ${v.r_frame_rate} ${v.pix_fmt} ${v.profile} | audio=${a?.codec_name} ${a?.sample_rate}Hz ${a?.channels}ch`,
    );
  }
}

main().catch((err) => {
  console.error('[build-full] FATAL:', err);
  process.exit(1);
});

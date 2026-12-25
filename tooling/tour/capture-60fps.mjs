#!/usr/bin/env node
/**
 * ReinLab True 60.000 FPS (1920x1080) Chromium Capture Pipeline
 *
 * Launches hardware-GPU Chrome (`--headless=new --use-gl=angle --use-angle=metal`)
 * at exact 1920x1080 (DPR 1) and streams CDP `Page.startScreencast` frames with
 * monotonic timestamp pacing into ffmpeg (`h264_videotoolbox` hardware encoder during
 * live capture so Chromium keeps 100% CPU/GPU headroom for silky 60 FPS), then
 * optionally transcodes (`libx264` High Profile CRF 18) and muxes broadcast audio.
 *
 * Usage:
 *   node tooling/tour/capture-60fps.mjs \
 *     --url "http://127.0.0.1:5196/?tour=1&lang=zh&cinema=1" \
 *     --out out/promo/raw-full-clean.mp4 \
 *     --duration 354.643 \
 *     [--skip-act 7] \
 *     [--audio out/promo/audio/full-zh.m4a] \
 *     [--crf 18] \
 *     [--quality 94] \
 *     [--stats out/promo/raw-full-clean.stats.json]
 */

import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {
    url: 'http://127.0.0.1:5196/?tour=1&lang=zh',
    out: 'out/promo/capture-test.mp4',
    duration: 354.643,
    fps: 60,
    width: 1920,
    height: 1080,
    quality: 94,
    bitrate: '26M',
    lang: 'zh',
    nosub: false,
    cleanhud: false,
    skipAct: null,
    audio: null,
    crf: null,
    stats: null,
    channel: 'chrome',
    headful: false,
    waitBeforeStartMs: 0,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--url') args.url = next();
    else if (k === '--out') args.out = next();
    else if (k === '--duration' || k === '--max-sec') args.duration = Number(next());
    else if (k === '--fps') args.fps = Number(next());
    else if (k === '--width') args.width = Number(next());
    else if (k === '--height') args.height = Number(next());
    else if (k === '--quality') args.quality = Number(next());
    else if (k === '--bitrate') args.bitrate = next();
    else if (k === '--lang') args.lang = next();
    else if (k === '--nosub') args.nosub = true;
    else if (k === '--cleanhud') args.cleanhud = true;
    else if (k === '--skip-act') args.skipAct = Number(next());
    else if (k === '--audio') args.audio = next();
    else if (k === '--crf') args.crf = Number(next());
    else if (k === '--stats') args.stats = next();
    else if (k === '--channel') args.channel = next();
    else if (k === '--headful') args.headful = true;
    else if (k === '--wait-before-start-ms') args.waitBeforeStartMs = Number(next());
    else if (k === '--help' || k === '-h') {
      console.log('See header comment in tooling/tour/capture-60fps.mjs for CLI flags.');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${k}`);
    }
  }
  return args;
}

function ffprobeSummary(filePath) {
  const raw = execFileSync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'format=duration,size,bit_rate:stream=codec_type,codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,nb_frames,sample_rate,channels',
      '-of', 'json',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw);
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
      else reject(new Error(`ffmpeg (${label}) exited ${code}:\n${stderr.slice(-1500)}`));
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv);
  const outAbs = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const needsPostPass = Boolean(opts.audio) || opts.crf !== null;
  const rawCapturePath = needsPostPass
    ? outAbs.replace(/\.mp4$/i, '.raw-capture.mp4')
    : outAbs;

  const totalFrames = Math.round(opts.duration * opts.fps);
  console.log(
    `[capture-60fps] Target: ${opts.width}x${opts.height} @ ${opts.fps}fps (${opts.duration}s = ${totalFrames} frames)`,
  );
  console.log(`[capture-60fps] URL: ${opts.url}`);
  console.log(`[capture-60fps] Output: ${outAbs}`);

  // Start hardware-accelerated ffmpeg writer before recording begins
  const ffmpegArgs = [
    '-y',
    '-loglevel', 'warning',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-framerate', String(opts.fps),
    '-i', 'pipe:0',
    '-vf', `scale=${opts.width}:${opts.height}:in_range=full:out_range=tv:flags=lanczos,format=yuv420p`,
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-c:v', 'h264_videotoolbox',
    '-profile:v', 'high',
    '-level', '4.2',
    '-b:v', opts.bitrate,
    '-maxrate', '40M',
    '-bufsize', '80M',
    '-realtime', 'true',
    '-g', String(opts.fps),
    '-r', String(opts.fps),
    '-fps_mode', 'cfr',
    '-movflags', '+faststart',
    rawCapturePath,
  ];
  const ffmpeg = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffmpegStderr = '';
  ffmpeg.stderr.on('data', (d) => {
    ffmpegStderr += d.toString();
    if (ffmpegStderr.length > 8000) ffmpegStderr = ffmpegStderr.slice(-8000);
  });
  const ffmpegDone = new Promise((resolve, reject) => {
    ffmpeg.on('error', reject);
    ffmpeg.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg live capture exited ${code}:\n${ffmpegStderr}`));
    });
  });

  // Launch hardware-GPU Chrome (headless=new renders exact 1920x1080 without macOS window clamping)
  const launchArgs = [
    ...(opts.headful ? [] : ['--headless=new']),
    '--use-gl=angle',
    '--use-angle=metal',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    `--window-size=${opts.width},${opts.height}`,
    '--force-device-scale-factor=1',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--mute-audio',
  ];

  let browser;
  try {
    browser = await chromium.launch({
      headless: !opts.headful,
      channel: opts.channel,
      args: launchArgs,
    });
  } catch (err) {
    console.warn(`[capture-60fps] channel="${opts.channel}" unavailable (${err.message}); falling back to bundled Chromium`);
    browser = await chromium.launch({
      headless: !opts.headful,
      args: launchArgs,
    });
  }

  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    deviceScaleFactor: 1,
    colorScheme: 'light',
  });

  // Prevent Vite HMR WebSocket reloads mid-capture if parallel agents edit script.ts while recording!
  await context.addInitScript(() => {
    const OrigWS = window.WebSocket;
    function GuardedWS(url, protocols) {
      const isViteHmr =
        protocols === 'vite-hmr' ||
        (Array.isArray(protocols) && protocols.includes('vite-hmr'));
      if (isViteHmr) {
        return {
          readyState: 3,
          CONNECTING: 0,
          OPEN: 1,
          CLOSING: 2,
          CLOSED: 3,
          close() {},
          send() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return false;
          },
        };
      }
      return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
    }
    GuardedWS.prototype = OrigWS.prototype;
    GuardedWS.CONNECTING = 0;
    GuardedWS.OPEN = 1;
    GuardedWS.CLOSING = 2;
    GuardedWS.CLOSED = 3;
    window.WebSocket = GuardedWS;
  });

  const page = await context.newPage();

  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
    console.error(`[capture-60fps] pageerror: ${err}`);
  });

  const cdp = await context.newCDPSession(page);

  // Frame pacing state
  let recording = false;
  let finishing = false;
  let originTs = null; // seconds (same epoch as metadata.timestamp)
  let originWallMs = null; // performance.now() corresponding to originTs
  let emittedFrames = 0;
  let uniqueReceivedDuringRec = 0;
  let uniqueWrittenDuringRec = 0;
  let latestBuf = null;
  let lastArrivalTs = null;
  const arrivalGapsMs = [];
  let totalJpegBytes = 0;
  let droppedBackpressure = 0;
  let stdinClosed = false;

  // Non-blocking write queue for ffmpeg stdin (avoids blocking CDP event handler)
  let writeChain = Promise.resolve();
  function writeFrame(buf) {
    if (stdinClosed || emittedFrames >= totalFrames) return false;
    emittedFrames++;
    if (!ffmpeg.stdin.write(buf)) {
      droppedBackpressure++;
    }
    return true;
  }

  let resolveCaptureDone;
  const captureDone = new Promise((r) => {
    resolveCaptureDone = r;
  });

  cdp.on('Page.screencastFrame', (ev) => {
    // ACK immediately so Chromium compositor never stalls waiting for frame acknowledgement
    cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});

    const buf = Buffer.from(ev.data, 'base64');
    const ts = typeof ev.metadata?.timestamp === 'number' ? ev.metadata.timestamp : Date.now() / 1000;

    if (!recording || finishing) {
      latestBuf = buf;
      return;
    }

    uniqueReceivedDuringRec++;
    totalJpegBytes += buf.length;
    if (lastArrivalTs !== null) {
      const gap = (ts - lastArrivalTs) * 1000;
      if (gap >= 0 && gap < 5000) arrivalGapsMs.push(gap);
    }
    lastArrivalTs = ts;

    if (originTs === null) {
      originTs = ts;
      originWallMs = performance.now();
    }

    const targetFrame = Math.min(totalFrames, Math.max(emittedFrames, Math.round((ts - originTs) * opts.fps)));

    // Fill intermediate slots with the frame that was visibly displayed before this new frame arrived
    const fillBuf = latestBuf || buf;
    while (emittedFrames < targetFrame && emittedFrames < totalFrames) {
      writeFrame(fillBuf);
    }

    latestBuf = buf;
    if (emittedFrames === targetFrame && emittedFrames < totalFrames) {
      writeFrame(buf);
      uniqueWrittenDuringRec++;
    }

    if (emittedFrames >= totalFrames && !finishing) {
      finishing = true;
      resolveCaptureDone();
    }
  });

  // Start screencast BEFORE navigation so we never miss frame 0 of cinema auto-start
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: opts.quality,
    maxWidth: opts.width,
    maxHeight: opts.height,
    everyNthFrame: 1,
  });

  // Navigate to live ReinLab tour
  await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate(() => document.fonts?.ready).catch(() => {});

  if (opts.waitBeforeStartMs > 0) {
    await page.waitForTimeout(opts.waitBeforeStartMs);
  }

  // Wait for __REINLAB_TOUR__ API or Launch Gate to be ready
  const startTriggerState = await page.evaluate(async () => {
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
      const api = window.__REINLAB_TOUR__;
      const gateBtn = document.querySelector('[data-tour-gate-start="true"]');
      if (api && typeof api.startCinema === 'function') {
        const st = api.getState?.();
        if (st?.phase === 'playing') {
          return { mode: 'already-playing', hasApi: true, elapsedSec: st.elapsedSec ?? 0 };
        }
        return { mode: 'api-cinema', hasApi: true, phase: st?.phase ?? 'unknown' };
      }
      if (gateBtn) {
        return { mode: 'gate-button', hasApi: Boolean(api) };
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return { mode: 'timeout', hasApi: Boolean(window.__REINLAB_TOUR__) };
  });

  console.log(`[capture-60fps] Start mode detected:`, startTriggerState);

  if (opts.skipAct !== null && Number.isFinite(opts.skipAct)) {
    // Start cinema mode first so Director mounts & audio engine starts, THEN jump cleanly to target Act!
    await page.evaluate(
      ({ lang, nosub, cleanhud }) => {
        window.__REINLAB_TOUR__?.startCinema?.({ lang, nosub, cleanhud });
      },
      { lang: opts.lang, nosub: opts.nosub, cleanhud: opts.cleanhud },
    );
    await page
      .waitForFunction(
        () => {
          const st = window.__REINLAB_TOUR__?.getState?.();
          return st && st.phase === 'playing' && !document.querySelector('[data-tour-gate-start="true"]');
        },
        { timeout: 15000 },
      )
      .catch(() => {});
    await page.waitForTimeout(450);

    await page.evaluate((actIdx) => {
      window.__REINLAB_TOUR__?.skipToAct?.(actIdx);
    }, opts.skipAct);

    await page
      .waitForFunction(
        (actIdx) => {
          const st = window.__REINLAB_TOUR__?.getState?.();
          if (!st || st.phase !== 'playing' || st.actIndex !== actIdx) return false;
          if (actIdx === 7) {
            return Boolean(document.querySelector('.tl-probing, .tl-glitch, .tl-open-jaw'));
          }
          return true;
        },
        opts.skipAct,
        { timeout: 15000 },
      );
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
  } else if (startTriggerState.mode === 'api-cinema') {
    await page.evaluate(
      ({ lang, nosub, cleanhud }) => {
        window.__REINLAB_TOUR__?.startCinema?.({ lang, nosub, cleanhud });
      },
      { lang: opts.lang, nosub: opts.nosub, cleanhud: opts.cleanhud },
    );
    await page
      .waitForFunction(
        () => !document.querySelector('[data-tour-gate-start="true"]'),
        { timeout: 10000 },
      )
      .catch(() => {});
  } else if (startTriggerState.mode === 'gate-button') {
    await page.click('[data-tour-gate-start="true"]');
    await page
      .waitForFunction(
        () => !document.querySelector('[data-tour-gate-start="true"]'),
        { timeout: 10000 },
      )
      .catch(() => {});
  }

  // Ensure Launch Gate is completely painted out before locking frame 0
  await page
    .evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    .catch(() => {});

  // Begin CFR 60.000 FPS recording right now!
  recording = true;
  originWallMs = performance.now();
  const wallRecordStartMs = originWallMs;

  // Heartbeat keeps CFR frames flowing during completely static holds (leaves 3-frame cushion so real CDP timestamps land first)
  let lastLogSec = -10;
  const heartbeat = setInterval(() => {
    if (!recording || finishing || !latestBuf) return;
    const elapsedWallSec = (performance.now() - originWallMs) / 1000;
    const safeTarget = Math.min(totalFrames, Math.floor(elapsedWallSec * opts.fps) - 3);
    while (emittedFrames < safeTarget && emittedFrames < totalFrames) {
      writeFrame(latestBuf);
    }
    const secNow = Math.floor(elapsedWallSec);
    if (secNow >= lastLogSec + 15 || secNow === Math.floor(opts.duration)) {
      lastLogSec = secNow;
      const pct = ((emittedFrames / totalFrames) * 100).toFixed(1);
      const rawFps = elapsedWallSec > 0.5 ? (uniqueReceivedDuringRec / elapsedWallSec).toFixed(1) : '0.0';
      console.log(
        `[capture-60fps] t=${elapsedWallSec.toFixed(1)}s / ${opts.duration}s (${pct}%) | emitted=${emittedFrames}/${totalFrames} | uniqueCDP=${uniqueReceivedDuringRec} (${rawFps} raw fps)`,
      );
    }
    if (elapsedWallSec >= opts.duration + 0.35 && !finishing) {
      finishing = true;
      resolveCaptureDone();
    }
  }, 40);

  await captureDone;
  clearInterval(heartbeat);

  // Flush final frames cleanly to reach exact totalFrames
  if (latestBuf) {
    while (emittedFrames < totalFrames) {
      writeFrame(latestBuf);
    }
  }

  const wallElapsedSec = (performance.now() - wallRecordStartMs) / 1000;
  await cdp.send('Page.stopScreencast').catch(() => {});
  stdinClosed = true;
  await writeChain;
  ffmpeg.stdin.end();

  await Promise.all([ffmpegDone, browser.close()]);

  // Optional clean libx264 High Profile CRF + Audio master mux pass
  if (needsPostPass) {
    const postArgs = ['-y', '-loglevel', 'warning', '-i', rawCapturePath];
    if (opts.audio) {
      postArgs.push('-i', path.resolve(opts.audio));
    }
    postArgs.push('-map', '0:v:0');
    if (opts.audio) {
      postArgs.push('-map', '1:a:0');
    }
    if (opts.crf !== null) {
      postArgs.push(
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-crf', String(opts.crf),
        '-profile:v', 'high',
        '-level', '4.2',
        '-pix_fmt', 'yuv420p',
        '-r', String(opts.fps),
        '-fps_mode', 'cfr',
        '-g', String(opts.fps * 2),
      );
    } else {
      postArgs.push('-c:v', 'copy');
    }
    if (opts.audio) {
      postArgs.push('-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-ac', '2');
    }
    postArgs.push('-t', opts.duration.toFixed(3), '-movflags', '+faststart', outAbs);
    console.log(`[capture-60fps] Finalizing broadcast MP4 -> ${outAbs}`);
    await runFfmpeg(postArgs, 'finalize');
  }

  // Compute telemetry & verify via ffprobe
  arrivalGapsMs.sort((a, b) => a - b);
  const pctAt = (p) =>
    arrivalGapsMs.length ? +arrivalGapsMs[Math.min(arrivalGapsMs.length - 1, Math.floor(arrivalGapsMs.length * p))].toFixed(2) : 0;

  const probe = ffprobeSummary(outAbs);
  const vStream = probe.streams.find((s) => s.codec_type === 'video');
  const aStream = probe.streams.find((s) => s.codec_type === 'audio');

  const summary = {
    out: outAbs,
    rawCapturePath,
    sizeBytes: fs.statSync(outAbs).size,
    targetDurationSec: opts.duration,
    wallElapsedSec: +wallElapsedSec.toFixed(3),
    targetFrames: totalFrames,
    emittedFrames,
    uniqueCdpFrames: uniqueReceivedDuringRec,
    uniqueWrittenFrames: uniqueWrittenDuringRec,
    avgRawCdpFps: +(uniqueReceivedDuringRec / Math.max(0.001, wallElapsedSec)).toFixed(2),
    p50GapMs: pctAt(0.5),
    p95GapMs: pctAt(0.95),
    p99GapMs: pctAt(0.99),
    avgJpegKB: uniqueReceivedDuringRec ? Math.round(totalJpegBytes / uniqueReceivedDuringRec / 1024) : 0,
    backpressureEvents: droppedBackpressure,
    pageErrors,
    ffprobe: {
      duration: probe.format?.duration,
      video: vStream,
      audio: aStream || null,
    },
  };

  if (opts.stats) {
    const statsAbs = path.resolve(opts.stats);
    fs.mkdirSync(path.dirname(statsAbs), { recursive: true });
    fs.writeFileSync(statsAbs, JSON.stringify(summary, null, 2));
  }

  console.log('[capture-60fps] DONE:', JSON.stringify(summary, null, 2));

  if (pageErrors.length > 0) {
    console.warn(`[capture-60fps] WARNING: ${pageErrors.length} pageErrors observed.`);
  }
}

main().catch((err) => {
  console.error('[capture-60fps] FATAL:', err);
  process.exit(1);
});

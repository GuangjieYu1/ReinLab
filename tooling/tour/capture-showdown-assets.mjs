#!/usr/bin/env node
/**
 * ReinLab Pristine True-60fps Showdown Asset Capture Script
 *
 * Captures 18 lossless 3840x2160 (1920x1080 @ deviceScaleFactor: 2) PNGs from
 * live http://127.0.0.1:5196 using zero-secret Account B showcase login
 * (`POST /__tour/login-showcase`), plus deterministic 180-frame stepped
 * 60fps MapLibre Dalian coastal flight (`expl-dalian-flight-60fps.mp4`).
 *
 * Usage:
 *   node tooling/tour/capture-showdown-assets.mjs [--only 01-rsch-master,05-engr-pass] [--skip-flight] [--flight-only]
 */

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_SCREENS = path.join(REPO_ROOT, 'tooling/tour/promo-remotion/public/showdown/screens');
const OUT_CLIPS = path.join(REPO_ROOT, 'tooling/tour/promo-remotion/public/showdown/clips');
const BASE_URL = process.env.REINLAB_BASE_URL || 'http://127.0.0.1:5196';

const IDS = {
  rsch: '50600bf4-328f-435f-ac89-598baecf8e08',
  curr: 'e91910ff-c0a0-5d24-afb3-68793b302963',
  crtv: '34dfb53f-e4b0-5f07-bcb3-942390f93fcd',
  expl: '75128f56-2750-5ee4-8f5d-22082a58c949',
  engr: 'd3ce0b07-aed2-5c3f-8dbe-8b52cbc3c3dc',
  engrProjectId: 'eng2_d2fecb68',
  engrTaskId: 'TSK-231',
  engrCardId: 'TC-TOUR-01',
};

function parseArgs(argv) {
  let only = null;
  let skipFlight = false;
  let flightOnly = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--only' && argv[i + 1]) {
      only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (argv[i] === '--skip-flight') {
      skipFlight = true;
    } else if (argv[i] === '--flight-only') {
      flightOnly = true;
    }
  }
  return { only, skipFlight, flightOnly };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function injectCleanCaptureCss(page) {
  await page.addStyleTag({
    content: `
      * { scrollbar-width: none !important; }
      *::-webkit-scrollbar { display: none !important; }
      html, body { caret-color: transparent !important; }
    `,
  }).catch(() => {});
}

async function dismissInboxModalOnly(page) {
  // ONLY dismiss inbox scrim if explicitly open — NEVER send blind Escape (which closes Whiteboards / Inspectors!)
  const hadInbox = await page.evaluate(() => {
    const scrim = document.querySelector('.ibx-scrim');
    if (!scrim) return false;
    const later = scrim.querySelector('button.ibx-later');
    if (later instanceof HTMLElement) {
      later.click();
      return true;
    }
    return true;
  }).catch(() => false);
  if (hadInbox) {
    await wait(200);
    const stillOpen = await page.evaluate(() => Boolean(document.querySelector('.ibx-scrim'))).catch(() => false);
    if (stillOpen) {
      await page.keyboard.press('Escape').catch(() => {});
      await wait(160);
    }
  }
}

async function waitForPageReady(page, extraMs = 700) {
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
    const imgs = Array.from(document.querySelectorAll('img'));
    await Promise.all(
      imgs.map((img) => {
        if (img.complete && img.naturalWidth > 0) return Promise.resolve();
        return new Promise((res) => {
          const t = setTimeout(res, 3500);
          img.addEventListener('load', () => { clearTimeout(t); res(); }, { once: true });
          img.addEventListener('error', () => { clearTimeout(t); res(); }, { once: true });
        });
      }),
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }).catch(() => {});
  await injectCleanCaptureCss(page);
  await dismissInboxModalOnly(page);
  if (extraMs > 0) await wait(extraMs);
}

async function clickByText(page, text, rootSelector = 'body') {
  return page.evaluate(({ t, root }) => {
    const container = document.querySelector(root) || document.body;
    const els = Array.from(container.querySelectorAll('button, [role="tab"], [role="menuitem"], a'));
    const match = els.find((el) => {
      if (!(el instanceof HTMLElement)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && (el.textContent || '').includes(t);
    });
    if (match instanceof HTMLElement) {
      match.click();
      return true;
    }
    return false;
  }, { t: text, root: rootSelector });
}

async function saveShot(page, name) {
  const outPath = path.join(OUT_SCREENS, `${name}.png`);
  await page.mouse.move(4, 4).catch(() => {});
  await wait(120);
  await page.screenshot({ path: outPath, type: 'png', animations: 'allow' });
  const stat = fs.statSync(outPath);
  console.log(`  [OK] ${name}.png (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
  return outPath;
}

async function waitForMapLibreSettled(page, maxMs = 10000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const container = document.querySelector('.maplibregl-map');
      if (!container) return { ready: false, reason: 'no-container' };
      const canvas = container.querySelector('canvas.maplibregl-canvas');
      if (!canvas || canvas.width < 100) return { ready: false, reason: 'no-canvas' };
      const nodes = [container, container.parentElement, container.parentElement?.parentElement].filter(Boolean);
      let map = null;
      for (const node of nodes) {
        const fk = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        if (!fk) continue;
        let fiber = node[fk];
        for (let d = 0; d < 12 && fiber && !map; d++) {
          let hook = fiber.memoizedState;
          for (let s = 0; s < 40 && hook && !map; s++) {
            const cur = hook.memoizedState?.current;
            if (cur && typeof cur.getLayer === 'function' && typeof cur.loaded === 'function' && typeof cur.jumpTo === 'function') {
              map = cur;
            }
            hook = hook.next;
          }
          fiber = fiber.return;
        }
      }
      if (!map) return { ready: true, hasMap: false };
      return {
        ready: Boolean(map.isStyleLoaded() && map.areTilesLoaded()),
        hasMap: true,
      };
    }).catch(() => ({ ready: false }));
    if (state.ready) {
      await wait(700);
      return state;
    }
    await wait(300);
  }
  await wait(600);
  return { ready: false, timedOut: true };
}

async function captureSteppedDalianFlight(browser, cookies) {
  console.log('\n[BONUS] Capturing deterministic 180-frame 60fps Dalian MapLibre flight (1920x1080 DPR=1)...');
  const ctx = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
  });
  await ctx.addCookies(cookies);
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);

  try {
    await page.goto(`${BASE_URL}/?preview=workbench&studio=exploration&dossier=${IDS.expl}`, { waitUntil: 'domcontentloaded' });
    await waitForPageReady(page, 1800);
    await clickByText(page, '计划').catch(() => {});
    await page.locator('[data-tour-tab="expl-view-map"]').first().click().catch(() => {});
    await waitForMapLibreSettled(page, 12000);

    const mapHandleInfo = await page.evaluate(() => {
      const container = document.querySelector('.maplibregl-map');
      if (!container) return null;
      const nodes = [container, container.parentElement, container.parentElement?.parentElement].filter(Boolean);
      for (const node of nodes) {
        const fk = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        if (!fk) continue;
        let fiber = node[fk];
        for (let d = 0; d < 12 && fiber; d++) {
          let hook = fiber.memoizedState;
          for (let s = 0; s < 40 && hook; s++) {
            const cur = hook.memoizedState?.current;
            if (cur && typeof cur.jumpTo === 'function' && typeof cur.getCenter === 'function') {
              window.__SHOWDOWN_MAP__ = cur;
              const c = cur.getCenter();
              return { lng: c.lng, lat: c.lat, zoom: cur.getZoom(), pitch: cur.getPitch(), bearing: cur.getBearing() };
            }
            hook = hook.next;
          }
          fiber = fiber.return;
        }
      }
      return null;
    });

    if (!mapHandleInfo) {
      console.log('  [SKIP] MapLibre instance not exposed — skipping stepped flight.');
      return false;
    }
    console.log('  MapLibre instance hooked:', JSON.stringify(mapHandleInfo));

    // Pre-warm tiles along Dalian coastline (Xinghai Park -> Xinghai Square -> Fujiazhuang -> Binhai Rd)
    const startPose = { lng: 121.5600, lat: 38.8820, zoom: 12.8, pitch: 48, bearing: 52 };
    const endPose = { lng: 121.6280, lat: 38.8750, zoom: 13.9, pitch: 58, bearing: 96 };

    for (const frac of [0, 0.25, 0.5, 0.75, 1.0]) {
      await page.evaluate(({ s, e, t }) => {
        const m = window.__SHOWDOWN_MAP__;
        m.jumpTo({
          center: [s.lng + (e.lng - s.lng) * t, s.lat + (e.lat - s.lat) * t],
          zoom: s.zoom + (e.zoom - s.zoom) * t,
          pitch: s.pitch + (e.pitch - s.pitch) * t,
          bearing: s.bearing + (e.bearing - s.bearing) * t,
        });
      }, { s: startPose, e: endPose, t: frac });
      await waitForMapLibreSettled(page, 6000);
    }

    const tmpDir = path.join(OUT_CLIPS, '.tmp-expl-flight');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const totalFrames = 180; // 3.000s @ 60fps
    const easeInOutCubic = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

    await page.evaluate(({ s }) => {
      window.__SHOWDOWN_MAP__.jumpTo({ center: [s.lng, s.lat], zoom: s.zoom, pitch: s.pitch, bearing: s.bearing });
    }, { s: startPose });
    await waitForMapLibreSettled(page, 4000);

    for (let i = 0; i < totalFrames; i++) {
      const u = easeInOutCubic(i / (totalFrames - 1));
      const dLat = Math.sin(u * Math.PI) * 0.003;
      await page.evaluate(({ s, e, u, dLat }) => {
        const m = window.__SHOWDOWN_MAP__;
        m.jumpTo({
          center: [s.lng + (e.lng - s.lng) * u, s.lat + (e.lat - s.lat) * u + dLat],
          zoom: s.zoom + (e.zoom - s.zoom) * u,
          pitch: s.pitch + (e.pitch - s.pitch) * u,
          bearing: s.bearing + (e.bearing - s.bearing) * u,
        });
        return new Promise((resolve) => {
          m.once('render', () => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          m.triggerRepaint();
          setTimeout(resolve, 140);
        });
      }, { s: startPose, e: endPose, u, dLat });

      const frameFile = path.join(tmpDir, `frame_${String(i).padStart(4, '0')}.png`);
      await page.screenshot({ path: frameFile, type: 'png' });
      if (i % 45 === 0 || i === totalFrames - 1) {
        console.log(`  Captured stepped flight frame ${i + 1}/${totalFrames}`);
      }
    }

    const outMp4 = path.join(OUT_CLIPS, 'expl-dalian-flight-60fps.mp4');
    execFileSync('ffmpeg', [
      '-y', '-v', 'error',
      '-framerate', '60',
      '-i', path.join(tmpDir, 'frame_%04d.png'),
      '-vf', 'format=yuv420p',
      '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.2',
      '-crf', '15', '-preset', 'medium', '-g', '15',
      '-r', '60', '-fps_mode', 'cfr',
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-movflags', '+faststart',
      outMp4,
    ], { stdio: 'inherit' });

    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log(`  [OK] Bonus stepped 60fps clip: ${outMp4}`);
    return true;
  } finally {
    await ctx.close();
  }
}

async function main() {
  const { only, skipFlight, flightOnly } = parseArgs(process.argv);
  const want = (name) => !flightOnly && (!only || only.has(name));

  fs.mkdirSync(OUT_SCREENS, { recursive: true });
  fs.mkdirSync(OUT_CLIPS, { recursive: true });

  console.log(`Launching Chromium (1920x1080 @ 2x DPR -> 3840x2160 PNGs) against ${BASE_URL}`);
  const browser = await chromium.launch({
    headless: true,
    channel: 'chrome',
    args: [
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-webgl',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1920,1080',
    ],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 2,
      colorScheme: 'light',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);

    // ── 00. Entry / Aperture (BEFORE login) ──────────────────────────────────
    if (want('00-entry-aperture')) {
      console.log('\n[1/18] Capturing 00-entry-aperture...');
      await page.goto(`${BASE_URL}/?preview=entry&design=mobius&tourLogin=1`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1800);
      await saveShot(page, '00-entry-aperture');
    } else {
      await page.goto(`${BASE_URL}/?preview=entry&design=mobius`, { waitUntil: 'domcontentloaded' });
      await wait(400);
    }

    // ── Zero-Secret Account B Login ──────────────────────────────────────────
    console.log('\n[AUTH] Performing zero-secret Account B showcase login (POST /__tour/login-showcase)...');
    const loginResult = await page.evaluate(async () => {
      const res = await fetch('/__tour/login-showcase', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'X-ReinLab-CSRF': '1' },
        body: '{}',
      });
      return { ok: res.ok, status: res.status };
    });
    if (!loginResult.ok) {
      throw new Error(`Zero-secret showcase login failed with HTTP ${loginResult.status}`);
    }
    console.log(`  [AUTH OK] HTTP ${loginResult.status}`);

    // Pre-bind ENGR dossier -> project eng2_d2fecb68 in localStorage
    await page.evaluate(({ dossierId, projectId }) => {
      const key = 'reinlab-engr-dossier-project-v1';
      let map = {};
      try { map = JSON.parse(localStorage.getItem(key) || '{}'); } catch {}
      map[dossierId] = projectId;
      localStorage.setItem(key, JSON.stringify(map));
    }, { dossierId: IDS.engr, projectId: IDS.engrProjectId });

    // ── 00. Archive Wall ─────────────────────────────────────────────────────
    if (want('00-archive-wall')) {
      console.log('\n[2/18] Capturing 00-archive-wall...');
      await page.goto(`${BASE_URL}/?preview=entry&design=mobius&return=research&file=0`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 2000);
      await saveShot(page, '00-archive-wall');
    }

    // ── 01. RSCH (Swarm / Master / Vault) ────────────────────────────────────
    if (want('01-rsch-swarm')) {
      console.log('\n[3/18] Capturing 01-rsch-swarm...');
      await page.goto(`${BASE_URL}/?preview=workbench&studio=research&dossier=${IDS.rsch}&mode=swarm`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1400);
      await page.locator('[data-tour-tab="rsch-swarm"]').first().click().catch(() => clickByText(page, '群研', '.en-tabs'));
      await waitForPageReady(page, 1200);
      await saveShot(page, '01-rsch-swarm');
    }
    if (want('01-rsch-master')) {
      console.log('\n[4/18] Capturing 01-rsch-master...');
      await page.goto(`${BASE_URL}/?preview=workbench&studio=research&dossier=${IDS.rsch}&mode=master`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1400);
      // Explicitly click `01 定稿` tab so Master Report renders (not Swarm!)
      const clickedMaster = await page.locator('[data-tour-tab="rsch-master"]').first().click({ timeout: 3000 }).then(() => true).catch(() => false);
      if (!clickedMaster) await clickByText(page, '定稿', '.en-tabs, header, nav');
      await waitForPageReady(page, 1600);
      await saveShot(page, '01-rsch-master');
    }
    if (want('01-rsch-vault')) {
      console.log('\n[5/18] Capturing 01-rsch-vault...');
      await page.goto(`${BASE_URL}/?preview=workbench&studio=research&dossier=${IDS.rsch}&mode=vault`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1400);
      await page.locator('[data-tour-tab="rsch-vault"]').first().click().catch(() => clickByText(page, '证据库', '.en-tabs'));
      await waitForPageReady(page, 1200);
      await saveShot(page, '01-rsch-vault');
    }

    // ── 02. CURR (Scout / SkillMap / DeepLearn Whiteboard / Interactive) ─────
    const needCurr = want('02-curr-scout') || want('02-curr-skillmap') || want('02-curr-deeplearn') || want('02-curr-interactive');
    if (needCurr) {
      await page.goto(`${BASE_URL}/?preview=workbench&studio=curriculum&dossier=${IDS.curr}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1800);

      if (want('02-curr-scout')) {
        console.log('\n[6/18] Capturing 02-curr-scout...');
        await page.locator('[data-tour-tab="curr-step02"]').first().click().catch(() => clickByText(page, '搜集'));
        await waitForPageReady(page, 1200);
        await saveShot(page, '02-curr-scout');
      }

      if (want('02-curr-skillmap')) {
        console.log('\n[7/18] Capturing 02-curr-skillmap...');
        await page.locator('[data-tour-tab="curr-step03"]').first().click().catch(() => clickByText(page, '地图'));
        await waitForPageReady(page, 1400);
        await saveShot(page, '02-curr-skillmap');
      }

      if (want('02-curr-deeplearn') || want('02-curr-interactive')) {
        await page.locator('[data-tour-tab="curr-step04"]').first().click().catch(() => clickByText(page, '深度'));
        await waitForPageReady(page, 1800);
      }

      if (want('02-curr-deeplearn')) {
        console.log('\n[8/18] Capturing 02-curr-deeplearn (Excalidraw Whiteboard open)...');
        const openedWb = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('#curr-tutor-body button.curr-wb-open'));
          const vis = btns.filter((b) => b instanceof HTMLElement && b.getBoundingClientRect().width > 1);
          const target = vis[vis.length - 1];
          if (target instanceof HTMLElement) {
            target.scrollIntoView({ block: 'center' });
            target.click();
            return 'inline-wb';
          }
          const mountWb = document.querySelector('#curr-tutor-mounts button.curr-mt-wb-btn, #curr-tutor-mounts button[title*="白板"]');
          if (mountWb instanceof HTMLElement) {
            mountWb.click();
            return 'mount-wb';
          }
          return null;
        });
        console.log('  Whiteboard button clicked:', openedWb);
        await page.waitForSelector('section.curr-wb-panel:not(.curr-an-panel):not(.curr-gm-panel)', { state: 'visible', timeout: 6000 }).catch(() => {});
        await wait(1600);
        await clickByText(page, '立即画完', 'section.curr-wb-panel').catch(() => {});
        await wait(1600);
        const wbVisible = await page.evaluate(() => {
          const p = document.querySelector('section.curr-wb-panel:not(.curr-an-panel):not(.curr-gm-panel)');
          return p ? { open: true, w: p.getBoundingClientRect().width, h: p.getBoundingClientRect().height } : { open: false };
        });
        console.log('  Whiteboard panel state:', JSON.stringify(wbVisible));
        await saveShot(page, '02-curr-deeplearn');
        // Close whiteboard panel cleanly before opening principle machine
        await page.evaluate(() => {
          const close = document.querySelector('section.curr-wb-panel .curr-wb-close');
          if (close instanceof HTMLElement) close.click();
        }).catch(() => {});
        await wait(500);
      }

      if (want('02-curr-interactive')) {
        console.log('\n[9/18] Capturing 02-curr-interactive (动词对齐换边机 / Interactive Principle Machine)...');
        const openedAnat = await page.evaluate(() => {
          const tray = document.querySelector('#curr-tutor-mounts button.curr-mt-anat-btn');
          if (tray instanceof HTMLElement && tray.getBoundingClientRect().width > 1) {
            tray.click();
            return 'tray';
          }
          const inline = document.querySelector('#curr-tutor-body button.curr-an-open');
          if (inline instanceof HTMLElement && inline.getBoundingClientRect().width > 1) {
            inline.scrollIntoView({ block: 'center' });
            inline.click();
            return 'inline';
          }
          return null;
        });
        await wait(500);
        if (openedAnat === 'tray') {
          await page.evaluate(() => {
            const pop = document.querySelector('#curr-mt-anat-pop');
            if (pop && !pop.hasAttribute('hidden')) {
              const items = Array.from(pop.querySelectorAll('.curr-mt-anat-item'));
              const preferred = items.find((el) => (el.textContent || '').includes('动词对齐')) || items[0];
              if (preferred instanceof HTMLElement) preferred.click();
            }
          });
        }
        await page.waitForSelector('section.curr-an-panel, section.curr-wb-panel', { state: 'visible', timeout: 6000 }).catch(() => {});
        await wait(1800);
        const anVisible = await page.evaluate(() => {
          const p = document.querySelector('section.curr-an-panel, section.curr-wb-panel');
          return p ? { open: true, cls: p.className, w: p.getBoundingClientRect().width, h: p.getBoundingClientRect().height } : { open: false };
        });
        console.log('  Interactive Principle Machine state:', openedAnat, JSON.stringify(anVisible));
        await saveShot(page, '02-curr-interactive');
      }
    }

    // ── 03. CRTV (World Bible / 3D Blender Director / Asset Vault) ───────────
    if (want('03-crtv-world')) {
      console.log('\n[10/18] Capturing 03-crtv-world...');
      await page.evaluate(() => localStorage.setItem('creative-shell:face', 'world'));
      await page.goto(`${BASE_URL}/?preview=workbench&studio=creative&dossier=${IDS.crtv}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1600);
      await page.locator('[data-tour-tab="crtv-world-wall"]').first().click().catch(() => {});
      await waitForPageReady(page, 1000);
      await saveShot(page, '03-crtv-world');
    }

    if (want('03-crtv-3d-director')) {
      console.log('\n[11/18] Capturing 03-crtv-3d-director (Shot #6 / #8 3D Blender Director + Inspector)...');
      await page.evaluate(() => localStorage.setItem('creative-shell:face', 'video'));
      await page.goto(`${BASE_URL}/?preview=workbench&studio=creative&dossier=${IDS.crtv}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 2400);

      // Select Shot #6 (index 5 in `.lv-shots li` or text `06` / `中华海洋文明`)
      const shotInfo = await page.evaluate(() => {
        const lis = Array.from(document.querySelectorAll('.lv-shots li'));
        const byAttr = lis.find((li) => li.getAttribute('data-tour-shot') === '6');
        const byText = lis.find((li) => (li.textContent || '').includes('中华海洋文明') || (li.textContent || '').includes('06'));
        const target = byAttr || byText || lis[5];
        if (target instanceof HTMLElement) {
          const btn = target.querySelector('button') || target;
          if (btn instanceof HTMLElement) btn.click();
          return { count: lis.length, clicked: (target.textContent || '').trim().slice(0, 40) };
        }
        return { count: lis.length, clicked: null };
      });
      console.log('  Selected CRTV shot:', JSON.stringify(shotInfo));
      await wait(3200);

      // Ensure 3D stage mode + 编辑视角
      await clickByText(page, '3D', '.lv-stage-tabs, .lv-bar, .lv-head').catch(() => {});
      await wait(450);
      await clickByText(page, '编辑视角', '.lv-bar, .lv-head').catch(() => {});
      await wait(450);

      // Open Inspector (`精调参数`) — do NOT press Escape afterwards!
      const inspState = await page.evaluate(() => {
        const btn = document.querySelector('[data-tour-action="crtv-inspector"]') ||
          Array.from(document.querySelectorAll('.lv-bar button')).find((b) => (b.textContent || '').includes('精调参数'));
        if (btn instanceof HTMLElement) {
          if (btn.getAttribute('aria-pressed') !== 'true') btn.click();
          return { found: true, pressedAfter: btn.getAttribute('aria-pressed') };
        }
        return { found: false };
      });
      console.log('  CRTV inspector button:', JSON.stringify(inspState));
      await wait(900);

      // Click `看全部` (`fit()`) to frame Shot #6 exhibition hall + orange camera frustum + actor cleanly
      const moreClicked = await page.evaluate(() => {
        const more = document.querySelector('.lv-more button[aria-label="更多操作"]');
        if (more instanceof HTMLElement) { more.click(); return true; }
        return false;
      });
      if (moreClicked) {
        await wait(240);
        await clickByText(page, '看全部', '.lv-more-menu').catch(() => {});
      }
      await wait(2200);
      await saveShot(page, '03-crtv-3d-director');
    }

    if (want('03-crtv-vault')) {
      console.log('\n[12/18] Capturing 03-crtv-vault...');
      await page.evaluate(() => localStorage.setItem('creative-shell:face', 'vault'));
      await page.goto(`${BASE_URL}/?preview=workbench&studio=creative&dossier=${IDS.crtv}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1800);
      await saveShot(page, '03-crtv-vault');
    }

    // ── 04. EXPL (Dalian MapLibre Plan / 3D Whitebox / Review) ───────────────
    const needExpl = want('04-expl-map') || want('04-expl-whitebox') || want('04-expl-review');
    if (needExpl) {
      await page.goto(`${BASE_URL}/?preview=workbench&studio=exploration&dossier=${IDS.expl}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 1800);

      if (want('04-expl-map')) {
        console.log('\n[13/18] Capturing 04-expl-map...');
        await clickByText(page, '计划').catch(() => {});
        await page.locator('[data-tour-tab="expl-view-map"]').first().click().catch(() => {});
        await waitForMapLibreSettled(page, 12000);
        await page.locator('[data-tour-action="expl-stop-0"], [data-tour-target="expl-stop-0"], .ex-list button').first().click().catch(() => {});
        await waitForMapLibreSettled(page, 5000);
        await waitForPageReady(page, 800);
        await saveShot(page, '04-expl-map');
      }

      if (want('04-expl-whitebox')) {
        console.log('\n[14/18] Capturing 04-expl-whitebox (1,016-building 3D Whitebox)...');
        await clickByText(page, '机位');
        await wait(900);
        const spot0 = page.locator('[data-tour-action="expl-spot-card-0"]').first();
        if (await spot0.isVisible().catch(() => false)) {
          await spot0.click();
          await wait(700);
        }
        const openWb = page.locator('[data-tour-action="expl-open-whitebox"]').first();
        if (await openWb.isVisible().catch(() => false)) {
          await openWb.click();
        } else {
          await clickByText(page, '打开白模');
        }
        await page.waitForSelector('.exw-stage canvas', { state: 'visible', timeout: 15000 }).catch(() => {});
        await wait(3400);
        // Set golden afternoon sunlight (16:05 = 965 min) so crisp shadows cast across 1,016 buildings
        await page.evaluate(() => {
          const slider = document.querySelector('input.exw-time[aria-label="时间"]');
          if (slider instanceof HTMLInputElement) {
            const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            desc?.set?.call(slider, '965');
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const exw = document.querySelector('.exw');
          if (exw instanceof HTMLElement) exw.scrollIntoView({ block: 'center' });
        });
        await wait(2000);
        await saveShot(page, '04-expl-whitebox');
      }

      if (want('04-expl-review')) {
        console.log('\n[15/18] Capturing 04-expl-review (Staged Travelogue & Photos)...');
        await clickByText(page, '回顾');
        await waitForPageReady(page, 2000);
        await saveShot(page, '04-expl-review');
      }
    }

    // ── 05. ENGR (Blueprint / 3-Lane Kanban + Diff / Verification PASS) ──────
    const needEngr = want('05-engr-blueprint') || want('05-engr-kanban') || want('05-engr-pass');
    if (needEngr) {
      await page.goto(`${BASE_URL}/?preview=workbench&studio=engineering&dossier=${IDS.engr}`, { waitUntil: 'domcontentloaded' });
      await waitForPageReady(page, 2200);

      if (want('05-engr-blueprint')) {
        console.log('\n[16/18] Capturing 05-engr-blueprint (26-Repo ARCHIFY Blueprint)...');
        await clickByText(page, '地图', '.en-tabs, header, nav').catch(() => {});
        await waitForPageReady(page, 2200);
        await saveShot(page, '05-engr-blueprint');
      }

      if (want('05-engr-kanban')) {
        console.log('\n[17/18] Capturing 05-engr-kanban (Autonomous 3-Lane Kanban + TSK-231 Diff)...');
        await clickByText(page, '落地', '.en-tabs, header, nav');
        await waitForPageReady(page, 1800);
        await page.evaluate((taskId) => {
          const cards = Array.from(document.querySelectorAll('.enlive-board article.enlive-card'));
          const card = cards.find((c) => (c.textContent || '').includes(taskId)) || cards[0];
          if (card instanceof HTMLElement) card.click();
        }, IDS.engrTaskId);
        await wait(700);
        const tabClicked = await page.evaluate(() => {
          const board = document.querySelector('.enlive-board');
          const insp = board?.nextElementSibling instanceof HTMLElement ? board.nextElementSibling : document;
          const btns = Array.from(insp.querySelectorAll('.enlive-bar-right > button, button'));
          // Prefer `执行日志` (rich execution trace rows) or `阶段轨迹` since merged TSK-231 has empty worktree diff
          const hit =
            btns.find((b) => b instanceof HTMLElement && (b.textContent || '').trim() === '执行日志') ||
            btns.find((b) => b instanceof HTMLElement && (b.textContent || '').trim() === '阶段轨迹') ||
            btns.find((b) => b instanceof HTMLElement && (b.textContent || '').trim() === 'Git Diff');
          if (hit instanceof HTMLElement) {
            hit.click();
            return (hit.textContent || '').trim();
          }
          return null;
        });
        console.log('  Clicked Kanban inspector tab:', tabClicked);
        await wait(1400);
        await saveShot(page, '05-engr-kanban');
      }

      if (want('05-engr-pass')) {
        console.log('\n[18/18] Capturing 05-engr-pass (Live Verification Admin Matrix + TC-TOUR-01 PASS)...');
        await clickByText(page, '验收', '.en-tabs, header, nav');
        await waitForPageReady(page, 2000);

        await page.evaluate(() => {
          const m = document.querySelector('.enlive-modal-backdrop .enlive-modal-head button');
          if (m instanceof HTMLElement) m.click();
        }).catch(() => {});
        await wait(300);

        await page.evaluate(() => {
          const sel = document.querySelector('.enlive-verify-chrome select');
          if (sel instanceof HTMLSelectElement && sel.value !== 'admin') {
            if (Array.from(sel.options).some((o) => o.value === 'admin')) {
              const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
              desc?.set?.call(sel, 'admin');
              sel.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
        }).catch(() => {});
        await wait(1400);

        await page.evaluate((cardId) => {
          const cards = Array.from(document.querySelectorAll('.enlive-verify-side article.enlive-card'));
          const card = cards.find((c) => (c.textContent || '').includes(cardId)) || cards[0];
          if (card instanceof HTMLElement) {
            card.scrollIntoView({ block: 'center' });
            if (card.dataset.active !== 'true') card.click();
          }
        }, IDS.engrCardId);
        await wait(800);

        // Wait for iframe mount and auto-login via Playwright native Frame fill (zero hardcoded secrets, never logged!)
        const frameEl = await page.waitForSelector('iframe.enlive-verify-iframe', { state: 'visible', timeout: 10000 }).catch(() => null);
        const frame = frameEl ? await frameEl.contentFrame() : null;
        if (frame) {
          await frame.waitForLoadState('domcontentloaded').catch(() => {});
          await wait(1200);
          const pwdVisible = await frame.locator('input[type="password"]').first().isVisible().catch(() => false);
          if (pwdVisible) {
            // Fetch loopback auto-login credentials in browser memory without logging them
            const cred = await page.evaluate(async (projectId) => {
              const res = await fetch(`/engr-api/projects/${encodeURIComponent(projectId)}/verify/auto-login-credentials`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              });
              if (!res.ok) return null;
              const j = await res.json();
              return j?.available && j.username && j.password ? { u: String(j.username), p: String(j.password) } : null;
            }, IDS.engrProjectId);
            if (cred) {
              const userInput = frame.locator('input.uni-input-input[type="text"], input[type="text"]').first();
              const pwdInput = frame.locator('input.uni-input-input[type="password"], input[type="password"]').first();
              await userInput.click();
              await userInput.fill(cred.u);
              await pwdInput.click();
              await pwdInput.fill(cred.p);
              await wait(250);
              const submitBtn = frame.locator('uni-button.login-submit, button[type="submit"]').first();
              if (await submitBtn.isVisible().catch(() => false)) {
                await submitBtn.click();
              } else {
                await pwdInput.press('Enter');
              }
              // Wait for password field to disappear (authenticated)
              await frame.locator('input[type="password"]').first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
              await wait(1200);
            }
          }
          // Navigate authenticated iframe directly to `/pages/product/markup`
          await frame.evaluate(() => {
            if (!String(window.location.hash || '').includes('/pages/product/markup')) {
              window.location.hash = '#/pages/product/markup';
            }
          }).catch(() => {});
          // Wait until admin matrix rows load (`加载中` gone)
          for (let i = 0; i < 20; i++) {
            const state = await frame.evaluate(() => ({
              hash: window.location.hash || '',
              hasPwd: Boolean(document.querySelector('input[type="password"]')),
              txtLen: (document.body?.innerText || '').trim().length,
              loading: (document.body?.innerText || '').includes('加载中'),
            })).catch(() => ({ hash: '', hasPwd: true, txtLen: 0, loading: true }));
            if (!state.hasPwd && state.txtLen > 60 && !state.loading) {
              console.log('  ENGR Face 04 iframe authenticated:', JSON.stringify({ hash: state.hash, txtLen: state.txtLen }));
              break;
            }
            await wait(350);
          }
        }
        await wait(1400);
        await saveShot(page, '05-engr-pass');
      }
    }

    // ── BONUS: Fast 1080p DPR=1 Stepped 180-frame MapLibre Coastal Flight ────
    if (!skipFlight && (!only || flightOnly)) {
      const cookies = await context.cookies();
      await captureSteppedDalianFlight(browser, cookies).catch((err) => {
        console.warn('  [WARN] Stepped flight skipped:', err.message);
      });
    }

    console.log('\n[DONE] Capture pass completed.');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});

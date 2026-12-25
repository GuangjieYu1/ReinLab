/**
 * ReinLab Cinematic Walkthrough v6 (Tri-Language Red Queen Female + Cinema Focus) — Web Audio API Engine
 *
 * Manages:
 *  - Master tour clock synchronized to AudioContext.currentTime (zero drift vs VO/BGM)
 *  - Tri-language VO switching (`zh` Red Queen <-> `en` Red Queen <-> `ja` EVA NERV) via `setLang()`
 *    without ever interrupting or resetting BGM
 *  - 112 BPM D Dorian Rhine-Lab score (/tour/custom-bgm.mp3 -> /tour/bgm.mp3 -> procedural fallback)
 *  - Smooth low-pass filter sweep (18 kHz <-> 440 Hz over 0.35s) for Act 08 Open-Jaw signal suspension
 *  - Composable BGM ducking: automatic VO ducking (0.38 speaking -> 0.78 idle) + explicit live-media `setDuck(gain, fadeMs)`
 *  - Architectural & cinema-grade Web Audio SFX (click, key, enter, shutter, extract, transit, tear, glitch, resolve, 3D orbit whoosh, open-jaw cut)
 */

import { TOUR_ALL_VO_URLS_BY_LANG, type TourLang } from './script';

export type { TourLang };

const BGM_DUCK_SPEAKING = 0.38;
const BGM_DUCK_IDLE = 0.78;
const FILTER_OPEN_HZ = 18000;
const FILTER_MUFFLED_HZ = 440;
const BGM_BPM = 112;
const BGM_BEAT_SEC = 60 / BGM_BPM;

function mapVoUrlForLang(url: string, lang: TourLang): string {
  const match = /^\/tour\/(?:(?:zh|ja)\/)?(vo-[^/]+\.mp3)$/.exec(url);
  if (!match) return url;
  const file = match[1];
  if (lang === 'zh') return `/tour/zh/${file}`;
  if (lang === 'ja') return `/tour/ja/${file}`;
  return `/tour/${file}`;
}

type AudioCtxCtor = typeof AudioContext;

function getAudioContextCtor(): AudioCtxCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioCtxCtor; webkitAudioContext?: AudioCtxCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export interface TourAudioOptions {
  bgmUrl?: string;
  customBgmUrl?: string;
  muted?: boolean;
  lang?: TourLang;
}

export class TourAudioEngine {
  private readonly bgmUrl: string;
  private readonly customBgmUrl: string;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private bgmFilter: BiquadFilterNode | null = null;
  private bgmDuckGain: GainNode | null = null;
  private voGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;

  private bgmBuffer: AudioBuffer | null = null;
  private bgmLoadPromise: Promise<AudioBuffer | null> | null = null;
  private bgmSource: AudioBufferSourceNode | null = null;
  private bgmUsingProcedural = false;
  private proceduralTimer: number | null = null;
  private proceduralStep = 0;

  private voCache = new Map<string, AudioBuffer>();
  private voInflight = new Map<string, Promise<AudioBuffer | null>>();
  private voSource: AudioBufferSourceNode | null = null;
  private voToken = 0;
  private activeVoUrl: string | null = null;
  private activeVoStartTimelineSec = 0;
  private activeVoDurationSec = 0;

  private playing = false;
  private paused = false;
  private muted = false;
  private muffled = false;
  private lang: TourLang = 'zh';
  private voSpeaking = false;
  private externalDuckGain: number | null = null;

  // Master timeline clock (seconds from start of walkthrough)
  private timelineBaseSec = 0;
  private ctxAnchorSec = 0;
  private perfAnchorMs = 0;

  constructor(opts: TourAudioOptions = {}) {
    this.bgmUrl = opts.bgmUrl ?? '/tour/bgm.mp3';
    this.customBgmUrl = opts.customBgmUrl ?? '/tour/custom-bgm.mp3';
    this.muted = opts.muted ?? false;
    this.lang = opts.lang ?? 'zh';
  }

  /** Lazily create and wire the Web Audio graph. Safe to call multiple times. */
  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;

    const ctx = new Ctor();
    const masterGain = ctx.createGain();
    masterGain.gain.value = this.muted ? 0 : 1;
    masterGain.connect(ctx.destination);

    const bgmFilter = ctx.createBiquadFilter();
    bgmFilter.type = 'lowpass';
    bgmFilter.frequency.value = this.muffled ? FILTER_MUFFLED_HZ : FILTER_OPEN_HZ;
    bgmFilter.Q.value = this.muffled ? 2.4 : 0.9;

    const bgmDuckGain = ctx.createGain();
    bgmDuckGain.gain.value = BGM_DUCK_IDLE;

    bgmFilter.connect(bgmDuckGain);
    bgmDuckGain.connect(masterGain);

    const voGain = ctx.createGain();
    voGain.gain.value = 1.0;
    voGain.connect(masterGain);

    const sfxGain = ctx.createGain();
    sfxGain.gain.value = 0.62;
    sfxGain.connect(masterGain);

    this.ctx = ctx;
    this.masterGain = masterGain;
    this.bgmFilter = bgmFilter;
    this.bgmDuckGain = bgmDuckGain;
    this.voGain = voGain;
    this.sfxGain = sfxGain;
    return ctx;
  }

  private async resumeContextIfNeeded(): Promise<void> {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Autoplay policy blocked; timeline still ticks via performance.now() fallback.
      }
    }
  }

  private async fetchAndDecode(url: string): Promise<AudioBuffer | null> {
    const ctx = this.ensureContext();
    if (!ctx) return null;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') ?? '';
      // Avoid decoding SPA HTML fallback responses as audio
      if (contentType.includes('text/html')) return null;
      const arr = await res.arrayBuffer();
      if (arr.byteLength < 256) return null;
      return await ctx.decodeAudioData(arr);
    } catch {
      return null;
    }
  }

  private loadBgm(): Promise<AudioBuffer | null> {
    if (this.bgmBuffer) return Promise.resolve(this.bgmBuffer);
    if (this.bgmLoadPromise) return this.bgmLoadPromise;

    this.bgmLoadPromise = (async () => {
      // Check optional user override first, then bundled Rhine-Lab score
      const custom = await this.fetchAndDecode(this.customBgmUrl);
      if (custom) {
        this.bgmBuffer = custom;
        return custom;
      }
      const primary = await this.fetchAndDecode(this.bgmUrl);
      if (primary) {
        this.bgmBuffer = primary;
        return primary;
      }
      return null;
    })();
    return this.bgmLoadPromise;
  }

  /** Preload BGM and optionally a list of VO URLs ahead of playback. */
  async preload(voUrls: readonly string[] = []): Promise<void> {
    this.ensureContext();
    const urls = voUrls.length > 0 ? voUrls : TOUR_ALL_VO_URLS_BY_LANG[this.lang];
    const tasks: Promise<unknown>[] = [this.loadBgm()];
    for (const url of urls) {
      tasks.push(this.loadVoiceBuffer(url));
    }
    await Promise.allSettled(tasks);
  }

  /** Preload VO track URLs only (without re-touching BGM). */
  async preloadVoices(voUrls: readonly string[]): Promise<void> {
    this.ensureContext();
    await Promise.allSettled(voUrls.map((url) => this.loadVoiceBuffer(url)));
  }

  getLang(): TourLang {
    return this.lang;
  }

  /**
   * Hot-switches the active VO language pack (`zh` <-> `en` <-> `ja`), preloads the target VO URLs,
   * and seamlessly swaps any currently speaking VO clip at its current offset WITHOUT
   * ever resetting or interrupting BGM or the master timeline clock.
   */
  setLang(lang: TourLang, preloadUrls?: readonly string[]): void {
    const prevLang = this.lang;
    this.lang = lang;
    const urlsToPreload = preloadUrls ?? TOUR_ALL_VO_URLS_BY_LANG[lang];
    void this.preloadVoices(urlsToPreload);

    if (prevLang === lang || !this.activeVoUrl) return;

    const nextUrl = mapVoUrlForLang(this.activeVoUrl, lang);
    if (nextUrl === this.activeVoUrl) return;

    if (this.playing && !this.paused && this.voSource) {
      const elapsedInClip = Math.max(0, this.getCurrentTime() - this.activeVoStartTimelineSec);
      void this.playVoice(nextUrl, elapsedInClip);
    } else {
      // Paused or awaiting resume: update target URL so resume() continues in the new language
      this.activeVoUrl = nextUrl;
    }
  }

  private loadVoiceBuffer(url: string): Promise<AudioBuffer | null> {
    const cached = this.voCache.get(url);
    if (cached) return Promise.resolve(cached);
    const inflight = this.voInflight.get(url);
    if (inflight) return inflight;

    const p = this.fetchAndDecode(url).then((buf) => {
      this.voInflight.delete(url);
      if (buf) this.voCache.set(url, buf);
      return buf;
    });
    this.voInflight.set(url, p);
    return p;
  }

  /** Current synchronized playback position in seconds. */
  getCurrentTime(): number {
    if (!this.playing || this.paused) {
      return this.timelineBaseSec;
    }
    if (this.ctx && this.ctx.state === 'running') {
      return Math.max(0, this.timelineBaseSec + (this.ctx.currentTime - this.ctxAnchorSec));
    }
    const elapsedSec = (performance.now() - this.perfAnchorMs) / 1000;
    return Math.max(0, this.timelineBaseSec + elapsedSec);
  }

  isPlaying(): boolean {
    return this.playing && !this.paused;
  }

  isMuted(): boolean {
    return this.muted;
  }

  isMuffled(): boolean {
    return this.muffled;
  }

  getDuckGain(): number | null {
    return this.externalDuckGain;
  }

  private syncAnchors(timelineSec: number): void {
    this.timelineBaseSec = Math.max(0, timelineSec);
    this.ctxAnchorSec = this.ctx ? this.ctx.currentTime : 0;
    this.perfAnchorMs = performance.now();
  }

  /** Start (or restart) BGM & master clock from `atSec`. Call inside a user gesture to unlock audio. */
  async start(atSec = 0): Promise<void> {
    this.stopSourcesOnly();
    this.ensureContext();
    await this.resumeContextIfNeeded();

    this.playing = true;
    this.paused = false;
    this.syncAnchors(atSec);
    this.applyMuteImmediate();

    const buf = await this.loadBgm();
    // Guard against stop/pause occurring while loading
    if (!this.playing || this.paused) return;

    // Resync offset to current clock so BGM stays phase-locked even if load took 80ms
    const nowTimeline = this.getCurrentTime();
    if (buf) {
      this.startBgmSource(buf, nowTimeline);
    } else {
      this.startProceduralPulse();
    }
  }

  private startBgmSource(buf: AudioBuffer, timelineSec: number): void {
    const ctx = this.ctx;
    const filter = this.bgmFilter;
    if (!ctx || !filter) return;

    this.stopBgmSource();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(filter);

    const offset = buf.duration > 0 ? ((timelineSec % buf.duration) + buf.duration) % buf.duration : 0;
    src.start(0, offset);
    this.bgmSource = src;
    this.bgmUsingProcedural = false;
  }

  private stopBgmSource(): void {
    if (this.bgmSource) {
      try {
        this.bgmSource.stop();
        this.bgmSource.disconnect();
      } catch {
        // Ignore already-stopped source
      }
      this.bgmSource = null;
    }
    this.stopProceduralPulse();
  }

  /** Graceful fallback: subtle 112 BPM Rhine Lab pulse if bgm.mp3 cannot be fetched/decoded. */
  private startProceduralPulse(): void {
    this.stopProceduralPulse();
    if (typeof window === 'undefined' || !this.ctx || !this.bgmFilter) return;
    this.bgmUsingProcedural = true;
    const stepMs = (BGM_BEAT_SEC / 2) * 1000; // 8th-note grid

    const tick = () => {
      if (!this.playing || this.paused || !this.ctx || !this.bgmFilter) return;
      const now = this.ctx.currentTime;
      const step = this.proceduralStep++;

      // Warm sub-pulse on quarter beats
      if (step % 2 === 0) {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(110, now);
        osc.frequency.exponentialRampToValueAtTime(48, now + 0.07);
        g.gain.setValueAtTime(0.24, now);
        g.gain.exponentialRampToValueAtTime(0.0008, now + 0.18);
        osc.connect(g);
        g.connect(this.bgmFilter);
        osc.start(now);
        osc.stop(now + 0.2);
      }

      // Subtle glassy D-minor harmonic ping every bar
      if (step % 8 === 0) {
        const notes = [293.66, 349.23, 329.63, 261.63];
        const freq = notes[Math.floor(step / 8) % notes.length];
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now);
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime(0.08, now + 0.08);
        g.gain.exponentialRampToValueAtTime(0.0008, now + 0.9);
        osc.connect(g);
        g.connect(this.bgmFilter);
        osc.start(now);
        osc.stop(now + 0.95);
      }
    };

    tick();
    this.proceduralTimer = window.setInterval(tick, stepMs);
  }

  private stopProceduralPulse(): void {
    if (this.proceduralTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.proceduralTimer);
      this.proceduralTimer = null;
    }
    this.bgmUsingProcedural = false;
  }

  private resolveTargetBgmGain(): number {
    const voTarget = this.voSpeaking ? BGM_DUCK_SPEAKING : BGM_DUCK_IDLE;
    if (this.externalDuckGain === null) return voTarget;
    return this.voSpeaking ? Math.min(voTarget, this.externalDuckGain) : this.externalDuckGain;
  }

  private applyBgmDuck(rampSec: number): void {
    const ctx = this.ctx;
    const gain = this.bgmDuckGain;
    if (!ctx || !gain) return;
    const now = ctx.currentTime;
    const target = this.resolveTargetBgmGain();
    const ramp = Math.max(0.02, rampSec);
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(target, now + ramp);
  }

  private setDucking(speaking: boolean): void {
    this.voSpeaking = speaking;
    this.applyBgmDuck(speaking ? 0.16 : 0.34);
  }

  /**
   * Explicitly ducks BGM for live in-app media (e.g. CURR `朗读本页` TTS, CRTV Shot 08 video,
   * ENGR architecture explainer MP4) without conflicting with automatic VO ducking.
   * Pass `null` (or >= 0.78) to smoothly release back to automatic VO/idle gain.
   */
  setDuck(gain: number | null, fadeMs = 260): void {
    if (gain === null || !Number.isFinite(gain) || gain >= BGM_DUCK_IDLE) {
      this.externalDuckGain = null;
    } else {
      this.externalDuckGain = Math.max(0, gain);
    }
    this.applyBgmDuck(Math.max(20, fadeMs) / 1000);
  }

  /**
   * Play a voiceover MP3 clip, automatically ducking BGM while speaking.
   * Safe if called repeatedly on seek; cancels any prior VO cleanly.
   * Automatically maps `/tour/vo-*.mp3` <-> `/tour/zh/vo-*.mp3` <-> `/tour/ja/vo-*.mp3` to match active `lang`.
   */
  async playVoice(url: string, offsetSec = 0): Promise<void> {
    this.ensureContext();
    await this.resumeContextIfNeeded();

    const resolvedUrl = mapVoUrlForLang(url, this.lang);
    const token = ++this.voToken;
    this.stopVoiceSourceOnly();

    const buf = await this.loadVoiceBuffer(resolvedUrl);
    if (!buf || token !== this.voToken || !this.playing || this.paused) {
      return;
    }

    const clampedOffset = Math.max(0, offsetSec);
    if (clampedOffset >= buf.duration - 0.05) {
      this.activeVoUrl = null;
      this.setDucking(false);
      return;
    }

    const ctx = this.ctx;
    const voGain = this.voGain;
    if (!ctx || !voGain) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(voGain);

    this.voSource = src;
    this.activeVoUrl = resolvedUrl;
    this.activeVoStartTimelineSec = this.getCurrentTime() - clampedOffset;
    this.activeVoDurationSec = buf.duration;

    this.setDucking(true);

    src.onended = () => {
      if (this.voToken === token) {
        this.voSource = null;
        this.activeVoUrl = null;
        this.setDucking(false);
      }
    };

    try {
      src.start(0, clampedOffset);
    } catch {
      if (this.voToken === token) {
        this.voSource = null;
        this.activeVoUrl = null;
        this.setDucking(false);
      }
    }
  }

  private stopVoiceSourceOnly(): void {
    if (this.voSource) {
      this.voSource.onended = null;
      try {
        this.voSource.stop();
        this.voSource.disconnect();
      } catch {
        // Ignore already-stopped source
      }
      this.voSource = null;
    }
  }

  stopVoice(): void {
    this.voToken++;
    this.stopVoiceSourceOnly();
    this.activeVoUrl = null;
    this.setDucking(false);
  }

  /**
   * Smoothly sweeps BGM low-pass filter between 18 kHz (clear) and 440 Hz (muffled)
   * over `durationSec` (default 0.35s) for the Act 08 Open-Jaw signal suspension.
   */
  setMuffled(muffled: boolean, durationSec = 0.35): void {
    this.muffled = muffled;
    const ctx = this.ctx;
    const filter = this.bgmFilter;
    if (!ctx || !filter) return;

    const now = ctx.currentTime;
    const targetFreq = muffled ? FILTER_MUFFLED_HZ : FILTER_OPEN_HZ;
    const targetQ = muffled ? 2.4 : 0.9;
    const curFreq = Math.max(40, filter.frequency.value);

    filter.frequency.cancelScheduledValues(now);
    filter.frequency.setValueAtTime(curFreq, now);
    filter.frequency.exponentialRampToValueAtTime(targetFreq, now + Math.max(0.02, durationSec));

    filter.Q.cancelScheduledValues(now);
    filter.Q.setValueAtTime(filter.Q.value, now);
    filter.Q.linearRampToValueAtTime(targetQ, now + Math.max(0.02, durationSec));
  }

  pause(): void {
    if (!this.playing || this.paused) return;
    const current = this.getCurrentTime();
    this.paused = true;
    this.timelineBaseSec = current;
    this.stopBgmSource();
    this.stopVoiceSourceOnly();
    this.voToken++;
    this.setDucking(false);
  }

  async resume(): Promise<void> {
    if (!this.playing || !this.paused) return;
    await this.resumeContextIfNeeded();
    this.paused = false;
    this.syncAnchors(this.timelineBaseSec);

    if (this.bgmBuffer) {
      this.startBgmSource(this.bgmBuffer, this.timelineBaseSec);
    } else if (this.bgmUsingProcedural || !this.bgmLoadPromise) {
      const buf = await this.loadBgm();
      if (!this.playing || this.paused) return;
      if (buf) this.startBgmSource(buf, this.getCurrentTime());
      else this.startProceduralPulse();
    }

    // Resume interrupted VO clip from its exact offset if still within clip duration
    if (this.activeVoUrl) {
      const offset = this.timelineBaseSec - this.activeVoStartTimelineSec;
      if (offset >= 0 && offset < this.activeVoDurationSec - 0.1) {
        void this.playVoice(this.activeVoUrl, offset);
      } else {
        this.activeVoUrl = null;
      }
    }
  }

  /** Jump master clock and BGM seamlessly to `sec`. Director re-triggers VO for the target act. */
  seek(sec: number): void {
    const target = Math.max(0, sec);
    this.externalDuckGain = null;
    this.stopVoice();
    this.syncAnchors(target);

    if (this.playing && !this.paused) {
      if (this.bgmBuffer) {
        this.startBgmSource(this.bgmBuffer, target);
      }
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyMuteImmediate();
  }

  private applyMuteImmediate(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
    this.masterGain.gain.linearRampToValueAtTime(this.muted ? 0 : 1, now + 0.04);
  }

  private stopSourcesOnly(): void {
    this.stopBgmSource();
    this.voToken++;
    this.stopVoiceSourceOnly();
    this.activeVoUrl = null;
    this.externalDuckGain = null;
    this.setDucking(false);
  }

  stop(): void {
    this.playing = false;
    this.paused = false;
    this.stopSourcesOnly();
    this.setMuffled(false, 0.05);
    this.timelineBaseSec = 0;
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.masterGain = null;
    this.bgmFilter = null;
    this.bgmDuckGain = null;
    this.voGain = null;
    this.sfxGain = null;
    this.voCache.clear();
    this.voInflight.clear();
    this.bgmBuffer = null;
    this.bgmLoadPromise = null;
  }

  // ---------------------------------------------------------------------------
  // Synthesized Rhine-Lab Architectural UI SFX
  // ---------------------------------------------------------------------------

  private readyForSfx(): { ctx: AudioContext; out: GainNode; now: number } | null {
    if (this.muted) return null;
    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return null;
    return { ctx, out: this.sfxGain, now: ctx.currentTime };
  }

  /** Crisp architectural micro-switch click (tab/control press). */
  sfxClick(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(2200, now);
    osc.frequency.exponentialRampToValueAtTime(680, now + 0.022);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.028);

    osc.connect(gain);
    gain.connect(out);
    osc.start(now);
    osc.stop(now + 0.032);
  }

  /** Subtle mechanical keystroke tap for live typing. */
  sfxKey(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    const jitter = 0.92 + Math.random() * 0.16;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1480 * jitter, now);
    osc.frequency.exponentialRampToValueAtTime(420 * jitter, now + 0.016);
    gain.gain.setValueAtTime(0.12, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.02);

    osc.connect(gain);
    gain.connect(out);
    osc.start(now);
    osc.stop(now + 0.024);
  }

  /**
   * Crisp tactile mechanical Enter key bottom-out + soft Rhine-Lab digital confirmation ping
   * for `simulate-chat-turn` (`↵ ENTER · SENT`).
   */
  sfxEnter(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    // 1. Deeper tactile mechanical Enter keycap thock (340Hz -> 92Hz)
    const thock = ctx.createOscillator();
    const thockGain = ctx.createGain();
    thock.type = 'triangle';
    thock.frequency.setValueAtTime(340, now);
    thock.frequency.exponentialRampToValueAtTime(92, now + 0.032);
    thockGain.gain.setValueAtTime(0.24, now);
    thockGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.042);
    thock.connect(thockGain);
    thockGain.connect(out);
    thock.start(now);
    thock.stop(now + 0.046);

    // 2. Crisp mechanical stem click transient (2150Hz -> 760Hz)
    const click = ctx.createOscillator();
    const clickGain = ctx.createGain();
    click.type = 'sine';
    click.frequency.setValueAtTime(2150, now);
    click.frequency.exponentialRampToValueAtTime(760, now + 0.014);
    clickGain.gain.setValueAtTime(0.14, now);
    clickGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.018);
    click.connect(clickGain);
    clickGain.connect(out);
    click.start(now);
    click.stop(now + 0.022);

    // 3. Soft digital send confirmation ping (A5 -> D6 rising architectural interval)
    const pings = [
      { freq: 880.0, delay: 0.028, peak: 0.095, dur: 0.14 },
      { freq: 1174.66, delay: 0.068, peak: 0.085, dur: 0.18 },
    ];
    for (const p of pings) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(p.freq, now + p.delay);
      g.gain.setValueAtTime(0.0008, now + p.delay);
      g.gain.linearRampToValueAtTime(p.peak, now + p.delay + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0008, now + p.delay + p.dur);
      osc.connect(g);
      g.connect(out);
      osc.start(now + p.delay);
      osc.stop(now + p.delay + p.dur + 0.02);
    }
  }

  /** Precision mechanical shutter sweep (BenchFrame orange face transition). */
  sfxShutter(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    // Bandpass-swept air slide
    const len = Math.floor(ctx.sampleRate * 0.16);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.sin((i / len) * Math.PI);
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 2.6;
    bp.frequency.setValueAtTime(900, now);
    bp.frequency.exponentialRampToValueAtTime(3400, now + 0.09);
    bp.frequency.exponentialRampToValueAtTime(1100, now + 0.16);

    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.16, now);
    ng.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

    noise.connect(bp);
    bp.connect(ng);
    ng.connect(out);
    noise.start(now);
    noise.stop(now + 0.17);

    // Subtle mechanical lock thump
    const thump = ctx.createOscillator();
    const tg = ctx.createGain();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(185, now + 0.06);
    thump.frequency.exponentialRampToValueAtTime(68, now + 0.15);
    tg.gain.setValueAtTime(0.001, now);
    tg.gain.setValueAtTime(0.14, now + 0.06);
    tg.gain.exponentialRampToValueAtTime(0.0008, now + 0.16);
    thump.connect(tg);
    tg.connect(out);
    thump.start(now + 0.055);
    thump.stop(now + 0.17);
  }

  /** Dossier extraction chime (Act 02 FilePreview ticket pull). */
  sfxExtract(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    const tones = [
      { freq: 587.33, delay: 0.0 }, // D5
      { freq: 880.0, delay: 0.075 }, // A5
    ];
    for (const t of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(t.freq, now + t.delay);
      gain.gain.setValueAtTime(0.0008, now + t.delay);
      gain.gain.linearRampToValueAtTime(0.15, now + t.delay + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + t.delay + 0.24);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now + t.delay);
      osc.stop(now + t.delay + 0.26);
    }
  }

  /** Act 10 breach / classified lockdown glitch tear + cold facility warning pulse. */
  sfxGlitchAlarm(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    // 1. Brief harsh digital tear burst (110ms)
    const len = Math.floor(ctx.sampleRate * 0.11);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      // Sample-and-hold stepped glitch noise
      const v = i % 9 === 0 ? Math.random() * 2 - 1 : data[i - 1] ?? 0;
      data[i] = v * (1 - i / len);
    }
    const burst = ctx.createBufferSource();
    burst.buffer = buf;
    const hp = ctx.createBiquadFilter();
    hp.type = 'bandpass';
    hp.frequency.setValueAtTime(1900, now);
    hp.Q.value = 1.6;
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0.28, now);
    bg.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
    burst.connect(hp);
    hp.connect(bg);
    bg.connect(out);
    burst.start(now);
    burst.stop(now + 0.12);

    // 2. Cold twin warning pulses (tritone tension D5 -> Ab4)
    const pulses = [
      { freq: 880, start: 0.08, dur: 0.11 },
      { freq: 622.25, start: 0.22, dur: 0.18 },
    ];
    for (const p of pulses) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(p.freq, now + p.start);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(2200, now + p.start);

      gain.gain.setValueAtTime(0.001, now + p.start);
      gain.gain.linearRampToValueAtTime(0.14, now + p.start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, now + p.start + p.dur);

      osc.connect(lp);
      lp.connect(gain);
      gain.connect(out);
      osc.start(now + p.start);
      osc.stop(now + p.start + p.dur + 0.02);
    }
  }

  /** Warm harmonic resolution chime when returning from Lockdown to warm paper light mode. */
  sfxResolve(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    // Open Dadd9 glass shimmer (D4, A4, E5, F#5)
    const freqs = [293.66, 440.0, 659.25, 739.99];
    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const delay = idx * 0.045;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, now + delay);
      gain.gain.setValueAtTime(0.0008, now + delay);
      gain.gain.linearRampToValueAtTime(0.11 / (1 + idx * 0.15), now + delay + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + delay + 0.62);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now + delay);
      osc.stop(now + delay + 0.66);
    });
  }

  /**
   * Subtle spatial swoop for live 3D museum model orbit (Act 05 CRTV).
   * Stereo filtered air sweep + silky glass-harmonic Doppler shimmer.
   */
  sfxOrbitWhoosh(durationSec = 1.15): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;
    const dur = Math.max(0.45, Math.min(2.6, durationSec));

    // 1. Decorrelated stereo air-sweep through a sweeping bandpass filter
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        const phase = i / len;
        const env = Math.sin(phase * Math.PI) ** 1.35;
        data[i] = (Math.random() * 2 - 1) * env;
      }
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 2.2;
    bp.frequency.setValueAtTime(310, now);
    bp.frequency.exponentialRampToValueAtTime(1480, now + dur * 0.48);
    bp.frequency.exponentialRampToValueAtTime(420, now + dur);

    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0008, now);
    ng.gain.linearRampToValueAtTime(0.16, now + dur * 0.35);
    ng.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    noise.connect(bp);
    if (typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(-0.55, now);
      panner.pan.linearRampToValueAtTime(0.55, now + dur);
      bp.connect(panner);
      panner.connect(ng);
    } else {
      bp.connect(ng);
    }
    ng.connect(out);
    noise.start(now);
    noise.stop(now + dur + 0.04);

    // 2. Refined architectural Doppler shimmer (D4 -> E4 -> D4)
    const shimmer = ctx.createOscillator();
    const sg = ctx.createGain();
    shimmer.type = 'triangle';
    shimmer.frequency.setValueAtTime(293.66, now);
    shimmer.frequency.exponentialRampToValueAtTime(329.63, now + dur * 0.5);
    shimmer.frequency.exponentialRampToValueAtTime(293.66, now + dur);
    sg.gain.setValueAtTime(0.0008, now);
    sg.gain.linearRampToValueAtTime(0.052, now + dur * 0.32);
    sg.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    shimmer.connect(sg);
    sg.connect(out);
    shimmer.start(now);
    shimmer.stop(now + dur + 0.04);
  }

  /** Spatial ArchiveField inter-lab cassette-extraction & EmblemTransit glide. */
  sfxTransit(durationSec = 0.72): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;
    const dur = Math.max(0.35, Math.min(1.6, durationSec));

    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const p = i / len;
      data[i] = (Math.random() * 2 - 1) * (Math.sin(p * Math.PI) ** 1.4);
    }
    const noise = ctx.createBufferSource();
    noise.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 3.0;
    bp.frequency.setValueAtTime(520, now);
    bp.frequency.exponentialRampToValueAtTime(2600, now + dur * 0.55);
    bp.frequency.exponentialRampToValueAtTime(840, now + dur);

    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0008, now);
    ng.gain.linearRampToValueAtTime(0.14, now + dur * 0.32);
    ng.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    noise.connect(bp);
    bp.connect(ng);
    ng.connect(out);
    noise.start(now);
    noise.stop(now + dur + 0.03);

    // Rising glass fifth (D5 -> A5) marking cassette lock-in
    const tones = [
      { freq: 587.33, delay: 0.04 },
      { freq: 880.0, delay: 0.16 },
    ];
    for (const t of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(t.freq, now + t.delay);
      gain.gain.setValueAtTime(0.0008, now + t.delay);
      gain.gain.linearRampToValueAtTime(0.11, now + t.delay + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + t.delay + 0.34);
      osc.connect(gain);
      gain.connect(out);
      osc.start(now + t.delay);
      osc.stop(now + t.delay + 0.36);
    }
  }

  /** Crisp 350ms paper-seal perforation tear for Act 04 `05 考场` exam packet unsealing. */
  sfxTear(): void {
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;
    const dur = 0.34;
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const p = i / len;
      // Micro-perforation stutter modulation + crisp paper fibers
      const rip = 0.55 + 0.45 * Math.sin(p * Math.PI * 26);
      const env = Math.min(1, p / 0.08) * Math.pow(1 - p, 0.75);
      data[i] = (Math.random() * 2 - 1) * rip * env;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buf;

    const hp = ctx.createBiquadFilter();
    hp.type = 'bandpass';
    hp.Q.value = 1.4;
    hp.frequency.setValueAtTime(1650, now);
    hp.frequency.exponentialRampToValueAtTime(4200, now + dur * 0.7);
    hp.frequency.exponentialRampToValueAtTime(2400, now + dur);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.24, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(hp);
    hp.connect(g);
    g.connect(out);
    noise.start(now);
    noise.stop(now + dur + 0.02);
  }

  /**
   * Act 08 Open-Jaw cliffhanger cut (戛然而止 · 半开口):
   * Dramatic sub-bass impact drop + crisp tape-stop pitch dive + unresolved
   * high harmonic tension cut dead to black silence on the downbeat.
   */
  sfxOpenJawCut(opts?: { cutBgm?: boolean }): void {
    const cutBgm = opts?.cutBgm ?? true;
    if (cutBgm) {
      this.stopBgmSource();
    }
    const r = this.readyForSfx();
    if (!r) return;
    const { ctx, out, now } = r;

    // 1. Sub-bass impact drop (118 Hz -> 34 Hz) with abrupt cliffhanger gate cut at 0.72s
    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(118, now);
    sub.frequency.exponentialRampToValueAtTime(34, now + 0.28);
    sub.frequency.linearRampToValueAtTime(30, now + 0.7);
    subGain.gain.setValueAtTime(0.001, now);
    subGain.gain.linearRampToValueAtTime(0.46, now + 0.008);
    subGain.gain.exponentialRampToValueAtTime(0.19, now + 0.69);
    subGain.gain.linearRampToValueAtTime(0.0001, now + 0.72);
    sub.connect(subGain);
    subGain.connect(out);
    sub.start(now);
    sub.stop(now + 0.74);

    // 2. Clean tape-stop motor dive on unresolved A7sus4 / D Dorian voicing (cuts dead at 0.36s)
    const tapeFilter = ctx.createBiquadFilter();
    tapeFilter.type = 'lowpass';
    tapeFilter.Q.value = 2.8;
    tapeFilter.frequency.setValueAtTime(3800, now);
    tapeFilter.frequency.exponentialRampToValueAtTime(180, now + 0.34);

    const tapeGain = ctx.createGain();
    tapeGain.gain.setValueAtTime(0.001, now);
    tapeGain.gain.linearRampToValueAtTime(0.18, now + 0.012);
    tapeGain.gain.linearRampToValueAtTime(0.12, now + 0.32);
    tapeGain.gain.linearRampToValueAtTime(0.0001, now + 0.35);

    tapeFilter.connect(tapeGain);
    tapeGain.connect(out);

    const tapeFreqs = [440.0, 659.25, 783.99]; // A4, E5, G5 (unresolved suspended cluster)
    for (const f of tapeFreqs) {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f, now);
      osc.frequency.exponentialRampToValueAtTime(f * 0.21, now + 0.34);
      osc.connect(tapeFilter);
      osc.start(now);
      osc.stop(now + 0.37);
    }

    // 3. Unresolved high harmonic tension hang (A5 + E6 + F6 minor-2nd razor edge) cut dead at 0.72s
    const tensionFreqs = [880.0, 1318.51, 1396.91];
    tensionFreqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, now);
      osc.frequency.linearRampToValueAtTime(f * (idx === 2 ? 1.003 : 0.999), now + 0.7);
      const peak = idx === 0 ? 0.095 : 0.055;
      g.gain.setValueAtTime(0.0008, now);
      g.gain.linearRampToValueAtTime(peak, now + 0.03);
      g.gain.linearRampToValueAtTime(peak * 0.72, now + 0.7);
      g.gain.linearRampToValueAtTime(0.0001, now + 0.72);
      osc.connect(g);
      g.connect(out);
      osc.start(now);
      osc.stop(now + 0.74);
    });
  }
}

export default TourAudioEngine;

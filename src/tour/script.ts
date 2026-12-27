/**
 * ReinLab Cinematic Walkthrough v7 (Tri-Language Red Queen Female + Cinema Focus)
 * 8-Act Beat-Locked Timeline @ 112 BPM (1 bar = 2.142857s)
 *
 * Tri-Language Female Voice Packs (exact ffprobe durations in manifests):
 *   - ZH Flagship : `zh-CN-XiaoyiNeural` (Red Queen Studio Broadcast chain + Act 08 cold core bandpass)
 *   - EN Red Queen: `en-US-EmmaMultilingualNeural` (Copilot HD neural + Red Queen Studio Broadcast) + `en-US-AriaNeural` (Act 08 bandpass)
 *   - JA EVA NERV : `ja-JP-NanamiNeural` (dry clinical MAGI/NERV broadcast + Act 08 bridge PA bandpass w/ squelch)
 *
 * Total runtime: 354.643s (165.5 bars @ 112 BPM, 5m 54.6s) — ZERO VO overlap in ZH, EN, or JA:
 *   - Act 1 ACCESS   : Bar   0 ..   7  (  0.000s –  15.000s,  7.0 bars)
 *   - Act 2 ARCHIVE  : Bar   7 ..  13  ( 15.000s –  27.857s,  6.0 bars)
 *   - Act 3 RSCH     : Bar  13 ..  35  ( 27.857s –  75.000s, 22.0 bars)
 *   - Act 4 CURR     : Bar  35 ..  70  ( 75.000s – 150.000s, 35.0 bars)
 *   - Act 5 CRTV     : Bar  70 ..  98  (150.000s – 210.000s, 28.0 bars)
 *   - Act 6 EXPL     : Bar  98 .. 125  (210.000s – 267.857s, 27.0 bars)
 *   - Act 7 ENGR     : Bar 125 .. 154  (267.857s – 330.000s, 29.0 bars)
 *   - Act 8 OPEN JAW : Bar 154 .. 165.5(330.000s – 354.643s, 11.5 bars) [Bar 165.0 = 353.571s razor open-jaw-cut]
 */

import type { LockdownStage } from './tourStore';

export const TOUR_BPM = 112;
export const TOUR_BEAT_SEC = 60 / TOUR_BPM;
export const TOUR_BAR_SEC = TOUR_BEAT_SEC * 4;
export const TOUR_BGM_URL = '/tour/bgm.mp3';
export const TOUR_SHOWCASE_IDS_URL = '/tour/showcase-ids.json';

export type TourLang = 'zh' | 'en' | 'ja';
export type TourVoiceRole = 'narrator' | 'security';
export type TourLockdownStage = LockdownStage | 'open-jaw';

export type TourStudioId =
  | 'curriculum'
  | 'research'
  | 'engineering'
  | 'creative'
  | 'automation'
  | 'exploration'
  | 'data';

export type TourShowcaseKey =
  | 'rschProposal'
  | 'rschAtpco'
  | 'currFeatured'
  | 'crtvMuseum'
  | 'explDalian'
  | 'engrTourism';

export type TourVaultCategory = 'character' | 'scene' | 'camera' | 'performance' | 'motion';

export type TourSfxKind =
  | 'click'
  | 'key'
  | 'enter'
  | 'shutter'
  | 'extract'
  | 'transit'
  | 'tear'
  | 'glitch'
  | 'resolve'
  | 'orbit'
  | 'open-jaw-cut';

export interface TourSubtitle {
  /** Offset in seconds relative to this act's startSec. */
  atSec: number;
  /** Optional explicit end offset in seconds relative to act startSec. */
  endSec?: number;
  en: string;
  ja: string;
  zh: string;
  voice?: TourVoiceRole;
}

export interface TourVoClip {
  id: string;
  url: string;
  zhUrl: string;
  jaUrl: string;
  /** Offset in seconds relative to this act's startSec. */
  atSec: number;
  /** Exact measured ffprobe duration of EN clip in seconds. */
  durationSec: number;
  /** Exact measured ffprobe duration of ZH clip in seconds. */
  zhDurationSec: number;
  /** Exact measured ffprobe duration of JA clip in seconds. */
  jaDurationSec: number;
  role: TourVoiceRole;
}

export type TourStageCurtainId =
  | 'rsch-swarm'
  | 'curr-v01'
  | 'curr-tutor'
  | 'crtv-world'
  | 'expl-plan'
  | 'engr-plan'
  | 'engr-build';

export interface TourRevealGroup {
  selector: string;
  staggerMs: number;
  delayBeforeMs?: number;
  maxStaggerItems?: number;
  /** Reveal from the tail of the list (e.g. latest chat messages) while unhiding earlier history immediately. */
  fromEnd?: boolean;
  sfx?: 'key' | 'click';
  orangePulse?: boolean;
}

export interface TourBlankSlateSpec {
  hostSelector: string;
  kicker: string;
  title: string;
  desc: string;
  tags?: string[];
  compact?: boolean;
  /** Optional secondary compact plate (e.g. RSCH left roster standby indicator). */
  secondaryHostSelector?: string;
  secondaryText?: string;
}

export interface TourStageCurtainConfig {
  id: TourStageCurtainId;
  /** Selectors hidden with `.tour-curtain-hidden` while armed (zero flash). */
  hideSelectors: string[];
  /** Selectors collapsed (`display: none`) while armed (e.g. Lane 3 static card & Lane 1 empty state). */
  collapseSelectors?: string[];
  /** Chat stream containers whose pre-existing children are masked while armed. */
  maskStreamSelectors?: string[];
  /** Optional subtle standby line inside masked chat stream before `↵ ENTER`. */
  streamStandbyText?: string;
  /** Keep pre-existing chat history masked after reveal until Act switch / Takeover / Exit (default true). */
  keepChatMasked?: boolean;
  /** Optional temporary blank-new-item title shown in `.wb-crumb-file` while curtain is armed (restored on reveal/ESC). */
  blankTitle?: string;
  /** EXPL: hide all center MapLibre markers & route leg labels while armed, then pop them up 1-to-1 with stops on reveal. */
  maskMapMarkers?: boolean;
  /** CRTV: mask main world header title & stats while armed until `↵ ENTER` + LIVE ACK reveal. */
  maskWorldTitle?: boolean;
  /** Optional Rhine Lab blank-slate standby plate rendered inside empty canvas while armed. */
  blankSlate?: TourBlankSlateSpec;
  /** Ordered/parallel staggered emergence groups triggered by `revealStageCurtain(id)`. */
  revealGroups?: TourRevealGroup[];
  /** Selectors unhidden immediately (no stagger) at reveal start. */
  instantRevealSelectors?: string[];
  /** Delay (ms) after `LIVE ACK` before starting staggered emergence (default 220). */
  revealStartDelayMs?: number;
  /** Safety auto-disconnect ceiling for the curtain MutationObserver (ms, default 18000). */
  maxArmedMs?: number;
}

export interface TourAutoRevealConfig {
  /** Selectors to zero-flash hide on tab/view mount, then stagger-reveal automatically. */
  selector: string;
  staggerMs: number;
  maxStaggerItems?: number;
  sfx?: 'key' | 'click';
  orangePulse?: boolean;
  /** Max time (ms) to wait for items to mount before timing out cleanly (default 4500). */
  waitTimeoutMs?: number;
}

export type TourCueAction =
  | { type: 'lockdown'; stage: TourLockdownStage; progress?: number }
  | { type: 'navigate'; search: string; sfx?: TourSfxKind }
  | {
      type: 'navigate-showcase';
      key: TourShowcaseKey;
      face?: string;
      sfx?: TourSfxKind;
    }
  /**
   * Cinema Camera Lens Zoom + Cutout Spotlight Dimmer (GPU-accelerated `#tour-camera-stage`).
   * Pass `{ reset: true }` to smoothly pull back to 1.0x and clear the spotlight dimmer.
   */
  | {
      type: 'camera-focus';
      selector?: string;
      scale?: number;
      dim?: number;
      label?: string;
      durationMs?: number;
      reset?: boolean;
    }
  /**
   * Simulated Human Causal Loop (ZERO paid LLM API calls; ephemeral nodes cleaned on Takeover/Exit/Act switch):
   * Zoom into composer -> type `userText` -> flash `↵ ENTER` + `sfxEnter` -> append ephemeral user + AI reply bubbles
   * -> hold briefly -> reset/pan camera focus to spotlight `reactionSelector`.
   */
  | {
      type: 'simulate-chat-turn';
      inputSelector: string;
      streamSelector: string;
      userText: string;
      aiReplyText: string;
      aiSenderLabel?: string;
      typeDurationMs?: number;
      zoomScale?: number;
      goalBadge?: string;
      reactionSelector?: string;
      /** Optional multi-selector union for post-reply spotlight framing (e.g. RSCH roster + center task tree). */
      reactionHighlightSelectors?: string[];
      reactionLabel?: string;
      reactionHoldMs?: number;
      /** Stage curtain ID revealed progressively right after `↵ ENTER` + `LIVE ACK`. */
      revealCurtainId?: TourStageCurtainId;
    }
  /**
   * RSCH Communication Bus live flow:
   * Step-highlights constellation nodes sequentially with animated SVG edges while progressively growing
   * the message list item-by-item with subtle orange flash and auto-scroll.
   */
  | {
      type: 'rsch-bus-animate';
      durationMs?: number;
      revealCount?: number;
      beaconLabel?: string;
    }
  /**
   * RSCH Audit Board progressive card pop-up:
   * Masks board claims/cards on mount and pops them up one by one with spring scale + orange rim flash.
   */
  | {
      type: 'rsch-board-pop';
      durationMs?: number;
      staggerMs?: number;
      beaconLabel?: string;
    }
  /**
   * CURR cross-bench Research Swarm peek:
   * Jumps briefly from CURR to `currSumerianSwarmId` in RSCH with telemetry strip and live roster/bus pulse,
   * then navigates cleanly back to CURR (`returnFace`, default `'02'`) where library resources emerge.
   */
  | {
      type: 'curr-swarm-peek';
      durationMs?: number;
      returnFace?: string;
      beaconLabel?: string;
    }
  /**
   * CURR Skill Map 5-node progressive materialization:
   * Masks all 5 unit nodes and SVG connectors, reveals U1 -> edge -> U2 -> ... -> U5 one by one,
   * then clicks `clickNodeId` (default `'U1'`) to show sliced books & corpora bound to the node.
   */
  | {
      type: 'curr-skillmap-reveal';
      durationMs?: number;
      nodeStaggerMs?: number;
      clickNodeId?: string;
      beaconLabel?: string;
    }
  /**
   * Silent offscreen pre-login into `/t/eng2_d2fecb68/admin/` via loopback auto-login-credentials
   * so ENGR Verification opens already authenticated even in cold incognito browsers.
   */
  | {
      type: 'engr-prelogin';
      surfaceId?: string;
    }
  /**
   * ENGR Task Execution post-dispatch task lifecycle showcase:
   * Steps through queued -> running -> build -> ready-for-verification ribbon on `taskId` (`TSK-231`),
   * inspects real stage traces, Git Diff, and streaming execution logs.
   */
  | {
      type: 'engr-build-flow';
      taskId?: string;
      durationMs?: number;
      beaconLabel?: string;
      /** Optional stage curtain ID armed on build mount for Lane 1 -> Lane 3 live flow. */
      revealCurtainId?: TourStageCurtainId;
      /** Per-row stagger interval (ms) when streaming the real execution log rows. */
      logStaggerMs?: number;
    }
  /**
   * Inter-lab ArchiveField transition (~4.5–5.0s, zero loading flash):
   * Returns to `EntryComparison` (`stage="module"`), slides columns to `toStudio`,
   * highlights & opens the target `toKey` cassette, and flies through `EmblemTransit`
   * directly into the target dossier & optional `toFace`.
   */
  | {
      type: 'archive-transit';
      fromStudio: TourStudioId;
      fromKey?: TourShowcaseKey;
      toStudio: TourStudioId;
      toKey: TourShowcaseKey;
      toFace?: string;
      cassetteLabel?: string;
      /** Dwell time in ArchiveField (ms) while sliding & focusing target cassette before transition. */
      fieldDwellMs?: number;
    }
  /**
   * Non-destructive simulated human typing into an input/textarea.
   * NEVER clicks submit (zero paid LLM calls or server mutations).
   */
  | {
      type: 'type-input';
      selector: string;
      text: string;
      durationMs?: number;
      beaconLabel?: string;
      /** Optional delay (ms) after typing completes to clear text back to empty. */
      clearAfterMs?: number;
    }
  /** Pure visual reticle spotlight over a DOM target without clicking or mutating state. */
  | {
      type: 'spotlight';
      selector: string;
      textMatch?: string;
      beaconLabel?: string;
      durationMs?: number;
      scrollIntoView?: boolean;
      sfx?: TourSfxKind;
    }
  /**
   * Smoothly ducks BGM during live in-app media (`朗读本页`, CRTV videos, ENGR explainer MP4).
   * Pass `gain: null` (or >= 0.78) to restore automatic VO/idle ducking.
   */
  | {
      type: 'audio-duck';
      gain: number | null;
      fadeMs?: number;
    }
  | { type: 'open-dossier-menu'; beaconLabel?: string }
  | { type: 'close-dossier-menu' }
  | {
      type: 'orbit-3d';
      selector?: string;
      dx: number;
      dy: number;
      durationMs?: number;
      beaconLabel?: string;
    }
  | { type: 'select-shot'; shotNumber: number; beaconLabel?: string }
  | {
      type: 'operate-character';
      durationMs?: number;
      deltaDeg?: number;
      /** If > 0, briefly plays 3D `▶ 预演` first, then resets to 0s and live-tunes controls. */
      previewFirstMs?: number;
      /** When true, sweeps real camera height, look-at height, FOV sliders AND actor heading in editor view. */
      animateCameraControls?: boolean;
      /** Camera height slider sweep range in meters (e.g. `[1.6, 3.4]`). */
      cameraHeightRange?: [number, number];
      /** Look-at height slider sweep range in meters (e.g. `[1.6, 3.2]`). */
      lookHeightRange?: [number, number];
      /** Field-of-view slider sweep range in degrees (e.g. `[26, 56]`). */
      fovRange?: [number, number];
      beaconLabel?: string;
    }
  /**
   * CRTV Storyboard stage mode switcher (`3d` / `preview-video` / `final-cut`).
   * For video modes, plays `.lv-vid-overlay video` for `playMs` (with optional BGM duck).
   */
  | {
      type: 'crtv-stage-mode';
      mode: '3d' | 'preview-video' | 'final-cut';
      playMs?: number;
      muted?: boolean;
      duckGain?: number;
      beaconLabel?: string;
    }
  | {
      type: 'inspect-vault';
      category: TourVaultCategory;
      titleMatch?: string;
      beaconLabel?: string;
    }
  /** CURR Deep Learning live `朗读本页` (`#curr-vplay`) playback with smooth BGM ducking & clean stop. */
  | {
      type: 'curr-read-aloud';
      durationMs?: number;
      duckGain?: number;
      beaconLabel?: string;
    }
  /**
   * CURR Deep Learning Companion Tutor showcase (zero LLM wait):
   * Opens pre-staged Whiteboard with visible live stroke drawing (`whiteboardDrawMs`) + completed diagram hold (`whiteboardHoldMs`),
   * opens Interactive Principle Machine (`anatomyHoldMs`), and opens Practice Game (`gameHoldMs`).
   */
  | {
      type: 'curr-companion-demo';
      promptText: string;
      typeDurationMs?: number;
      /** Duration (ms) to watch Excalidraw Whiteboard strokes draw live before snapping to full diagram. */
      whiteboardDrawMs?: number;
      whiteboardHoldMs?: number;
      anatomyHoldMs?: number;
      gameHoldMs?: number;
    }
  /**
   * CURR Exam Room + Hermes Profiler:
   * Clicks `#curr-open-exam`, clicks `#curr-packet-open` (350ms paper seal tear + `sfxTear`),
   * inspects desk, exits `#curr-exam-close`, opens `#curr-lp-badge` profiler modal, then closes.
   */
  | {
      type: 'curr-exam-unseal';
      deskHoldMs?: number;
      profilerHoldMs?: number;
    }
  /**
   * EXPL Vantage Spots Stop 0 real 3D `WhiteModel`:
   * Opens `打开白模`, sweeps `input.exw-time` across `timeWaypoints` (bright <-> golden <-> dusk),
   * switches to `机位视角`, and smoothly sweeps `转向` & `俯仰` sliders.
   */
  | {
      type: 'expl-whitebox-demo';
      timeWaypoints: number[];
      timeSweepMs?: number;
      yawFrom?: number;
      yawTo?: number;
      pitchWaypoints?: number[];
      cameraSweepMs?: number;
      beaconLabel?: string;
    }
  /**
   * ENGR Architecture Map:
   * Left-to-right `mouseenter` sweep across layers illuminating live SVG call-chain arcs,
   * plus brief node inspector drawer (`aside.rh-arch-drawer`).
   */
  | {
      type: 'engr-arch-sweep';
      durationMs?: number;
      inspectNodeDrawerMs?: number;
      beaconLabel?: string;
    }
  /** ENGR Architecture Explainer Video: plays real `video.enlive-video-el` MP4 with smooth BGM ducking. */
  | {
      type: 'engr-play-video';
      playMs?: number;
      duckGain?: number;
      beaconLabel?: string;
    }
  /**
   * ENGR Decision Board + `DSH 主控`:
   * Non-destructively types `draftText` into composer & shows visual preview of `previewAssetUrl` (NO `POST /changes`),
   * then selects real `changeId` (`CHG-013`) revealing attached screenshot, brief, and right-side `DSH 主控` transcript.
   */
  | {
      type: 'engr-plan-demo';
      draftText: string;
      previewAssetUrl: string;
      changeId: string;
      composeMs?: number;
      inspectChangeMs?: number;
      beaconLabel?: string;
      /** Optional stage curtain ID revealed progressively when switching to `CHG-013`. */
      revealCurtainId?: TourStageCurtainId;
    }
  /**
   * ENGR Verification Page live visible automated browser test:
   * Expands staged natural-language card (`cardId` or `showcase-ids.json`'s `engrVerifyCardId`),
   * verifies logged-in `/t/eng2_d2fecb68/admin/` iframe (fallback auto-login if unauthenticated),
   * and triggers `↻ 回放` (`replayTraceOnIframe`) showing live edit/business page + `#rh-takeover-layer` + green `通过` badge.
   */
  | {
      type: 'engr-verify-run';
      surfaceId: string;
      cardId?: string;
      autoLogin?: boolean;
      runDurationMs?: number;
      beaconLabel?: string;
    }
  | { type: 'scroll-panel'; selector: string; toRatio: number; durationMs?: number }
  | { type: 'login-type'; field: 'identity' | 'key'; value: string; durationMs?: number }
  | { type: 'login-submit' }
  | { type: 'key'; key: string; repeat?: number; intervalMs?: number }
  | {
      type: 'click';
      selector: string;
      textMatch?: string;
      beaconLabel?: string;
      sfx?: TourSfxKind;
    }
  | {
      type: 'replay';
      bench: 'curriculum' | 'research' | 'exploration' | 'creative';
      beaconLabel?: string;
      beaconSelector?: string;
      sfx?: TourSfxKind;
    }
  | {
      type: 'click-tour';
      target: string;
      fallbackLabel?: string;
      fallbackSelector?: string;
      beaconLabel?: string;
      sfx?: TourSfxKind;
      skipIfSelected?: boolean;
    }
  | { type: 'click-tab'; label: string; scope?: string; beaconLabel?: string; skipIfSelected?: boolean }
  | {
      type: 'click-button';
      text: string;
      scope?: string;
      beaconLabel?: string;
      sfx?: TourSfxKind;
    }
  | { type: 'open-settings'; beaconLabel?: string }
  | { type: 'close-settings' }
  | { type: 'audio-muffle'; muffled: boolean; durationSec?: number }
  | { type: 'sfx'; kind: TourSfxKind }
  | { type: 'vo'; url: string; role: TourVoiceRole };

export interface TourCue {
  /** Offset in seconds relative to this act's startSec. */
  atSec: number;
  action: TourCueAction;
  /** Optional zero-flash Stage Curtain armed synchronously right before this cue runs. */
  armCurtain?: TourStageCurtainConfig;
  /** Optional quick auto-stagger emergence fired once target items mount after this cue. */
  autoReveal?: TourAutoRevealConfig;
}

export interface TourAct {
  id: string;
  /** 1-indexed act number (1..8). */
  num: number;
  /** Short Rhine code shown in top-right stepper (e.g. ACCESS, RSCH, CURR, OPEN JAW). */
  code: string;
  /** Chinese display label. */
  label: string;
  /** English chapter banner / section title. */
  en: string;
  /** Absolute timeline start time in seconds (beat-locked to 112 BPM downbeats). */
  startSec: number;
  /** Exact act duration in seconds (aligned to 112 BPM bar grid). */
  durationSec: number;
  /** Primary EN VO MP3 URL for this act. */
  voUrl: string;
  /** Delay in seconds from act startSec before primary VO begins. */
  voDelaySec: number;
  /** Exact measured duration of primary EN VO in seconds. */
  voDurationSec: number;
  /** Full list of tri-language VO clips in this act. */
  voClips: TourVoClip[];
  /** Multilingual subtitles (ZH + EN + JA) timed relative to act startSec. */
  subtitles: TourSubtitle[];
  /** Live DOM & audio choreography cues timed relative to act startSec. */
  cues: TourCue[];
}

export const TOUR_ACTS: readonly TourAct[] = [
  // =========================================================================
  // ACT 1 · ACCESS (0.000s – 15.000s | 7.0 bars @ 112 BPM)
  // =========================================================================
  {
    id: 'act-01-access',
    num: 1,
    code: 'ACCESS',
    label: '身份接入',
    en: 'OS BOOT // CREDENTIAL ACCESS',
    startSec: 0.0,
    durationSec: 15.0,
    voUrl: '/tour/vo-01.mp3',
    voDelaySec: 0.6,
    voDurationSec: 8.865,
    voClips: [
      {
        id: 'vo-01',
        url: '/tour/vo-01.mp3',
        zhUrl: '/tour/zh/vo-01.mp3',
        jaUrl: '/tour/ja/vo-01.mp3',
        atSec: 0.6,
        durationSec: 8.865,
        zhDurationSec: 11.169,
        jaDurationSec: 12.048,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 3.0,
        zh: '欢迎接入 ReinLab。',
        en: 'Welcome to ReinLab.',
        ja: 'ReinLab、接続完了。',
        voice: 'narrator',
      },
      {
        atSec: 3.0,
        endSec: 7.8,
        zh: '个人智能研究与创作操作系统，已就绪。',
        en: 'A personal AI operating system for research and creation.',
        ja: '個人向け研究・創作支援AIシステム、起動。',
        voice: 'narrator',
      },
      {
        atSec: 7.8,
        endSec: 10.3,
        zh: '七座专业实验室，独立运转，',
        en: 'Seven specialized labs.',
        ja: '七つの専門ラボを、',
        voice: 'narrator',
      },
      {
        atSec: 10.3,
        endSec: 12.6,
        zh: '共享同一座档案库。',
        en: 'One shared archive.',
        ja: '単一のアーカイブに統合。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'lockdown', stage: 'boot' } },
      { atSec: 0.15, action: { type: 'navigate', search: '?preview=login' } },
      { atSec: 1.8, action: { type: 'lockdown', stage: 'none' } },
      {
        atSec: 2.8,
        action: { type: 'login-type', field: 'identity', value: 'JakeMiler', durationMs: 1000 },
      },
      {
        atSec: 4.4,
        action: { type: 'login-type', field: 'key', value: 'RHINE-SHOWCASE', durationMs: 800 },
      },
      { atSec: 6.2, action: { type: 'login-submit' } },
      // Early silent offscreen pre-login into `/t/eng2_d2fecb68/admin/` so Act 7 Verification never hits login wall
      { atSec: 8.0, action: { type: 'engr-prelogin', surfaceId: 'admin' } },
      {
        atSec: 9.8,
        action: { type: 'navigate', search: '?preview=entry&design=mobius', sfx: 'extract' },
      },
    ],
  },

  // =========================================================================
  // ACT 2 · ARCHIVE (15.000s – 27.857s | 6.0 bars @ 112 BPM)
  // =========================================================================
  {
    id: 'act-02-archive',
    num: 2,
    code: 'ARCHIVE',
    label: '统一档案库',
    en: 'UNIFIED ARCHIVE // SPECIALIZED LABS',
    startSec: 15.0,
    durationSec: 12.857,
    voUrl: '/tour/vo-02.mp3',
    voDelaySec: 0.4,
    voDurationSec: 9.129,
    voClips: [
      {
        id: 'vo-02',
        url: '/tour/vo-02.mp3',
        zhUrl: '/tour/zh/vo-02.mp3',
        jaUrl: '/tour/ja/vo-02.mp3',
        atSec: 0.4,
        durationSec: 9.129,
        zhDurationSec: 10.689,
        jaDurationSec: 10.152,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.4,
        endSec: 3.9,
        zh: '从一份研究报告，到一门完整课程。',
        en: 'From research reports to complete courses.',
        ja: '調査報告から体系的な講座へ。',
        voice: 'narrator',
      },
      {
        atSec: 3.9,
        endSec: 8.1,
        zh: '从电影分镜，到实地勘景，再到软件交付。',
        en: 'From storyboards to location scouting and software delivery.',
        ja: '絵コンテからロケハン、ソフトウェア開発まで。',
        voice: 'narrator',
      },
      {
        atSec: 8.1,
        endSec: 11.8,
        zh: '每一项工作，都有专属的实验室。',
        en: 'Each discipline has a dedicated laboratory.',
        ja: '各分野に専用ラボを配置。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'navigate', search: '?preview=entry&design=mobius' } },
      { atSec: 0.9, action: { type: 'key', key: 'ArrowRight', repeat: 2, intervalMs: 620 } },
      { atSec: 2.4, action: { type: 'key', key: 'ArrowLeft', repeat: 1, intervalMs: 500 } },
      {
        atSec: 3.8,
        action: {
          type: 'navigate',
          search: '?preview=files&studio=research&from=entry&design=mobius',
          sfx: 'shutter',
        },
      },
      { atSec: 5.8, action: { type: 'key', key: 'ArrowDown', repeat: 1, intervalMs: 450 } },
      { atSec: 6.6, action: { type: 'key', key: 'ArrowUp', repeat: 1, intervalMs: 450 } },
      {
        atSec: 7.8,
        action: { type: 'click', selector: '.fx-access', beaconLabel: 'OPEN RESEARCH DOSSIER', sfx: 'extract' },
      },
      {
        atSec: 10.6,
        action: { type: 'click', selector: '.fp-go', beaconLabel: 'ENTER RSCH SWARM', sfx: 'transit' },
      },
    ],
  },

  // =========================================================================
  // ACT 3 · RSCH — RESEARCH LABORATORY (27.857s – 75.000s | 22.0 bars)
  // Blank-slate -> Lead AI dispatch -> Researchers emerge one by one
  // -> Communication Bus live animated flow -> Audit Board popping cards
  // -> Synthesis -> Master Deliverable provenance -> Evidence Vault
  // =========================================================================
  {
    id: 'act-03-rsch',
    num: 3,
    code: 'RSCH',
    label: '实验研究',
    en: 'RESEARCH LABORATORY',
    startSec: 27.857,
    durationSec: 47.143,
    voUrl: '/tour/vo-03a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 27.033,
    voClips: [
      {
        id: 'vo-03a',
        url: '/tour/vo-03a.mp3',
        zhUrl: '/tour/zh/vo-03a.mp3',
        jaUrl: '/tour/ja/vo-03a.mp3',
        atSec: 0.6,
        durationSec: 27.033,
        zhDurationSec: 28.473,
        jaDurationSec: 28.512,
        role: 'narrator',
      },
      {
        id: 'vo-03b',
        url: '/tour/vo-03b.mp3',
        zhUrl: '/tour/zh/vo-03b.mp3',
        jaUrl: '/tour/ja/vo-03b.mp3',
        atSec: 32.4,
        durationSec: 10.809,
        zhDurationSec: 11.529,
        jaDurationSec: 10.68,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 4.7,
        zh: '为完成一项不容有失的深度调研——先划定预算，',
        en: 'To deliver a high-stakes investigation, set a firm budget.',
        ja: '失敗の許されない徹底調査には、まず予算上限を設定。',
        voice: 'narrator',
      },
      {
        atSec: 4.7,
        endSec: 9.8,
        zh: '再让六名智能体独立调查、交叉核验，交付一份有据可查的报告。',
        en: 'Six specialist agents investigate independently and cross-check their findings.',
        ja: '六つの専門エージェントが独立して調査し、相互に検証する。',
        voice: 'narrator',
      },
      {
        atSec: 9.8,
        endSec: 13.5,
        zh: '本次课题，未成年人网游防沉迷政策。',
        en: 'The brief covers online gaming restrictions for minors.',
        ja: '対象は未成年者のオンラインゲーム依存対策。',
        voice: 'narrator',
      },
      {
        atSec: 13.5,
        endSec: 18.5,
        zh: '研究负责人接收任务与预算上限，六席研究员依次上线，分头检索。',
        en: 'The lead assigns the work. Six researchers launch parallel searches.',
        ja: '統括AIの指示で六名が並行調査を開始。',
        voice: 'narrator',
      },
      {
        atSec: 18.5,
        endSec: 23.8,
        zh: '通信总线上，各方实时交换证据，彼此质询。',
        en: 'Across the Communication Bus, agents exchange evidence and challenge competing claims.',
        ja: '通信バス上で証拠を共有し、互いの主張を検証。',
        voice: 'narrator',
      },
      {
        atSec: 23.8,
        endSec: 26.9,
        zh: '审计留言板逐条记录核验结论。',
        en: 'The Audit Board records each verdict.',
        ja: '監査ボードに判定を記録し、',
        voice: 'narrator',
      },
      {
        atSec: 26.9,
        endSec: 30.8,
        zh: '预算之内，证据先行。',
        en: 'Every finding must stand up to scrutiny, within budget.',
        ja: '予算内で調査結果を確定する。',
        voice: 'narrator',
      },
      {
        atSec: 32.4,
        endSec: 36.0,
        zh: '报告进入定稿，智能体协同精修。',
        en: 'Agents refine the final report together.',
        ja: '報告書を共同で仕上げ、',
        voice: 'narrator',
      },
      {
        atSec: 36.0,
        endSec: 39.8,
        zh: '调阅任一处引文，原文出处随即呈现。',
        en: 'Each inline citation opens the original source.',
        ja: '文中の引用から原文を照合。',
        voice: 'narrator',
      },
      {
        atSec: 39.8,
        endSec: 45.2,
        zh: '证据库中，每一段论述，都能追溯到原始信源。',
        en: 'Inside the Evidence Vault, every paragraph leads back to its supporting evidence.',
        ja: '証拠アーカイブでは、各段落の根拠を一次資料まで追跡できる。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        armCurtain: {
          id: 'rsch-swarm',
          hideSelectors: [
            '.sw-roster .sw-roster-group button',
            '.sw-roster .sw-roster-group > .rh-micro',
            '.sw-tree .sw-root',
            '.sw-tree .sw-v2-strip',
            '.sw-tree .sw-subs > .sw-sub',
            '.sw-tree .sw-thread',
            '.sw-reason',
            '.sw-bar .sw-nums',
            '.sw-bar .sw-q strong',
          ],
          maskStreamSelectors: ['.sw aside.ad .ad-stream'],
          streamStandbyText: 'NEW SESSION // 等待向负责人 AI 下达调研课题与预算',
          keepChatMasked: true,
          blankSlate: {
            hostSelector: '.sw-body',
            kicker: 'RL-RSCH // ARCHIVE STANDBY',
            title: 'SWARM STANDBY',
            desc: '等待向负责人 AI 下达调研课题与预算',
            tags: ['0/6 SEATS IDLE', 'BUDGET LOCK READY', 'AWAITING BRIEF'],
            secondaryHostSelector: '.sw-roster',
            secondaryText: '0/6 席位待命 · 等待建队',
          },
          instantRevealSelectors: [
            '.sw-bar .sw-nums',
            '.sw-bar .sw-q strong',
            '.sw-reason',
            '.sw-roster .sw-roster-group > .rh-micro',
          ],
          revealGroups: [
            {
              selector: '.sw-roster .sw-roster-group button',
              staggerMs: 140,
              delayBeforeMs: 40,
              sfx: 'click',
              orangePulse: true,
            },
            {
              selector: '.sw-tree .sw-root, .sw-tree .sw-v2-strip, .sw-tree .sw-subs > .sw-sub, .sw-tree .sw-thread',
              staggerMs: 210,
              delayBeforeMs: 180,
              sfx: 'key',
              orangePulse: true,
            },
          ],
          revealStartDelayMs: 180,
        },
        action: { type: 'navigate-showcase', key: 'rschProposal', face: 'swarm', sfx: 'shutter' },
      },
      // Cinema Zoom into Lead AI composer -> type -> ↵ ENTER -> instant reply -> researchers come online one by one
      {
        atSec: 2.4,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: 'aside.ad form.ad-input textarea',
          streamSelector: 'aside.ad .ad-stream',
          userText: '深度调研未成年人网络游戏防沉迷政策：拆解国内规则、企业激励、海外对照与黑产漏洞，总预算上限 20 元。',
          aiReplyText: '已受理。预算锁死 ¥20.00，左侧六席专职研究员正在逐一上线拆解并展开检索。',
          aiSenderLabel: '负责人 AI',
          typeDurationMs: 2400,
          zoomScale: 1.25,
          goalBadge: 'GOAL // 下达调研任务与预算',
          reactionSelector: '.sw-roster',
          reactionHighlightSelectors: ['.sw-roster', '.sw-center'],
          reactionLabel: '6-ROLE SWARM · 六席研究员逐一上线作业',
          reactionHoldMs: 2400,
          revealCurtainId: 'rsch-swarm',
        },
      },
      // Communication Bus: live animated constellation + flowing SVG edges + progressively growing messages
      {
        atSec: 11.4,
        action: {
          type: 'click-tab',
          label: '通信',
          scope: '.rc-modes',
          beaconLabel: '通信总线 · LIVE FLOW',
        },
      },
      {
        atSec: 12.0,
        action: {
          type: 'rsch-bus-animate',
          durationMs: 7400,
          revealCount: 15,
          beaconLabel: '通信总线 · 实时流转与消息生长',
        },
      },
      // Audit Board: cards pop up one by one
      {
        atSec: 20.0,
        action: {
          type: 'click-tab',
          label: '留言板',
          scope: '.rc-modes',
          beaconLabel: 'AUDIT BOARD · 审计留言板',
        },
      },
      {
        atSec: 20.5,
        action: {
          type: 'rsch-board-pop',
          durationMs: 4200,
          staggerMs: 160,
          beaconLabel: '审计结论 · 逐条弹出落盘',
        },
      },
      // Synthesis
      {
        atSec: 25.4,
        action: {
          type: 'click-tab',
          label: '汇总',
          scope: '.rc-modes',
          beaconLabel: 'SYNTHESIS · 预算汇总',
        },
      },
      {
        atSec: 26.2,
        action: { type: 'scroll-panel', selector: '.sw-synth.syn', toRatio: 0.56, durationMs: 2600 },
      },

      // Master Deliverable -> scroll formal report -> click inline citation -> focus provenance drawer
      {
        atSec: 32.0,
        action: {
          type: 'click-tour',
          target: 'rsch-master',
          fallbackLabel: '定稿',
          beaconLabel: 'MASTER DELIVERABLE · 定稿报告',
          sfx: 'shutter',
        },
      },
      {
        atSec: 33.2,
        action: { type: 'scroll-panel', selector: '.rc-master-scroll', toRatio: 0.34, durationMs: 2000 },
      },
      {
        atSec: 35.6,
        action: {
          type: 'click',
          selector: '.rc-ed-article button.rc-anchor',
          beaconLabel: 'INLINE CITATION PROVENANCE',
          sfx: 'extract',
        },
      },
      {
        atSec: 36.1,
        action: {
          type: 'camera-focus',
          selector: 'aside.rc-cite-drawer',
          scale: 1.15,
          dim: 0.42,
          label: 'PROVENANCE // 行内原文溯源',
          durationMs: 2400,
        },
      },
      {
        atSec: 38.7,
        action: { type: 'camera-focus', reset: true },
      },
      {
        atSec: 38.9,
        action: {
          type: 'click',
          selector: 'aside.rc-cite-drawer > header button',
          textMatch: '关闭',
          sfx: 'click',
        },
      },

      // Evidence Vault -> 1-to-1 auditable sources
      {
        atSec: 39.6,
        action: {
          type: 'click-tour',
          target: 'rsch-vault',
          fallbackLabel: '证据库',
          beaconLabel: 'EVIDENCE VAULT · 原始信源',
          sfx: 'shutter',
        },
      },
      {
        atSec: 40.8,
        action: { type: 'scroll-panel', selector: '.rc-vault-scroll', toRatio: 0.54, durationMs: 4200 },
      },
    ],
  },

  // =========================================================================
  // ACT 4 · CURR — CURRICULUM STUDIO (75.000s – 150.000s | 35.0 bars)
  // Blank new course (`未命名新建课程`) -> Goal Enter -> Title & Charter materialize
  // -> Brief Cross-Bench RSCH Swarm Peek -> Back to Library -> 5-Node Skill Map Reveal
  // -> Unhurried Deep Learning (Live Read-Aloud Silence -> Whiteboard Live Stroke Draw
  //    -> Interactive Principle Machine -> Game) -> Exam Room & Hermes Profiler
  // =========================================================================
  {
    id: 'act-04-curr',
    num: 4,
    code: 'CURR',
    label: '学科课程',
    en: 'CURRICULUM STUDIO',
    startSec: 75.0,
    durationSec: 75.0,
    voUrl: '/tour/vo-04a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 25.041,
    voClips: [
      {
        id: 'vo-04a',
        url: '/tour/vo-04a.mp3',
        zhUrl: '/tour/zh/vo-04a.mp3',
        jaUrl: '/tour/ja/vo-04a.mp3',
        atSec: 0.6,
        durationSec: 25.041,
        zhDurationSec: 31.305,
        jaDurationSec: 30.6,
        role: 'narrator',
      },
      // Clean zero-VO listening window (35.841s -> 44.400s) preserving `39.4..43.4s` live `朗读本页` TTS!
      {
        id: 'vo-04b',
        url: '/tour/vo-04b.mp3',
        zhUrl: '/tour/zh/vo-04b.mp3',
        jaUrl: '/tour/ja/vo-04b.mp3',
        atSec: 44.4,
        durationSec: 20.529,
        zhDurationSec: 24.177,
        jaDurationSec: 23.736,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 5.8,
        zh: '为从零建立一门学科的系统认知——从一个学习目标出发，',
        en: 'To master a discipline from the ground up, start with a single learning goal.',
        ja: '一つの分野を基礎から体系的に学ぶため、目標を定め、',
        voice: 'narrator',
      },
      {
        atSec: 5.8,
        endSec: 9.8,
        zh: '建立课程，循序研习，直至独立应考。',
        en: 'Build a course, study in sequence, then sit the exam.',
        ja: '講座を組み立て、試験で理解度を測る。',
        voice: 'narrator',
      },
      {
        atSec: 9.8,
        endSec: 14.9,
        zh: '空白课程上，写下古苏美尔语。学习契约随即生成。',
        en: 'A blank course becomes Ancient Sumerian, complete with a learning charter.',
        ja: '白紙の講座に古代シュメール語を指定。学習計画が生成される。',
        voice: 'narrator',
      },
      {
        atSec: 14.9,
        endSec: 18.0,
        zh: '研究集群跨台启动，搜集名校大纲、',
        en: 'The Research Swarm gathers university syllabi,',
        ja: '研究ラボと連携し、大学のシラバス、',
        voice: 'narrator',
      },
      {
        atSec: 18.0,
        endSec: 21.9,
        zh: '开放教材、教学视频与代码语料，汇入课程藏书。',
        en: 'open textbooks, videos and code samples.',
        ja: '公開教材、講義映像、コード例を収集。',
        voice: 'narrator',
      },
      {
        atSec: 21.9,
        endSec: 27.8,
        zh: '技能地图展开五个递进单元，将教材章节与相关语料逐一对应。',
        en: 'The Skill Map connects five progressive units to their source material.',
        ja: 'スキルマップ上の五つの単元に教材を割り当てる。',
        voice: 'narrator',
      },
      {
        atSec: 27.8,
        endSec: 31.5,
        zh: '第一课，从构词规律开始。',
        en: 'The first lesson examines word structure.',
        ja: '最初の課題は語の構造。',
        voice: 'narrator',
      },
      {
        atSec: 31.5,
        endSec: 34.5,
        zh: '随后，聆听原文。',
        en: 'Then comes the reading.',
        ja: '続いて本文を読み上げる。',
        voice: 'narrator',
      },
      {
        atSec: 44.4,
        endSec: 49.3,
        zh: '遇到难解的语法，随时向页边的伴学助手提问。',
        en: 'When grammar gets difficult, the tutor is right beside the text.',
        ja: '難しい文法は、本文の横でチューターに相談。',
        voice: 'narrator',
      },
      {
        atSec: 49.3,
        endSec: 53.8,
        zh: '互动白板上，句法结构逐笔展开。',
        en: 'An Excalidraw whiteboard reveals the structure, stroke by stroke.',
        ja: 'ホワイトボードに構文図が一筆ずつ描かれる。',
        voice: 'narrator',
      },
      {
        atSec: 53.8,
        endSec: 58.8,
        zh: '拨动原理机的参数，观察动词与论元的对应关系。',
        en: 'Adjust the Interactive Principle Machine to test verb alignment.',
        ja: '対話型シミュレーターで条件を変え、動詞の一致規則を検証。',
        voice: 'narrator',
      },
      {
        atSec: 58.8,
        endSec: 62.2,
        zh: '再进入泥板工坊，亲手练习楔形文字。',
        en: 'Practice cuneiform on a clay tablet.',
        ja: '粘土板で楔形文字を練習する。',
        voice: 'narrator',
      },
      {
        atSec: 62.2,
        endSec: 65.0,
        zh: '最后，考场启封。独立作答。',
        en: 'Then the Exam Room unseals the test.',
        ja: '試験室で問題を開封。',
        voice: 'narrator',
      },
      {
        atSec: 65.0,
        endSec: 70.0,
        zh: '赫尔墨斯测写师持续记录能力变化，标出下一处需要突破的难点。',
        en: 'Hermes tracks progress and identifies the next gap in understanding.',
        ja: 'エルメスが習熟度を記録し、次の課題を特定する。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        armCurtain: {
          id: 'curr-v01',
          blankTitle: '未命名新建课程',
          hideSelectors: [
            '#curr-v01 .curr-charter .curr-dials',
            '#curr-v01 .curr-charter .curr-bpfield',
            '#curr-v01 .curr-charter .curr-dos-annot',
            '#curr-v01 .curr-charter .curr-dos-memo',
            '#curr-v01 .curr-charter #curr-dos-seal',
            '#curr-v01 .curr-charter .curr-bp-actions',
          ],
          maskStreamSelectors: ['#curr-chat-scroll'],
          streamStandbyText: 'NEW COURSE // 学习顾问待命 · 等待输入学习目标',
          keepChatMasked: true,
          blankSlate: {
            hostSelector: '#curr-v01 .curr-charter #curr-bp-scroll',
            kicker: 'RL-CURR // BLANK NEW COURSE',
            title: '未命名新建课程',
            desc: '等待输入学习目标以生成课程名称与学习契约',
            tags: ['BLANK SLATE', 'SYLLABUS PENDING'],
          },
          instantRevealSelectors: ['#curr-v01 .curr-charter .curr-dials', '#curr-v01 .curr-charter .curr-dos-annot'],
          revealGroups: [
            {
              selector: '#curr-v01 .curr-charter .curr-bpfield',
              staggerMs: 140,
              delayBeforeMs: 40,
              sfx: 'key',
              orangePulse: true,
            },
            {
              selector: '#curr-v01 .curr-charter #curr-dos-seal, #curr-v01 .curr-charter .curr-dos-memo, #curr-v01 .curr-charter .curr-bp-actions',
              staggerMs: 120,
              delayBeforeMs: 880,
              sfx: 'click',
              orangePulse: true,
            },
          ],
          revealStartDelayMs: 180,
          maxArmedMs: 20000,
        },
        action: {
          type: 'archive-transit',
          fromStudio: 'research',
          fromKey: 'rschProposal',
          toStudio: 'curriculum',
          toKey: 'currFeatured',
          cassetteLabel: 'CURR · 新建学科课程',
          fieldDwellMs: 1100,
        },
      },

      // Blank new course -> Zoom & type goal -> Enter -> Title (`古苏美尔语`) & charter pop out
      {
        atSec: 5.6,
        action: {
          type: 'click-tour',
          target: 'curr-step01',
          fallbackLabel: '澄清与契约',
          beaconLabel: 'CHARTER · 空白新建课程',
          sfx: 'shutter',
          skipIfSelected: true,
        },
      },
      {
        atSec: 6.2,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: '#curr-chat-ta',
          streamSelector: '#curr-chat-scroll',
          userText: '零基础自学古苏美尔语，目标 12 周能独立转写并读懂乌尔第三王朝简短碑铭。',
          aiReplyText: '课程已创建：《古苏美尔语》。12 周学习契约已生成，即将派往研究台全网聚课。',
          aiSenderLabel: '学习顾问',
          typeDurationMs: 2000,
          zoomScale: 1.24,
          goalBadge: 'GOAL // 从空白新课生成学习契约',
          reactionSelector: '#curr-v01 .curr-charter',
          reactionLabel: '古苏美尔语 · 课程契约逐项落盘',
          reactionHoldMs: 1800,
          revealCurtainId: 'curr-v01',
        },
      },
      {
        atSec: 12.8,
        action: {
          type: 'click',
          selector: '#bp-go02',
          beaconLabel: '下一步 · 群研与藏书',
          sfx: 'shutter',
        },
      },

      // Cross-Bench RSCH Swarm Peek (~4.6s): jump to Sumerian Swarm in RSCH, gather sources, return to Library!
      {
        atSec: 14.0,
        autoReveal: {
          selector: '#curr-v02 .curr-persp .curr-persp-card',
          staggerMs: 85,
          maxStaggerItems: 6,
          sfx: 'click',
          orangePulse: true,
          waitTimeoutMs: 8000,
        },
        action: {
          type: 'curr-swarm-peek',
          durationMs: 4600,
          returnFace: '02',
          beaconLabel: '跨台派单 · 研究台全网采课',
        },
      },

      // Back in Research Library: 3 experts + world syllabi / open PDF / YouTube / GitHub
      {
        atSec: 20.6,
        action: {
          type: 'spotlight',
          selector: '.curr-persp',
          beaconLabel: '三席专家会审',
          durationMs: 1400,
          sfx: 'click',
        },
      },
      {
        atSec: 22.2,
        action: { type: 'scroll-panel', selector: '#curr-v02 .curr-lib-scroll', toRatio: 0.45, durationMs: 1600 },
      },
      {
        atSec: 24.0,
        action: { type: 'scroll-panel', selector: '#curr-v02 .curr-lib-scroll', toRatio: 0.9, durationMs: 1600 },
      },

      // Skill Map: 5 units materialize 1 -> 2 -> 3 -> 4 -> 5 with animated links + click U1
      {
        atSec: 26.2,
        action: {
          type: 'click-tour',
          target: 'curr-step03',
          fallbackLabel: '技能地图',
          beaconLabel: 'SKILL MAP · 五阶技能地图',
          sfx: 'shutter',
        },
      },
      {
        atSec: 26.8,
        action: {
          type: 'curr-skillmap-reveal',
          durationMs: 6800,
          nodeStaggerMs: 280,
          clickNodeId: 'U1',
          beaconLabel: '五个递进单元 · 教材与语料逐阶挂载',
        },
      },

      // Deep Learning: calm problem framing -> 4.0s crisp `朗读本页` live TTS silence window
      {
        atSec: 34.4,
        armCurtain: {
          id: 'curr-tutor',
          hideSelectors: ['#curr-tutor-mounts > button'],
          maskStreamSelectors: ['#curr-tutor-body'],
          streamStandbyText: 'COMPANION STANDBY // 遇到难点随时发问召唤板书与原理机',
          keepChatMasked: false,
          revealGroups: [
            {
              selector: '#curr-tutor-body > *:not([data-tour-ephemeral="true"])',
              staggerMs: 65,
              maxStaggerItems: 4,
              fromEnd: true,
              sfx: 'key',
              orangePulse: true,
            },
            {
              selector: '#curr-tutor-mounts > button',
              staggerMs: 85,
              delayBeforeMs: 80,
              sfx: 'click',
              orangePulse: true,
            },
          ],
          revealStartDelayMs: 100,
          maxArmedMs: 20000,
        },
        action: {
          type: 'click-tour',
          target: 'curr-step04',
          fallbackLabel: '深度学习',
          beaconLabel: 'DEEP LEARNING · 深度学习课堂',
          sfx: 'shutter',
        },
      },
      {
        atSec: 39.4,
        action: { type: 'audio-duck', gain: 0.16, fadeMs: 240 },
      },
      {
        atSec: 39.4,
        action: {
          type: 'curr-read-aloud',
          durationMs: 3800,
          duckGain: 0.16,
          beaconLabel: '▶ 朗读本页 · LIVE TTS',
        },
      },
      {
        atSec: 43.3,
        action: { type: 'audio-duck', gain: null, fadeMs: 280 },
      },

      // Unhurried Companion Tutor -> Live Whiteboard Stroke Draw (2.6s) + Hold (2.0s) -> Principle Machine (3.6s) -> Game (2.4s)
      {
        atSec: 44.6,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: '#curr-tutor-ta',
          streamSelector: '#curr-tutor-body',
          userText: '这段动词对齐结构没听懂，画板书讲一下',
          aiReplyText: '已展开互动白板实时板书，随后可切入互动原理机与泥板工坊演练。',
          aiSenderLabel: '伴学助手',
          typeDurationMs: 1300,
          zoomScale: 1.22,
          goalBadge: 'GOAL // 页边发问召唤互动白板与原理机',
          reactionSelector: '#curr-tutor-mounts',
          reactionLabel: '板书 · 互动原理机 · 泥板工坊',
          reactionHoldMs: 850,
          revealCurtainId: 'curr-tutor',
        },
      },
      {
        atSec: 48.8,
        action: {
          type: 'curr-companion-demo',
          promptText: '',
          typeDurationMs: 0,
          whiteboardDrawMs: 2600,
          whiteboardHoldMs: 2000,
          anatomyHoldMs: 3600,
          gameHoldMs: 2400,
        },
      },

      // Exam Room (paper seal tear) + Hermes Profiler modal
      {
        atSec: 63.4,
        action: {
          type: 'curr-exam-unseal',
          deskHoldMs: 2600,
          profilerHoldMs: 2800,
        },
      },
    ],
  },

  // =========================================================================
  // ACT 5 · CRTV — CREATIVE STUDIO (150.000s – 210.000s | 28.0 bars)
  // Blank new project (`未命名新建项目`, masked world title) -> Enter -> Title & 1:1 Halls materialize
  // -> Script -> 3D Storyboard (Orbit -> Live Camera Height/Look-At/FOV/Actor Orientation -> 1:1 Video Compare)
  // -> Asset Vault (Internet Reference Video Decomposition + 5 Categories + Video Director)
  // =========================================================================
  {
    id: 'act-05-crtv',
    num: 5,
    code: 'CRTV',
    label: '视觉创作',
    en: 'CREATIVE STUDIO',
    startSec: 150.0,
    durationSec: 60.0,
    voUrl: '/tour/vo-05a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 21.082,
    voClips: [
      {
        id: 'vo-05a',
        url: '/tour/vo-05a.mp3',
        zhUrl: '/tour/zh/vo-05a.mp3',
        jaUrl: '/tour/ja/vo-05a.mp3',
        atSec: 0.6,
        durationSec: 21.082,
        zhDurationSec: 26.505,
        jaDurationSec: 23.904,
        role: 'narrator',
      },
      {
        id: 'vo-05b',
        url: '/tour/vo-05b.mp3',
        zhUrl: '/tour/zh/vo-05b.mp3',
        jaUrl: '/tour/ja/vo-05b.mp3',
        atSec: 32.8,
        durationSec: 7.497,
        zhDurationSec: 8.529,
        jaDurationSec: 7.656,
        role: 'narrator',
      },
      {
        id: 'vo-05c',
        url: '/tour/vo-05c.mp3',
        zhUrl: '/tour/zh/vo-05c.mp3',
        jaUrl: '/tour/ja/vo-05c.mp3',
        atSec: 43.8,
        durationSec: 11.697,
        zhDurationSec: 11.457,
        jaDurationSec: 11.76,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 5.0,
        zh: '为拍摄一部高可控的宣传片或影视短片——',
        en: 'To direct a promotional film or short with precision,',
        ja: '映像を狙い通りに演出するため、',
        voice: 'narrator',
      },
      {
        atSec: 5.0,
        endSec: 8.8,
        zh: '先在真实尺度的三维世界里，导演每一个镜头。',
        en: 'stage every frame at full scale in Blender.',
        ja: 'ブレンダーで実寸のセットを組む。',
        voice: 'narrator',
      },
      {
        atSec: 8.8,
        endSec: 14.6,
        zh: '从一份海洋博物馆的创作需求开始，展厅逐一落位，研究集群同步勘景。',
        en: 'A maritime museum brief brings the exhibition halls into place as location research begins.',
        ja: '海洋博物館の企画から展示室を配置し、同時にロケ調査を開始。',
        voice: 'narrator',
      },
      {
        atSec: 14.6,
        endSec: 18.0,
        zh: '剧本锁定节拍，进入三维分镜。',
        en: 'The script sets the rhythm. In the 3D storyboard,',
        ja: '脚本でリズムを決め、三次元の絵コンテへ。',
        voice: 'narrator',
      },
      {
        atSec: 18.0,
        endSec: 23.7,
        zh: '环绕实寸场景，调整机位、视线高度、视场角与角色朝向。',
        en: 'adjust camera height, aim, field of view and character orientation.',
        ja: 'カメラの高さ、視線、画角、人物の向きを調整。',
        voice: 'narrator',
      },
      {
        atSec: 23.7,
        endSec: 28.6,
        zh: '舞台上的每一次调度，都在取景器里实时呈现。',
        en: 'Every move on stage appears instantly in the viewfinder.',
        ja: '演出の変更は、その場でファインダーに反映される。',
        voice: 'narrator',
      },
      {
        atSec: 32.8,
        endSec: 35.3,
        zh: '三维预演，最终成片。',
        en: '3D previs. Final render.',
        ja: 'プリビズと完成映像。',
        voice: 'narrator',
      },
      {
        atSec: 35.3,
        endSec: 38.9,
        zh: '构图、景别、角色走位，逐一吻合。',
        en: 'Framing, scale and blocking match one-to-one.',
        ja: '構図、画角、人物の動線まで、',
        voice: 'narrator',
      },
      {
        atSec: 38.9,
        endSec: 41.1,
        zh: '镜头，尽在掌控。',
        en: 'The director stays in control.',
        ja: '一対一で一致する。',
        voice: 'narrator',
      },
      {
        atSec: 43.8,
        endSec: 47.9,
        zh: '互联网中的参考视频，瞬间拆解为',
        en: 'The Asset Vault instantly decomposes internet reference footage into',
        ja: 'インターネット上の参考映像を、',
        voice: 'narrator',
      },
      {
        atSec: 47.9,
        endSec: 52.8,
        zh: '角色、场景、运镜轨迹、表演节拍与动作资产。',
        en: 'characters, scenes, camera paths, performance beats and motion assets.',
        ja: '人物、場面、カメラ軌道、演技の間、動作素材へ瞬時に分解。',
        voice: 'narrator',
      },
      {
        atSec: 52.8,
        endSec: 57.0,
        zh: '每一项，都能回到分镜，重新编排。',
        en: 'Each element is ready for reuse in a storyboard.',
        ja: '各素材は絵コンテで再利用できる。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        armCurtain: {
          id: 'crtv-world',
          blankTitle: '未命名新建项目',
          maskWorldTitle: true,
          hideSelectors: ['.cw-wall-grid article.cw-wall-card'],
          maskStreamSelectors: ['aside.cr-shell-dock .ad-stream'],
          streamStandbyText: 'NEW PROJECT // 解语花待命 · 等待输入宣传片建景需求',
          keepChatMasked: true,
          blankSlate: {
            hostSelector: 'section.cw-wall-sec[aria-label="场景空间墙"] .cw-wall-grid, .cw-wall-sec .cw-wall-grid, .cw-wall-sec',
            kicker: 'RL-CRTV // BLANK NEW PROJECT',
            title: '未命名新建项目',
            desc: '等待向解语花下达宣传片实景搭景需求',
            tags: ['1:1 BLENDER SETS', 'ZERO GACHA', 'AWAITING BRIEF'],
          },
          revealGroups: [
            {
              selector: 'section.cw-wall-sec[aria-label="场景空间墙"] .cw-wall-grid article.cw-wall-card',
              staggerMs: 135,
              delayBeforeMs: 40,
              sfx: 'key',
              orangePulse: true,
            },
            {
              selector: '.cw-wall-grid article.cw-wall-card',
              staggerMs: 90,
              delayBeforeMs: 420,
              sfx: 'click',
              orangePulse: true,
            },
          ],
          revealStartDelayMs: 180,
          maxArmedMs: 16000,
        },
        action: {
          type: 'archive-transit',
          fromStudio: 'curriculum',
          fromKey: 'currFeatured',
          toStudio: 'creative',
          toKey: 'crtvMuseum',
          toFace: 'world',
          cassetteLabel: 'CRTV · 新建视觉项目',
          fieldDwellMs: 1100,
        },
      },

      // Blank new project -> Enter -> Title (`天津国家海洋博物馆宣传片` / `四翼入海`) & 1:1 halls materialize
      {
        atSec: 5.8,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: 'aside.cr-shell-dock form.ad-input textarea',
          streamSelector: 'aside.cr-shell-dock .ad-stream',
          userText: '新建天津国家海洋博物馆宣传片项目，锁定 1:1 三维展厅实景搭景与角色造型，告别抽卡式生成。',
          aiReplyText: '已立项《天津国家海洋博物馆宣传片 · 四翼入海》，1:1 展厅实景矩阵与群研采景正在逐座生成。',
          aiSenderLabel: '解语花',
          typeDurationMs: 2200,
          zoomScale: 1.24,
          goalBadge: 'GOAL // 从空白项目立项 1:1 搭景',
          reactionSelector: '.cw-wall-grid',
          reactionLabel: '四翼入海 · 1:1 展厅矩阵逐座生成',
          reactionHoldMs: 1600,
          revealCurtainId: 'crtv-world',
        },
      },
      {
        atSec: 12.2,
        action: {
          type: 'click-button',
          text: '派群研采景',
          scope: '.cw-wall-sec',
          beaconLabel: 'SWARM SCOUT PANEL',
          sfx: 'click',
        },
      },

      // Script
      {
        atSec: 14.4,
        action: { type: 'click-tab', label: '正文', beaconLabel: 'STRUCTURED SCRIPT' },
      },
      {
        atSec: 15.3,
        action: { type: 'scroll-panel', selector: '.nv-ms', toRatio: 0.42, durationMs: 1600 },
      },

      // 3D Storyboard: Orbit -> Dramatic Camera Height + Look-At Height + FOV + Actor Orientation -> Dual MP4 1:1 Compare
      {
        atSec: 17.4,
        action: { type: 'click-tab', label: '分镜', beaconLabel: 'LIVE 3D STORYBOARD' },
      },
      {
        atSec: 18.8,
        action: {
          type: 'orbit-3d',
          selector: '.lv-canvas',
          dx: 255,
          dy: -38,
          durationMs: 2400,
          beaconLabel: '1:1 BLENDER 3D ARCHITECTURE',
        },
      },
      {
        atSec: 21.8,
        action: { type: 'select-shot', shotNumber: 6, beaconLabel: '中华海洋文明展厅 · 机位调度' },
      },
      {
        atSec: 23.0,
        action: {
          type: 'operate-character',
          previewFirstMs: 900,
          durationMs: 6200,
          deltaDeg: 135,
          animateCameraControls: true,
          cameraHeightRange: [1.6, 3.4],
          lookHeightRange: [1.6, 3.2],
          fovRange: [26, 56],
          beaconLabel: '实时精调 · 机位高度 / 看向高度 / 视场角 / 朝向',
        },
      },
      {
        atSec: 31.6,
        action: { type: 'select-shot', shotNumber: 8, beaconLabel: '发现之旅展厅 · 1:1 成片对比' },
      },
      {
        atSec: 32.8,
        action: { type: 'audio-duck', gain: 0.22, fadeMs: 240 },
      },
      {
        atSec: 32.8,
        action: {
          type: 'crtv-stage-mode',
          mode: 'preview-video',
          playMs: 4400,
          muted: true,
          duckGain: 0.22,
          beaconLabel: '预演视频 (3D PRE-VIS)',
        },
      },
      {
        atSec: 37.6,
        action: {
          type: 'crtv-stage-mode',
          mode: 'final-cut',
          playMs: 4800,
          muted: false,
          duckGain: 0.22,
          beaconLabel: '已选成片 (1:1 FINAL FILM)',
        },
      },
      {
        atSec: 42.8,
        action: { type: 'audio-duck', gain: null, fadeMs: 280 },
      },

      // Asset Vault: Internet Reference Video Decomposition + 5 craft categories + Video Director handoff
      {
        atSec: 43.6,
        action: { type: 'click-tab', label: '素材', beaconLabel: 'ASSET VAULT · 互联网参考视频拆解' },
      },
      {
        atSec: 44.8,
        action: {
          type: 'click',
          selector: 'button.vt-decomp-toggle',
          beaconLabel: '互联网视频拆解 · VIDEO DECOMPOSE',
          sfx: 'click',
        },
      },
      {
        atSec: 46.8,
        action: {
          type: 'click',
          selector: 'button.vt-decomp-toggle',
          sfx: 'click',
        },
      },
      {
        atSec: 47.4,
        action: {
          type: 'inspect-vault',
          category: 'character',
          titleMatch: '蓝西装礼帽男子',
          beaconLabel: 'VAULT · 人物 CHARACTER',
        },
      },
      {
        atSec: 49.4,
        action: {
          type: 'inspect-vault',
          category: 'scene',
          titleMatch: '水上科幻拱门通道',
          beaconLabel: 'VAULT · 场景 SCENE',
        },
      },
      {
        atSec: 51.4,
        action: {
          type: 'inspect-vault',
          category: 'camera',
          titleMatch: '水上科幻拱门通道',
          beaconLabel: 'VAULT · 运镜 CAMERA',
        },
      },
      {
        atSec: 53.4,
        action: {
          type: 'inspect-vault',
          category: 'performance',
          titleMatch: '西装男子凝视转场复切',
          beaconLabel: 'VAULT · 表演 24FPS BEATS',
        },
      },
      {
        atSec: 55.4,
        action: {
          type: 'inspect-vault',
          category: 'motion',
          titleMatch: '展厅漫步仰望',
          beaconLabel: 'VAULT · 动作 角色漫步',
        },
      },
      {
        atSec: 57.0,
        action: {
          type: 'spotlight',
          selector: 'aside.vt-right .vt-foot .vt-carry button',
          textMatch: '视频导演',
          beaconLabel: 'VIDEO DIRECTOR · ASSET HANDOFF',
          durationMs: 1800,
          sfx: 'extract',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 6 · EXPL — EXPLORATION STUDIO (210.000s – 267.857s | 27.0 bars)
  // Blank itinerary + Virgin Map (ZERO pins!) -> Enter -> Synchronized Stops + Map Markers Pop-Up
  // -> Public Geo/Arch 3D Whitebox -> Field Kit -> Post-Shoot Review
  // -> Extended 14.5s Aerial Coastal Rehearsal (`▶ 预演`) w/ soaring music!
  // =========================================================================
  {
    id: 'act-06-expl',
    num: 6,
    code: 'EXPL',
    label: '规划探索',
    en: 'EXPLORATION STUDIO',
    startSec: 210.0,
    durationSec: 57.857,
    voUrl: '/tour/vo-06a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 23.049,
    voClips: [
      {
        id: 'vo-06a',
        url: '/tour/vo-06a.mp3',
        zhUrl: '/tour/zh/vo-06a.mp3',
        jaUrl: '/tour/ja/vo-06a.mp3',
        atSec: 0.6,
        durationSec: 23.049,
        zhDurationSec: 23.841,
        jaDurationSec: 24.624,
        role: 'narrator',
      },
      {
        id: 'vo-06b',
        url: '/tour/vo-06b.mp3',
        zhUrl: '/tour/zh/vo-06b.mp3',
        jaUrl: '/tour/ja/vo-06b.mp3',
        atSec: 29.0,
        durationSec: 9.585,
        zhDurationSec: 10.953,
        jaDurationSec: 10.704,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 5.3,
        zh: '为完成一次高质量的旅行与商业外拍——出发之前，先抵达现场。',
        en: 'To plan a travel or commercial shoot, scout the location before departure.',
        ja: '旅の撮影や商業ロケの質を高めるため、出発前に現地を下見する。',
        voice: 'narrator',
      },
      {
        atSec: 5.3,
        endSec: 8.0,
        zh: '以大连冬海为目的地，',
        en: 'The destination is Dalian in winter.',
        ja: '目的地は冬の大連。',
        voice: 'narrator',
      },
      {
        atSec: 8.0,
        endSec: 12.6,
        zh: '空白行程逐站展开，地图上的机位同步亮起。',
        en: 'As the itinerary takes shape, matching pins appear on the empty map.',
        ja: '行程に合わせ、白紙の地図に撮影地点が現れる。',
        voice: 'narrator',
      },
      {
        atSec: 12.6,
        endSec: 18.5,
        zh: '系统依据公开地理与建筑数据，实时构建三维白模。',
        en: 'Using public geographic and building data, the system constructs a live 3D whitebox.',
        ja: '公開地理情報と建物データから三次元白模型を即時生成。',
        voice: 'narrator',
      },
      {
        atSec: 18.5,
        endSec: 21.8,
        zh: '太阳沿天际移动，楼影随之延伸。',
        en: 'Sunlight shifts. Shadows lengthen.',
        ja: '太陽の動きに応じて影が伸びる。',
        voice: 'narrator',
      },
      {
        atSec: 21.8,
        endSec: 26.5,
        zh: '切入相机视角，在出发前，确定光线与构图。',
        en: 'From the camera position, preview the composition before arriving.',
        ja: 'カメラ視点で光と構図を確認する。',
        voice: 'narrator',
      },
      {
        atSec: 29.0,
        endSec: 32.1,
        zh: '离线行囊，随行记录。',
        en: 'Field Kit keeps notes available offline.',
        ja: '現地キットでオフライン記録。',
        voice: 'narrator',
      },
      {
        atSec: 32.1,
        endSec: 36.5,
        zh: '归来之后，实拍照片与沿途见闻汇成游记。',
        en: 'Review brings photographs and travel journals together.',
        ja: '帰着後、写真と記録を紀行にまとめる。',
        voice: 'narrator',
      },
      {
        atSec: 36.5,
        endSec: 41.3,
        zh: '现在，沿着预定航线，掠过冬日的大连海岸。',
        en: 'Now follow the scouting route across Dalian’s winter coastline.',
        ja: '航路に沿って、冬の大連の海岸線を飛行する。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        armCurtain: {
          id: 'expl-plan',
          blankTitle: '未命名新建规划',
          maskMapMarkers: true,
          hideSelectors: ['.ex-list button', '.ex-list .exl-xp-sub'],
          maskStreamSelectors: ['.exl-dock .ad-stream'],
          streamStandbyText: 'NEW PLAN // 旅拍搭档待命 · 等待输入旅行与外拍想法',
          keepChatMasked: true,
          blankSlate: {
            hostSelector: '.ex-list',
            kicker: 'RL-EXPL // BLANK ITINERARY',
            title: '未命名新建规划',
            desc: '空地图待命中 · 等待向旅拍搭档输入行程想法',
            tags: ['0 STOPS', '0 MAP PINS', 'AWAITING ROUTE'],
            compact: true,
          },
          revealGroups: [
            {
              selector: '.ex-list button, .ex-list .exl-xp-sub',
              staggerMs: 130,
              maxStaggerItems: 14,
              delayBeforeMs: 40,
              sfx: 'key',
              orangePulse: true,
            },
          ],
          revealStartDelayMs: 180,
          maxArmedMs: 16000,
        },
        action: {
          type: 'archive-transit',
          fromStudio: 'creative',
          fromKey: 'crtvMuseum',
          toStudio: 'exploration',
          toKey: 'explDalian',
          cassetteLabel: 'EXPL · 新建外拍规划',
          fieldDwellMs: 1100,
        },
      },

      // Blank itinerary + Virgin map -> Enter -> Title snaps in & Left Stops + Center Map Pins pop up together!
      {
        atSec: 5.8,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: '.exl-dock .ad-input textarea',
          streamSelector: '.exl-dock .ad-stream',
          userText: '新建大连冬日海边旅行与商业外拍规划，搜集小红书高出片机位并规划避风路线。',
          aiReplyText: '已生成《星海广场 · 12月16日》，聚合 34 条小红书实拍帖，左侧行程与地图机位正在同步落点。',
          aiSenderLabel: '旅拍搭档',
          typeDurationMs: 2100,
          zoomScale: 1.24,
          goalBadge: 'GOAL // 空地图同步落点真实机位',
          reactionSelector: '.ex-list',
          reactionLabel: '行程列表与地图坐标同步弹出',
          reactionHoldMs: 2000,
          revealCurtainId: 'expl-plan',
        },
      },
      {
        atSec: 13.0,
        action: {
          type: 'click-tour',
          target: 'expl-stop-0',
          fallbackSelector: '.ex-list button',
          beaconLabel: '星海公园六七号避风机位',
          sfx: 'click',
        },
      },

      // Vantage Spots + Real 3D Whitebox (public geo/arch real sunlight & POV framing)
      {
        atSec: 14.0,
        action: { type: 'click-tab', label: '机位', beaconLabel: '3D WHITEBOX · 公开地理白模' },
      },
      {
        atSec: 15.0,
        action: {
          type: 'expl-whitebox-demo',
          timeWaypoints: [420, 720, 985, 1050, 965],
          timeSweepMs: 3400,
          yawFrom: 15,
          yawTo: 135,
          pitchWaypoints: [0, 14, 6],
          cameraSweepMs: 4000,
          beaconLabel: '3D WHITEBOX · 真实光照与机位构图',
        },
      },

      // Field Kit
      {
        atSec: 27.4,
        action: { type: 'click-tab', label: '现场', beaconLabel: 'FIELD KIT · 离线勘景' },
      },
      {
        atSec: 28.6,
        action: {
          type: 'spotlight',
          selector: '.exf-prep',
          beaconLabel: '准备离线使用 · PHONE KIT',
          durationMs: 1600,
          sfx: 'click',
        },
      },
      {
        atSec: 30.4,
        action: {
          type: 'spotlight',
          selector: '.exf-records, .exf-note',
          beaconLabel: 'ON-SITE CAPTURE NOTES',
          durationMs: 1400,
        },
      },

      // Post-Shoot Review
      {
        atSec: 32.4,
        action: { type: 'click-tab', label: '回顾', beaconLabel: 'REVIEW & TRAVELOGUE · 归来回顾' },
      },
      {
        atSec: 33.4,
        action: { type: 'scroll-panel', selector: '.exr-body', toRatio: 0.48, durationMs: 2000 },
      },
      {
        atSec: 35.6,
        action: { type: 'scroll-panel', selector: '.exr-body', toRatio: 0.96, durationMs: 2000 },
      },

      // Back to Plan -> Extended 14.5s Live Coastal Rehearsal (`▶ 预演`) across 3-4 stops!
      {
        atSec: 38.6,
        action: { type: 'click-tab', label: '计划', beaconLabel: 'PLAN · 海岸线实景预演' },
      },
      {
        atSec: 39.8,
        action: {
          type: 'click-tour',
          target: 'expl-rehearse',
          fallbackSelector: '.exl-rehearse-trigger',
          beaconLabel: '▶ LIVE COASTAL REHEARSAL · 14.5S',
          sfx: 'extract',
        },
      },
      {
        atSec: 54.4,
        action: {
          type: 'click-tour',
          target: 'expl-rehearse',
          fallbackSelector: '.exl-rehearse-trigger',
          beaconLabel: '■ STOP PREVIEW',
          sfx: 'click',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 7 · ENGR — ENGINEERING PLATFORM (267.857s – 330.000s | 29.0 bars)
  // Architecture Map hover sweep -> Live Explainer MP4 (4.0s silence) -> CodeGraph
  // -> Decision Board (screenshot written directly into requirement -> agent auto-recognizes/plans/codes)
  // -> Task Execution (Lane 1 -> Lane 3 live flow + logs) -> Verification Page (cold pre-logged-in admin edit matrix)
  // =========================================================================
  {
    id: 'act-07-engr',
    num: 7,
    code: 'ENGR',
    label: '工程开发',
    en: 'ENGINEERING PLATFORM',
    startSec: 267.857,
    durationSec: 62.143,
    voUrl: '/tour/vo-07a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 12.801,
    voClips: [
      {
        id: 'vo-07a',
        url: '/tour/vo-07a.mp3',
        zhUrl: '/tour/zh/vo-07a.mp3',
        jaUrl: '/tour/ja/vo-07a.mp3',
        atSec: 0.6,
        durationSec: 12.801,
        zhDurationSec: 12.921,
        jaDurationSec: 13.368,
        role: 'narrator',
      },
      // Clean 5.511s zero-VO listening window (16.089s -> 21.600s) preserving `17.4..21.0s` live Explainer Video MP4!
      {
        id: 'vo-07b',
        url: '/tour/vo-07b.mp3',
        zhUrl: '/tour/zh/vo-07b.mp3',
        jaUrl: '/tour/ja/vo-07b.mp3',
        atSec: 21.6,
        durationSec: 18.081,
        zhDurationSec: 19.665,
        jaDurationSec: 20.136,
        role: 'narrator',
      },
      {
        id: 'vo-07c',
        url: '/tour/vo-07c.mp3',
        zhUrl: '/tour/zh/vo-07c.mp3',
        jaUrl: '/tour/ja/vo-07c.mp3',
        atSec: 44.6,
        durationSec: 12.753,
        zhDurationSec: 13.785,
        jaDurationSec: 15.024,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 5.8,
        zh: '为实现真实多仓软件的全自动化开发——先看清系统全貌。',
        en: 'To automate software development across repositories, start with the architecture.',
        ja: '実用システムの複数リポジトリにまたがる開発を自動化する。まずは全体構成を把握。',
        voice: 'narrator',
      },
      {
        atSec: 5.8,
        endSec: 9.2,
        zh: '智慧旅游项目，二十六座代码仓。',
        en: 'Twenty-six repositories power Smart Tourism.',
        ja: '二十六のリポジトリを結ぶ',
        voice: 'narrator',
      },
      {
        atSec: 9.2,
        endSec: 12.6,
        zh: '架构图贯通跨仓调用链，',
        en: 'The Architecture Map traces calls across them.',
        ja: '呼び出し経路を、構成図と',
        voice: 'narrator',
      },
      {
        atSec: 12.6,
        endSec: 15.6,
        zh: '讲解影像同步展开。',
        en: 'The explainer follows each connection.',
        ja: '映像で確認する。',
        voice: 'narrator',
      },
      {
        atSec: 21.6,
        endSec: 24.4,
        zh: '代码图谱揭示跨仓依赖。',
        en: 'CodeGraph reveals dependencies across repositories.',
        ja: 'コードグラフで依存関係を確認。',
        voice: 'narrator',
      },
      {
        atSec: 24.4,
        endSec: 27.8,
        zh: '将缺陷截图直接写入需求单。',
        en: 'Embed a defect screenshot directly in the requirement.',
        ja: '不具合のスクショを要件に直接貼り付ける。',
        voice: 'narrator',
      },
      {
        atSec: 27.8,
        endSec: 31.6,
        zh: '智能体自动识别异常，定位根因，',
        en: 'The agent detects the fault, diagnoses its root cause,',
        ja: 'エージェントが異常を認識し、根本原因を特定。',
        voice: 'narrator',
      },
      {
        atSec: 31.6,
        endSec: 34.6,
        zh: '制定修复方案，随即改写代码。',
        en: 'plans the fix and edits the code automatically.',
        ja: '修正計画を立て、コードを自動修正する。',
        voice: 'narrator',
      },
      {
        atSec: 34.6,
        endSec: 38.0,
        zh: '任务从排队，到执行，再到待验收。',
        en: 'Tasks move from queue to execution to verification,',
        ja: '待機、実行、検証へ。',
        voice: 'narrator',
      },
      {
        atSec: 38.0,
        endSec: 41.5,
        zh: '每一步，都留下执行轨迹、代码差异与实时日志。',
        en: 'with live traces, diffs and logs.',
        ja: '履歴、差分、ログを追跡できる。',
        voice: 'narrator',
      },
      {
        atSec: 44.6,
        endSec: 50.5,
        zh: '在已登录的管理后台，自然语言测试卡驱动真实浏览器，逐项验证编辑矩阵，',
        en: 'A natural-language test card drives a live browser through the signed-in admin grid.',
        ja: 'ログイン済みの管理画面で、自然言語のテスト指示が実ブラウザを操作。',
        voice: 'narrator',
      },
      {
        atSec: 50.5,
        endSec: 53.3,
        zh: '捕获接口流量。',
        en: 'It captures API traffic.',
        ja: '編集項目を検証し、通信を記録する。',
        voice: 'narrator',
      },
      {
        atSec: 53.3,
        endSec: 56.3,
        zh: '绿色亮起，验收通过。',
        en: 'The result turns green. Verification passed.',
        ja: '判定は緑。検証完了。',
        voice: 'narrator',
      },
      {
        atSec: 56.3,
        endSec: 59.8,
        zh: '五座实验室，同一套操作系统。',
        en: 'Five labs. One operating system.',
        ja: '五つのラボ、一つのOS。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'archive-transit',
          fromStudio: 'exploration',
          fromKey: 'explDalian',
          toStudio: 'engineering',
          toKey: 'engrTourism',
          toFace: '01',
          cassetteLabel: 'ENGR · 智慧文旅多仓平台',
          fieldDwellMs: 1100,
        },
      },
      // Second pre-login guard (handles direct Act 7 jumps cleanly)
      { atSec: 5.6, action: { type: 'engr-prelogin', surfaceId: 'admin' } },

      // Architecture Map hover sweep across layers + node inspector drawer peek
      {
        atSec: 6.4,
        action: {
          type: 'engr-arch-sweep',
          durationMs: 5600,
          inspectNodeDrawerMs: 1400,
          beaconLabel: '26 REPOS · CALL-CHAIN SWEEP',
        },
      },

      // Architecture Explainer Video MP4 inside clean zero-VO silence window + BGM duck to 0.18
      {
        atSec: 17.4,
        action: { type: 'audio-duck', gain: 0.18, fadeMs: 240 },
      },
      {
        atSec: 17.4,
        action: {
          type: 'engr-play-video',
          playMs: 3600,
          duckGain: 0.18,
          beaconLabel: '架构讲解视频 · LIVE MP4',
        },
      },
      {
        atSec: 21.1,
        action: { type: 'audio-duck', gain: null, fadeMs: 260 },
      },

      // CodeGraph AST dependency view
      {
        atSec: 21.6,
        action: {
          type: 'click-tab',
          label: 'CODEGRAPH',
          scope: '.enlive-subtabs',
          beaconLabel: 'CODEGRAPH · AST 跨仓依赖',
        },
      },

      // Decision Board + `DSH 主控`: writing screenshot directly into requirement -> auto diagnose/plan/code
      {
        atSec: 25.0,
        armCurtain: {
          id: 'engr-plan',
          hideSelectors: [],
          maskStreamSelectors: ['.enlive-dock-col .ad-stream'],
          streamStandbyText: 'DSH LEAD STANDBY // 等待将缺陷截图写入需求单',
          keepChatMasked: false,
          revealGroups: [
            {
              selector: '.enlive-dock-col .ad-stream > *:not([data-tour-ephemeral="true"])',
              staggerMs: 85,
              maxStaggerItems: 6,
              fromEnd: true,
              sfx: 'key',
              orangePulse: true,
            },
          ],
          revealStartDelayMs: 60,
          maxArmedMs: 12000,
        },
        action: { type: 'click-tab', label: '拍板', beaconLabel: '需求拍板 · 截图写入需求单' },
      },
      {
        atSec: 25.8,
        action: {
          type: 'engr-plan-demo',
          draftText: '商品发布页右侧表单在 1440px 视口出界，已将缺陷截图直接写入需求单，请自动识图判因、制定计划并实施改码。',
          previewAssetUrl: '/engr-api/projects/eng2_d2fecb68/assets/chg-013-mxsqqe83.png',
          changeId: 'CHG-013',
          composeMs: 3800,
          inspectChangeMs: 4400,
          beaconLabel: 'CHG-013 · 识图判因与主控拍板',
          revealCurtainId: 'engr-plan',
        },
      },

      // Task Execution: Lane 1 -> Lane 3 live flow + stage traces, Git Diff, streaming logs
      {
        atSec: 35.2,
        armCurtain: {
          id: 'engr-build',
          hideSelectors: [],
          collapseSelectors: [
            '.enlive-board > section.enlive-lane:nth-child(3) article.enlive-card:not([data-tour-ephemeral="true"])',
            '.enlive-board > section.enlive-lane:nth-child(1) .xp-empty:not([data-tour-ephemeral="true"])',
          ],
          maxArmedMs: 12000,
        },
        action: { type: 'click-tab', label: '落地', beaconLabel: '任务落地 · TSK-231' },
      },
      {
        atSec: 36.0,
        action: {
          type: 'engr-build-flow',
          taskId: 'TSK-231',
          durationMs: 7600,
          beaconLabel: 'TSK-231 · 任务状态实时流转',
          revealCurtainId: 'engr-build',
          logStaggerMs: 120,
        },
      },

      // Verification Page: pre-logged-in live admin edit matrix + TC-TOUR-01 automated verify + green PASS
      {
        atSec: 44.4,
        action: { type: 'click-tab', label: '验收', beaconLabel: '真机验收 · LIVE AUTO-VERIFY' },
      },
      {
        atSec: 45.4,
        action: {
          type: 'engr-verify-run',
          surfaceId: 'admin',
          cardId: 'TC-TOUR-01',
          autoLogin: true,
          runDurationMs: 14000,
          beaconLabel: 'TC-TOUR-01 · 预登录编辑矩阵验收',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 8 · OPEN JAW — 戛然而止半开口收尾 (330.000s – 354.643s | 11.5 bars)
  // Automation & Data -> Glitch -> 440Hz Muffle + Obsidian #080808 ∞
  // -> Red Queen / EVA NERV Cold System -> Exact Bar 165.0 Downbeat Cut (353.571s)!
  // =========================================================================
  {
    id: 'act-08-open-jaw',
    num: 8,
    code: 'OPEN JAW',
    label: '信号待续',
    en: 'SIGNAL SUSPENDED // AUTO · DATA',
    startSec: 330.0,
    durationSec: 24.643,
    voUrl: '/tour/vo-08a.mp3',
    voDelaySec: 0.15,
    voDurationSec: 9.249,
    voClips: [
      {
        id: 'vo-08a',
        url: '/tour/vo-08a.mp3',
        zhUrl: '/tour/zh/vo-08a.mp3',
        jaUrl: '/tour/ja/vo-08a.mp3',
        atSec: 0.15,
        durationSec: 9.249,
        zhDurationSec: 11.865,
        jaDurationSec: 12.048,
        role: 'narrator',
      },
      {
        id: 'vo-08b',
        url: '/tour/vo-08b.mp3',
        zhUrl: '/tour/zh/vo-08b.mp3',
        jaUrl: '/tour/ja/vo-08b.mp3',
        atSec: 13.5,
        durationSec: 6.864,
        zhDurationSec: 7.954,
        jaDurationSec: 8.29,
        role: 'security',
      },
    ],
    subtitles: [
      {
        atSec: 0.15,
        endSec: 2.5,
        zh: '五座实验室，已上线。',
        en: 'Five labs online.',
        ja: '五つのラボ、稼働中。',
        voice: 'narrator',
      },
      {
        atSec: 2.5,
        endSec: 4.4,
        zh: '另两座正在汇合。',
        en: 'Two converging.',
        ja: '残る二部門が合流する。',
        voice: 'narrator',
      },
      {
        atSec: 4.4,
        endSec: 8.0,
        zh: '自动化工作台，让重复业务自主运行。',
        en: 'Automation turns routine tasks into autonomous workflows.',
        ja: '自動化部門は反復業務を自律化。',
        voice: 'narrator',
      },
      {
        atSec: 8.0,
        endSec: 11.9,
        zh: '数据工程台，让每一次决策，都有据可循。',
        en: 'Data traces decisions back to their source.',
        ja: 'データ部門は判断の根拠を追跡する。',
        voice: 'narrator',
      },
      {
        atSec: 13.5,
        endSec: 15.4,
        zh: '信号暂悬。',
        en: 'Signal suspended.',
        ja: '通信保留。',
        voice: 'security',
      },
      {
        atSec: 15.4,
        endSec: 19.4,
        zh: '自动化工作台，数据工程台。连接待命。',
        en: 'Automation and Data standing by.',
        ja: '自動化部門、データ部門。接続待機。',
        voice: 'security',
      },
      {
        atSec: 19.4,
        endSec: 21.9,
        zh: '下一章，待续。',
        en: 'Next chapter pending.',
        ja: '次章へ続く。',
        voice: 'security',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'camera-focus', reset: true } },
      { atSec: 0.0, action: { type: 'audio-duck', gain: null, fadeMs: 120 } },
      { atSec: 0.0, action: { type: 'lockdown', stage: 'probing', progress: 22 } },
      { atSec: 4.0, action: { type: 'lockdown', stage: 'probing', progress: 58 } },
      { atSec: 8.4, action: { type: 'lockdown', stage: 'probing', progress: 90 } },
      { atSec: 12.4, action: { type: 'sfx', kind: 'glitch' } },
      { atSec: 12.4, action: { type: 'lockdown', stage: 'glitch' } },
      { atSec: 12.9, action: { type: 'audio-muffle', muffled: true, durationSec: 0.35 } },
      { atSec: 12.9, action: { type: 'lockdown', stage: 'open-jaw' } },
      // Abrupt unresolved cliffhanger shear dead on Bar 165.0 downbeat (353.571s absolute)
      { atSec: 23.571, action: { type: 'sfx', kind: 'open-jaw-cut' } },
    ],
  },
];

export const TOUR_TOTAL_SEC: number = Number(
  (TOUR_ACTS[TOUR_ACTS.length - 1].startSec + TOUR_ACTS[TOUR_ACTS.length - 1].durationSec).toFixed(3),
);

/** Resolve the language-specific MP3 URL for a VO clip (`zh`, `en`, or `ja`). */
export function getVoUrlForLang(clip: TourVoClip, lang: TourLang): string {
  if (lang === 'zh') return clip.zhUrl;
  if (lang === 'ja') return clip.jaUrl;
  return clip.url;
}

export const TOUR_ALL_VO_URLS: readonly string[] = TOUR_ACTS.flatMap((act) =>
  act.voClips.map((clip) => clip.url),
);

export const TOUR_ALL_VO_URLS_BY_LANG: Record<TourLang, string[]> = {
  zh: TOUR_ACTS.flatMap((act) => act.voClips.map((clip) => clip.zhUrl)),
  en: TOUR_ACTS.flatMap((act) => act.voClips.map((clip) => clip.url)),
  ja: TOUR_ACTS.flatMap((act) => act.voClips.map((clip) => clip.jaUrl)),
};

/** Resolve which act is active at a given master timeline timestamp (in seconds). */
export function getActAtTime(sec: number): { act: TourAct; index: number; localSec: number } {
  const clamped = Math.max(0, Math.min(sec, TOUR_TOTAL_SEC));
  for (let i = 0; i < TOUR_ACTS.length; i++) {
    const act = TOUR_ACTS[i];
    if (clamped < act.startSec + act.durationSec || i === TOUR_ACTS.length - 1) {
      return { act, index: i, localSec: Math.max(0, clamped - act.startSec) };
    }
  }
  const last = TOUR_ACTS[TOUR_ACTS.length - 1];
  return { act: last, index: TOUR_ACTS.length - 1, localSec: last.durationSec };
}

/** Resolve the active multilingual subtitle line for an act at `localSec`, or null between lines. */
export function getSubtitleAtTime(act: TourAct, localSec: number): TourSubtitle | null {
  for (let i = 0; i < act.subtitles.length; i++) {
    const cur = act.subtitles[i];
    const next = act.subtitles[i + 1];
    const end = cur.endSec ?? (next ? next.atSec : act.durationSec);
    if (localSec >= cur.atSec && localSec < end) {
      return cur;
    }
  }
  return null;
}

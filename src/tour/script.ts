/**
 * ReinLab Cinematic Walkthrough v5 (Dual-Language Female + Cinema Focus)
 * 8-Act Beat-Locked Timeline @ 112 BPM (1 bar = 2.142857s)
 *
 * Dual Female Voice Packs (exact ffprobe durations in `public/tour/manifest.json` & `public/tour/ja/manifest.json`):
 *   - EN Female : `en-GB-SoniaNeural` (Narrator) + `en-US-AriaNeural` (Act 08 bandpass transmission)
 *   - JA Female : `ja-JP-NanamiNeural` (EVA NERV / MAGI clinical operator + Act 08 bridge PA bandpass w/ squelch)
 *
 * Total runtime: 313.929s (146.5 bars @ 112 BPM, 5m 13.9s) — ZERO VO overlap in EITHER EN or JA:
 *   - Act 01 ACCESS   : Bar   0 ..   7  (  0.000s –  15.000s,  7.0 bars) [Early engr-prelogin @ 8.0s]
 *   - Act 02 ARCHIVE  : Bar   7 ..  13  ( 15.000s –  27.857s,  6.0 bars) [Möbius -> 3D Archive -> X—013]
 *   - Act 03 RSCH     : Bar  13 ..  32  ( 27.857s –  68.571s, 19.0 bars) [Zoom+Enter+Reply -> Swarm -> 01 定稿 -> 03 证据库]
 *   - Act 04 CURR     : Bar  32 ..  59  ( 68.571s – 126.429s, 27.0 bars) [3D Transit -> 4.24s Read-Aloud Silence -> Companion -> Exam]
 *   - Act 05 CRTV     : Bar  59 ..  84  (126.429s – 180.000s, 25.0 bars) [3D Transit -> 解语花 -> Shot 6 & 8 Dual MP4 -> Curated Vault]
 *   - Act 06 EXPL     : Bar  84 .. 105  (180.000s – 225.000s, 21.0 bars) [3D Transit -> 旅拍搭档 -> 3D Whitebox -> 5.7s Coastal Swell]
 *   - Act 07 ENGR     : Bar 105 .. 135  (225.000s – 289.286s, 30.0 bars) [3D Transit + Prelogin -> 4.05s Explainer -> 03 Task Flow -> 04 Live Verify]
 *   - Act 08 OPEN JAW : Bar 135 .. 146.5(289.286s – 313.929s, 11.5 bars) [Bar 146.0 = 312.857s razor open-jaw-cut]
 */

import type { LockdownStage } from './tourStore';

export const TOUR_BPM = 112;
export const TOUR_BEAT_SEC = 60 / TOUR_BPM;
export const TOUR_BAR_SEC = TOUR_BEAT_SEC * 4;
export const TOUR_BGM_URL = '/tour/bgm.mp3';
export const TOUR_SHOWCASE_IDS_URL = '/tour/showcase-ids.json';

export type TourLang = 'en' | 'ja';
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
  jaUrl: string;
  /** Offset in seconds relative to this act's startSec. */
  atSec: number;
  /** Exact measured ffprobe duration of EN clip in seconds. */
  durationSec: number;
  /** Exact measured ffprobe duration of JA clip in seconds. */
  jaDurationSec: number;
  role: TourVoiceRole;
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
      reactionLabel?: string;
      reactionHoldMs?: number;
    }
  /**
   * Silent offscreen pre-login into `/t/eng2_d2fecb68/admin/` via loopback auto-login-credentials
   * so ENGR `04 验收` opens already authenticated even in cold incognito browsers.
   */
  | {
      type: 'engr-prelogin';
      surfaceId?: string;
    }
  /**
   * ENGR `03 落地` post-dispatch task lifecycle showcase:
   * Steps through `已派发 -> 执行中 -> 改码自检 -> 待验收` ribbon on `taskId` (`TSK-231`),
   * inspects real `阶段轨迹` -> `Git Diff` -> `执行日志` tabs, and highlights `04 验收 ->`.
   */
  | {
      type: 'engr-build-flow';
      taskId?: string;
      durationMs?: number;
      beaconLabel?: string;
    }
  /**
   * Inter-lab 3D ArchiveField transition (~4.5–5.0s, zero loading flash):
   * Returns to `EntryComparison` (`stage="module"`), slides columns to `toStudio`,
   * highlights & extracts the target `toKey` 3D cassette, and flies through `EmblemTransit`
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
      /** Dwell time in 3D ArchiveField (ms) while sliding & focusing target cassette before extraction. */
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
      /** If > 0, briefly plays 3D `▶ 预演` first, then resets to 0s and live-tunes actor heading. */
      previewFirstMs?: number;
      beaconLabel?: string;
    }
  /**
   * CRTV `03 分镜` stage mode switcher (`3d` / `preview-video` / `final-cut`).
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
  /** CURR `04 深度学习` live `朗读本页` (`#curr-vplay`) playback with smooth BGM ducking & clean stop. */
  | {
      type: 'curr-read-aloud';
      durationMs?: number;
      duckGain?: number;
      beaconLabel?: string;
    }
  /**
   * CURR `04 深度学习` Companion Tutor showcase (zero LLM wait):
   * If `promptText` is non-empty, types it into `#curr-tutor-ta` (skip when preceded by `simulate-chat-turn`);
   * opens pre-staged Whiteboard + completes full diagram, opens Anatomy machine, and opens Practice Game.
   */
  | {
      type: 'curr-companion-demo';
      promptText: string;
      typeDurationMs?: number;
      whiteboardHoldMs?: number;
      anatomyHoldMs?: number;
      gameHoldMs?: number;
    }
  /**
   * CURR `05 考场` + Hermes `测写师`:
   * Clicks `#curr-open-exam`, clicks `#curr-packet-open` (350ms paper seal tear + `sfxTear`),
   * inspects desk, exits `#curr-exam-close`, opens `#curr-lp-badge` profiler modal, then closes.
   */
  | {
      type: 'curr-exam-unseal';
      deskHoldMs?: number;
      profilerHoldMs?: number;
    }
  /**
   * EXPL `02 机位` Stop 0 real 3D `WhiteModel`:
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
   * ENGR `01 地图` (`01 ARCHIFY 架构图`):
   * Left-to-right `mouseenter` sweep across `01 SURF -> 02 GATE -> 03 CORE -> 04 DATA`
   * illuminating live SVG call-chain arcs, plus brief node inspector drawer (`aside.rh-arch-drawer`).
   */
  | {
      type: 'engr-arch-sweep';
      durationMs?: number;
      inspectNodeDrawerMs?: number;
      beaconLabel?: string;
    }
  /** ENGR `01 地图` -> `02 架构讲解视频`: plays real `video.enlive-video-el` MP4 with smooth BGM ducking. */
  | {
      type: 'engr-play-video';
      playMs?: number;
      duckGain?: number;
      beaconLabel?: string;
    }
  /**
   * ENGR `02 拍板` + `DSH 主控`:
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
    }
  /**
   * ENGR `04 验收` live visible automated browser test:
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
  /** Full list of dual-language VO clips in this act. */
  voClips: TourVoClip[];
  /** Multilingual subtitles (EN + JA + ZH) timed relative to act startSec. */
  subtitles: TourSubtitle[];
  /** Live DOM & audio choreography cues timed relative to act startSec. */
  cues: TourCue[];
}

export const TOUR_ACTS: readonly TourAct[] = [
  // =========================================================================
  // ACT 01 · ACCESS (0.000s – 15.000s | 7.0 bars @ 112 BPM)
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
    voDurationSec: 12.768,
    voClips: [
      {
        id: 'vo-01',
        url: '/tour/vo-01.mp3',
        jaUrl: '/tour/ja/vo-01.mp3',
        atSec: 0.6,
        durationSec: 12.768,
        jaDurationSec: 13.8,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 7.4,
        en: 'Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system—',
        ja: 'ReinLab LLC へようこそ。ReinLab は、個人向けの AI 研究・創造オペレーティングシステム。',
        zh: '欢迎来到 ReinLab LLC。ReinLab 是面向个人的 AI 研究与创作操作系统——',
        voice: 'narrator',
      },
      {
        atSec: 7.4,
        endSec: 14.4,
        en: 'intelligence operating inside specialized labs, unified under one archive.',
        ja: '専門ラボごとに知能を配置し、単一アーカイブで統合します。',
        zh: '让智能在各司其职的实验室中运行，归于同一档案库。',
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
      // Early silent offscreen pre-login into `/t/eng2_d2fecb68/admin/` so Act 07 `04 验收` never hits login wall
      { atSec: 8.0, action: { type: 'engr-prelogin', surfaceId: 'admin' } },
      {
        atSec: 9.8,
        action: { type: 'navigate', search: '?preview=entry&design=mobius', sfx: 'extract' },
      },
    ],
  },

  // =========================================================================
  // ACT 02 · ARCHIVE (15.000s – 27.857s | 6.0 bars @ 112 BPM)
  // Ultra-tight Möbius orbit -> 3D ArchiveField -> extract X—013 -> RSCH
  // =========================================================================
  {
    id: 'act-02-archive',
    num: 2,
    code: 'ARCHIVE',
    label: '莫比乌斯档案',
    en: 'MÖBIUS SELECTOR // 3D ARCHIVE FIELD',
    startSec: 15.0,
    durationSec: 12.857,
    voUrl: '/tour/vo-02.mp3',
    voDelaySec: 0.4,
    voDurationSec: 9.792,
    voClips: [
      {
        id: 'vo-02',
        url: '/tour/vo-02.mp3',
        jaUrl: '/tour/ja/vo-02.mp3',
        atSec: 0.4,
        durationSec: 9.792,
        jaDurationSec: 10.896,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.4,
        endSec: 5.8,
        en: 'Start at the Möbius selector. Orbit seven labs, enter the 3D archive,',
        ja: 'メビウス・セレクター起動。7ラボを周回し、三次元アーカイブへ移行。',
        zh: '从莫比乌斯选择器启程。环轨巡航七座实验室，步入三维档案场，',
        voice: 'narrator',
      },
      {
        atSec: 5.8,
        endSec: 11.4,
        en: 'pull dossier X—013, and enter Research.',
        ja: '案巻 X-013 を抽出し、リサーチ台へ展開。',
        zh: '抽取 X—013 案卷，直入实验研究台。',
        voice: 'narrator',
      },
    ],
    cues: [
      { atSec: 0.0, action: { type: 'navigate', search: '?preview=entry&design=mobius' } },
      // Index 0 = CURR -> +2 = ENGR -> -1 = RSCH (index 1)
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
        action: { type: 'click', selector: '.fx-access', beaconLabel: 'EXTRACT X—013', sfx: 'extract' },
      },
      {
        atSec: 10.6,
        action: { type: 'click', selector: '.fp-go', beaconLabel: 'ENTER RSCH SWARM', sfx: 'transit' },
      },
    ],
  },

  // =========================================================================
  // ACT 03 · RSCH — RESEARCH LABORATORY (27.857s – 68.571s | 19.0 bars)
  // Opener -> Zoom+Enter+Reply to Lead AI -> 6-Role Swarm -> 264 Bus / Audit Board / Synthesis
  // -> 01 Master Deliverable inline provenance -> 03 Evidence Vault
  // =========================================================================
  {
    id: 'act-03-rsch',
    num: 3,
    code: 'RSCH',
    label: '01 实验研究',
    en: 'SECTION 01 // RESEARCH LABORATORY',
    startSec: 27.857,
    durationSec: 40.714,
    voUrl: '/tour/vo-03a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 25.776,
    voClips: [
      {
        id: 'vo-03a',
        url: '/tour/vo-03a.mp3',
        jaUrl: '/tour/ja/vo-03a.mp3',
        atSec: 0.6,
        durationSec: 25.776,
        jaDurationSec: 24.192,
        role: 'narrator',
      },
      {
        id: 'vo-03b',
        url: '/tour/vo-03b.mp3',
        jaUrl: '/tour/ja/vo-03b.mp3',
        atSec: 27.8,
        durationSec: 11.76,
        jaDurationSec: 11.616,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 9.2,
        en: 'To deliver high-stakes research without blind spots: set a budget, let a multi-agent team investigate and cross-audit, and output a fully traceable report.',
        ja: '失敗の許されない徹底調査を完遂するため、予算を定め、自律調査と相互監査で全論拠を追跡可能な報告を出力。',
        zh: '为完成一项不容有失的深度调研——设好预算，由多智能体团队自主调研、交叉审计，交付句句可溯源的定稿报告。',
        voice: 'narrator',
      },
      {
        atSec: 9.2,
        endSec: 16.4,
        en: 'I send youth gaming policy and a budget cap to Lead AI; six specialist agents launch on the left.',
        ja: '未成年ネットゲーム対策と予算を統括 AI へ下達、左の6席編成が即応。',
        zh: '我向右下角负责人 AI 下达「未成年人网游防沉迷政策」与预算上限，回车即获响应，左侧六席编队即刻启动。',
        voice: 'narrator',
      },
      {
        atSec: 16.4,
        endSec: 26.4,
        en: 'Across the Bus, 264 messages debate and verify every claim, locking audit notes on the Board and distilling results under budget.',
        ja: '通信バス264件の論戦と検証を経て、監査ボードへ記録、予算内で統合。',
        zh: '通信总线内 264 条消息交锋审计，留言板落盘核验结论，并在预算内汇总可信发现。',
        voice: 'narrator',
      },
      {
        atSec: 27.8,
        endSec: 34.0,
        en: 'In Master Deliverable, refine the draft and click any inline citation for instant provenance.',
        ja: '01 定稿で報告を精査し、文中引用から原文出典を即座に照合。',
        zh: '切入 01 定稿精修文稿，点开任一行内溯源即可核验原始出处。',
        voice: 'narrator',
      },
      {
        atSec: 34.0,
        endSec: 39.6,
        en: 'Open Evidence Vault: every paragraph maps one-to-one to verified sources.',
        ja: '03 証拠庫では全段落が一次ソースと一対一対応。',
        zh: '打开 03 证据库，每段论断与原始信源逐段一一对应。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: { type: 'navigate-showcase', key: 'rschProposal', face: 'swarm', sfx: 'shutter' },
      },
      // Cinema Zoom into Lead AI composer -> type -> ↵ ENTER -> instant reply -> pull back to 6-role roster!
      {
        atSec: 2.6,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: 'aside.ad form.ad-input textarea',
          streamSelector: 'aside.ad .ad-stream',
          userText: '深度调研未成年人网络游戏防沉迷政策：拆解国内规则、企业激励、海外对照与黑产漏洞，总预算上限 20 元。',
          aiReplyText: '已受理。预算锁死 ¥20.00，正在向左侧六席专职群研编队拆解并派发调研任务。',
          aiSenderLabel: '负责人 AI',
          typeDurationMs: 2400,
          zoomScale: 1.25,
          goalBadge: 'GOAL // 下达调研任务与预算',
          reactionSelector: '.sw-roster',
          reactionLabel: '6-ROLE SWARM · 六席编队即刻启动',
          reactionHoldMs: 2100,
        },
      },
      {
        atSec: 11.4,
        action: {
          type: 'click-tab',
          label: '通信',
          scope: '.rc-modes',
          beaconLabel: '02 通信 · 264 MSGS',
        },
      },
      {
        atSec: 12.6,
        action: { type: 'scroll-panel', selector: 'aside.sw-log ol', toRatio: 0.45, durationMs: 2800 },
      },
      {
        atSec: 15.8,
        action: { type: 'scroll-panel', selector: 'aside.sw-log ol', toRatio: 0.88, durationMs: 2400 },
      },
      {
        atSec: 19.2,
        action: {
          type: 'click-tab',
          label: '留言板',
          scope: '.rc-modes',
          beaconLabel: '03 AUDIT BOARD',
        },
      },
      {
        atSec: 22.6,
        action: {
          type: 'click-tab',
          label: '汇总',
          scope: '.rc-modes',
          beaconLabel: '04 SYNTHESIS',
        },
      },
      {
        atSec: 23.6,
        action: { type: 'scroll-panel', selector: '.sw-synth.syn', toRatio: 0.56, durationMs: 2400 },
      },

      // Switch to `01 定稿` -> scroll polished formal proposal -> click inline citation -> focus provenance drawer
      {
        atSec: 27.8,
        action: {
          type: 'click-tour',
          target: 'rsch-master',
          fallbackLabel: '定稿',
          beaconLabel: '01 MASTER DELIVERABLE',
          sfx: 'shutter',
        },
      },
      {
        atSec: 29.2,
        action: { type: 'scroll-panel', selector: '.rc-master-scroll', toRatio: 0.34, durationMs: 2000 },
      },
      {
        atSec: 31.8,
        action: {
          type: 'click',
          selector: '.rc-ed-article button.rc-anchor',
          beaconLabel: 'INLINE CITATION PROVENANCE',
          sfx: 'extract',
        },
      },
      {
        atSec: 32.3,
        action: {
          type: 'camera-focus',
          selector: 'aside.rc-cite-drawer',
          scale: 1.15,
          dim: 0.42,
          label: 'PROVENANCE // 行内原文溯源',
          durationMs: 2200,
        },
      },
      {
        atSec: 34.6,
        action: { type: 'camera-focus', reset: true },
      },
      {
        atSec: 34.8,
        action: {
          type: 'click',
          selector: 'aside.rc-cite-drawer > header button',
          textMatch: '关闭',
          sfx: 'click',
        },
      },

      // Switch to `03 证据库` -> 1-to-1 auditable sources
      {
        atSec: 35.4,
        action: {
          type: 'click-tour',
          target: 'rsch-vault',
          fallbackLabel: '证据库',
          beaconLabel: '03 EVIDENCE VAULT',
          sfx: 'shutter',
        },
      },
      {
        atSec: 36.6,
        action: { type: 'scroll-panel', selector: '.rc-vault-scroll', toRatio: 0.52, durationMs: 3200 },
      },
    ],
  },

  // =========================================================================
  // ACT 04 · CURR — CURRICULUM STUDIO (68.571s – 126.429s | 27.0 bars)
  // 3D ArchiveField transit -> 6-Course Shelf -> 01 Contract zoom+Enter+reply
  // -> 02 Library -> 03 Skill Map -> 04 Deep Learning (4.24s LIVE Read-Aloud Silence!)
  // -> Companion zoom+Enter+reply + WB/Anatomy/Game -> 05 Exam Tear + Hermes
  // =========================================================================
  {
    id: 'act-04-curr',
    num: 4,
    code: 'CURR',
    label: '02 学科课程',
    en: 'SECTION 02 // CURRICULUM STUDIO',
    startSec: 68.571,
    durationSec: 57.858,
    voUrl: '/tour/vo-04a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 34.272,
    voClips: [
      {
        id: 'vo-04a',
        url: '/tour/vo-04a.mp3',
        jaUrl: '/tour/ja/vo-04a.mp3',
        atSec: 0.6,
        durationSec: 34.272,
        jaDurationSec: 34.56,
        role: 'narrator',
      },
      // 4.240s zero-VO listening window (35.160s -> 39.400s) for live `朗读本页` TTS!
      {
        id: 'vo-04b',
        url: '/tour/vo-04b.mp3',
        jaUrl: '/tour/ja/vo-04b.mp3',
        atSec: 39.4,
        durationSec: 14.688,
        jaDurationSec: 15.96,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 9.0,
        en: 'To build systematic mastery of any discipline from zero: pick a subject, gather global courses, learn interactively, and verify with exams and profiling.',
        ja: 'ゼロから一分野の体系的知見を築くため、教材集約、対話学習、試験と測写で厳格に検証。',
        zh: '为从零建立一门学科的系统认知——任选课题，全网聚课、灵活互动学透，再以考场与测写严格验收。',
        voice: 'narrator',
      },
      {
        atSec: 9.0,
        endSec: 16.4,
        en: 'Via the 3D archive, pull Ancient Sumerian—sitting beside Statistics, Quant Trading, and ATPCO fares.',
        ja: '三次元アーカイブから『古シュメール語』を抽出。数理統計からクオンツ、ATPCO 運賃、古シュメール語まで網羅。',
        zh: '回到三维档案场抽取《古苏美尔语》：课程架横跨数理统计等经典学科，与量化交易、ATPCO 国际运价、古苏美尔语等冷门专辑。',
        voice: 'narrator',
      },
      {
        atSec: 16.4,
        endSec: 21.0,
        en: 'Enter a goal in Contract to issue a charter.',
        ja: '01 契約で目標を入力し計画生成。',
        zh: '在 01 澄清输入学习目标，回车即弹出定制学习契约。',
        voice: 'narrator',
      },
      {
        atSec: 21.0,
        endSec: 29.8,
        en: 'In Library, three experts merge world syllabi, open PDFs, YouTube, GitHub, and Research dispatch.',
        ja: '02 蔵書で3席会審、名門大綱、PDF、YouTube、GitHub、研究台連携を集約。',
        zh: '02 群研与藏书汇聚三席会审、名校大纲、开源 PDF、YouTube、GitHub 与一键跳研究台。',
        voice: 'narrator',
      },
      {
        atSec: 29.8,
        endSec: 35.2,
        en: 'Map skills, enter Deep Learning, and listen aloud.',
        ja: '03 地図を経て04 学習へ、本文朗読を再生。',
        zh: '排布 03 技能地图，步入 04 深度学习，先听本页实景朗读。',
        voice: 'narrator',
      },
      // 35.2s -> 39.4s: clean live `朗读本页` TTS playback window
      {
        atSec: 39.4,
        endSec: 49.0,
        en: 'Stalled on a passage, I prompt the Companion Tutor—rendering a full whiteboard diagram, interactive grammar machine, and cuneiform tablet drill.',
        ja: '疑問点は伴走チューターへ質問。完全な板書図解、対話型原理機、楔形文字タブレット演習を即時展開。',
        zh: '向伴学助手输入提问，回车即出完整板书、互动原理机与真实楔形文字泥板游戏。',
        voice: 'narrator',
      },
      {
        atSec: 49.0,
        endSec: 55.4,
        en: 'At mastery, I unseal the Exam Packet while Hermes profiles how I learn.',
        ja: '仕上げに05 試験袋を開封検証し、エルメスが学習特性を記録。',
        zh: '在 05 考场撕封验收，并由 Hermes 测写师持续刻画能力画像。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'archive-transit',
          fromStudio: 'research',
          fromKey: 'rschProposal',
          toStudio: 'curriculum',
          toKey: 'currFeatured',
          cassetteLabel: 'CURR · 古苏美尔语',
          fieldDwellMs: 1100,
        },
      },
      {
        atSec: 6.0,
        action: { type: 'open-dossier-menu', beaconLabel: '06 COURSES · 经典 & 冷门' },
      },
      { atSec: 11.2, action: { type: 'close-dossier-menu' } },

      // `01 澄清与契约`: Zoom+Enter+Reply -> charter spotlight -> next step
      {
        atSec: 11.6,
        action: {
          type: 'click-tour',
          target: 'curr-step01',
          fallbackLabel: '澄清与契约',
          beaconLabel: '01 CONTRACT',
          sfx: 'shutter',
          skipIfSelected: true,
        },
      },
      {
        atSec: 12.4,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: '#curr-chat-ta',
          streamSelector: '#curr-chat-scroll',
          userText: '零基础自学古苏美尔语，目标 12 周能独立转写并读懂乌尔第三王朝简短碑铭。',
          aiReplyText: '学习目标已锁定。已生成 12 周楔形文字与文法学习契约，准备进入全网聚课。',
          aiSenderLabel: '学习顾问',
          typeDurationMs: 2000,
          zoomScale: 1.24,
          goalBadge: 'GOAL // 输入目标生成学习契约',
          reactionSelector: '#curr-v01 .curr-charter',
          reactionLabel: 'LIVE SYLLABUS CHARTER · 契约弹出',
          reactionHoldMs: 1800,
        },
      },
      {
        atSec: 18.6,
        action: {
          type: 'click',
          selector: '#bp-go02',
          beaconLabel: '下一步 · 02 群研与藏书',
          sfx: 'shutter',
        },
      },

      // `02 群研与藏书`: 3-seat experts + syllabi/PDF/YouTube/GitHub + `跳研究台`
      {
        atSec: 19.6,
        action: {
          type: 'spotlight',
          selector: '.curr-persp',
          beaconLabel: '三席专家会审',
          durationMs: 1700,
          sfx: 'click',
        },
      },
      {
        atSec: 21.6,
        action: { type: 'scroll-panel', selector: '#curr-v02 .curr-lib-scroll', toRatio: 0.45, durationMs: 1900 },
      },
      {
        atSec: 23.8,
        action: { type: 'scroll-panel', selector: '#curr-v02 .curr-lib-scroll', toRatio: 0.9, durationMs: 1900 },
      },
      {
        atSec: 26.0,
        action: {
          type: 'spotlight',
          selector: 'button.curr-frame-link[data-tour-action="curr-open-research"], button.curr-pulse-link[data-open-research]',
          beaconLabel: '跳研究台 · SWARM DISPATCH',
          durationMs: 1800,
          sfx: 'click',
        },
      },

      // `03 技能地图`
      {
        atSec: 28.4,
        action: {
          type: 'click-tour',
          target: 'curr-step03',
          fallbackLabel: '技能地图',
          beaconLabel: '03 SKILL MAP',
          sfx: 'shutter',
        },
      },
      {
        atSec: 29.6,
        action: {
          type: 'click',
          selector: '.curr-node[data-nid="U1"]',
          beaconLabel: 'U1 · MASTERY DEPENDENCIES',
          sfx: 'click',
        },
      },

      // `04 深度学习`: LIVE `朗读本页` (3.6s inside 4.24s VO silence + smooth BGM duck to 0.16!)
      {
        atSec: 32.4,
        action: {
          type: 'click-tour',
          target: 'curr-step04',
          fallbackLabel: '深度学习',
          beaconLabel: '04 DEEP LEARNING',
          sfx: 'shutter',
        },
      },
      {
        atSec: 35.4,
        action: { type: 'audio-duck', gain: 0.16, fadeMs: 240 },
      },
      {
        atSec: 35.4,
        action: {
          type: 'curr-read-aloud',
          durationMs: 3600,
          duckGain: 0.16,
          beaconLabel: '▶ 朗读本页 · LIVE TTS',
        },
      },
      {
        atSec: 39.1,
        action: { type: 'audio-duck', gain: null, fadeMs: 280 },
      },

      // Companion Tutor: Zoom+Enter+Reply -> instant completed Whiteboard + Anatomy + Game!
      {
        atSec: 39.5,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: '#curr-tutor-ta',
          streamSelector: '#curr-tutor-body',
          userText: '这段没听懂，画图讲一下',
          aiReplyText: '收到，已为你展开完整板书图解、互动原理机与楔形文字泥板工坊。',
          aiSenderLabel: '伴学助手',
          typeDurationMs: 1100,
          zoomScale: 1.22,
          goalBadge: 'GOAL // 页边提问召唤助教工具',
          reactionSelector: '#curr-tutor-mounts',
          reactionLabel: '板书 · 原理机 · 泥板游戏',
          reactionHoldMs: 700,
        },
      },
      {
        atSec: 42.8,
        action: {
          type: 'curr-companion-demo',
          promptText: '',
          typeDurationMs: 0,
          whiteboardHoldMs: 2400,
          anatomyHoldMs: 1900,
          gameHoldMs: 1900,
        },
      },

      // `05 考场` (350ms seal tear) + Hermes `测写师` modal
      {
        atSec: 50.8,
        action: {
          type: 'curr-exam-unseal',
          deskHoldMs: 2200,
          profilerHoldMs: 2500,
        },
      },
    ],
  },

  // =========================================================================
  // ACT 05 · CRTV — CREATIVE STUDIO (126.429s – 180.000s | 25.0 bars)
  // 3D ArchiveField transit -> 01 世界 (解语花 zoom+Enter+reply + halls + swarm scout)
  // -> 02 正文 -> 03 分镜 (3D Orbit -> Shot 06 tune -> Shot 08 Pre-vis vs Final 1:1!)
  // -> 04 素材 (Curated Vault 5 categories + `→ 视频导演`)
  // =========================================================================
  {
    id: 'act-05-crtv',
    num: 5,
    code: 'CRTV',
    label: '03 视觉创作',
    en: 'SECTION 03 // CREATIVE STUDIO',
    startSec: 126.429,
    durationSec: 53.571,
    voUrl: '/tour/vo-05a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 25.032,
    voClips: [
      {
        id: 'vo-05a',
        url: '/tour/vo-05a.mp3',
        jaUrl: '/tour/ja/vo-05a.mp3',
        atSec: 0.6,
        durationSec: 25.032,
        jaDurationSec: 27.984,
        role: 'narrator',
      },
      {
        id: 'vo-05b',
        url: '/tour/vo-05b.mp3',
        jaUrl: '/tour/ja/vo-05b.mp3',
        atSec: 29.4,
        durationSec: 7.944,
        jaDurationSec: 10.08,
        role: 'narrator',
      },
      {
        id: 'vo-05c',
        url: '/tour/vo-05c.mp3',
        jaUrl: '/tour/ja/vo-05c.mp3',
        atSec: 40.6,
        durationSec: 11.496,
        jaDurationSec: 10.824,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 8.6,
        en: 'To direct a controllable promo film: stage 1:1 3D sets and decompose craft, ending gacha for precise video.',
        ja: '高精度に制御された映像を制作するため、1対1三次元セットと素材分解でガチャを脱却、狙い通りに出力。',
        zh: '为拍摄一部高可控的宣传片或影视短片——用 1:1 三维搭景预演与素材拆解，告别抽卡，精准可控地生成成片。',
        voice: 'narrator',
      },
      {
        atSec: 8.6,
        endSec: 18.0,
        en: 'Through the archive, open the National Maritime Museum film. Brief Jieyuhua in World—exhibition halls and swarm scouting light up instantly.',
        ja: 'アーカイブ経由で『天津国家海洋博物館』へ。01 世界で解語花へ1対1構築を指示、展示ホールと群研調査が即応。',
        zh: '穿过档案场进入《天津国家海洋博物馆宣传片》。在 01 世界向解语花下达 1:1 搭景指令，回车响应并点亮左侧展厅与群研采景。',
        voice: 'narrator',
      },
      {
        atSec: 18.0,
        endSec: 28.6,
        en: "Lock Script, orbit real Blender architecture in Storyboard, then preview Shot Six and tune Lin Xi's heading.",
        ja: '02 脚本を確定し、03 絵コンテで実寸 Blender 空間を周回、カット06で林汐の向きを調整。',
        zh: '02 正文锁定剧本；03 分镜环绕 1:1 Blender 实景，镜 06 预演并微调林汐朝向。',
        voice: 'narrator',
      },
      {
        atSec: 29.4,
        endSec: 39.5,
        en: 'Shot Eight: 3D pre-vis video first—now the final rendered film. Exact 1:1 framing.',
        ja: 'カット08。三次元プレビズ映像、続いて採用済み本編。構図・動線、1対1で完全一致。',
        zh: '镜 08 对比：先播三维预演视频，再切已选成片——1:1 构图精准对应。',
        voice: 'narrator',
      },
      {
        atSec: 40.6,
        endSec: 52.1,
        en: 'In the curated Vault, decompose clips into characters, scenes, camera moves, 24fps acting beats, and motions—then send them to Video Director in one click.',
        ja: '04 厳選素材庫で人物、背景、カメラワーク、24フレーム演技、モーションへ分解。ワンクリックでビデオ監督へ転送。',
        zh: '04 精选素材库拆解人物、场景、运镜、24 帧表演与动作，一键「→ 视频导演」带回分镜。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'archive-transit',
          fromStudio: 'curriculum',
          fromKey: 'currFeatured',
          toStudio: 'creative',
          toKey: 'crtvMuseum',
          toFace: 'world',
          cassetteLabel: 'CRTV · 国家海洋博物馆宣传片',
          fieldDwellMs: 1100,
        },
      },

      // `01 世界`: Zoom+Enter+Reply to `解语花` -> light up left 1:1 Blender halls!
      {
        atSec: 5.8,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: 'aside.cr-shell-dock form.ad-input textarea',
          streamSelector: 'aside.cr-shell-dock .ad-stream',
          userText: '锁定国家海洋博物馆 1:1 三维展厅尺度与林汐造型资产，拒绝抽卡式生视频。',
          aiReplyText: '已锁定 1:1 展厅实景尺度与林汐资产设定，左侧展厅矩阵与群研采景已同步点亮。',
          aiSenderLabel: '解语花',
          typeDurationMs: 2100,
          zoomScale: 1.24,
          goalBadge: 'GOAL // 下达 1:1 三维搭景指令',
          reactionSelector: '.cw-wall-grid',
          reactionLabel: '1:1 BLENDER HALLS · 展厅矩阵就绪',
          reactionHoldMs: 1400,
        },
      },
      {
        atSec: 11.2,
        action: {
          type: 'click-button',
          text: '派群研采景',
          scope: '.cw-wall-sec',
          beaconLabel: 'SWARM SCOUT PANEL',
          sfx: 'click',
        },
      },

      // `02 正文`
      {
        atSec: 13.4,
        action: { type: 'click-tab', label: '正文', beaconLabel: '02 STRUCTURED SCRIPT' },
      },
      {
        atSec: 14.3,
        action: { type: 'scroll-panel', selector: '.nv-ms', toRatio: 0.42, durationMs: 1600 },
      },

      // `03 分镜`: live 3D Blender orbit -> Shot 06 preview & live-tune -> Shot 08 dual MP4 comparison!
      {
        atSec: 16.4,
        action: { type: 'click-tab', label: '分镜', beaconLabel: '03 LIVE 3D STAGE' },
      },
      {
        atSec: 17.8,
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
        atSec: 20.8,
        action: { type: 'select-shot', shotNumber: 6, beaconLabel: 'SHOT 06 · 中华海洋文明展厅' },
      },
      {
        atSec: 22.0,
        action: {
          type: 'operate-character',
          previewFirstMs: 1100,
          durationMs: 3400,
          deltaDeg: 38,
          beaconLabel: 'SHOT 06 · PREVIEW & TUNE 林汐',
        },
      },
      {
        atSec: 28.4,
        action: { type: 'select-shot', shotNumber: 8, beaconLabel: 'SHOT 08 · 发现之旅展厅' },
      },
      {
        atSec: 29.6,
        action: { type: 'audio-duck', gain: 0.22, fadeMs: 240 },
      },
      {
        atSec: 29.6,
        action: {
          type: 'crtv-stage-mode',
          mode: 'preview-video',
          playMs: 4200,
          muted: true,
          duckGain: 0.22,
          beaconLabel: 'SHOT 08 · 预演视频 (3D PRE-VIS)',
        },
      },
      {
        atSec: 34.2,
        action: {
          type: 'crtv-stage-mode',
          mode: 'final-cut',
          playMs: 4600,
          muted: false,
          duckGain: 0.22,
          beaconLabel: 'SHOT 08 · 已选成片 (1:1 FINAL FILM)',
        },
      },
      {
        atSec: 39.2,
        action: { type: 'audio-duck', gain: null, fadeMs: 280 },
      },

      // `04 素材`: Video Decompose + 5 vault categories + `→ 视频导演` spotlight
      {
        atSec: 40.2,
        action: { type: 'click-tab', label: '素材', beaconLabel: '04 CURATED VAULT' },
      },
      {
        atSec: 41.4,
        action: {
          type: 'click',
          selector: 'button.vt-decomp-toggle',
          beaconLabel: '视频拆解 · VIDEO DECOMPOSE',
          sfx: 'click',
        },
      },
      {
        atSec: 43.2,
        action: {
          type: 'click',
          selector: 'button.vt-decomp-toggle',
          sfx: 'click',
        },
      },
      {
        atSec: 43.8,
        action: {
          type: 'inspect-vault',
          category: 'character',
          titleMatch: '蓝西装礼帽男子',
          beaconLabel: 'VAULT · 人物 CHARACTER',
        },
      },
      {
        atSec: 45.6,
        action: {
          type: 'inspect-vault',
          category: 'scene',
          titleMatch: '水上科幻拱门通道',
          beaconLabel: 'VAULT · 场景 SCENE',
        },
      },
      {
        atSec: 47.4,
        action: {
          type: 'inspect-vault',
          category: 'camera',
          titleMatch: '水上科幻拱门通道',
          beaconLabel: 'VAULT · 运镜 CAMERA',
        },
      },
      {
        atSec: 49.2,
        action: {
          type: 'inspect-vault',
          category: 'performance',
          titleMatch: '西装男子凝视转场复切',
          beaconLabel: 'VAULT · 表演 24FPS BEATS',
        },
      },
      {
        atSec: 51.0,
        action: {
          type: 'inspect-vault',
          category: 'motion',
          titleMatch: '林汐·展厅漫步仰望',
          beaconLabel: 'VAULT · 动作 林汐漫步',
        },
      },
      {
        atSec: 52.0,
        action: {
          type: 'spotlight',
          selector: 'aside.vt-right .vt-foot .vt-carry button',
          textMatch: '视频导演',
          beaconLabel: '→ 视频导演 · ONE-CLICK BRING-BACK',
          durationMs: 1400,
          sfx: 'extract',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 06 · EXPL — EXPLORATION STUDIO (180.000s – 225.000s | 21.0 bars)
  // 3D ArchiveField transit -> 01 计划 (旅拍搭档 zoom+Enter+reply)
  // -> 02 机位 (Stop 0 3D Whitebox sun sweep + 机位视角 + 转向/俯仰)
  // -> 03 现场 -> 04 回顾 -> 01 计划 ▶ 预演 (5.7s pure music coastal swell!)
  // =========================================================================
  {
    id: 'act-06-expl',
    num: 6,
    code: 'EXPL',
    label: '04 规划探索',
    en: 'SECTION 04 // EXPLORATION STUDIO',
    startSec: 180.0,
    durationSec: 45.0,
    voUrl: '/tour/vo-06a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 24.48,
    voClips: [
      {
        id: 'vo-06a',
        url: '/tour/vo-06a.mp3',
        jaUrl: '/tour/ja/vo-06a.mp3',
        atSec: 0.6,
        durationSec: 24.48,
        jaDurationSec: 25.944,
        role: 'narrator',
      },
      {
        id: 'vo-06b',
        url: '/tour/vo-06b.mp3',
        jaUrl: '/tour/ja/vo-06b.mp3',
        atSec: 27.8,
        durationSec: 11.064,
        jaDurationSec: 11.496,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 8.6,
        en: 'To execute a high-craft travel or location shoot: collect real spots, preview lighting in a 3D whitebox, and bridge scouting with review.',
        ja: '高品質な旅撮影や商業ロケのため、実在スポット収集と三次元ホワイトモデル検証でロケハンから振り返りまで統合。',
        zh: '为完成一次高质量的旅行与商业外拍——搜集真实机位、进三维白模预演光影构图，一站打通出发勘景与归来回顾。',
        voice: 'narrator',
      },
      {
        atSec: 8.6,
        endSec: 16.4,
        en: "In Dalian's winter coast, I brief my Travel Companion—Xiaohongshu spots and sheltered routes pop up instantly.",
        ja: '大連「星海広場・12月16日」へ。旅拍パートナーへ要望送信、小紅書スポットと防風ルートが即応。',
        zh: '切入大连冬日海岸案卷「星海广场 · 12月16日」，向旅拍搭档输入诉求，回车即弹出小红书机位与避风动线。',
        voice: 'narrator',
      },
      {
        atSec: 16.4,
        endSec: 26.6,
        en: 'In Spots, open the 3D whitebox, sweep sunlight from noon to dusk, switch to camera view, and tune yaw and pitch.',
        ja: '02 機位でホワイトモデル起動、太陽時刻で明暗を走査、カメラ視点で方位と仰角を調整。',
        zh: '在 02 机位打开三维白模，扫太阳时间轴看明暗变化，切机位视角精调转向与俯仰。',
        voice: 'narrator',
      },
      {
        atSec: 27.8,
        endSec: 34.8,
        en: 'Carry the offline kit in Field to shoot and log notes. Gather photos and travelogue in Review.',
        ja: '03 現場でオフライン携帯記録、帰還後は04 振り返りで写真と紀行を統合。',
        zh: '在 03 现场离线带走与实地记录；归来后在 04 回顾汇集实拍画廊与图文游记。',
        voice: 'narrator',
      },
      {
        atSec: 34.8,
        endSec: 39.4,
        en: 'Back in Plan, launch Live Rehearsal and fly the coastline.',
        ja: '計画へ戻りプレビュー再生——海岸線上空を滑空。',
        zh: '回到计划点击「▶ 预演」，沿海岸线飞越全部机位。',
        voice: 'narrator',
      },
    ],
    cues: [
      {
        atSec: 0.0,
        action: {
          type: 'archive-transit',
          fromStudio: 'creative',
          fromKey: 'crtvMuseum',
          toStudio: 'exploration',
          toKey: 'explDalian',
          cassetteLabel: 'EXPL · 星海广场 12月16日',
          fieldDwellMs: 1100,
        },
      },

      // `01 计划`: Zoom+Enter+Reply to `旅拍搭档` -> spotlight Xiaohongshu spots
      {
        atSec: 5.8,
        action: {
          type: 'simulate-chat-turn',
          inputSelector: '.exl-dock .ad-input textarea',
          streamSelector: '.exl-dock .ad-stream',
          userText: '想去大连冬日海边外拍，搜集小红书高出片机位并规划避风路线。',
          aiReplyText: '已聚合 34 条小红书实拍帖，锁定星海公园 6、7 号避风机位与 12 月日落光影动线。',
          aiSenderLabel: '旅拍搭档',
          typeDurationMs: 2000,
          zoomScale: 1.24,
          goalBadge: 'GOAL // 搜索小红书机位与避风路线',
          reactionSelector: '.ex-list',
          reactionLabel: '34 XIAOHONGSHU SPOTS · 已就绪',
          reactionHoldMs: 1300,
        },
      },
      {
        atSec: 11.0,
        action: {
          type: 'click-tour',
          target: 'expl-stop-0',
          fallbackSelector: '.ex-list button',
          beaconLabel: 'STOP 0 · 星海公园 6、7号机位',
          sfx: 'click',
        },
      },

      // `02 机位` + REAL 3D 白模 (`WhiteModel`: sun bright<->dark + 机位视角 + 转向/俯仰)
      {
        atSec: 12.0,
        action: { type: 'click-tab', label: '机位', beaconLabel: '02 机位 · 3D WHITEBOX' },
      },
      {
        atSec: 13.0,
        action: {
          type: 'expl-whitebox-demo',
          timeWaypoints: [420, 720, 985, 1050, 965],
          timeSweepMs: 3200,
          yawFrom: 15,
          yawTo: 135,
          pitchWaypoints: [0, 14, 6],
          cameraSweepMs: 3800,
          beaconLabel: '3D WHITEBOX · SUN & POV',
        },
      },

      // `03 现场`
      {
        atSec: 25.4,
        action: { type: 'click-tab', label: '现场', beaconLabel: '03 FIELD KIT' },
      },
      {
        atSec: 26.6,
        action: {
          type: 'spotlight',
          selector: '.exf-prep',
          beaconLabel: '准备离线使用 · PHONE KIT',
          durationMs: 1600,
          sfx: 'click',
        },
      },
      {
        atSec: 28.4,
        action: {
          type: 'spotlight',
          selector: '.exf-records, .exf-note',
          beaconLabel: 'ON-SITE CAPTURE NOTES',
          durationMs: 1400,
        },
      },

      // `04 回顾`
      {
        atSec: 30.2,
        action: { type: 'click-tab', label: '回顾', beaconLabel: '04 REVIEW & TRAVELOGUE' },
      },
      {
        atSec: 31.2,
        action: { type: 'scroll-panel', selector: '.exr-body', toRatio: 0.48, durationMs: 2000 },
      },
      {
        atSec: 33.4,
        action: { type: 'scroll-panel', selector: '.exr-body', toRatio: 0.96, durationMs: 2000 },
      },

      // Back to `01 计划` -> `▶ 预演` (~7.3s coastal flythrough w/ ~5.0s soaring pure music swell!)
      {
        atSec: 36.0,
        action: { type: 'click-tab', label: '计划', beaconLabel: '01 PLAN · FLYTHROUGH' },
      },
      {
        atSec: 37.0,
        action: {
          type: 'click-tour',
          target: 'expl-rehearse',
          fallbackSelector: '.exl-rehearse-trigger',
          beaconLabel: '▶ LIVE COASTAL REHEARSAL',
          sfx: 'extract',
        },
      },
      {
        atSec: 44.3,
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
  // ACT 07 · ENGR — ENGINEERING PLATFORM (225.000s – 289.286s | 30.0 bars)
  // 3D ArchiveField transit + Prelogin guard @ 5.6s
  // -> 01 地图 (26-repo call-chain sweep + 4.05s Live Explainer MP4 silence + CodeGraph + 19 Iron Laws)
  // -> 02 拍板 (UI bug + screenshot + Enter -> CHG-013 & DSH 主控)
  // -> 03 落地 (`engr-build-flow`: TSK-231 state progression + 阶段轨迹 / Git Diff / 执行日志)
  // -> 04 验收 (Pre-logged-in live admin edit page + TC-TOUR-01 automated verify + green PASS!)
  // =========================================================================
  {
    id: 'act-07-engr',
    num: 7,
    code: 'ENGR',
    label: '05 工程开发',
    en: 'SECTION 05 // ENGINEERING PLATFORM',
    startSec: 225.0,
    durationSec: 64.286,
    voUrl: '/tour/vo-07a.mp3',
    voDelaySec: 0.6,
    voDurationSec: 16.488,
    voClips: [
      {
        id: 'vo-07a',
        url: '/tour/vo-07a.mp3',
        jaUrl: '/tour/ja/vo-07a.mp3',
        atSec: 0.6,
        durationSec: 16.488,
        jaDurationSec: 16.752,
        role: 'narrator',
      },
      // 4.048s zero-VO listening window (17.352s -> 21.400s) for live `02 架构讲解视频` MP4!
      {
        id: 'vo-07b',
        url: '/tour/vo-07b.mp3',
        jaUrl: '/tour/ja/vo-07b.mp3',
        atSec: 21.4,
        durationSec: 21.816,
        jaDurationSec: 23.616,
        role: 'narrator',
      },
      {
        id: 'vo-07c',
        url: '/tour/vo-07c.mp3',
        jaUrl: '/tour/ja/vo-07c.mp3',
        atSec: 46.4,
        durationSec: 15.048,
        jaDurationSec: 16.176,
        role: 'narrator',
      },
    ],
    subtitles: [
      {
        atSec: 0.6,
        endSec: 9.8,
        en: 'To automate multi-repo software development: see every cross-repo call chain, let Lead decide and ship code, and run natural-language browser verification.',
        ja: '実運用マルチリポジトリ開発の全自動化のため、横断構造の可視化、主控による実装、自然言語自動検証を統合。',
        zh: '为实现真实多仓软件的全自动化开发——看透跨仓架构、让主控拍板改码，并用自然语言驱动真机自动化验收。',
        voice: 'narrator',
      },
      {
        atSec: 9.8,
        endSec: 17.4,
        en: 'Across 26 Smart Tourism repos, sweep Architecture Map—and play the explainer.',
        ja: '26リポジトリ『スマート観光』の01 マップで呼び出し連鎖を点灯、解説動画を再生。',
        zh: '切入 26 仓《智慧文旅多仓平台》：在 01 地图横扫全景架构点亮调用链，实播架构讲解视频。',
        voice: 'narrator',
      },
      // 17.4s -> 21.4s: live `02 架构讲解视频` MP4 playback window
      {
        atSec: 21.4,
        endSec: 27.0,
        en: 'Check CodeGraph AST dependencies and nineteen Iron Laws.',
        ja: 'CodeGraph の AST 依存と19の鉄則を確認。',
        zh: '检视 CodeGraph 跨仓依赖与 19 条系统铁律。',
        voice: 'narrator',
      },
      {
        atSec: 27.0,
        endSec: 36.2,
        en: 'In Plan, report a UI bug with a screenshot and hit Enter—DSH Lead diagnoses Change zero thirteen.',
        ja: '02 決定で画面崩れとスクショを送信、DSH 主控が CHG-013 を裁定。',
        zh: '在 02 拍板输入界面缺陷并贴上截图，回车交由 DSH 主控决策 CHG-013。',
        voice: 'narrator',
      },
      {
        atSec: 36.2,
        endSec: 45.2,
        en: 'In Build, track task TSK-231 advancing from queued and running to build and ready-to-verify, with stage trace, Git Diff, and logs.',
        ja: '03 実装ではタスク TSK-231 の待機・実行・修正ビルド・検証待ちへの遷移を、段階軌跡、Git Diff、実行ログで追跡。',
        zh: '在 03 落地追踪 TSK-231 从已派发、执行中、改码编译到待验收的流转状态，逐项查看阶段轨迹、Git Diff 与执行日志。',
        voice: 'narrator',
      },
      {
        atSec: 46.4,
        endSec: 59.0,
        en: 'In Verify, inside the live authenticated admin editing workspace, a natural-language test card drives the real browser with step telemetry, captures live traffic, and seals a green pass.',
        ja: '04 検証。認証済みの実稼働管理編集画面にて、自然言語テストカードが実ブラウザを自動駆動。ステップ計測と実通信ログを捕捉し緑の通過を確定。',
        zh: '在 04 验收已就绪的真实管理后台与业务编辑页内，自然语言测试卡实机驱动浏览器、高亮步骤遥测、抓取真实流量并落盘绿色「通过」。',
        voice: 'narrator',
      },
      {
        atSec: 59.0,
        endSec: 62.6,
        en: 'Five labs, one operating system.',
        ja: '5ラボ、単一 OS。',
        zh: '五座实验室，同一套操作系统。',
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
      // Second pre-login guard (handles direct Act 07 jumps cleanly!)
      { atSec: 5.6, action: { type: 'engr-prelogin', surfaceId: 'admin' } },

      // `01 地图`: hover call-chain sweep across 01 SURF -> 02 GATE -> 03 CORE -> 04 DATA + drawer peek
      {
        atSec: 6.4,
        action: {
          type: 'engr-arch-sweep',
          durationMs: 5600,
          inspectNodeDrawerMs: 1400,
          beaconLabel: '26 REPOS · CALL-CHAIN SWEEP',
        },
      },

      // `02 架构讲解视频`: play real MP4 for 3.4s inside 4.05s VO silence + BGM duck to 0.18!
      {
        atSec: 17.6,
        action: { type: 'audio-duck', gain: 0.18, fadeMs: 240 },
      },
      {
        atSec: 17.6,
        action: {
          type: 'engr-play-video',
          playMs: 3400,
          duckGain: 0.18,
          beaconLabel: '02 架构讲解视频 · LIVE MP4',
        },
      },
      {
        atSec: 21.1,
        action: { type: 'audio-duck', gain: null, fadeMs: 260 },
      },

      // `04 CODEGRAPH` & `05 系统铁律`
      {
        atSec: 21.4,
        action: {
          type: 'click-tab',
          label: 'CODEGRAPH',
          scope: '.enlive-subtabs',
          beaconLabel: '04 CODEGRAPH · 156 AST NODES',
        },
      },
      {
        atSec: 24.2,
        action: {
          type: 'click-tab',
          label: '系统铁律',
          scope: '.enlive-subtabs',
          beaconLabel: '05 系统铁律 · 19 IRON LAWS',
        },
      },

      // `02 拍板` + `DSH 主控` (composer + screenshot preview -> CHG-013 & DSH transcript)
      {
        atSec: 27.0,
        action: { type: 'click-tab', label: '拍板', beaconLabel: '02 拍板 · SPEC & SCREENSHOT' },
      },
      {
        atSec: 27.8,
        action: {
          type: 'engr-plan-demo',
          draftText: '商品发布页右侧表单在 1440px 视口出界，附实机截图请定位样式根因并推测试服验收。',
          previewAssetUrl: '/engr-api/projects/eng2_d2fecb68/assets/chg-013-mxsqqe83.png',
          changeId: 'CHG-013',
          composeMs: 3800,
          inspectChangeMs: 4200,
          beaconLabel: 'CHG-013 · DSH 主控',
        },
      },

      // `03 落地`: explicit post-dispatch task state flow (`已派发 -> 执行中 -> 改码自检 -> 待验收` + 阶段轨迹 / Git Diff / 执行日志)
      {
        atSec: 36.8,
        action: { type: 'click-tab', label: '落地', beaconLabel: '03 落地 · TSK-231' },
      },
      {
        atSec: 37.6,
        action: {
          type: 'engr-build-flow',
          taskId: 'TSK-231',
          durationMs: 7400,
          beaconLabel: 'TSK-231 · 任务状态流转',
        },
      },

      // `04 验收`: Pre-logged-in live admin edit workspace + TC-TOUR-01 automated verify + green PASS!
      {
        atSec: 45.6,
        action: { type: 'click-tab', label: '验收', beaconLabel: '04 验收 · LIVE AUTO-VERIFY' },
      },
      {
        atSec: 46.6,
        action: {
          type: 'engr-verify-run',
          surfaceId: 'admin',
          cardId: 'TC-TOUR-01',
          autoLogin: true,
          runDurationMs: 13500,
          beaconLabel: 'TC-TOUR-01 · LIVE EDIT PAGE VERIFY',
        },
      },
    ],
  },

  // =========================================================================
  // ACT 08 · OPEN JAW — 戛然而止半开口收尾 (289.286s – 313.929s | 11.5 bars)
  // 06 AUTO & 07 DATA -> Glitch -> 440Hz Muffle + Obsidian #080808 ∞
  // -> Cold System / EVA NERV Bridge PA -> Exact Bar 146.0 Downbeat Cut (312.857s)!
  // =========================================================================
  {
    id: 'act-08-open-jaw',
    num: 8,
    code: 'OPEN JAW',
    label: '06·07 信号待续',
    en: 'SIGNAL SUSPENDED // 06 AUTO · 07 DATA',
    startSec: 289.286,
    durationSec: 24.643,
    voUrl: '/tour/vo-08a.mp3',
    voDelaySec: 0.3,
    voDurationSec: 11.208,
    voClips: [
      {
        id: 'vo-08a',
        url: '/tour/vo-08a.mp3',
        jaUrl: '/tour/ja/vo-08a.mp3',
        atSec: 0.3,
        durationSec: 11.208,
        jaDurationSec: 11.856,
        role: 'narrator',
      },
      {
        id: 'vo-08b',
        url: '/tour/vo-08b.mp3',
        jaUrl: '/tour/ja/vo-08b.mp3',
        atSec: 13.5,
        durationSec: 7.896,
        jaDurationSec: 9.01,
        role: 'security',
      },
    ],
    subtitles: [
      {
        atSec: 0.3,
        endSec: 6.2,
        en: 'Five labs online. Two converging: Automation, turning repeat work into autonomous workflows—',
        ja: '5ラボ稼働中。残る2部門、接続待機。06 オートメーション——反復業務の自律化。',
        zh: '五座实验室已上线。另有两座正在汇合：06 自动化——为将高频业务固化为全天候自主运转的工作流；',
        voice: 'narrator',
      },
      {
        atSec: 6.2,
        endSec: 12.2,
        en: 'and Data, turning signals into traceable decisions.',
        ja: '07 データ——業務データの意思決定基盤化。',
        zh: '07 数据分析——为把繁杂业务数据沉淀为可追溯的决策依据。',
        voice: 'narrator',
      },
      {
        atSec: 13.5,
        endSec: 19.2,
        en: 'SIGNAL SUSPENDED — Sector 06 Automation, Sector 07 Data.',
        ja: '信号保留。セクション 06 オートメーション、セクション 07 データ——接続待機中。',
        zh: '信号暂悬——06 自动化部门、07 数据分析部门连接待命中。',
        voice: 'security',
      },
      {
        atSec: 19.2,
        endSec: 23.5,
        en: 'NEXT CHAPTER PENDING.',
        ja: '次章、待機。',
        zh: '下一章，敬请待续。',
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
      // Abrupt unresolved cliffhanger shear dead on Bar 146.0 downbeat (312.857s absolute)
      { atSec: 23.571, action: { type: 'sfx', kind: 'open-jaw-cut' } },
    ],
  },
];

export const TOUR_TOTAL_SEC: number = Number(
  (TOUR_ACTS[TOUR_ACTS.length - 1].startSec + TOUR_ACTS[TOUR_ACTS.length - 1].durationSec).toFixed(3),
);

/** Resolve the language-specific MP3 URL for a VO clip (`en` or `ja`). */
export function getVoUrlForLang(clip: TourVoClip, lang: TourLang): string {
  return lang === 'ja' ? clip.jaUrl : clip.url;
}

export const TOUR_ALL_VO_URLS: readonly string[] = TOUR_ACTS.flatMap((act) =>
  act.voClips.map((clip) => clip.url),
);

export const TOUR_ALL_VO_URLS_BY_LANG: Record<TourLang, string[]> = {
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
